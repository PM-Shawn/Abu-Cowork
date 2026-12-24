import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import initSql from '../../migrations/0001_init.sql?raw';
import automationsSql from '../../migrations/0002_automations.sql?raw';
import remindedAtSql from '../../migrations/0003_external_ops_reminded_at.sql?raw';
import cloudTransfersSql from '../../migrations/0004_cloud_transfers.sql?raw';
import handoffStorageSql from '../../migrations/0005_handoff_storage.sql?raw';
import { methods, RpcErrorCode } from '@abu/protocol';
import toCloud from '../../../protocol/fixtures/v1/handoff.toCloud.request.json';
import mirrorChunk from '../../../protocol/fixtures/v1/conversations.mirror.chunk.request.json';
import { createEventLog } from '../link/events';
import { CloseCode, MethodRouter, oversizedMirrorReply, SessionRegistry } from '../link/session';
import { StorageFailure } from '../store/store';
import { pruneRequestResults } from '../link/idempotency';
import { registerDevice, removeDevices } from '../store/devices';
import { DATA_EPOCH_SQL, getSetting, setSetting } from '../store/settings';
import { openStore } from '../store/store';
import { manualClock, testDir, testStore } from '../testing/fixtures';
import { newRequestId } from '../testing/linkFixture';
import { registerHandoffMethods, revokeAllHandoffs } from './handoff';
import { applyFileOps, renameAfterCommit } from './fileOps';
import { addInput, returnOffered, takeInput } from './inputs';
import { registerMirrorMethods } from './mirrors';
import { localSpaceMeter, registerStorageMethods } from './storage';
import { registerRunMethods, RunService, startedRunService } from './runs';
import { createTasks, registerTaskMethods } from './workspaces';
import { openFileSession } from './testing/fileServer';
import { LocalConnectorDriver, LocalEnvDriver } from './testing/localEnvDriver';
import { mirrorConversation } from '@/core/cloud/conversationMirror';
import { projectLedger } from '@/core/session/ledgerReader';
import { syncTeams } from './teams';
import { answerQuestion } from './waits';

const storageFault = vi.hoisted(() => ({ renameTarget: '' }));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, renameSync: (...args: Parameters<typeof fs.renameSync>) => {
    if (args[1] === storageFault.renameTarget) throw Object.assign(new Error('Storage is full'), { code: 'ENOSPC' });
    fs.renameSync(...args);
  } };
});

const DAY = 24 * 60 * 60_000;

async function open() {
  const { store, clock, dispose } = testStore();
  const events = createEventLog(store);
  const router = new MethodRouter();
  const dir = store.dataDir;
  const driver = new LocalEnvDriver(dir);
  // Whether a computer has synced its run settings to the server.
  const sync = { ready: true };
  const service = await RunService.start({ store, events: () => events, cpus: 2, totalMemoryBytes: 4 * 1024 ** 3,
    settings: () => sync.ready ? { revision: 1, settings: { language: 'en-US', permissionMode: 'standard', activeModel: { providerId: 'p', modelId: 'm' } } } : undefined,
    deviceTools: () => [],
    connectors: () => [], connectorDriver: async () => new LocalConnectorDriver(join(dir, 'connector-environments')),
    envDriver: driver, imageVersion: 'test', resourceDir: dir, workerPath: join(dir, 'worker.mjs'),
    egress: () => { throw new Error('Unexpected worker request'); } });
  const changes = vi.fn(async (): Promise<[]> => []);
  registerHandoffMethods(router, store, () => service, events, changes);
  registerRunMethods(router, () => service);
  registerMirrorMethods(router, store, events);
  registerTaskMethods(router, createTasks(store, () => service));
  // A delete has its conversation cleaned at once, as the daemon's storage monitor does.
  const sweep: () => Promise<unknown> = registerStorageMethods(router, store, service, driver, localSpaceMeter(dir), () => {
    void sweep();
    return true;
  }, events.viewers);
  const registry = new SessionRegistry();
  const desk = await openFileSession(store, { router, events, registry });
  const dispatch = (method: string, params: unknown) => {
    const finish = registry.beginActivity();
    return registry.sessions()[0]['handleLine'](JSON.stringify({ jsonrpc: '2.0', id: 74, method, dataEpoch: desk.client.hello!.dataEpoch, params }), finish).finally(finish);
  };
  const deviceId = desk.device.deviceId;
  const folder = join(dir, 'conversations', 'notes');
  mkdirSync(join(folder, 'runs'), { recursive: true });
  const db = store.db;
  db.prepare(`INSERT INTO conversations(id,title,location,location_epoch,status,permission_mode,origin_device_id,created_at,updated_at)
    VALUES('notes','Notes','cloud',${DATA_EPOCH_SQL},'finished','standard',?,1,2)`).run(deviceId);
  const input = { id: 'second', text: 'Second note', timestamp: 2 };
  function queueQuestion() {
    db.exec("INSERT INTO runs(id,conversation_id,source,state,waiting_for,started_at) VALUES('run','notes','user','waiting','question',1)");
    db.prepare("INSERT INTO questions(id,run_id,conversation_id,tool_use_id,prompt,revision,state,created_at) VALUES('q','run','notes','ask',?,0,'pending',1)")
      .run(JSON.stringify({ payload: { questions: [{ header: 'Notes', question: 'Where should the report go?' }] } }));
    service.queueHandoffInputs('notes', [input], 'Continue');
  }
  async function requestReady(requestId: string, locationRevision = 0) {
    const ready = Promise.withResolvers<void>();
    const off = events.listen(e => { if (e.type === 'handoff.pendingChanged') ready.resolve(); });
    try {
      await desk.client.call('handoff.toDevice.request', { conversationId: 'notes', deviceId, locationRevision, clientRequestId: requestId });
      await ready.promise;
      return requestId;
    } finally { off(); }
  }
  async function prepareQuestion() {
    queueQuestion();
    return requestReady(newRequestId());
  }
  /** Runs `request` and waits for the move back it asks for to be ready. */
  async function ready(request: () => Promise<unknown>) {
    const event = Promise.withResolvers<void>();
    const off = events.listen(e => { if (e.type === 'handoff.pendingChanged') event.resolve(); });
    try { await request(); await event.promise; } finally { off(); }
  }
  const computers = [desk];
  /** Another computer connected to this server. */
  async function addComputer(name: string) {
    const computer = await openFileSession(store, { router, events, name });
    computers.push(computer);
    return computer;
  }
  /** A backup of where the conversations are now: restoring it puts them back under a new data number, and the computers connect again. */
  function backup() {
    const rows = db.prepare('SELECT id,location,device_id FROM conversations').all();
    return async () => {
      for (const row of rows) db.prepare('UPDATE conversations SET location=?,device_id=? WHERE id=?').run(row.location, row.device_id, row.id);
      setSetting(store, 'dataEpoch', randomUUID());
      for (const computer of computers) await computer.reconnect();
    };
  }
  return { desk, addComputer, db, deviceId, folder, service, store, clock, events, router, input, prepareQuestion, queueQuestion, requestReady, ready, backup, changes, sweep,
    dispatch, sync,
    cancel: (requestId: string) => desk.client.call('handoff.cancel', { conversationId: 'notes', requestId, clientRequestId: newRequestId() }),
    complete: (requestId: string) => desk.client.call('handoff.toDevice.complete', { conversationId: 'notes', requestId, clientRequestId: newRequestId() }),
    close: async () => { await desk.close(); await service.halt(); dispose(); } };
}

let f: Awaited<ReturnType<typeof open>>;
beforeEach(async () => { vi.useFakeTimers(); vi.setSystemTime(1800000000000); f = await open(); });
afterEach(async () => { storageFault.renameTarget = ''; await f.close(); vi.useRealTimers(); });

it.each(['preparing', 'staged'])('resumes a %s transfer at startup without a pending query', async state => {
  const request = await f.prepareQuestion();
  // The server stopped before the package was ready.
  f.db.prepare("UPDATE settings SET value=? WHERE key='handoff:ready:notes'").run(state);
  returnOffered(f.store, 'notes', [{ messageId: f.input.id, state: 'queued', position: 1 }]);
  f.db.exec("UPDATE conversation_heads SET package_version=NULL WHERE conversation_id='notes'");
  if (state === 'preparing') f.db.exec("DELETE FROM handoff_packages WHERE conversation_id='notes'");
  f.changes.mockClear();
  const resume = registerHandoffMethods(new MethodRouter(), f.store, () => f.service, f.events, f.changes);
  const ready = Promise.withResolvers<void>();
  const off = f.events.listen(event => { if (event.type === 'handoff.pendingChanged') ready.resolve(); });
  try {
    resume();
    await ready.promise;
    expect(f.db.prepare("SELECT value FROM settings WHERE key='handoff:ready:notes'").get()).toEqual({ value: 'ready' });
    expect(f.changes).toHaveBeenCalledTimes(state === 'staged' ? 0 : 1);
    expect(await f.cancel(request)).toEqual({ ok: true });
  } finally { off(); }
});

it('settles a missing request permanently and records a rejected transfer', async () => {
  const client = f.desk.client;
  const params = methods['handoff.toCloud'].params.parse(toCloud.params);
  const requestId = newRequestId();
  const settle = (request: string) => client.call('handoff.settle', { conversationId: params.conversationId, locationRevision: params.locationRevision, requestId: request });
  expect(await settle(requestId)).toEqual({ state: 'abandoned' });
  expect(f.db.prepare('SELECT state,conversation_id FROM handoff_receipts WHERE request_id=?').get(requestId))
    .toEqual({ state: 'abandoned', conversation_id: params.conversationId });
  await expect(client.call('handoff.toCloud', { ...params, uploadId: undefined, clientRequestId: requestId, origin: { deviceId: f.deviceId } }))
    .rejects.toMatchObject({ code: RpcErrorCode.alreadyHandled });
  expect(f.db.prepare('SELECT id FROM conversations WHERE id=?').get(params.conversationId)).toBeUndefined();
  expect(await settle(requestId)).toEqual({ state: 'abandoned' });
  const rejected = newRequestId();
  await expect(client.call('handoff.toCloud', { ...params, clientRequestId: rejected, locationRevision: 99 })).rejects.toMatchObject({ code: RpcErrorCode.alreadyHandled });
  expect(await settle(rejected)).toEqual({ state: 'rejected' });
  f.clock.advance(25 * 60 * 60_000);
  expect(await settle(requestId)).toEqual({ state: 'abandoned' });
  // The periodic cleanup removes the receipts after 7 days; a refused transfer stays refused.
  f.clock.advance(7 * 24 * 60 * 60_000);
  pruneRequestResults(f.store);
  expect(f.db.prepare('SELECT count(*) AS n FROM handoff_receipts').get()).toEqual({ n: 0 });
  await expect(client.call('handoff.toCloud', { ...params, uploadId: undefined, clientRequestId: requestId, origin: { deviceId: f.deviceId } }))
    .rejects.toMatchObject({ code: RpcErrorCode.alreadyHandled });
  const transfer = newRequestId();
  expect(await client.call('handoff.toCloud', { ...params, uploadId: undefined, clientRequestId: transfer, origin: { deviceId: f.deviceId } }))
    .toEqual({ ok: true });
  expect(await settle(transfer)).toEqual({ state: 'accepted' });
});

it('takes a conversation with its team, gives the team back with it, and refuses a team it does not have', async () => {
  const params = methods['handoff.toCloud'].params.parse(toCloud.params);
  const { conversationId: id, package: packet } = params;
  const entry = { ...toCloud.params.package.files['index.json'].entries['conversation-2'], teamId: 'reports' };
  const move = () => f.desk.client.call('handoff.toCloud', {
    ...params, uploadId: undefined, clientRequestId: newRequestId(), origin: { deviceId: f.deviceId },
    package: { ...packet, goal: null, queuedInputs: undefined, files: { ...packet.files, 'index.json': { version: 1, entries: { [id]: entry } } } },
  });
  await expect(move()).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
  expect(f.db.prepare('SELECT id FROM conversations WHERE id = ?').get(id)).toBeUndefined();

  syncTeams(f.store, f.deviceId, [{ id: 'reports', name: 'Reports', leader: 'lead', members: [], missingMembers: 0, requirePlanApproval: false }]);
  expect(await move()).toEqual({ ok: true });
  expect(f.db.prepare('SELECT team_id FROM conversations WHERE id = ?').get(id)).toEqual({ team_id: 'reports' });
  const copied = async () => {
    const { data } = await f.desk.client.call('handoff.readCopy', { conversationId: id, offset: 0 });
    return JSON.parse(Buffer.from(data, 'base64').toString()) as { 'index.json': { entries: Record<string, { teamId?: string }> } };
  };
  expect((await copied())['index.json'].entries[id].teamId).toBe('reports');
  f.db.prepare('UPDATE conversations SET team_id = NULL WHERE id = ?').run(id);
  expect((await copied())['index.json'].entries[id]).not.toHaveProperty('teamId');
});

it('takes no folder the computer gave up into a conversation it sends to the cloud', async () => {
  const params = methods['handoff.toCloud'].params.parse(toCloud.params);
  const uploadId = randomUUID();
  const beginRequestId = randomUUID();
  // Given up while a backup ran: the folder and its record stay until the sweep after the backup.
  f.db.prepare(`INSERT INTO uploads (id, client_request_id, device_id, purpose, state, total_bytes, created_at, committed_at, last_active_at)
    VALUES (?, ?, ?, 'task', 'committed', 0, 1, 1, 1)`).run(uploadId, beginRequestId, f.deviceId);
  f.db.prepare('INSERT INTO abandoned_uploads (device_id, upload_id, abandoned_at) VALUES (?, ?, ?)').run(f.deviceId, uploadId, f.clock());
  await expect(f.desk.client.call('handoff.toCloud', { ...params, uploadId, clientRequestId: newRequestId(), origin: { deviceId: f.deviceId } }))
    .rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
  expect(f.db.prepare('SELECT target_id FROM uploads WHERE id = ?').get(uploadId)).toEqual({ target_id: null });
  expect(f.db.prepare('SELECT id FROM conversations WHERE id = ?').get(params.conversationId)).toBeUndefined();
});

it('settles a transfer to the cloud whose receipt passed 7 days by where its conversation is', async () => {
  const client = f.desk.client;
  const params = methods['handoff.toCloud'].params.parse(toCloud.params);
  const id = params.conversationId;
  const requestId = newRequestId();
  const settle = () => client.call('handoff.settle', { conversationId: id, locationRevision: params.locationRevision, requestId });
  expect(await client.call('handoff.toCloud', { ...params, uploadId: undefined, clientRequestId: requestId, origin: { deviceId: f.deviceId } })).toEqual({ ok: true });
  expect(await settle()).toEqual({ state: 'accepted' });
  f.clock.advance(7 * DAY);
  pruneRequestResults(f.store);
  expect(f.db.prepare('SELECT count(*) AS n FROM handoff_receipts').get()).toEqual({ n: 0 });
  // The conversation is in the cloud: the computer keeps reading its copy there.
  expect(await settle()).toEqual({ state: 'accepted' });
  expect(f.db.prepare('SELECT count(*) AS n FROM handoff_receipts').get()).toEqual({ n: 0 });
  expect(f.db.prepare('SELECT location FROM conversations WHERE id=?').get(id)).toEqual({ location: 'cloud' });
  // A transfer from the conversation's current location revision never arrived: the cloud holds it from an earlier one.
  const unsent = newRequestId();
  expect(await client.call('handoff.settle', { conversationId: id, locationRevision: params.locationRevision + 1, requestId: unsent }))
    .toEqual({ state: 'abandoned' });
  // Once the conversation is back on the computer (a restored server shows it in the cloud and
  // the computer takes it back), the same request settles as abandoned.
  await f.backup()();
  expect(await client.call('handoff.reclaim', { conversationId: id, clientRequestId: newRequestId() })).toEqual({ ok: true });
  expect(await settle()).toEqual({ state: 'abandoned' });
  expect(f.db.prepare('SELECT request_id,state,conversation_id FROM handoff_receipts ORDER BY created_at, request_id').all())
    .toEqual(expect.arrayContaining([{ request_id: unsent, state: 'abandoned', conversation_id: id }, { request_id: requestId, state: 'abandoned', conversation_id: id }]));
  expect(f.db.prepare('SELECT count(*) AS n FROM handoff_receipts').get()).toEqual({ n: 2 });
});

it('settles an accepted transfer as accepted once another computer has moved the conversation back, with and without its receipt', async () => {
  const other = await f.addComputer('Other');
  try {
    const revision = async () => (await f.desk.client.call('conversations.list', {})).items.find(item => item.id === 'notes')!.locationRevision ?? 0;
    const first = newRequestId();
    await f.ready(() => f.desk.client.call('handoff.toDevice.request', { conversationId: 'notes', deviceId: f.deviceId, locationRevision: 0, clientRequestId: first }));
    expect(await f.complete(first)).toEqual({ ok: true });
    // This computer sends the conversation to the cloud and the answer never reaches it.
    const params = methods['handoff.toCloud'].params.parse(toCloud.params);
    const index = params.package.files['index.json'] as { entries: Record<string, Record<string, unknown>> };
    const files = { ...params.package.files, 'index.json': { version: 1, entries: { notes: { ...index.entries[params.conversationId], id: 'notes' } } } };
    const base = await revision();
    const sent = newRequestId();
    expect(await f.desk.client.call('handoff.toCloud', { ...params, conversationId: 'notes', locationRevision: base, uploadId: undefined, clientRequestId: sent,
      origin: { deviceId: f.deviceId }, package: { ...params.package, files, goal: null, queuedInputs: undefined } })).toEqual({ ok: true });
    await vi.waitFor(() => expect(f.service.activeRun('notes')).toBeUndefined());
    // The other computer moves it back.
    const second = newRequestId();
    await f.ready(async () => other.client.call('handoff.toDevice.request', { conversationId: 'notes', deviceId: other.device.deviceId, locationRevision: await revision(), clientRequestId: second }));
    expect(await other.client.call('handoff.toDevice.complete', { conversationId: 'notes', requestId: second, clientRequestId: newRequestId() })).toEqual({ ok: true });
    const settle = () => f.desk.client.call('handoff.settle', { conversationId: 'notes', locationRevision: base, requestId: sent });
    expect(await settle()).toEqual({ state: 'accepted' });
    f.clock.advance(7 * DAY);
    pruneRequestResults(f.store);
    expect(f.db.prepare('SELECT count(*) AS n FROM handoff_receipts').get()).toEqual({ n: 0 });
    expect(await settle()).toEqual({ state: 'accepted' });
    expect(f.db.prepare('SELECT count(*) AS n FROM handoff_receipts').get()).toEqual({ n: 0 });
    // The first computer has no writable copy: the server refuses its mirror.
    await expect(f.desk.client.call('conversations.mirror', { id: 'notes', index: { version: 1, entries: { notes: { id: 'notes', title: 'Notes', createdAt: 1, updatedAt: 9 } } },
      ledgerFromLine: 0, lines: [{ id: 'x', role: 'user', content: 'Written on the first computer', timestamp: 9 }], checkpoint: null, clientRequestId: newRequestId() }))
      .rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
  } finally { await other.close(); }
});

it('publishes the restored wait when a backup cancels a held move', async () => {
  await f.prepareQuestion();
  await f.service.halt();
  f.store.transaction(() => revokeAllHandoffs(f.store));
  const resumed = await RunService.start(f.service['options']);
  try {
    const states = f.events.since(0).filter(event => event.type === 'run.state');
    expect(states.map(event => event.payload)).toMatchObject([
      { state: 'stopped', runId: 'run' }, { state: 'waiting', waitingFor: 'question', pending: { id: 'q' } },
    ]);
  } finally { await resumed.halt(); }
});

it('cancels the ready move back of a conversation deleted in the cloud', async () => {
  const requestId = await f.prepareQuestion();
  const changed = vi.fn();
  const off = f.events.listen(event => {
    if (event.type === 'handoff.pendingChanged') changed(event.payload);
  });
  try {
    await f.desk.client.call('conversations.delete', { id: 'notes', clientRequestId: newRequestId() });
    await Promise.all(f.service['work']);
  } finally { off(); }
  const states = f.events.since(0).filter(event => event.type === 'run.state');
  expect(states.map(event => event.payload)).toMatchObject([{ state: 'stopped', runId: 'run' }]);
  expect(f.db.prepare("SELECT key FROM settings WHERE key LIKE 'run:%'").all()).toEqual([]);
  expect(changed).toHaveBeenCalledWith({ conversationId: 'notes', requestId, deviceId: f.deviceId });
  expect(f.db.prepare("SELECT key FROM settings WHERE key LIKE 'handoff:%' AND key NOT LIKE 'handoff:refusal:%'").all()).toEqual([]);
  expect(f.db.prepare('SELECT count(*) AS n FROM handoff_packages').get()).toEqual({ n: 0 });
  expect(f.db.prepare("SELECT state FROM runs WHERE id='run'").get()).toEqual({ state: 'stopped' });
  expect(await f.desk.client.call('handoff.pending', {})).toEqual({ items: [], nextAfter: null });
  await f.sweep();
  expect(await f.complete(requestId)).toEqual({ state: 'cancelled' });
  expect(f.db.prepare("SELECT location FROM conversations WHERE id='notes'").get()).toEqual({ location: 'cloud' });
});

it('starts no second move back for a request that comes again long after it was cancelled', async () => {
  f.queueQuestion();
  const requestId = await f.requestReady(newRequestId());
  expect(await f.cancel(requestId)).toEqual({ ok: true });
  f.clock.advance(30 * DAY);
  pruneRequestResults(f.store);
  expect(await f.desk.client.call('handoff.toDevice.request', { conversationId: 'notes', deviceId: f.deviceId, locationRevision: 0, clientRequestId: requestId }))
    .toEqual({ ok: true });
  expect(await f.desk.client.call('handoff.pending', {})).toEqual({ items: [], nextAfter: null });
  expect(await f.complete(requestId)).toEqual({ state: 'cancelled' });
  expect(await f.complete(await f.requestReady(newRequestId()))).toEqual({ ok: true });
  expect(f.db.prepare("SELECT location FROM conversations WHERE id='notes'").get()).toEqual({ location: 'device' });
});

it('takes a message refused while its conversation was moving once the move is cancelled, under the same request', async () => {
  const requestId = await f.requestReady(newRequestId());
  const message = { conversationId: 'notes', message: 'Go on', clientRequestId: newRequestId() };
  await expect(f.desk.client.call('tasks.send', message)).rejects.toMatchObject({ code: RpcErrorCode.alreadyHandled });
  expect(await f.cancel(requestId)).toEqual({ ok: true });
  expect(await f.desk.client.call('tasks.send', message)).toMatchObject({ ok: true });
  expect(f.db.prepare("SELECT count(*) AS n FROM runs WHERE conversation_id='notes'").get()).toEqual({ n: 1 });
});

it('removes a move back refusal after 7 days', async () => {
  f.queueQuestion();
  const requestId = await f.requestReady(newRequestId());
  expect(await f.cancel(requestId)).toEqual({ ok: true });
  const refusals = () => f.db.prepare("SELECT count(*) AS n FROM settings WHERE key LIKE 'handoff:refusal:%'").get();
  f.clock.advance(7 * 24 * 60 * 60_000 - 1);
  pruneRequestResults(f.store);
  expect(refusals()).toEqual({ n: 1 });
  f.clock.advance(1);
  pruneRequestResults(f.store);
  expect(refusals()).toEqual({ n: 0 });
});

it('answers the completion of a move back whose refusal or completion record is gone by where its conversation is', async () => {
  f.queueQuestion();
  const cancelled = await f.requestReady(newRequestId());
  expect(await f.cancel(cancelled)).toEqual({ ok: true });
  f.clock.advance(7 * DAY);
  pruneRequestResults(f.store);
  expect(f.db.prepare("SELECT count(*) AS n FROM settings WHERE key LIKE 'handoff:refusal:%'").get()).toEqual({ n: 0 });
  // The conversation stayed in the cloud: the computer discards the package it installed.
  expect(await f.complete(cancelled)).toEqual({ state: 'cancelled' });
  const first = await f.requestReady(newRequestId());
  expect(await f.complete(first)).toEqual({ ok: true });
  // The conversation goes to the cloud and comes back with a later move, whose record replaces the first one's.
  const params = methods['handoff.toCloud'].params.parse(toCloud.params);
  const index = params.package.files['index.json'] as { entries: Record<string, Record<string, unknown>> };
  const files = { ...params.package.files, 'index.json': { version: 1, entries: { notes: { ...index.entries[params.conversationId], id: 'notes' } } } };
  const revision = async () => (await f.desk.client.call('conversations.list', {})).items.find(item => item.id === 'notes')!.locationRevision!;
  expect(await f.desk.client.call('handoff.toCloud', { ...params, conversationId: 'notes', locationRevision: await revision(),
    uploadId: undefined, clientRequestId: newRequestId(), origin: { deviceId: f.deviceId },
    package: { ...params.package, files, goal: null, queuedInputs: undefined } })).toEqual({ ok: true });
  await vi.waitFor(() => expect(f.service.activeRun('notes')).toBeUndefined());
  const second = await f.requestReady(newRequestId(), await revision());
  expect(await f.complete(second)).toEqual({ ok: true });
  expect(await f.complete(first)).toEqual({ ok: true });
  const other = await f.addComputer('Other');
  try {
    expect(await other.client.call('handoff.toDevice.complete', { conversationId: 'notes', requestId: first, clientRequestId: newRequestId() }))
      .toEqual({ state: 'cancelled' });
  } finally { await other.close(); }
});

const reclaim = (client: typeof f.desk.client, conversationId: string) => client.call('handoff.reclaim', { conversationId, clientRequestId: newRequestId() });
const place = (id: string) => f.db.prepare('SELECT location,device_id,location_epoch FROM conversations WHERE id=?').get(id);

it('lets the computer that holds it take back, after a restore, a conversation a schedule created with no computer of origin', async () => {
  f.db.prepare("INSERT INTO conversations(id,title,location,workspace_kind,workspace_id,status,permission_mode,created_at,updated_at) VALUES('daily','Daily','cloud','empty','daily','finished','standard',1,2)").run();
  mkdirSync(join(f.store.dataDir, 'conversations', 'daily'), { recursive: true });
  const restore = f.backup();
  const requestId = newRequestId();
  await f.ready(() => f.desk.client.call('handoff.toDevice.request', { conversationId: 'daily', deviceId: f.deviceId, locationRevision: 0, clientRequestId: requestId }));
  expect(await f.desk.client.call('handoff.toDevice.complete', { conversationId: 'daily', requestId, clientRequestId: newRequestId() })).toEqual({ ok: true });
  await restore();
  expect(place('daily')).toMatchObject({ location: 'cloud', device_id: null });
  const viewer = f.events.viewers.join('daily');
  expect(await reclaim(f.desk.client, 'daily')).toEqual({ ok: true });
  expect(viewer.active()).toBe(false);
  expect(place('daily')).toEqual({ location: 'device', device_id: f.deviceId, location_epoch: getSetting(f.store, 'dataEpoch') });
});

it('lets another computer that moved a conversation back take it back after a restore, and tells the computer it came from that it is elsewhere', async () => {
  const other = await f.addComputer('Other');
  try {
    const restore = f.backup();
    const requestId = newRequestId();
    await f.ready(() => other.client.call('handoff.toDevice.request', { conversationId: 'notes', deviceId: other.device.deviceId, locationRevision: 0, clientRequestId: requestId }));
    expect(await other.client.call('handoff.toDevice.complete', { conversationId: 'notes', requestId, clientRequestId: newRequestId() })).toEqual({ ok: true });
    // Before any restore the conversation is on the other computer.
    expect(await reclaim(f.desk.client, 'notes')).toEqual({ state: 'elsewhere' });
    await restore();
    expect(await reclaim(other.client, 'notes')).toEqual({ ok: true });
    expect(place('notes')).toEqual({ location: 'device', device_id: other.device.deviceId, location_epoch: getSetting(f.store, 'dataEpoch') });
    expect(await reclaim(f.desk.client, 'notes')).toEqual({ state: 'elsewhere' });
    expect(place('notes')).toMatchObject({ location: 'device', device_id: other.device.deviceId });
  } finally { await other.close(); }
});

it('gives a restored conversation to one of two computers that take it back at the same time', async () => {
  f.queueQuestion();
  const other = await f.addComputer('Other');
  try {
    await f.backup()();
    const answers = await Promise.all([reclaim(f.desk.client, 'notes'), reclaim(other.client, 'notes')]);
    expect(answers).toEqual(expect.arrayContaining([{ ok: true }, { state: 'elsewhere' }]));
    const winner = answers[0] && 'ok' in answers[0] ? f.deviceId : other.device.deviceId;
    expect(place('notes')).toMatchObject({ location: 'device', device_id: winner });
    expect(f.db.prepare("SELECT state,error FROM runs WHERE id='run'").get()).toEqual({ state: 'stopped', error: 'restoredElsewhere' });
  } finally { await other.close(); }
});

it('refuses to take back a conversation whose place in the cloud was set after the restore, and refuses phones', async () => {
  const params = methods['handoff.toCloud'].params.parse(toCloud.params);
  const id = params.conversationId;
  const phone = registerDevice(f.store, { publicKey: 'phone', name: 'Phone', type: 'mobile', appVersion: '1', protocolVersion: 1 });
  await f.backup()();
  expect(() => f.router.get('handoff.reclaim')!({ conversationId: 'notes' } as never,
    { device: phone, session: {} as never, afterReply: (work: () => void) => work() } as never)).toThrow('Invalid sending computer');
  expect(await f.desk.client.call('handoff.toCloud', { ...params, uploadId: undefined, clientRequestId: newRequestId(), origin: { deviceId: f.deviceId } }))
    .toEqual({ ok: true });
  await expect(reclaim(f.desk.client, id)).rejects.toMatchObject({ code: RpcErrorCode.invalidParams, message: 'Invalid sending computer' });
  expect(place(id)).toMatchObject({ location: 'cloud', device_id: null });
});

const mirrorNotes = (client: typeof f.desk.client, id: string) => client.call('conversations.mirror', {
  id: 'notes', index: { version: 1, entries: { notes: { id: 'notes', title: 'Notes', createdAt: 1, updatedAt: 9 } } },
  ledgerFromLine: 0, lines: [{ id, role: 'user', content: 'Written on a computer', timestamp: 9 }], checkpoint: null, clientRequestId: newRequestId() });

it('lists whether each place was set under the current data number, and the deleted conversations whose records remain', async () => {
  f.db.prepare("INSERT INTO conversations(id,title,location,status,permission_mode,created_at,updated_at) VALUES('gone','Gone','cloud','finished','standard',1,2)").run();
  const list = () => f.desk.client.call('conversations.list', {});
  expect((await list()).items.find(item => item.id === 'notes')).toMatchObject({ locationCurrent: true });
  await f.desk.client.call('conversations.delete', { id: 'gone', clientRequestId: newRequestId() });
  await f.backup()();
  const restored = await list();
  expect(restored.items.map(item => [item.id, item.locationCurrent])).toEqual([['notes', false]]);
  expect(restored.deletedIds).toEqual(['gone']);
  expect(await reclaim(f.desk.client, 'notes')).toEqual({ ok: true });
  expect((await list()).items.find(item => item.id === 'notes')).toMatchObject({ location: 'device', deviceId: f.deviceId, locationCurrent: true });
  // The cleanup removes the files of a deleted conversation and keeps its record.
  await f.sweep();
  expect((await list()).deletedIds).toEqual(['gone']);
});

it('lists each deletion once to a computer that sends the cursor of the previous answer, and every deletion to one that sends none', async () => {
  const insert = f.db.prepare("INSERT INTO conversations(id,title,location,location_epoch,status,permission_mode,created_at,updated_at) VALUES(?,'Gone','cloud',(SELECT value FROM settings WHERE key='dataEpoch'),'finished','standard',1,2)");
  for (const id of ['gone-1', 'gone-2', 'gone-3']) insert.run(id);
  const list = (params: { deletedSince?: number }) => f.desk.client.call('conversations.list', params);
  const remove = (id: string) => f.desk.client.call('conversations.delete', { id, clientRequestId: newRequestId() });
  const first = await list({});
  expect(first).toMatchObject({ deletedIds: [], deletedCursor: 0 });
  // Two deletions within the same millisecond.
  await remove('gone-1');
  await remove('gone-2');
  const second = await list({ deletedSince: first.deletedCursor });
  expect(second.deletedIds).toEqual(['gone-1', 'gone-2']);
  await remove('gone-3');
  const third = await list({ deletedSince: second.deletedCursor });
  expect(third.deletedIds).toEqual(['gone-3']);
  expect(third.deletedCursor).toBeGreaterThan(second.deletedCursor);
  expect((await list({ deletedSince: third.deletedCursor })).deletedIds).toEqual([]);
  // A second delete of the same conversation lists nothing new.
  await remove('gone-3');
  expect(await list({ deletedSince: third.deletedCursor })).toEqual(expect.objectContaining({ deletedIds: [], deletedCursor: third.deletedCursor }));
  expect((await list({})).deletedIds).toEqual(['gone-1', 'gone-2', 'gone-3']);
});

const deletedAt = (id: string) => f.db.prepare('SELECT deleted_at FROM conversations WHERE id=?').get(id)?.deleted_at;
/** A paired device of another kind, or another computer, with its own connection to the server's session. */
const connected = (name: string, type: 'desktop' | 'mobile' | 'web' = 'desktop') =>
  openFileSession(f.store, { router: f.router, events: f.events, name, type });
const deleteFrom = (device: Awaited<ReturnType<typeof connected>>, id: string) =>
  device.client.call('conversations.delete', { id, clientRequestId: newRequestId() });

it('deletes a conversation that is on a computer only for that computer', async () => {
  const other = await connected('Other');
  const phone = await connected('Phone', 'mobile');
  const web = await connected('Web', 'web');
  try {
    f.db.prepare(`INSERT INTO conversations(id,title,location,location_epoch,device_id,status,permission_mode,created_at,updated_at)
      VALUES('mine','Mine','device',${DATA_EPOCH_SQL},?,'finished','standard',1,2)`).run(f.deviceId);
    const refusal = { code: RpcErrorCode.invalidParams, message: 'This device cannot delete that conversation' };
    for (const device of [other, phone, web]) await expect(deleteFrom(device, 'mine')).rejects.toMatchObject(refusal);
    expect(deletedAt('mine')).toBeNull();
    expect((await f.desk.client.call('conversations.list', {})).items.map(item => item.id)).toContain('mine');
    expect(await f.desk.client.call('conversations.delete', { id: 'mine', clientRequestId: newRequestId() })).toEqual({ ok: true });
    expect(deletedAt('mine')).not.toBeNull();
    // The record that remains is still that computer's.
    await expect(other.client.call('conversations.delete', { id: 'mine', clientRequestId: newRequestId() })).rejects.toMatchObject(refusal);
  } finally { await Promise.all([other.close(), phone.close(), web.close()]); }
});

it('deletes a cloud conversation for any paired device, once for a request sent twice', async () => {
  const other = await connected('Other');
  const phone = await connected('Phone', 'mobile');
  const web = await connected('Web', 'web');
  try {
    const insert = f.db.prepare(`INSERT INTO conversations(id,title,location,location_epoch,origin_device_id,status,permission_mode,created_at,updated_at)
      VALUES(?,'Cloud','cloud',${DATA_EPOCH_SQL},?,'finished','standard',1,2)`);
    for (const id of ['by-other', 'by-phone', 'by-web']) insert.run(id, f.deviceId);
    const request = { id: 'by-other', clientRequestId: newRequestId() };
    expect(await other.client.call('conversations.delete', request)).toEqual({ ok: true });
    const first = deletedAt('by-other');
    expect(first).not.toBeNull();
    f.clock.advance(1000);
    expect(await other.client.call('conversations.delete', request)).toEqual({ ok: true });
    expect(await f.desk.client.call('conversations.delete', { id: 'by-other', clientRequestId: newRequestId() })).toEqual({ ok: true });
    expect(deletedAt('by-other')).toBe(first);
    expect(await deleteFrom(phone, 'by-phone')).toEqual({ ok: true });
    expect(deletedAt('by-phone')).not.toBeNull();
    expect(await deleteFrom(web, 'by-web')).toEqual({ ok: true });
    expect(deletedAt('by-web')).not.toBeNull();
    expect((await f.desk.client.call('conversations.list', {})).items.map(item => item.id)).toEqual(['notes']);
  } finally { await Promise.all([other.close(), phone.close(), web.close()]); }
});

it.each(['desktop', 'mobile', 'web'] as const)('refuses the delete of a %s device that was removed, on the connection it still holds', async type => {
  const removed = await connected('Removed', type);
  try {
    removeDevices(f.store, [removed.device.deviceId]);
    // The server closes the connection of a removed device under its request, which gets no answer.
    await expect(deleteFrom(removed, 'notes')).rejects.toThrow('The cloud server connection closed');
    expect(removed.client.closeCode).toBe(CloseCode.removed);
    expect(deletedAt('notes')).toBeNull();
    expect(existsSync(f.folder)).toBe(true);
    expect((await f.desk.client.call('conversations.list', {})).items.map(item => item.id)).toEqual(['notes']);
  } finally { await removed.close(); }
});

it.each([
  ['a conversation the server does not hold', 'absent', RpcErrorCode.notFound],
  ['an id that is a path', '../notes', RpcErrorCode.notFound],
  ['an id that differs in case from a conversation', 'NOTES', RpcErrorCode.notFound],
  ['the id of a connector environment', 'connector-notes', RpcErrorCode.invalidParams],
  ['the id of the environment of a sign-in browser', 'browser-login-notes', RpcErrorCode.invalidParams],
  ['such an id in another case', 'Browser-Login-notes', RpcErrorCode.invalidParams],
])('refuses to delete %s and deletes nothing', async (_name, id, code) => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await expect(f.desk.client.call('conversations.delete', { id, clientRequestId: newRequestId() })).rejects.toMatchObject({ code });
    expect(logged).not.toHaveBeenCalled();
  } finally { logged.mockRestore(); }
  expect(deletedAt('notes')).toBeNull();
  expect(existsSync(f.folder)).toBe(true);
});

it('stops the run of a conversation it deletes, then removes its results and its folder copy', async () => {
  f.queueQuestion();
  const workspace = join(f.store.dataDir, 'workspaces', 'notes');
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, 'result.md'), 'result');
  writeFileSync(join(f.folder, 'ledger.jsonl'), '');
  const viewer = f.events.viewers.join('notes');
  expect(await f.desk.client.call('conversations.delete', { id: 'notes', clientRequestId: newRequestId() })).toEqual({ ok: true });
  expect(viewer.active()).toBe(false);
  expect(f.db.prepare("SELECT state FROM runs WHERE id='run'").get()).toEqual({ state: 'stopped' });
  // The measurement answers once the server has removed the files, with no check of the monitor in between.
  expect((await f.desk.client.call('storage.usage', {})).conversations).toEqual([]);
  expect(existsSync(workspace)).toBe(false);
  expect(existsSync(f.folder)).toBe(false);
  expect(f.db.prepare("SELECT files_deleted_at IS NOT NULL AS cleaned FROM conversations WHERE id='notes'").get()).toEqual({ cleaned: 1 });
});

it('answers a computer that sends its cursor with a list whose size does not grow with the deletions it already read', async () => {
  const insert = f.db.prepare("INSERT INTO conversations(id,title,location,status,permission_mode,created_at,updated_at,deleted_at) VALUES(?,'Gone','cloud','finished','standard',1,2,?)");
  const sizes: number[] = [];
  let cursor = 0;
  for (const count of [1_000, 5_000]) {
    const have = Number(f.db.prepare('SELECT count(*) AS n FROM conversations WHERE deleted_at IS NOT NULL').get()!.n);
    f.db.exec('BEGIN');
    for (let index = have; index < count; index++) insert.run(`${String(index).padStart(8, '0')}-aaaa-4bbb-8ccc-dddddddddddd`, index + 1);
    f.db.exec('COMMIT');
    const read = await f.desk.client.call('conversations.list', { deletedSince: cursor });
    expect(read.deletedIds).toHaveLength(count - have);
    cursor = read.deletedCursor;
    const again = await f.desk.client.call('conversations.list', { deletedSince: cursor });
    expect(again.deletedIds).toEqual([]);
    sizes.push(Buffer.byteLength(JSON.stringify(again)));
  }
  expect(sizes[1]).toBe(sizes[0]);
});

const release = (client: typeof f.desk.client, conversationId: string) => client.call('handoff.release', { conversationId, clientRequestId: newRequestId() });

it('gives back to the cloud a conversation the restored backup shows on the calling computer, and answers elsewhere for any other place', async () => {
  const other = await f.addComputer('Other');
  try {
    const requestId = newRequestId();
    await f.ready(() => f.desk.client.call('handoff.toDevice.request', { conversationId: 'notes', deviceId: f.deviceId, locationRevision: 0, clientRequestId: requestId }));
    expect(await f.complete(requestId)).toEqual({ ok: true });
    // A place set under the current number stays where it is.
    expect(await release(f.desk.client, 'notes')).toEqual({ state: 'elsewhere' });
    expect(place('notes')).toMatchObject({ location: 'device', device_id: f.deviceId });
    // The computer's last mirror before the backup showed a run of its own.
    f.db.prepare("UPDATE conversations SET status='running' WHERE id='notes'").run();
    await f.backup()();
    const restored = place('notes')!.location_epoch;
    const revision = Number(f.db.prepare("SELECT value FROM settings WHERE key='handoff:revision:notes'").get()!.value);
    expect(await release(other.client, 'notes')).toEqual({ state: 'elsewhere' });
    expect(await release(f.desk.client, 'notes')).toEqual({ ok: true });
    // The place in the cloud keeps the backup's number: a computer that holds a copy to write takes it back.
    expect(place('notes')).toEqual({ location: 'cloud', device_id: null, location_epoch: restored });
    expect(f.db.prepare("SELECT status FROM conversations WHERE id='notes'").get()).toEqual({ status: 'finished' });
    expect(f.db.prepare("SELECT value FROM settings WHERE key='handoff:revision:notes'").get()).toMatchObject({ value: String(revision + 1) });
    expect(await release(f.desk.client, 'notes')).toEqual({ state: 'elsewhere' });
    await expect(release(f.desk.client, 'unknown')).rejects.toMatchObject({ code: RpcErrorCode.notFound });
    expect(await reclaim(other.client, 'notes')).toEqual({ ok: true });
    expect(place('notes')).toEqual({ location: 'device', device_id: other.device.deviceId, location_epoch: getSetting(f.store, 'dataEpoch') });
  } finally { await other.close(); }
});

it('numbers the places a conversation is given, and gives a repeated request the place it asked for once', async () => {
  const kinds = (id: string) => f.db.prepare('SELECT seq,kind FROM commands WHERE conversation_id=? ORDER BY seq').all(id).map((row, index) => {
    expect(row.seq).toBe(index + 1);
    return row.kind;
  });
  const requestId = newRequestId();
  await f.ready(() => f.desk.client.call('handoff.toDevice.request', { conversationId: 'notes', deviceId: f.deviceId, locationRevision: 0, clientRequestId: requestId }));
  expect(await f.complete(requestId)).toEqual({ ok: true });
  await f.backup()();
  const giveBack = { conversationId: 'notes', clientRequestId: newRequestId() };
  expect(await f.desk.client.call('handoff.release', giveBack)).toEqual({ ok: true });
  const takeBack = { conversationId: 'notes', clientRequestId: newRequestId() };
  expect(await f.desk.client.call('handoff.reclaim', takeBack)).toEqual({ ok: true });
  // The first copy a computer sends of a conversation it took back is a command; the later ones are not.
  await mirrorNotes(f.desk.client, 'm1');
  await mirrorNotes(f.desk.client, 'm1');
  expect(kinds('notes')).toEqual(['moveBack.request', 'move.ready', 'moveBack.complete', 'release', 'reclaim', 'mirror.first']);
  const held = place('notes');
  expect(await f.desk.client.call('handoff.release', giveBack)).toEqual({ ok: true });
  expect(await f.desk.client.call('handoff.reclaim', takeBack)).toEqual({ ok: true });
  expect(place('notes')).toEqual(held);
  // A place another backup brings back goes to the cloud with the computer's removal.
  await f.backup()();
  removeDevices(f.store, [f.deviceId]);
  expect(kinds('notes')).toHaveLength(7);
  expect(kinds('notes').at(-1)).toBe('location.released');
});

it('lets a computer move back from the cloud a conversation given back there after a restore', async () => {
  const other = await f.addComputer('Other');
  try {
    const requestId = newRequestId();
    await f.ready(() => f.desk.client.call('handoff.toDevice.request', { conversationId: 'notes', deviceId: f.deviceId, locationRevision: 0, clientRequestId: requestId }));
    expect(await f.complete(requestId)).toEqual({ ok: true });
    await f.backup()();
    expect(await release(f.desk.client, 'notes')).toEqual({ ok: true });
    const revision = Number(f.db.prepare("SELECT value FROM settings WHERE key='handoff:revision:notes'").get()!.value);
    const back = newRequestId();
    await f.ready(() => other.client.call('handoff.toDevice.request', { conversationId: 'notes', deviceId: other.device.deviceId, locationRevision: revision, clientRequestId: back }));
    expect(await other.client.call('handoff.toDevice.complete', { conversationId: 'notes', requestId: back, clientRequestId: newRequestId() })).toEqual({ ok: true });
    expect(place('notes')).toEqual({ location: 'device', device_id: other.device.deviceId, location_epoch: getSetting(f.store, 'dataEpoch') });
  } finally { await other.close(); }
});

it('keeps in the cloud a conversation given back there once a message is sent to it, and refuses to take it back from then on', async () => {
  const other = await f.addComputer('Other');
  try {
    const requestId = newRequestId();
    await f.ready(() => f.desk.client.call('handoff.toDevice.request', { conversationId: 'notes', deviceId: f.deviceId, locationRevision: 0, clientRequestId: requestId }));
    expect(await f.complete(requestId)).toEqual({ ok: true });
    await f.backup()();
    expect(await release(f.desk.client, 'notes')).toEqual({ ok: true });
    await f.desk.client.call('tasks.send', { conversationId: 'notes', message: 'Go on', clientRequestId: newRequestId() });
    expect(place('notes')).toEqual({ location: 'cloud', device_id: null, location_epoch: getSetting(f.store, 'dataEpoch') });
    await expect(reclaim(other.client, 'notes')).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
  } finally { await other.close(); }
});

it('gives back to the cloud the restored conversations shown on a computer that is unpaired, and keeps the places set since', async () => {
  const requestId = newRequestId();
  await f.ready(() => f.desk.client.call('handoff.toDevice.request', { conversationId: 'notes', deviceId: f.deviceId, locationRevision: 0, clientRequestId: requestId }));
  expect(await f.complete(requestId)).toEqual({ ok: true });
  f.db.prepare("UPDATE conversations SET status='running' WHERE id='notes'").run();
  await f.backup()();
  const restored = place('notes')!.location_epoch;
  f.db.prepare(`INSERT INTO conversations(id,title,location,location_epoch,device_id,status,created_at,updated_at)
    VALUES('placed-since','Placed since','device',${DATA_EPOCH_SQL},?,'finished',1,2)`).run(f.deviceId);
  removeDevices(f.store, [f.deviceId]);
  expect(place('notes')).toEqual({ location: 'cloud', device_id: null, location_epoch: restored });
  expect(f.db.prepare("SELECT status FROM conversations WHERE id='notes'").get()).toEqual({ status: 'finished' });
  expect(place('placed-since')).toMatchObject({ location: 'device', device_id: f.deviceId });
  // A computer that holds a copy to write takes it back.
  const other = await f.addComputer('Other');
  try {
    expect(await reclaim(other.client, 'notes')).toEqual({ ok: true });
    expect(place('notes')).toEqual({ location: 'device', device_id: other.device.deviceId, location_epoch: getSetting(f.store, 'dataEpoch') });
  } finally { await other.close(); }
});

it('answers a take-back that arrives before the run service started with an error the computer sends again, and takes it back under the same request once started', async () => {
  let started = false;
  const router = new MethodRouter();
  registerHandoffMethods(router, f.store, startedRunService(() => started ? f.service : undefined), f.events, async () => []);
  const starting = await openFileSession(f.store, { router, name: 'Starting' });
  const takeBack = { conversationId: 'notes', clientRequestId: newRequestId() };
  try {
    await f.backup()();
    await starting.reconnect();
    await expect(starting.client.call('handoff.reclaim', takeBack)).rejects.toMatchObject({ code: RpcErrorCode.conversationBusy });
    expect(place('notes')).toMatchObject({ location: 'cloud', device_id: null });
    started = true;
    expect(await starting.client.call('handoff.reclaim', takeBack)).toEqual({ ok: true });
    expect(place('notes')).toMatchObject({ location: 'device', device_id: starting.device.deviceId });
  } finally { await starting.close(); }
});

it('refuses the mirror of a conversation whose cloud run is still stopping, and takes the same mirror request once the run stopped', async () => {
  // After a restore the computer takes the conversation back, and the cloud's run of it stops.
  await f.backup()();
  expect(await reclaim(f.desk.client, 'notes')).toEqual({ ok: true });
  f.db.exec("INSERT INTO runs(id,conversation_id,source,state,started_at) VALUES('stopping','notes','user','running',1)");
  const mirror = {
    id: 'notes', index: { version: 1, entries: { notes: { id: 'notes', title: 'Notes', createdAt: 1, updatedAt: 9 } } },
    ledgerFromLine: 0, lines: [{ id: 'desk', role: 'user' as const, content: 'Written on a computer', timestamp: 9 }], checkpoint: null,
    clientRequestId: newRequestId(),
  };
  await expect(f.desk.client.call('conversations.mirror', mirror)).rejects.toMatchObject({ code: RpcErrorCode.requestConflict });
  f.db.exec("UPDATE runs SET state='stopped' WHERE id='stopping'");
  expect(await f.desk.client.call('conversations.mirror', mirror)).toEqual({ ok: true });
});

it('refuses a copy of a conversation with no run settings while no computer has synced them, and copies it once one has', async () => {
  f.db.exec("UPDATE conversations SET permission_mode=NULL WHERE id='notes'");
  f.sync.ready = false;
  await expect(f.desk.client.call('handoff.readCopy', { conversationId: 'notes', offset: 0 })).rejects.toMatchObject({ code: RpcErrorCode.requestConflict });
  f.sync.ready = true;
  expect(await f.desk.client.call('handoff.readCopy', { conversationId: 'notes', offset: 0 })).toMatchObject({ snapshotId: expect.any(String) });
});

it('lets any computer take back a conversation a computer held before the restore, and answers by the place set since', async () => {
  const other = await f.addComputer('Other');
  try {
    const requestId = newRequestId();
    await f.ready(() => other.client.call('handoff.toDevice.request', { conversationId: 'notes', deviceId: other.device.deviceId, locationRevision: 0, clientRequestId: requestId }));
    expect(await other.client.call('handoff.toDevice.complete', { conversationId: 'notes', requestId, clientRequestId: newRequestId() })).toEqual({ ok: true });
    // The backup shows the conversation on the other computer; this computer continued it after the backup.
    await f.backup()();
    expect(await reclaim(f.desk.client, 'notes')).toEqual({ ok: true });
    expect(place('notes')).toEqual({ location: 'device', device_id: f.deviceId, location_epoch: getSetting(f.store, 'dataEpoch') });
    expect(await reclaim(other.client, 'notes')).toEqual({ state: 'elsewhere' });
    expect(await reclaim(f.desk.client, 'notes')).toEqual({ ok: true });
    await expect(mirrorNotes(other.client, 'other')).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
    expect(await mirrorNotes(f.desk.client, 'desk')).toEqual({ ok: true });
    // After another restore the computer the backup shows takes back its own conversation under the new number.
    await f.backup()();
    expect(place('notes')).toMatchObject({ device_id: f.deviceId });
    expect(place('notes')!.location_epoch).not.toBe(getSetting(f.store, 'dataEpoch'));
    expect(await reclaim(f.desk.client, 'notes')).toEqual({ ok: true });
    expect(place('notes')).toEqual({ location: 'device', device_id: f.deviceId, location_epoch: getSetting(f.store, 'dataEpoch') });
  } finally { await other.close(); }
});

it('gives the conversation back to the computer whose transfer a restored server never received, from the computer the backup shows', async () => {
  const other = await f.addComputer('Other');
  try {
    const requestId = newRequestId();
    await f.ready(() => other.client.call('handoff.toDevice.request', { conversationId: 'notes', deviceId: other.device.deviceId, locationRevision: 0, clientRequestId: requestId }));
    expect(await other.client.call('handoff.toDevice.complete', { conversationId: 'notes', requestId, clientRequestId: newRequestId() })).toEqual({ ok: true });
    await f.backup()();
    // This computer sent the conversation to the cloud at a later revision; the restored server holds no receipt.
    expect(await f.desk.client.call('handoff.settle', { conversationId: 'notes', locationRevision: 3, requestId: newRequestId() })).toEqual({ state: 'abandoned' });
    await expect(mirrorNotes(f.desk.client, 'desk')).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
    expect(await reclaim(f.desk.client, 'notes')).toEqual({ ok: true });
    expect(await mirrorNotes(f.desk.client, 'desk')).toEqual({ ok: true });
    await expect(mirrorNotes(other.client, 'other')).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
  } finally { await other.close(); }
});

it('asks the computer to send again later the mirrors of a conversation taken back while its cloud run has not stopped', async () => {
  f.db.exec("INSERT INTO runs(id,conversation_id,source,state,started_at) VALUES('run','notes','user','running',1)");
  await f.backup()();
  expect(await reclaim(f.desk.client, 'notes')).toEqual({ ok: true });
  expect(f.db.prepare("SELECT state,stop_at_step_boundary,error FROM runs WHERE id='run'").get())
    .toEqual({ state: 'running', stop_at_step_boundary: 1, error: 'restoredElsewhere' });
  const unfinished = { code: RpcErrorCode.requestConflict, message: expect.stringContaining('did not finish') };
  await expect(mirrorNotes(f.desk.client, 'desk')).rejects.toMatchObject(unfinished);
  await expect(f.desk.client.call('conversations.mirror.chunk', { ...mirrorChunk.params, conversationId: 'notes', clientRequestId: newRequestId() }))
    .rejects.toMatchObject(unfinished);
  f.db.exec("UPDATE runs SET state='stopped' WHERE id='run'");
  expect(await mirrorNotes(f.desk.client, 'desk')).toEqual({ ok: true });
});

it('refuses, with no restore, to take back a cloud conversation the server held before it recorded where places were set', async () => {
  const dir = testDir();
  try {
    const path = join(dir.path, 'abu.db');
    const old = new DatabaseSync(path);
    for (const sql of [initSql, automationsSql, remindedAtSql, cloudTransfersSql, handoffStorageSql]) old.exec(sql);
    old.exec('PRAGMA user_version = 5');
    old.prepare("INSERT INTO settings(key,value,updated_at) VALUES('dataEpoch','epoch-before-the-upgrade',1)").run();
    old.prepare("INSERT INTO conversations(id,title,location,status,permission_mode,created_at,updated_at) VALUES('older','Older','cloud','finished','standard',1,2)").run();
    old.close();
    const store = openStore(path, manualClock());
    try {
      expect(store.db.prepare("SELECT location_epoch FROM conversations WHERE id='older'").get()).toEqual({ location_epoch: 'epoch-before-the-upgrade' });
      const router = new MethodRouter();
      registerHandoffMethods(router, store, () => { throw new Error('Unexpected run service'); }, createEventLog(store), async () => []);
      const desk = await openFileSession(store, { router, name: 'Never held it' });
      try {
        await expect(reclaim(desk.client, 'older')).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
        expect(store.db.prepare("SELECT location,device_id FROM conversations WHERE id='older'").get()).toEqual({ location: 'cloud', device_id: null });
      } finally { await desk.close(); }
    } finally { store.close(); }
  } finally { dir.remove(); }
});

it('keeps the time of a conversation a computer takes back when the reclaim stops its run', async () => {
  f.queueQuestion();
  await f.backup()();
  f.clock.advance(60 * 60_000);
  expect(await f.desk.client.call('handoff.reclaim', { conversationId: 'notes', clientRequestId: newRequestId() })).toEqual({ ok: true });
  expect(f.db.prepare("SELECT state,error FROM runs WHERE id='run'").get()).toEqual({ state: 'stopped', error: 'restoredElsewhere' });
  expect(f.db.prepare("SELECT updated_at FROM conversations WHERE id='notes'").get()).toEqual({ updated_at: 2 });
});

it('takes the title, index and checkpoint of the first mirror after a reclaim, older ones included', async () => {
  f.queueQuestion();
  writeFileSync(join(f.folder, 'index.json'), JSON.stringify({ version: 1, entries: { notes: { id: 'notes', title: 'Notes', createdAt: 1, updatedAt: 2 } } }));
  await f.backup()();
  expect(await f.desk.client.call('handoff.reclaim', { conversationId: 'notes', clientRequestId: newRequestId() })).toEqual({ ok: true });
  const mirror = (title: string, updatedAt: number, checkpoint: { kept: boolean } | null) => f.desk.client.call('conversations.mirror', {
    id: 'notes', index: { version: 1, entries: { notes: { id: 'notes', title, createdAt: 1, updatedAt } } }, ledgerFromLine: 0,
    lines: [{ id: 'first', role: 'user', content: 'Write the notes', timestamp: 1 }], checkpoint, clientRequestId: newRequestId() });
  // The computer's entry is older than the conversation's time on the server.
  expect(await mirror('Renamed on the computer', 1, { kept: true })).toEqual({ ok: true });
  const row = () => f.db.prepare("SELECT title,status,updated_at FROM conversations WHERE id='notes'").get();
  expect(row()).toEqual({ title: 'Renamed on the computer', status: 'finished', updated_at: 1 });
  expect(JSON.parse(readFileSync(join(f.folder, 'index.json'), 'utf8')).entries.notes.title).toBe('Renamed on the computer');
  expect(JSON.parse(readFileSync(join(f.folder, 'checkpoint.json'), 'utf8'))).toEqual({ kept: true });
  // Later mirrors keep the rule of the newer time.
  expect(await mirror('Older title', 0, null)).toEqual({ ok: true });
  expect(row()).toEqual({ title: 'Renamed on the computer', status: 'finished', updated_at: 1 });
});

it('keeps the mirror files of a conversation whose transfer to the cloud rolls back', async () => {
  const params = methods['handoff.toCloud'].params.parse(toCloud.params);
  const id = params.conversationId;
  const folder = join(f.store.dataDir, 'conversations', id);
  mkdirSync(folder, { recursive: true });
  const mirror = JSON.stringify({ id: 'mirrored', role: 'user', timestamp: 1, content: 'Mirrored line' }) + '\n';
  writeFileSync(join(folder, 'messages.jsonl'), mirror);
  f.db.prepare("INSERT INTO conversations(id,title,location,device_id,status,created_at,updated_at) VALUES(?,'Notes','device',?,'idle',1,2)").run(id, f.deviceId);
  f.db.exec("CREATE TEMP TRIGGER stop_transfer BEFORE INSERT ON settings WHEN NEW.key LIKE 'handoff:revision:%' BEGIN SELECT RAISE(ABORT,'stopped'); END");
  const requestId = newRequestId();
  await expect(f.desk.client.call('handoff.toCloud', { ...params, uploadId: undefined, clientRequestId: requestId, origin: { deviceId: f.deviceId } }))
    .rejects.toMatchObject({ code: RpcErrorCode.internalError });
  expect(readFileSync(join(folder, 'messages.jsonl'), 'utf8')).toBe(mirror);
  expect(f.db.prepare('SELECT location FROM conversations WHERE id=?').get(id)).toEqual({ location: 'device' });
  expect(f.db.prepare('SELECT count(*) AS n FROM handoff_file_ops').get()).toEqual({ n: 0 });
  expect(readdirSync(folder)).toEqual(['messages.jsonl']);
  expect(await f.desk.client.call('handoff.settle', { conversationId: id, locationRevision: 0, requestId })).toEqual({ state: 'rejected' });
});

it('writes no goal file for a transfer to the cloud that rolls back after its goal', async () => {
  const params = methods['handoff.toCloud'].params.parse(toCloud.params);
  const id = params.conversationId;
  const folder = join(f.store.dataDir, 'conversations', id);
  mkdirSync(folder, { recursive: true });
  const mirror = JSON.stringify({ id: 'mirrored', role: 'user', timestamp: 1, content: 'Mirrored line' }) + '\n';
  writeFileSync(join(folder, 'messages.jsonl'), mirror);
  f.db.prepare("INSERT INTO conversations(id,title,location,device_id,status,created_at,updated_at) VALUES(?,'Notes','device',?,'idle',1,2)").run(id, f.deviceId);
  f.db.exec("CREATE TEMP TRIGGER stop_transfer BEFORE INSERT ON goal_state BEGIN SELECT RAISE(ABORT,'stopped'); END");
  await expect(f.desk.client.call('handoff.toCloud', { ...params, uploadId: undefined, clientRequestId: newRequestId(), origin: { deviceId: f.deviceId } }))
    .rejects.toMatchObject({ code: RpcErrorCode.internalError });
  expect(readdirSync(folder)).toEqual(['messages.jsonl']);
  expect(readFileSync(join(folder, 'messages.jsonl'), 'utf8')).toBe(mirror);
  expect(f.db.prepare('SELECT count(*) AS n FROM goal_state').get()).toEqual({ n: 0 });
});

it('installs the goal of a transfer to the cloud after its commit, and at the next start when that fails', async () => {
  const params = methods['handoff.toCloud'].params.parse(toCloud.params);
  const id = params.conversationId;
  const goalFile = join(f.store.dataDir, 'conversations', id, 'goal.json');
  storageFault.renameTarget = goalFile;
  const transfer = { ...params, uploadId: undefined, clientRequestId: newRequestId(), origin: { deviceId: f.deviceId } };
  await expect(f.dispatch('handoff.toCloud', transfer)).rejects.toBeInstanceOf(StorageFailure);
  storageFault.renameTarget = '';
  expect(f.db.prepare('SELECT location FROM conversations WHERE id=?').get(id)).toEqual({ location: 'cloud' });
  expect(existsSync(goalFile)).toBe(false);
  expect(f.db.prepare('SELECT goal_id,armed,rounds_used,elapsed_ms FROM goal_state WHERE conversation_id=?').get(id))
    .toEqual({ goal_id: 'goal-1', armed: 1, rounds_used: 1, elapsed_ms: 5000 });
  const unfinished = { code: RpcErrorCode.fileChangesUnfinished, message: expect.stringContaining('did not finish') };
  await expect(f.desk.client.call('handoff.readCopy', { conversationId: id, offset: 0 })).rejects.toMatchObject(unfinished);
  await expect(f.desk.client.call('handoff.toCloud', transfer)).rejects.toMatchObject(unfinished);
  applyFileOps(f.store);
  expect(JSON.parse(readFileSync(goalFile, 'utf8'))).toEqual(params.package.goal!.state);
  expect(f.db.prepare('SELECT count(*) AS n FROM handoff_file_ops').get()).toEqual({ n: 0 });
  expect(await f.desk.client.call('handoff.readCopy', { conversationId: id, offset: 0 })).toMatchObject({ nextOffset: null });
});

it('returns the error of a completion whose file change fails after its commit and refuses the conversation until the next start', async () => {
  const ledger = join(f.folder, 'messages.jsonl');
  const original = JSON.stringify({ id: 'original', role: 'user', timestamp: 1, content: 'Prepare a report' }) + '\n';
  writeFileSync(ledger, original);
  const requestId = await f.prepareQuestion();
  const moved = readFileSync(join(f.folder, `handoff-${requestId}.jsonl`), 'utf8');
  const completion = { conversationId: 'notes', requestId, clientRequestId: newRequestId() };
  storageFault.renameTarget = ledger;
  await expect(f.dispatch('handoff.toDevice.complete', completion)).rejects.toBeInstanceOf(StorageFailure);
  storageFault.renameTarget = '';
  const unfinished = { code: RpcErrorCode.fileChangesUnfinished, message: expect.stringContaining('did not finish') };
  // The same request asked again, and every other handoff request of the conversation, get the error.
  await expect(f.desk.client.call('handoff.toDevice.complete', completion)).rejects.toMatchObject(unfinished);
  await expect(f.cancel(requestId)).rejects.toMatchObject(unfinished);
  await expect(f.desk.client.call('handoff.reclaim', { conversationId: 'notes', clientRequestId: newRequestId() })).rejects.toMatchObject(unfinished);
  // The computer mirrors the conversation again at its next connection.
  await expect(f.desk.client.call('conversations.mirror', { id: 'notes', index: { version: 1, entries: { notes: { id: 'notes', title: 'Notes', createdAt: 1, updatedAt: 9 } } },
    ledgerFromLine: 0, lines: [{ id: 'original', role: 'user', timestamp: 1, content: 'Prepare a report' }], checkpoint: null, clientRequestId: newRequestId() }))
    .rejects.toMatchObject(unfinished);
  await expect(f.desk.client.call('conversations.mirror.chunk', { ...mirrorChunk.params, conversationId: 'notes', clientRequestId: newRequestId() }))
    .rejects.toMatchObject(unfinished);
  expect(f.db.prepare("SELECT count(*) AS n FROM mirror_chunks WHERE conversation_id='notes'").get()).toEqual({ n: 0 });
  // A later commit carries out its own file changes and leaves the unfinished ones for the next start.
  const other = join(f.store.dataDir, 'conversations', 'other');
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, 'draft.json'), '{}');
  f.store.transaction(() => renameAfterCommit(f.store, 'other', 'draft.json', 'final.json'));
  expect(readdirSync(other)).toEqual(['final.json']);
  expect(readFileSync(ledger, 'utf8')).toBe(original);
  expect(f.db.prepare("SELECT count(*) AS n FROM handoff_file_ops WHERE conversation_id='notes'").get()).not.toEqual({ n: 0 });
  applyFileOps(f.store);
  expect(readFileSync(ledger, 'utf8')).toBe(moved);
  expect(f.db.prepare('SELECT count(*) AS n FROM handoff_file_ops').get()).toEqual({ n: 0 });
  expect(await f.desk.client.call('handoff.toDevice.complete', completion)).toEqual({ ok: true });
});

it('starts no run of a transferred conversation and refuses its run requests while its file changes wait for the next start', async () => {
  const params = methods['handoff.toCloud'].params.parse(toCloud.params);
  const id = params.conversationId;
  const folder = join(f.store.dataDir, 'conversations', id);
  mkdirSync(folder, { recursive: true });
  const mirror = JSON.stringify({ id: 'mirrored', role: 'user', timestamp: 1, content: 'Mirrored line' }) + '\n';
  writeFileSync(join(folder, 'messages.jsonl'), mirror);
  f.db.prepare("INSERT INTO conversations(id,title,location,device_id,status,created_at,updated_at) VALUES(?,'Notes','device',?,'idle',1,2)").run(id, f.deviceId);
  storageFault.renameTarget = join(folder, 'messages.jsonl');
  await expect(f.dispatch('handoff.toCloud', { ...params, uploadId: undefined, clientRequestId: newRequestId(), origin: { deviceId: f.deviceId } }))
    .rejects.toBeInstanceOf(StorageFailure);
  storageFault.renameTarget = '';
  await vi.advanceTimersByTimeAsync(0);
  expect(readFileSync(join(folder, 'messages.jsonl'), 'utf8')).toBe(mirror);
  expect(f.db.prepare('SELECT source,state,started_at FROM runs WHERE conversation_id=?').all(id)).toEqual([{ source: 'handoff', state: 'queued', started_at: null }]);
  const runId = String(f.db.prepare('SELECT id FROM runs WHERE conversation_id=?').get(id)!.id);
  f.db.prepare("INSERT INTO approvals(id,run_id,conversation_id,tool_use_id,summary,revision,state,created_at) VALUES('approval',?,?,'tool-a','Run',0,'pending',1)").run(runId, id);
  f.db.prepare("INSERT INTO questions(id,run_id,conversation_id,tool_use_id,prompt,revision,state,created_at) VALUES('question',?,?,'tool-q','{}',0,'pending',1)").run(runId, id);
  f.db.prepare("INSERT INTO external_ops(id,run_id,conversation_id,tool_use_id,tool_name,input_digest,state,revision,started_at) VALUES('op',?,?,'tool-o','http_fetch','x','uncertain',0,1)").run(runId, id);
  const unfinished = { code: RpcErrorCode.fileChangesUnfinished, message: expect.stringContaining('did not finish') };
  const client = f.desk.client;
  await expect(client.call('tasks.send', { conversationId: id, message: 'Go on', clientRequestId: newRequestId() })).rejects.toMatchObject(unfinished);
  await expect(client.call('tasks.stop', { conversationId: id, clientRequestId: newRequestId() })).rejects.toMatchObject(unfinished);
  await expect(client.call('goals.continue', { conversationId: id, clientRequestId: newRequestId() })).rejects.toMatchObject(unfinished);
  // Attachments of a message go into the conversation's folder only once its file changes have finished.
  const begin = (request: { conversationId?: string }) => f.router.check('uploads.begin', { ...request, files: [], clientRequestId: newRequestId() }, f.desk.device);
  expect(() => begin({ conversationId: id })).toThrow(expect.objectContaining(unfinished));
  expect(() => begin({})).not.toThrow();
  await expect(client.call('goals.set', { conversationId: id, objective: 'Go on', clientRequestId: newRequestId() })).rejects.toMatchObject(unfinished);
  await expect(client.call('goals.pause', { conversationId: id, goalId: 'goal-1', clientRequestId: newRequestId() })).rejects.toMatchObject(unfinished);
  await expect(client.call('goals.resume', { conversationId: id, goalId: 'goal-1', clientRequestId: newRequestId() })).rejects.toMatchObject(unfinished);
  await expect(client.call('goals.clear', { conversationId: id, goalId: 'goal-1', clientRequestId: newRequestId() })).rejects.toMatchObject(unfinished);
  await expect(client.call('approvals.decide', { approvalId: 'approval', revision: 0, allow: true, clientRequestId: newRequestId() })).rejects.toMatchObject(unfinished);
  await expect(client.call('questions.answer', { questionId: 'question', revision: 0, answer: 'Yes', clientRequestId: newRequestId() })).rejects.toMatchObject(unfinished);
  await expect(client.call('outcomes.resolve', { opId: 'op', revision: 0, choice: 'completed', clientRequestId: newRequestId() })).rejects.toMatchObject(unfinished);
  expect(f.db.prepare('SELECT state,started_at FROM runs WHERE id=?').get(runId)).toEqual({ state: 'queued', started_at: null });
});

it('removes the transferred files no recorded change names at the next start', async () => {
  const folder = join(f.store.dataDir, 'conversations', 'moved');
  mkdirSync(folder, { recursive: true });
  // A transfer whose process stopped before its commit left these.
  for (const name of ['messages.jsonl.incoming', 'goal.json.incoming.new', 'index.json.incoming']) writeFileSync(join(folder, name), 'left');
  writeFileSync(join(folder, 'messages.jsonl'), 'kept\n');
  // A committed change whose rename waits for the next start.
  writeFileSync(join(f.folder, 'index.json.incoming'), '{"renamed":true}');
  storageFault.renameTarget = join(f.folder, 'index.json');
  expect(() => f.store.transaction(() => renameAfterCommit(f.store, 'notes', 'index.json.incoming', 'index.json'))).toThrow('Storage is full');
  storageFault.renameTarget = '';
  applyFileOps(f.store);
  expect(readdirSync(folder)).toEqual(['messages.jsonl']);
  expect(readFileSync(join(f.folder, 'index.json'), 'utf8')).toBe('{"renamed":true}');
  expect(readdirSync(f.folder).filter(name => name.includes('.incoming'))).toEqual([]);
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

/** A run of the message 'first' that waits for its turn. */
function queueFirst(source: 'user' | 'handoff') {
  addInput(f.store, 'notes', { messageId: 'first', source: 'user', hidden: false, content: 'First note', timestamp: 1 });
  takeInput(f.store, 'notes', 'first', 'first');
  f.db.prepare("INSERT INTO runs(id,conversation_id,source,state,input_id) VALUES('first','notes',?,'queued','first')").run(source);
  f.db.exec("INSERT INTO run_queue(run_id,enqueued_seq,enqueued_at) VALUES('first',1,1)");
}

it('returns a message whose run has not started', async () => {
  queueFirst('user');
  expect(await f.desk.client.call('tasks.stop', { conversationId: 'notes', clientRequestId: newRequestId() }))
    .toMatchObject({ queuedInputs: [{ id: 'first', text: 'First note', timestamp: 1 }] });
});

const movedRunState = async () => {
  await f.requestReady(newRequestId());
  const rows = f.db.prepare("SELECT data FROM handoff_packages WHERE conversation_id='notes' ORDER BY offset").all();
  const { package: packet } = JSON.parse(Buffer.concat(rows.map(row => row.data as Uint8Array)).toString()) as { package: { files: Record<string, string> } };
  return projectLedger({ ledgerText: packet.files['messages.jsonl'] }).messages.map(({ id, runState }) => ({ id, runState }));
};

it.each([
  ['approval', 'suspended'], ['question', 'suspended'], ['localStep', 'suspended'],
  ['login', 'running'], ['verification', 'running'], ['payment', 'running'], ['retry', 'running'],
] as const)('moves a run that waits (%s) as unfinished, and as interrupted once the user stopped it', async (wait, runState) => {
  writeFileSync(join(f.folder, 'messages.jsonl'), [
    { id: 'earlier', role: 'user', timestamp: 1, content: 'Plan the week', loopId: 'old', runState: 'stoppedForHandoff' },
    { id: 'original', role: 'user', timestamp: 2, content: 'Prepare a report', loopId: 'run', runState },
    { id: 'reply', role: 'assistant', timestamp: 3, content: 'Reading the notes', loopId: 'run' },
  ].map(message => JSON.stringify(message) + '\n').join(''));
  const retry = wait === 'retry';
  f.db.prepare("INSERT INTO runs(id,conversation_id,source,state,waiting_for,started_at) VALUES('run','notes','user',?,?,1)")
    .run(retry ? 'queued' : 'waiting', retry ? null : wait);
  if (retry) f.db.exec("INSERT INTO run_queue(run_id,enqueued_seq,enqueued_at) VALUES('run',1,1)");
  else if (wait === 'question') {
    f.db.exec("INSERT INTO questions(id,run_id,conversation_id,tool_use_id,prompt,revision,state,created_at) VALUES('wait','run','notes','call','{}',0,'pending',1)");
  } else {
    f.db.prepare("INSERT INTO approvals(id,run_id,conversation_id,tool_use_id,summary,detail,revision,state,created_at) VALUES('wait','run','notes','call','Wait',?,0,'pending',1)")
      .run(JSON.stringify({ kind: wait }));
  }
  const earlier = { id: 'earlier', runState: 'stoppedForHandoff' };
  const reply = { id: 'reply', runState: undefined };
  expect(await movedRunState()).toEqual([earlier, { id: 'original', runState }, reply]);
  // Stopping takes the move back as well; the next one carries the stop.
  await f.desk.client.call('tasks.stop', { conversationId: 'notes', clientRequestId: newRequestId() });
  expect(await movedRunState()).toEqual([earlier, { id: 'original', runState: 'interrupted' }, reply]);
});

it('returns the unstarted run before the remaining queue', async () => {
  queueFirst('handoff');
  f.service.queueHandoffInputs('notes', [f.input], 'Continue');
  expect(f.service.stopConversation('notes')).toEqual([{ id: 'first', text: 'First note', timestamp: 1 }, f.input]);
});

it('installs the moved ledger at the next start when the daemon stops between the completion and its rename', async () => {
  const ledger = join(f.folder, 'messages.jsonl');
  writeFileSync(ledger, JSON.stringify({ id: 'original', role: 'user', timestamp: 1, content: 'Prepare a report' }) + '\n');
  const requestId = await f.prepareQuestion();
  const moved = readFileSync(join(f.folder, `handoff-${requestId}.jsonl`), 'utf8');
  storageFault.renameTarget = ledger;
  await expect(f.dispatch('handoff.toDevice.complete', { conversationId: 'notes', requestId, clientRequestId: newRequestId() }))
    .rejects.toBeInstanceOf(StorageFailure);
  storageFault.renameTarget = '';
  expect(f.db.prepare("SELECT location FROM conversations WHERE id='notes'").get()).toEqual({ location: 'device' });
  applyFileOps(f.store);
  expect(readFileSync(ledger, 'utf8')).toBe(moved);
  expect(readdirSync(f.folder).filter(name => name.startsWith('handoff-'))).toEqual([]);
  expect(await f.complete(requestId)).toEqual({ ok: true });
});

it('restores the cloud run and question when the final SQLite cursor fails', async () => {
  const ledger = join(f.folder, 'messages.jsonl');
  const original = JSON.stringify({ id: 'original', role: 'user', timestamp: 1, content: 'Prepare a report' }) + '\n';
  writeFileSync(ledger, original);
  const requestId = await f.prepareQuestion();
  f.db.function('disk_full', () => { throw Object.assign(new Error('Storage is full'), { code: 'SQLITE_FULL' }); });
  f.db.exec('CREATE TEMP TRIGGER full_mirror BEFORE INSERT ON conversation_mirrors BEGIN SELECT disk_full(); END');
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
