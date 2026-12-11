// @vitest-environment happy-dom
import { createReadStream, createWriteStream, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { methods } from '@abu/protocol';
import { useChatStore } from '@/stores/chatStore';
import { drainQueuedInputs, getQueuedInputs } from '@/core/agent/userInputQueue';
import { createConversationPaths } from '@/core/session/conversationPaths';
import { testStore } from '../../../server/src/testing/fixtures';
import { newRequestId } from '../../../server/src/testing/linkFixture';
import { createEventLog } from '../../../server/src/link/events';
import { MethodRouter } from '../../../server/src/link/session';
import { registerHandoffMethods } from '../../../server/src/daemon/handoff';
import { registerMirrorMethods } from '../../../server/src/daemon/mirrors';
import { createTasks, registerTaskMethods } from '../../../server/src/daemon/workspaces';
import { RunService } from '../../../server/src/daemon/runs';
import { LocalEnvDriver } from '../../../server/src/daemon/testing/localEnvDriver';
import { openFileSession } from '../../../server/src/daemon/testing/fileServer';
import { createPayload } from '../../../server/src/backup/create';
import { unpackPayload } from '../../../server/src/backup/verify';
import { prepareRestoreDatabase } from '../../../server/src/backup/restore';
import { getSetting } from '../../../server/src/store/settings';
import { openStore, type Store } from '../../../server/src/store/store';
import packet from '../../../protocol/fixtures/v1/handoff.toCloud.request.json';
import { resumePendingHandoffs, useHandoffStore } from './handoff';

// A server restored from a portable backup and the computer that kept working after that
// backup: the computer's renderer steps against the real server methods, RunService, SQLite
// and backup code. Only the desktop's connection and conversation index are in memory.

const host = vi.hoisted(() => ({
  serverId: '', deviceId: '', dataEpoch: '', call: vi.fn(),
  entry: { id: 'conversation-2', title: 'Notes', createdAt: 1, updatedAt: 2, messageCount: 1, readOnly: false },
}));
vi.mock('./connection', () => ({ cloudConnection: {
  getSnapshot: () => ({ status: 'connected', server: host }),
  connectionClock: () => ({ hello: { dataEpoch: host.dataEpoch }, correction: 0 }),
  call: host.call,
} }));
vi.mock('@/core/session/conversationStorage', async original => ({ ...await original(),
  loadIndex: async () => ({ entries: { [host.entry.id]: host.entry } }), flushIndex: async () => {},
  updateIndexEntry: async (entry: typeof host.entry) => { host.entry = entry; },
}));
// The computer's conversation files.
const files = vi.hoisted(() => new Map<string, string>());
vi.mock('@/core/session/conversationFsRenderer', async original => {
  const { rendererConversationFs: fs } = await original<typeof import('@/core/session/conversationFsRenderer')>();
  return { rendererConversationFs: { ...fs,
    exists: async (path: string) => files.has(path) || fs.exists(path),
    readTextFile: async (path: string) => files.get(path) ?? fs.readTextFile(path),
  } };
});

const id = 'conversation-2';

async function connect(store: Store) {
  const events = createEventLog(store);
  const router = new MethodRouter();
  const service = await RunService.start({ store, events: () => events, deviceTools: () => [],
    settings: () => ({ revision: 1, settings: { language: 'en-US', activeModel: { providerId: 'p', modelId: 'm' } } }),
    cpus: 2, totalMemoryBytes: 4 * 1024 ** 3, imageVersion: 'test', resourceDir: store.dataDir,
    envDriver: new LocalEnvDriver(join(store.dataDir, 'env')), workerPath: join(store.dataDir, 'worker.mjs'),
    egress: () => { throw new Error('Unexpected worker'); } });
  registerHandoffMethods(router, store, () => service, events, async () => []);
  registerTaskMethods(router, createTasks(store, () => service));
  registerMirrorMethods(router, store, events);
  const desk = await openFileSession(store, { router, events });
  /** The desktop's connection now reaches this server. */
  const use = () => {
    host.serverId = desk.identity.serverId;
    host.deviceId = desk.device.deviceId;
    host.dataEpoch = String(getSetting(store, 'dataEpoch'));
    host.call.mockImplementation(desk.client.call.bind(desk.client));
  };
  const ready = async (request: () => Promise<unknown>) => {
    const event = Promise.withResolvers<void>();
    const off = events.listen(e => { if (e.type === 'handoff.pendingChanged') event.resolve(); });
    try { await request(); await event.promise; } finally { off(); }
  };
  return { desk, events, service, use, ready, close: async () => { await desk.close(); await service.halt(); } };
}

async function snapshot(store: Store) {
  const scratch = mkdtempSync(join(store.dataDir, 'snapshot-'));
  const staged = mkdtempSync(join(store.dataDir, 'verified-'));
  const info = { originalSize: 0, manifestSha256: '' };
  const file = join(scratch, 'payload.gz');
  await pipeline(createPayload(store, scratch, true, '1', info), createGzip(), createWriteStream(file));
  await unpackPayload(createReadStream(file), staged, info.originalSize);
  return staged;
}

/** Restores the portable backup in `staged` and serves it. */
async function restore(store: Store, staged: string, clock: () => number) {
  prepareRestoreDatabase(store, staged, false);
  const copy = openStore(join(staged, 'abu.db'), clock);
  const restored = await connect(copy);
  restored.use();
  return { ...restored, store: copy, close: async () => { await restored.close(); copy.close(); } };
}

const location = async (call: typeof host.call) =>
  ((await call('conversations.list', {})) as { items: { id: string; location: string; deviceId?: string }[] }).items.find(item => item.id === id);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1800000000000);
  host.entry = { ...host.entry, readOnly: false };
  useChatStore.setState({ conversationIndex: { [id]: host.entry } });
  useHandoffStore.setState({ conversations: {}, outgoing: {}, incoming: {}, installed: {}, epochs: {} });
});
afterEach(() => {
  files.clear();
  drainQueuedInputs(id);
  vi.useRealTimers();
});

it('stops the cloud run of a conversation the computer took back after the backup the server was restored from', async () => {
  const { store, dispose, clock } = testStore();
  const live = await connect(store);
  try {
    live.use();
    const deviceId = host.deviceId;
    store.db.prepare("INSERT INTO conversations(id,title,location,status,permission_mode,origin_device_id,created_at,updated_at) VALUES(?,'Notes','cloud','waiting','standard',?,1,2)").run(id, deviceId);
    store.db.prepare("INSERT INTO runs(id,conversation_id,source,state,waiting_for,started_at) VALUES('work',?,'user','waiting','question',1)").run(id);
    store.db.prepare("INSERT INTO questions(id,run_id,conversation_id,tool_use_id,prompt,revision,state,created_at) VALUES('q','work',?,'ask','{}',0,'pending',1)").run(id);
    mkdirSync(join(store.dataDir, 'conversations', id, 'runs'), { recursive: true });
    writeFileSync(join(store.dataDir, 'conversations', id, 'runs', 'work.json'), JSON.stringify({ message: 'Review the notes', hidden: false }));
    // The computer saw this server's data before the backup.
    await resumePendingHandoffs();
    expect(useHandoffStore.getState().epochs).toEqual({ [host.serverId]: host.dataEpoch });
    const requestId = newRequestId();
    await live.ready(() => live.desk.client.call('handoff.toDevice.request', { conversationId: id, deviceId, clientRequestId: requestId }));
    const staged = await snapshot(store);
    // After the backup the move back completes and the computer goes on writing.
    expect(await live.desk.client.call('handoff.toDevice.complete', { conversationId: id, requestId, clientRequestId: newRequestId() })).toEqual({ ok: true });
    await live.close();
    const lines = [
      { id: 'first', role: 'user', content: 'Review the notes', timestamp: 1 },
      { id: 'newer', role: 'user', content: 'Written on the computer after the backup', timestamp: 3 },
    ];
    files.set(createConversationPaths('/Users/testuser/.abu').messagesPath(id), lines.map(line => JSON.stringify(line) + '\n').join(''));
    const restored = await restore(store, staged, clock);
    try {
      expect(await location(host.call)).toMatchObject({ location: 'cloud' });
      await resumePendingHandoffs();
      // The server's copy of the conversation is the computer's, from its first line.
      expect(await location(host.call)).toMatchObject({ location: 'device', deviceId, receivedLines: 2 });
      expect(readFileSync(join(restored.store.dataDir, 'conversations', id, 'messages.jsonl'), 'utf8')).toContain('Written on the computer after the backup');
      expect(restored.store.db.prepare("SELECT state,error FROM runs WHERE id='work'").get()).toEqual({ state: 'stopped', error: 'restoredElsewhere' });
      expect(restored.store.db.prepare("SELECT state FROM questions WHERE id='q'").get()).toEqual({ state: 'cancelled' });
      expect(await host.call('handoff.pending', {})).toEqual({ items: [], nextAfter: null });
      expect(await host.call('handoff.toDevice.complete', { conversationId: id, requestId, clientRequestId: newRequestId() })).toEqual({ state: 'cancelled' });
      expect(host.entry.readOnly).toBe(false);
      expect(useHandoffStore.getState().epochs).toEqual({ [host.serverId]: host.dataEpoch });
    } finally { await restored.close(); }
  } finally { await live.close(); dispose(); }
});

it('settles a transfer to the cloud against backups taken before and after it, leaving one place in charge', async () => {
  const { store, dispose, clock } = testStore();
  const live = await connect(store);
  try {
    live.use();
    const deviceId = host.deviceId;
    store.db.prepare("INSERT INTO conversations(id,title,location,status,origin_device_id,permission_mode,created_at,updated_at) VALUES(?,'Notes','cloud','finished',?,'standard',1,2)").run(id, deviceId);
    await resumePendingHandoffs();
    const earlier = await snapshot(store);
    const move = newRequestId();
    await live.ready(() => live.desk.client.call('handoff.toDevice.request', { conversationId: id, deviceId, clientRequestId: move }));
    await live.desk.client.call('handoff.toDevice.complete', { conversationId: id, requestId: move, clientRequestId: newRequestId() });
    const requestId = newRequestId();
    const base = methods['handoff.toCloud'].params.parse(packet.params);
    const params = { ...base, locationRevision: 1, clientRequestId: requestId, origin: { deviceId }, uploadId: undefined, package: { ...base.package, goal: null } };
    await live.desk.client.call('handoff.toCloud', params);
    const later = await snapshot(store);
    await live.close();
    const outgoing = { [id]: { serverId: host.serverId, deviceId, requestId, queuedInputs: params.package.queuedInputs! } };

    // The backup from before the transfer: the server never received it, so the computer keeps the conversation.
    host.entry = { ...host.entry, readOnly: true };
    useHandoffStore.setState({ outgoing });
    const before = await restore(store, earlier, clock);
    try {
      await resumePendingHandoffs();
      expect(await host.call('handoff.settle', { requestId })).toEqual({ state: 'abandoned' });
      expect(await location(host.call)).toMatchObject({ location: 'device', deviceId });
      expect(host.entry.readOnly).toBe(false);
      expect(getQueuedInputs(id).map(input => input.text)).toContain('Check the numbers.');
    } finally { await before.close(); }

    // The backup from after the transfer: the cloud has the conversation, and the computer reads it there.
    drainQueuedInputs(id);
    host.call.mockClear();
    host.entry = { ...host.entry, readOnly: true };
    useHandoffStore.setState({ outgoing });
    const after = await restore(store, later, clock);
    try {
      await resumePendingHandoffs();
      expect(await host.call('handoff.settle', { requestId })).toEqual({ state: 'accepted' });
      expect(await location(host.call)).toMatchObject({ location: 'cloud' });
      expect(host.entry.readOnly).toBe(true);
      expect(host.call).not.toHaveBeenCalledWith('handoff.reclaim', expect.anything());
      // A conversation that left the cloud after its receipt was accepted is answered as abandoned.
      await after.desk.client.call('handoff.reclaim', { conversationId: id, clientRequestId: newRequestId() });
      expect(await host.call('handoff.settle', { requestId })).toEqual({ state: 'abandoned' });
    } finally { await after.close(); }
  } finally { await live.close(); dispose(); }
});
