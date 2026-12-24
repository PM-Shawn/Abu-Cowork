import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { methods, RpcErrorCode } from '@abu/protocol';
import abandonRequest from '../../../protocol/fixtures/v1/tasks.abandonCreate.request.json';
import abandonResponse from '../../../protocol/fixtures/v1/tasks.abandonCreate.response.json';
import createRequest from '../../../protocol/fixtures/v1/tasks.create.request.json';
import { IDEMPOTENCY_TTL_MS } from '../link/idempotency';
import { MethodRouter } from '../link/session';
import { testStore } from '../testing/fixtures';
import { openFileSession, type FileSession } from './testing/fileServer';
import type { RunService } from './runs';
import { registerStorageMethods } from './storage';
import { syncTeams } from './teams';
import { createTasks, registerTaskMethods } from './workspaces';

let fixture: ReturnType<typeof testStore>;
let session: FileSession;
let deleted: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  fixture = testStore();
  const router = new MethodRouter();
  const runs = { enqueue: () => 'run-1', queuePositionAfterCommit: () => undefined } as unknown as RunService;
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
/** A committed upload of this computer that no task uses yet. */
function committedUpload(): string {
  const id = randomUUID();
  fixture.store.db.prepare(`INSERT INTO uploads (id, client_request_id, device_id, purpose, state, total_bytes, created_at, committed_at, last_active_at)
    VALUES (?, ?, ?, 'task', 'committed', 0, 1, 1, 1)`).run(id, randomUUID(), device());
  return id;
}
const createParams = (uploadId: string, clientRequestId: string = randomUUID()) => methods['tasks.create'].params.parse({
  ...createRequest.params, workspace: { kind: 'upload', uploadId }, origin: { deviceId: device() }, clientRequestId,
});
const conversation = (id: string) => fixture.store.db.prepare('SELECT deleted_at FROM conversations WHERE id = ?').get(id) as
  { deleted_at: number | null } | undefined;

it('answers the fixture of tasks.abandonCreate, again the same when it is said again', async () => {
  const params = { ...abandonRequest.params, clientRequestId: randomUUID() };
  expect(methods['tasks.abandonCreate'].params.parse(abandonRequest.params)).toEqual(abandonRequest.params);
  expect(await session.client.call('tasks.abandonCreate', params)).toEqual(abandonResponse.result);
  expect(await session.client.call('tasks.abandonCreate', { ...params, clientRequestId: randomUUID() })).toEqual(abandonResponse.result);
});

it('refuses a create request that arrives after the computer abandoned it, and creates no task', async () => {
  const uploadId = committedUpload();
  const params = createParams(uploadId);
  await session.client.call('tasks.abandonCreate', { createRequestId: params.clientRequestId, clientRequestId: randomUUID() });
  await expect(session.client.call('tasks.create', params)).rejects.toMatchObject({ code: RpcErrorCode.createAbandoned });
  expect(fixture.store.db.prepare('SELECT COUNT(*) AS count FROM conversations').get()).toEqual({ count: 0 });
  expect(fixture.store.db.prepare('SELECT target_id FROM uploads WHERE id = ?').get(uploadId)).toEqual({ target_id: null });
});

it('deletes the task an abandoned create request made, and refuses the request sent again within its receipt', async () => {
  const params = createParams(committedUpload());
  const { conversationId } = await session.client.call('tasks.create', params);
  await session.client.call('tasks.abandonCreate', { createRequestId: params.clientRequestId, clientRequestId: randomUUID() });
  expect(conversation(conversationId)?.deleted_at).toBe(fixture.clock());
  expect(deleted).toHaveBeenCalledWith(conversationId, device());
  await expect(session.client.call('tasks.create', params)).rejects.toMatchObject({ code: RpcErrorCode.createAbandoned });
  // Said again, it deletes nothing more.
  await session.client.call('tasks.abandonCreate', { createRequestId: params.clientRequestId, clientRequestId: randomUUID() });
  expect(deleted).toHaveBeenCalledTimes(1);
});

it('abandons only the create requests of the computer that sent them', async () => {
  const params = createParams(committedUpload());
  const { conversationId } = await session.client.call('tasks.create', params);
  const other = await openFileSession(fixture.store, { router: session.router, name: 'other' });
  try {
    await other.client.call('tasks.abandonCreate', { createRequestId: params.clientRequestId, clientRequestId: randomUUID() });
  } finally { await other.close(); }
  expect(conversation(conversationId)?.deleted_at).toBeNull();
  expect(await session.client.call('tasks.create', params)).toEqual({ conversationId });
});

it('refuses tasks.abandonCreate from a device that is no computer', async () => {
  const phone = await openFileSession(fixture.store, { router: session.router, name: 'phone', type: 'mobile' });
  try {
    await expect(phone.client.call('tasks.abandonCreate', { createRequestId: randomUUID(), clientRequestId: randomUUID() }))
      .rejects.toMatchObject({ code: RpcErrorCode.invalidRequest });
  } finally { await phone.close(); }
});

it('answers a create request sent again after its receipt expired with the task it made, for the computer that sent it', async () => {
  const uploadId = committedUpload();
  const params = createParams(uploadId);
  const { conversationId } = await session.client.call('tasks.create', params);
  fixture.clock.advance(IDEMPOTENCY_TTL_MS + 1);
  expect(await session.client.call('tasks.create', params)).toEqual({ conversationId });
  expect(fixture.store.db.prepare('SELECT COUNT(*) AS count FROM conversations').get()).toEqual({ count: 1 });
  // The same request id naming another upload is another request.
  await expect(session.client.call('tasks.create', { ...createParams(committedUpload(), params.clientRequestId) }))
    .rejects.toMatchObject({ code: RpcErrorCode.requestConflict });
  // After its receipt expired too, an abandon of the request deletes the task it made.
  fixture.clock.advance(IDEMPOTENCY_TTL_MS + 1);
  await session.client.call('tasks.abandonCreate', { createRequestId: params.clientRequestId, clientRequestId: randomUUID() });
  expect(conversation(conversationId)?.deleted_at).not.toBeNull();
});

it('compares a create request sent again after its receipt expired with the whole request, and a refused one leaves the request its answer', async () => {
  const params = createParams(committedUpload());
  const { conversationId } = await session.client.call('tasks.create', params);
  fixture.clock.advance(IDEMPOTENCY_TTL_MS + 1);
  // The same folder with another message is another request.
  await expect(session.client.call('tasks.create', { ...params, message: 'Prepare the monthly report.' }))
    .rejects.toMatchObject({ code: RpcErrorCode.requestConflict });
  await expect(session.client.call('tasks.create', createParams(committedUpload(), params.clientRequestId)))
    .rejects.toMatchObject({ code: RpcErrorCode.requestConflict });
  expect(await session.client.call('tasks.create', params)).toEqual({ conversationId });
  expect(fixture.store.db.prepare('SELECT COUNT(*) AS count FROM conversations').get()).toEqual({ count: 1 });
});

it('refuses a create request with a blank goal or another sender under the id of a task it made, and answers the right request at once', async () => {
  const params = createParams(committedUpload());
  const { conversationId } = await session.client.call('tasks.create', params);
  for (const wrong of [{ ...params, goal: { objective: ' ' } }, { ...params, origin: { deviceId: randomUUID() } }]) {
    fixture.clock.advance(IDEMPOTENCY_TTL_MS + 1);
    await expect(session.client.call('tasks.create', wrong)).rejects.toMatchObject({ code: RpcErrorCode.requestConflict });
    expect(await session.client.call('tasks.create', params)).toEqual({ conversationId });
  }
  expect(fixture.store.db.prepare('SELECT COUNT(*) AS count FROM conversations').get()).toEqual({ count: 1 });
});

it('keeps a create request with the computer that sent it while its task moves through another computer and back', async () => {
  const params = createParams(committedUpload());
  const { conversationId } = await session.client.call('tasks.create', params);
  const other = await openFileSession(fixture.store, { router: session.router, name: 'other' });
  try {
    // The other computer took the task and sent it back to the cloud with a folder of its own, as `handoff.toCloud` records it.
    const folder = randomUUID();
    fixture.store.db.prepare(`INSERT INTO uploads (id, client_request_id, device_id, purpose, state, target_id, total_bytes, created_at, committed_at, last_active_at)
      VALUES (?, ?, ?, 'task', 'committed', ?, 0, 1, 1, 1)`).run(folder, randomUUID(), other.device.deviceId, conversationId);
    fixture.store.db.prepare("UPDATE conversations SET origin_device_id = ?, workspace_kind = 'upload', workspace_id = ? WHERE id = ?")
      .run(other.device.deviceId, folder, conversationId);
    fixture.clock.advance(IDEMPOTENCY_TTL_MS + 1);
    expect(await session.client.call('tasks.create', params)).toEqual({ conversationId });
    // The same request id is the other computer's own request.
    const otherUpload = randomUUID();
    fixture.store.db.prepare(`INSERT INTO uploads (id, client_request_id, device_id, purpose, state, total_bytes, created_at, committed_at, last_active_at)
      VALUES (?, ?, ?, 'task', 'committed', 0, 1, 1, 1)`).run(otherUpload, randomUUID(), other.device.deviceId);
    const ownParams = { ...params, workspace: { kind: 'upload' as const, uploadId: otherUpload }, origin: { deviceId: other.device.deviceId } };
    const own = await other.client.call('tasks.create', ownParams);
    expect(own.conversationId).not.toBe(conversationId);
    await other.client.call('tasks.abandonCreate', { createRequestId: params.clientRequestId, clientRequestId: randomUUID() });
    expect(conversation(own.conversationId)?.deleted_at).not.toBeNull();
    expect(conversation(conversationId)?.deleted_at).toBeNull();
  } finally { await other.close(); }
  await session.client.call('tasks.abandonCreate', { createRequestId: params.clientRequestId, clientRequestId: randomUUID() });
  expect(conversation(conversationId)?.deleted_at).not.toBeNull();
});

it('refuses another request under the id of a create request, however late it comes', async () => {
  const params = createParams(committedUpload());
  const { conversationId } = await session.client.call('tasks.create', params);
  fixture.clock.advance(30 * IDEMPOTENCY_TTL_MS);
  await expect(session.client.call('conversations.delete', { id: conversationId, clientRequestId: params.clientRequestId }))
    .rejects.toMatchObject({ code: RpcErrorCode.requestConflict });
  expect(deleted).not.toHaveBeenCalled();
});

it('makes the task of a create request it refused for a team it did not have once a computer sends the team', async () => {
  const params = { ...createParams(committedUpload()), teamId: 'later' };
  await expect(session.client.call('tasks.create', params)).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
  syncTeams(fixture.store, device(), [{ id: 'later', name: 'Later', leader: 'lead', members: [], missingMembers: 0, requirePlanApproval: false }]);
  expect(await session.client.call('tasks.create', params)).toEqual({ conversationId: expect.any(String) });
});

it('answers a create request a server took before it recorded commands with the task it made', async () => {
  const params = createParams(committedUpload());
  const { conversationId } = await session.client.call('tasks.create', params);
  fixture.store.db.exec('DELETE FROM commands; DELETE FROM conversation_heads');
  expect(await session.client.call('tasks.create', params)).toEqual({ conversationId });
  expect(fixture.store.db.prepare('SELECT conversation_id,seq,kind FROM commands').all()).toEqual([{ conversation_id: conversationId, seq: 1, kind: 'create' }]);
  expect(fixture.store.db.prepare('SELECT COUNT(*) AS count FROM conversations').get()).toEqual({ count: 1 });
});

it('tells the computer that sent a request what became of it, and nobody else', async () => {
  const params = createParams(committedUpload());
  const result = (requestId: string, asker = session) => asker.client.call('commands.result', { requestId });
  expect(await result(params.clientRequestId)).toEqual({ known: false });
  const { conversationId } = await session.client.call('tasks.create', params);
  expect(await result(params.clientRequestId)).toEqual({ known: true, kind: 'create', conversationId, seq: 1, result: { conversationId } });

  const missing = randomUUID();
  await expect(session.client.call('conversations.delete', { id: missing, clientRequestId: missing })).rejects.toMatchObject({ code: RpcErrorCode.notFound });
  expect(await result(missing)).toEqual({ known: true, kind: 'delete', conversationId: missing, seq: 1,
    refusal: { code: RpcErrorCode.notFound, message: expect.any(String) } });

  const other = await openFileSession(fixture.store, { router: session.router, name: 'other' });
  try {
    expect(await result(params.clientRequestId, other)).toEqual({ known: false });
  } finally { await other.close(); }
});
