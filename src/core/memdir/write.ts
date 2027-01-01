import { invoke } from '@tauri-apps/api/core';
import { getBaseName, joinPath } from '@/utils/pathUtils';
import { scanContent, evaluate, ContentSafetyError } from '../safety/contentGuard';
import { sanitizeMemoryFields } from './sanitize';
import { createLogger } from '../logging/logger';
import { getMemoryDir } from './paths';
import { deleteProjectEntry, markPrivate } from './projectAccess';
import { readMemoryEntry, updateFields, type MemoryEntry } from './memoryEntry';
import { privateFilename, memoryCollisionFilename, memoryHash, isPrivateFilename } from './privateMemory';
import { MemoryReadError, readableHeaders } from './reader';
import { readMemoryRecord, scanMemoryAt, invalidateScanCache, _resetScanCache } from './scan';
import type { MemoryType, MemorySource, MemoryHeader, MemoryConfirmation } from './types';
import {
  assertMemoryFilename, isMemoryType, toMemoryFilename, generateMemoryId, MAX_MEMORY_FILES, recordMemoryAccess,
  memoryLine, memoryPrefix, oldDefault, PRIVATE_MEMORY_NAME, PRIVATE_MEMORY_DESCRIPTION,
} from './types';

const logger = createLogger('memdir-write');

/** Collect one tool's changes for a conditional commit by the daemon. */
export type StageMemoryChange = (file: string, content: string | null, previous: MemoryHeader | null) => void;

export async function rebuildMemoryIndexAt(relative: string): Promise<void> {
  if (relative !== 'memory' && !/^projects\/([^/]+)\/memory$/u.test(relative)) throw new Error('Invalid memory directory');
  await invoke('memory_reindex', { relative });
  _resetScanCache();
}

async function editable(filename: string, workspacePath: string | null) {
  assertMemoryFilename(filename);
  const dir = await getMemoryDir(workspacePath);
  await invoke('memory_check', { workspacePath, filename });
  const entry = await readMemoryRecord(dir, filename, 'checked');
  if (entry.status === 'missing') return;
  if (entry.status !== 'found') throw new MemoryReadError('Cannot read memory file');
  return entry.parsed;
}

function invalidateAfterWrite<T>(workspacePath: string | null, operation: Promise<T>) {
  return operation.finally(() => invalidateScanCache(workspacePath));
}

function edit(filename: string, workspacePath: string | null, entry: MemoryEntry, content: string, touch = false) {
  return invalidateAfterWrite(workspacePath, invoke<string>('memory_save', {
    workspacePath, filename, content, originalHash: memoryHash(entry.raw), touch,
  }));
}

export interface WriteMemoryOptions {
  name: string;
  description: string;
  type: MemoryType;
  content: string;
  source?: MemorySource;
  workspacePath?: string | null;
  /** Update this file in place. */
  filename?: string;
  /** A public file eligible for removal after an automatic save. */
  replaces?: string;
  replacesHash?: string;
  extractionEpoch?: string;
  originalHash?: string;
  importHash?: string;
  private?: boolean;
  /** Only for pre-existing data during import and the secret sweep. */
  bypassScan?: boolean;
  created?: number;
  updated?: number;
  accessCount?: number;
}

async function checkMemoryFields(...fields: string[]): Promise<void> {
  const { getSettingsReader } = await import('../agent/ports/settingsReader');
  const safety = getSettingsReader().getSnapshot().safety;
  if (!safety.enableContentGuard) return;
  const bypass = new Set(safety.bypass);
  for (const field of fields) {
    const scan = scanContent(field, { bypass });
    if (evaluate(scan, 'memory') === 'block') throw new ContentSafetyError(scan, 'memory');
  }
}

async function stageWrite(dir: string, filename: string, entry: MemoryEntry, stage: StageMemoryChange, previous?: MemoryHeader) {
  if (previous && (!entry.isPrivate || isPrivateFilename(filename))) {
    stage(joinPath(dir, filename), entry.raw, previous);
    return filename;
  }
  const scan = await scanMemoryAt(dir);
  const headers = readableHeaders(scan);
  const occupied = new Set([...scan.withheld, ...headers.map(h => h.filename)].map(name => name.normalize().toLowerCase()));
  const taken = (name: string) => occupied.has(name.normalize().toLowerCase());
  if (previous) {
    const original = await readMemoryRecord(dir, filename);
    if (original.status !== 'found' || original.digest !== previous.digest) throw new MemoryReadError('Memory changed');
    const created = original.parsed.fields.created;
    let target = privateFilename(filename, created);
    const digest = memoryHash(entry.raw);
    const matching = (name: string) => headers.find(h => h.filename === name && h.digest === digest);
    if (taken(target) && !matching(target)) target = privateFilename(filename, created, original.digest);
    const existing = matching(target);
    if (taken(target) && !existing) throw new Error('Private filename already in use');
    stage(joinPath(dir, target), entry.raw, existing ?? null);
    stage(previous.filePath, null, previous);
    return target;
  }
  let target = filename;
  let count = 1;
  while (taken(target)) {
    if (!entry.isPrivate && headers.some(h => h.filename === target && !h.private)) {
      const saved = await readMemoryRecord(dir, target);
      if (saved.status !== 'found') throw new MemoryReadError('Cannot read memory file');
      const { fields, content, isPrivate } = saved.parsed;
      if (!isPrivate && content === entry.content && fields.name === entry.fields.name &&
        fields.description === entry.fields.description && fields.type === entry.fields.type) return target;
    }
    target = memoryCollisionFilename(filename, ++count, entry.isPrivate ? entry.fields.created : undefined);
  }
  const full = headers.length + scan.withheld.length >= MAX_MEMORY_FILES;
  const evict = full ? [...headers].reverse().find(h => !h.private) : undefined;
  if (full && !evict) throw new Error('No public memory to remove');
  stage(joinPath(dir, target), entry.raw, null);
  if (evict) stage(evict.filePath, null, evict);
  return target;
}

export function writeMemory(options: WriteMemoryOptions & {
  filename?: undefined; replaces?: undefined; extractionEpoch?: undefined;
}, stage?: StageMemoryChange): Promise<string>;
export function writeMemory(options: WriteMemoryOptions, stage?: StageMemoryChange, previous?: MemoryHeader): Promise<string | undefined>;
export async function writeMemory(options: WriteMemoryOptions, stage?: StageMemoryChange, previous?: MemoryHeader): Promise<string | undefined> {
  const { type, source = 'agent_explicit', workspacePath = null, private: isPrivate = false, replaces } = options;
  if (!isMemoryType(type)) throw new Error('Invalid memory type');
  if (options.filename !== undefined) assertMemoryFilename(options.filename);
  if (replaces !== undefined) assertMemoryFilename(replaces);

  // Derive defaults only after redaction so a truncated credential cannot reach the index.
  const sanitized = sanitizeMemoryFields(options);
  const { content, redactions } = sanitized;
  const name = isPrivate && (!sanitized.name || oldDefault(sanitized.name, content, 40))
    ? PRIVATE_MEMORY_NAME : memoryLine(sanitized.name || memoryPrefix(content, 40));
  const description = isPrivate && (!sanitized.description || oldDefault(sanitized.description, content, 80))
    ? PRIVATE_MEMORY_DESCRIPTION : memoryLine(sanitized.description || memoryPrefix(content, 80));
  if (!name.trim()) throw new Error('Invalid memory name');
  if (redactions.length) logger.info('Memory write redacted credential-shaped content', { redactions });
  if (!options.bypassScan) await checkMemoryFields(content, name, description);

  const now = Date.now();
  const created = options.created ?? now;
  const filename = options.filename ?? (isPrivate ? privateFilename(generateMemoryId(), created) : toMemoryFilename(type, name, content));
  assertMemoryFilename(filename);
  const data = `---
name: ${name}
description: ${description}
type: ${type}
source: ${source}
created: ${created}
updated: ${options.updated ?? now}
accessCount: ${options.accessCount ?? 0}
private: ${isPrivate ? 'true' : 'false'}
---

${content}
`;
  const parsed = await readMemoryEntry(async () => data);
  if (parsed.status !== 'present' || parsed.fields.type !== type || parsed.isPrivate !== isPrivate) {
    throw new Error('Invalid memory header');
  }
  if (stage) {
    if (previous?.filename !== options.filename) throw new Error('Missing memory revision');
    return invalidateAfterWrite(workspacePath, stageWrite(await getMemoryDir(workspacePath), filename, parsed, stage, previous));
  }
  if (options.filename !== undefined) {
    const entry = await editable(filename, workspacePath);
    if (!entry) return;
    if (options.originalHash !== undefined && memoryHash(entry.raw) !== options.originalHash) throw new Error('Memory changed');
    if (isPrivate && !isPrivateFilename(filename)) {
      return invalidateAfterWrite(workspacePath, markPrivate(workspacePath, filename, memoryHash(entry.raw), data));
    }
    return edit(filename, workspacePath, entry, data);
  }
  await getMemoryDir(workspacePath);
  return invalidateAfterWrite(workspacePath, invoke<string>('memory_save', {
    workspacePath, filename, content: data, replaces, replacesHash: options.replacesHash, importHash: options.importHash,
    extractionEpoch: options.extractionEpoch,
  }));
}

export async function setMemoryDescription(filename: string, description: string, workspacePath: string | null = null) {
  const entry = await editable(filename, workspacePath);
  if (entry) await edit(filename, workspacePath, entry, updateFields(entry, { description: memoryLine(description) }));
}

export async function setMemoryPrivate(filename: string, isPrivate: boolean, workspacePath: string | null = null) {
  const entry = await editable(filename, workspacePath);
  if (!entry) return;
  if (isPrivate) return invalidateAfterWrite(workspacePath, markPrivate(workspacePath, filename, memoryHash(entry.raw)));
  return edit(filename, workspacePath, entry, updateFields(entry, { private: 'false' }));
}

export async function touchMemory(filePath: string, workspacePath: string | null = null): Promise<void> {
  const filename = getBaseName(filePath);
  const entry = await editable(filename, workspacePath);
  if (entry) await edit(filename, workspacePath, entry, recordMemoryAccess(entry.raw, entry, Date.now()), true);
}

export async function confirmMemory(filename: string, workspacePath: string | null = null) {
  assertMemoryFilename(filename);
  await getMemoryDir(workspacePath);
  return invoke<MemoryConfirmation | undefined>('memory_snapshot', { workspacePath, filename });
}

export async function deleteMemory(filename: string, workspacePath: string | null = null, automatic = false,
  confirmation?: MemoryConfirmation): Promise<void> {
  assertMemoryFilename(filename);
  const item = confirmation ?? await confirmMemory(filename, workspacePath);
  if (!item) return;
  await invalidateAfterWrite(workspacePath, deleteProjectEntry(workspacePath, 'memory/' + filename, undefined,
    { ...(automatic && { automatic }), confirmed: [item] }));
}

export async function snapshotMemories(workspacePath: string | null = null) {
  await getMemoryDir(workspacePath);
  return invoke<(MemoryHeader & MemoryConfirmation)[]>('memory_snapshot', { workspacePath });
}

export async function clearAllMemories(workspacePath: string | null = null, selection?: MemoryConfirmation[] | StageMemoryChange) {
  if (typeof selection === 'function') {
    const scan = await scanMemoryAt(await getMemoryDir(workspacePath));
    const headers = readableHeaders(scan);
    if (scan.withheld.length) throw new MemoryReadError('Cannot confirm every memory');
    for (const header of headers) selection(header.filePath, null, header);
    invalidateScanCache(workspacePath);
    return headers.length;
  }
  const items = selection ?? await snapshotMemories(workspacePath);
  const confirmed = items.map(({ filename, identity, digest }) => ({ filename, identity, digest }));
  return invalidateAfterWrite(workspacePath, deleteProjectEntry(workspacePath, 'memory', undefined, { confirmed }));
}
