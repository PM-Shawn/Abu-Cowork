/**
 * Restoring the files a redo takes back: the ones the redone turn and the
 * later turns it deletes changed.
 *
 * The undo records of those turns are merged per file into the chain of turns
 * that changed it, in conversation order. A file is given what it held before
 * the first turn of its chain, in one write, and only while each turn of the
 * chain began with what the turn before it left and the file still holds what
 * the last one left: a file someone else changed between or after the turns is
 * left as it is.
 *
 * A write-back of cloud results is a turn of its own, whose copies the main
 * process keeps (`turnCopies.ts`): it reads and writes each file that such a
 * turn changed.
 *
 * The work runs in the conversation's settle queue, like an undo.
 */
import { exists, mkdir, readFile, writeFile } from '@tauri-apps/plugin-fs';
import { invoke } from '@tauri-apps/api/core';
import { inspectTurnFile, restoreTurnFile, type FolderSide, type TurnFileNow } from '@/core/cloud/turnCopies';
import { exists as fileExists } from '@/core/tools/fsBridge';
import { writeFileAtomic } from '@/utils/atomicFs';
import { getParentDir } from '@/utils/pathUtils';
import { assertConversationId } from './conversationPaths';
import {
  assertLoopId,
  changesDir,
  enqueue,
  ensureRecovered,
  hasOpenTurn,
  loadUndoRecord,
  readCurrentSide,
  readTurnChanges,
  readTurnIndex,
  saveUndoRecord,
  turnCopyPath,
  whenTurnsEnded,
  type FileSide,
} from './turnChanges';
import { chainsOf, compareDisplay, judgeFile, undidEntry, type DeletedTurn, type FileChain, type JudgedFile, type RecordedSide } from './turnRules';
import {
  actionOf,
  holds,
  TurnUndoRefusedError,
  withLast,
  type PlannedFile,
  type SkippedFile,
  type TurnUndoAction,
  type TurnUndoFailure,
  type TurnUndoOptions,
  type TurnUndoPlan,
  type TurnUndoResult,
} from './turnUndo';
import { sha256Hex, type TurnUndoEntry, type TurnUndoRecord } from './turnUndoRecord';

export interface RedoOptions extends TurnUndoOptions {
  /** The write-backs among the turns that also wrote results of turns that stay (`removedChanges`). */
  mixed?: readonly string[];
  /**
   * For a conversation in the cloud: what the server gives a file, by its path
   * here. The server has the content, so no copy here is needed, and it knows
   * what the file held between two runs of one write-back.
   */
  serverTarget?: (path: string) => RecordedSide | undefined;
}

type Judged = JudgedFile<FileSide | TurnFileNow>;
type Skipped = Omit<Extract<Judged, { verdict: 'skip' }>, 'reason'> & Pick<SkippedFile, 'reason'>;

/** The verdict on one file, with what a restore does to its path and whether a turn that ran on this computer changed it. */
export type RedoFile = { ranHere: boolean } & (
  | (Extract<Judged, { verdict: 'restore' }> & { action: TurnUndoAction })
  | Extract<Judged, { verdict: 'in-place' }>
  | Skipped
);

export interface RedoAssessment {
  dir: string;
  /** The undo records that could be read, by turn. */
  records: ReadonlyMap<string, TurnUndoRecord>;
  /** Sorted by display path. A file of a turn without a readable undo record is not among them. */
  files: RedoFile[];
}

type RestoringFile = Extract<RedoFile, { verdict: 'restore' }>;

/** 'changed': the file no longer holds what the last turn left, so it is left as it is. */
type RedoOutcome = 'done' | 'changed' | 'not-authorized';

const EMPTY_RESULT: TurnUndoResult = { done: 0, notDone: [] };

/** Rejects a malformed id, and a list that names a turn twice. */
function assertLoopIds(loopIds: readonly string[]): void {
  for (const loopId of loopIds) assertLoopId(loopId);
  if (new Set(loopIds).size !== loopIds.length) throw new Error('Redo loop ids repeat');
}

/** Rejects a confirmation that names a file twice. */
function assertConfirmedPaths(confirmed: readonly string[]): void {
  if (new Set(confirmed).size !== confirmed.length) throw new Error('Redo confirmed paths repeat');
}

const isWriteBack = ({ record }: { record: TurnUndoRecord | null }): boolean => record?.copies === 'writeBack';

/** Whether what the main process read is `side`; a link counts as a file whose content is its target, as in a record. */
function holdsNow(now: TurnFileNow, side: RecordedSide): boolean {
  if (side.kind === 'absent') return now.kind === 'absent';
  return (now.kind === 'file' || now.kind === 'symlink') && now.sha256 === side.sha256;
}

/**
 * Judges one file of the computer by the turns that changed it (`judgeFile`).
 * When the first of them is a write-back that also wrote results of turns
 * that stay, only the server can tell what the file held between the two.
 */
async function judge(conversationId: string, dir: string, chain: FileChain, { authorize, mixed, serverTarget }: RedoOptions): Promise<RedoFile | null> {
  const { path, display } = chain;
  const ranHere = chain.turns.some((turn) => !isWriteBack(turn));
  let { turns } = chain;
  const [first, ...later] = turns;
  if (mixed?.includes(first.loopId)) {
    const target = serverTarget?.(path);
    if (!target) return { path, display, ranHere, verdict: 'skip', reason: 'written-together' };
    if (first.entry) turns = [{ ...first, entry: { ...first.entry, before: target.kind, beforeSha256: target.sha256 } }, ...later];
  }
  const writeBack = turns.find(isWriteBack);
  let now: TurnFileNow | undefined;
  const file = await judgeFile<FileSide | TurnFileNow>({ path, display, turns }, {
    folderExists: async () => {
      if (!writeBack) return fileExists(getParentDir(path));
      now = await inspectTurnFile(conversationId, writeBack.loopId, path);
      return now.kind !== 'folderGone';
    },
    read: async () => now ?? readCurrentSide(path),
    holds: async (current, side) => ('state' in current ? holds(current, side.kind, side.sha256) : holdsNow(current, side)),
    hasBeforeCopy: async (link) => {
      if (serverTarget) return true;
      if (!isWriteBack(link)) return exists(turnCopyPath(dir, link.loopId, 'before', link.entry.hash));
      const held = await inspectTurnFile(conversationId, link.loopId, path);
      return held.kind !== 'folderGone' && held.beforeKept;
    },
    authorize: async () => authorize(path),
  });
  if (file?.verdict !== 'restore') return file && { ...file, ranHere };
  // The file holds what the last link left, so that end is what the write starts from.
  return { ...file, ranHere, action: actionOf('undo', file.chain[file.chain.length - 1].end.kind, file.target.kind) };
}

/**
 * Merges the undo records of `loopIds`, in the order in which these turns
 * changed the files, into one verdict per file. Reads only; asks `authorize` about each file that would be
 * written. Turns that have nothing to restore give no file, without a read of
 * any turn. Runs in the conversation's settle queue, after `ensureRecovered`.
 */
export async function assessRedo(
  conversationId: string,
  loopIds: readonly string[],
  options: RedoOptions,
): Promise<RedoAssessment> {
  const dir = await changesDir(conversationId);
  const records = new Map<string, TurnUndoRecord>();
  const index = await readTurnIndex(conversationId);
  if (!loopIds.some((loopId) => index[loopId]?.restorable)) return { dir, records, files: [] };

  const turns: DeletedTurn[] = [];
  for (const loopId of loopIds) {
    if (!index[loopId]) continue;
    const turnFiles = (await readTurnChanges(conversationId, loopId))?.files ?? [];
    const record = await loadUndoRecord(dir, loopId);
    if (record) records.set(loopId, record);
    turns.push({ loopId, files: turnFiles, record });
  }

  const files: RedoFile[] = [];
  for (const chain of chainsOf(turns)) {
    const file = await judge(conversationId, dir, chain, options);
    if (file) files.push(file);
  }
  return { dir, records, files: files.sort(compareDisplay) };
}

/**
 * The verdicts of `assessRedo` right now. A turn of the conversation that is
 * still open, as the one just redone is until its run has released it, is
 * waited for and read after its settle.
 */
export async function judgeRedo(conversationId: string, loopIds: readonly string[], options: RedoOptions): Promise<RedoFile[]> {
  assertConversationId(conversationId);
  assertLoopIds(loopIds);
  const isPresent = options.isConversationPresent ?? (() => true);
  if (!isPresent()) return [];
  await ensureRecovered(conversationId);
  await whenTurnsEnded(conversationId);
  return enqueue(conversationId, async () => (isPresent() ? (await assessRedo(conversationId, loopIds, options)).files : []));
}

/**
 * What restoring the files of a redo would do right now: the turn being
 * redone and the later turns it deletes, `loopIds` in the order of `removedChanges`. Each
 * file is listed once, with what it held before the first of these turns
 * changed it as its target. Reads only. A file already at its target is not
 * listed, nor is one whose chain has a turn without a readable undo record.
 */
export async function planRedoRestore(
  conversationId: string,
  loopIds: readonly string[],
  options: RedoOptions,
): Promise<TurnUndoPlan> {
  const willRestore: PlannedFile[] = [];
  const wontRestore: SkippedFile[] = [];
  for (const file of await judgeRedo(conversationId, loopIds, options)) {
    if (file.verdict === 'restore') willRestore.push({ path: file.path, display: file.display, action: file.action });
    if (file.verdict === 'skip') wontRestore.push({ path: file.path, display: file.display, reason: file.reason });
  }
  return { willRestore, wontRestore };
}

function sideOf({ kind, sha256 }: RecordedSide): FolderSide {
  return kind === 'absent' ? { kind } : { kind, sha256: sha256! };
}

function bytesOf(side: FileSide): Uint8Array {
  if (side.state !== 'file') throw new Error('Redo file holds no content');
  return side.bytes;
}

/**
 * Gives one file its target in one write. The file is read again right before
 * the write and is left as it is unless it still holds what the last link
 * left. Every link that has not undone its change to the file first keeps
 * what its turn left under its own `after/`: the last one the content just
 * read, each earlier one the copy the next link kept before its turn. Putting
 * any of these turns back later therefore writes what that turn left, as after
 * undoing them one by one. Each copy written must hold the recorded content.
 * The main process does the same for a chain with a write-back.
 */
async function restoreChainFile(
  conversationId: string,
  dir: string,
  file: RestoringFile,
  authorize: TurnUndoOptions['authorize'],
): Promise<RedoOutcome> {
  const { chain, target } = file;
  if (chain.some(isWriteBack)) {
    if (!(await authorize(file.path))) return 'not-authorized';
    const outcome = await restoreTurnFile(conversationId, file.path, chain.map((link) => ({
      loopId: link.loopId, undone: undidEntry(link.record, link.entry),
      ...(isWriteBack(link) ? { writeBack: true } : { writeBack: false, start: sideOf(link.start), end: sideOf(link.end) }),
    })));
    return outcome === 'done' ? 'done' : 'changed';
  }
  const last = chain[chain.length - 1];
  const current = await readCurrentSide(file.path);
  if (!(await holds(current, last.end.kind, last.end.sha256))) return 'changed';
  if (!(await authorize(file.path))) return 'not-authorized';

  for (let i = 0; i < chain.length; i++) {
    const link = chain[i];
    if (undidEntry(link.record, link.entry) || link.end.kind !== 'file') continue;
    const bytes = i < chain.length - 1
      ? await readFile(turnCopyPath(dir, chain[i + 1].loopId, 'before', chain[i + 1].entry.hash))
      : bytesOf(current);
    if ((await sha256Hex(bytes)) !== link.end.sha256) throw new Error('Redo copy does not hold the recorded content');
    const kept = turnCopyPath(dir, link.loopId, 'after', link.entry.hash);
    await mkdir(getParentDir(kept), { recursive: true });
    await writeFile(kept, bytes);
  }

  if (file.action === 'trash') {
    await invoke('move_to_trash', { path: file.path });
    return 'done';
  }
  const first = chain[0];
  const bytes = await readFile(turnCopyPath(dir, first.loopId, 'before', first.entry.hash));
  if ((await sha256Hex(bytes)) !== target.sha256) throw new Error('Redo copy does not hold the recorded content');
  await writeFileAtomic(file.path, bytes, current.state === 'absent' ? 'create' : 'replace');
  return 'done';
}

/**
 * The latest result of one entry after a redo restored at least one file of
 * its turn: 'done' for a file at its target and for one the turn had already
 * undone, 'failed' for a file whose write was refused or failed, else
 * 'skipped'.
 */
function lastAfterRedo(record: TurnUndoRecord, entry: TurnUndoEntry, result: 'done' | 'failed' | undefined): TurnUndoEntry['last'] {
  if (result === 'done' || undidEntry(record, entry)) return 'done';
  return result === 'failed' ? 'failed' : 'skipped';
}

/**
 * Restores the files of a redo: of `loopIds`, in conversation order, the
 * files in `confirmed` that may still be restored, each with what it held
 * before the first of these turns changed it, in one write. A confirmed file
 * that already holds its target counts as restored and is not written; a
 * file that is no longer listed as restored is not written either. Each
 * turn with at least one restored file is recorded as undone, once; a turn
 * with none is left as it was. A turn of the conversation that is still open
 * is waited for and the files are read after its settle; rejects with
 * `TurnUndoRefusedError` when a turn opens before the queued work runs.
 */
export async function restoreForRedo(
  conversationId: string,
  loopIds: readonly string[],
  confirmed: readonly string[],
  options: RedoOptions,
): Promise<TurnUndoResult> {
  assertConversationId(conversationId);
  assertLoopIds(loopIds);
  assertConfirmedPaths(confirmed);
  const isPresent = options.isConversationPresent ?? (() => true);
  if (!isPresent()) return EMPTY_RESULT;
  await ensureRecovered(conversationId);
  await whenTurnsEnded(conversationId);
  return enqueue(conversationId, async () => {
    if (!isPresent()) return EMPTY_RESULT;
    if (hasOpenTurn(conversationId)) throw new TurnUndoRefusedError('turn-running');
    const { dir, records, files } = await assessRedo(conversationId, loopIds, options);
    const byPath = new Map(files.map((file) => [file.path, file]));

    const results = new Map<string, 'done' | 'failed'>();
    const notDone: TurnUndoFailure[] = [];
    let done = 0;
    for (const path of confirmed) {
      const file = byPath.get(path);
      if (!file) {
        notDone.push({ path, display: path, reason: 'write-failed' });
        continue;
      }
      if (file.verdict === 'in-place') {
        done += 1;
        results.set(path, 'done');
        continue;
      }
      if (file.verdict === 'skip') {
        // A write refused now fails the file, as a refusal inside the write does.
        if (file.reason === 'not-authorized') results.set(path, 'failed');
        notDone.push({ path, display: file.display, reason: file.reason === 'not-authorized' ? 'not-authorized' : 'write-failed' });
        continue;
      }
      // One file at a time; a file that fails leaves the others to run.
      const [outcome] = await Promise.allSettled([restoreChainFile(conversationId, dir, file, options.authorize)]);
      if (outcome.status === 'fulfilled' && outcome.value === 'done') {
        done += 1;
        results.set(path, 'done');
        continue;
      }
      if (outcome.status === 'fulfilled' && outcome.value === 'changed') {
        notDone.push({ path, display: file.display, reason: 'write-failed' });
        continue;
      }
      results.set(path, 'failed');
      notDone.push({
        path,
        display: file.display,
        reason: outcome.status === 'fulfilled' ? 'not-authorized' : 'write-failed',
      });
    }

    for (const record of records.values()) {
      if (!record.entries.some((entry) => results.get(entry.path) === 'done')) continue;
      await saveUndoRecord(conversationId, dir, {
        ...record,
        state: 'undone',
        entries: record.entries.map((entry) => withLast(entry, lastAfterRedo(record, entry, results.get(entry.path)))),
      });
    }
    return { done, notDone };
  });
}
