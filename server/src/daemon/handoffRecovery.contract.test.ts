import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { methods, RpcErrorCode } from '@abu/protocol';
import toCloud from '../../../protocol/fixtures/v1/handoff.toCloud.request.json';
import mirrorChunk from '../../../protocol/fixtures/v1/conversations.mirror.chunk.request.json';
import { createEventLog } from '../link/events';
import { MethodRouter, oversizedMirrorReply } from '../link/session';
import { registerDevice, removeDevices } from '../store/devices';
import { testStore } from '../testing/fixtures';
import { newRequestId } from '../testing/linkFixture';
import { registerHandoffMethods } from './handoff';
import { registerMirrorMethods } from './mirrors';
import { registerRunMethods, RunService } from './runs';
import { openFileSession } from './testing/fileServer';
import { LocalEnvDriver } from './testing/localEnvDriver';
import { mirrorConversation } from '@/core/cloud/conversationMirror';
import { answerQuestion } from './waits';

const storageFault = vi.hoisted(() => ({ renameTarget: '' }));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, renameSync: (...args: Parameters<typeof fs.renameSync>) => {
    if (args[1] === storageFault.renameTarget) throw Object.assign(new Error('Storage is full'), { code: 'ENOSPC' });
    fs.renameSync(...args);
  } };
});

async function open() {
  const { store, clock, dispose } = testStore();
  const events = createEventLog(store);
  const router = new MethodRouter();
  const dir = store.dataDir;
  const service = await RunService.start({ store, events: () => events, cpus: 2, totalMemoryBytes: 4 * 1024 ** 3,
    settings: () => ({ revision: 1, settings: { language: 'en-US', activeModel: { providerId: 'p', modelId: 'm' } } }), deviceTools: () => [],
    envDriver: new LocalEnvDriver(dir, 0, () => {}), imageVersion: 'test', resourceDir: dir, workerPath: join(dir, 'worker.mjs'),
    egress: () => { throw new Error('Unexpected worker request'); } });
  const changes = vi.fn(async (): Promise<[]> => []);
  registerHandoffMethods(router, store, () => service, events, changes);
  registerRunMethods(router, () => service);
  registerMirrorMethods(router, store, events);
  const desk = await openFileSession(store, { router, events });
  const deviceId = desk.device.deviceId;
  const folder = join(dir, 'conversations', 'notes');
  mkdirSync(join(folder, 'runs'), { recursive: true });
  const db = store.db;
  db.prepare("INSERT INTO conversations(id,title,location,status,permission_mode,origin_device_id,created_at,updated_at) VALUES('notes','Notes','cloud','finished','standard',?,1,2)").run(deviceId);
  const input = { id: 'second', text: 'Second note', timestamp: 2 };
  function queueQuestion() {
    db.exec("INSERT INTO runs(id,conversation_id,source,state,waiting_for,started_at) VALUES('run','notes','user','waiting','question',1)");
    db.prepare("INSERT INTO questions(id,run_id,conversation_id,tool_use_id,prompt,revision,state,created_at) VALUES('q','run','notes','ask',?,0,'pending',1)")
      .run(JSON.stringify({ payload: { questions: [{ header: 'Notes', question: 'Where should the report go?' }] } }));
    service.queueHandoffInputs('notes', [input], 'Continue');
  }
  async function prepareQuestion() {
    queueQuestion();
    const ready = Promise.withResolvers<void>();
    const off = events.listen(e => { if (e.type === 'handoff.pendingChanged') ready.resolve(); });
    const requestId = newRequestId();
    try {
      await desk.client.call('handoff.toDevice.request', { conversationId: 'notes', deviceId, clientRequestId: requestId });
      await ready.promise;
      return requestId;
    } finally { off(); }
  }
  return { desk, db, deviceId, folder, service, store, clock, input, prepareQuestion, queueQuestion, changes,
    complete: (requestId: string) => desk.client.call('handoff.toDevice.complete', { conversationId: 'notes', requestId, clientRequestId: newRequestId() }),
    close: async () => { await desk.close(); await service.halt(); dispose(); } };
}

let f: Awaited<ReturnType<typeof open>>;
beforeEach(async () => { vi.useFakeTimers(); vi.setSystemTime(1800000000000); f = await open(); });
afterEach(async () => { storageFault.renameTarget = ''; await f.close(); vi.useRealTimers(); });

it('settles a missing request permanently and records a rejected transfer', async () => {
  const client = f.desk.client;
  const params = methods['handoff.toCloud'].params.parse(toCloud.params);
  const requestId = newRequestId();
  expect(await client.call('handoff.settle', { requestId })).toEqual({ state: 'abandoned' });
  await expect(client.call('handoff.toCloud', { ...params, uploadId: undefined, clientRequestId: requestId, origin: { deviceId: f.deviceId } }))
    .rejects.toMatchObject({ code: RpcErrorCode.alreadyHandled });
  expect(f.db.prepare('SELECT id FROM conversations WHERE id=?').get(params.conversationId)).toBeUndefined();
  expect(await client.call('handoff.settle', { requestId })).toEqual({ state: 'abandoned' });
  const rejected = newRequestId();
  await expect(client.call('handoff.toCloud', { ...params, clientRequestId: rejected, locationRevision: 99 })).rejects.toMatchObject({ code: RpcErrorCode.alreadyHandled });
  expect(await client.call('handoff.settle', { requestId: rejected })).toEqual({ state: 'rejected' });
  f.clock.advance(25 * 60 * 60_000);
  expect(await client.call('handoff.settle', { requestId })).toEqual({ state: 'abandoned' });
});

it('cancels a ready transfer before returning its queued inputs', async () => {
  const requestId = await f.prepareQuestion();
  expect(await f.desk.client.call('tasks.stop', { conversationId: 'notes', clientRequestId: newRequestId() })).toMatchObject({ queuedInputs: [f.input] });
  expect(await f.complete(requestId)).toEqual({ state: 'cancelled' });
  expect(f.db.prepare('SELECT count(*) AS n FROM handoff_packages').get()).toEqual({ n: 0 });
});

it('cancels a preparing transfer before its package can be published', async () => {
  f.queueQuestion();
  const started = Promise.withResolvers<void>();
  const scanned = Promise.withResolvers<[]>();
  f.changes.mockImplementationOnce(() => { started.resolve(); return scanned.promise; });
  const requestId = newRequestId();
  try {
    await f.desk.client.call('handoff.toDevice.request', { conversationId: 'notes', deviceId: f.deviceId, clientRequestId: requestId });
    await started.promise;
    expect(await f.desk.client.call('tasks.stop', { conversationId: 'notes', clientRequestId: newRequestId() })).toMatchObject({ queuedInputs: [f.input] });
    scanned.resolve([]);
    expect(await f.complete(requestId)).toEqual({ state: 'cancelled' });
    expect(await f.desk.client.call('handoff.pending', {})).toEqual({ items: [], nextAfter: null });
  } finally { scanned.resolve([]); }
});

it('returns the unstarted run before the remaining queue', async () => {
  writeFileSync(join(f.folder, 'runs', 'first.json'), JSON.stringify({ message: 'First note', hidden: false }));
  f.db.exec("INSERT INTO runs(id,conversation_id,source,state) VALUES('first','notes','handoff','queued')");
  f.db.exec("INSERT INTO run_queue(run_id,enqueued_seq,enqueued_at) VALUES('first',1,1)");
  f.service.queueHandoffInputs('notes', [f.input], 'Continue');
  expect(f.service.stopConversation('notes')).toEqual([{ id: 'first', text: 'First note', timestamp: 1 }, f.input]);
});

it.each(['ledger rename', 'SQLite cursor'])('restores the cloud run and question when the final %s fails', async operation => {
  const ledger = join(f.folder, 'messages.jsonl');
  const original = JSON.stringify({ id: 'original', role: 'user', timestamp: 1, content: 'Prepare a report' }) + '\n';
  writeFileSync(ledger, original);
  const requestId = await f.prepareQuestion();
  if (operation === 'ledger rename') storageFault.renameTarget = ledger;
  else {
    f.db.function('disk_full', () => { throw Object.assign(new Error('Storage is full'), { code: 'SQLITE_FULL' }); });
    f.db.exec('CREATE TEMP TRIGGER full_mirror BEFORE INSERT ON conversation_mirrors BEGIN SELECT disk_full(); END');
  }
  await expect(f.complete(requestId)).rejects.toMatchObject({ code: RpcErrorCode.diskFull });
  expect(readFileSync(ledger, 'utf8')).toBe(original);
  expect(f.db.prepare('SELECT state,waiting_for FROM runs').get()).toEqual({ state: 'waiting', waiting_for: 'question' });
  expect(f.db.prepare('SELECT state FROM questions').get()?.state).toBe('pending');
  expect(f.service.pendingHandoffInputs('notes')).toEqual([f.input]);
  expect(f.db.prepare('SELECT count(*) AS n FROM handoff_packages').get()).toEqual({ n: 0 });
  expect(answerQuestion(f.store, { questionId: 'q', revision: 0, answer: 'Inbox', deviceId: f.deviceId })).toEqual({ runId: 'run', conversationId: 'notes' });
});

it('keeps simultaneous copy snapshots independent and expires inactive readers', async () => {
  const read = (offset: number, snapshotId?: string) => f.desk.client.call('handoff.readCopy',
    snapshotId ? { conversationId: 'notes', offset, snapshotId } : { conversationId: 'notes', offset: 0 });
  const path = join(f.folder, 'messages.jsonl');
  writeFileSync(path, JSON.stringify({ id: 'one', timestamp: 1, role: 'user', content: 'A'.repeat(9 * 1024 ** 2) }) + '\n');
  const first = await read(0);
  appendFileSync(path, JSON.stringify({ id: 'two', timestamp: 2, role: 'user', content: 'Updated' }) + '\n');
  const second = await read(0);
  expect(first.snapshotId).toBeTruthy();
  expect(second.snapshotId).not.toBe(first.snapshotId);
  const last = await read(first.nextOffset!, first.snapshotId);
  const copy = JSON.parse(Buffer.concat([first, last].map(c => Buffer.from(c.data, 'base64'))).toString());
  expect(copy['messages.jsonl'].trimEnd().split('\n')).toHaveLength(1);
  await expect(read(first.nextOffset!, first.snapshotId)).rejects.toMatchObject({ code: RpcErrorCode.notFound });
  f.clock.advance(300_000);
  await expect(read(second.nextOffset!, second.snapshotId)).rejects.toMatchObject({ code: RpcErrorCode.notFound });
});

it('removes unfinished mirror chunks when a device is removed and paired again', async () => {
  await f.desk.client.call('conversations.mirror.chunk', { ...mirrorChunk.params, conversationId: 'notes' });
  removeDevices(f.store, [f.deviceId]);
  expect(f.db.prepare('SELECT count(*) AS n FROM mirror_chunks').get()).toEqual({ n: 0 });
  const { name, publicKey, type, protocolVersion } = f.desk.device;
  expect(registerDevice(f.store, { name, publicKey, type, protocolVersion, appVersion: '1' }).deviceId).not.toBe(f.deviceId);
});

it('continues a large mirror after the same device synchronizes another conversation', async () => {
  const make = (id: string, content: string) => ({ id, index: { version: 1, entries: { [id]: { id, title: id, createdAt: 1800000000001, updatedAt: 1800000000001 } } },
    checkpoint: null, lines: [{ role: 'user' as const, id: 'm', timestamp: 1, content }] });
  const call = f.desk.client.call.bind(f.desk.client);
  await mirrorConversation(async (method, params) => {
    const ack = await call(method, params);
    if (method === 'conversations.mirror.chunk' && params && 'offset' in params && params.offset === 0) {
      await mirrorConversation(call, make('small', 'B'), { connectedAt: 0 });
    }
    return ack;
  }, make('large', 'A'.repeat(9 * 1024 ** 2)), { connectedAt: 0 });
  expect(f.db.prepare('SELECT received_lines FROM conversation_mirrors').all()).toEqual([{ received_lines: 1 }, { received_lines: 1 }]);
});

it('checks the complete mirror request byte length before decoding its parameters', () => {
  const line = JSON.stringify({ ...mirrorChunk, id: '报告' });
  const exact = line + ' '.repeat(8 * 1024 ** 2 - Buffer.byteLength(line) - 1);
  expect(oversizedMirrorReply(exact)).toBeUndefined();
  expect(JSON.parse(oversizedMirrorReply(exact + ' ')!)).toMatchObject({ id: '报告', error: { code: RpcErrorCode.invalidParams } });
});
