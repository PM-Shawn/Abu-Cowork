import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { daemonMethods, WORKER_ERROR_CODES } from '@abu/protocol/worker';
import type { EnvHandle, EnvPath } from '../env/driver';
import type { EnvFetchRequest } from '../env/egressFetch';
import { registerDevice } from '../store/devices';
import type { Store } from '../store/store';
import { testStore } from '../testing/fixtures';
import { discardReceivedImage, generateTaskImage, IMAGE_LIMITS } from './images';
import { createMigration } from './migration';
import { beginOperation } from './waits';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7]);
const KEY = 'synthetic/image-key';
const output: EnvPath = { root: 'workspace', path: 'cat.png' };
const params = { toolUseId: 'call', prompt: 'a cat', style: 'vivid', references: [], output };

let fixture: ReturnType<typeof testStore>;
let store: Store;
let deviceId: string;
let counter: number;
let files: Map<string, Uint8Array>;
let answer: { status: number; body: string | Buffer; truncated?: boolean };
const fetch = vi.fn(async (input: EnvFetchRequest) => ({
  status: answer.status, headers: {}, finalUrl: input.url, truncated: answer.truncated ?? false, body: Buffer.from(answer.body as string).toString('base64'),
}));

const handle = { file: {
  read: async ({ path }: EnvPath) => files.get(path) ?? Promise.reject(new Error(`ENOENT: ${path}`)),
  write: async ({ path }: EnvPath, bytes: Uint8Array) => { files.set(path, bytes); },
} } as unknown as EnvHandle;

const generate = (change: Partial<Parameters<typeof generateTaskImage>[1]> = {}, modelProviderId = 'model') =>
  generateTaskImage({ store, proxy: { fetch }, handle, runId: 'r1', conversationId: 'c1', modelProviderId }, { ...params, ...change });

const start = (toolUseId = 'call') => beginOperation(store, {
  runId: 'r1', conversationId: 'c1', toolUseId, toolName: 'generate_image', inputDigest: 'a'.repeat(64), userText: 'a cat', confirmedText: 'done',
});

async function sync(id: string, config: Record<string, string>, apiKey: string) {
  await createMigration(store, async () => ({ status: 'ready' }))(deviceId, {
    clientRequestId: crypto.randomUUID(), providers: [{ id, hlc: { deviceId, time: fixture.clock(), counter: ++counter }, config, secrets: { apiKey } }],
  });
}
const syncBackend = (vendor = 'openai', baseUrl = 'https://images.example/v1', model = 'gpt-image-2.5-flare') =>
  sync('imagegen:main', { name: 'Images', vendor, baseUrl, model }, KEY);

beforeEach(() => {
  fixture = testStore();
  store = fixture.store;
  counter = 0;
  files = new Map();
  answer = { status: 200, body: JSON.stringify({ data: [{ b64_json: PNG.toString('base64') }] }) };
  fetch.mockClear();
  ({ deviceId } = registerDevice(store, { type: 'desktop', appVersion: '1', protocolVersion: 1, name: 'desktop', publicKey: 'public' }));
});
afterEach(() => fixture.dispose());

describe('generateTaskImage', () => {
  it('sends one request with the synced key, writes the picture into the task folder and keeps the key to itself', async () => {
    await syncBackend();
    start();
    const result = await generate();
    expect(daemonMethods['image.generate'].result.parse(result)).toEqual({ references: 0 });
    expect(Buffer.from(files.get('cat.png')!)).toEqual(PNG);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [input, limits] = fetch.mock.calls[0] as unknown as [EnvFetchRequest, typeof IMAGE_LIMITS];
    expect(input).toMatchObject({ method: 'POST', url: 'https://images.example/v1/images/generations', rejectCrossOrigin: true });
    expect(input.headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(limits).toBe(IMAGE_LIMITS);
  });

  it('writes the received picture again for the same call without another request, until the result is recorded', async () => {
    await syncBackend();
    start();
    const write = vi.spyOn(handle.file, 'write').mockRejectedValueOnce(new Error('The environment is gone'));
    await expect(generate()).rejects.toThrow('The environment is gone');
    expect(await generate()).toEqual({ references: 0 });
    expect(Buffer.from(files.get('cat.png')!)).toEqual(PNG);
    expect(fetch).toHaveBeenCalledTimes(1);
    write.mockRestore();
    discardReceivedImage(store, 'c1', 'call');
    await generate();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('refuses a call that is not recorded as a paid operation', async () => {
    await syncBackend();
    await expect(generate()).rejects.toMatchObject({ code: WORKER_ERROR_CODES.requestDenied });
    start('another');
    await expect(generate()).rejects.toMatchObject({ code: WORKER_ERROR_CODES.requestDenied });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reads reference images from the task folder and names them as the model did', async () => {
    await syncBackend('volcengine', 'https://ark.cn-beijing.volces.com/api/v3', 'doubao-seedream-5-0-lite');
    start();
    files.set('in/a.png', PNG);
    const reference = { shown: 'in/a.png', path: { root: 'workspace', path: 'in/a.png' } as EnvPath };
    expect(await generate({ references: [reference, { url: 'https://example.org/b.png' }] })).toEqual({ references: 2 });
    const body = JSON.parse(Buffer.from(fetch.mock.calls[0][0].body!, 'base64').toString());
    expect(body.image).toEqual([`data:image/png;base64,${PNG.toString('base64')}`, 'https://example.org/b.png']);
    const missing = { shown: './gone.png', path: { root: 'workspace', path: 'gone.png' } as EnvPath };
    start('second');
    expect(await generate({ toolUseId: 'second', references: [missing] })).toMatchObject({ failure: { kind: 'referenceUnreadable', path: './gone.png' } });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('takes the key out of what the service answers, and cuts a long refusal', async () => {
    await syncBackend();
    start();
    answer = { status: 401, body: `invalid ${KEY} ${encodeURIComponent(KEY)} ${'x'.repeat(5000)}` };
    const refusal = await generate() as { failure: { text: string } };
    expect(refusal).toMatchObject({ failure: { kind: 'refused', status: 401, hint: 'checkBackend' } });
    expect(refusal.failure.text).toMatch(/^invalid \[REDACTED\] \[REDACTED\] x+$/);
    expect(refusal.failure.text).toHaveLength(4000);
    start('second');
    answer = { status: 200, body: JSON.stringify({ data: [{ b64_json: PNG.toString('base64'), revised_prompt: `cat ${KEY}` }] }) };
    expect(await generate({ toolUseId: 'second' })).toEqual({ references: 0, revisedPrompt: 'cat [REDACTED]' });
  });

  it.each([
    ['no JSON', { status: 200, body: `<html>${KEY}</html>` }],
    ['another shape', { status: 200, body: JSON.stringify({ data: [{ b64_json: KEY }] }) }],
    // A pattern that goes back over the spaces would hold up the daemon for hours.
    ['megabytes of spaces for a picture', { status: 200, body: JSON.stringify({ data: [{ b64_json: `${' '.repeat(4 * 1024 * 1024)}!` }] }) }],
    ['more than the limit', { status: 200, body: '{}', truncated: true }],
  ])('refuses an answer with %s and quotes none of it', async (_, bad) => {
    await syncBackend();
    start();
    answer = bad;
    const error = await generate().then(() => undefined, (cause: Error) => cause);
    expect(error).toMatchObject({ code: WORKER_ERROR_CODES.requestDenied });
    expect(error!.message).not.toContain(KEY);
    expect(files.size).toBe(0);
  });

  it('borrows the key of the model service of the run when no image service is synced', async () => {
    await sync('model', { apiFormat: 'openai-compatible' }, 'model-key');
    await sync('claude', { apiFormat: 'anthropic' }, 'claude-key');
    start();
    expect(await generate({}, 'claude')).toEqual({ failure: { kind: 'noBackend' } });
    expect(await generate({}, 'unknown')).toEqual({ failure: { kind: 'noBackend' } });
    expect(fetch).not.toHaveBeenCalled();
    await generate({}, 'model');
    expect(fetch.mock.calls[0][0]).toMatchObject({ url: 'https://api.openai.com/v1/images/generations', headers: { Authorization: 'Bearer model-key' } });
  });
});
