/**
 * Running a cloud conversation again gives files of its folder back what they held before the
 * turns that leave. For a folder of this computer both sides do so together: the server restores
 * its files with the request, and this computer its own once the server has taken it
 * (`restoreFiles` records), before anything else is asked about the conversation.
 */
import { portablePathKey, RpcErrorCode, type RerunPlan } from '@abu/protocol';
import { judgeRedo, type RedoFile, type RedoOptions } from '@/core/session/redoRestore';
import { forgetTurns, readCurrentSide, readTurnUndoRecord, refreshWriteBackTurn } from '@/core/session/turnChanges';
import { compareDisplay, type RecordedSide } from '@/core/session/turnRules';
import { actionOf, holds, type PlannedFile, type SkippedFile, type TurnUndoPlan } from '@/core/session/turnUndo';
import { exists } from '@/core/tools/fsBridge';
import { format, getI18n } from '@/i18n';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';
import { canonicalizeElectronPathForPolicy } from '@/utils/electronHost';
import { normalizeSeparators } from '@/utils/pathUtils';
import { leavesWith, removedChanges } from '@/utils/rewindImpact';
import { CloudRpcError } from './client';
import { writeBackAfterRestore } from './cloudTaskRuntime';
import type { Following, OperationEnd, OperationHandler, OperationRound } from './operationRounds';
import { restoreOf, type FolderSide, type Operation, type OwnFiles, type RestoredFiles } from './operations';
import { restoreFolderFile, settleTurnCopies } from './turnCopies';

type OwnFile = OwnFiles['files'][number];

const folderOf = (root: string): string => normalizeSeparators(root).replace(/\/+$/u, '');

/** Tells the path in the folder of a path as a turn recorded it. A turn of this computer names the folder its links lead to. */
async function pathsIn(root: string): Promise<(path: string) => string | undefined> {
  const resolved = await canonicalizeElectronPathForPolicy(folderOf(root));
  const folders = [folderOf(root), ...(resolved === null ? [] : [folderOf(resolved)])];
  return (path) => {
    const folder = folders.find((start) => path.startsWith(`${start}/`));
    return folder === undefined ? undefined : path.slice(folder.length + 1);
  };
}

export const folderSideOf = (side: FolderSide | RecordedSide): FolderSide => (side.kind === 'absent' ? { kind: 'absent' } : { kind: 'file', sha256: side.sha256! });
const recordedSideOf = (side: FolderSide): RecordedSide => ({ kind: side.kind, sha256: side.kind === 'file' ? side.sha256 : undefined });

const sameContent = (a: RecordedSide, b: RecordedSide): boolean => a.kind === b.kind && a.sha256 === b.sha256;

/** What becomes of a file that the server can restore: what it is given here, why it stays, or nothing when it is no matter of these turns. */
type Joined = OwnFile | { reason: SkippedFile['reason'] } | undefined;

function joined(path: string, target: RecordedSide, found: readonly RedoFile[]): Joined {
  const skipped = found.find((file) => file.verdict === 'skip');
  if (skipped) return { reason: skipped.reason };
  // Two spellings of one file, each with only a part of its changes.
  if (found.length > 1) return { reason: 'changed-since' };
  const [file] = found as Exclude<RedoFile, { verdict: 'skip' }>[];
  if (!sameContent(file.target, target)) return file.verdict === 'restore' ? { reason: 'not-on-server' } : undefined;
  const now = file.verdict === 'restore' ? file.chain[file.chain.length - 1].end : file.target;
  return { path, now: folderSideOf(now), target: folderSideOf(target) };
}

/**
 * The plan of the server together with what this computer finds in the folder `root`: a file goes
 * back only when both sides can give it the same content. `runs` are the turns that leave.
 */
export async function planInFolder(plan: RerunPlan, conversationId: string, root: string, runs: readonly string[], options: RedoOptions):
Promise<{ shown: TurnUndoPlan; files: OwnFile[] }> {
  const relativeOf = await pathsIn(root);
  const targets = new Map(plan.willRestore.map(({ path, target }) => [portablePathKey(path), recordedSideOf(target)]));
  const { loopIds, mixed } = removedChanges(runs, useCloudTaskStore.getState().writeBackTurns[conversationId] ?? []);
  const judged = await judgeRedo(conversationId, loopIds, {
    ...options, mixed,
    serverTarget: (path) => {
      const relative = relativeOf(path);
      return relative === undefined ? undefined : targets.get(portablePathKey(relative));
    },
  });

  const willRestore: PlannedFile[] = [];
  const wontRestore: SkippedFile[] = [];
  const files: OwnFile[] = [];
  const skip = (path: string, reason: SkippedFile['reason'], display = path) => { wontRestore.push({ path, display, reason }); };
  const here = new Map<string, RedoFile[]>();
  for (const file of judged) {
    const relative = relativeOf(file.path);
    if (relative !== undefined) here.set(portablePathKey(relative), [...(here.get(portablePathKey(relative)) ?? []), file]);
    // The server has nothing outside the folder of the task.
    else if (file.verdict !== 'in-place') skip(file.path, file.verdict === 'skip' ? file.reason : 'not-on-server', file.display);
  }
  const take = (path: string): RedoFile[] | undefined => {
    const found = here.get(portablePathKey(path));
    here.delete(portablePathKey(path));
    return found;
  };

  const folderExists = await exists(root);
  for (const { path, ...planned } of plan.willRestore) {
    const target = recordedSideOf(planned.target);
    const found = take(path);
    let file: Joined;
    if (found) file = joined(path, target, found);
    else if (!folderExists) file = { reason: 'folder-gone' };
    // No turn here tells of the file, so only one that holds the same already goes along.
    else if (await holds(await readCurrentSide(`${folderOf(root)}/${path}`), target.kind, target.sha256)) {
      file = { path, now: folderSideOf(target), target: folderSideOf(target) };
    } else file = { reason: 'changed-since' };
    if (!file) continue;
    if ('reason' in file) {
      skip(path, file.reason);
      continue;
    }
    files.push(file);
    willRestore.push({ path, display: path, action: actionOf('undo', file.now.kind, file.target.kind) });
  }
  for (const { path, reason } of plan.wontRestore) {
    const own = take(path)?.find((file) => file.verdict === 'skip');
    skip(path, own?.reason ?? reason);
  }
  // The server restores nothing of these. One that only write-backs changed is as the server has it.
  for (const found of here.values()) {
    for (const file of found) {
      if (!file.ranHere || file.verdict === 'in-place') continue;
      skip(relativeOf(file.path)!, file.verdict === 'skip' ? file.reason : 'not-on-server');
    }
  }
  return { shown: { willRestore, wontRestore: wontRestore.sort(compareDisplay) }, files };
}

/** Brings the write-back `loopId` up to date with files of the folder that hold other content by now. */
async function settleWriteBack(conversationId: string, loopId: string, root: string, files: readonly OwnFile[]): Promise<void> {
  const relativeOf = await pathsIn(root);
  const restored = new Map(files.map(({ path, target }) => [portablePathKey(path), target]));
  const changed = ((await readTurnUndoRecord(conversationId, loopId))?.entries ?? []).flatMap(({ path }) => {
    const relative = relativeOf(path);
    const now = relative === undefined ? undefined : restored.get(portablePathKey(relative));
    return now ? [{ path, now }] : [];
  });
  if (changed.length === 0) return;
  await settleTurnCopies(conversationId, loopId, changed);
  await refreshWriteBackTurn(conversationId, loopId);
}

/**
 * The turns `runs` have left the conversation. What this computer keeps of their changes goes, with
 * the write-backs that hold nothing else. One that holds results of turns that stay goes on with
 * those, and with what the files `restored` in the folder `root` hold now.
 */
export async function forgetRemovedTurns(conversationId: string, runs: readonly string[], root?: string, restored: readonly OwnFile[] = []): Promise<void> {
  const writeBacks = () => useCloudTaskStore.getState().writeBackTurns[conversationId] ?? [];
  const { loopIds, mixed } = removedChanges(runs, writeBacks());
  if (root !== undefined && restored.length > 0) {
    for (const loopId of mixed) await settleWriteBack(conversationId, loopId, root, restored);
  }
  await forgetTurns(conversationId, loopIds.filter((loopId) => !mixed.includes(loopId)));
  const turns = writeBacks();
  const left = turns.filter((turn) => !leavesWith(runs, turn)).map((turn) => {
    const runIds = turn.runIds?.filter((id) => !runs.includes(id));
    if (!runIds || runIds.length === turn.runIds!.length) return turn;
    return { ...turn, runIds, runId: runs.includes(turn.runId!) ? runIds[runIds.length - 1] : turn.runId };
  });
  if (left.length < turns.length || left.some((turn, index) => turn !== turns[index])) useCloudTaskStore.getState().setWriteBackTurns(conversationId, left);
}

/** The server has run the conversation again for `rerun`: this computer goes on with its files and with what it keeps of the turns that left. */
export async function followRerun(rerun: Operation, { outcome, left }: OperationEnd, following?: Following): Promise<Following | undefined> {
  const { ownFiles } = rerun;
  if (!ownFiles || left || outcome?.now?.deleted) return following;
  if (ownFiles.files.length > 0) return { ...following, open: [restoreOf(rerun)] };
  await forgetRemovedTurns(ownFiles.conversationId, ownFiles.runs);
  return following;
}

/** Gives one file of the folder its content from the server, while it still holds what the person was asked about. */
async function giveBack(op: Operation, round: OperationRound, root: string, { path, now, target }: OwnFile): Promise<RestoredFiles[number]['outcome']> {
  let content: { data: string; executable: boolean } | undefined;
  if (target.kind === 'file') {
    try {
      content = await round.read(op, 'rerun.target', { conversationId: op.subject, rerunRequestId: String(op.params.rerunRequestId), path });
    } catch (error) {
      // The server keeps it no longer.
      if (error instanceof CloudRpcError && error.code === RpcErrorCode.notFound) return 'kept';
      throw error;
    }
  }
  // One file at a time; a file that fails leaves the others to run.
  const [written] = await Promise.allSettled([restoreFolderFile({ root, path, now, target, ...content })]);
  if (written.status === 'rejected') console.error('[cloud] A file could not be restored:', written.reason);
  return written.status === 'fulfilled' && written.value === 'done' ? 'restored' : 'kept';
}

export const restoreFiles: OperationHandler = {
  async step(op, round) {
    if (op.state === 'restoring') {
      const { conversationId, runs, root, files } = op.ownFiles!;
      const outcomes: RestoredFiles = [];
      // Without a folder here the files are the server's alone.
      for (const file of files) outcomes.push({ path: file.path, outcome: root === undefined ? 'restored' : await giveBack(op, round, root, file) });
      const restored = files.filter((_, index) => outcomes[index].outcome === 'restored');
      await forgetRemovedTurns(conversationId, runs, root, restored);
      if (await round.change(op, { event: 'filesRestored', files: outcomes }) && restored.length < files.length) {
        const title = format(getI18n().chat.undoPartialNotice, { done: restored.length, notDone: files.length - restored.length });
        useToastStore.getState().addToast({ type: 'warning', title });
      }
      return true;
    }
    const reply = await round.ask(op, 'rerun.restored');
    if ('refusal' in reply) {
      const { code } = reply.refusal;
      // The server waits for no word about these files any more.
      if (code !== RpcErrorCode.notFound) throw reply.refusal;
      await round.conclude(reply.record, { accepted: false, answer: { code } });
      return true;
    }
    await round.conclude(reply.record, { accepted: true, answer: reply.result });
    return true;
  },
  closed({ op, left }) {
    if (!left) void writeBackAfterRestore(op.subject);
  },
};
