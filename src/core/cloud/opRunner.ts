import {
  canRunQueuedInput, consumeInputConfirmation, getQueuedInputs, removeQueuedInput, restoreDequeuedUserInput, sameCloudOrigin,
  type CloudInputOrigin, type QueuedInput,
} from '@/core/agent/userInputQueue';
import { invokeCloud } from './bridge';
import type { LocalInput } from './pendingOps';

function queued(row: LocalInput): QueuedInput {
  const { serverId, deviceId, dataEpoch, conversationId, record, files } = row;
  if (conversationId !== record.conversationId) throw new Error('Invalid local input origin');
  return {
    cloudOrigin: { serverId, deviceId, dataEpoch: dataEpoch ?? '', conversationId },
    id: record.messageId, text: record.body, timestamp: files.timestamp,
    ...(files.attachments?.length && { attachments: files.attachments }),
    ...(files.images?.length && { images: files.images }),
    ...(record.fact !== 'never' && { mayHaveRun: true }),
  };
}

export async function restorePendingInputs() {
  for (const row of await invokeCloud<LocalInput[]>('inputs.list')) {
    restoreDequeuedUserInput(row.localConversationId, queued(row), true);
  }
}

/** Main joins the receipt or installed file with every matching input. */
export async function savePausedInputs(localConversationId: string, origin: CloudInputOrigin, inputs: readonly QueuedInput[],
  handoffId: string, saved?: string[], transferred?: string[]) {
  const records = inputs.map(({ id, text, timestamp, attachments, images, cloudOrigin, mayHaveRun, paused }) => ({
    id, text, timestamp, attachments, images, ...(cloudOrigin && { cloudOrigin }), mayHaveRun, paused,
  }));
  const rows = await invokeCloud<LocalInput[]>('inputs.save', { ...origin, localConversationId, handoffId, inputs: records, saved,
    ...(transferred && { transferred }) });
  const items = rows.map(queued);
  const ids = new Set(inputs.map(item => item.id));
  for (const item of getQueuedInputs(localConversationId)) {
    if (sameCloudOrigin(origin, item.cloudOrigin) && !items.some(next => next.id === item.id)) {
      removeQueuedInput(localConversationId, item.id, item);
    }
  }
  for (const item of items) {
    if (!ids.has(item.id)) restoreDequeuedUserInput(localConversationId, item, true);
  }
  for (const input of [...inputs].reverse()) {
    const item = items.find(row => row.id === input.id);
    if (item) restoreDequeuedUserInput(localConversationId, { ...input, ...item });
  }
}

/** Consult ended rows too. A package may be older than a cancellation or an execution on this computer. */
export async function transferredInputs(localConversationId: string, messageIds: string[]) {
  if (!messageIds.length) return new Map<string, LocalInput>();
  const rows = await invokeCloud<LocalInput[]>('inputs.list', { localConversationId, messageIds });
  return new Map(rows.map(row => [row.record.messageId, row]));
}

/** A later ledger read can confirm an input even if no stop receipt ever named it. */
export async function recordAcceptedTransfer(localConversationId: string, handoffId: string, inputs: readonly QueuedInput[]) {
  const origin = inputs[0]?.cloudOrigin;
  if (!origin?.dataEpoch) return;
  await invokeCloud('inputs.save', { ...origin, localConversationId, handoffId, inputs, accepted: true });
}

export async function acknowledgeInstalled(localConversationId: string, origin: CloudInputOrigin, installed: string[]) {
  if (!installed.length) return;
  await invokeCloud('inputs.save', { ...origin, localConversationId, inputs: [], installed });
}

export async function decideQueuedInput(localConversationId: string, item: QueuedInput, decision: 'drop' | 'send') {
  if (!getQueuedInputs(localConversationId).includes(item)) return;
  if (item.cloudOrigin && !await invokeCloud<boolean>('inputs.decide', {
    ...item.cloudOrigin, localConversationId, messageId: item.id, decision,
  })) return;
  removeQueuedInput(localConversationId, item.id, item);
}

export async function dispatchQueuedInput<T extends { reason: string; messageTaken?: boolean }>(
  localConversationId: string, item: QueuedInput, run: () => Promise<T>,
) {
  if (!item.cloudOrigin) return run();
  const target = { ...item.cloudOrigin, localConversationId, messageId: item.id };
  const resendId = consumeInputConfirmation(item) ? crypto.randomUUID() : undefined;
  if (!canRunQueuedInput(localConversationId, item) || !await invokeCloud<boolean>('inputs.dispatch', {
    ...target, action: 'beginHere', resendId,
  })) throw new Error('Pending input is unavailable');
  if (resendId) {
    // The caller owns this dequeued item and restores the new identity if dispatch is refused.
    item.id = target.messageId = resendId;
    delete item.mayHaveRun;
  }
  let action: 'uncertain' | 'finish' | 'release' = 'uncertain';
  try {
    if (!canRunQueuedInput(localConversationId, item)) throw new Error('Pending input owner changed');
    const result = await run();
    action = result.reason !== 'enqueued' && (result.reason !== 'error' || !!result.messageTaken) ? 'finish' : 'release';
    return result;
  } finally {
    await invokeCloud('inputs.dispatch', { ...target, action });
    if (action === 'uncertain') {
      item.mayHaveRun = true;
      restoreDequeuedUserInput(localConversationId, item);
    }
  }
}
