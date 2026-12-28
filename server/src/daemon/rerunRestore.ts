import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { methods, RpcErrorCode, type RerunPlan } from '@abu/protocol';
import type { z } from 'zod';
import { CLOUD_WORKSPACE } from '@/core/cloud/attachments';
import { chainsOf, judgeFile, type RecordedSide } from '@/core/session/turnRules';
import { backupBusy } from '../backup/operation';
import { shareEntry } from '../env/taskAccess';
import { grantTaskFolder } from '../env/taskFolders';
import { RetryableRpcFailure, RpcFailure } from '../link/rpcFailure';
import type { MethodRouter } from '../link/session';
import { storageOperation, type Store } from '../store/store';
import { inFolder } from './heldFolder';
import { conversationDirectory, makeDirectory, syncDirectory } from './runState';
import { namesInTask, readHeldSide, type TurnRecords } from './turnRecords';
import { cloudConversationWorkspace, nameKey, type ConversationWorkspace } from './workspaces';

// `tasks.rerun` with `restore`: files of the task's folder go back to what they held before the
// first turn that leaves the conversation. Everything the writes need is copied first, into
// `conversations/<id>/restores/<request>/`: `now` holds what the files hold, `target` what they
// will hold, and `write` what is moved into place. The writes themselves, the row that names them
// and the command follow without a wait, so no other request sees a file between them. A row in
// state `restoring` that is found later is of a stop in between, and its files go back.

type Target = RerunPlan['willRestore'][number]['target'];
type HeldNow = Target | { kind: 'other' };

/** One file of a restore. `hash` names its copies; `executable` is the mode it is written with. */
export interface RestoredFile { path: string; hash: string; before: Target; target: Target; executable: boolean }
/** A file that can be restored: `copy` is where its target is kept, for a target that is a file. */
interface Restorable extends Omit<RestoredFile, 'executable'> { copy: string | undefined }

export interface RestoreRequest { conversationId: string; deviceId: string; requestId: string }
interface RestoreRow extends RestoreRequest { state: 'restoring' | 'awaitingComputer'; workspaceId: string; files: RestoredFile[] }

const digestOf = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const sameContent = (a: HeldNow, b: Target) => a.kind === b.kind && (a.kind !== 'file' || a.sha256 === (b as typeof a).sha256);
const namesOf = (path: string) => path.split('/');

function directoryOf(store: Store, { conversationId, requestId }: RestoreRequest): string {
  return join(conversationDirectory(store.dataDir, conversationId), 'restores', requestId);
}

function removeCopies(path: string): void {
  storageOperation('Remove copies of a restore', () => rmSync(path, { recursive: true, force: true }));
}

function rowOf(row: Record<string, unknown>): RestoreRow {
  return {
    conversationId: String(row.conversation_id), deviceId: String(row.device_id), requestId: String(row.request_id),
    state: row.state as RestoreRow['state'], workspaceId: String(row.workspace_id), files: JSON.parse(String(row.files)) as RestoredFile[],
  };
}

function findRestore(store: Store, { conversationId, deviceId, requestId }: RestoreRequest): RestoreRow | undefined {
  const row = store.db.prepare('SELECT * FROM rerun_restores WHERE conversation_id = ? AND device_id = ? AND request_id = ?')
    .get(conversationId, deviceId, requestId);
  return row && rowOf(row);
}

function deleteRow(store: Store, { deviceId, requestId }: RestoreRequest): void {
  store.db.prepare('DELETE FROM rerun_restores WHERE device_id = ? AND request_id = ?').run(deviceId, requestId);
}

function heldNow(root: string, path: string): HeldNow {
  const side = readHeldSide(root, namesOf(path));
  if (side.state === 'file') return { kind: 'file', sha256: digestOf(side.bytes), size: side.bytes.length };
  return { kind: side.state === 'absent' ? 'absent' : 'other' };
}

/** The folder is on another computer than the one that asks: only its own computer restores both sides. */
function isFolderElsewhere(store: Store, conversationId: string, deviceId: string): boolean {
  const { workspace_kind: kind, origin_device_id: origin } = store.db.prepare('SELECT workspace_kind, origin_device_id FROM conversations WHERE id = ?')
    .get(conversationId)!;
  return kind === 'upload' && origin !== deviceId;
}

/** Which files the turns `loopIds` changed can go back to what they held before the first of them. */
export async function assessRestore(store: Store, turnRecords: TurnRecords, deviceId: string, conversationId: string, loopIds: readonly string[]):
Promise<{ restorable: Restorable[]; wontRestore: RerunPlan['wontRestore'] }> {
  const { root } = cloudConversationWorkspace(store, conversationId)!;
  const elsewhere = isFolderElsewhere(store, conversationId, deviceId);
  const relative = (path: string) => path.slice(CLOUD_WORKSPACE.length + 1);
  const sizes = new Map<string, number>();
  const restorable: Restorable[] = [];
  const wontRestore: RerunPlan['wontRestore'] = [];
  for (const chain of chainsOf(await turnRecords.read(conversationId, loopIds))) {
    // The daemon serves its connections between two files.
    await setImmediate();
    const names = namesInTask(chain.path)!;
    const copyOf = (link: { loopId: string; entry: { hash: string } }) => turnRecords.copyBefore(conversationId, link.loopId, link.entry.hash);
    const file = await judgeFile<HeldNow>(chain, {
      folderExists: async () => !elsewhere && inFolder(root, names.slice(0, -1), () => true, { unavailable: () => false }),
      read: async path => heldNow(root, relative(path)),
      holds: async (current, side: RecordedSide) => current.kind === side.kind && (current.kind !== 'file' || current.sha256 === side.sha256),
      hasBeforeCopy: async (link) => {
        const copy = copyOf(link);
        if (!existsSync(copy)) return false;
        const bytes = storageOperation('Read changes of a run', () => readFileSync(copy));
        sizes.set(chain.path, bytes.length);
        return digestOf(bytes) === link.start.sha256;
      },
      // A name no computer can be told of stays as it is.
      authorize: async path => methods['rerun.target'].params.shape.path.safeParse(relative(path)).success,
    });
    if (file?.verdict === 'skip') wontRestore.push({ path: relative(file.path), reason: file.reason });
    if (file?.verdict !== 'restore' || file.current.kind === 'other') continue;
    const [first] = file.chain;
    restorable.push({
      path: relative(file.path), hash: first.entry.hash, before: file.current,
      ...(file.target.kind === 'file'
        ? { target: { kind: 'file', sha256: file.target.sha256!, size: sizes.get(file.path)! }, copy: copyOf(first) }
        : { target: { kind: 'absent' }, copy: undefined }),
    });
  }
  const byPath = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : 1);
  return { restorable: restorable.sort(byPath), wontRestore: wontRestore.sort(byPath) };
}

/** Refuses a restore while a computer still has to write back what it would change, a backup reads the files, or a task uses the folder. */
export function requireRestorable(store: Store, conversationId: string): void {
  if (backupBusy(store)) throw new RetryableRpcFailure(RpcErrorCode.maintenance, 'A backup is in progress');
  if (store.db.prepare('SELECT 1 FROM conversations WHERE id = ? AND write_back_pending = 1 AND origin_path IS NOT NULL').get(conversationId)) {
    throw new RetryableRpcFailure(RpcErrorCode.conversationBusy, 'The computer still has to write back the results');
  }
  const { kind, id } = cloudConversationWorkspace(store, conversationId)!;
  if (kind === 'cloudFolder' && store.db.prepare(`SELECT 1 FROM runs r JOIN conversations c ON c.id = r.conversation_id
    WHERE c.workspace_kind = 'cloudFolder' AND c.workspace_id = ? AND c.id != ? AND r.state IN ('running', 'waiting')`).get(id, conversationId)) {
    throw new RetryableRpcFailure(RpcErrorCode.conversationBusy, 'Another task runs in the folder');
  }
}

/** Copies all that the writes and their undoing need. */
async function copyFiles(store: Store, request: RestoreRequest, root: string, files: readonly Restorable[], freeBytes: number): Promise<'changed' | undefined> {
  const sizeOf = (side: Target) => (side.kind === 'file' ? side.size : 0);
  if (files.reduce((sum, { before, target }) => sum + 2 * sizeOf(before) + 2 * sizeOf(target), 0) > freeBytes) {
    throw new RetryableRpcFailure(RpcErrorCode.diskFull, 'Not enough space on the server');
  }
  const directory = directoryOf(store, request);
  removeCopies(directory);
  const save = (part: string, name: string, bytes: Uint8Array) =>
    storageOperation('Save copies of a restore', () => writeFileSync(join(directory, part, name), bytes, { mode: 0o600, flush: true, flag: 'wx' }));
  for (const part of ['now', 'target', 'write']) makeDirectory(join(directory, part), 0o700);
  for (const { path, hash, before, target, copy } of files) {
    await setImmediate();
    if (before.kind === 'file') {
      const side = readHeldSide(root, namesOf(path));
      if (side.state !== 'file' || digestOf(side.bytes) !== before.sha256) return 'changed';
      save('now', hash, side.bytes);
    }
    if (target.kind === 'file') {
      const bytes = storageOperation('Read changes of a run', () => readFileSync(copy!));
      if (digestOf(bytes) !== target.sha256) return 'changed';
      save('target', hash, bytes);
      save('write', hash, bytes);
    }
  }
  for (const part of ['now', 'target', 'write']) syncDirectory(join(directory, part));
  return undefined;
}

/**
 * Gives a file `side`, whose content waits at `source`. The folder is held, and a link a task put
 * in the place of the file is replaced, never followed. False when the folder is gone.
 */
function place(root: string, path: string, side: Target, source: string, executable: boolean): boolean {
  if (side.kind === 'file') storageOperation('Prepare a restored file', () => shareEntry(source, executable));
  const folders = namesOf(path);
  const name = folders.pop()!;
  return inFolder(root, folders, () => {
    if (side.kind === 'file') renameSync(source, name);
    else unlinkSync(name);
    syncDirectory(process.cwd());
    return true;
  }, { unavailable: () => false });
}

/**
 * Gives every file of a restore that holds its target what it held before, and ends the restore.
 * A file that holds neither was changed by someone else and stays as it is.
 */
function undoRestore(store: Store, row: RestoreRow): void {
  const directory = directoryOf(store, row);
  const workspace = cloudConversationWorkspace(store, row.conversationId);
  for (const { path, hash, before, target, executable } of workspace ? row.files : []) {
    const { root } = workspace!;
    const current = heldNow(root, path);
    if (sameContent(current, before)) continue;
    if (sameContent(current, target)) {
      const source = join(directory, 'write', hash);
      if (before.kind === 'file') {
        storageOperation('Prepare a restored file', () => writeFileSync(source, readFileSync(join(directory, 'now', hash)), { mode: 0o600, flush: true }));
      }
      if (place(root, path, before, source, executable)) continue;
    }
    console.warn(`[rerun] ${path} of ${row.conversationId} changed after it was restored and stays as it is`);
  }
  deleteRow(store, row);
  removeCopies(directory);
}

/** The mode a restored file gets: the one it has, else the one the computer sent it with. */
function isExecutable(store: Store, { id, root }: ConversationWorkspace, path: string): boolean {
  const folders = namesOf(path);
  const name = folders.pop()!;
  const stat = inFolder(root, folders, () => lstatSync(name, { throwIfNoEntry: false }), { unavailable: () => undefined });
  if (stat) return (stat.mode & 0o100) !== 0;
  return store.db.prepare('SELECT executable FROM file_manifests WHERE workspace_id = ? AND path = ?').get(id, nameKey(path))?.executable === 1;
}

/**
 * Restores the files `paths`: all of them, or none. The caller has checked the request, and
 * `confirm` checks it again after the copies are made; from there on nothing waits, up to the
 * command that `settleRestore` belongs to. 'changed' when one of them can no longer be restored,
 * and `failed` names one that could not be written.
 */
export async function restoreFiles(store: Store, turnRecords: TurnRecords, request: RestoreRequest, loopIds: readonly string[],
  paths: readonly string[], freeBytes: number, confirm: () => void): Promise<'restored' | 'changed' | { failed: string }> {
  const { conversationId, deviceId, requestId } = request;
  const workspace = cloudConversationWorkspace(store, conversationId)!;
  await grantTaskFolder(store.dataDir, workspace.kind === 'cloudFolder' ? 'cloud-folders' : 'workspaces', workspace.id);
  const { restorable } = await assessRestore(store, turnRecords, deviceId, conversationId, loopIds);
  const asked = new Set(paths);
  const chosen = restorable.filter(({ path }) => asked.has(path));
  if (chosen.length < asked.size) return 'changed';
  if (await copyFiles(store, request, workspace.root, chosen, freeBytes)) return 'changed';

  confirm();
  const files = chosen.map(({ path, hash, before, target }): RestoredFile =>
    ({ path, hash, before, target, executable: isExecutable(store, workspace, path) }));
  store.db.prepare(`INSERT INTO rerun_restores (conversation_id, device_id, request_id, state, workspace_id, files, created_at)
    VALUES (?, ?, ?, 'restoring', ?, ?, ?)`).run(conversationId, deviceId, requestId, workspace.id, JSON.stringify(files), store.now());
  for (const { path, hash, before, target, executable } of files) {
    let outcome: 'changed' | { failed: string } | undefined;
    if (!sameContent(heldNow(workspace.root, path), before)) outcome = 'changed';
    else {
      try {
        if (!place(workspace.root, path, target, join(directoryOf(store, request), 'write', hash), executable)) outcome = 'changed';
      } catch (error) {
        console.error(`[rerun] ${path} of ${conversationId} could not be restored:`, error);
        outcome = { failed: path };
      }
    }
    if (outcome) {
      undoRestore(store, findRestore(store, request)!);
      return outcome;
    }
  }
  return 'restored';
}

/** In the transaction of the command: its files stay restored. The computer the folder came from restores its own files next. */
export function settleRestore(store: Store, { conversationId, deviceId, requestId }: RestoreRequest): void {
  const { kind } = cloudConversationWorkspace(store, conversationId)!;
  const { changes } = store.db.prepare(kind === 'upload'
    ? "UPDATE rerun_restores SET state = 'awaitingComputer' WHERE device_id = ? AND request_id = ? AND state = 'restoring'"
    : "DELETE FROM rerun_restores WHERE device_id = ? AND request_id = ? AND state = 'restoring'").run(deviceId, requestId);
  if (changes !== 1) throw new Error(`The files of ${requestId} are not restored`);
}

/** Once the command is over: the files of one that was not carried out go back, and copies nobody needs go. */
export function endRestore(store: Store, request: RestoreRequest): void {
  const row = findRestore(store, request);
  if (row?.state === 'restoring') return undoRestore(store, row);
  const directory = directoryOf(store, request);
  if (!row) return removeCopies(directory);
  for (const part of ['now', 'write']) removeCopies(join(directory, part));
}

/**
 * At start, before a connection or a run: the files of a request a stop of the daemon cut off go
 * back, and so does what no request needs any more: the copies without a row, and the rows of
 * computers that were removed.
 */
export async function recoverRestores(store: Store): Promise<void> {
  store.db.prepare(`DELETE FROM rerun_restores WHERE state = 'awaitingComputer'
    AND device_id NOT IN (SELECT id FROM devices WHERE removed_at IS NULL)`).run();
  for (const row of store.db.prepare('SELECT * FROM rerun_restores').all().map(rowOf)) {
    const workspace = cloudConversationWorkspace(store, row.conversationId);
    if (row.state === 'restoring' && workspace) {
      await grantTaskFolder(store.dataDir, workspace.kind === 'cloudFolder' ? 'cloud-folders' : 'workspaces', workspace.id);
    }
    endRestore(store, row);
  }
  const conversations = join(store.dataDir, 'conversations');
  if (!existsSync(conversations)) return;
  for (const conversationId of storageOperation('List conversations', () => readdirSync(conversations))) {
    const restores = join(conversations, conversationId, 'restores');
    if (!existsSync(restores)) continue;
    for (const requestId of storageOperation('List copies of restores', () => readdirSync(restores))) {
      if (!store.db.prepare('SELECT 1 FROM rerun_restores WHERE conversation_id = ? AND request_id = ?').get(conversationId, requestId)) {
        removeCopies(join(restores, requestId));
      }
    }
  }
}

/** The computer will not restore its files: what is kept for it goes, in the caller's transaction and once that has committed. */
export function dropRestoresOf(store: Store, deviceId: string): void {
  const rows = store.db.prepare("SELECT * FROM rerun_restores WHERE device_id = ? AND state = 'awaitingComputer'").all(deviceId).map(rowOf);
  for (const row of rows) dropRestore(store, row);
}

function dropRestore(store: Store, row: RestoreRow): void {
  deleteRow(store, row);
  store.afterCommit(failed => { if (!failed) removeCopies(directoryOf(store, row)); }, 'storage');
}

/** The computer has the target of the files it `restored`: that is what its next results are compared with. */
function recordRestored(store: Store, { workspaceId, files }: RestoreRow, reported: z.output<(typeof methods)['rerun.restored']['params']>['files']): void {
  const restored = new Set(reported.filter(({ outcome }) => outcome === 'restored').map(({ path }) => path));
  for (const { path, target, executable } of files) {
    if (!restored.has(path)) continue;
    if (target.kind === 'absent') {
      store.db.prepare('DELETE FROM file_manifests WHERE workspace_id = ? AND path = ?').run(workspaceId, nameKey(path));
    } else {
      store.db.prepare(`INSERT OR REPLACE INTO file_manifests (workspace_id, path, kind, size, sha256, mtime, executable) VALUES (?, ?, 'file', ?, ?, ?, ?)`)
        .run(workspaceId, nameKey(path), target.size, target.sha256, store.now(), Number(executable));
    }
  }
}

export function registerRestoreMethods(router: MethodRouter, store: Store): void {
  const awaited = (request: RestoreRequest) => {
    const row = findRestore(store, request);
    return row?.state === 'awaitingComputer' ? row : undefined;
  };
  router.register('rerun.target', ({ conversationId, rerunRequestId: requestId, path }, { device: { deviceId } }) => {
    const row = awaited({ conversationId, deviceId, requestId });
    const file = row?.files.find(entry => entry.path === path);
    if (!row || file?.target.kind !== 'file') throw new RpcFailure(RpcErrorCode.notFound, 'The server keeps no such file for this computer');
    const bytes = storageOperation('Read copies of a restore', () => readFileSync(join(directoryOf(store, row), 'target', file.hash)));
    return { data: bytes.toString('base64'), executable: file.executable };
  });
  router.register('rerun.restored', ({ conversationId, rerunRequestId: requestId, files }, { device: { deviceId } }) => {
    const row = awaited({ conversationId, deviceId, requestId });
    if (row) {
      recordRestored(store, row, files);
      dropRestore(store, row);
    }
    return { ok: true as const };
  });
}
