/**
 * New cloud tasks as the person sees them: sends the first message of a conversation, shows how
 * far it is from the records the main process keeps (`operations.ts`), and lets the person try
 * again, stop, or run the message on this computer.
 */
import { removeIndexEntry } from '@/core/session/conversationStorage';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore, type CloudSendFailure, type CloudSendRequest, type CloudSendState } from '@/stores/cloudTaskStore';
import { useRunLocationStore } from '@/stores/runLocationStore';
import { messageWithAttachments, planCloudAttachments } from './attachments';
import { invokeCloud } from './bridge';
import { readMessages, watchAccepted } from './cloudFollowUp';
import { sendFailure } from './cloudTaskRuntime';
import { cloudConnection } from './connection';
import { entryHere, showDeletions } from './conversationDeletion';
import { lineOf, sameLine, type DataLine } from './dataLine';
import { editOffer, readEdits, watchEdits } from './messageEdits';
import { showMovesBack } from './moveBack';
import { showHandOvers } from './moveToCloud';
import { deletedHere } from './operationHandlers';
import { currentRound, refreshOperations, watchOperations } from './operationRounds';
import { isTaskOffer, revokeFor, revokeOf, wasSent, type LocalOffer, type LocalTask, type NewOperation, type Operation } from './operations';
import { endWaitToRunHere,messageOfTask, runTaskHere, startedHere, waitsToRunHere, waitToRunHere } from './runHere';
import { closeHeld, connectionIsBack, endWaits, failureOf, goOn, reaches, recordOf, takeBack, waitAnew } from './sendRecords';
import { showStoppedRequests } from './stoppedRequests';
import { uploadBytes, type CloudTaskRequest, type UploadRecord } from './uploadRecords';

/** The first message of a conversation, and what the cloud runs it with. */
export interface NewCloudTask {
  messageId: string;
  /** `message` holds the words without the lines that name the attachments. */
  task: CloudTaskRequest;
  cloudFolderId?: string;
  local: LocalTask;
}

/** The server the person sent a task to, with its data once this computer has been greeted by it. */
type Destination = Omit<DataLine, 'dataEpoch'> & Partial<DataLine>;

/** Tasks whose files are being read, or could not be: they have no record yet. */
const unsaved = new Map<string, { task: NewCloudTask; to: Destination | null }>();
/** Those of them the person stopped. */
const stopped = new Set<string>();

function requestOf({ messageId, task, cloudFolderId, local }: NewCloudTask): CloudSendRequest {
  return {
    task, messageId, localFolderPath: local.folderPath, attachments: [...local.filePaths, ...local.imagePaths],
    ...(cloudFolderId !== undefined && { cloudFolderId }),
    ...(local.goalObjective !== undefined && { goalObjective: local.goalObjective }),
  };
}

function taskOf({ params, local }: Operation): NewCloudTask {
  const { permissionMode, model, teamId, goal, workspace, messageId } = params as unknown as CloudTaskRequest
    & { messageId: string; workspace: { kind: string; cloudFolderId?: string } };
  return {
    messageId, local: local!,
    task: {
      message: local!.text, permissionMode, model, ...(teamId !== undefined && { teamId }), ...(goal && { goal: { objective: goal.objective } }),
    },
    ...(workspace.cloudFolderId !== undefined && { cloudFolderId: workspace.cloudFolderId }),
  };
}

/** Reads the files of the task and saves it as a record for `line`, which the round of the connection sends. */
async function open(task: NewCloudTask, line: DataLine, then: NewOperation[] = []): Promise<Operation> {
  const { local, messageId, cloudFolderId } = task;
  const plan = planCloudAttachments([...local.filePaths, ...local.imagePaths], local.folderPath, cloudFolderId === undefined ? undefined : messageId);
  const { goal, ...settings } = task.task;
  const workspace = cloudFolderId !== undefined ? { kind: 'cloudFolder', cloudFolderId }
    : { kind: local.folderPath !== null || plan.staged.length > 0 ? 'upload' : 'empty' };
  const operation = {
    opId: crypto.randomUUID(), kind: 'createTask', line, method: 'tasks.create', local,
    params: {
      ...settings, message: messageWithAttachments(task.task.message, plan.paths), workspace, messageId,
      conversationId: crypto.randomUUID(), clientRequestId: crypto.randomUUID(),
      ...(goal && { goal: { objective: goal.objective, goalId: crypto.randomUUID() } }),
    },
  } as unknown as NewOperation;
  await invokeCloud('upload.prepareTask', { serverId: line.serverId, operation, then, root: local.folderPath, attachments: plan.staged });
  return (await invokeCloud<Operation | null>('operations.get', { opId: operation.opId }))!;
}

/** Where a task goes that the person sends now. */
export function currentDestination(): Destination | null {
  const snapshot = cloudConnection.getSnapshot();
  const { server } = snapshot;
  return lineOf(snapshot) ?? (server && { serverId: server.serverId, deviceId: server.deviceId });
}

/** Sends the message `task` of the conversation, which already shows it, to the server the person chose it for. */
export async function sendNewTask(task: NewCloudTask, to = currentDestination()): Promise<void> {
  await prepare(task, to);
}

async function prepare(task: NewCloudTask, to: Destination | null): Promise<void> {
  const { conversationId } = task.local;
  const store = useCloudTaskStore.getState();
  const request = requestOf(task);
  const failed = (failure: CloudSendFailure) => store.setSend(conversationId, { phase: 'failed', sentBytes: 0, totalBytes: 0, request, failure });
  unsaved.set(conversationId, { task, to });
  const line = lineOf(cloudConnection.getSnapshot());
  if (line && to && !sameLine(line, { ...line, ...to })) return failed({ kind: 'otherServer' });
  if (!line) return failed({ kind: 'offline' });
  store.setSend(conversationId, { phase: 'preparing', sentBytes: 0, totalBytes: 0, request });
  let op;
  try {
    op = await open(task, line);
  } catch (error) {
    stopped.delete(conversationId);
    const failure = sendFailure(error);
    if (failure.kind === 'other') console.error('[cloud] preparing the task failed', error);
    // A conversation deleted meanwhile took its send with it.
    if (useCloudTaskStore.getState().sends[conversationId]) failed(failure);
    else unsaved.delete(conversationId);
    return;
  }
  unsaved.delete(conversationId);
  const send = useCloudTaskStore.getState().sends[conversationId];
  if (send) store.setSend(conversationId, { ...send, opId: op.opId });
  if (stopped.delete(conversationId)) await goOn(op, await takeBack(op, 'ifNotCommitted', 'none'));
  else await refreshOperations();
}

/** Stops a task that is still on its way. A task the server has already begun stays in the cloud. */
export async function stopSend(localId: string): Promise<void> {
  const send = useCloudTaskStore.getState().sends[localId];
  if (!send || send.withdrawing) return;
  if (send.opId === undefined) {
    if (!unsaved.has(localId)) return;
    stopped.add(localId);
    useCloudTaskStore.getState().setSend(localId, { ...send, withdrawing: true });
    return;
  }
  const { op, revoke } = await recordOf(send.opId);
  if (op && !revoke && op.state !== 'concluded') await goOn(op, await takeBack(op, 'ifNotCommitted', 'none'));
}

/** Tries a send that stopped again; files that changed on this computer are read again. */
export async function retrySend(localId: string): Promise<void> {
  const send = useCloudTaskStore.getState().sends[localId];
  if (!send) return;
  if (send.opId === undefined) {
    const kept = unsaved.get(localId);
    if (kept && send.phase === 'failed') await prepare(kept.task, kept.to);
    return;
  }
  const { op, revoke } = await recordOf(send.opId);
  if (!op || revoke) return;
  if (op.problem === 'sourceChanged' && op.state === 'blocked') {
    try {
      await open(taskOf(op), op.line, [revokeFor(op, 'ifNotCommitted', 'replace')]);
    } catch (error) {
      const failure = sendFailure(error);
      if (failure.kind === 'other') console.error('[cloud] reading the files of the task again failed', error);
      useCloudTaskStore.getState().setSend(localId, { ...send, phase: 'failed', failure });
      return;
    }
  } else if (op.state === 'blocked') await invokeCloud('operations.advance', { opId: op.opId, version: op.version, change: { event: 'retryUpload' } });
  await refreshOperations();
  await currentRound()?.retry(op.opId);
}

/**
 * 「改用这台电脑」: takes the task back from the server and runs its message here once the server
 * has said that it did not begin. `ask` puts the question to the person: `switch` when the server
 * may have the task and can be asked, `repeat` when it cannot. A yes counts for this one run.
 */
export async function runSendHere(localId: string, ask: (question: 'switch' | 'repeat') => Promise<boolean>): Promise<void> {
  const send = useCloudTaskStore.getState().sends[localId];
  if (!send) return;
  if (send.opId === undefined) {
    const task = unsaved.get(localId)?.task;
    if (!task || send.phase !== 'failed') return;
    unsaved.delete(localId);
    useRunLocationStore.getState().setLastRunLocation('local');
    await runTaskHere(task.messageId, task.local);
    return;
  }
  const before = await recordOf(send.opId);
  if (!before.op || before.op.state === 'concluded') return;
  const canAsk = reaches(before.op.line);
  if (wasSent(before.op) && !before.revoke && canAsk && !await ask('switch')) return;
  // Only a yes to this question lets the message run here before the server has said that it did not begin.
  const mayRepeat = wasSent(before.op) && !canAsk;
  if (mayRepeat && !await ask('repeat')) return;
  useRunLocationStore.getState().setLastRunLocation('local');
  // The answer of the server may have arrived while the question was open.
  const { op, revoke } = await recordOf(send.opId);
  if (!op || op.state === 'concluded') return;
  const revokeId = revoke?.opId ?? await takeBack(op, 'ifNotCommitted', 'runHere');
  if (!mayRepeat || !wasSent(op)) {
    waitToRunHere(revokeId);
    waitAnew(revokeId);
    await goOn(op, revokeId);
    currentRound()?.wake(op.subject);
    return;
  }
  const { messageId, local } = taskOf(op);
  await runTaskHere(messageId, local);
  await refreshOperations();
}

/** 「在这台电脑执行」 under a message the cloud did not run. */
export async function runOfferHere(localId: string): Promise<void> {
  const offer = useCloudTaskStore.getState().offers[localId];
  if (!offer) return;
  useRunLocationStore.getState().setLastRunLocation('local');
  await runTaskHere(offer.messageId, offer.task, offer.opId);
}

/** 「编辑后发送」: the message goes back into the message field of its conversation. */
export async function putOfferBack(localId: string): Promise<void> {
  const offer = useCloudTaskStore.getState().offers[localId];
  if (offer && await editOffer(localId, offer.opId)) useChatStore.getState().deleteMessagesFrom(localId, offer.messageId);
}

/** What the conversation shows of the record; null when its message has gone on elsewhere. */
async function sendOf(op: Operation, revoke: Operation | undefined): Promise<CloudSendState | null> {
  const task = taskOf(op);
  const { conversationId } = task.local;
  if (useCloudTaskStore.getState().links[conversationId] || revoke?.then === 'replace') return null;
  if (await startedHere(task.messageId, task.local)) return null;
  const row = await invokeCloud<UploadRecord | null>('operations.files', { opId: op.opId });
  const failure = failureOf(op, revoke);
  // The person sees the button again, and no run starts by itself after that.
  if (revoke && failure) endWaitToRunHere(revoke.opId);
  const shown = {
    opId: op.opId, request: requestOf(task), totalBytes: row ? uploadBytes(row) : 0, sentBytes: currentRound()?.sentBytes(op.opId) ?? 0,
    ...(revoke && !waitsToRunHere(revoke.opId) && !failure && { withdrawing: true }),
  };
  if (!failure) return { ...shown, phase: !revoke && op.state === 'uploading' ? 'uploading' : 'preparing' };
  if (op.state === 'blocked' && op.problem === 'noSpace' && !revoke && row?.space && failure.kind === 'other') return { ...shown, ...row.space, phase: 'noSpace' };
  return { ...shown, phase: 'failed', failure };
}

/** Whether the offer still stands: its message is the last one of the conversation, and no run has it. */
async function stands({ messageId, task }: LocalOffer): Promise<boolean> {
  if (await deletedHere(task)) return false;
  await useChatStore.getState().loadConversation(task.conversationId);
  const messages = useChatStore.getState().conversations[task.conversationId]?.messages;
  // A conversation that cannot be read now keeps its offer.
  if (messages === undefined) return true;
  const last = messages.filter(({ role }) => role === 'user').at(-1);
  return last?.id === messageId && last.runId === undefined;
}

/** Drops what the main process keeps of messages whose conversation was deleted here before the application closed. */
async function forgetDeleted(): Promise<void> {
  for (const id of await invokeCloud<string[]>('inputs.owners')) {
    if (await entryHere(id) === undefined) await invokeCloud('operations.forget', { localConversationId: id });
  }
}

/** Reads the records and offers, shows them, and takes back the tasks of conversations that were deleted here. */
async function readSends(): Promise<void> {
  if (cloudConnection.getSnapshot().status === 'connected') connectionIsBack();
  const all = await invokeCloud<Operation[]>('operations.list');
  showMovesBack(all);
  showHandOvers(all);
  showDeletions(all);
  showStoppedRequests(all);
  const sends: Record<string, CloudSendState> = {};
  const dropped: Operation[] = [];
  for (const op of all) {
    if (op.kind !== 'createTask') continue;
    const revoke = revokeOf(all, op);
    if (await deletedHere(op.local!)) {
      if (!revoke) dropped.push(op);
      continue;
    }
    if (!revoke || revoke.then !== 'replace') await messageOfTask(String(op.params.messageId), op.local!);
    const send = await sendOf(op, revoke);
    if (send) sends[op.local!.conversationId] = send;
  }
  const offers: Record<string, LocalOffer> = {};
  const offered = await invokeCloud<LocalOffer[]>('operations.offers');
  for (const offer of offered) {
    // `readMessages` shows the others.
    if (!isTaskOffer(offer)) continue;
    // The conversation shows a task the server took; nothing is asked about it.
    if (offer.accepted && !await deletedHere(offer.task)) continue;
    if (!offer.accepted && await stands(offer)) offers[offer.task.conversationId] = offer;
    else await invokeCloud('operations.closeOffer', { opId: offer.opId });
  }
  useCloudTaskStore.getState().setTaskRecords(sends, offers);
  await readEdits(offered);
  await readMessages(all, offered);
  await closeHeld(all);
  for (const op of dropped) {
    // Its answer closes the record before this one is opened when the server was faster.
    const now = await recordOf(op.opId);
    if (now.op && !now.revoke && now.op.state !== 'concluded') await goOn(op, await takeBack(op, 'always', 'dropLocal'));
  }
}

/**
 * Keeps what conversations show of new tasks as the records are. `ready` resolves once they have
 * been read the first time: a conversation whose task may be in the cloud is then known as one.
 */
export function watchSends(): { ready: Promise<void>; stop: () => void } {
  let reading: Promise<void> | undefined;
  let again = false;
  let over = false;
  const read = (): Promise<void> => {
    again = reading !== undefined;
    reading ??= (async () => {
      try {
        do {
          again = false;
          await readSends();
        } while (again && !over);
      } finally {
        reading = undefined;
      }
    })();
    return reading;
  };
  const changed = () => { void read(); };
  const stops = [
    watchOperations(changed),
    watchAccepted(),
    watchEdits(),
    cloudConnection.subscribe(changed),
    useChatStore.subscribe((state, previous) => {
      if (state.conversationIndex === previous.conversationIndex) return;
      const deleted = Object.keys(previous.conversationIndex).filter(id => !state.conversationIndex[id]);
      // The record on disk is asked as well (`entryHere`), and the deletion takes its entry out later.
      if (deleted.length > 0) {
        void Promise.all(deleted.map(async id => {
          await removeIndexEntry(id);
          await invokeCloud('operations.forget', { localConversationId: id });
        })).then(changed);
      }
    }),
  ];
  return {
    ready: Promise.all([read(), forgetDeleted()]).then(() => {}),
    stop: () => {
      over = true;
      endWaits();
      for (const stop of stops) stop();
    },
  };
}
