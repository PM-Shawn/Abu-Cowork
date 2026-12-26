import {
  canRunQueuedInput, consumeInputConfirmation, getQueuedInputs, removeQueuedInput, restoreDequeuedUserInput, sameCloudOrigin, updateQueuedInput,
  type CloudInputOrigin, type QueuedInput,
} from '@/core/agent/userInputQueue';
import { actionsFor, type InputAction } from '@abu/protocol';
import type { ImageAttachment } from '@/types';
import { imageEditFileName, placeImageEdit, type ImageEditRequest } from '@/types/media';
import { fileReferenceForPath, InvalidAttachmentPathError } from '@/utils/fileReference';
import { IMAGE_MIME_MAP } from '@/utils/imageMediaTypes';
import { SUPPORTED_IMAGE_TYPES } from '@/utils/imageUtils';
import { wordsOfMessage } from './attachments';
import { invokeCloud } from './bridge';
import { refreshOperations } from './operationRounds';
import type { LocalOffer } from './operations';
import type { LocalInput } from './pendingOps';

/** The message as one typed on this computer: a line for each of its files here, its words, its pictures, and the image edit it submits. */
export function queued({ serverId, deviceId, dataEpoch, conversationId, record, files, unconfirmed }: LocalInput): QueuedInput {
  if (!record.body) throw new Error('The message has no words any more');
  const names = record.attachments.map(({ name }) => name);
  const { messageId } = record;
  const edit = record.body.imageEdit && placeImageEdit({ ...(record.body.imageEdit as unknown as ImageEditRequest), id: messageId, messageId }, files);
  const missing = names.some(name => !Object.hasOwn(files, name));
  const pictures = new Set(edit?.attachmentRefs.map(({ kind }) => imageEditFileName(kind)));
  const paths = names.filter(name => Object.hasOwn(files, name) && !pictures.has(name)).map(name => files[name]);
  const pictureType = (path: string) => IMAGE_MIME_MAP[path.slice(path.lastIndexOf('.') + 1).toLowerCase()];
  const isPicture = (path: string) => SUPPORTED_IMAGE_TYPES.includes(pictureType(path));
  const images = paths.filter(isPicture).map((filePath, index) => (
    { id: `${record.messageId}-${index}`, data: '', mediaType: pictureType(filePath) as ImageAttachment['mediaType'], filePath }));
  const references = paths.filter(path => !isPicture(path)).map(path => {
    const reference = fileReferenceForPath(path);
    if (reference === null) throw new InvalidAttachmentPathError();
    return reference;
  });
  return {
    cloudOrigin: { serverId, deviceId, dataEpoch: dataEpoch ?? '', conversationId },
    id: record.messageId, text: [references.join('\n'), wordsOfMessage(record.body.content, names)].filter(Boolean).join('\n\n'),
    timestamp: record.body.timestamp,
    ...(images.length && { images }),
    ...(edit && { imageEditRequest: edit }),
    ...(missing && { missingFiles: true }),
    ...(unconfirmed && { unconfirmed: true }),
    ...(record.fact !== 'never' && { mayHaveRun: true, ranIn: record.ranIn }),
  };
}

/** What the person can do with a message from the cloud that waits on this computer. 「继续队列」 sends it. The message field holds no image edit. */
export const queuedInputActions = ({ mayHaveRun, unconfirmed, imageEditRequest }: QueuedInput): InputAction[] =>
  actionsFor({ fact: mayHaveRun ? 'mayHaveRun' : 'never', hidden: false }, { at: 'computer', state: 'waiting', canSend: false, unconfirmed })
    .filter(action => action !== 'return' || !imageEditRequest);

export async function restorePendingInputs() {
  for (const row of await invokeCloud<LocalInput[]>('inputs.list')) {
    restoreDequeuedUserInput(row.localConversationId, queued(row), true);
  }
}

/** A message ran, or goes out again at a risk the person knows: shows the others of the same origin as the main process counts them now. */
export async function showHeldInputs(): Promise<void> {
  for (const row of await invokeCloud<LocalInput[]>('inputs.list', {})) {
    if (row.record.fact !== 'never') updateQueuedInput(row.localConversationId, queued(row));
  }
  await refreshOperations();
}

/** Main joins the receipt or installed file with every matching input. */
export async function savePausedInputs(localConversationId: string, origin: CloudInputOrigin, inputs: readonly QueuedInput[],
  handoffId: string, saved?: string[]) {
  const records = inputs.map(({ id, text, timestamp, cloudOrigin, mayHaveRun, paused }) => ({
    id, text, timestamp, ...(cloudOrigin && { cloudOrigin }), mayHaveRun, paused,
  }));
  const rows = await invokeCloud<LocalInput[]>('inputs.save', { ...origin, localConversationId, handoffId, inputs: records, saved });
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

export async function decideQueuedInput(localConversationId: string, item: QueuedInput, decision: 'drop' | 'send') {
  if (!getQueuedInputs(localConversationId).includes(item)) return;
  if (item.cloudOrigin && !await invokeCloud<boolean>('inputs.decide', {
    ...item.cloudOrigin, localConversationId, messageId: item.id, decision,
  })) return;
  removeQueuedInput(localConversationId, item.id, item);
}

/** Turns a message from the cloud that waits here into one for the message field. False when it was decided about already. */
export async function returnQueuedInput(localConversationId: string, item: QueuedInput, offer: Pick<LocalOffer, 'opId' | 'task'>): Promise<boolean> {
  if (!getQueuedInputs(localConversationId).includes(item) || !await invokeCloud<boolean>('inputs.decide', {
    ...item.cloudOrigin, localConversationId, messageId: item.id, decision: 'return', offer,
  })) return false;
  removeQueuedInput(localConversationId, item.id, item);
  return true;
}

export async function dispatchQueuedInput<T extends { reason: string; messageTaken?: boolean }>(
  localConversationId: string, item: QueuedInput, run: () => Promise<T>,
) {
  if (!item.cloudOrigin) return run();
  const target = { ...item.cloudOrigin, localConversationId, messageId: item.id };
  const resendId = consumeInputConfirmation(item) ? crypto.randomUUID() : undefined;
  if (!canRunQueuedInput(localConversationId, item)) throw new Error('Pending input is unavailable');
  if (!await invokeCloud<boolean>('inputs.dispatch', { ...target, action: 'beginHere', resendId })) {
    // Another message of the same origin may have run: the caller puts this one back as one the person decides about.
    const row = (await transferredInputs(localConversationId, [item.id])).get(item.id);
    if (row && row.record.fact !== 'never') Object.assign(item, { mayHaveRun: true, ranIn: row.record.ranIn });
    throw new Error('Pending input is unavailable');
  }
  await showHeldInputs();
  if (resendId) {
    // The caller owns this dequeued item and restores the new identity if dispatch is refused.
    item.id = target.messageId = resendId;
    if (item.imageEditRequest) item.imageEditRequest = { ...item.imageEditRequest, id: resendId, messageId: resendId };
    delete item.mayHaveRun;
    delete item.ranIn;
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
