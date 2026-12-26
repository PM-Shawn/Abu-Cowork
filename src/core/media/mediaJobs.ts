import { useChatStore, waitForConversationPersistence } from '@/stores/chatStore';
import { invokeElectronMedia } from '@/utils/electronHost';
import { useSettingsStore } from '@/stores/settingsStore';
import { hasPicturesHere, imageEditRequestSchema, isCloudImageEdit, mediaArtifactSchema, mediaJobSchema, type ImageEditRequest, type MediaJobRecord } from '@/types/media';
import type { Message } from '@/types';
import { create } from 'zustand';
import { usePreviewStore } from '@/stores/previewStore';

export const useMediaJobStore = create<{ records: Record<string, MediaJobRecord> }>(() => ({ records: {} }));

/** The edit of a message this computer carries out and keeps a job of. */
export function localImageEdit(message: Pick<Message, 'imageEditRequest' | 'inheritedFromBranch'>): ImageEditRequest | undefined {
  const request = message.imageEditRequest;
  return request && !message.inheritedFromBranch && !isCloudImageEdit(request) ? request : undefined;
}

/** Removes the pictures `prepare-cloud-edit` kept for the message `edit` was made for. A message sent again has the pictures of the first. */
export async function discardCloudImageEdit(conversationId: string, edit: Pick<ImageEditRequest, 'attachmentRefs'>): Promise<void> {
  const requestId = /[/\\]cloud-edits[/\\]([^/\\]+)[/\\][^/\\]+$/.exec(edit.attachmentRefs[0].fileRef.originalPath)?.[1];
  if (requestId !== undefined) await invokeElectronMedia<void>('discard-cloud-edit', { conversationId, requestId });
}

export async function discardPreparedImageEdit(conversationId: string, requestId: string): Promise<void> {
  const released = await invokeElectronMedia<string[]>('discard-prepared-edit', { conversationId, requestId });
  usePreviewStore.getState().releaseImageSources(released);
}

/** Removes what this computer kept for an edit whose message the person drops from the queue. */
export const discardImageEdit = (conversationId: string, edit: ImageEditRequest): Promise<void> =>
  (isCloudImageEdit(edit) ? discardCloudImageEdit(conversationId, edit) : discardPreparedImageEdit(conversationId, edit.id));

export function acceptMediaJobRecord(input: MediaJobRecord): void {
  const record: MediaJobRecord = {
    request: imageEditRequestSchema.parse(input.request),
    job: mediaJobSchema.parse(input.job),
    artifacts: input.artifacts.map(artifact => mediaArtifactSchema.parse(artifact)),
  };
  if (record.job.requestId !== record.request.id || record.job.conversationId !== record.request.conversationId
    || record.job.scope !== record.request.scope) throw new Error('Image job ownership does not match');
  const chat = useChatStore.getState();
  const conversation = chat.conversations[record.request.conversationId];
  if (!conversation) return;
  const message = conversation.messages.find(item => item.id === record.request.messageId && item.role === 'user');
  if (!message?.imageEditRequest || message.inheritedFromBranch) return;
  if (JSON.stringify(imageEditRequestSchema.parse(message.imageEditRequest)) !== JSON.stringify(record.request)) throw new Error('Image request ownership does not match');
  const previous = useMediaJobStore.getState().records[record.request.id];
  if (previous && previous.job.sequence > record.job.sequence) return;
  useMediaJobStore.setState(state => ({ records: { ...state.records, [record.request.id]: record } }));
  if (record.job.generationState !== 'completed') return;
  for (const artifact of record.artifacts) {
    if (artifact.conversationId !== conversation.id || artifact.editRequestId !== record.request.id
      || !record.job.outputArtifactIds.includes(artifact.id)) throw new Error('Image result ownership does not match');
    if (conversation.messages.some(message => message.id === artifact.messageId)) continue;
    chat.addMessage(conversation.id, { id: artifact.messageId, role: 'assistant', content: '', timestamp: Date.now(), mediaArtifacts: [artifact] });
  }
}

/** Takes in the jobs of the conversation's edits. One that another computer carried out has none here. */
async function readJobs(action: 'get-edit' | 'detach-edit', conversationId: string): Promise<void> {
  const conversation = useChatStore.getState().conversations[conversationId];
  if (!conversation) return;
  await Promise.all(conversation.messages.flatMap(message => localImageEdit(message) ?? []).map(({ id }) =>
    invokeElectronMedia<MediaJobRecord | null>(action, { conversationId, requestId: id }).then(record => { if (record) acceptMediaJobRecord(record); })));
}

export const detachImageEdits = (conversationId: string): Promise<void> => readJobs('detach-edit', conversationId);
export const refreshMediaJobs = (conversationId: string): Promise<void> => readJobs('get-edit', conversationId);

export async function retryImageSave(conversationId: string, requestId: string): Promise<void> {
  acceptMediaJobRecord(await invokeElectronMedia<MediaJobRecord>('retry-save', { conversationId, requestId }));
}

/**
 * Makes an edit of a cloud task one this computer carries out: the message names a request with an
 * id of its own from then on, so neither the server nor a second call here carries out the first.
 */
async function adoptCloudImageEdit(conversationId: string, message: Message, edit: ImageEditRequest): Promise<ImageEditRequest> {
  const backend = useSettingsStore.getState().imageGeneration.backends.find(({ id }) => id === edit.backendId);
  const record = await invokeElectronMedia<MediaJobRecord>('adopt-cloud-edit', { conversationId, messageId: message.id, backend });
  useChatStore.getState().setImageEditRequest(conversationId, message.id, record.request);
  await waitForConversationPersistence(conversationId);
  await discardCloudImageEdit(conversationId, edit);
  return record.request;
}

/** Carries out the edit `requestId`, or the one its message names by now. Undefined for an edit whose pictures only the server has. */
export async function executeImageEdit(conversationId: string, requestId: string): Promise<MediaJobRecord | undefined> {
  await waitForConversationPersistence(conversationId);
  const message = useChatStore.getState().conversations[conversationId]?.messages
    .find(item => !item.inheritedFromBranch && item.imageEditRequest && (item.id === requestId || item.imageEditRequest.id === requestId));
  let request = message?.imageEditRequest;
  if (request && isCloudImageEdit(request)) {
    if (!hasPicturesHere(request)) return undefined;
    request = await adoptCloudImageEdit(conversationId, message!, request);
  }
  const result = await invokeElectronMedia<MediaJobRecord>('execute-edit', { conversationId, requestId: request?.id ?? requestId });
  acceptMediaJobRecord(result);
  return result;
}
