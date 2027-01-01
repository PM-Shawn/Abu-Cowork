/**
 * The saved formats and the rules of what a turn changed on disk
 * (`turnChanges.ts`, which names the files) and of restoring it before a redo
 * (`redoRestore.ts`). The computer and the cloud server run this same code over
 * files each reads and writes itself; this module touches none.
 */
import { diffTexts, MAX_COMPARABLE_TEXT_BYTES } from '@/core/files/fileChange';
import { utf8Length } from '@/core/files/fileChangeBudget';
import type { WorkspaceFileEntry } from '@/core/files/workspaceFileWalk';
import type { FileChangeHunk } from '@/types/fileChange';
import { isAbsoluteFilePath, jsonValueOf, sha256Hex, type TurnUndoEntry, type TurnUndoRecord } from './turnUndoRecord';

/** Files kept in one saved turn; the rest are counted in `moreFiles`. */
export const MAX_TURN_FILES = 500;
/** A file larger than this on either side is listed without line counts. */
export const MAX_TURN_FILE_BYTES = MAX_COMPARABLE_TEXT_BYTES;
/** Hunk lines one saved turn holds. */
export const MAX_TURN_HUNK_LINES = 20000;
/** Serialized hunk bytes one saved turn holds. */
export const MAX_TURN_HUNK_BYTES = 5 * 1024 * 1024;
/** Bytes of before and after copies one conversation keeps; beyond it the oldest turns lose theirs. */
export const MAX_CONVERSATION_COPY_BYTES = 200 * 1024 * 1024;

export const FORMAT_VERSION = 1 as const;
export const INDEX_FILENAME = 'index.json';
export const BEFORE_DIRNAME = 'before';
export const AFTER_DIRNAME = 'after';
export const MANIFEST_FILENAME = 'manifest.json';
export const UNDO_FILENAME = 'undo.json';

export interface TurnChangedFile {
  /** Absolute, '/' separators. */
  path: string;
  /** Relative to the workspace; '~/…' under home; absolute otherwise. */
  display: string;
  status: 'created' | 'modified' | 'deleted';
  /** Absent for a file without a line comparison. */
  added?: number;
  deleted?: number;
  hunks?: FileChangeHunk[];
}

export interface TurnChanges {
  loopId: string;
  /** Sorted by display path, at most MAX_TURN_FILES. */
  files: TurnChangedFile[];
  /** Changed files beyond the ones kept. */
  moreFiles?: number;
  /** Counts over every changed file, kept or not. */
  total: number;
  added: number;
  deleted: number;
}

/** One file of a turn as the index lists it. */
export interface TurnIndexFile {
  path: string;
  display: string;
  status: TurnChangedFile['status'];
  /** The line counts of `TurnChangedFile`; absent for a file without a line comparison. */
  added?: number;
  deleted?: number;
}

export interface TurnIndexEntry {
  total: number;
  added: number;
  deleted: number;
  /** File name of the first file by display path. */
  firstFile: string;
  /** The files of `TurnChanges.files`, in its order and within the same limit. */
  files: TurnIndexFile[];
  /** Files of the turn that can be restored; absent when there is none. */
  restorable?: number;
  /** True while the turn is undone. */
  undone?: boolean;
  /**
   * For an undone turn whose copies were removed to keep the copy limit, which
   * leaves it with nothing to restore: how many files the undo restored.
   */
  undoneCount?: number;
  /** With `undoneCount` 1: the name of that file. */
  undoneName?: string;
  /** The turn's place in the order restorable turns were settled; the lowest is the oldest. */
  settledAt?: number;
  /** Bytes of the copies the turn keeps on disk. */
  copyBytes?: number;
  /** A write-back's turn: its copies are kept with its record and outside the copy limit. */
  writeBack?: true;
}

/** loopId → totals of a turn that changed at least one file. */
export type TurnIndex = Record<string, TurnIndexEntry>;

export interface ManifestEntry {
  path: string;
  originalPath?: string;
  hash: string;
  state: 'file' | 'absent' | 'oversized';
}

export interface BeforeManifest {
  version: typeof FORMAT_VERSION;
  loopId: string;
  workspaceRoots: string[];
  entries: ManifestEntry[];
}

/** What a path holds. */
export type FileSide =
  | { state: 'absent' }
  | { state: 'oversized' }
  | { state: 'file'; bytes: Uint8Array };

// ── Saved formats ────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

export function parseManifest(text: string): BeforeManifest {
  const value: unknown = JSON.parse(text);
  if (
    !isRecord(value)
    || value.version !== FORMAT_VERSION
    || typeof value.loopId !== 'string'
    || !Array.isArray(value.workspaceRoots)
    || !value.workspaceRoots.every((root: unknown) => typeof root === 'string' && isAbsoluteFilePath(root))
    || !Array.isArray(value.entries)
  ) {
    throw new Error('Turn changes manifest is not in the saved format');
  }
  const entries = value.entries.map((entry: unknown): ManifestEntry => {
    if (
      !isRecord(entry)
      || typeof entry.path !== 'string'
      || !isAbsoluteFilePath(entry.path)
      || (entry.originalPath !== undefined && (typeof entry.originalPath !== 'string' || !isAbsoluteFilePath(entry.originalPath)))
      || typeof entry.hash !== 'string'
      || !/^[0-9a-f]{16}$/.test(entry.hash)
      || !(entry.state === 'file' || entry.state === 'absent' || entry.state === 'oversized')
    ) {
      throw new Error('Turn changes manifest entry is not in the saved format');
    }
    return { path: entry.path, ...(entry.originalPath !== undefined ? { originalPath: entry.originalPath } : {}), hash: entry.hash, state: entry.state };
  });
  return { version: FORMAT_VERSION, loopId: value.loopId, workspaceRoots: value.workspaceRoots as string[], entries };
}

function isIndexFile(value: unknown): value is TurnIndexFile {
  return isRecord(value)
    && typeof value.path === 'string'
    && isAbsoluteFilePath(value.path)
    && typeof value.display === 'string'
    && (value.status === 'created' || value.status === 'modified' || value.status === 'deleted')
    && (value.added === undefined || isCount(value.added))
    && (value.deleted === undefined || isCount(value.deleted));
}

function indexFileOf(value: TurnIndexFile): TurnIndexFile {
  return {
    path: value.path,
    display: value.display,
    status: value.status,
    ...(value.added !== undefined ? { added: value.added } : {}),
    ...(value.deleted !== undefined ? { deleted: value.deleted } : {}),
  };
}

export interface ParsedTurnIndex {
  index: TurnIndex;
  /** Turns of an index written before entries had a file list; theirs is empty until it is filled in. */
  withoutFiles: string[];
  /**
   * Turns of an index written before the file list carried line counts: the
   * entry counts lines, and no file of its list does.
   */
  withoutCounts: string[];
}

/** The index `text` holds, or null when it is no JSON or not in the saved format. */
export function parseTurnIndex(text: string): ParsedTurnIndex | null {
  const value = jsonValueOf(text);
  if (!isRecord(value) || value.version !== FORMAT_VERSION || !isRecord(value.turns)) return null;
  const index: TurnIndex = {};
  const withoutFiles: string[] = [];
  const withoutCounts: string[] = [];
  for (const [loopId, entry] of Object.entries(value.turns)) {
    if (
      !isRecord(entry)
      || !isCount(entry.total)
      || !isCount(entry.added)
      || !isCount(entry.deleted)
      || typeof entry.firstFile !== 'string'
      || !(entry.files === undefined || (Array.isArray(entry.files) && entry.files.every(isIndexFile)))
      || !(entry.restorable === undefined || isCount(entry.restorable))
      || !(entry.undone === undefined || typeof entry.undone === 'boolean')
      || !(entry.settledAt === undefined || isCount(entry.settledAt))
      || !(entry.copyBytes === undefined || isCount(entry.copyBytes))
      || !(entry.undoneCount === undefined || isCount(entry.undoneCount))
      || !(entry.undoneName === undefined || typeof entry.undoneName === 'string')
      || !(entry.writeBack === undefined || entry.writeBack === true)
    ) {
      return null;
    }
    if (entry.files === undefined) withoutFiles.push(loopId);
    const files = (entry.files as TurnIndexFile[] | undefined)?.map(indexFileOf) ?? [];
    if (files.length > 0 && entry.added + entry.deleted > 0 && files.every((file) => file.added === undefined && file.deleted === undefined)) {
      withoutCounts.push(loopId);
    }
    const totals = { total: entry.total, added: entry.added, deleted: entry.deleted, firstFile: entry.firstFile, files };
    if (entry.restorable) {
      index[loopId] = {
        ...totals,
        restorable: entry.restorable,
        ...(entry.undone ? { undone: true } : {}),
        settledAt: entry.settledAt ?? 0,
        copyBytes: entry.copyBytes ?? 0,
        ...(entry.writeBack ? { writeBack: true as const } : {}),
      };
    } else if (entry.undone && entry.undoneCount) {
      index[loopId] = {
        ...totals,
        undone: true,
        undoneCount: entry.undoneCount,
        ...(entry.undoneCount === 1 && entry.undoneName !== undefined ? { undoneName: entry.undoneName } : {}),
      };
    } else {
      index[loopId] = totals;
    }
  }
  return { index, withoutFiles, withoutCounts };
}

/** The saved turn `text` holds, or null when it is no JSON or not in the saved format. */
export function parseTurnChanges(text: string): TurnChanges | null {
  const value = jsonValueOf(text);
  if (
    !isRecord(value)
    || typeof value.loopId !== 'string'
    || !Array.isArray(value.files)
    || !isCount(value.total)
    || !isCount(value.added)
    || !isCount(value.deleted)
    || !(value.moreFiles === undefined || isCount(value.moreFiles))
  ) {
    return null;
  }
  for (const file of value.files as unknown[]) {
    if (
      !isRecord(file)
      || typeof file.path !== 'string'
      || typeof file.display !== 'string'
      || !(file.status === 'created' || file.status === 'modified' || file.status === 'deleted')
      || !(file.added === undefined || isCount(file.added))
      || !(file.deleted === undefined || isCount(file.deleted))
      || !(file.hunks === undefined || (Array.isArray(file.hunks) && file.hunks.every(isSavedHunk)))
    ) {
      return null;
    }
  }
  return value as unknown as TurnChanges;
}

function isSavedHunk(value: unknown): value is FileChangeHunk {
  return isRecord(value)
    && isCount(value.oldStart)
    && isCount(value.oldLines)
    && isCount(value.newStart)
    && isCount(value.newLines)
    && Array.isArray(value.lines)
    && value.lines.every((line: unknown) => typeof line === 'string' && /^[ +-]/.test(line));
}

// ── The index ────────────────────────────────────────────────────────────

export function fileNameOf(display: string): string {
  return display.slice(display.lastIndexOf('/') + 1);
}

/** What the index says about a turn's undo record. */
export interface TurnUndoMarks {
  restorable: number;
  undone: boolean;
  copyBytes: number;
  writeBack: boolean;
}

export function undoMarksOf(record: TurnUndoRecord, copyBytes: number): TurnUndoMarks {
  return { restorable: record.entries.length, undone: record.state === 'undone', copyBytes, writeBack: record.copies === 'writeBack' };
}

/**
 * Puts a turn into `index`: its totals and, with `marks` that name a file to
 * restore, the marks and the turn's place in settle order. A turn that already
 * has a place keeps it; a new one goes after every other.
 */
export function putIndexEntry(index: TurnIndex, loopId: string, entry: TurnIndexEntry, marks: TurnUndoMarks | null): void {
  const totals = { total: entry.total, added: entry.added, deleted: entry.deleted, firstFile: entry.firstFile, files: entry.files };
  if (!marks || marks.restorable === 0) {
    index[loopId] = totals;
    return;
  }
  const latest = Object.values(index).reduce((max, other) => Math.max(max, other.settledAt ?? 0), 0);
  index[loopId] = {
    ...totals,
    restorable: marks.restorable,
    ...(marks.undone ? { undone: true } : {}),
    settledAt: index[loopId]?.settledAt ?? latest + 1,
    copyBytes: marks.copyBytes,
    ...(marks.writeBack ? { writeBack: true as const } : {}),
  };
}

export function indexFilesOf(turn: TurnChanges): TurnIndexFile[] {
  return turn.files.map(indexFileOf);
}

export function indexEntryOf(turn: TurnChanges): TurnIndexEntry {
  return {
    total: turn.total,
    added: turn.added,
    deleted: turn.deleted,
    firstFile: fileNameOf(turn.files[0].display),
    files: indexFilesOf(turn),
  };
}

/** The turns that lose their copies so the conversation keeps at most `limitBytes`: those settled longest ago. */
export function turnsOverCopyLimit(index: TurnIndex, limitBytes: number): string[] {
  const kept = Object.entries(index)
    .filter(([, entry]) => entry.restorable && !entry.writeBack)
    .sort(([, a], [, b]) => (a.settledAt ?? 0) - (b.settledAt ?? 0));
  let bytes = kept.reduce((sum, [, entry]) => sum + (entry.copyBytes ?? 0), 0);
  const dropped: string[] = [];
  for (const [loopId, entry] of kept) {
    if (bytes <= limitBytes) break;
    bytes -= entry.copyBytes ?? 0;
    dropped.push(loopId);
  }
  return dropped;
}

// ── What a turn changed ──────────────────────────────────────────────────

export function isInside(root: string, path: string): boolean {
  return path.startsWith(`${root}/`);
}

/** `absolute` relative to the workspace, or null when it is outside every spelling of it. */
export function workspaceRelativePath(absolute: string, workspaceRoots: readonly string[]): string | null {
  for (const root of workspaceRoots) {
    if (isInside(root, absolute)) return absolute.slice(root.length + 1);
  }
  return null;
}

export function compareDisplay(a: { display: string }, b: { display: string }): number {
  return a.display < b.display ? -1 : a.display > b.display ? 1 : 0;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function decodeText(side: FileSide): string | null {
  if (side.state === 'absent') return '';
  if (side.state === 'oversized') return null;
  // ignoreBOM keeps a byte order mark as a character, as the file tools see it.
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(side.bytes);
}

export interface HunkBudget {
  lines: number;
  bytes: number;
}

function hunkLineCount(hunks: FileChangeHunk[]): number {
  return hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0);
}

/**
 * The entry of one captured path, or null when its content ends the turn as it
 * began. A file whose hunks do not fit in what is left of the turn's hunk
 * budget keeps its line counts and is saved without hunks.
 */
export function compareSides(
  path: string,
  display: string,
  before: FileSide,
  after: FileSide,
  budget: HunkBudget,
): TurnChangedFile | null {
  if (before.state === 'absent' && after.state === 'absent') return null;
  if (before.state === 'file' && after.state === 'file' && sameBytes(before.bytes, after.bytes)) return null;
  const status: TurnChangedFile['status'] = before.state === 'absent' ? 'created' : after.state === 'absent' ? 'deleted' : 'modified';
  const uncounted: TurnChangedFile = { path, display, status };

  const beforeText = decodeText(before);
  const afterText = decodeText(after);
  if (beforeText === null || afterText === null) return uncounted;
  const diff = diffTexts(beforeText, afterText);
  if (!diff || diff.hunks.length === 0) return uncounted;

  const lines = hunkLineCount(diff.hunks);
  const bytes = utf8Length(JSON.stringify(diff.hunks));
  if (budget.lines + lines > MAX_TURN_HUNK_LINES || budget.bytes + bytes > MAX_TURN_HUNK_BYTES) {
    return { path, display, status, added: diff.added, deleted: diff.deleted };
  }
  budget.lines += lines;
  budget.bytes += bytes;
  return { path, display, status, added: diff.added, deleted: diff.deleted, hunks: diff.hunks };
}

/**
 * Files whose presence, size or modification time differs between two lists
 * of the workspace under `root`. `alreadyCompared` holds the workspace-relative
 * paths that were compared by content and are left out here.
 */
export function compareWorkspaceLists(
  root: string,
  before: WorkspaceFileEntry[],
  after: WorkspaceFileEntry[],
  alreadyCompared: ReadonlySet<string>,
): TurnChangedFile[] {
  const changed: TurnChangedFile[] = [];
  const add = (relative: string, status: TurnChangedFile['status']): void => {
    if (alreadyCompared.has(relative)) return;
    changed.push({ path: `${root}/${relative}`, display: relative, status });
  };
  const beforeByPath = new Map(before.map((entry) => [entry.path, entry]));
  for (const entry of after) {
    const earlier = beforeByPath.get(entry.path);
    if (!earlier) add(entry.path, 'created');
    else if (earlier.size !== entry.size || earlier.mtimeMs !== entry.mtimeMs) add(entry.path, 'modified');
    beforeByPath.delete(entry.path);
  }
  for (const relative of beforeByPath.keys()) add(relative, 'deleted');
  return changed;
}

/** The undo entry of a changed path, or null when either side is larger than a copy may be. */
export async function undoEntryOf(entry: ManifestEntry, before: FileSide, after: FileSide): Promise<TurnUndoEntry | null> {
  if (before.state === 'oversized' || after.state === 'oversized') return null;
  return {
    path: entry.path,
    hash: entry.hash,
    before: before.state,
    after: after.state,
    ...(before.state === 'file' ? { beforeSha256: await sha256Hex(before.bytes) } : {}),
    ...(after.state === 'file' ? { afterSha256: await sha256Hex(after.bytes) } : {}),
  };
}

/** The saved form of a turn that changed `changed`. */
export function turnChangesOf(loopId: string, changed: readonly TurnChangedFile[]): TurnChanges {
  const files = [...changed].sort(compareDisplay);
  const kept = files.slice(0, MAX_TURN_FILES);
  return {
    loopId,
    files: kept,
    ...(files.length > kept.length ? { moreFiles: files.length - kept.length } : {}),
    total: files.length,
    added: files.reduce((sum, file) => sum + (file.added ?? 0), 0),
    deleted: files.reduce((sum, file) => sum + (file.deleted ?? 0), 0),
  };
}

// ── Restoring the files of the turns a redo deletes ──────────────────────

export type TurnUndoSkipReason = 'by-command' | 'changed-since' | 'too-large' | 'folder-gone' | 'not-authorized';

/** What a path held at one end of a turn: a file, with the SHA-256 of its content, or nothing. */
export interface RecordedSide {
  kind: 'file' | 'absent';
  sha256: string | undefined;
}

/** One turn of a file's chain: its record, the file's entry in it, and what the file held when the turn began and ended. */
export interface ChainLink {
  loopId: string;
  record: TurnUndoRecord;
  entry: TurnUndoEntry;
  start: RecordedSide;
  /** For a turn that already undid this file, what the undo wrote: its start. */
  end: RecordedSide;
}

/** A turn that changed a file, with its record and the file's entry in it, when it has them. */
interface ChainTurn {
  loopId: string;
  record: TurnUndoRecord | null;
  entry: TurnUndoEntry | undefined;
}

type RecordedTurn = ChainTurn & { record: TurnUndoRecord };

/** A file with the turns that changed it, in conversation order. */
export interface FileChain {
  path: string;
  display: string;
  turns: ChainTurn[];
}

/** One of the turns a redo deletes: the files it lists as changed and its undo record, when that can be read. */
export interface DeletedTurn {
  loopId: string;
  files: readonly TurnChangedFile[];
  record: TurnUndoRecord | null;
}

/**
 * The verdict on one file. 'restore': it is written with `target`, which is
 * the start of the first link. 'in-place': it already holds `target`.
 * 'skip': it is left as it is, for `reason`.
 */
export type JudgedFile<Current> =
  | { path: string; display: string; verdict: 'restore'; chain: ChainLink[]; target: RecordedSide; current: Current }
  | { path: string; display: string; verdict: 'in-place'; chain: ChainLink[]; target: RecordedSide }
  | { path: string; display: string; verdict: 'skip'; reason: TurnUndoSkipReason };

/** What the judge asks about the disk. */
export interface JudgeAccess<Current> {
  /** Whether the folder the file at `path` belongs in is there. */
  folderExists(path: string): Promise<boolean>;
  read(path: string): Promise<Current>;
  /** Whether what was read is `side`. */
  holds(current: Current, side: RecordedSide): Promise<boolean>;
  /** Whether the copy of what the file held before the turn of `link` is kept. */
  hasBeforeCopy(link: ChainLink): Promise<boolean>;
  authorize(path: string): Promise<boolean>;
}

/** Every file the turns changed, each with its turns. */
export function chainsOf(turns: readonly DeletedTurn[]): FileChain[] {
  const chains = new Map<string, { display: string | undefined; turns: ChainTurn[] }>();
  for (const { loopId, files, record } of turns) {
    const entries = new Map((record?.entries ?? []).map((entry) => [entry.path, entry]));
    const displays = new Map(files.map((file) => [file.path, file.display]));
    for (const path of new Set([...displays.keys(), ...entries.keys(), ...(record?.tooLarge ?? [])])) {
      const chain = chains.get(path) ?? { display: undefined, turns: [] };
      chain.display ??= displays.get(path);
      chain.turns.push({ loopId, record, entry: entries.get(path) });
      chains.set(path, chain);
    }
  }
  return [...chains].map(([path, chain]) => ({ path, display: chain.display ?? path, turns: chain.turns }));
}

/** Whether the turn has already undone its change to the entry's file. */
export function undidEntry(record: TurnUndoRecord, entry: TurnUndoEntry): boolean {
  return record.state === 'undone' && entry.last === 'done';
}

function linkOf(loopId: string, record: TurnUndoRecord, entry: TurnUndoEntry): ChainLink {
  const start: RecordedSide = { kind: entry.before, sha256: entry.beforeSha256 };
  const end: RecordedSide = undidEntry(record, entry) ? start : { kind: entry.after, sha256: entry.afterSha256 };
  return { loopId, record, entry, start, end };
}

function sameSide(a: RecordedSide, b: RecordedSide): boolean {
  return a.kind === b.kind && a.sha256 === b.sha256;
}

/**
 * Judges one file by its chain; the first rule that applies decides. A file
 * one of whose turns has no readable undo record cannot go back to what it
 * held before the first turn, and gives null: it is neither listed nor written.
 */
export async function judgeFile<Current>({ path, display, turns }: FileChain, disk: JudgeAccess<Current>): Promise<JudgedFile<Current> | null> {
  const recorded = turns.filter((turn): turn is RecordedTurn => turn.record !== null);
  if (recorded.length < turns.length) return null;
  const skip = (reason: TurnUndoSkipReason): JudgedFile<Current> => ({ path, display, verdict: 'skip', reason });

  const chain: ChainLink[] = [];
  for (const turn of recorded) {
    if (!turn.entry) return skip(turn.record.tooLarge?.includes(path) ? 'too-large' : 'by-command');
    chain.push(linkOf(turn.loopId, turn.record, turn.entry));
  }
  for (let i = 1; i < chain.length; i++) {
    if (!sameSide(chain[i - 1].end, chain[i].start)) return skip('changed-since');
  }
  if (!(await disk.folderExists(path))) return skip('folder-gone');

  const target = chain[0].start;
  const current = await disk.read(path);
  if (await disk.holds(current, target)) return { path, display, verdict: 'in-place', chain, target };
  if (!(await disk.holds(current, chain[chain.length - 1].end))) return skip('changed-since');
  if (target.kind === 'file' && !(await disk.hasBeforeCopy(chain[0]))) return skip('changed-since');
  if (!(await disk.authorize(path))) return skip('not-authorized');
  return { path, display, verdict: 'restore', chain, target, current };
}
