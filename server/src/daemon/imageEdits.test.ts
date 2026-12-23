import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RpcErrorCode } from '@abu/protocol';
import { daemonMethods, WORKER_ERROR_CODES } from '@abu/protocol/worker';
import { imageEditCapabilities } from '@/core/media/imageEditCapabilities';
import type { ImageEditRequest } from '@/types/media';
import type { EnvHandle, EnvPath } from '../env/driver';
import type { EnvFetchRequest } from '../env/egressFetch';
import { registerDevice } from '../store/devices';
import type { Store } from '../store/store';
import { testStore } from '../testing/fixtures';
import { editTaskImage, imageEditOf, readImageEdit, recordImageEdit } from './imageEdits';
import { createMigration } from './migration';
import { beginOperation } from './waits';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7]);
const SOURCE = Buffer.from('source image');
const REFERENCE = Buffer.from('annotated image');
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const ID = '6f0f0f3e-9a55-4b7f-8d8e-4f6e0c1f2a3b';
const backend = { name: 'Images', vendor: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-image-2.5-flare' } as const;
const folder = `.abu-attachments/${ID}`;
const attached = [`${folder}/image-edit-source.png`, `${folder}/image-edit-reference.png`, `${folder}/notes.pdf`];

const picture = (kind: 'source' | 'reference', bytes: Buffer) => ({
  kind, mimeType: 'image/png' as const, width: 10, height: 10, byteLength: bytes.byteLength,
  fileRef: { originalPath: `/Users/me/${kind}.png`, captureId: `capture-${kind}`, contentDigest: digest(bytes) },
});
const submitted: ImageEditRequest = {
  schemaVersion: 1, id: ID, scope: 'local', conversationId: 'local-1', messageId: `image-edit:${ID}`,
  sourceArtifactId: 'artifact', sourceCaptureId: 'capture-source', sourceDigest: digest(SOURCE),
  prompt: 'Make the sky blue', comments: [], markup: [], region: [],
  attachmentRefs: [picture('source', SOURCE), picture('reference', REFERENCE)],
  backendId: 'main', capabilityVersion: imageEditCapabilities(backend).profileVersion,
};

describe('readImageEdit', () => {
  it('gives the pictures their places in the task folder and tells them from the other attachments', () => {
    const { request, files } = readImageEdit('c1', ID, submitted, attached);
    expect(request).toMatchObject({ conversationId: 'c1', messageId: ID, id: ID });
    expect(request.attachmentRefs.map(({ fileRef }) => fileRef.originalPath))
      .toEqual([`/workspace/${folder}/image-edit-source.png`, `/workspace/${folder}/image-edit-reference.png`]);
    expect([...files]).toEqual(attached.slice(0, 2));
  });

  it.each([
    ['another shape', { ...submitted, prompt: '' }, attached],
    ['the id of another message', { ...submitted, id: 'another' }, attached],
    ['a picture that is not attached', submitted, attached.slice(1)],
    ['a picture without its digest', { ...submitted, attachmentRefs: [submitted.attachmentRefs[0],
      { ...submitted.attachmentRefs[1], fileRef: { originalPath: '/a.png' } }] }, attached],
  ])('refuses an edit with %s', (_, input, attachments) => {
    expect(() => readImageEdit('c1', ID, input, attachments)).toThrow(expect.objectContaining({ code: RpcErrorCode.invalidParams }));
  });
});

describe('editTaskImage', () => {
  let fixture: ReturnType<typeof testStore>;
  let store: Store;
  let files: Map<string, Uint8Array>;
  let answer: () => Promise<{ status: number; body: string; truncated?: boolean }>;
  const fetch = vi.fn(async (input: EnvFetchRequest) => {
    const { status, body, truncated = false } = await answer();
    return { status, headers: {}, finalUrl: input.url, truncated, body: Buffer.from(body).toString('base64') };
  });
  const handle = { file: {
    read: async ({ path }: EnvPath) => files.get(path)!,
    write: async ({ path }: EnvPath, bytes: Uint8Array) => { files.set(path, bytes); },
  } } as unknown as EnvHandle;

  const start = (toolUseId: string) => beginOperation(store, {
    runId: 'r1', conversationId: 'c1', toolUseId, toolName: 'edit_image', inputDigest: 'a'.repeat(64), userText: 'edit', confirmedText: 'done',
  });
  const edit = (toolUseId = 'call', requestId = ID) => editTaskImage({ store, proxy: { fetch }, handle, runId: 'r1', conversationId: 'c1' }, {
    toolUseId, requestId, output: { shown: `/workspace/${toolUseId}.png`, path: { root: 'workspace', path: `${toolUseId}.png` } },
  });
  const made = async () => ({ status: 200, body: JSON.stringify({ data: [{ b64_json: PNG.toString('base64') }] }) });
  const failure = (code: number) => async () => { throw Object.assign(new Error('no answer'), { code }); };

  beforeEach(async () => {
    fixture = testStore();
    store = fixture.store;
    files = new Map([[attached[0], SOURCE], [attached[1], REFERENCE]]);
    answer = made;
    fetch.mockClear();
    const { deviceId } = registerDevice(store, { type: 'desktop', appVersion: '1', protocolVersion: 1, name: 'desktop', publicKey: 'public' });
    await createMigration(store, async () => ({ status: 'ready' }))(deviceId, {
      clientRequestId: crypto.randomUUID(),
      providers: [{ id: 'imagegen:main', hlc: { deviceId, time: fixture.clock(), counter: 1 }, config: { ...backend }, secrets: { apiKey: 'image-key' } }],
    });
    store.db.prepare("INSERT INTO conversations (id, title, location, status, created_at, updated_at) VALUES ('c1', 'Pictures', 'cloud', 'finished', 1, 1)").run();
    recordImageEdit(store, readImageEdit('c1', ID, submitted, attached).request);
    start('call');
    start('again');
  });
  afterEach(() => fixture.dispose());

  it('finds the edit by its message', () => {
    expect(imageEditOf(store, 'c1', ID)).toMatchObject({ id: ID, prompt: 'Make the sky blue' });
    expect(imageEditOf(store, 'c1', 'another')).toBeUndefined();
    expect(imageEditOf(store, 'c2', ID)).toBeUndefined();
  });

  it('sends the submitted pictures once and answers a second call with the first result', async () => {
    expect(daemonMethods['image.edit'].result.parse(await edit())).toEqual({ saved: '/workspace/call.png' });
    expect(Buffer.from(files.get('call.png')!)).toEqual(PNG);
    const [input] = fetch.mock.calls[0];
    expect(input).toMatchObject({ url: 'https://api.openai.com/v1/images/edits', method: 'POST', rejectCrossOrigin: true });
    expect(JSON.parse(Buffer.from(input.body!, 'base64').toString()).images)
      .toEqual([SOURCE, REFERENCE].map(bytes => ({ image_url: `data:image/png;base64,${bytes.toString('base64')}` })));
    expect(await edit('again')).toEqual({ saved: '/workspace/call.png' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('sends one request when two calls ask for the edit at the same time', async () => {
    const results = await Promise.all([edit(), edit('again')]);
    expect(results).toContainEqual({ submitted: true });
    expect(results.filter(result => 'saved' in result)).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the connection is lost', failure(WORKER_ERROR_CODES.outcomeUnknown), WORKER_ERROR_CODES.outcomeUnknown],
    ['the service answers with a server error', async () => ({ status: 502, body: '' }), WORKER_ERROR_CODES.outcomeUnknown],
    ['the answer is over the limit', async () => ({ status: 200, body: '{}', truncated: true }), WORKER_ERROR_CODES.requestDenied],
    ['the answer is no JSON', async () => ({ status: 200, body: '<html>' }), WORKER_ERROR_CODES.requestDenied],
  ])('sends it again only for the same call after %s', async (_, lost, code) => {
    answer = lost;
    await expect(edit()).rejects.toMatchObject({ code });
    answer = made;
    expect(await edit('again')).toEqual({ submitted: true });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await edit()).toEqual({ saved: '/workspace/call.png' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('lets another call send a request that did not leave the server', async () => {
    answer = failure(WORKER_ERROR_CODES.requestDenied);
    await expect(edit()).rejects.toMatchObject({ code: WORKER_ERROR_CODES.requestDenied });
    answer = made;
    expect(await edit('again')).toEqual({ saved: '/workspace/again.png' });
  });

  it('keeps the refusal of the service as the result of the edit', async () => {
    answer = async () => ({ status: 400, body: 'unsafe image-key' });
    const refusal = { failure: { kind: 'refused', status: 400, text: 'unsafe [REDACTED]', model: backend.model } };
    expect(await edit()).toEqual(refusal);
    expect(await edit('again')).toEqual(refusal);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each(['call', 'again'])('writes a picture the task folder did not take without paying again, for the call "%s"', async toolUseId => {
    const write = vi.spyOn(handle.file, 'write').mockRejectedValueOnce(new Error('The environment is gone'));
    await expect(edit()).rejects.toThrow('The environment is gone');
    expect(await edit(toolUseId)).toEqual({ saved: `/workspace/${toolUseId}.png` });
    expect(Buffer.from(files.get(`${toolUseId}.png`)!)).toEqual(PNG);
    expect(fetch).toHaveBeenCalledTimes(1);
    write.mockRestore();
  });

  it('sends nothing for an unknown id, a changed picture, a changed service or a call that is not recorded', async () => {
    await expect(edit('call', 'another')).rejects.toMatchObject({ code: WORKER_ERROR_CODES.requestDenied });
    await expect(edit('unrecorded')).rejects.toMatchObject({ code: WORKER_ERROR_CODES.requestDenied });
    files.set(attached[1], Buffer.from('another picture'));
    await expect(edit()).rejects.toThrow('The reference image of this edit has changed');
    files.set(attached[1], REFERENCE);
    store.db.prepare('UPDATE image_edits SET request = ?').run(JSON.stringify({ ...imageEditOf(store, 'c1', ID), capabilityVersion: 'older' }));
    await expect(edit()).rejects.toThrow('not available on the server');
    expect(fetch).not.toHaveBeenCalled();
  });
});
