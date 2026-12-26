/**
 * Results back to the computer (tech plan §11.2, S6). Each file the cloud task created,
 * changed or deleted is compared with the folder now: unchanged since the upload, it is
 * written (and can be undone like any turn's changes: the main process keeps every file it
 * overwrites, deletes or creates in the turn, at any size); changed here too, the cloud version goes
 * beside it as 「原文件名（云端）.扩展名」 and nothing is overwritten. Every file's outcome is
 * kept as it happens, so a write-back the app quit in the middle of goes on without writing a
 * file twice; `results.applied` then makes this folder the server's new base.
 */
import { portablePathKey, type methods } from '@abu/protocol';
import type { z } from 'zod';
import { beginTurn, endTurn } from '@/core/session/turnChanges';
import { snapshotBeforeAiEdit } from '@/utils/aiEditSnapshots';
import { isCloudAttachmentPath } from './attachments';
import { resumeCloudTasks, type CloudTaskDeps } from './uploadPlan';
import { CloudHostError } from './bridge';
import type { AppliedFile, FileChange, FolderIdentity, WriteBackRecord } from './uploadRecords';

/** What the computer's folder holds at a path (`writeBack.inspect`). */
export type LocalFile =
  | { kind: 'absent' }
  | { kind: 'file'; sha256: string; size: number; mode: number }
  | { kind: 'symlink'; linkTarget: string; sha256: string }
  | { kind: 'other' };

type InspectedFolder = { rootExists: false } | { rootExists: true; rootIdentity: FolderIdentity; files: Record<string, LocalFile> };

/**
 * Keeps a file as it is before the write-back changes it, for undo (`TurnUndoDialog`). The turn
 * belongs to `conversationOf(the server's conversation)`, the conversation of this computer that
 * shows the task; `begin` and `capture` are given that conversation.
 */
export interface WriteBackRecorder {
  conversationOf(conversationId: string): string;
  begin(conversationId: string, loopId: string, root: string): Promise<void>;
  capture(conversationId: string, loopId: string, absolutePath: string): Promise<void>;
  end(loopId: string, root: string): Promise<void>;
}

/**
 * The write-back as one turn of the conversation's changes, under the server's conversation id.
 * The turn begins without a folder: every file it changes is captured before the change, so it
 * needs no list of the folder, and the folder may be one the conversation does not work in (one
 * picked for a moved folder) or belong to a conversation not open since the app started. `end`
 * shows the paths relative to the folder.
 */
export const turnRecorder: WriteBackRecorder = {
  conversationOf: (conversationId) => conversationId,
  begin: (conversationId, loopId) => beginTurn(conversationId, loopId, null),
  capture: (conversationId, loopId, absolutePath) => snapshotBeforeAiEdit(absolutePath, { loopId, conversationId }),
  end: (loopId, root) => endTurn(loopId, { workspacePath: root }),
};

export interface WriteBackDeps extends CloudTaskDeps {
  recorder: WriteBackRecorder;
  /** Joins the folder and a relative path the way this computer writes paths. */
  join: (root: string, relative: string) => string;
}

export type WriteBackResult =
  /** The folder the task came from is gone: the person picks where the results go (S6). */
  | { status: 'needsFolder'; conversationId: string }
  | {
    status: 'done'; conversationId: string; root: string; applied: AppliedFile[]; asideNames: Record<string, string>;
    /** The turn of changes this pass recorded for undo; null when every file was written before. */
    loopId: string | null;
    /** The run whose results these are; absent when the server names none. */
    runId?: string;
    /** Every run whose results these are. */
    runIds?: string[];
    /** Paths the task's folder holds that the results leave out (`results.changes`), with why. */
    excluded: ChangesResult['excluded'];
  };

type ChangesResult = z.output<(typeof methods)['results.changes']['result']>;

/** `left`: a link that would lead through a link of this folder, left in the cloud. */
type Placed = { placed: true; path: string } | { placed: false; left?: 'linkThroughLink' };

/** A run that ended during the write-back changed the results it was writing. */
export class ResultsChangedError extends CloudHostError {
  constructor() {
    super('changed', 'The cloud task changed its results during the write-back');
    this.name = 'ResultsChangedError';
  }
}

/**
 * The server and the desktop protect the same portable spellings from deletion.
 */
function sameName(left: string, right: string): boolean {
  return portablePathKey(left) === portablePathKey(right);
}

async function savedRecord(deps: WriteBackDeps, conversationId: string): Promise<WriteBackRecord | undefined> {
  const records = await deps.host<WriteBackRecord[]>('writeBack.list', { serverId: deps.serverId });
  return records.find((record) => record.conversationId === conversationId);
}

/** The last write-back of each conversation that has not ended. */
const underWay = new Map<string, Promise<WriteBackResult>>();

/** Resolves once no write-back of the conversation is under way, however it ended. */
export async function writeBackEnded(conversationId: string): Promise<void> {
  await Promise.allSettled([underWay.get(conversationId)]);
}

/**
 * Writes the results of `conversationId` into `root` (the folder it was sent from, or one the
 * person picked). Resumes the write-back the records hold for the conversation. The write-backs
 * of one conversation follow each other.
 */
export async function writeBack(deps: WriteBackDeps, conversationId: string, root: string): Promise<WriteBackResult> {
  const work = writeBackEnded(conversationId).then(() => writeBackPass(deps, conversationId, root, new Set()));
  underWay.set(conversationId, work);
  try {
    return await work;
  } finally {
    if (underWay.get(conversationId) === work) underWay.delete(conversationId);
  }
}

async function writeBackPass(deps: WriteBackDeps, conversationId: string, root: string, refreshed: Set<string>): Promise<WriteBackResult> {
  const received = await deps.call('results.changes', { conversationId });
  // The attachments went with the task; they were never in this folder.
  const listed = { ...received, changes: received.changes.filter((change) => !isCloudAttachmentPath(change.path)) };
  let record = await savedRecord(deps, conversationId);
  const completed = record && record.changes.every((change) => Object.hasOwn(record!.outcomes, change.path));
  // A lost reply can leave a complete local record after the server has applied its receipt.
  const receiptAccepted = completed && record?.revision === listed.revision && listed.changes.length === 0 && record.changes.length > 0
    && (await deps.call('conversations.list', {})).items.some((item) => item.id === conversationId && !item.writeBackPending);
  const listChanged = record && JSON.stringify(record.changes) !== JSON.stringify(listed.changes);
  if (record && (record.revision !== listed.revision || (completed && listChanged && !receiptAccepted))) {
    await deps.host('writeBack.forget', { serverId: deps.serverId, clientRequestId: record.clientRequestId });
    record = undefined;
  } else if (record && listChanged && !receiptAccepted) {
    const old = new Map(record.changes.map((change) => [change.path, JSON.stringify(change)]));
    const unchanged = new Set(listed.changes.filter((change) => old.get(change.path) === JSON.stringify(change)).map((change) => change.path));
    record = { ...record, changes: listed.changes,
      outcomes: Object.fromEntries(Object.entries(record.outcomes).filter(([path]) => unchanged.has(path))),
      asideNames: Object.fromEntries(Object.entries(record.asideNames).filter(([path]) => unchanged.has(path))),
      linksLeft: record.linksLeft?.filter((path) => unchanged.has(path)),
    };
  }
  if (!record) {
    record = {
      kind: 'writeBack', clientRequestId: deps.newRequestId(), serverId: deps.serverId, conversationId, root,
      revision: listed.revision, changes: listed.changes, outcomes: {}, asideNames: {},
    };
  }
  const selection = { serverId: deps.serverId, conversationId, root };
  const selected = await deps.host<InspectedFolder>('writeBack.inspect', { ...selection, paths: [] });
  if (!selected.rootExists) {
    await deps.host('writeBack.save', { serverId: deps.serverId, record });
    return { status: 'needsFolder', conversationId };
  }
  const { rootIdentity } = selected;
  if (record.rootIdentity?.device !== rootIdentity.device || record.rootIdentity.inode !== rootIdentity.inode) {
    record = { ...record, root, rootIdentity, outcomes: {}, asideNames: {}, linksLeft: [] };
  } else if (record.root !== root) {
    record = { ...record, root };
  }
  const pending = record.changes.filter((change) => !Object.hasOwn(record!.outcomes, change.path));
  const inspected = await deps.host<InspectedFolder>('writeBack.inspect', {
    ...selection, rootIdentity, paths: pending.map((change) => change.path),
  });
  if (!inspected.rootExists) return { status: 'needsFolder', conversationId };
  await deps.host('writeBack.save', { serverId: deps.serverId, record });

  const loopId = deps.newRequestId();
  const turn = { conversationId: deps.recorder.conversationOf(conversationId), loopId };
  let changed = false;
  let activePath = '';
  if (pending.length > 0) await deps.recorder.begin(turn.conversationId, loopId, root);
  try {
    for (const change of pending) {
      activePath = change.path;
      const outcome = await writeFile(deps, record, turn, change, inspected.files[change.path]);
      record = {
        ...record,
        outcomes: { ...record.outcomes, [change.path]: outcome.applied },
        asideNames: outcome.asideName ? { ...record.asideNames, [change.path]: outcome.asideName } : record.asideNames,
        linksLeft: outcome.linkLeft ? [...(record.linksLeft ?? []), change.path] : record.linksLeft,
      };
      await deps.host('writeBack.save', { serverId: deps.serverId, record });
    }
  } catch (error) {
    if (error instanceof Error && (error as Error & { code?: string }).code === 'folderChanged') return { status: 'needsFolder', conversationId };
    // A result was written over on the server after the list was read (`BULK_CLOSE_CHANGED`).
    if (!(error instanceof Error) || (error as Error & { code?: unknown }).code !== 'changed') throw error;
    if (refreshed.has(activePath)) throw error;
    refreshed.add(activePath);
    changed = true;
  } finally {
    if (pending.length > 0) await deps.recorder.end(loopId, root);
  }
  if (changed) {
    // The list no longer tells what the server holds: the write-back starts again from a new
    // one, and what it already wrote is found in place.
    return writeBackPass(deps, conversationId, root, refreshed);
  }

  const current = await deps.host<InspectedFolder>('writeBack.inspect', { ...selection, rootIdentity, paths: [] });
  if (!current.rootExists) return { status: 'needsFolder', conversationId };
  const applied = record.changes.map((change) => record!.outcomes[change.path]);
  if (!receiptAccepted) await deps.call('results.applied', { conversationId, revision: record.revision, applied, clientRequestId: record.clientRequestId });
  await deps.host('writeBack.forget', { serverId: deps.serverId, clientRequestId: record.clientRequestId });
  return {
    status: 'done', conversationId, root, applied, asideNames: record.asideNames, loopId: pending.length > 0 ? loopId : null,
    ...(received.runId !== undefined && { runId: received.runId }), ...(received.runIds && { runIds: received.runIds }),
    excluded: [...received.excluded, ...(record.linksLeft ?? []).map((name) => ({ name, reason: 'linkOutside' as const }))],
  };
}

/**
 * Writes one result. `turn` names the turn of changes the write-back is recorded as: its loop,
 * and the conversation of this computer that holds it, which the main process keeps the
 * overwritten files under for undo.
 */
async function writeFile(deps: WriteBackDeps, record: WriteBackRecord, turn: { conversationId: string; loopId: string }, change: FileChange,
  local: LocalFile): Promise<{ applied: AppliedFile; asideName?: string; linkLeft?: true }> {
  const { conversationId, root, rootIdentity } = record;
  const { conversationId: turnConversationId, loopId } = turn;
  const absolute = deps.join(root, change.path);
  const base = change.kind === 'created' ? null : change.baseSha256;

  if (change.kind === 'deleted') {
    // The same file written under another spelling of its name: deleting it would delete what was just written.
    if (record.changes.some((other) => other.kind !== 'deleted' && sameName(other.path, change.path))) {
      return { applied: { path: change.path, outcome: 'skipped' } };
    }
    // §11.2 step 4: delete only what the computer still has as it was uploaded.
    if (local.kind === 'absent') return { applied: { path: change.path, outcome: 'deleted' } };
    if ((local.kind === 'file' || local.kind === 'symlink') && local.sha256 === base) {
      await deps.recorder.capture(turnConversationId, loopId, absolute);
      const { removed } = await deps.host<{ removed: boolean }>('writeBack.remove', {
        serverId: deps.serverId, conversationId, turnConversationId, loopId, root, rootIdentity, path: change.path, expectedSha256: base,
      });
      if (removed) return { applied: { path: change.path, outcome: 'deleted' } };
    }
    return { applied: { path: change.path, outcome: 'skipped' } };
  }

  const isLink = change.linkTarget !== undefined;
  const localSha = local.kind === 'file' || local.kind === 'symlink' ? local.sha256 : null;
  const sameKind = local.kind === (isLink ? 'symlink' : 'file');
  // Written before the app stopped, or the same content already here.
  if (sameKind && localSha === change.newSha256) return { applied: { path: change.path, outcome: 'written', newSha256: change.newSha256 } };

  if (!isLink && !await stageResult(deps, conversationId, change, record.revision)) throw new ResultsChangedError();
  const put = (how: 'create' | 'replace' | 'aside') => deps.host<Placed>(isLink ? 'writeBack.link' : 'writeBack.place', {
    serverId: deps.serverId, conversationId, turnConversationId, loopId, root, rootIdentity, path: change.path, sha256: change.newSha256, how,
    executable: change.executable, ...(isLink ? { linkTarget: change.linkTarget } : {}), ...(how === 'replace' ? { expectedSha256: base } : {}),
  });

  // §11.2 step 2: the computer's file is as it was uploaded, or there is no file of that name
  // (a new file, or a folder the person picked in place of the one that is gone).
  const left = { applied: { path: change.path, outcome: 'skipped' as const }, linkLeft: true as const };
  if (local.kind === 'absent' || (sameKind && localSha === base)) {
    await deps.recorder.capture(turnConversationId, loopId, absolute);
    const placed = await put(local.kind === 'absent' ? 'create' : 'replace');
    if (placed.placed) return { applied: { path: change.path, outcome: 'written', newSha256: change.newSha256 } };
    if (placed.left) return left;
  }
  // §11.2 step 3: changed here as well; the cloud version goes beside it.
  const aside = await put('aside');
  if (!aside.placed && aside.left) return left;
  if (!aside.placed) throw new Error('The cloud copy could not be saved');
  return { applied: { path: change.path, outcome: 'savedAside' }, asideName: aside.path };
}

async function stageResult(deps: CloudTaskDeps, conversationId: string, change: Exclude<FileChange, { kind: 'deleted' }>, listedRevision?: number) {
  const request = { serverId: deps.serverId, conversationId, path: change.path, sha256: change.newSha256 };
  if (await deps.host<boolean>('writeBack.cached', request)) return true;
  const { revision, sha256, size, ...header } = await deps.call('results.get', { conversationId, path: change.path });
  const laterRevision = listedRevision !== undefined && revision !== listedRevision;
  if (laterRevision || sha256 !== change.newSha256 || size !== change.size) {
    await deps.host('writeBack.releaseDownload', { serverId: deps.serverId, header: { ...header, offset: size } });
    return false;
  }
  await deps.host('writeBack.download', { ...request, header });
  return true;
}

/**
 * Conversations whose results this computer still has to write back, for when it connects
 * (tech plan §11.2: a computer that was offline checks on its next connection). Each goes to
 * the folder the main process holds for it (the one the person picked last, else the one the
 * task came from), and to the folder the task came from when the main process holds none.
 */
export async function pendingWriteBacks(deps: CloudTaskDeps): Promise<Array<{ conversationId: string; root: string }>> {
  const { items } = await deps.call('conversations.list', {});
  const pending = items.filter((item) => item.writeBackPending && item.origin?.deviceId === deps.deviceId && item.origin.path);
  const roots: Array<{ conversationId: string; root: string }> = [];
  for (const item of pending) {
    const chosen = await deps.host<string | null>('writeBack.folder', { serverId: deps.serverId, conversationId: item.id });
    roots.push({ conversationId: item.id, root: chosen ?? item.origin!.path! });
  }
  return roots;
}

/**
 * Writes back every pending conversation, one after another, and hands each result to `show` as
 * it ends; those whose folder is gone come back as `needsFolder`. A conversation whose write-back
 * fails leaves the others to theirs: the failures are thrown once every conversation had its
 * turn, a single one as it is and several together in an `AggregateError`. A kept write-back the
 * server no longer waits for (its receipt was taken before the app could forget it, or the
 * conversation is gone) is forgotten first. One that `isHeld` waits.
 */
export async function writeBackPending(
  deps: WriteBackDeps,
  show: (result: WriteBackResult) => void = () => {},
  isHeld: (conversationId: string) => boolean = () => false,
): Promise<WriteBackResult[]> {
  const pending = await pendingWriteBacks(deps);
  const waiting = new Set(pending.map((item) => item.conversationId));
  for (const record of await deps.host<WriteBackRecord[]>('writeBack.list', { serverId: deps.serverId })) {
    if (!waiting.has(record.conversationId)) await deps.host('writeBack.forget', { serverId: deps.serverId, clientRequestId: record.clientRequestId });
  }
  const results: WriteBackResult[] = [];
  const failures: unknown[] = [];
  for (const { conversationId, root } of pending) {
    if (isHeld(conversationId)) continue;
    const [outcome] = await Promise.allSettled([writeBack(deps, conversationId, root)]);
    if (outcome.status === 'rejected') {
      failures.push(outcome.reason);
      continue;
    }
    results.push(outcome.value);
    show(outcome.value);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'Results of several cloud tasks could not be written back');
  return results;
}

/** Everything this computer left unfinished: uploads that stopped, then results not yet written back. */
export async function resumeCloudWork(deps: WriteBackDeps) {
  const uploads = await resumeCloudTasks(deps);
  const writeBacks = await writeBackPending(deps);
  return { uploads, writeBacks };
}

export interface CloudTaskWatch {
  connection: {
    subscribe(listener: () => void): () => void;
    getSnapshot(): { status: string; revision: number; server: unknown };
    connect(): Promise<void>;
  };
  /** The computer woke up (`cloud-power-resume` from the main process). */
  onPowerResume(listener: () => void): () => void;
  /** `resumeCloudWork` with the current connection's deps, and what to do with its results. */
  resume(): Promise<void>;
}

/**
 * Resumes unfinished cloud work each time the connection comes up, and connects at once when
 * the computer wakes up instead of waiting for the next scheduled attempt. Returns the stop.
 */
export function watchCloudTasks(watch: CloudTaskWatch): () => void {
  let handled = -1;
  let running: Promise<void> | null = null;
  let again = false;
  const run = () => {
    if (running) {
      again = true;
      return;
    }
    running = watch.resume().finally(() => {
      running = null;
      if (again) {
        again = false;
        run();
      }
    });
  };
  const check = () => {
    const snapshot = watch.connection.getSnapshot();
    if (snapshot.status !== 'connected' || snapshot.revision === handled) return;
    handled = snapshot.revision;
    run();
  };
  const stopConnection = watch.connection.subscribe(check);
  const stopPower = watch.onPowerResume(() => {
    if (watch.connection.getSnapshot().server) void watch.connection.connect();
  });
  check();
  return () => {
    stopConnection();
    stopPower();
  };
}

/**
 * 「选择存放位置」 for a task whose folder is gone: the system dialog in the main process, which
 * keeps the picked folder as the one the task's results may be written into. The dialog shows
 * `title`. Null when the person cancels.
 */
export function chooseWriteBackFolder(deps: CloudTaskDeps, conversationId: string, title: string): Promise<string | null> {
  return deps.host<string | null>('writeBack.chooseFolder', { serverId: deps.serverId, conversationId, title });
}

/**
 * The folder for saving single files (`saveResultFile`, `saveCloudFolderFile`), in the main
 * process's dialog showing `title`. Null when the person cancels.
 */
export function chooseSaveFolder(deps: CloudTaskDeps, title: string): Promise<string | null> {
  return deps.host<string | null>('file.chooseFolder', { serverId: deps.serverId, title });
}

/**
 * 「保存到电脑」 for a task without a folder: one result file into a folder the person picked
 * (`chooseSaveFolder`), beside any file of the same name.
 */
export async function saveResultFile(deps: CloudTaskDeps, input: { conversationId: string; change: FileChange; folder: string }) {
  const { conversationId, folder } = input;
  let { change } = input;
  if (change.kind === 'deleted' || change.linkTarget !== undefined) throw new Error('Only a result file can be saved');
  if (!await stageResult(deps, conversationId, change)) {
    const { changes } = await deps.call('results.changes', { conversationId });
    const updated = changes.find((entry) => entry.path === change.path);
    if (!updated || updated.kind === 'deleted' || updated.linkTarget !== undefined || !await stageResult(deps, conversationId, updated)) {
      throw new ResultsChangedError();
    }
    change = updated;
  }
  const placed = await deps.host<Placed>('file.save', {
    serverId: deps.serverId, group: conversationId, sha256: change.newSha256,
    folder, name: change.path.split('/').pop()!, executable: change.executable,
  });
  if (!placed.placed) throw new Error('The result could not be saved');
  return placed.path;
}
