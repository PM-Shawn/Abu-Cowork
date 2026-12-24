/**
 * New cloud tasks as the person sees them: sends the first message of a conversation, shows how
 * far it is from the records the main process keeps (`operations.ts`), and lets the person try
 * again, stop, or run the message on this computer.
 */
import { rebuildImageAttachments } from '@/components/chat/imageAttachmentRebuild';
import { removeIndexEntry } from '@/core/session/conversationStorage';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore, type CloudSendFailure, type CloudSendRequest, type CloudSendState } from '@/stores/cloudTaskStore';
import {
  getComposerDraftKey, getComposerDraftScopeForEnterpriseMode, updateComposerDraft,
} from '@/stores/composerDraftStore';
import { useEnterpriseStore } from '@/stores/enterpriseStore';
import { useRunLocationStore } from '@/stores/runLocationStore';
import { getBaseName } from '@/utils/pathUtils';
import { messageWithAttachments, planCloudAttachments } from './attachments';
import { invokeCloud } from './bridge';
import { sendFailure } from './cloudTaskRuntime';
import { cloudConnection } from './connection';
import { lineOf, sameLine, type DataLine } from './dataLine';
import { deletedHere, operationHandlers } from './operationHandlers';
import { closeUnsent, currentRound, operationsChanged, refreshOperations, watchOperations } from './operationRounds';
import { revokeOf, wasSent, type LocalOffer, type LocalTask, type NewOperation, type Operation } from './operations';
import { closeOffer, endWaitToRunHere, messageOfTask, runTaskHere, startedHere, waitsToRunHere, waitToRunHere } from './runHere';
import { uploadBytes, type CloudTaskRequest, type UploadRecord } from './uploadRecords';

/** The first message of a conversation, and what the cloud runs it with. */
export interface NewCloudTask {
  messageId: string;
  /** `message` holds the words without the lines that name the attachments. */
  task: CloudTaskRequest;
  cloudFolderId?: string;
  local: LocalTask;
}

/** How long the connection may be away before a send says so, and how long the server may take to give a task back. */
export const AWAY_MS = 2_000;
export const BUSY_MS = 15_000;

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

const reaches = (line: DataLine): boolean => {
  const snapshot = cloudConnection.getSnapshot();
  const current = lineOf(snapshot);
  return snapshot.status === 'connected' && current !== null && sameLine(current, line);
};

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

const revokeFor = (op: Operation, mode: 'ifNotCommitted' | 'always', then: NonNullable<NewOperation['then']>): NewOperation => ({
  opId: crypto.randomUUID(), kind: 'revoke', line: op.line, method: 'inputs.revoke', targetOpId: op.opId, then,
  params: {
    conversationId: op.subject, messageId: op.params.messageId, sourceKind: 'create', sourceRequestId: op.params.clientRequestId,
    mode, clientRequestId: crypto.randomUUID(),
  },
});

/** Asks the server to give the task back; the answer decides what becomes of its message. */
async function takeBack(op: Operation, mode: 'ifNotCommitted' | 'always', then: NonNullable<NewOperation['then']>): Promise<string> {
  const operation = revokeFor(op, mode, then);
  await invokeCloud('operations.open', { operations: [operation] });
  return operation.opId;
}

/** Goes on with a revoke: with the connection, or at once when nothing of the task has left this computer. */
async function goOn(op: Operation, revokeId: string): Promise<void> {
  if (!reaches(op.line)) await closeUnsent(revokeId, operationHandlers);
  await refreshOperations();
}

async function recordOf(opId: string): Promise<{ op?: Operation; revoke?: Operation }> {
  const all = await invokeCloud<Operation[]>('operations.list');
  const op = all.find(record => record.opId === opId);
  return { op, revoke: op && revokeOf(all, op) };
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
  if (wasSent(before.op) && !canAsk && !await ask('repeat')) return;
  useRunLocationStore.getState().setLastRunLocation('local');
  // The answer of the server may have arrived while the question was open.
  const { op, revoke } = await recordOf(send.opId);
  if (!op || op.state === 'concluded') return;
  const revokeId = revoke?.opId ?? await takeBack(op, 'ifNotCommitted', 'runHere');
  if (canAsk || !wasSent(op)) {
    waitToRunHere(revokeId);
    since.delete(revokeId);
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

/** 「放回输入框」: the message goes back into the message field of its conversation. */
export async function putOfferBack(localId: string): Promise<void> {
  const offer = useCloudTaskStore.getState().offers[localId];
  if (!offer) return;
  const { messageId, task } = offer;
  const message = useChatStore.getState().conversations[localId]?.messages.find(({ id }) => id === messageId);
  if (!message) return;
  const text = task.goalObjective === undefined ? task.text : `/goal ${task.goalObjective}`;
  const scope = getComposerDraftScopeForEnterpriseMode(useEnterpriseStore.getState().mode);
  updateComposerDraft(getComposerDraftKey(localId, scope), draft => ({
    ...draft,
    text: [draft.text, text].filter(Boolean).join('\n'),
    images: [...draft.images, ...rebuildImageAttachments(message.content, `put-back-${messageId}`) ?? []],
    files: [...draft.files, ...task.filePaths.map(path => ({ id: crypto.randomUUID(), path, name: getBaseName(path) }))],
  }));
  await closeOffer(offer);
  useChatStore.getState().deleteMessagesFrom(localId, messageId);
}

/** When something that may pass was first seen: the connection away, or a revoke without its answer. */
const since = new Map<string, number>();
const looks = new Map<string, ReturnType<typeof setTimeout>>();

/** Whether `key` has lasted for `limit`; the sends are read again once it has. */
function lasted(key: string, limit: number): boolean {
  const now = performance.now();
  if (!since.has(key)) since.set(key, now);
  const left = limit - (now - since.get(key)!);
  if (left > 0) {
    clearTimeout(looks.get(key));
    looks.set(key, setTimeout(operationsChanged, left));
  }
  return left <= 0;
}

const AWAY = 'connection';

function failureOf(op: Operation, revoke: Operation | undefined): CloudSendFailure | undefined {
  const { status, server } = cloudConnection.getSnapshot();
  const { line } = op;
  const known = lineOf(cloudConnection.getSnapshot());
  const other = status === 'unpaired' || (server && (server.serverId !== line.serverId || server.deviceId !== line.deviceId)) || (known && !sameLine(known, line));
  if (revoke) {
    if (reaches(line) ? !lasted(revoke.opId, BUSY_MS) : !other && !lasted(AWAY, AWAY_MS)) return undefined;
    // The person sees the button again, and no run starts by itself after that.
    endWaitToRunHere(revoke.opId);
    return other ? { kind: 'otherServer' } : { kind: 'unconfirmed', busy: reaches(line) };
  }
  if (other) return { kind: 'otherServer' };
  if (op.state === 'blocked') return { kind: op.problem === 'noSpace' ? 'other' : op.problem! };
  if (!reaches(line)) return lasted(AWAY, AWAY_MS) ? { kind: 'waiting', asked: wasSent(op) } : undefined;
  const stop = currentRound()?.stopOf(op.opId);
  return stop === undefined ? undefined : sendFailure(stop);
}

/** What the conversation shows of the record; null when its message has gone on elsewhere. */
async function sendOf(op: Operation, revoke: Operation | undefined): Promise<CloudSendState | null> {
  const task = taskOf(op);
  const { conversationId } = task.local;
  if (useCloudTaskStore.getState().links[conversationId] || revoke?.then === 'replace') return null;
  if (await startedHere(task.messageId, task.local)) return null;
  const row = await invokeCloud<UploadRecord | null>('operations.files', { opId: op.opId });
  const failure = failureOf(op, revoke);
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

/** The conversations here that a record or an offer belongs to. */
const recorded = new Set<string>();

/** Reads the records and offers, shows them, and takes back the tasks of conversations that were deleted here. */
async function readSends(): Promise<void> {
  if (cloudConnection.getSnapshot().status === 'connected') since.delete(AWAY);
  const all = await invokeCloud<Operation[]>('operations.list');
  const sends: Record<string, CloudSendState> = {};
  const dropped: Operation[] = [];
  recorded.clear();
  for (const op of all) {
    if (op.kind !== 'createTask') continue;
    const revoke = revokeOf(all, op);
    recorded.add(op.local!.conversationId);
    if (await deletedHere(op.local!)) {
      if (!revoke) dropped.push(op);
      continue;
    }
    if (!revoke || revoke.then !== 'replace') await messageOfTask(String(op.params.messageId), op.local!);
    const send = await sendOf(op, revoke);
    if (send) sends[op.local!.conversationId] = send;
  }
  const offers: Record<string, LocalOffer> = {};
  for (const offer of await invokeCloud<LocalOffer[]>('operations.offers')) {
    recorded.add(offer.task.conversationId);
    if (await stands(offer)) offers[offer.task.conversationId] = offer;
    else await invokeCloud('operations.closeOffer', { opId: offer.opId });
  }
  useCloudTaskStore.getState().setTaskRecords(sends, offers);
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
    cloudConnection.subscribe(changed),
    useChatStore.subscribe((state, previous) => {
      if (state.conversationIndex === previous.conversationIndex) return;
      const deleted = [...recorded].filter(id => previous.conversationIndex[id] && !state.conversationIndex[id]);
      // The record on disk is asked as well (`entryHere`), and the deletion takes its entry out later.
      if (deleted.length > 0) void Promise.all(deleted.map(removeIndexEntry)).then(changed);
    }),
  ];
  return {
    ready: read(),
    stop: () => {
      over = true;
      for (const timer of looks.values()) clearTimeout(timer);
      looks.clear();
      since.clear();
      for (const stop of stops) stop();
    },
  };
}
