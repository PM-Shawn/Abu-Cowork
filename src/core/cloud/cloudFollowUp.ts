/**
 * What the person does in a conversation that is in the cloud: sends a later message, takes it
 * back, stops the run, goes on after a stop, and sets, pauses and resumes the goal. Each is a
 * record of the main process (`operations.ts`); what waits for an answer is shown from the records.
 */
import { discardCloudImageEdit } from '@/core/media/mediaJobs';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore, type CloudMessage, type CloudRequest } from '@/stores/cloudTaskStore';
import type { Message } from '@/types';
import type { ImageEditRequest } from '@/types/media';
import { planCloudAttachments } from './attachments';
import { invokeCloud } from './bridge';
import { cloudConnection } from './connection';
import type { WaitingRow } from './copyMerge';
import { entryHere } from './conversationDeletion';
import { lineOf, sameLine, type DataLine } from './dataLine';
import { localTaskOf } from './messageFiles';
import { inMessageField } from './messageEdits';
import { announce, cloudMessage, waitToReturn } from './messageHandlers';
import { showHeldInputs } from './opRunner';
import { currentRound, refreshOperations } from './operationRounds';
import { isTaskOffer, revokeFor, revokeOf, SOURCE_KINDS, type LocalOffer, type LocalTask, type NewOperation, type Operation, type OperationKind } from './operations';
import { runTaskHere } from './runHere';
import { failureOf, goOn, recordOf, takeBack } from './sendRecords';
import type { UploadRecord } from './uploadRecords';

/** The server data the conversation was listed under, while this computer is still paired with it. A message can be sent to it offline. */
export function listedLine(cloudId: string): DataLine | null {
  const line = lineOf(cloudConnection.getSnapshot());
  const origin = useCloudTaskStore.getState().conversations[cloudId]?.listOrigin;
  return line && origin && sameLine(origin, line) ? line : null;
}

/** The message as the conversation shows it. */
export function shownMessage({ messageId, task }: CloudMessage): Message {
  return {
    id: messageId, role: 'user', content: task.content as unknown as Message['content'], timestamp: task.timestamp,
    ...(task.imageEdit && { imageEditRequest: task.imageEdit as unknown as ImageEditRequest }),
  };
}

export interface LaterMessage {
  cloudId: string;
  /** The server data the person saw the conversation of. */
  line: DataLine;
  messageId: string;
  local: LocalTask;
  /** The offer the message goes out for. */
  replaces?: string;
}

/** The messages it was made from: one taken back from the server, and those before that one. */
const originOf = ({ record }: LocalTask) => (record ? [...record.origin, { conversationId: record.conversationId, messageId: record.messageId }] : []);
/** The person sends it again and knows that the one taken back may have run. */
const seenOf = ({ record }: LocalTask) => (record && record.fact !== 'never' ? { seenFact: record.fact } : {});

/** The record of the message; the main process adds the digests of its files. */
const inputOf = ({ cloudId, messageId, local }: LaterMessage, content: string, goalId?: string) => ({
  conversationId: cloudId, messageId, origin: originOf(local), source: 'user', hidden: false, body: { content, timestamp: local.timestamp }, fact: 'never',
  ...(goalId !== undefined && { goalId }),
});

async function open(message: LaterMessage, kind: 'followUp' | 'setGoal', method: string, params: object): Promise<void> {
  const { cloudId, line, local, messageId, replaces } = message;
  const operation = {
    opId: crypto.randomUUID(), kind, line, method, local, params: { ...params, conversationId: cloudId, clientRequestId: crypto.randomUUID() },
  } as unknown as NewOperation;
  const { staged } = planCloudAttachments([...local.filePaths, ...local.imagePaths], null, messageId);
  await invokeCloud('upload.prepareTask', {
    serverId: line.serverId, operation, then: [], root: null, attachments: staged, ...(replaces !== undefined && { replaces }),
  });
  await showHeldInputs();
}

/** Saves the message with copies of its files; the round of the connection sends it. */
export function sendFollowUp(message: LaterMessage): Promise<void> {
  const { local } = message;
  return open(message, 'followUp', 'tasks.send', {
    message: local.text, record: inputOf(message, local.text), ...seenOf(local), ...(local.imageEdit && { imageEdit: local.imageEdit }),
  });
}

/** `/goal <objective>`: a message that sets the goal. `replacesGoalId` is the unfinished one the person agreed to replace. */
export function sendGoal(message: LaterMessage, replacesGoalId?: string): Promise<void> {
  const objective = message.local.goalObjective!;
  return open(message, 'setGoal', 'goals.set', {
    objective, record: inputOf(message, objective, crypto.randomUUID()), ...seenOf(message.local), ...(replacesGoalId !== undefined && { replacesGoalId }),
  });
}

/** 「放回输入框」 of a message on its way. The edit of an image waits in the conversation, because the message field holds none. */
export async function returnMessage({ opId, task }: CloudMessage): Promise<void> {
  const { op, revoke } = await recordOf(opId);
  if (!op || revoke || op.state === 'concluded') return;
  const revokeId = await takeBack(op, 'ifNotCommitted', 'return');
  if (!task.imageEdit) waitToReturn(revokeId);
  await goOn(op, revokeId);
}

export async function retryMessage({ opId }: CloudMessage): Promise<void> {
  const { op, revoke } = await recordOf(opId);
  if (!op || revoke) return;
  if (op.state === 'blocked') await invokeCloud('operations.advance', { opId, version: op.version, change: { event: 'retryUpload' } });
  await refreshOperations();
  await currentRound()?.retry(opId);
}

async function closeOffer({ opId }: CloudMessage): Promise<void> {
  await invokeCloud('operations.closeOffer', { opId });
  await refreshOperations();
}

export async function dropMessage(localId: string, message: CloudMessage): Promise<void> {
  if (message.task.imageEdit) await discardCloudImageEdit(localId, message.task.imageEdit as unknown as ImageEditRequest);
  await closeOffer(message);
}

/** Runs the message on this computer, where its conversation is now. */
export async function runMessageHere({ messageId, task, opId }: CloudMessage): Promise<void> {
  await runTaskHere(messageId, task, opId);
  await refreshOperations();
}

const request = (kind: OperationKind, method: string, line: DataLine, cloudId: string, params: object): NewOperation => ({
  opId: crypto.randomUUID(), kind, line, method, params: { ...params, conversationId: cloudId, clientRequestId: crypto.randomUUID() },
} as NewOperation);

/** What the server data of `line` was asked about the conversation and has not finished. */
export const askedOn = (asked: readonly CloudRequest[] | undefined, line: DataLine | null | undefined): CloudRequest[] =>
  line ? (asked ?? []).filter(item => sameLine(item.line, line)) : [];

/** Opens the records, unless the same is asked already. */
async function ask(kind: OperationKind, line: DataLine, cloudId: string, operations: (all: Operation[]) => NewOperation[]): Promise<void> {
  const all = await invokeCloud<Operation[]>('operations.list');
  if (all.some(op => op.kind === kind && op.subject === cloudId && sameLine(op.line, line) && op.state !== 'concluded')) return;
  await invokeCloud('operations.open', { operations: operations(all) });
  await refreshOperations();
}

/**
 * Stop: takes back the messages that are still on their way, and stops the run the person sees.
 * A second Stop sends the same request again.
 */
export async function stopCloudRun(cloudId: string, line: DataLine): Promise<void> {
  const { asking, conversations } = useCloudTaskStore.getState();
  const asked = askedOn(asking[cloudId], line).find(({ kind }) => kind === 'stopTask');
  if (asked) {
    currentRound()?.resend(cloudId, asked.opId);
    return;
  }
  const seen = conversations[cloudId]?.activeInputId ?? null;
  await ask('stopTask', line, cloudId, all => [
    ...all.filter(op => op.subject === cloudId && sameLine(op.line, line) && SOURCE_KINDS[op.kind] !== undefined && op.state !== 'concluded' && !revokeOf(all, op))
      .map(op => revokeFor(op, 'ifNotCommitted', 'return')),
    request('stopTask', 'tasks.stop', line, cloudId, { seen }),
  ]);
}

/** 「继续发送」: the waiting messages run in their order. `again` are those that may have run and that the person has confirmed. */
export async function continueCloud(cloudId: string, line: DataLine, again: readonly string[]): Promise<void> {
  const goal = useCloudTaskStore.getState().goals[cloudId]?.state;
  await ask('continue', line, cloudId, () => [
    ...again.map(messageId => request('decideInput', 'inputs.decide', line, cloudId, {
      messageId, seenFact: 'mayHaveRun', decision: 'send', newMessageId: crypto.randomUUID(),
    })),
    request('continue', 'tasks.continue', line, cloudId, goal && goal.phase !== 'complete' ? { goalId: goal.id } : {}),
  ]);
}

/**
 * What the person decides about one message that waits on the server, as they saw it. One that may
 * have run goes again under a new id. For 「放回输入框」 its files are copied here before anything is
 * asked, into the conversation `localId`.
 */
export async function decideInput(
  cloudId: string, line: DataLine, { id: messageId, mayHaveRun, record }: Pick<WaitingRow, 'id' | 'mayHaveRun' | 'record'>,
  decision: 'send' | 'return' | 'drop', localId: string,
): Promise<void> {
  const seenFact = record?.fact ?? (mayHaveRun ? 'mayHaveRun' : 'never');
  const decided = () => askedOn(useCloudTaskStore.getState().asking[cloudId], line).some(asked => asked.messageId === messageId);
  if (decided()) return;
  const local = decision === 'return' ? await localTaskOf(line, record!, localId) : undefined;
  if (decided()) return;
  const operation = {
    ...request('decideInput', 'inputs.decide', line, cloudId, {
      messageId, seenFact, decision, ...(decision === 'send' && seenFact !== 'never' && { newMessageId: crypto.randomUUID() }),
    }),
    ...(local && { local }),
  };
  if (local) waitToReturn(operation.opId);
  await invokeCloud('operations.open', { operations: [operation] });
  await showHeldInputs();
}

/** 「现在重试」: ends the wait before the next attempt, for the message or the round the person saw waiting. */
export async function retryNow(cloudId: string, line: DataLine, wait: { attempt: number } & ({ messageId: string } | { goalId: string; round: number })): Promise<void> {
  const seen = 'messageId' in wait ? { messageId: wait.messageId } : { goalId: wait.goalId, round: wait.round };
  await ask('retryNow', line, cloudId, () => [request('retryNow', 'tasks.retryNow', line, cloudId, { ...seen, attempt: wait.attempt })]);
}

/** `aloud`: the person typed the command, so a notice tells its end. */
async function askAboutGoal(operation: NewOperation, aloud: boolean): Promise<void> {
  if (aloud) announce(operation.opId);
  await ask(operation.kind, operation.line, String(operation.params.conversationId), () => [operation]);
}

export const pauseCloudGoal = (cloudId: string, line: DataLine, goalId: string, aloud = false): Promise<void> =>
  askAboutGoal(request('pause', 'goals.pause', line, cloudId, { goalId, expectNow: true }), aloud);

export const resumeCloudGoal = (cloudId: string, line: DataLine, goalId: string, extraRounds?: number, aloud = false): Promise<void> =>
  askAboutGoal(request('continue', 'goals.resume', line, cloudId, { goalId, ...(extraRounds !== undefined && { extraRounds }) }), aloud);

/**
 * Whether the message of an offer has nowhere to wait any more: its conversation is neither on this
 * computer nor one only the server has, or a run of this computer took it right before the
 * application closed. What becomes of a conversation the server has no longer is decided with its
 * list (`keepServerConversations`).
 */
async function offerIsOver({ messageId, task, origin, accepted }: LocalOffer): Promise<boolean> {
  if (await entryHere(task.conversationId) === undefined) return task.conversationId !== (accepted ?? origin)?.conversationId;
  if (accepted) return false;
  await useChatStore.getState().loadConversation(task.conversationId);
  return !!useChatStore.getState().conversations[task.conversationId]?.messages.some(({ id, runId }) => id === messageId && runId !== undefined);
}

/** Whether the conversation, or its queue, shows the message the server has accepted. */
function isShown(localId: string, cloudId: string, messageId: string): boolean {
  const item = useCloudTaskStore.getState().conversations[cloudId];
  return !!useChatStore.getState().conversations[localId]?.messages.some(({ id }) => id === messageId)
    || (item?.activeInputId !== messageId && !!item?.queuedInputs?.some(({ id }) => id === messageId));
}

async function messageShown(op: Operation, revoke: Operation | undefined): Promise<CloudMessage> {
  const failure = failureOf(op, revoke);
  const message = { ...cloudMessage(op, revoke ? 'returning' : 'sending'), ...(failure && { failure }) };
  if (revoke) return message;
  const space = op.state === 'blocked' && op.problem === 'noSpace'
    ? (await invokeCloud<UploadRecord | null>('operations.files', { opId: op.opId }))?.space : undefined;
  return { ...message, ...(op.state === 'blocked' && { problem: op.problem }), ...(space && { space }), ...(currentRound()?.busyOf(op.opId) && { busy: true }) };
}

/** Shows what the records hold of conversations in the cloud. `all` and `offered` are as the main process lists them. */
export async function readMessages(all: readonly Operation[], offered: readonly LocalOffer[]): Promise<void> {
  const messages: Record<string, CloudMessage[]> = {};
  const asking: Record<string, CloudRequest[]> = {};
  for (const op of all) {
    if (op.kind === 'followUp' || op.kind === 'setGoal') (messages[op.local!.conversationId] ??= []).push(await messageShown(op, revokeOf(all, op)));
    else if (['stopTask', 'pause', 'continue', 'decideInput', 'retryNow'].includes(op.kind) && op.state !== 'concluded') {
      const { messageId } = op.params;
      (asking[op.subject] ??= []).push({ opId: op.opId, kind: op.kind, line: op.line, ...(typeof messageId === 'string' && { messageId }) });
    }
  }
  for (const offer of offered) {
    if (isTaskOffer(offer)) continue;
    if (await offerIsOver(offer)) {
      await invokeCloud('operations.closeOffer', { opId: offer.opId });
      continue;
    }
    if (inMessageField(offer)) continue;
    const { opId, messageId, origin, task, aside, accepted } = offer;
    if (accepted) {
      const { line, conversationId } = accepted;
      if (isShown(task.conversationId, conversationId, messageId)) continue;
      (messages[task.conversationId] ??= []).push({ opId, messageId, origin: { line, conversationId }, task, state: 'accepted' });
    } else (messages[task.conversationId] ??= []).push({ opId, messageId, origin, task, state: 'offered', ...(aside && { aside }) });
  }
  const last = ({ state }: CloudMessage) => state === 'accepted' ? 0 : 1;
  for (const list of Object.values(messages)) list.sort((a, b) => last(a) - last(b) || a.task.timestamp - b.task.timestamp);
  useCloudTaskStore.getState().setMessageRecords(messages, asking);
}

/** Takes away the messages the server has accepted once the conversation, or its queue, shows them. */
function dropShown(): void {
  const { messages, dropMessages } = useCloudTaskStore.getState();
  for (const [localId, list] of Object.entries(messages)) {
    const accepted = list.filter(({ state }) => state === 'accepted');
    if (!accepted.length) continue;
    dropMessages(localId, new Set(accepted.filter(({ messageId, origin }) => isShown(localId, origin!.conversationId, messageId))
      .map(({ messageId }) => messageId)));
  }
}

export function watchAccepted(): () => void {
  const stops = [useChatStore.subscribe(dropShown), useCloudTaskStore.subscribe(dropShown)];
  return () => { for (const stop of stops) stop(); };
}
