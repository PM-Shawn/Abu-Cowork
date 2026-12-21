import { invoke } from '@tauri-apps/api/core';
import { readMemoryBytes } from './lookup';
import { getBaseName, joinPath } from '@/utils/pathUtils';
import { scanContent, evaluate, ContentSafetyError } from '../safety/contentGuard';
import { sanitizeMemoryFields } from './sanitize';
import { createLogger } from '../logging/logger';
import { getMemoryDir } from './paths';
import { deleteProjectEntry, markPrivate } from './projectAccess';
import { readMemoryEntry, updateFields, type MemoryEntry } from './memoryEntry';
import { privateFilename, memoryHash, isPrivateFilename } from './privateMemory';
import type { MemoryType, MemorySource, MemoryHeader, MemoryConfirmation } from './types';
import {
  assertMemoryFilename, isMemoryType, toMemoryFilename, generateMemoryId,
  memoryLine, memoryPrefix, oldDefault, PRIVATE_MEMORY_NAME, PRIVATE_MEMORY_DESCRIPTION,
} from './types';

const logger = createLogger('memdir-write');

async function editable(filename: string, workspacePath: string | null) {
  assertMemoryFilename(filename);
  const dir = await getMemoryDir(workspacePath);
  await invoke('memory_check', { workspacePath, filename });
  const entry = await readMemoryEntry(async () => (await readMemoryBytes(joinPath(dir, filename))).raw);
  if (entry.status === 'missing') return;
  if (entry.status === 'unreadable') throw entry.error;
  if (entry.status === 'invalid') throw new Error('Invalid memory');
  return entry;
}

function edit(filename: string, workspacePath: string | null, entry: MemoryEntry, content: string, touch = false) {
  return invoke<string>('memory_save', { workspacePath, filename, content, originalHash: memoryHash(entry.raw), touch });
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

export function writeMemory(options: WriteMemoryOptions & {
  filename?: undefined; replaces?: undefined; extractionEpoch?: undefined;
}): Promise<string>;
export function writeMemory(options: WriteMemoryOptions): Promise<string | undefined>;
export async function writeMemory(options: WriteMemoryOptions): Promise<string | undefined> {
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

  if (!options.bypassScan) {
    const { getSettingsReader } = await import('../agent/ports/settingsReader');
    const safety = getSettingsReader().getSnapshot().safety;
    if (safety.enableContentGuard) {
      const scan = scanContent(content, { bypass: new Set(safety.bypass) });
      if (evaluate(scan, 'memory') === 'block') throw new ContentSafetyError(scan, 'memory');
    }
  }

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
  if (options.filename !== undefined) {
    const entry = await editable(filename, workspacePath);
    if (!entry) return;
    if (options.originalHash !== undefined && memoryHash(entry.raw) !== options.originalHash) throw new Error('Memory changed');
    if (isPrivate && !isPrivateFilename(filename)) {
      return markPrivate(workspacePath, filename, memoryHash(entry.raw), data);
    }
    return edit(filename, workspacePath, entry, data);
  }
  await getMemoryDir(workspacePath);
  return invoke<string>('memory_save', {
    workspacePath, filename, content: data, replaces, replacesHash: options.replacesHash, importHash: options.importHash,
    extractionEpoch: options.extractionEpoch,
  });
}

export async function setMemoryDescription(filename: string, description: string, workspacePath: string | null = null) {
  const entry = await editable(filename, workspacePath);
  if (entry) await edit(filename, workspacePath, entry, updateFields(entry, { description: memoryLine(description) }));
}

export async function setMemoryPrivate(filename: string, isPrivate: boolean, workspacePath: string | null = null) {
  const entry = await editable(filename, workspacePath);
  if (!entry) return;
  if (isPrivate) return markPrivate(workspacePath, filename, memoryHash(entry.raw));
  return edit(filename, workspacePath, entry, updateFields(entry, { private: 'false' }));
}

export async function touchMemory(filePath: string, workspacePath: string | null = null): Promise<void> {
  const filename = getBaseName(filePath);
  const entry = await editable(filename, workspacePath);
  if (!entry) return;
  await edit(filename, workspacePath, entry, updateFields(entry, {
    accessCount: String((Number(entry.fields.accessCount) || 0) + 1),
    updated: String(Date.now()),
  }), true);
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
  await deleteProjectEntry(workspacePath, 'memory/' + filename, undefined, { ...(automatic && { automatic }), confirmed: [item] });
}

export async function snapshotMemories(workspacePath: string | null = null) {
  await getMemoryDir(workspacePath);
  return invoke<(MemoryHeader & MemoryConfirmation)[]>('memory_snapshot', { workspacePath });
}

export async function clearAllMemories(workspacePath: string | null = null, selection?: MemoryConfirmation[]) {
  const items = selection ?? await snapshotMemories(workspacePath);
  const confirmed = items.map(({ filename, identity, digest }) => ({ filename, identity, digest }));
  return deleteProjectEntry(workspacePath, 'memory', undefined, { confirmed });
}
