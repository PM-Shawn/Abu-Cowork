/**
 * What the records about a cloud conversation ask the server, and what the answers change on this
 * computer: later messages, goals, Stop, 「继续发送」 and decisions about single messages. All of it
 * can run again after the application closed in the middle.
 */
import { RpcErrorCode, type RpcMethod } from '@abu/protocol';
import { rebuildImageAttachments } from '@/components/chat/imageAttachmentRebuild';
import { describeTransitionFailure } from '@/core/goal/goalCommand';
import type { GoalTransitionResult } from '@/core/goal/goalTransitions';
import { discardCloudImageEdit } from '@/core/media/mediaJobs';
import { format, getI18n } from '@/i18n';
import {
  getComposerDraftKey, getComposerDraftScopeForEnterpriseMode, readComposerDraft, updateComposerDraft,
} from '@/stores/composerDraftStore';
import { useCloudTaskStore, type CloudGoal, type CloudMessage } from '@/stores/cloudTaskStore';
import { useEnterpriseStore } from '@/stores/enterpriseStore';
import { useToastStore } from '@/stores/toastStore';
import type { ImageAttachment } from '@/types';
import { extractFileReferences } from '@/utils/fileReference';
import { getBaseName } from '@/utils/pathUtils';
import { invokeCloud } from './bridge';
import { CloudRpcError } from './client';
import { cloudSendFailureReason, sendFailure } from './cloudTaskRuntime';
import { cloudConnection } from './connection';
import { entryHere } from './conversationDeletion';
import { messageStep, sendToCloudFolder, sendUpload } from './createTask';
import { sameLine, type DataLine } from './dataLine';
import { refreshOperations, type Following, type OperationEnd, type OperationHandler, type OperationHandlers, type OperationRound } from './operationRounds';
import { messageOf, requestParams, type LocalTask, type Operation } from './operations';

const composerKey = (localId: string) =>
  getComposerDraftKey(localId, getComposerDraftScopeForEnterpriseMode(useEnterpriseStore.getState().mode));

function addToComposer(localId: string, text: string, filePaths: readonly string[], images: ImageAttachment[] = []): void {
  updateComposerDraft(composerKey(localId), draft => ({
    ...draft,
    text: [draft.text, text].filter(Boolean).join('\n'),
    images: [...draft.images, ...images],
    files: [...draft.files, ...filePaths.map(path => ({ id: crypto.randomUUID(), path, name: getBaseName(path) }))],
  }));
}

/** Adds the message to what the message field of its conversation holds. */
export function putIntoComposer(localId: string, messageId: string, task: LocalTask): void {
  addToComposer(
    localId, task.goalObjective === undefined ? task.text : `/goal ${task.goalObjective}`, task.filePaths,
    rebuildImageAttachments(task.content as unknown as Parameters<typeof rebuildImageAttachments>[0], `put-back-${messageId}`),
  );
}

/** The same for a message that waits on this computer. Its text names its files, each on a line of its own. */
export function putQueuedIntoComposer(localId: string, text: string): void {
  const references = new Set(extractFileReferences(text));
  addToComposer(
    localId, text.split('\n').filter(line => !references.has(line)).join('\n').trim(),
    [...references].map(reference => reference.slice('[Attachment: `'.length, -'`]'.length)),
  );
}

function composerIsEmpty(localId: string): boolean {
  const draft = readComposerDraft(composerKey(localId));
  return !draft.text.trim() && !draft.images.length && !draft.files.length && !draft.references.length && !draft.selectedSkill && !draft.selectedAgent;
}

/** The records at whose end the person waits to have the message back in the message field. */
const returning = new Set<string>();
export const waitToReturn = (opId: string): void => { returning.add(opId); };

/** The records whose end the person asked for with a command, and is told of. */
const announced = new Set<string>();
export const announce = (opId: string): void => { announced.add(opId); };

const notice = (type: 'success' | 'info' | 'error', title: string): void => { useToastStore.getState().addToast({ type, title }); };

/** Reads where the conversation stands on the server. */
export async function refreshConversation(line: DataLine, conversationId: string): Promise<void> {
  const snapshot = cloudConnection.getSnapshot();
  const { items } = await cloudConnection.on(line).call('conversations.list', {});
  const item = items.find(({ id }) => id === conversationId);
  if (item) useCloudTaskStore.getState().setConversationMetadata(item, snapshot, undefined, line.dataEpoch);
}

/**
 * Whether the person deleted the conversation of the message on this computer. One that has the
 * id of the server's conversation may never have had an entry here.
 */
async function deletedHere({ subject, local }: Operation): Promise<boolean> {
  const { conversationId } = local!;
  return conversationId !== subject && await entryHere(conversationId) === undefined;
}

export function cloudMessage(op: Operation, state: CloudMessage['state']): CloudMessage {
  return { opId: op.opId, messageId: messageOf(op)!, origin: { line: op.line, conversationId: op.subject }, task: op.local!, state };
}

/** The server has the message: the conversation shows it until its own copy does. */
async function received(op: Operation, { outcome }: OperationEnd): Promise<undefined> {
  const task = op.local!;
  if (outcome?.now?.writer === 'cloud' && !outcome.now.deleted) {
    useCloudTaskStore.getState().acceptMessage(task.conversationId, cloudMessage(op, 'accepted'));
  }
  if (task.imageEdit) await discardCloudImageEdit(task.conversationId, String(task.imageEdit.id));
}

type Refusal = { code: number; message: string };
const refusalOf = ({ code, message }: CloudRpcError): Refusal => ({ code, message });

/** What the person reads about a request the server refused. */
function refusalText({ code, message }: Refusal): string {
  const t = getI18n();
  return code === RpcErrorCode.notFound ? t.cloud.taskLeftCloud : cloudSendFailureReason(t, sendFailure(new CloudRpcError(code, message)));
}

async function sendFiles(op: Operation, round: OperationRound): Promise<true> {
  const known = useCloudTaskStore.getState().conversations[op.subject];
  const current = known?.workspaceKind !== undefined && known.listOrigin && sameLine(known.listOrigin, op.line) ? known
    : (await round.read(op, 'conversations.list', {})).items.find(({ id }) => id === op.subject);
  return current?.cloudFolderId === undefined ? sendUpload(op, round) : sendToCloudFolder(op, round, current.cloudFolderId);
}

async function askToSend(op: Operation, round: OperationRound): Promise<true> {
  await round.prepareRun(op);
  const reply = await round.ask(op, 'tasks.send', requestParams(op));
  if ('refusal' in reply) {
    const { code } = reply.refusal;
    if (code === RpcErrorCode.attachmentsGone) await round.newUpload(reply.record);
    else if (code === RpcErrorCode.createAbandoned || code === RpcErrorCode.notFound) {
      await round.conclude(reply.record, { accepted: false, answer: refusalOf(reply.refusal) });
    } else throw reply.refusal;
    return true;
  }
  if (!('now' in reply.result)) throw new Error('The server took the message without its record');
  await round.conclude(reply.record, { accepted: true, answer: reply.result, now: reply.result.now });
  return true;
}

const followUp: OperationHandler = {
  step: messageStep({ sendFiles, ask: askToSend }),
  async settle(end): Promise<Following | undefined> {
    const { op, outcome, isNew } = end;
    if (await deletedHere(op)) return undefined;
    if (outcome!.accepted) return received(op, end);
    const answer = outcome!.answer as Refusal;
    if (isNew && answer.code === RpcErrorCode.notFound) notice('error', refusalText(answer));
    return { offer: true };
  },
};

/**
 * One request and its answer. A clear refusal ends the record as well: the person sees why and
 * asks anew.
 */
function asks(method: RpcMethod, startsRun: boolean): OperationHandler['step'] {
  return async (op, round) => {
    if (startsRun && op.params.decision !== 'drop' && op.params.decision !== 'return') await round.prepareRun(op);
    const reply = await round.ask(op, op.method as RpcMethod);
    if ('refusal' in reply) await round.conclude(reply.record, { accepted: false, answer: refusalOf(reply.refusal) });
    else {
      const result = reply.result as { ok?: boolean; now?: NonNullable<OperationEnd['outcome']>['now'] };
      if (result.now === undefined && op.method === method) throw new Error(`The server answered ${method} without the state of the conversation`);
      await round.conclude(reply.record, { accepted: result.ok !== false, answer: result, ...(result.now && { now: result.now }) });
    }
    return true;
  };
}

type GoalAnswer = { goal?: CloudGoal | null } & (Refusal | Extract<GoalTransitionResult, { ok: false }>);

/** Shows the goal the server told of, and says why it did not change as asked. */
function goalAnswer({ op, outcome, isNew }: OperationEnd): void {
  const answer = outcome!.answer as unknown as GoalAnswer;
  if (answer.goal !== undefined && isNew) useCloudTaskStore.getState().applyGoal(op.subject, answer.goal);
  if (!outcome!.accepted && isNew) notice('error', 'code' in answer ? refusalText(answer) : describeTransitionFailure(answer));
}

const setGoal: OperationHandler = {
  step: asks('goals.set', true),
  async settle(end) {
    goalAnswer(end);
    const { op, outcome, isNew } = end;
    if (await deletedHere(op)) return undefined;
    if (!outcome!.accepted) return { offer: true };
    if (isNew) notice('success', format(getI18n().chat.goal.created, { objective: op.local!.goalObjective! }));
    return received(op, end);
  },
};

const pause: OperationHandler = {
  step: asks('goals.pause', false),
  async settle(end) {
    goalAnswer(end);
    if (announced.delete(end.op.opId) && end.outcome!.accepted) notice('success', getI18n().chat.goal.paused);
    return undefined;
  },
};

const goOn: OperationHandler = {
  step: asks('tasks.continue', true),
  async settle(end) {
    goalAnswer(end);
    const { op, outcome, isNew } = end;
    const ended = (outcome!.answer as { outcome?: string }).outcome;
    if (ended === 'goalChanged' && isNew) notice('info', getI18n().chat.goal.staleRevision);
    if (ended === 'refused' && isNew) notice('info', getI18n().cloud.taskLeftCloud);
    if (announced.delete(op.opId) && outcome!.accepted) notice('success', getI18n().chat.goal.resumed);
    return undefined;
  },
};

const stopTask: OperationHandler = {
  step: asks('tasks.stop', false),
  async settle({ op, outcome, isNew }) {
    if (!isNew) return undefined;
    const answer = outcome!.answer as Refusal | { stopped: boolean };
    if ('code' in answer) notice('error', refusalText(answer));
    else if (!answer.stopped) {
      const status = useCloudTaskStore.getState().conversations[op.subject]?.status;
      if (status === 'running' || status === 'retrying' || status === 'queued' || status === 'waiting') notice('info', getI18n().cloud.stoppedRunHadEnded);
    }
    return undefined;
  },
};

const decideInput: OperationHandler = {
  step: asks('inputs.decide', true),
  async settle({ op, outcome, isNew }) {
    const answer = outcome!.answer as Refusal | { outcome: string };
    if ('outcome' in answer && answer.outcome === 'accepted') return op.local && !await deletedHere(op) ? { offer: true } : undefined;
    if (!isNew) return undefined;
    await refreshConversation(op.line, op.subject);
    notice('info', 'code' in answer ? refusalText(answer) : getI18n().cloud.messageStateChanged);
    return undefined;
  },
  closed(end, following) { void closedReturn(end, following); },
};

const retryNow: OperationHandler = {
  step: asks('tasks.retryNow', true),
  async settle({ outcome, isNew }) {
    const answer = outcome!.answer as Partial<Refusal>;
    if (isNew && answer.code !== undefined) notice('error', refusalText(answer as Refusal));
    return undefined;
  },
};

export const messageHandlers: OperationHandlers = { followUp, setGoal, pause, continue: goOn, stopTask, decideInput, retryNow };

/** The end of a revoke that takes back a later message or a goal. */
export async function settleReturn(end: OperationEnd): Promise<Following | undefined> {
  const { op, target, outcome, isNew } = end;
  if (op.then === 'dropLocal' || await deletedHere(target!)) return undefined;
  if ((outcome?.answer as { input?: string } | undefined)?.input !== 'committed') return { offer: true };
  if (isNew) notice('info', getI18n().cloud.messageReceived);
  return received(target!, end);
}

/** A message the person waited for goes into the message field, when nothing is there. */
export async function closedReturn({ op, target }: OperationEnd, following: Following | undefined): Promise<void> {
  if (!returning.delete(op.opId) || !following?.offer) return;
  const message = target ?? op;
  const task = message.local!;
  if (!composerIsEmpty(task.conversationId)) return;
  putIntoComposer(task.conversationId, messageOf(message)!, task);
  await invokeCloud('operations.closeOffer', { opId: message.opId });
  await refreshOperations();
}
