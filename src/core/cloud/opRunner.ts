import type { z } from 'zod';
import {
  canRunQueuedInput, consumeInputConfirmation, getQueuedInputs, removeQueuedInput, restoreDequeuedUserInput, sameCloudOrigin,
  type CloudInputOrigin, type QueuedInput,
} from '@/core/agent/userInputQueue';
import { discardCloudImageEdit } from '@/core/media/mediaJobs';
import { useCloudTaskStore, type CloudSendState } from '@/stores/cloudTaskStore';
import type { Message } from '@/types';
import { invokeCloud } from './bridge';
import { setWritableOn } from './handoffStore';
import type { CloudSnapshot } from './connection';
import type { LocalInput, pendingRequests } from './pendingOps';

type FollowUp = z.infer<typeof pendingRequests['ops.open']>;

export async function saveFollowUp(localConversationId: string, send: CloudSendState) {
  const input = send.followUp!;
  return invokeCloud<boolean>('ops.open', {
    localConversationId, kind: 'followUp', serverId: input.serverId, deviceId: input.deviceId,
    dataEpoch: input.dataEpoch, conversationId: input.conversationId, messageId: send.request.messageId,
    requestId: send.request.messageId, task: send.request.task, text: input.text, timestamp: input.message.timestamp,
    messageContent: input.message.content, attachmentPaths: send.request.attachments, images: input.images,
    imageEdit: input.imageEdit, retryOf: input.retryOf, mayHaveRun: input.mayHaveRun, failure: send.failure,
  });
}

export async function finishFollowUp(localConversationId: string, send: CloudSendState, outcome: 'accepted' | 'cancelled') {
  const { conversationId, serverId, deviceId, dataEpoch } = send.followUp!;
  const messageId = send.request.messageId;
  const closed = await invokeCloud<boolean>('ops.finish', { localConversationId, conversationId, serverId, deviceId, dataEpoch, messageId, outcome });
  const store = useCloudTaskStore.getState();
  if (closed && store.followUps[localConversationId]?.[messageId] === send) store.finishFollowUp(localConversationId, messageId);
  if (closed && send.followUp!.imageEdit) await discardCloudImageEdit(localConversationId, messageId);
  return closed;
}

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

export async function moveFollowUpHere(localConversationId: string, send: CloudSendState, newLocalId: string) {
  const { conversationId, serverId, deviceId, dataEpoch } = send.followUp!;
  const messageId = send.request.messageId;
  if (!dataEpoch || useCloudTaskStore.getState().followUps[localConversationId]?.[messageId] !== send) return;
  if (!send.followUp!.persisted && !await saveFollowUp(localConversationId, send)) return;
  setWritableOn(newLocalId, { serverId, deviceId, dataEpoch, conversationId: newLocalId });
  const row = await invokeCloud<LocalInput | false>('ops.finish', {
    localConversationId, conversationId, serverId, deviceId, dataEpoch, messageId,
    outcome: 'runHere', newLocalId, newMessageId: crypto.randomUUID(),
  });
  if (!row) return;
  const store = useCloudTaskStore.getState();
  if (store.followUps[localConversationId]?.[messageId] === send) store.finishFollowUp(localConversationId, messageId);
  return queued(row);
}

export async function restorePendingInputs(current?: () => CloudSnapshot) {
  for (const row of await invokeCloud<FollowUp[]>('ops.list')) {
    const { localConversationId: id, conversationId, serverId, deviceId, dataEpoch, task, messageId, text, images, imageEdit, timestamp, retryOf, mayHaveRun } = row;
    const store = useCloudTaskStore.getState();
    if (store.followUps[id]?.[messageId]) continue;
    store.setSend(id, {
      phase: 'failed', failure: row.failure ?? { kind: 'offline' }, sentBytes: 0, totalBytes: 0,
      request: { messageId, task, localFolderPath: null, attachments: row.attachmentPaths },
      followUp: { serverId, deviceId, dataEpoch, conversationId, mayHaveRun, text, images, imageEdit, retryOf, persisted: true,
        message: { role: 'user', id: messageId, timestamp, content: row.messageContent as Message['content'], ...(imageEdit && { imageEditRequest: imageEdit }) } },
    });
  }
  for (const row of await invokeCloud<LocalInput[]>('inputs.list')) {
    restoreDequeuedUserInput(row.localConversationId, queued(row), true);
  }
  if (current) await bindListedEpochs(current());
}

export function belongsTo(send: CloudSendState, origin: CloudInputOrigin) {
  const input = send.followUp;
  return !!input && sameCloudOrigin(origin, {
    ...input, dataEpoch: input.dataEpoch ?? (input.mayHaveRun ? '' : origin.dataEpoch),
  });
}

async function bindPendingEpoch(origin: CloudInputOrigin, connectionRevision: number, listRevision: number) {
  const changed = await invokeCloud<{ localConversationId: string; messageId: string }[]>('ops.advance', {
    ...origin, connectionRevision, listRevision,
  });
  for (const { localConversationId, messageId } of changed) {
    const store = useCloudTaskStore.getState();
    const send = store.followUps[localConversationId]?.[messageId];
    if (send?.followUp && !send.followUp.dataEpoch && belongsTo(send, origin)) {
      store.setSend(localConversationId, { ...send, followUp: { ...send.followUp, dataEpoch: origin.dataEpoch } });
    }
  }
}

/** The only entry for epoch assignment. Move-back may supply its own successful list read. */
export async function bindListedEpochs(snapshot: CloudSnapshot, read?: {
  id: string; listRevision: number; listOrigin: Omit<CloudInputOrigin, 'conversationId'>;
}) {
  if (!snapshot.server || snapshot.status !== 'connected') return;
  const { conversations, followUps } = useCloudTaskStore.getState();
  const pending = new Map<string, { origin: CloudInputOrigin; listRevision: number }>();
  for (const sends of Object.values(followUps)) {
    for (const { followUp } of Object.values(sends)) {
      if (!followUp || followUp.dataEpoch || followUp.mayHaveRun) continue;
      const row = read ? (read.id === followUp.conversationId ? read : undefined) : conversations[followUp.conversationId];
      const line = row?.listOrigin;
      if (line && row.listRevision === snapshot.revision && snapshot.server.serverId === line.serverId
        && snapshot.server.deviceId === line.deviceId && followUp.serverId === line.serverId && followUp.deviceId === line.deviceId
        && (!snapshot.dataEpoch || line.dataEpoch === snapshot.dataEpoch)) {
        pending.set(row.id, { origin: { ...line, conversationId: row.id }, listRevision: row.listRevision });
      }
    }
  }
  await Promise.all([...pending.values()].map(({ origin, listRevision }) => bindPendingEpoch(origin, snapshot.revision, listRevision)));
}

/** Main joins the receipt or installed file with every matching input before we retire a send. */
export async function savePausedInputs(localConversationId: string, origin: CloudInputOrigin, inputs: readonly QueuedInput[],
  handoffId: string, saved?: string[], transferred?: string[]) {
  const sends = Object.values(useCloudTaskStore.getState().followUps[localConversationId] ?? {})
    .filter(send => send.followUp?.dataEpoch && belongsTo(send, origin));
  for (const send of sends) {
    if (!send.followUp!.persisted) await saveFollowUp(localConversationId, send);
  }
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
  for (const send of sends) {
    const store = useCloudTaskStore.getState();
    if ((saved || ids.has(send.request.messageId)) && store.followUps[localConversationId]?.[send.request.messageId] === send) {
      store.finishFollowUp(localConversationId, send.request.messageId);
    }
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
