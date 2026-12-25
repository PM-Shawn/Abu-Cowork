/**
 * What each kind of record asks the server, and what its answer changes on this computer. All of
 * it can run again after the application closed in the middle.
 */
import { format, getI18n } from '@/i18n';
import { useChatStore, waitForConversationPersistence } from '@/stores/chatStore';
import type { CloudGoal } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';
import { CloudDisconnectedError } from './client';
import { joinConversation } from './cloudTaskRuntime';
import { deleteCloudConversation, entryHere } from './conversationDeletion';
import { stepCreateTask } from './createTask';
import { keepCloudTaskConversation } from './handoff';
import { closedReturn, messageHandlers, refreshConversation, settleReturn } from './messageHandlers';
import { revokeMoveBack, toDevice } from './moveBack';
import { revokeMoveToCloud, toCloud } from './moveToCloud';
import { releaseUpload, type Following, type OperationEnd, type OperationHandler, type OperationHandlers } from './operationRounds';
import type { LocalTask, Operation } from './operations';
import { endWaitToRunHere, messageOfTask, runTaskHere, startedHere, waitsToRunHere } from './runHere';
import { evidenceOf, runHerePolicy } from './runHerePolicy';

function taskOf(op: Operation | undefined): { messageId: string; task: LocalTask } {
  if (op?.kind !== 'createTask' || !op.local) throw new Error('The record is not one of a new task');
  return { messageId: String(op.params.messageId), task: op.local };
}

/** Whether the person deleted the conversation on this computer. While its index cannot be read it counts as there. */
export async function deletedHere({ conversationId }: LocalTask): Promise<boolean> {
  return await entryHere(conversationId) === undefined;
}

/** A line of the conversation about its message, written once. */
async function note(messageId: string, task: LocalTask, content: string): Promise<void> {
  const { conversationId } = task;
  if (!await messageOfTask(messageId, task)) return;
  const id = `cloud-${messageId}`;
  if (useChatStore.getState().conversations[conversationId].messages.some(message => message.id === id)) return;
  useChatStore.getState().addMessage(conversationId, { id, role: 'system', content, timestamp: Date.now() });
  await waitForConversationPersistence(conversationId);
}

/** The conversation here shows the one the server has. */
async function showCloudTask(created: Operation, { op, outcome, isNew }: OperationEnd): Promise<void> {
  const { task } = taskOf(created);
  const { line, subject } = created;
  const answer = outcome!.answer as { queuePosition?: number; goal?: CloudGoal };
  const news = isNew && op.kind === 'createTask';
  joinConversation(task.conversationId, subject, line.serverId, news ? answer.queuePosition : undefined, news ? answer.goal : undefined, !news);
  await keepCloudTaskConversation(task.conversationId, subject, line);
  if (news) return;
  // The task went on since that answer: the server's list tells where it is now.
  await refreshConversation(line, subject);
}

/** Where the message of a new task goes on, once the server has said whether it has it. */
async function settleTask(created: Operation, end: OperationEnd): Promise<Following | undefined> {
  const { messageId, task } = taskOf(created);
  if (await startedHere(messageId, task)) return undefined;
  const t = getI18n();
  const decision = runHerePolicy(evidenceOf(end, waitsToRunHere(end.op.opId)));
  switch (decision.action) {
    case 'runHere':
    case 'offerRunHere':
      if ((end.outcome?.answer as { conversation?: string } | undefined)?.conversation === 'kept') {
        await note(messageId, task, t.cloud.otherConversationKept);
      }
      return { offer: true };
    case 'showCloudTask':
      await showCloudTask(created, end);
      return undefined;
    case 'explain':
      if (decision.notice === 'continuedElsewhere') {
        await showCloudTask(created, end);
        await note(messageId, task, format(t.cloud.taskContinuedElsewhere, { deviceName: decision.deviceName ?? '' }));
      } else await note(messageId, task, t.cloud.taskRanThenDeleted);
      return undefined;
    case 'confirmForceRunHere': throw new Error('An answer cannot leave the task unconfirmed');
  }
}

const createTask: OperationHandler = {
  step: stepCreateTask,
  async settle(end) {
    const { op, outcome } = end;
    const { task } = taskOf(op);
    if (!await deletedHere(task)) return settleTask(op, end);
    // Deleted here before the answer arrived: the task goes as a cloud conversation does.
    if (!outcome!.accepted || outcome!.now!.deleted || outcome!.now!.writer === 'none') return undefined;
    const deletion = await deleteCloudConversation(op.subject, op.line, async () => {});
    if (deletion === 'unreachable') throw new CloudDisconnectedError();
    if (deletion === 'refused') useToastStore.getState().addToast({ type: 'error', title: getI18n().sidebar.deleteConversationFailed });
    return undefined;
  },
};

const revoke: OperationHandler = {
  async step(op, round) {
    if (op.method === 'handoff.toDevice.revoke') return revokeMoveBack.step(op, round);
    if (op.method === 'handoff.toCloud.revoke') return revokeMoveToCloud.step(op, round);
    const reply = await round.ask(op, 'inputs.revoke');
    if ('refusal' in reply) throw reply.refusal;
    const { result } = reply;
    if (result.outcome === 'refused') throw new Error(`The server refused to take the message back: ${result.refusalCode}`);
    await round.conclude(reply.record, { accepted: true, answer: result, now: result.now });
    return true;
  },
  async settle(end) {
    const { op, target, outcome } = end;
    if (target?.kind === 'toDevice') return revokeMoveBack.settle!(end);
    if (target?.kind === 'toCloud') return revokeMoveToCloud.settle!(end);
    if (target && target.kind !== 'createTask') return settleReturn(end);
    const { task } = taskOf(target);
    const answer = outcome?.answer as { input: string; conversation: string } | undefined;
    if (op.then === 'dropLocal' || await deletedHere(task)) {
      if (answer?.conversation === 'kept' && end.isNew) {
        const { cloud } = getI18n();
        useToastStore.getState().addToast({ type: 'info', title: answer.input === 'committed' ? cloud.ranTaskNotDeleted : cloud.otherConversationNotDeleted });
      }
      return undefined;
    }
    if (op.then === 'replace') {
      // The new record holds the message now.
      if (answer?.input === 'committed') throw new Error('The task began before its files were complete');
      return undefined;
    }
    return settleTask(target!, end);
  },
  closed(end, following) {
    const { op, target } = end;
    if (target?.kind === 'toDevice') {
      revokeMoveBack.closed!(end, following);
      return;
    }
    if (target?.kind === 'toCloud') {
      revokeMoveToCloud.closed!(end, following);
      return;
    }
    if (target && target.kind !== 'createTask') {
      void closedReturn(end, following);
      return;
    }
    const waited = waitsToRunHere(op.opId);
    endWaitToRunHere(op.opId);
    if (!waited || !following?.offer) return;
    const { messageId, task } = taskOf(target);
    void runTaskHere(messageId, task, target!.opId);
  },
};

export const operationHandlers: OperationHandlers = { releaseUpload, createTask, revoke, toCloud, toDevice, ...messageHandlers };
