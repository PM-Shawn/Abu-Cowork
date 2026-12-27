import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetGoalDriverForTest } from '@/core/goal/goalDriver';
import { imageEditCapabilities } from '@/core/media/imageEditCapabilities';
import type { ImageEditRequest } from '@/types/media';
import { buildWorker } from '../../../scripts/build-worker.mjs';
import type { EnvFetchLimits, EnvFetchRequest } from '../env/egressFetch';
import { EgressProxy } from '../env/egressProxy';
import { MethodRouter } from '../link/session';
import { TransferRegistry } from '../link/transfers';
import { keepReceivedImage } from './images';
import { createMigration } from './migration';
import { bulkUpload, memoryBulk, openFileSession, type FileSession, type MemoryBulk } from './testing/fileServer';
import { newTaskIds, sendParams } from './testing/requests';
import { runOf, runStates, script, startRunFixture, stateIs, toolResults, until, type RunFixture } from './testing/runFixture';
import { createUploads, registerUploadMethods } from './uploads';
import { pendingItems } from './waits';
import { createTasks, registerTaskMethods, workspaceDirectory } from './workspaces';

// `generate_image` and `edit_image` from the message to the picture in the task folder, with the
// real RunService, worker processes and egress code. The image service is a loopback server that
// counts the requests a person would pay for.

const scratch = path.join(process.cwd(), '.agent', 'image-task-tests');
const workerPath = path.join(scratch, 'worker.mjs');
const KEY = 'synthetic-image-service-key';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7]);
const SOURCE = Buffer.from('source image');
const BACKEND = { name: 'Images', vendor: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-image-2.5-flare' } as const;
const FREE_BYTES = 64 * 1024 ** 3;
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** The egress of a task whose only difference is the plain connection to the loopback image service. */
class LoopbackEgress extends EgressProxy {
  override fetch(input: EnvFetchRequest, limits?: EnvFetchLimits) {
    return super.fetch({ ...input, url: input.url.replace(/^https:/u, 'http:') }, limits);
  }
}

interface PaidRequest { path: string; authorization?: string; body: Record<string, unknown> }

beforeAll(async () => {
  await fs.mkdir(scratch, { recursive: true });
  await buildWorker({ outfile: workerPath });
}, 60_000);

describe('pictures in a cloud task', () => {
  let fixture: RunFixture;
  let session: FileSession;
  let bulk: MemoryBulk;
  let service: Server;
  let paid: PaidRequest[];
  /** Set by a test that holds the answer of the image service. */
  let hold: Promise<void> | undefined;
  let conversationId: string;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-12-10T08:00:00Z'));
    resetGoalDriverForTest();
    paid = [];
    hold = undefined;
    service = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      paid.push({ path: request.url!, authorization: request.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString()) as PaidRequest['body'] });
      await hold;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ data: [{ b64_json: PNG.toString('base64') }] }));
    });
    service.listen(0, '127.0.0.1');
    await once(service, 'listening');
  });

  afterEach(async () => {
    await bulk?.close();
    await session?.close();
    await fixture?.close();
    service.closeAllConnections();
    service.close();
    vi.useRealTimers();
  });

  async function open(answers: Parameters<typeof script>[0][string]) {
    const { port } = service.address() as AddressInfo;
    fixture = await startRunFixture({
      workerPath, scratch, mountWorkspaces: true, answer: script({ TASK_IMAGE: answers }),
      egress: envId => new LoopbackEgress(envId, {
        subnets: [],
        resolve: async () => ['93.184.215.14'],
        connect: async () => {
          const socket = connect({ host: '127.0.0.1', port });
          await once(socket, 'connect');
          return socket;
        },
      }),
    });
    const transfers = new TransferRegistry(() => Date.now(), () => FREE_BYTES);
    const router = new MethodRouter();
    registerUploadMethods(router, createUploads(fixture.store, transfers, () => FREE_BYTES));
    registerTaskMethods(router, createTasks(fixture.store, () => fixture.service));
    session = await openFileSession(fixture.store, { router, events: fixture.events });
    const { deviceId } = session.device;
    bulk = memoryBulk(transfers, deviceId);
    await createMigration(fixture.store, async () => ({ status: 'ready' }))(deviceId, {
      clientRequestId: randomUUID(),
      providers: [{ id: 'imagegen:main', hlc: { deviceId, time: Date.now(), counter: 1 }, config: { ...BACKEND }, secrets: { apiKey: KEY } }],
    });
  }

  async function create(message: string) {
    ({ conversationId } = await session.client.call('tasks.create', {
      message, permissionMode: 'autonomous', model: { providerId: 'test-provider', modelId: 'test-model' }, workspace: { kind: 'empty' },
      origin: { deviceId: session.device.deviceId }, ...newTaskIds(),
    }));
  }

  const ended = () => until(fixture, stateIs(fixture, conversationId, 'finished', 'failed', 'waiting'));
  /** The requests of the task itself, without those for its title. */
  const taskCalls = () => fixture.model.calls.filter(call => !JSON.stringify(call.messages).includes('<first_message>'));
  const pictures = async () => {
    const folder = workspaceDirectory(fixture.store.dataDir, 'empty', conversationId);
    const names = (await fs.readdir(folder)).filter(name => name.endsWith('.png'));
    return Promise.all(names.map(async name => ({ name, bytes: await fs.readFile(path.join(folder, name)) })));
  };
  /** The worker is a process of its own, which can take seconds to start on a busy computer. */
  const paidRequests = (count: number) => vi.waitFor(() => expect(paid).toHaveLength(count), { timeout: 30_000, interval: 50 });

  const GENERATE = { calls: [{ id: 'call-draw', name: 'generate_image', input: { prompt: 'a cup of coffee' } }] };

  /** Sends an edit as a computer does: its picture is uploaded with the message, and one id names both. */
  async function sendEdit(id: string) {
    const attached = `.abu-attachments/${id}/image-edit-source.png`;
    const begun = await session.client.call('uploads.begin', {
      conversationId, clientRequestId: randomUUID(),
      files: [{ kind: 'file', path: attached, size: SOURCE.length, sha256: sha(SOURCE), mtime: Date.now(), executable: false, chunks: [sha(SOURCE)] }],
    });
    if ('noSpace' in begun) throw new Error('Expected space');
    const offer = await session.client.call('uploads.put', { uploadId: begun.uploadId, chunkSha256: sha(SOURCE), clientRequestId: randomUUID() });
    expect(await bulkUpload(bulk, offer, SOURCE)).toEqual({ ok: true });
    await session.client.call('uploads.commit', { uploadId: begun.uploadId, clientRequestId: randomUUID() });
    const imageEdit: ImageEditRequest = {
      schemaVersion: 1, id, scope: 'local', conversationId: 'local-1', messageId: id,
      sourceArtifactId: 'artifact', sourceCaptureId: 'capture', sourceDigest: sha(SOURCE),
      prompt: 'Make the cup green', comments: [], markup: [], region: [],
      attachmentRefs: [{
        kind: 'source', mimeType: 'image/png', width: 10, height: 10, byteLength: SOURCE.length,
        fileRef: { originalPath: '/Users/me/source.png', captureId: 'capture', contentDigest: sha(SOURCE) },
      }],
      backendId: 'main', capabilityVersion: imageEditCapabilities(BACKEND).profileVersion,
    };
    const files = [{ name: 'image-edit-source.png', size: SOURCE.length, sha256: sha(SOURCE) }];
    await session.client.call('tasks.send', { ...sendParams(conversationId, 'Make the cup green', { messageId: id, files }), imageEdit });
  }

  const EDIT_ID = '6f0f0f3e-9a55-4b7f-8d8e-4f6e0c1f2a3b';
  const EDIT = { calls: [{ id: 'call-edit', name: 'edit_image', input: { request_id: EDIT_ID } }] };

  it('makes a picture with the synced service and leaves the key out of the task', async () => {
    await open([GENERATE, 'Done.']);
    await create('TASK_IMAGE');
    await ended();
    expect(runOf(fixture, conversationId)).toMatchObject({ state: 'finished', error: null });
    expect(paid).toEqual([{ path: '/v1/images/generations', authorization: `Bearer ${KEY}`, body: expect.objectContaining({ prompt: 'a cup of coffee' }) }]);
    const [picture, ...others] = await pictures();
    expect(others).toEqual([]);
    expect(picture.bytes).toEqual(PNG);
    expect(toolResults(taskCalls()[1]).generate_image).toContain(`/workspace/${picture.name}`);
    expect(JSON.stringify(fixture.model.calls)).not.toContain(KEY);
  }, 60_000);

  it('carries out a submitted edit with the uploaded picture', async () => {
    await open(['Ready.', EDIT, 'Done.']);
    await create('TASK_IMAGE');
    await ended();
    await sendEdit(EDIT_ID);
    await ended();
    expect(runOf(fixture, conversationId)).toMatchObject({ state: 'finished', error: null });
    expect(JSON.stringify(taskCalls()[1].messages)).toContain(EDIT_ID);
    expect(paid).toHaveLength(1);
    expect(paid[0].path).toBe('/v1/images/edits');
    expect(paid[0].body.images).toEqual([{ image_url: `data:image/png;base64,${SOURCE.toString('base64')}` }]);
    const [picture, ...others] = await pictures();
    expect(others).toEqual([]);
    expect(picture.bytes).toEqual(PNG);
    expect(toolResults(taskCalls()[2]).edit_image).toContain(`/workspace/${picture.name}`);
  }, 60_000);

  describe.each([
    ['generate_image', [GENERATE, 'Done.'], async () => {}],
    ['edit_image', ['Ready.', EDIT, 'Done.'], async () => { await ended(); await sendEdit(EDIT_ID); }],
  ] as const)('a restart while the service works on %s', (tool, answers, submit) => {
    it.each(['completed', 'retry'] as const)('asks the person, sends nothing by itself, and goes on with %s', async choice => {
      const held = Promise.withResolvers<void>();
      hold = held.promise;
      await open([...answers]);
      await create('TASK_IMAGE');
      await submit();
      await paidRequests(1);

      await fixture.restart();
      // The connection of the stopped daemon went with it, so its answer reaches nobody.
      service.closeAllConnections();
      await ended();
      const run = runOf(fixture, conversationId);
      expect(run).toMatchObject({ state: 'waiting', waiting_for: 'outcome' });
      const [item, ...others] = pendingItems(fixture.store, run.id);
      expect(others).toEqual([]);
      expect(paid).toHaveLength(1);
      held.resolve();

      fixture.service.resolveOutcome({ opId: item.id, revision: item.revision, choice });
      await ended();
      expect(runOf(fixture, conversationId)).toMatchObject({ state: 'finished', error: null });
      expect(paid).toHaveLength(choice === 'retry' ? 2 : 1);
      const result = toolResults(taskCalls().at(-1)!)[tool];
      if (choice === 'retry') {
        const [picture] = await pictures();
        expect(picture.bytes).toEqual(PNG);
        expect(result).toContain(`/workspace/${picture.name}`);
      } else {
        expect(result).toContain('The user confirmed that this step was completed.');
      }
    }, 60_000);

    it('leaves no received picture behind when the person stops the task', async () => {
      const held = Promise.withResolvers<void>();
      hold = held.promise;
      await open([...answers]);
      await create('TASK_IMAGE');
      await submit();
      await paidRequests(1);
      await fixture.restart();
      service.closeAllConnections();
      await ended();
      const run = runOf(fixture, conversationId);
      const [item] = pendingItems(fixture.store, run.id);
      // The daemon stopped after it kept the picture and before the picture was in the task folder.
      const { toolUseId } = fixture.store.db.prepare('SELECT tool_use_id AS toolUseId FROM external_ops WHERE id = ?').get(item.id) as { toolUseId: string };
      keepReceivedImage(fixture.store, conversationId, tool === 'edit_image' ? `edit:${EDIT_ID}` : toolUseId, PNG, { references: 0 });
      const kept = path.join(fixture.store.dataDir, 'conversations', conversationId, 'images');
      expect(await fs.readdir(kept)).toHaveLength(2);
      fixture.service.resolveOutcome({ opId: item.id, revision: item.revision, choice: 'stop' });
      await until(fixture, () => runStates(fixture.published, conversationId).at(-1)?.state === 'stopped');
      expect(await fs.readdir(kept)).toEqual([]);
      held.resolve();
    }, 60_000);
  });
});
