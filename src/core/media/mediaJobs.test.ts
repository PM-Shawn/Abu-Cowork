import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useChatStore } from '@/stores/chatStore';
import { createMemoryConversationFs } from '@/test/conversationWriterMemoryFs';
import type { Message } from '@/types';
import { hasPicturesHere, isCloudImageEdit, parseMessageMedia, type ImageEditRequest, type MediaJobRecord } from '@/types/media';
import { invokeElectronMedia } from '@/utils/electronHost';
import { detachImageEdits, discardImageEdit, executeImageEdit, localImageEdit, refreshMediaJobs, useMediaJobStore } from './mediaJobs';

vi.mock('@/utils/electronHost', async original => ({
  ...await original<typeof import('@/utils/electronHost')>(), invokeElectronMedia: vi.fn(),
}));

const disk = await vi.hoisted(async () => (await import('@/test/cloudDeskFiles')).newDesk());
vi.mock('@/core/session/conversationFsRenderer', async () => ({ rendererConversationFs: (await import('@/test/cloudDeskFiles')).deskFiles(disk) }));

const digest = 'a'.repeat(64);

function edit(id: string, folder: string): ImageEditRequest {
  return {
    schemaVersion: 1, id, scope: 'local', conversationId: 'server-conversation', messageId: id,
    sourceArtifactId: 'image', sourceCaptureId: 'capture', sourceDigest: digest, prompt: 'Make it green',
    comments: [], markup: [], region: [], backendId: 'images', capabilityVersion: '1',
    attachmentRefs: [{
      kind: 'source', mimeType: 'image/png', width: 8, height: 8, byteLength: 1,
      fileRef: { originalPath: `${folder}/image-edit-source.png`, captureId: 'capture', contentDigest: digest },
    }],
  };
}

const message = (request: ImageEditRequest, more: Partial<Message> = {}): Message =>
  ({ id: request.messageId, role: 'user', content: request.prompt, timestamp: 1, imageEditRequest: request, ...more });

const cloud = edit('edit-1', '/workspace/.abu-attachments/edit-1');
const kept = edit('edit-1', 'C:\\Abu\\outputs\\cloud-edits\\edit-1');
const local = { ...edit('edit-2', '/captures'), messageId: 'image-edit:edit-2' };

beforeEach(() => {
  vi.mocked(invokeElectronMedia).mockReset();
  disk.fs = createMemoryConversationFs();
});
afterEach(() => { useChatStore.setState(useChatStore.getInitialState(), true); });

it('tells an edit of the server from one this computer carries out', () => {
  expect(isCloudImageEdit(cloud)).toBe(true);
  expect(isCloudImageEdit(kept)).toBe(true);
  expect(isCloudImageEdit(local)).toBe(false);
  expect(hasPicturesHere(cloud)).toBe(false);
  expect(hasPicturesHere(kept)).toBe(true);
  expect(localImageEdit(message(cloud))).toBeUndefined();
  expect(localImageEdit(message(local))).toBe(local);
  expect(localImageEdit(message(local, { inheritedFromBranch: true }))).toBeUndefined();
});

it('accepts a cloud edit under the server id of its conversation, and a local one only under its own', () => {
  expect(parseMessageMedia(message(cloud), 'local-conversation').imageEditRequest).toEqual(cloud);
  expect(() => parseMessageMedia(message(local), 'local-conversation')).toThrow('another message or conversation');
  expect(() => parseMessageMedia({ ...message(cloud), id: 'other' }, 'local-conversation')).toThrow('another message or conversation');
});

it('asks this computer for the jobs of its own edits only', async () => {
  const id = useChatStore.getState().createConversation();
  useChatStore.setState(state => { state.conversations[id].messages = [message(cloud)]; });
  await refreshMediaJobs(id);
  await detachImageEdits(id);
  expect(invokeElectronMedia).not.toHaveBeenCalled();
});

it('takes in no job of an edit another computer carried out', async () => {
  const id = useChatStore.getState().createConversation();
  useChatStore.setState(state => { state.conversations[id].messages = [message({ ...local, conversationId: id })]; });
  vi.mocked(invokeElectronMedia).mockResolvedValue(null);
  await refreshMediaJobs(id);
  await detachImageEdits(id);
  expect(vi.mocked(invokeElectronMedia).mock.calls.map(([action]) => action)).toEqual(['get-edit', 'detach-edit']);
  expect(useMediaJobStore.getState().records).toEqual({});
});

it('drops what was kept for an edit by where its pictures are', async () => {
  await discardImageEdit('notes', kept);
  // One taken back and sent again under a new id has the pictures of the first.
  await discardImageEdit('notes', { ...kept, id: 'edit-9', messageId: 'edit-9' });
  await discardImageEdit('notes', cloud);
  const discard = ['discard-cloud-edit', { conversationId: 'notes', requestId: 'edit-1' }];
  expect(vi.mocked(invokeElectronMedia).mock.calls).toEqual([discard, discard]);
});

describe('an edit of a cloud task that is carried out here', () => {
  const recordOf = (request: ImageEditRequest, generationState: 'prepared' | 'failed'): MediaJobRecord => ({
    request, artifacts: [],
    job: {
      schemaVersion: 1, id: `job-${request.id}`, scope: request.scope, conversationId: request.conversationId, requestId: request.id,
      attempt: 1, generationState, waitState: 'waiting', sequence: generationState === 'failed' ? 2 : 0, outputArtifactIds: [],
    },
  });

  function open(request: ImageEditRequest) {
    const id = useChatStore.getState().createConversation();
    useChatStore.getState().addMessage(id, message(request));
    const adopted = { ...request, id: 'own', conversationId: id };
    vi.mocked(invokeElectronMedia).mockImplementation(async (action) => (
      action === 'adopt-cloud-edit' ? recordOf(adopted, 'prepared') : action === 'execute-edit' ? recordOf(adopted, 'failed') : undefined));
    return { id, adopted, calls: () => vi.mocked(invokeElectronMedia).mock.calls.map(([action, { requestId }]) => [action, requestId]) };
  }

  it('gets an id of its own first, and is the same edit when the tool runs again', async () => {
    const { id, adopted, calls } = open(kept);
    expect((await executeImageEdit(id, kept.id))?.request).toEqual(adopted);
    expect(useChatStore.getState().conversations[id].messages[0].imageEditRequest).toEqual(adopted);
    expect(calls()).toEqual([['adopt-cloud-edit', undefined], ['discard-cloud-edit', 'edit-1'], ['execute-edit', 'own']]);
    await executeImageEdit(id, kept.id);
    expect(calls().slice(3)).toEqual([['execute-edit', 'own']]);
  });

  it('is left alone when only the server has its pictures', async () => {
    const { id, calls } = open(cloud);
    expect(await executeImageEdit(id, cloud.id)).toBeUndefined();
    expect(calls()).toEqual([]);
    expect(useChatStore.getState().conversations[id].messages[0].imageEditRequest).toEqual(cloud);
  });
});
