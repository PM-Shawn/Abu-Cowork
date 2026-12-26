/**
 * What the records about a cloud conversation ask the server, and what the answers change on this
 * computer: later messages, goals, Stop, 「继续发送」 and decisions about single messages. All of it
 * can run again after the application closed in the middle.
 */
import { RpcErrorCode, type methods, type RerunPlan, type RpcMethod } from '@abu/protocol';
import type { z } from 'zod';
import { describeTransitionFailure } from '@/core/goal/goalCommand';
import type { GoalTransitionResult } from '@/core/goal/goalTransitions';
import { discardCloudImageEdit } from '@/core/media/mediaJobs';
import { format, getI18n } from '@/i18n';
import { useCloudTaskStore, type CloudGoal, type CloudMessage } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';
import type { ImageEditRequest } from '@/types/media';
import { CloudRpcError } from './client';
import { cloudSendFailureReason, sendFailure } from './cloudTaskRuntime';
import { cloudConnection } from './connection';
import { entryHere } from './conversationDeletion';
import { messageStep, sendToCloudFolder, sendUpload } from './createTask';
import { sameLine, type DataLine } from './dataLine';
import { followRerun } from './folderRestore';
import { checkInstalled } from './installedMessages';
import { composerIsEmpty, editOffer } from './messageEdits';
import type { Following, OperationEnd, OperationHandler, OperationHandlers, OperationRound } from './operationRounds';
import { messageOf, requestParams, type Operation } from './operations';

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

/**
 * What this computer keeps of a message the server took: it stays until the copy of the
 * conversation has it, and goes back to the person when the conversation was deleted.
 */
export function keptAs({ outcome }: OperationEnd): Following | undefined {
  if (outcome?.now?.deleted) return { offer: true };
  return outcome?.now?.writer === 'cloud' ? { accepted: true } : undefined;
}

async function received(op: Operation, end: OperationEnd): Promise<Following | undefined> {
  const kept = keptAs(end);
  const { conversationId, imageEdit } = op.local!;
  if (!kept && imageEdit) await discardCloudImageEdit(conversationId, imageEdit as unknown as ImageEditRequest);
  return kept;
}

/** The copy here may have been written with the message before the main process began to keep it. */
export function closedMessage({ op, target }: OperationEnd, following: Following | undefined): void {
  if (following?.accepted) void checkInstalled((target ?? op).local!.conversationId);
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

/** What became of running a conversation again, for the page that waits for it. */
export type RerunEnd =
  | { outcome: 'accepted' | 'refused' }
  /** One of the files to restore is another one by now: nothing has happened. */
  | { outcome: 'filesChanged'; plan: RerunPlan }
  /** The message goes on without the page. */
  | { outcome: 'later' };

/** The pages that keep the message until the answer is here. */
const pages = new Map<string, (end: RerunEnd) => void>();

/** The answer to the record `opId`, for a page that keeps its message; `leave` ends the wait. */
export function waitForRerun(opId: string): { end: Promise<RerunEnd>; leave: () => void } {
  let answer!: (end: RerunEnd) => void;
  const end = new Promise<RerunEnd>(resolve => { answer = resolve; });
  pages.set(opId, answer);
  return { end, leave: () => tellPage(opId, { outcome: 'later' }) };
}

function tellPage(opId: string, end: RerunEnd): void {
  pages.get(opId)?.(end);
  pages.delete(opId);
}

type RerunRefusal = Refusal | Extract<z.output<(typeof methods)['tasks.rerun']['result']>, { outcome: 'filesChanged' | 'restoreFailed' }>;

async function askToRunAgain(op: Operation, round: OperationRound): Promise<true> {
  await round.prepareRun(op);
  const reply = await round.ask(op, 'tasks.rerun', requestParams(op));
  if ('refusal' in reply) {
    const { code } = reply.refusal;
    if (code === RpcErrorCode.attachmentsGone && op.upload) await round.newUpload(reply.record);
    else if (code === RpcErrorCode.attachmentsGone || code === RpcErrorCode.requestConflict || code === RpcErrorCode.createAbandoned || code === RpcErrorCode.notFound) {
      await round.conclude(reply.record, { accepted: false, answer: refusalOf(reply.refusal) });
    } else throw reply.refusal;
    return true;
  }
  const { result } = reply;
  await round.conclude(reply.record, { accepted: result.outcome === 'accepted', answer: result, now: result.now });
  return true;
}

/** Tells the person why the conversation did not run again. */
async function rerunRefused({ op }: OperationEnd, answer: RerunRefusal): Promise<void> {
  const t = getI18n();
  if ('outcome' in answer) {
    if (answer.outcome === 'restoreFailed') {
      useToastStore.getState().addToast({ type: 'warning', title: format(t.chat.undoPartialNotice, { done: 0, notDone: answer.notDone.length }) });
    } else if (!pages.has(op.opId)) notice('info', t.cloud.rerunFilesChanged);
  } else if (answer.code === RpcErrorCode.requestConflict) {
    await refreshConversation(op.line, op.subject);
    notice('info', t.cloud.rerunChanged);
  } else if (answer.code === RpcErrorCode.attachmentsGone) notice('error', t.cloud.rerunFilesGone);
  else if (answer.code === RpcErrorCode.notFound) notice('error', refusalText(answer));
}

/** The words of a message that runs again unchanged are still in the conversation. */
const isUnchanged = (op: Operation): boolean => op.local!.again === 'same';

async function settleRerun(end: OperationEnd): Promise<Following | undefined> {
  const { op, outcome, isNew } = end;
  if (outcome!.accepted) {
    const kept = await received(op, end);
    return followRerun(op, end, kept?.offer && isUnchanged(op) ? undefined : kept);
  }
  if (isNew) await rerunRefused(end, outcome!.answer as RerunRefusal);
  // A page that waits still has the message in its editor.
  return isUnchanged(op) || pages.has(op.opId) ? undefined : { offer: true };
}

function rerunEnd({ outcome }: OperationEnd, following: Following | undefined): RerunEnd {
  if (outcome!.accepted) return { outcome: 'accepted' };
  if (following?.offer) return { outcome: 'later' };
  const answer = outcome!.answer as RerunRefusal;
  return 'outcome' in answer && answer.outcome === 'filesChanged' ? { outcome: 'filesChanged', plan: answer.plan } : { outcome: 'refused' };
}

const isRerun = ({ method }: Operation): boolean => method === 'tasks.rerun';

const followUp: OperationHandler = {
  step: messageStep({ sendFiles, ask: (op, round) => (isRerun(op) ? askToRunAgain : askToSend)(op, round) }),
  async settle(end): Promise<Following | undefined> {
    const { op, outcome, isNew } = end;
    if (await deletedHere(op)) return undefined;
    if (isRerun(op)) return settleRerun(end);
    if (outcome!.accepted) return received(op, end);
    const answer = outcome!.answer as Refusal;
    if (isNew && answer.code === RpcErrorCode.notFound) notice('error', refusalText(answer));
    return { offer: true };
  },
  closed(end, following) {
    closedMessage(end, following);
    if (isRerun(end.op)) tellPage(end.op.opId, rerunEnd(end, following));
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
  closed: closedMessage,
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
  const { op, target, outcome, isNew, left } = end;
  if (await deletedHere(target!)) return undefined;
  // The delete behind it never reaches a server this computer has left, so the conversation stays with its message.
  if (op.then === 'dropLocal' && !left) return undefined;
  const unchanged = isUnchanged(target!);
  const input = (outcome?.answer as { input?: string } | undefined)?.input;
  // The server ran the conversation again for one it had, whatever became of the message after that.
  const follow = (following?: Following) => (input === 'committed' || input === 'withdrawn' ? followRerun(target!, end, following) : following);
  if (input !== 'committed') return follow(unchanged ? undefined : { offer: true });
  if (isNew && !outcome?.now?.deleted) notice('info', getI18n().cloud.messageReceived);
  const kept = await received(target!, end);
  return follow(kept?.offer && unchanged ? undefined : kept);
}

/** A message the person waited for goes into the message field, when nothing is there. */
export async function closedReturn(end: OperationEnd, following: Following | undefined): Promise<void> {
  const { op, target } = end;
  closedMessage(end, following);
  if (target) tellPage(target.opId, { outcome: 'later' });
  if (!returning.delete(op.opId) || !following?.offer) return;
  const { opId, local } = target ?? op;
  if (composerIsEmpty(local!.conversationId)) await editOffer(local!.conversationId, opId);
}
