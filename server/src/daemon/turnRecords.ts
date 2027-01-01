import {
  closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, type Stats,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { CLOUD_WORKSPACE } from '@/core/cloud/workspacePaths';
import {
  walkWorkspaceFiles, WORKSPACE_LIST_MAX_DEPTH, WORKSPACE_LIST_MAX_ENTRIES, type WorkspaceFileEntry, type WorkspaceFileList,
} from '@/core/files/workspaceFileWalk';
import {
  BEFORE_DIRNAME, compareDisplay, compareSides, compareWorkspaceLists, FORMAT_VERSION, INDEX_FILENAME, indexEntryOf, MANIFEST_FILENAME,
  MAX_CONVERSATION_COPY_BYTES, MAX_TURN_FILE_BYTES, parseManifest, parseTurnChanges, parseTurnIndex, putIndexEntry, turnChangesOf, turnsOverCopyLimit,
  UNDO_FILENAME, undoEntryOf, undoMarksOf, type DeletedTurn, type FileSide, type HunkBudget, type ManifestEntry, type TurnChangedFile, type TurnIndex,
} from '@/core/session/turnRules';
import { createTurnUndoRecord, parseTurnUndoRecord, pathHashOf, type TurnUndoEntry, type TurnUndoRecord } from '@/core/session/turnUndoRecord';
import { storageOperation, type Store } from '../store/store';
import { inFolder } from './heldFolder';
import { conversationDirectory, makeDirectory, syncDirectory } from './runState';
import { isUnreadableEntry } from './storage';
import { cloudConversationWorkspace } from './workspaces';

// What each run of a cloud conversation changed in the task's folder, in the format the computer
// keeps for its own turns (`turnChanges.ts`): `conversations/<id>/changes/`, with the run id as the
// turn. The daemon is the only writer. A path is recorded as the task sees it, below `/workspace`,
// so a record still holds after the data folder moved or a backup was restored.

/** While a run goes on: the folder as it was when the run first started. Its presence says the turn is open. */
const BASELINE_FILENAME = 'baseline.json';

interface Baseline { version: typeof FORMAT_VERSION; list: WorkspaceFileList }

/** What a path of the folder holds; 'other' is a link, a file with another name on the disk, or anything that is no file. */
type HeldSide = FileSide | { state: 'other' };

function changesDirectory(store: Pick<Store, 'dataDir'>, conversationId: string): string {
  return join(conversationDirectory(store.dataDir, conversationId), 'changes');
}

/** The names of a `/workspace` path below the folder, or undefined for a path outside it. */
export function namesInTask(path: string): string[] | undefined {
  if (!path.startsWith(`${CLOUD_WORKSPACE}/`)) return undefined;
  const names = path.slice(CLOUD_WORKSPACE.length + 1).split('/');
  return names.every(name => name !== '' && name !== '.' && name !== '..') ? names : undefined;
}

/** Reads a path of the folder without following a link anywhere on the way. */
export function readHeldSide(root: string, names: readonly string[]): HeldSide {
  const name = names[names.length - 1];
  return inFolder<HeldSide>(root, names.slice(0, -1), () => {
    const stat = lstatSync(name, { throwIfNoEntry: false });
    if (!stat) return { state: 'absent' };
    if (!stat.isFile() || stat.nlink > 1) return { state: 'other' };
    if (stat.size > MAX_TURN_FILE_BYTES) return { state: 'oversized' };
    let fd: number;
    try {
      fd = openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      // The task replaced or removed it after the look above.
      if (isUnreadableEntry(error)) return { state: 'other' };
      throw error;
    }
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.nlink > 1) return { state: 'other' };
      if (opened.size > MAX_TURN_FILE_BYTES) return { state: 'oversized' };
      const bytes = readFileSync(fd);
      return bytes.length > MAX_TURN_FILE_BYTES ? { state: 'oversized' } : { state: 'file', bytes };
    } finally {
      closeSync(fd);
    }
  }, { unavailable: () => ({ state: 'absent' }) });
}

/** The files of the folder by the rules of the computer's list; a folder a task removes meanwhile holds nothing. */
function listTaskFolder(root: string): Promise<WorkspaceFileList> {
  const stats = new Map<string, Stats>();
  return walkWorkspaceFiles(root, { maxEntries: WORKSPACE_LIST_MAX_ENTRIES, maxDepth: WORKSPACE_LIST_MAX_DEPTH }, {
    readDir: async (path) => {
      const folders = path === root ? [] : path.slice(root.length + 1).split('/');
      const entries = inFolder(root, folders, () => readdirSync('.').flatMap((name) => {
        const stat = lstatSync(name, { throwIfNoEntry: false });
        return stat ? [{ name, stat }] : [];
      }), { unavailable: () => [] });
      return entries.map(({ name, stat }) => {
        stats.set(`${path}/${name}`, stat);
        return { name, isDirectory: stat.isDirectory(), isFile: stat.isFile(), isSymlink: stat.isSymbolicLink() };
      });
    },
    stat: async (path) => {
      const { size, mtimeMs } = stats.get(path)!;
      return { size, mtimeMs };
    },
  });
}

/** Replaces `path` whole. */
function saveFile(path: string, data: string | Uint8Array): void {
  const next = `${path}.new`;
  storageOperation('Save changes of a run', () => {
    writeFileSync(next, data, { mode: 0o600, flush: true });
    renameSync(next, path);
  });
  syncDirectory(dirname(path));
}

function readText(path: string): string | undefined {
  return storageOperation('Read changes of a run', () => (existsSync(path) ? readFileSync(path, 'utf8') : undefined));
}

function remove(path: string): void {
  storageOperation('Remove changes of a run', () => rmSync(path, { recursive: true, force: true }));
}

export function createTurnRecords(store: Store, { copyLimitBytes = MAX_CONVERSATION_COPY_BYTES }: { copyLimitBytes?: number } = {}) {
  const directoryOf = (conversationId: string) => changesDirectory(store, conversationId);
  const beforeOf = (conversationId: string, runId: string) => join(directoryOf(conversationId), runId, BEFORE_DIRNAME);
  const baselineOf = (conversationId: string, runId: string) => join(directoryOf(conversationId), runId, BASELINE_FILENAME);

  function loadIndex(conversationId: string): TurnIndex {
    const text = readText(join(directoryOf(conversationId), INDEX_FILENAME));
    if (text === undefined) return {};
    const parsed = parseTurnIndex(text);
    if (!parsed) throw new Error(`The changes of ${conversationId} have no readable index`);
    return parsed.index;
  }

  function saveIndex(conversationId: string, turns: TurnIndex): void {
    saveFile(join(directoryOf(conversationId), INDEX_FILENAME), JSON.stringify({ version: FORMAT_VERSION, turns }));
  }

  function manifestEntries(conversationId: string, runId: string): ManifestEntry[] {
    const text = readText(join(beforeOf(conversationId, runId), MANIFEST_FILENAME));
    return text === undefined ? [] : parseManifest(text).entries;
  }

  async function undoRecord(conversationId: string, runId: string): Promise<TurnUndoRecord | null> {
    const text = readText(join(directoryOf(conversationId), runId, UNDO_FILENAME));
    return text === undefined ? null : parseTurnUndoRecord(text);
  }

  async function compareCaptured(conversationId: string, runId: string, root: string, entries: readonly ManifestEntry[]) {
    const budget: HunkBudget = { lines: 0, bytes: 0 };
    const files: TurnChangedFile[] = [];
    const restorable: TurnUndoEntry[] = [];
    const tooLarge: string[] = [];
    let copyBytes = 0;
    const captured = entries.map(entry => ({ entry, display: entry.path.slice(CLOUD_WORKSPACE.length + 1) })).sort(compareDisplay);
    for (const { entry, display } of captured) {
      // Each comparison may take a while: the daemon serves its connections between two of them.
      await setImmediate();
      const before: FileSide = entry.state === 'file'
        ? { state: 'file', bytes: storageOperation('Read changes of a run', () => readFileSync(join(beforeOf(conversationId, runId), entry.hash))) }
        : { state: entry.state };
      const after = readHeldSide(root, namesInTask(entry.path)!);
      if (after.state === 'other') {
        files.push({ path: entry.path, display, status: before.state === 'absent' ? 'created' : 'modified' });
        continue;
      }
      const file = compareSides(entry.path, display, before, after, budget);
      if (!file) continue;
      files.push(file);
      const undo = await undoEntryOf(entry, before, after);
      if (!undo) tooLarge.push(entry.path);
      else {
        restorable.push(undo);
        if (before.state === 'file') copyBytes += before.bytes.length;
      }
    }
    return { files, restorable, tooLarge, copyBytes };
  }

  /** Leaves the copies the run's undo record names, and the whole of its directory only while it has one. */
  function prune(conversationId: string, runId: string, entries: readonly TurnUndoEntry[]): void {
    if (!entries.length) {
      remove(join(directoryOf(conversationId), runId));
      return;
    }
    const before = beforeOf(conversationId, runId);
    if (!existsSync(before)) return;
    const kept = new Set(entries.filter(entry => entry.before === 'file').map(entry => entry.hash));
    if (!kept.size) remove(before);
    else for (const name of storageOperation('List changes of a run', () => readdirSync(before))) if (!kept.has(name)) remove(join(before, name));
  }

  /** Removes the records of the forgotten runs of a conversation. */
  function removeForgotten(conversationId: string): void {
    const runIds = store.db.prepare('SELECT run_id FROM forgotten_turns WHERE conversation_id = ?').all(conversationId).map(row => String(row.run_id));
    const directory = directoryOf(conversationId);
    if (existsSync(directory)) {
      const index = loadIndex(conversationId);
      const known = runIds.filter(id => index[id]);
      for (const id of known) delete index[id];
      if (known.length) saveIndex(conversationId, index);
      for (const id of runIds) {
        remove(join(directory, `${id}.json`));
        remove(join(directory, id));
      }
    }
    store.db.prepare('DELETE FROM forgotten_turns WHERE conversation_id = ?').run(conversationId);
  }

  return {
    /** The run starts for the first time: its folder is listed. A later attempt of the run goes on with that list. */
    async begin(conversationId: string, runId: string): Promise<void> {
      const workspace = cloudConversationWorkspace(store, conversationId);
      const path = baselineOf(conversationId, runId);
      if (!workspace || existsSync(path)) return;
      const list = await listTaskFolder(workspace.root);
      makeDirectory(dirname(path), 0o700);
      saveFile(path, JSON.stringify({ version: FORMAT_VERSION, list } satisfies Baseline));
    },

    /**
     * Keeps what `path` holds now, on the run's first call for that path. The worker waits for the
     * answer before it writes the file. A path outside the folder belongs to the environment.
     */
    async capture(conversationId: string, runId: string, path: string): Promise<void> {
      const names = namesInTask(path);
      const workspace = cloudConversationWorkspace(store, conversationId);
      if (!names || !workspace || !existsSync(baselineOf(conversationId, runId))) return;
      const hash = await pathHashOf(path);
      // From here on without a wait: captures of one run follow each other.
      const entries = manifestEntries(conversationId, runId);
      if (entries.some(entry => entry.path === path)) return;
      const side = readHeldSide(workspace.root, names);
      if (side.state === 'other') return;
      const before = beforeOf(conversationId, runId);
      makeDirectory(before, 0o700);
      if (side.state === 'file') saveFile(join(before, hash), side.bytes);
      saveFile(join(before, MANIFEST_FILENAME), JSON.stringify({
        version: FORMAT_VERSION, loopId: runId, workspaceRoots: [CLOUD_WORKSPACE], entries: [...entries, { path, hash, state: side.state }],
      }));
    },

    /**
     * The run has ended: what it changed is compared and saved, and only the copies that can be
     * restored stay. Repeating it after a stop at any point gives the same record. Runs that
     * ended longest ago lose their copies while the conversation keeps more than its limit.
     */
    async settle(conversationId: string, runId: string): Promise<void> {
      const directory = directoryOf(conversationId);
      const baselinePath = baselineOf(conversationId, runId);
      const text = readText(baselinePath);
      if (text === undefined) {
        // The server stopped after the record was saved and before the copies nobody needs were gone.
        if (manifestEntries(conversationId, runId).length) prune(conversationId, runId, (await undoRecord(conversationId, runId))?.entries ?? []);
        return;
      }
      const workspace = cloudConversationWorkspace(store, conversationId);
      if (!workspace) {
        remove(join(directory, runId));
        return;
      }
      const baseline = JSON.parse(text) as Baseline;
      const entries = manifestEntries(conversationId, runId);
      const compared = await compareCaptured(conversationId, runId, workspace.root, entries);
      const listed: TurnChangedFile[] = [];
      if (!baseline.list.exceeded) {
        const current = await listTaskFolder(workspace.root);
        const captured = new Set(entries.map(entry => entry.path.slice(CLOUD_WORKSPACE.length + 1)));
        if (!current.exceeded) listed.push(...compareWorkspaceLists(CLOUD_WORKSPACE, baseline.list.files, current.files as WorkspaceFileEntry[], captured));
      }
      const changed = [...compared.files, ...listed];
      const record = compared.restorable.length ? createTurnUndoRecord(runId, compared.restorable, compared.tooLarge) : null;
      let dropped: string[] = [];
      if (changed.length) {
        const saved = turnChangesOf(runId, changed);
        saveFile(join(directory, `${runId}.json`), JSON.stringify(saved));
        if (record) saveFile(join(directory, runId, UNDO_FILENAME), JSON.stringify(record));
        const index = loadIndex(conversationId);
        putIndexEntry(index, runId, indexEntryOf(saved), record ? undoMarksOf(record, compared.copyBytes) : null);
        dropped = turnsOverCopyLimit(index, copyLimitBytes);
        for (const id of dropped) putIndexEntry(index, id, index[id], null);
        saveIndex(conversationId, index);
      }
      for (const id of dropped) remove(join(directory, id));
      // Without its list the run is settled. The copies nobody needs go after that.
      remove(baselinePath);
      if (!dropped.includes(runId)) prune(conversationId, runId, record?.entries ?? []);
    },

    /** The path of the copy of what a file held before the run, which may be gone. `hash` is that of the file's entry. */
    copyBefore: (conversationId: string, runId: string, hash: string): string => join(beforeOf(conversationId, runId), hash),

    /** The `/workspace` paths the settled runs of the conversation changed, made or removed. */
    changedPaths(conversationId: string): string[] {
      const paths = Object.keys(loadIndex(conversationId)).flatMap((runId) => {
        const saved = readText(join(directoryOf(conversationId), `${runId}.json`));
        return (saved === undefined ? null : parseTurnChanges(saved))?.files.map(({ path }) => path) ?? [];
      });
      return [...new Set(paths)];
    },

    /** The runs a redo deletes, in the order given, with what each changed and its undo record. */
    async read(conversationId: string, runIds: readonly string[]): Promise<DeletedTurn[]> {
      const index = loadIndex(conversationId);
      const turns: DeletedTurn[] = [];
      for (const loopId of runIds) {
        if (!index[loopId]) continue;
        const saved = readText(join(directoryOf(conversationId), `${loopId}.json`));
        turns.push({
          loopId, files: (saved === undefined ? null : parseTurnChanges(saved))?.files ?? [], record: await undoRecord(conversationId, loopId),
        });
      }
      return turns;
    },

    /**
     * The messages of these turns left the conversation, and what they changed can no longer be
     * restored: their records go once the current transaction has committed, or at the next start.
     * A turn that ran on a computer has no record here.
     */
    forget(conversationId: string, turnIds: readonly string[]): void {
      const mark = store.db.prepare(`INSERT OR IGNORE INTO forgotten_turns (conversation_id, run_id)
        SELECT conversation_id, id FROM runs WHERE conversation_id = ? AND id = ?`);
      if (turnIds.reduce((marked, id) => marked + Number(mark.run(conversationId, id).changes), 0) === 0) return;
      store.afterCommit(failed => { if (!failed) removeForgotten(conversationId); }, 'storage');
    },

    /** At start: removes the records a stop of the daemon left. */
    removeLeft(): void {
      for (const row of store.db.prepare('SELECT DISTINCT conversation_id FROM forgotten_turns').all()) removeForgotten(String(row.conversation_id));
    },
  };
}

export type TurnRecords = ReturnType<typeof createTurnRecords>;
