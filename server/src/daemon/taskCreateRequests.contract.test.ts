import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { methods, RpcErrorCode } from '@abu/protocol';
import createRequest from '../../../protocol/fixtures/v1/tasks.create.request.json';
import { IDEMPOTENCY_TTL_MS } from '../link/idempotency';
import { MethodRouter } from '../link/session';
import { testStore } from '../testing/fixtures';
import { addInput } from './inputs';
import { openFileSession, type FileSession } from './testing/fileServer';
import { newTaskIds, uploadedFolder } from './testing/requests';
import type { EnqueueRequest, RunService } from './runs';
import { registerStorageMethods } from './storage';
import { syncTeams } from './teams';
import { createTasks, registerTaskMethods } from './workspaces';

let fixture: ReturnType<typeof testStore>;
let session: FileSession;
let deleted: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  fixture = testStore();
  const router = new MethodRouter();
  // It keeps the first message in the queue and starts nothing.
  const runs = {
    enqueue: ({ conversationId, source, hidden, message, attachments, broughtBy, queuedInput }: EnqueueRequest) => {
      addInput(fixture.store, conversationId, {
        messageId: queuedInput!.id, timestamp: queuedInput!.timestamp, source, hidden, content: message, attachments, broughtBy,
      });
      return 'run-1';
    },
  } as unknown as RunService;
  deleted = vi.fn();
  registerTaskMethods(router, createTasks(fixture.store, () => runs));
  registerStorageMethods(router, fixture.store, { deleteConversation: deleted } as unknown as RunService, undefined as never, undefined as never);
  session = await openFileSession(fixture.store, { router });
  syncTeams(fixture.store, device(), [{ id: createRequest.params.teamId, name: 'Reports', leader: 'lead', members: [], missingMembers: 0, requirePlanApproval: false }]);
});

afterEach(async () => {
  await session.close();
  fixture.dispose();
});

const device = () => session.device.deviceId;
/** A committed upload of `deviceId` that no task uses yet. */
function committedUpload(deviceId = device()) {
  const id = randomUUID();
  fixture.store.db.prepare(`INSERT INTO uploads (id, client_request_id, device_id, purpose, state, total_bytes, created_at, committed_at, last_active_at, manifest_digest)
    VALUES (?, ?, ?, 'task', 'committed', 0, 1, 1, 1, ?)`).run(id, randomUUID(), deviceId, 'a'.repeat(64));
  return uploadedFolder(fixture.store, id);
}
const createParams = () => methods['tasks.create'].params.parse({
  ...createRequest.params, workspace: committedUpload(), origin: { deviceId: device() }, ...newTaskIds(),
});
const conversationCount = () => fixture.store.db.prepare('SELECT COUNT(*) AS count FROM conversations').get()!.count;

it('answers a create request sent again, however late, with the task it made', async () => {
  const params = createParams();
  const { conversationId, messageId } = params;
  expect(await session.client.call('tasks.create', params)).toMatchObject({ conversationId, input: 'queued', record: { messageId }, replayed: false });
  fixture.clock.advance(IDEMPOTENCY_TTL_MS + 1);
  expect(await session.client.call('tasks.create', params)).toMatchObject({ conversationId, input: 'queued', record: { messageId }, replayed: true });
  expect(conversationCount()).toBe(1);
});

it('answers a create request that names the same folder under a new upload, sent again after the first one was lost', async () => {
  const params = createParams();
  await session.client.call('tasks.create', params);
  expect(await session.client.call('tasks.create', { ...params, workspace: committedUpload() }))
    .toMatchObject({ conversationId: params.conversationId, replayed: true });
  expect(conversationCount()).toBe(1);
});

it('compares a create request sent again with the whole request, and a refused one leaves the request its answer', async () => {
  const params = createParams();
  await session.client.call('tasks.create', params);
  const others = [
    { ...params, message: 'Prepare the monthly report.' },
    { ...params, workspace: { ...committedUpload(), manifestDigest: 'b'.repeat(64) } },
    { ...params, goal: { objective: ' ', goalId: 'goal-1' } },
  ];
  for (const other of others) {
    fixture.clock.advance(IDEMPOTENCY_TTL_MS + 1);
    await expect(session.client.call('tasks.create', other)).rejects.toMatchObject({ code: RpcErrorCode.requestConflict });
    expect(await session.client.call('tasks.create', params)).toMatchObject({ conversationId: params.conversationId, replayed: true });
  }
  expect(conversationCount()).toBe(1);
});

it('makes no second task under the id of a conversation, from the same computer or another one', async () => {
  const params = createParams();
  await session.client.call('tasks.create', params);
  await expect(session.client.call('tasks.create', { ...params, workspace: committedUpload(), clientRequestId: randomUUID() }))
    .rejects.toMatchObject({ code: RpcErrorCode.requestConflict });
  const other = await openFileSession(fixture.store, { router: session.router, name: 'other' });
  try {
    const { deviceId } = other.device;
    await expect(other.client.call('tasks.create', { ...params, workspace: committedUpload(deviceId), origin: { deviceId } }))
      .rejects.toMatchObject({ code: RpcErrorCode.requestConflict });
  } finally { await other.close(); }
  expect(conversationCount()).toBe(1);
});

it('keeps a create request with the computer that sent it while its task moves through another computer and back', async () => {
  const params = createParams();
  const { conversationId } = params;
  await session.client.call('tasks.create', params);
  const other = await openFileSession(fixture.store, { router: session.router, name: 'other' });
  try {
    const { deviceId } = other.device;
    // The other computer took the task and sent it back to the cloud with a folder of its own, as `handoff.toCloud` records it.
    const { uploadId } = committedUpload(deviceId);
    fixture.store.db.prepare('UPDATE uploads SET target_id = ? WHERE id = ?').run(conversationId, uploadId);
    fixture.store.db.prepare("UPDATE conversations SET origin_device_id = ?, workspace_kind = 'upload', workspace_id = ? WHERE id = ?")
      .run(deviceId, uploadId, conversationId);
    fixture.clock.advance(IDEMPOTENCY_TTL_MS + 1);
    expect(await session.client.call('tasks.create', params)).toMatchObject({ conversationId, replayed: true });
    // The same request id is the other computer's own request.
    const own = { ...params, ...newTaskIds(), workspace: committedUpload(deviceId), origin: { deviceId }, clientRequestId: params.clientRequestId };
    expect(await other.client.call('tasks.create', own)).toMatchObject({ conversationId: own.conversationId, replayed: false });
  } finally { await other.close(); }
  expect(await session.client.call('tasks.create', params)).toMatchObject({ conversationId, replayed: true });
});

it('refuses another request under the id of a create request, however late it comes', async () => {
  const params = createParams();
  await session.client.call('tasks.create', params);
  fixture.clock.advance(30 * IDEMPOTENCY_TTL_MS);
  await expect(session.client.call('conversations.delete', { id: params.conversationId, clientRequestId: params.clientRequestId }))
    .rejects.toMatchObject({ code: RpcErrorCode.requestConflict });
  expect(deleted).not.toHaveBeenCalled();
});

it('makes the task of a create request it refused for a team it did not have once a computer sends the team', async () => {
  const params = { ...createParams(), teamId: 'later' };
  await expect(session.client.call('tasks.create', params)).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
  syncTeams(fixture.store, device(), [{ id: 'later', name: 'Later', leader: 'lead', members: [], missingMembers: 0, requirePlanApproval: false }]);
  expect(await session.client.call('tasks.create', params)).toMatchObject({ conversationId: params.conversationId, replayed: false });
});

it('takes no uploaded folder that holds something else than the request says', async () => {
  const params = createParams();
  const workspace = { ...committedUpload(), manifestDigest: 'b'.repeat(64) };
  await expect(session.client.call('tasks.create', { ...params, workspace })).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
  expect(conversationCount()).toBe(0);
  expect(fixture.store.db.prepare('SELECT target_id FROM uploads WHERE id = ?').get(workspace.uploadId)).toEqual({ target_id: null });
});

it('tells the computer that sent a request what became of it, and nobody else', async () => {
  const params = createParams();
  const { conversationId } = params;
  const result = (requestId: string, asker = session) => asker.client.call('commands.result', { requestId });
  expect(await result(params.clientRequestId)).toEqual({ known: false });
  await session.client.call('tasks.create', params);
  expect(await result(params.clientRequestId)).toMatchObject({ known: true, kind: 'create', conversationId, seq: 1 });

  const missing = randomUUID();
  await expect(session.client.call('conversations.delete', { id: missing, clientRequestId: missing })).rejects.toMatchObject({ code: RpcErrorCode.notFound });
  expect(await result(missing)).toEqual({ known: true, kind: 'delete', conversationId: missing, seq: 1,
    refusal: { code: RpcErrorCode.notFound, message: expect.any(String) } });

  const other = await openFileSession(fixture.store, { router: session.router, name: 'other' });
  try {
    expect(await result(params.clientRequestId, other)).toEqual({ known: false });
  } finally { await other.close(); }
});
