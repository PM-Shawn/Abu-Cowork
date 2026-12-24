import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useChatStore } from '@/stores/chatStore';
import type { Message } from '@/types';
import { isCloudImageEdit, parseMessageMedia, type ImageEditRequest } from '@/types/media';
import { invokeElectronMedia } from '@/utils/electronHost';
import { detachImageEdits, localImageEdit, refreshMediaJobs } from './mediaJobs';

vi.mock('@/utils/electronHost', async original => ({
  ...await original<typeof import('@/utils/electronHost')>(), invokeElectronMedia: vi.fn(),
}));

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
  ({ id: request.id, role: 'user', content: request.prompt, timestamp: 1, imageEditRequest: request, ...more });

const cloud = edit('edit-1', '/workspace/.abu-attachments/edit-1');
const kept = edit('edit-1', 'C:\\Abu\\outputs\\cloud-edits\\edit-1');
const local = { ...edit('edit-2', '/captures'), messageId: 'edit-2' };

beforeEach(() => { vi.mocked(invokeElectronMedia).mockReset(); });
afterEach(() => { useChatStore.setState(useChatStore.getInitialState(), true); });

it('tells an edit of the server from one this computer carries out', () => {
  expect(isCloudImageEdit(cloud)).toBe(true);
  expect(isCloudImageEdit(kept)).toBe(true);
  expect(isCloudImageEdit(local)).toBe(false);
  // One the server sent again under a new id reads the pictures of the first.
  expect(isCloudImageEdit({ ...cloud, id: 'edit-9' })).toBe(true);
  expect(isCloudImageEdit({ ...kept, id: 'edit-9' })).toBe(false);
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
