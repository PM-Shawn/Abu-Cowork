// @vitest-environment happy-dom
import { createReadStream, createWriteStream, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { methods, RpcErrorCode } from '@abu/protocol';
import { useChatStore } from '@/stores/chatStore';
import { dequeueNextUserInput, drainQueuedInputs, enqueueUserInputWithId, getQueuedInputs, isUserInputQueuePaused, resumeUserInputQueue } from '@/core/agent/userInputQueue';
import { useTaskExecutionStore } from '@/stores/taskExecutionStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { pendingDatabase } from '@/test/pendingDatabase';
import { decideQueuedInput, dispatchQueuedInput, restorePendingInputs, savePausedInputs } from './opRunner';
import { followLiveOutput } from './liveOutput';
import { cloudConnection } from './connection';
import { createConversationPaths } from '@/core/session/conversationPaths';
import { testStore } from '../../../server/src/testing/fixtures';
import { newRequestId } from '../../../server/src/testing/linkFixture';
import { createEventLog } from '../../../server/src/link/events';
import { registerCoreMethods } from '../../../server/src/link/coreMethods';
import { MethodRouter, SessionRegistry } from '../../../server/src/link/session';
import { TransferRegistry } from '../../../server/src/link/transfers';
import { getLanguageSetting, setLanguage } from '@/i18n';
import { appendMessage, flushWrites, loadMessages } from '@/core/session/conversationStorage';
import { registerHandoffMethods } from '../../../server/src/daemon/handoff';
import { registerMirrorMethods } from '../../../server/src/daemon/mirrors';
import { needsEnvironmentCleanup } from '../../../server/src/daemon/queue';
import { createTasks, registerTaskMethods } from '../../../server/src/daemon/workspaces';
import { RunService, registerRunMethods, startedRunService } from '../../../server/src/daemon/runs';
import { LocalConnectorDriver, LocalEnvDriver } from '../../../server/src/daemon/testing/localEnvDriver';
import { openFileSession } from '../../../server/src/daemon/testing/fileServer';
import { createPayload } from '../../../server/src/backup/create';
import { unpackPayload } from '../../../server/src/backup/verify';
import { prepareRestoreDatabase } from '../../../server/src/backup/restore';
import { DATA_EPOCH_SQL, getSetting, setSetting } from '../../../server/src/store/settings';
import { registerDevice, removeDevices } from '../../../server/src/store/devices';
import { openStore, type Store } from '../../../server/src/store/store';
import { PENDING_MIRROR_PREFIX } from '../../../server/src/daemon/mirrors';
import packet from '../../../protocol/fixtures/v1/handoff.toCloud.request.json';
import { handoffToCloud, resumePendingHandoffs, useHandoffStore } from './handoff';
import { setWritableOn } from './handoffStore';
import { allowConversationMirror, watchConversationMirrors } from './conversationMirror';
import { CloudDisconnectedError, type CloudClient, type PairedServer } from './client';

// A server restored from a portable backup and the computer that kept working after that
// backup: the computer's renderer steps against the real server methods, RunService, SQLite
// and backup code. Only the desktop's connection and conversation index are in memory.

type Entry = { id: string; title: string; createdAt: number; updatedAt: number; messageCount: number; readOnly: boolean;
  importedFrom?: { schemaVersion: number; importedAt: number } };
const host = vi.hoisted(() => ({
  serverId: '', deviceId: '', dataEpoch: '', call: vi.fn(),
  entry: { id: 'conversation-2', title: 'Notes', createdAt: 1, updatedAt: 2, messageCount: 1, readOnly: false } as Entry,
  /** The computer's other conversations. */
  others: {} as Record<string, Entry>,
}));
vi.mock('./connection', () => ({ cloudConnection: {
  prepareRuns: async () => {},
  getSnapshot: () => ({ status: 'connected', revision: 1, server: host, dataEpoch: host.dataEpoch }),
  connectionClock: () => ({ hello: { dataEpoch: host.dataEpoch, capabilities: ['liveOutput'] }, correction: 0 }),
  onOutput: () => () => {},
  on: () => ({
    prepareCall: (method: string, params: unknown) => ({ line: JSON.stringify(params), send: () => host.call(method, params) }),
    call: host.call,
  }),
} }));
vi.mock('@/core/session/conversationStorage', async original => ({ ...await original(),
  loadIndex: async () => ({ entries: { [host.entry.id]: host.entry, ...host.others } }), flushIndex: async () => {},
  updateIndexEntry: async (entry: Entry) => {
    if (entry.id === host.entry.id) host.entry = JSON.parse(JSON.stringify(entry));
    else host.others[entry.id] = entry;
  },
}));
// The computer's conversation files.
const files = vi.hoisted(() => new Map<string, string>());
vi.mock('@/core/session/conversationFsRenderer', async original => {
  const { rendererConversationFs: fs } = await original<typeof import('@/core/session/conversationFsRenderer')>();
  return { rendererConversationFs: { ...fs,
    exists: async (path: string) => files.has(path) || fs.exists(path),
    readTextFile: async (path: string) => files.get(path) ?? fs.readTextFile(path),
    atomicWriteText: async (path: string, content: string) => { files.set(path, content); },
    appendText: async (path: string, content: string) => { files.set(path, (files.get(path) ?? '') + content); },
    remove: async (path: string) => { files.delete(path); },
  } };
});

const id = 'conversation-2';

class OpeningDriver extends LocalEnvDriver {
  readonly started = Promise.withResolvers<void>();
  readonly release = Promise.withResolvers<void>();

  override async create(...args: Parameters<LocalEnvDriver['create']>) {
    this.started.resolve();
    await this.release.promise;
    return super.create(...args);
  }
}

/** Serves `store`; the run service counts as started once `started` says so, as `startDaemon` serves it. */
async function connect(store: Store, started = () => true, envDriver = new LocalEnvDriver(join(store.dataDir, 'env'))) {
  const events = createEventLog(store);
  const router = new MethodRouter();
  const service = await RunService.start({ store, events: () => events, deviceTools: () => [],
    settings: () => ({ revision: 1, settings: { language: 'en-US', permissionMode: 'standard', activeModel: { providerId: 'p', modelId: 'm' } } }),
    connectors: () => [], connectorDriver: async () => new LocalConnectorDriver(join(store.dataDir, 'connector-environments')),
    cpus: 2, totalMemoryBytes: 4 * 1024 ** 3, imageVersion: 'test', resourceDir: store.dataDir,
    envDriver, workerPath: join(store.dataDir, 'worker.mjs'),
    egress: () => { throw new Error('Unexpected worker'); } });
  const runs = startedRunService(() => started() ? service : undefined);
  registerCoreMethods(router, { store, registry: new SessionRegistry(), transfers: new TransferRegistry(store.now, () => 0), gate: () => undefined });
  registerHandoffMethods(router, store, runs, events, async () => []);
  registerRunMethods(router, () => service);
  registerTaskMethods(router, createTasks(store, runs));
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
  return { desk, events, router, service, use, ready, close: async () => { await desk.close(); await service.halt(); } };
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
async function restore(store: Store, staged: string, clock: () => number, envDriver?: LocalEnvDriver) {
  prepareRestoreDatabase(store, staged, false);
  const copy = openStore(join(staged, 'abu.db'), clock);
  const restored = await connect(copy, undefined, envDriver);
  restored.use();
  return { ...restored, store: copy, close: async () => { await restored.close(); copy.close(); } };
}

const location = async (call: typeof host.call) =>
  ((await call('conversations.list', {})) as { items: { id: string; location: string; deviceId?: string }[] }).items.find(item => item.id === id);
/** What the computer records of the server it checked last: its data number and the cursor of the deletions it read. */
const checked = () => ({ [host.serverId]: { dataEpoch: host.dataEpoch, deletedCursor: expect.any(Number) } });

let database: ReturnType<typeof pendingDatabase>;
beforeEach(() => {
  database = pendingDatabase();
  vi.stubGlobal('__ABU_SHELL__', { cloud: async (action: string, request: Record<string, unknown>) =>
    ({ ok: true, value: action === 'mirror.watch' ? null : action === 'operations.list' ? [] : database.dispatch(action, request) }) });
  vi.useFakeTimers();
  vi.setSystemTime(1800000000000);
  host.entry = { ...host.entry, readOnly: false };
  host.others = {};
  useChatStore.setState({ conversationIndex: { [id]: host.entry }, conversations: {} });
  useHandoffStore.setState({ conversations: {}, moveBacks: {}, outgoing: {}, epochs: {}, sent: {}, writableOn: {}, serverConversations: {} });
});
afterEach(() => {
  vi.unstubAllGlobals();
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
    store.db.prepare(`INSERT INTO conversations(id,title,location,location_epoch,status,permission_mode,origin_device_id,created_at,updated_at)
      VALUES(?,'Notes','cloud',${DATA_EPOCH_SQL},'waiting','standard',?,1,2)`).run(id, deviceId);
    store.db.prepare("INSERT INTO runs(id,conversation_id,source,state,waiting_for,started_at) VALUES('work',?,'user','waiting','question',1)").run(id);
    store.db.prepare("INSERT INTO questions(id,run_id,conversation_id,tool_use_id,prompt,revision,state,created_at) VALUES('q','work',?,'ask','{}',0,'pending',1)").run(id);
    mkdirSync(join(store.dataDir, 'conversations', id, 'runs'), { recursive: true });
    writeFileSync(join(store.dataDir, 'conversations', id, 'runs', 'work.json'), JSON.stringify({ message: 'Review the notes', hidden: false }));
    // The computer saw this server's data before the backup, with a read-only copy of the conversation in the cloud.
    host.entry = { ...host.entry, readOnly: true };
    await resumePendingHandoffs();
    expect(useHandoffStore.getState().epochs).toEqual(checked());
    const requestId = newRequestId();
    await live.ready(() => live.desk.client.call('handoff.toDevice.request', { conversationId: id, deviceId, clientRequestId: requestId }));
    const staged = await snapshot(store);
    // After the backup the move back completes and the computer goes on writing.
    expect(await live.desk.client.call('handoff.toDevice.complete', { conversationId: id, requestId, clientRequestId: newRequestId() })).toEqual({ ok: true });
    host.entry = { ...host.entry, readOnly: false };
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
      expect(restored.store.db.prepare("SELECT state,error FROM runs WHERE id='work'").get()).toEqual({ state: 'stopped', error: null });
      expect(restored.store.db.prepare("SELECT state FROM questions WHERE id='q'").get()).toEqual({ state: 'cancelled' });
      expect(await host.call('handoff.pending', {})).toEqual({ items: [], nextAfter: null });
      expect(await host.call('handoff.toDevice.complete', { conversationId: id, requestId, clientRequestId: newRequestId() })).toEqual({ state: 'cancelled' });
      expect(host.entry.readOnly).toBe(false);
      expect(useHandoffStore.getState().epochs).toEqual(checked());
    } finally { await restored.close(); }
  } finally { await live.close(); dispose(); }
});

it('settles a transfer to the cloud against backups taken before and after it, leaving one place in charge', async () => {
  const { store, dispose, clock } = testStore();
  const original = new OpeningDriver(join(store.dataDir, 'env'));
  const live = await connect(store, undefined, original);
  try {
    live.use();
    const deviceId = host.deviceId;
    store.db.prepare(`INSERT INTO conversations(id,title,location,location_epoch,status,origin_device_id,permission_mode,created_at,updated_at)
      VALUES(?,'Notes','cloud',${DATA_EPOCH_SQL},'finished',?,'standard',1,2)`).run(id, deviceId);
    host.entry = { ...host.entry, readOnly: true };
    await resumePendingHandoffs();
    const earlier = await snapshot(store);
    const move = newRequestId();
    await live.ready(() => live.desk.client.call('handoff.toDevice.request', { conversationId: id, deviceId, clientRequestId: move }));
    await live.desk.client.call('handoff.toDevice.complete', { conversationId: id, requestId: move, clientRequestId: newRequestId() });
    const requestId = newRequestId();
    const base = methods['handoff.toCloud'].params.parse(packet.params);
    const params = { ...base, locationRevision: 1, clientRequestId: requestId, origin: { deviceId }, uploadId: undefined, package: { ...base.package, goal: null } };
    await live.desk.client.call('handoff.toCloud', params);
    // Take the backup while the source server is allocating the environment.
    await original.started.promise;
    expect(needsEnvironmentCleanup(store, id)).toBe(true);
    const later = await snapshot(store);
    original.release.resolve();
    await live.close();
    const outgoing = { [id]: { serverId: host.serverId, deviceId, requestId, locationRevision: 1, queuedInputs: params.package.queuedInputs! } };

    // The backup from before the transfer: the server never received it, so the computer keeps the conversation.
    host.entry = { ...host.entry, readOnly: true };
    useHandoffStore.setState({ outgoing });
    const before = await restore(store, earlier, clock);
    try {
      await resumePendingHandoffs();
      expect(await host.call('handoff.settle', { conversationId: id, locationRevision: 1, requestId })).toEqual({ state: 'abandoned' });
      expect(await location(host.call)).toMatchObject({ location: 'device', deviceId });
      expect(host.entry.readOnly).toBe(false);
      expect(getQueuedInputs(id).map(input => input.text)).toContain('Check the numbers.');
    } finally { await before.close(); }

    // The backup from after the transfer: the server accepted it, and its place in the cloud comes
    // from before the restore, so the computer takes the conversation back with the inputs it sent.
    drainQueuedInputs(id);
    host.call.mockClear();
    host.entry = { ...host.entry, readOnly: true };
    useHandoffStore.setState({ outgoing });
    const resumed = new OpeningDriver(join(later, 'env'));
    const after = await restore(store, later, clock, resumed);
    const deleting = Promise.withResolvers<void>();
    const finishDeletion = Promise.withResolvers<void>();
    try {
      // Nothing goes on by itself after the restore; the user continues the conversation in the cloud.
      expect(after.service.activeRun(id)).toBeUndefined();
      const waiting = after.store.db.prepare("SELECT message_id FROM inputs WHERE conversation_id=? AND state!='ended' ORDER BY position").all(id);
      after.service.resumeInputs(id, { inputIds: waiting.map(row => String(row.message_id)) });
      const run = after.service.activeRun(id)!;
      expect(run.state).toBe('running');
      await resumed.started.promise;
      expect(await location(host.call)).toMatchObject({ location: 'cloud', locationCurrent: false });
      writeComputerLines();
      await resumePendingHandoffs();
      expect(host.call).toHaveBeenCalledWith('handoff.reclaim', expect.objectContaining({ conversationId: id }));
      expect(await location(host.call)).toMatchObject({ location: 'device', deviceId, locationCurrent: true });
      // The server takes the computer's copy only once the cloud run of the transfer has stopped:
      // until then the copy stays read-only, and the computer sends it again 30 seconds later.
      expect(after.service.run(run.id)).toMatchObject({ state: 'running', stop_at_step_boundary: 1, error: 'restoredElsewhere' });
      expect(after.store.db.prepare('SELECT 1 FROM conversation_mirrors WHERE conversation_id=?').get(id)).toBeUndefined();
      expect(host.entry.readOnly).toBe(true);
      // The mirror can proceed while the stopped run's writable layer is still being removed.
      const destroy = resumed.destroy.bind(resumed);
      vi.spyOn(resumed, 'destroy').mockImplementationOnce(async envId => {
        deleting.resolve();
        await finishDeletion.promise;
        await destroy(envId);
      });
      resumed.release.resolve();
      await deleting.promise;
      expect(after.service.run(run.id)).toMatchObject({ state: 'stopped', error: 'restoredElsewhere' });
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(() => expect(host.entry.readOnly).toBe(false));
      expect(needsEnvironmentCleanup(after.store, id)).toBe(true);
      finishDeletion.resolve();
      expect(getQueuedInputs(id).map(input => input.text)).toContain('Check the numbers.');
      expect(useHandoffStore.getState().sent).toEqual({});
      expect(await location(host.call)).toMatchObject({ location: 'device', deviceId, receivedLines: computerLines.length });
      // The desktop host answers the request to watch the conversation files.
      const shell = globalThis as typeof globalThis & { __ABU_SHELL__?: unknown };
      shell.__ABU_SHELL__ = { cloud: async (action: string) => {
        if (action !== 'mirror.watch') throw new Error('Unexpected host action: ' + action);
        return { ok: true, value: null };
      } };
      const connection = new AbortController();
      try {
        await watchConversationMirrors({ call: host.call, hello: { dataEpoch: host.dataEpoch } } as unknown as CloudClient,
          { serverId: host.serverId, deviceId } as PairedServer, connection.signal);
      } finally {
        connection.abort();
        delete shell.__ABU_SHELL__;
      }
      expect(await location(host.call)).toMatchObject({ location: 'device', deviceId, receivedLines: computerLines.length });
      // The conversation left the cloud after its receipt was accepted: the request is answered as abandoned.
      expect(await host.call('handoff.settle', { conversationId: id, locationRevision: 1, requestId })).toEqual({ state: 'abandoned' });
    } finally {
      resumed.release.resolve();
      finishDeletion.resolve();
      await after.close();
    }
  } finally { original.release.resolve(); await live.close(); dispose(); }
});

it('takes back a read-only conversation that a server restored from before its transfer shows on this computer', async () => {
  const { store, dispose, clock } = testStore();
  const live = await connect(store);
  try {
    live.use();
    const deviceId = host.deviceId;
    store.db.prepare(`INSERT INTO conversations(id,title,location,location_epoch,device_id,status,created_at,updated_at)
      VALUES(?,'Notes','device',${DATA_EPOCH_SQL},?,'finished',1,2)`).run(id, deviceId);
    await resumePendingHandoffs();
    const earlier = await snapshot(store);
    const requestId = newRequestId();
    const base = methods['handoff.toCloud'].params.parse(packet.params);
    const queuedInputs = [...base.package.queuedInputs!, { id: 'follow-up-2', text: 'Update the chart.', timestamp: 1796860808000 }];
    const params = { ...base, locationRevision: 0, clientRequestId: requestId, origin: { deviceId }, uploadId: undefined, package: { ...base.package, goal: null, queuedInputs } };
    expect(await live.desk.client.call('handoff.toCloud', params)).toEqual({ ok: true });
    // The computer learns at its next connection that the transfer was accepted.
    host.entry = { ...host.entry, readOnly: true };
    useChatStore.setState({ conversationIndex: { [id]: host.entry }, conversations: {} });
    useHandoffStore.setState({ outgoing: { [id]: { serverId: host.serverId, deviceId, requestId, locationRevision: 0, queuedInputs } } });
    await resumePendingHandoffs();
    expect(host.entry.readOnly).toBe(true);
    expect(getQueuedInputs(id)).toEqual([]);
    await live.close();
    // Its copy shows that the cloud answered the first input before the server was restored.
    const lines = [
      { id: 'message-1', role: 'user', content: 'Collect the project notes.', timestamp: 1796860800000 },
      { id: 'moved', role: 'system', content: 'Moved to the cloud', timestamp: 1796860809000 },
      { id: 'follow-up-1', role: 'user', content: 'Check the numbers.', timestamp: 1796860810000 },
      { id: 'cloud-2', role: 'assistant', content: 'The numbers add up.', timestamp: 1796860811000 },
    ];
    files.set(createConversationPaths('/Users/testuser/.abu').messagesPath(id), lines.map(line => JSON.stringify(line) + '\n').join(''));
    const restored = await restore(store, earlier, clock);
    try {
      expect(await location(host.call)).toMatchObject({ location: 'device', deviceId });
      await resumePendingHandoffs();
      expect(host.entry.readOnly).toBe(false);
      expect(useChatStore.getState().conversationIndex[id].readOnly).toBe(false);
      expect(getQueuedInputs(id).map(input => input.text)).toEqual(['Update the chart.']);
      expect(useHandoffStore.getState().conversations[id]).toBe('device');
      // The server's copy is the computer's again, from its first line.
      expect(await location(host.call)).toMatchObject({ location: 'device', deviceId, receivedLines: 4 });
      expect(readFileSync(join(restored.store.dataDir, 'conversations', id, 'messages.jsonl'), 'utf8')).toContain('The numbers add up.');
      // A later connection finds nothing more to take back.
      host.call.mockClear();
      await resumePendingHandoffs();
      expect(host.call).not.toHaveBeenCalledWith('conversations.mirror', expect.anything());
      drainQueuedInputs(id);
      await restorePendingInputs();
      expect(getQueuedInputs(id).map(input => input.text)).toEqual(['Update the chart.']);
    } finally { await restored.close(); }
  } finally { await live.close(); dispose(); }
});

it('keeps a read-only conversation that the server shows on another computer', async () => {
  const { store, dispose } = testStore();
  const live = await connect(store);
  try {
    live.use();
    const office = registerDevice(store, { publicKey: 'office', name: 'Office', type: 'desktop', appVersion: '1', protocolVersion: 1 });
    store.db.prepare(`INSERT INTO conversations(id,title,location,location_epoch,device_id,status,created_at,updated_at)
      VALUES(?,'Notes','device',${DATA_EPOCH_SQL},?,'finished',1,2)`).run(id, office.deviceId);
    host.entry = { ...host.entry, readOnly: true };
    useChatStore.setState({ conversationIndex: { [id]: host.entry }, conversations: {} });
    host.call.mockClear();
    await resumePendingHandoffs();
    expect(host.entry.readOnly).toBe(true);
    expect(host.call).not.toHaveBeenCalledWith('conversations.mirror', expect.anything());
  } finally { await live.close(); dispose(); }
});

/**
 * The computer sends the conversation with `queuedInputs`, learns the transfer was accepted,
 * and then the server is restored from a backup taken before the transfer while the computer's
 * copy holds `lines`. Returns the inputs queued on the computer after it took the conversation back.
 */
async function takeBackAfterRestore(queuedInputs: { id: string; text: string; timestamp: number }[], lines: Record<string, unknown>[]) {
  const { store, dispose, clock } = testStore();
  const live = await connect(store);
  try {
    live.use();
    const deviceId = host.deviceId;
    store.db.prepare(`INSERT INTO conversations(id,title,location,location_epoch,device_id,status,created_at,updated_at)
      VALUES(?,'Notes','device',${DATA_EPOCH_SQL},?,'finished',1,2)`).run(id, deviceId);
    await resumePendingHandoffs();
    const earlier = await snapshot(store);
    const requestId = newRequestId();
    const base = methods['handoff.toCloud'].params.parse(packet.params);
    const params = { ...base, locationRevision: 0, clientRequestId: requestId, origin: { deviceId }, uploadId: undefined, package: { ...base.package, goal: null, queuedInputs } };
    expect(await live.desk.client.call('handoff.toCloud', params)).toEqual({ ok: true });
    host.entry = { ...host.entry, readOnly: true };
    useChatStore.setState({ conversationIndex: { [id]: host.entry }, conversations: {} });
    useHandoffStore.setState({ outgoing: { [id]: { serverId: host.serverId, deviceId, requestId, locationRevision: 0, queuedInputs } } });
    await resumePendingHandoffs();
    expect(useHandoffStore.getState().sent[id]).toMatchObject({ requestId, queuedInputs });
    await live.close();
    files.set(createConversationPaths('/Users/testuser/.abu').messagesPath(id), lines.map(line => JSON.stringify(line) + '\n').join(''));
    const restored = await restore(store, earlier, clock);
    try {
      await resumePendingHandoffs();
      expect(host.entry.readOnly).toBe(false);
      expect(useHandoffStore.getState().sent[id]).toBeUndefined();
      return getQueuedInputs(id).map(input => ({ id: input.id, text: input.text }));
    } finally { await restored.close(); }
  } finally { await live.close(); dispose(); }
}

const beforeTransfer = [
  { id: 'message-1', role: 'user', content: 'Collect the project notes.', timestamp: 1796860800000 },
  { id: 'moved', role: 'system', content: 'Moved to the cloud', timestamp: 1796860809000 },
];

it('returns, of two queued inputs with the same text, the one the cloud never wrote into the conversation', async () => {
  const queuedInputs = [{ id: 'again-1', text: 'Continue.', timestamp: 1796860807000 }, { id: 'again-2', text: 'Continue.', timestamp: 1796860808000 }];
  expect(await takeBackAfterRestore(queuedInputs, [...beforeTransfer,
    { id: 'again-1', role: 'user', content: 'Continue.', timestamp: 1796860810000 },
    { id: 'cloud-2', role: 'assistant', content: 'Done with the first part.', timestamp: 1796860811000 },
  ])).toEqual([{ id: 'again-2', text: 'Continue.' }]);
});

it('returns a queued input whose text a phone also sent to the cloud', async () => {
  const queuedInputs = [{ id: 'follow-up-1', text: 'Check the numbers.', timestamp: 1796860807000 }];
  expect(await takeBackAfterRestore(queuedInputs, [...beforeTransfer,
    { id: '5b0c9a52-7f3e-4b8f-9d61-2e4a1c3b5d70', role: 'user', content: 'Check the numbers.', timestamp: 1796860810000 },
    { id: 'cloud-2', role: 'assistant', content: 'The numbers add up.', timestamp: 1796860811000 },
  ])).toEqual([{ id: 'follow-up-1', text: 'Check the numbers.' }]);
});

it('keeps an accepted transfer read-only, with its queued inputs in the cloud, when another computer holds the conversation', async () => {
  const { store, dispose } = testStore();
  const live = await connect(store);
  try {
    live.use();
    const deviceId = host.deviceId;
    const office = registerDevice(store, { publicKey: 'office', name: 'Office', type: 'desktop', appVersion: '1', protocolVersion: 1 });
    const requestId = newRequestId();
    // The server's records: this computer's transfer was accepted, then Office moved the conversation back.
    store.db.prepare(`INSERT INTO conversations(id,title,location,location_epoch,device_id,origin_device_id,status,created_at,updated_at)
      VALUES(?,'Notes','device',${DATA_EPOCH_SQL},?,?,'stopped',1,2)`).run(id, office.deviceId, deviceId);
    store.db.prepare("INSERT INTO handoff_receipts(device_id,request_id,state,conversation_id,created_at) VALUES(?,?,'accepted',?,1)").run(deviceId, requestId, id);
    const queuedInputs = [{ id: 'follow-up-1', text: 'Check the numbers.', timestamp: 1796860807000 }];
    host.entry = { ...host.entry, readOnly: true };
    useChatStore.setState({ conversationIndex: { [id]: host.entry }, conversations: {} });
    useHandoffStore.setState({ outgoing: { [id]: { serverId: host.serverId, deviceId, requestId, locationRevision: 1, queuedInputs } } });
    await resumePendingHandoffs();
    expect(await location(host.call)).toMatchObject({ location: 'device', deviceId: office.deviceId });
    expect(host.entry.readOnly).toBe(true);
    expect(getQueuedInputs(id)).toEqual([]);
    expect(useHandoffStore.getState().outgoing).toEqual({});
    // The conversation is on another computer: no restore can give it back to this one.
    expect(useHandoffStore.getState().sent).toEqual({});
  } finally { await live.close(); dispose(); }
});

it('keeps the record of an accepted transfer while the conversation is in the cloud and drops it once the server deleted the conversation', async () => {
  const { store, dispose } = testStore();
  const live = await connect(store);
  try {
    live.use();
    const deviceId = host.deviceId;
    store.db.prepare(`INSERT INTO conversations(id,title,location,location_epoch,origin_device_id,status,permission_mode,created_at,updated_at)
      VALUES(?,'Notes','cloud',${DATA_EPOCH_SQL},?,'finished','standard',1,2)`).run(id, deviceId);
    host.entry = { ...host.entry, readOnly: true };
    useChatStore.setState({ conversationIndex: { [id]: host.entry }, conversations: {} });
    const move ={ serverId: host.serverId, deviceId, requestId: newRequestId(), queuedInputs: [], messageCount: 1 };
    useHandoffStore.setState({ sent: { [id]: move }, epochs: { [host.serverId]: { dataEpoch: host.dataEpoch, deletedCursor: 0 } } });
    await resumePendingHandoffs();
    expect(useHandoffStore.getState().sent).toEqual({ [id]: move });
    store.db.prepare('UPDATE conversations SET deleted_at=3 WHERE id=?').run(id);
    await resumePendingHandoffs();
    expect(useHandoffStore.getState().sent).toEqual({});
  } finally { await live.close(); dispose(); }
});

it('leaves read-only a conversation another computer took back first after a restore, and takes back the others', async () => {
  const { store, dispose, clock } = testStore();
  const live = await connect(store);
  try {
    live.use();
    const deviceId = host.deviceId;
    const insert = store.db.prepare(`INSERT INTO conversations(id,title,location,location_epoch,status,permission_mode,origin_device_id,created_at,updated_at)
      VALUES(?,'Notes','cloud',${DATA_EPOCH_SQL},'finished','standard',?,1,?)`);
    insert.run(id, deviceId, 3);
    insert.run('conversation-3', deviceId, 2);
    host.entry = { ...host.entry, readOnly: true };
    await resumePendingHandoffs();
    const staged = await snapshot(store);
    await live.close();
    // The computer took both conversations back before the backup was restored and can write them.
    host.entry = { ...host.entry, readOnly: false };
    host.others = { 'conversation-3': { ...host.entry, id: 'conversation-3', title: 'Plans' } };
    const restored = await restore(store, staged, clock);
    const office = await openFileSession(restored.store, { router: restored.router, events: restored.events, name: 'Office' });
    try {
      // Office takes the first conversation back after this computer read the list and before its own request.
      const call = restored.desk.client.call.bind(restored.desk.client) as typeof host.call;
      let raced = false;
      host.call.mockImplementation(async (method: string, params: { conversationId?: string }) => {
        if (method === 'handoff.reclaim' && params.conversationId === id && !raced) {
          raced = true;
          expect(await office.client.call('handoff.reclaim', { conversationId: id, clientRequestId: newRequestId() })).toEqual({ ok: true });
        }
        return call(method, params);
      });
      await resumePendingHandoffs();
      expect(raced).toBe(true);
      expect(host.entry.readOnly).toBe(true);
      expect(useHandoffStore.getState().conversations[id]).toBe('cloud');
      expect(await location(host.call)).toMatchObject({ location: 'device', deviceId: office.device.deviceId });
      expect(host.others['conversation-3'].readOnly).toBe(false);
      expect(useHandoffStore.getState().conversations['conversation-3']).toBe('device');
      const items = ((await host.call('conversations.list', {})) as { items: { id: string; location: string; deviceId?: string }[] }).items;
      expect(items.find(item => item.id === 'conversation-3')).toMatchObject({ location: 'device', deviceId });
      expect(useHandoffStore.getState().epochs).toEqual(checked());
    } finally { await office.close(); await restored.close(); }
  } finally { await live.close(); dispose(); }
});

it('gives the server the title, time and index of a conversation it took back, older than the restored ones', async () => {
  const { store, dispose, clock } = testStore();
  const live = await connect(store);
  try {
    live.use();
    const deviceId = host.deviceId;
    store.db.prepare(`INSERT INTO conversations(id,title,location,location_epoch,status,permission_mode,origin_device_id,created_at,updated_at)
      VALUES(?,'Cloud title','cloud',${DATA_EPOCH_SQL},'waiting','standard',?,1,2)`).run(id, deviceId);
    store.db.prepare("INSERT INTO runs(id,conversation_id,source,state,waiting_for,started_at) VALUES('work',?,'user','waiting','question',1)").run(id);
    store.db.prepare("INSERT INTO questions(id,run_id,conversation_id,tool_use_id,prompt,revision,state,created_at) VALUES('q','work',?,'ask','{}',0,'pending',1)").run(id);
    const folder = join(store.dataDir, 'conversations', id);
    mkdirSync(join(folder, 'runs'), { recursive: true });
    writeFileSync(join(folder, 'runs', 'work.json'), JSON.stringify({ message: 'Review the notes', hidden: false }));
    writeFileSync(join(folder, 'index.json'), JSON.stringify({ version: 1, entries: { [id]: { id, title: 'Cloud title', createdAt: 1, updatedAt: 2 } } }));
    host.entry = { ...host.entry, readOnly: true };
    await resumePendingHandoffs();
    const requestId = newRequestId();
    await live.ready(() => live.desk.client.call('handoff.toDevice.request', { conversationId: id, deviceId, clientRequestId: requestId }));
    const staged = await snapshot(store);
    const restoredTime = Number(store.db.prepare('SELECT updated_at FROM conversations WHERE id=?').get(id)!.updated_at);
    expect(await live.desk.client.call('handoff.toDevice.complete', { conversationId: id, requestId, clientRequestId: newRequestId() })).toEqual({ ok: true });
    await live.close();
    // The computer renamed the conversation and wrote in it, at a time before the backup's.
    host.entry = { ...host.entry, readOnly: false, title: 'Renamed on the computer', updatedAt: restoredTime - 60 * 60_000 };
    const lines = [{ id: 'first', role: 'user', content: 'Review the notes', timestamp: 1 }, { id: 'newer', role: 'user', content: 'Written on the computer', timestamp: 3 }];
    files.set(createConversationPaths('/Users/testuser/.abu').messagesPath(id), lines.map(line => JSON.stringify(line) + '\n').join(''));
    const restored = await restore(store, staged, clock);
    try {
      await resumePendingHandoffs();
      expect(restored.store.db.prepare('SELECT title,location,status,updated_at FROM conversations WHERE id=?').get(id))
        .toEqual({ title: 'Renamed on the computer', location: 'device', status: 'finished', updated_at: restoredTime - 60 * 60_000 });
      const index = JSON.parse(readFileSync(join(restored.store.dataDir, 'conversations', id, 'index.json'), 'utf8'));
      expect(index.entries[id]).toMatchObject({ title: 'Renamed on the computer', updatedAt: restoredTime - 60 * 60_000 });
    } finally { await restored.close(); }
  } finally { await live.close(); dispose(); }
});

const queued = [{ id: 'follow-up-1', text: 'Check the numbers.', timestamp: 1796860807000 }];
const computerLines = [
  { id: 'message-1', role: 'user', content: 'Collect the project notes.', timestamp: 1796860800000 },
  { id: 'cloud-2', role: 'assistant', content: 'The notes are collected.', timestamp: 1796860811000 },
];
const writeComputerLines = () =>
  files.set(createConversationPaths('/Users/testuser/.abu').messagesPath(id), computerLines.map(line => JSON.stringify(line) + '\n').join(''));

async function continueAndCheckMirror(store: Store) {
  resumeUserInputQueue(id);
  let next;
  while ((next = dequeueNextUserInput(id))) {
    const item = next;
    await dispatchQueuedInput(id, item, async () => {
      const writing = appendMessage(id, { id: item.id, role: 'user', content: item.text, timestamp: item.timestamp });
      await vi.advanceTimersByTimeAsync(500);
      await writing;
      await flushWrites();
      return { reason: 'completed' };
    });
  }
  const controller = new AbortController();
  try {
    await watchConversationMirrors({ call: host.call, hello: { dataEpoch: host.dataEpoch } } as unknown as CloudClient,
      { serverId: host.serverId, deviceId: host.deviceId } as PairedServer, controller.signal);
  } finally { controller.abort(); }
  expect.soft(JSON.stringify(await loadMessages(id, { strictRead: true }))).not.toContain('Private P');
  expect.soft(JSON.stringify(host.call.mock.calls.filter(([method]) => method.startsWith('conversations.mirror')))).not.toContain('Private P');
  expect.soft(readFileSync(join(store.dataDir, 'conversations', id, 'messages.jsonl'), 'utf8')).not.toContain('Private P');
}

it('keeps a stopped and cancelled transfer out of a restored mirror through restart and resume', async () => {
  const { store, dispose, clock } = testStore();
  const driver = new OpeningDriver(join(store.dataDir, 'env'));
  const live = await connect(store, undefined, driver);
  try {
    live.use();
    writeComputerLines();
    host.entry = { ...host.entry, createdAt: clock() + 1, updatedAt: clock() + 2 };
    const { serverId, deviceId, dataEpoch } = host;
    allowConversationMirror(serverId, deviceId, id);
    await resumePendingHandoffs();
    await continueAndCheckMirror(store);
    const earlier = await snapshot(store);
    enqueueUserInputWithId(id, 'Q', 'Check numbers');
    enqueueUserInputWithId(id, 'P', 'Private P');
    await handoffToCloud(id);
    await driver.started.promise;
    const owner = { serverId, deviceId, dataEpoch, conversationId: id };
    expect(useHandoffStore.getState().sent[id].queuedInputs).toMatchObject([
      { id: 'Q', cloudOrigin: owner }, { id: 'P', cloudOrigin: owner },
    ]);
    database.restart();
    const transferred = () => database.dispatch('inputs.list', { localConversationId: id, messageIds: ['P'] });
    expect.soft(transferred()).toMatchObject([{ ...owner, accepted: true, record: { messageId: 'P', body: { content: 'Private P' } } }]);
    const stop = newRequestId();
    const receipt = await live.desk.client.call('tasks.stop', { conversationId: id, clientRequestId: stop });
    await savePausedInputs(id, { serverId, deviceId, dataEpoch, conversationId: id }, receipt.queuedInputs!, stop);
    const paused = getQueuedInputs(id).find(item => item.id === 'P')!;
    expect(paused.text).toBe('Private P');
    await decideQueuedInput(id, paused, 'drop');
    expect(getQueuedInputs(id).some(item => item.id === 'P')).toBe(false);
    driver.release.resolve();
    await live.close();
    const restored = await restore(store, earlier, clock);
    try {
      expect(host.dataEpoch).not.toBe(dataEpoch);
      host.call.mockClear();
      await resumePendingHandoffs();
      expect(host.entry.readOnly).toBe(false);
      expect.soft(getQueuedInputs(id).map(item => item.id)).not.toContain('P');
      drainQueuedInputs(id);
      database.restart();
      await useHandoffStore.persist.rehydrate();
      await restorePendingInputs();
      expect.soft(getQueuedInputs(id).map(item => item.id)).not.toContain('P');
      expect(transferred()).toMatchObject([{ ...owner, state: 'ended' }]);
      await continueAndCheckMirror(restored.store);
    } finally { await restored.close(); }
  } finally { driver.release.resolve(); await live.close(); dispose(); }
});

it.each(['restore', 'server', 'device'])('isolates a stopped input on a writable copy across a %s change, mirror and handoff', async change => {
  const { store, dispose, clock } = testStore();
  const live = await connect(store);
  try {
    live.use();
    const { serverId, deviceId, dataEpoch } = host;
    const earlier = await snapshot(store);
    store.db.prepare(`INSERT INTO conversations(id,title,location,location_epoch,status,permission_mode,origin_device_id,created_at,updated_at)
      VALUES(?,'Notes','cloud',${DATA_EPOCH_SQL},'finished','standard',?,1,2)`).run(id, deviceId);
    host.entry = { ...host.entry, readOnly: true };
    await resumePendingHandoffs();
    live.service.setUpdatePause(true);
    live.service.resumeInputs(id, [{ id: 'P', text: 'Private P', timestamp: 5 }]);
    const stop = newRequestId();
    const receipt = await live.desk.client.call('tasks.stop', { conversationId: id, clientRequestId: stop });
    await savePausedInputs(id, { serverId, deviceId, dataEpoch, conversationId: id }, receipt.queuedInputs!, stop);
    live.service.setUpdatePause(false);
    // The conversation moves back and is written here.
    const move = newRequestId();
    await live.ready(() => live.desk.client.call('handoff.toDevice.request', { conversationId: id, deviceId, clientRequestId: move }));
    await live.desk.client.call('handoff.toDevice.complete', { conversationId: id, requestId: move, clientRequestId: newRequestId() });
    host.entry = { ...host.entry, readOnly: false };
    writeComputerLines();
    useChatStore.setState({ conversationIndex: { [id]: host.entry } });
    setWritableOn(id, { serverId, deviceId, dataEpoch, conversationId: id });
    expect(getQueuedInputs(id)).toMatchObject([{ id: 'P' }]);
    await live.close();
    const second = testStore();
    const restored = change === 'server' ? { ...await connect(second.store), store: second.store } : await restore(store, earlier, clock);
    // Isolate a change of device without a change of epoch.
    if (change === 'device') setSetting(restored.store, 'dataEpoch', dataEpoch);
    restored.use();
    const other = change === 'device' ? await openFileSession(restored.store, { router: restored.router, name: 'another-device' }) : null;
    if (other) {
      host.deviceId = other.device.deviceId;
      host.call.mockImplementation(other.client.call.bind(other.client));
      expect(host.deviceId).not.toBe(deviceId);
      expect(host.serverId).toBe(serverId);
      expect(host.dataEpoch).toBe(dataEpoch);
    }
    if (change === 'server') expect(host.serverId).not.toBe(serverId);
    if (change === 'restore') expect(host.dataEpoch).not.toBe(dataEpoch);
    host.entry = { ...host.entry, createdAt: clock() + 100, updatedAt: clock() + 101 };
    try {
      host.call.mockClear();
      await resumePendingHandoffs();
      database.restart();
      drainQueuedInputs(id);
      await useHandoffStore.persist.rehydrate();
      await restorePendingInputs();
      allowConversationMirror(host.serverId, host.deviceId, id);
      await continueAndCheckMirror(restored.store);
      expect.soft(getQueuedInputs(id)).toMatchObject([{ id: 'P', cloudOrigin: { serverId, deviceId, dataEpoch, conversationId: id } }]);
      await handoffToCloud(id);
      const sent = host.call.mock.calls.find(([method]) => method === 'handoff.toCloud');
      expect(sent).toBeDefined();
      expect.soft(JSON.stringify(sent)).not.toContain('Private P');
      const kept = getQueuedInputs(id)[0];
      expect(kept).toMatchObject({ id: 'P', cloudOrigin: { serverId, deviceId, dataEpoch, conversationId: id } });
      await decideQueuedInput(id, kept, 'drop');
      database.restart();
      expect(database.dispatch('inputs.list', {})).toEqual([]);
    } finally { await other?.close(); await restored.close(); second.dispose(); }
  } finally { await live.close(); dispose(); }
});

it.each(['closed', 'open with live steps'])('takes back a conversation it sent to the cloud when the server restored a backup taken before the conversation reached it (%s)', async mode => {
  const { store, dispose, clock } = testStore();
  const live = await connect(store);
  try {
    live.use();
    const deviceId = host.deviceId;
    await resumePendingHandoffs();
    // The backup: the server has no record of this conversation yet.
    const earlier = await snapshot(store);
    const requestId = newRequestId();
    const base = methods['handoff.toCloud'].params.parse(packet.params);
    const params = { ...base, locationRevision: 0, clientRequestId: requestId, origin: { deviceId }, uploadId: undefined, package: { ...base.package, goal: null, queuedInputs: queued } };
    expect(await live.desk.client.call('handoff.toCloud', params)).toEqual({ ok: true });
    // The computer after its accepted transfer: read-only, with the record of what it sent.
    host.entry = { ...host.entry, readOnly: true };
    useChatStore.setState({ conversationIndex: { [id]: host.entry }, conversations: {} });
    useHandoffStore.setState({ conversations: { [id]: 'cloud' }, sent: { [id]: { serverId: host.serverId, deviceId, requestId, queuedInputs: queued, messageCount: 1 } } });
    writeComputerLines();
    const saved = await loadMessages(id, { strictRead: true });
    if (mode !== 'closed') {
      useChatStore.setState({ activeConversationId: id, conversations: { [id]: { ...host.entry, messages: saved, status: 'idle' } } });
      useCloudTaskStore.setState({ conversations: { [id]: { id, serverId: host.serverId, runId: 'r', location: 'cloud',
        title: 'Notes', updatedAt: 2, status: 'running' } } });
      live.events.viewers.attach(id, async watching => watching ? {
        conversationId: id, runId: 'r', attemptId: 'a', number: 0, frames: [
          { p: 'chat', m: 'message', a: [id, { id: 'unsaved', loopId: 'r', timestamp: 3, content: { at: 0, text: 'In progress' }, isStreaming: true }] },
          { p: 'chat', m: 'setAgentStatus', a: [id, 'streaming'] },
          { p: 'exec', m: 'step', a: [id, 'r', { id: 's', type: 'tool', toolName: 'read', label: 'Read', source: 'agent', status: 'running' }] },
        ],
      } : null);
      const leave = followLiveOutput(id, id, cloudConnection.getSnapshot());
      onTestFinished(() => {
        leave();
        useCloudTaskStore.setState({ conversations: {} });
        useChatStore.setState({ activeConversationId: null });
      });
      await vi.waitFor(() => expect(useChatStore.getState().conversations[id].messages.at(-1)?.id).toBe('unsaved'));
      expect(useTaskExecutionStore.getState().getExecutionByLoopId('r')?.steps[0].status).toBe('running');
      expect(useChatStore.getState().agentStates.get(id)?.status).toBe('streaming');
    }
    await live.close();
    clock.advance(60_000);
    const restored = await restore(store, earlier, clock);
    try {
      const listed = (await host.call('conversations.list', {})) as { items: { id: string }[]; deletedIds: string[] };
      expect(listed.items.map(item => item.id)).not.toContain(id);
      expect(listed.deletedIds).not.toContain(id);
      await resumePendingHandoffs();
      expect(host.entry.readOnly).toBe(false);
      expect(useHandoffStore.getState().conversations[id]).toBe('device');
      expect(getQueuedInputs(id).map(input => input.text)).toEqual(['Check the numbers.']);
      expect(isUserInputQueuePaused(id)).toBe(true);
      const copy = useChatStore.getState().conversations[id];
      if (mode === 'closed') expect(copy).toBeUndefined();
      else {
        expect(await loadMessages(id, { strictRead: true })).toEqual(saved);
        expect(copy.messages).toEqual(saved);
        expect(copy).toMatchObject({ readOnly: false, status: 'idle' });
        expect(useChatStore.getState().agentStates.has(id)).toBe(false);
        expect(useTaskExecutionStore.getState().getExecutionByLoopId('r')).toBeFalsy();
      }
      expect(useHandoffStore.getState().sent).toEqual({});
      // The mirror from the first line made the conversation on the server, on this computer.
      expect(await location(host.call)).toMatchObject({ location: 'device', deviceId, locationCurrent: true, receivedLines: 2 });
      expect(readFileSync(join(restored.store.dataDir, 'conversations', id, 'messages.jsonl'), 'utf8')).toContain('The notes are collected.');
    } finally { await restored.close(); }
  } finally { await live.close(); dispose(); }
});

it('takes back a conversation it can write when the restored server shows it on another computer from before the restore', async () => {
  const { store, dispose } = testStore();
  const live = await connect(store);
  try {
    live.use();
    const deviceId = host.deviceId;
    const office = registerDevice(store, { publicKey: 'office', name: 'Office', type: 'desktop', appVersion: '1', protocolVersion: 1 });
    // The restored backup shows the conversation on Office, before this computer moved it back from the cloud.
    store.db.prepare("INSERT INTO conversations(id,title,location,location_epoch,device_id,origin_device_id,status,created_at,updated_at) VALUES(?,'Notes','device','epoch-of-the-backup',?,?,'stopped',1,2)")
      .run(id, office.deviceId, office.deviceId);
    mkdirSync(join(store.dataDir, 'conversations', id), { recursive: true });
    useHandoffStore.setState({ conversations: { [id]: 'device' }, epochs: { [host.serverId]: { dataEpoch: 'epoch-before-the-restore', deletedCursor: 0 } } });
    writeComputerLines();
    await resumePendingHandoffs();
    expect(host.entry.readOnly).toBe(false);
    expect(useHandoffStore.getState().conversations[id]).toBe('device');
    expect(await location(host.call)).toMatchObject({ location: 'device', deviceId, locationCurrent: true, receivedLines: 2 });
    expect(readFileSync(join(store.dataDir, 'conversations', id, 'messages.jsonl'), 'utf8')).toContain('The notes are collected.');
    expect(useHandoffStore.getState().epochs).toEqual(checked());
  } finally { await live.close(); dispose(); }
});

/**
 * The restored server shows the conversation on Office from before the restore, at location
 * revision 1; this computer later sent it to the cloud from revision 3 and the answer never came.
 */
async function sentAfterTheBackup(store: Store, office: string) {
  store.db.prepare("INSERT INTO conversations(id,title,location,location_epoch,device_id,origin_device_id,status,created_at,updated_at) VALUES(?,'Notes','device','epoch-of-the-backup',?,?,'stopped',1,2)")
    .run(id, office, office);
  store.db.prepare("INSERT INTO settings(key,value,updated_at) VALUES(?, '1', 1)").run('handoff:revision:' + id);
  mkdirSync(join(store.dataDir, 'conversations', id), { recursive: true });
  host.entry = { ...host.entry, readOnly: true };
  useChatStore.setState({ conversationIndex: { [id]: host.entry }, conversations: {} });
  useHandoffStore.setState({ epochs: { [host.serverId]: { dataEpoch: 'epoch-before-the-restore', deletedCursor: 0 } },
    outgoing: { [id]: { serverId: host.serverId, deviceId: host.deviceId, requestId: newRequestId(), locationRevision: 3, queuedInputs: queued } } });
  writeComputerLines();
}

it('writes a conversation whose transfer the restored server never received only after taking it back from the computer the backup shows', async () => {
  const { store, dispose } = testStore();
  const live = await connect(store);
  try {
    live.use();
    const deviceId = host.deviceId;
    const office = registerDevice(store, { publicKey: 'office', name: 'Office', type: 'desktop', appVersion: '1', protocolVersion: 1 });
    await sentAfterTheBackup(store, office.deviceId);
    await resumePendingHandoffs();
    expect(host.call).toHaveBeenCalledWith('handoff.reclaim', expect.objectContaining({ conversationId: id }));
    expect(await location(host.call)).toMatchObject({ location: 'device', deviceId, locationCurrent: true, receivedLines: 2 });
    expect(host.entry.readOnly).toBe(false);
    expect(useHandoffStore.getState().conversations[id]).toBe('device');
    expect(getQueuedInputs(id).map(input => input.text)).toEqual(['Check the numbers.']);
    expect(useHandoffStore.getState().outgoing).toEqual({});
  } finally { await live.close(); dispose(); }
});

it('keeps read-only a conversation whose transfer the restored server never received once the computer the backup shows took it back first', async () => {
  const { store, dispose } = testStore();
  const live = await connect(store);
  const office = await openFileSession(store, { router: live.router, events: live.events, name: 'Office' });
  try {
    live.use();
    await sentAfterTheBackup(store, office.device.deviceId);
    expect(await office.client.call('handoff.reclaim', { conversationId: id, clientRequestId: newRequestId() })).toEqual({ ok: true });
    host.call.mockClear();
    await resumePendingHandoffs();
    expect(host.call).not.toHaveBeenCalledWith('handoff.reclaim', expect.anything());
    expect(await location(host.call)).toMatchObject({ location: 'device', deviceId: office.device.deviceId, locationCurrent: true });
    expect(host.entry.readOnly).toBe(true);
    expect(getQueuedInputs(id)).toEqual([]);
    expect(useHandoffStore.getState().outgoing).toEqual({});
  } finally { await office.close(); await live.close(); dispose(); }
});

it('goes on with the other conversations when taking one back fails, and takes that one back at the next connection', async () => {
  const { store, dispose } = testStore();
  const live = await connect(store);
  try {
    live.use();
    const deviceId = host.deviceId;
    const office = registerDevice(store, { publicKey: 'office', name: 'Office', type: 'desktop', appVersion: '1', protocolVersion: 1 });
    const insert = store.db.prepare("INSERT INTO conversations(id,title,location,location_epoch,device_id,status,created_at,updated_at) VALUES(?,'Notes','device','epoch-of-the-backup',?,'stopped',1,2)");
    insert.run(id, office.deviceId);
    insert.run('conversation-3', office.deviceId);
    host.others = { 'conversation-3': { ...host.entry, id: 'conversation-3', title: 'Plans' } };
    const call = host.call.getMockImplementation()!;
    host.call.mockImplementation(async (method: string, params: { conversationId?: string }) => {
      if (method === 'handoff.reclaim' && params.conversationId === id) throw new Error('The connection dropped');
      return call(method, params);
    });
    await resumePendingHandoffs();
    const items = () => (host.call('conversations.list', {}) as Promise<{ items: { id: string; deviceId?: string }[] }>).then(list => list.items);
    expect((await items()).find(item => item.id === 'conversation-3')).toMatchObject({ deviceId });
    expect((await items()).find(item => item.id === id)).toMatchObject({ deviceId: office.deviceId });
    expect(useHandoffStore.getState().epochs).toEqual(checked());
    host.call.mockImplementation(call);
    await resumePendingHandoffs();
    expect((await items()).find(item => item.id === id)).toMatchObject({ deviceId });
  } finally { await live.close(); dispose(); }
});

/**
 * Office's mirror of the conversation reaches the server after this computer read the list and
 * before this computer's own mirror. Returns Office's answer once it was sent.
 */
function officeMirrorsFirst(office: Awaited<ReturnType<typeof openFileSession>>) {
  const forward = host.call.getMockImplementation()!;
  const answer: { value?: unknown } = {};
  host.call.mockImplementation(async (method: string, params: { id?: string }) => {
    if (method === 'conversations.mirror' && params.id === id && !('value' in answer)) {
      answer.value = await office.client.call('conversations.mirror', {
        id, index: { version: 1, entries: { [id]: { id, title: 'Notes', createdAt: 1, updatedAt: 5 } } }, ledgerFromLine: 0,
        lines: [{ id: 'office-1', role: 'user', content: 'Written on Office', timestamp: 5 }], checkpoint: null, clientRequestId: newRequestId() });
    }
    return forward(method, params);
  });
  return answer;
}

it('keeps read-only a conversation it sent to the cloud that the restored server does not know, once another computer\'s mirror made it there first', async () => {
  const { store, dispose, clock } = testStore();
  const live = await connect(store);
  // Office was paired before the restore.
  const officeBefore = await openFileSession(store, { router: live.router, events: live.events, name: 'Office' });
  const officeId = officeBefore.device.deviceId;
  await officeBefore.close();
  try {
    live.use();
    const deviceId = host.deviceId;
    await resumePendingHandoffs();
    const earlier = await snapshot(store);
    const requestId = newRequestId();
    const base = methods['handoff.toCloud'].params.parse(packet.params);
    const params = { ...base, locationRevision: 0, clientRequestId: requestId, origin: { deviceId }, uploadId: undefined, package: { ...base.package, goal: null, queuedInputs: queued } };
    expect(await live.desk.client.call('handoff.toCloud', params)).toEqual({ ok: true });
    // The accepted transfer left a read-only copy and its record; Office later wrote the conversation.
    host.entry = { ...host.entry, readOnly: true };
    useChatStore.setState({ conversationIndex: { [id]: host.entry }, conversations: {} });
    useHandoffStore.setState({ conversations: { [id]: 'cloud' }, sent: { [id]: { serverId: host.serverId, deviceId, requestId, queuedInputs: queued, messageCount: 1 } } });
    await live.close();
    writeComputerLines();
    clock.advance(60_000);
    const restored = await restore(store, earlier, clock);
    const office = await openFileSession(restored.store, { router: restored.router, events: restored.events, name: 'Office' });
    try {
      expect(office.device.deviceId).toBe(officeId);
      expect(await location(host.call)).toBeUndefined();
      const officeAnswer = officeMirrorsFirst(office);
      await resumePendingHandoffs();
      expect(officeAnswer.value).toEqual({ ok: true });
      // The server refused this computer's mirror: the list read again shows the conversation on Office.
      expect(await location(host.call)).toMatchObject({ location: 'device', deviceId: officeId, locationCurrent: true });
      expect(host.entry.readOnly).toBe(true);
      expect(useHandoffStore.getState().conversations[id]).toBe('cloud');
      expect(useHandoffStore.getState().sent).toEqual({});
      expect(getQueuedInputs(id)).toEqual([]);
      const ledger = readFileSync(join(restored.store.dataDir, 'conversations', id, 'messages.jsonl'), 'utf8');
      expect(ledger).toContain('Written on Office');
      expect(ledger).not.toContain('The notes are collected.');
    } finally { await office.close(); await restored.close(); }
  } finally { await live.close(); dispose(); }
});

it('makes read-only a copy it can write that the restored server does not know, once another computer\'s mirror made the conversation there first', async () => {
  const { store, dispose, clock } = testStore();
  const live = await connect(store);
  const officeBefore = await openFileSession(store, { router: live.router, events: live.events, name: 'Office' });
  const officeId = officeBefore.device.deviceId;
  await officeBefore.close();
  try {
    live.use();
    await resumePendingHandoffs();
    const earlier = await snapshot(store);
    await live.close();
    // The computer mirrors its writable copy to this server; the restored backup is from before that.
    allowConversationMirror(host.serverId, host.deviceId, id);
    writeComputerLines();
    clock.advance(60_000);
    const restored = await restore(store, earlier, clock);
    const office = await openFileSession(restored.store, { router: restored.router, events: restored.events, name: 'Office' });
    try {
      expect(office.device.deviceId).toBe(officeId);
      const officeAnswer = officeMirrorsFirst(office);
      await resumePendingHandoffs();
      expect(officeAnswer.value).toEqual({ ok: true });
      expect(await location(host.call)).toMatchObject({ location: 'device', deviceId: officeId, locationCurrent: true });
      expect(host.entry.readOnly).toBe(true);
      expect(useHandoffStore.getState().conversations[id]).toBe('cloud');
    } finally { await office.close(); await restored.close(); }
  } finally { await live.close(); dispose(); }
});

it('mirrors from the first line and then writes a read-only conversation the server shows here after a take-back whose answer never arrived', async () => {
  const { store, dispose } = testStore();
  const live = await connect(store);
  try {
    live.use();
    const deviceId = host.deviceId;
    // The restored backup shows the conversation in the cloud from before the restore; this computer holds its transfer record and a read-only copy.
    store.db.prepare(`INSERT INTO conversations(id,title,location,location_epoch,status,permission_mode,origin_device_id,created_at,updated_at)
      VALUES(?,'Notes','cloud','epoch-of-the-backup','finished','standard',?,1,2)`).run(id, deviceId);
    mkdirSync(join(store.dataDir, 'conversations', id), { recursive: true });
    writeFileSync(join(store.dataDir, 'conversations', id, 'messages.jsonl'), JSON.stringify({ id: 'backup-1', role: 'user', content: 'From the backup', timestamp: 1 }) + '\n');
    host.entry = { ...host.entry, readOnly: true };
    useChatStore.setState({ conversationIndex: { [id]: host.entry }, conversations: {} });
    useHandoffStore.setState({ conversations: { [id]: 'cloud' }, sent: { [id]: { serverId: host.serverId, deviceId, requestId: newRequestId(), queuedInputs: queued, messageCount: 1 } } });
    writeComputerLines();
    const forward = host.call.getMockImplementation()!;
    host.call.mockImplementation(async (method: string, params: object) => {
      const result = await forward(method, params);
      if (method === 'handoff.reclaim') throw new Error('The connection dropped after the server answered');
      return result;
    });
    await resumePendingHandoffs();
    expect(await location(forward)).toMatchObject({ location: 'device', deviceId, locationCurrent: true });
    expect(host.entry.readOnly).toBe(true);
    host.call.mockImplementation(forward);
    host.call.mockClear();
    await resumePendingHandoffs();
    const mirrors = host.call.mock.calls.filter(([method]) => method === 'conversations.mirror');
    expect(mirrors.length).toBeGreaterThan(0);
    expect(mirrors[0][1]).toMatchObject({ ledgerFromLine: 0 });
    expect(await location(host.call)).toMatchObject({ location: 'device', deviceId, locationCurrent: true, receivedLines: computerLines.length });
    const ledger = readFileSync(join(store.dataDir, 'conversations', id, 'messages.jsonl'), 'utf8');
    expect(ledger).toContain('The notes are collected.');
    expect(ledger).not.toContain('From the backup');
    expect(host.entry.readOnly).toBe(false);
    expect(getQueuedInputs(id).map(input => input.text)).toEqual(['Check the numbers.']);
    expect(useHandoffStore.getState().sent).toEqual({});
  } finally { await live.close(); dispose(); }
});

it('gives back to the cloud a conversation the restored server shows on this computer when the computer holds no copy to write, so another computer can move it back', async () => {
  const { store, dispose } = testStore();
  const live = await connect(store);
  const office = await openFileSession(store, { router: live.router, events: live.events, name: 'Office' });
  try {
    live.use();
    const deviceId = host.deviceId;
    const other = 'conversation-4';
    // The restored backup shows the conversation on this computer; the person removed its copy here since.
    store.db.prepare(`INSERT INTO conversations(id,title,location,location_epoch,device_id,origin_device_id,status,permission_mode,created_at,updated_at)
      VALUES(?,'Plans','device','epoch-of-the-backup',?,?,'stopped','standard',1,2)`).run(other, deviceId, deviceId);
    const folder = join(store.dataDir, 'conversations', other);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'index.json'), JSON.stringify({ version: 1, entries: { [other]: { id: other, title: 'Plans', createdAt: 1, updatedAt: 2 } } }));
    writeFileSync(join(folder, 'messages.jsonl'), JSON.stringify({ id: 'plans-1', role: 'user', content: 'Plan the trip', timestamp: 1 }) + '\n');
    await resumePendingHandoffs();
    expect(host.call).toHaveBeenCalledWith('handoff.release', expect.objectContaining({ conversationId: other }));
    const listed = ((await host.call('conversations.list', {})) as { items: { id: string; locationRevision?: number }[] }).items.find(item => item.id === other);
    expect(listed).toMatchObject({ location: 'cloud', locationCurrent: false });
    expect(listed).not.toHaveProperty('deviceId');
    // A later connection has nothing to give back.
    host.call.mockClear();
    await resumePendingHandoffs();
    expect(host.call).not.toHaveBeenCalledWith('handoff.release', expect.anything());
    // Office moves the conversation back from the cloud.
    const requestId = newRequestId();
    await live.ready(() => office.client.call('handoff.toDevice.request', { conversationId: other, deviceId: office.device.deviceId, locationRevision: listed!.locationRevision ?? 0, clientRequestId: requestId }));
    expect(await office.client.call('handoff.toDevice.complete', { conversationId: other, requestId, clientRequestId: newRequestId() })).toEqual({ ok: true });
    expect(store.db.prepare('SELECT location,device_id FROM conversations WHERE id=?').get(other)).toEqual({ location: 'device', device_id: office.device.deviceId });
  } finally { await office.close(); await live.close(); dispose(); }
});

it.each([
  ['a server that is still starting', false],
  ['a server whose run of the conversation is stopping', true],
])('takes a conversation back again 30 seconds after %s asked it to, within the same connection', async (_name, stopping) => {
  const { store, dispose } = testStore();
  let started = stopping;
  const live = await connect(store, () => started);
  try {
    live.use();
    const deviceId = host.deviceId;
    const office = registerDevice(store, { publicKey: 'office', name: 'Office', type: 'desktop', appVersion: '1', protocolVersion: 1 });
    store.db.prepare("INSERT INTO conversations(id,title,location,location_epoch,device_id,origin_device_id,status,created_at,updated_at) VALUES(?,'Notes','device','epoch-of-the-backup',?,?,'stopped',1,2)")
      .run(id, office.deviceId, office.deviceId);
    mkdirSync(join(store.dataDir, 'conversations', id), { recursive: true });
    writeComputerLines();
    if (stopping) store.db.prepare("INSERT INTO runs(id,conversation_id,source,state,stop_at_step_boundary) VALUES('stopping',?,'user','running',1)").run(id);
    const reclaims = () => host.call.mock.calls.filter(([method]) => method === 'handoff.reclaim').length;
    host.call.mockClear();
    await resumePendingHandoffs();
    expect(reclaims()).toBe(1);
    await expect(host.call.mock.results.find((_, index) => host.call.mock.calls[index][0] === 'handoff.reclaim')!.value)
      .rejects.toMatchObject({ code: RpcErrorCode.conversationBusy });
    expect(await location(host.call)).toMatchObject({ location: 'device', deviceId: office.deviceId });
    started = true;
    store.db.prepare("UPDATE runs SET state='stopped' WHERE id='stopping'").run();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(reclaims()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(reclaims()).toBe(2));
    await vi.waitFor(async () => expect(await location(host.call)).toMatchObject({ location: 'device', deviceId, locationCurrent: true, receivedLines: computerLines.length }));
    expect(host.entry.readOnly).toBe(false);
  } finally { await live.close(); dispose(); }
});

it('reads each deletion once while the server keeps its data number, and every deletion again after a restore', async () => {
  const { store, dispose, clock } = testStore();
  const live = await connect(store);
  try {
    live.use();
    const deviceId = host.deviceId;
    const insert = store.db.prepare(`INSERT INTO conversations(id,title,location,location_epoch,status,permission_mode,origin_device_id,created_at,updated_at)
      VALUES(?,'Notes','cloud',${DATA_EPOCH_SQL},'finished','standard',?,1,2)`);
    insert.run(id, deviceId);
    insert.run('conversation-5', deviceId);
    store.db.prepare('UPDATE conversations SET deleted_at=? WHERE id=?').run(clock(), 'conversation-5');
    host.entry = { ...host.entry, readOnly: true };
    useChatStore.setState({ conversationIndex: { [id]: host.entry }, conversations: {} });
    useHandoffStore.setState({ sent: { [id]: { serverId: host.serverId, deviceId, requestId: newRequestId(), queuedInputs: [], messageCount: 1 } } });
    // The different lists a connection read: each with what it sent and the deletions it got.
    const lists = async () => [...new Set(await Promise.all(host.call.mock.calls.flatMap(([method, params], index) => method === 'conversations.list'
      ? [host.call.mock.results[index].value.then((result: { deletedIds: string[] }) => JSON.stringify([params, result.deletedIds]))] : [])))]
      .map(list => JSON.parse(list));
    host.call.mockClear();
    await resumePendingHandoffs();
    expect(await lists()).toEqual([[{}, ['conversation-5']]]);
    const first = useHandoffStore.getState().epochs[host.serverId];
    expect(first).toEqual({ dataEpoch: host.dataEpoch, deletedCursor: clock() });
    const staged = await snapshot(store);
    // The server deletes the conversation this computer sent to it.
    clock.advance(1_000);
    store.db.prepare('UPDATE conversations SET deleted_at=? WHERE id=?').run(clock(), id);
    host.call.mockClear();
    await resumePendingHandoffs();
    expect(await lists()).toEqual([[{ deletedSince: first.deletedCursor }, [id]]]);
    expect(useHandoffStore.getState().sent).toEqual({});
    host.call.mockClear();
    await resumePendingHandoffs();
    expect(await lists()).toEqual([[{ deletedSince: clock() }, []]]);
    await live.close();
    // The restored server has another data number: the computer reads every deletion it keeps.
    const restored = await restore(store, staged, clock);
    try {
      host.call.mockClear();
      await resumePendingHandoffs();
      expect(await lists()).toEqual([[{}, ['conversation-5']]]);
      expect(useHandoffStore.getState().epochs).toEqual(checked());
    } finally { await restored.close(); }
  } finally { await live.close(); dispose(); }
});

it.each(['Office gives it back first', 'this computer connects first', 'Office is unpaired first'] as const)(
  'keeps a conversation on the computer that holds a copy to write when the restored server shows it on another computer and %s', async order => {
    const { store, dispose } = testStore();
    const live = await connect(store);
    const office = await openFileSession(store, { router: live.router, events: live.events, name: 'Office' });
    try {
      live.use();
      const deviceId = host.deviceId;
      // The restored backup shows the conversation on Office. Since that backup Office moved it to
      // the cloud and keeps a read-only copy, and this computer moved it back and went on writing.
      store.db.prepare(`INSERT INTO conversations(id,title,location,location_epoch,device_id,origin_device_id,status,created_at,updated_at)
        VALUES(?,'Notes','device','epoch-of-the-backup',?,?,'running',1,2)`).run(id, office.device.deviceId, office.device.deviceId);
      mkdirSync(join(store.dataDir, 'conversations', id), { recursive: true });
      writeFileSync(join(store.dataDir, 'conversations', id, 'messages.jsonl'), JSON.stringify({ id: 'backup-1', role: 'user', content: 'From the backup', timestamp: 1 }) + '\n');
      writeComputerLines();
      const release = () => office.client.call('handoff.release', { conversationId: id, clientRequestId: newRequestId() });
      if (order === 'Office gives it back first') expect(await release()).toEqual({ ok: true });
      if (order === 'Office is unpaired first') removeDevices(store, [office.device.deviceId]);
      await resumePendingHandoffs();
      expect(await location(host.call)).toMatchObject({ location: 'device', deviceId, locationCurrent: true, receivedLines: computerLines.length });
      expect(host.entry.readOnly).toBe(false);
      const ledger = readFileSync(join(store.dataDir, 'conversations', id, 'messages.jsonl'), 'utf8');
      expect(ledger).toContain('The notes are collected.');
      expect(ledger).not.toContain('From the backup');
      if (order === 'this computer connects first') expect(await release()).toEqual({ state: 'elsewhere' });
      expect(await location(host.call)).toMatchObject({ location: 'device', deviceId });
    } finally { await office.close(); await live.close(); dispose(); }
  });

/** Runs the computer's mirror of its conversations once, as a connection starts it. */
async function mirrorOnce(deviceId: string) {
  // The desktop host answers the request to watch the conversation files.
  const shell = globalThis as typeof globalThis & { __ABU_SHELL__?: unknown };
  shell.__ABU_SHELL__ = { cloud: async (action: string) => {
    if (action !== 'mirror.watch') throw new Error('Unexpected host action: ' + action);
    return { ok: true, value: null };
  } };
  const connection = new AbortController();
  try {
    await watchConversationMirrors({ call: host.call, hello: { dataEpoch: host.dataEpoch } } as unknown as CloudClient,
      { serverId: host.serverId, deviceId } as PairedServer, connection.signal);
  } finally {
    connection.abort();
    delete shell.__ABU_SHELL__;
  }
}

it('takes back, and goes on mirroring, an imported conversation the restored server shows on this computer', async () => {
  const { store, dispose } = testStore();
  const live = await connect(store);
  const entry = host.entry;
  try {
    live.use();
    host.call.mockClear();
    const deviceId = host.deviceId;
    host.entry = { ...host.entry, importedFrom: { schemaVersion: 1, importedAt: 1 } };
    useChatStore.setState({ conversationIndex: { [id]: host.entry }, conversations: {} });
    // The computer mirrored the imported conversation to this server before the backup.
    allowConversationMirror(host.serverId, deviceId, id);
    store.db.prepare(`INSERT INTO conversations(id,title,location,location_epoch,device_id,status,created_at,updated_at)
      VALUES(?,'Notes','device','epoch-of-the-backup',?,'finished',1,2)`).run(id, deviceId);
    mkdirSync(join(store.dataDir, 'conversations', id), { recursive: true });
    writeComputerLines();
    await resumePendingHandoffs();
    expect(host.call).not.toHaveBeenCalledWith('handoff.release', expect.anything());
    expect(await location(host.call)).toMatchObject({ location: 'device', deviceId, locationCurrent: true, receivedLines: computerLines.length });
    expect(host.entry.readOnly).toBe(false);
    // A line written since reaches the server with the next mirror.
    const later = { id: 'later-1', role: 'user', content: 'Written after the take-back.', timestamp: 1796860812000 };
    files.set(createConversationPaths('/Users/testuser/.abu').messagesPath(id), [...computerLines, later].map(line => JSON.stringify(line) + '\n').join(''));
    await mirrorOnce(deviceId);
    expect(await location(host.call)).toMatchObject({ location: 'device', deviceId, receivedLines: computerLines.length + 1 });
    expect(readFileSync(join(store.dataDir, 'conversations', id, 'messages.jsonl'), 'utf8')).toContain('Written after the take-back.');
  } finally { host.entry = entry; await live.close(); dispose(); }
});

it('keeps a read-only copy read-only while the server has no room for its mirror, and writes it once a later connection mirrors it', async () => {
  const { store, dispose } = testStore();
  const live = await connect(store);
  try {
    live.use();
    const deviceId = host.deviceId;
    // The restored backup shows the conversation in the cloud; this computer holds its transfer record and a read-only copy.
    store.db.prepare(`INSERT INTO conversations(id,title,location,location_epoch,status,permission_mode,origin_device_id,created_at,updated_at)
      VALUES(?,'Notes','cloud','epoch-of-the-backup','finished','standard',?,1,2)`).run(id, deviceId);
    mkdirSync(join(store.dataDir, 'conversations', id), { recursive: true });
    host.entry = { ...host.entry, readOnly: true };
    useChatStore.setState({ conversationIndex: { [id]: host.entry }, conversations: {} });
    useHandoffStore.setState({ conversations: { [id]: 'cloud' }, sent: { [id]: { serverId: host.serverId, deviceId, requestId: newRequestId(), queuedInputs: queued, messageCount: 1 } } });
    writeComputerLines();
    // The computer's other mirrors fill its room on the server.
    const reservation = PENDING_MIRROR_PREFIX + 'conversation-9';
    store.db.prepare('INSERT INTO settings(key,value,updated_at,updated_by_device_id) VALUES(?,?,1,?)').run(reservation, String(2 * 1024 ** 3), deviceId);
    await resumePendingHandoffs();
    expect(await location(host.call)).toMatchObject({ location: 'device', deviceId, locationCurrent: true });
    expect(await location(host.call)).not.toHaveProperty('receivedLines');
    expect(host.entry.readOnly).toBe(true);
    expect(useHandoffStore.getState().sent).toHaveProperty(id);
    expect(getQueuedInputs(id)).toEqual([]);
    store.db.prepare('DELETE FROM settings WHERE key=?').run(reservation);
    await resumePendingHandoffs();
    expect(await location(host.call)).toMatchObject({ location: 'device', deviceId, locationCurrent: true, receivedLines: computerLines.length });
    expect(host.entry.readOnly).toBe(false);
    expect(getQueuedInputs(id).map(input => input.text)).toEqual(['Check the numbers.']);
    expect(useHandoffStore.getState().sent).toEqual({});
  } finally { await live.close(); dispose(); }
});

/** The rejections nobody handled while `body` ran. The test runner's own listeners step aside meanwhile. */
async function unhandledDuring(body: () => Promise<void>): Promise<unknown[]> {
  const reasons: unknown[] = [];
  const record = (reason: unknown) => { reasons.push(reason); };
  const runner = process.listeners('unhandledRejection');
  process.removeAllListeners('unhandledRejection');
  process.on('unhandledRejection', record);
  try {
    await body();
    // A rejection is reported once the turn that settled it ends.
    vi.useRealTimers();
    for (let turn = 0; turn < 3; turn++) await new Promise(resolve => setImmediate(resolve));
  } finally {
    process.off('unhandledRejection', record);
    for (const listener of runner) process.on('unhandledRejection', listener);
  }
  return reasons;
}

it.each(['the connection ends', 'the computer is unpaired'] as const)(
  'leaves the conversations of a take-back sent again later to the next connection when %s during it', async ending => {
    const { store, dispose } = testStore();
    let started = false;
    const live = await connect(store, () => started);
    try {
      live.use();
      const deviceId = host.deviceId;
      const office = registerDevice(store, { publicKey: 'office', name: 'Office', type: 'desktop', appVersion: '1', protocolVersion: 1 });
      store.db.prepare("INSERT INTO conversations(id,title,location,location_epoch,device_id,origin_device_id,status,created_at,updated_at) VALUES(?,'Notes','device','epoch-of-the-backup',?,?,'stopped',1,2)")
        .run(id, office.deviceId, office.deviceId);
      mkdirSync(join(store.dataDir, 'conversations', id), { recursive: true });
      writeComputerLines();
      host.call.mockClear();
      // The server is still starting: the take-back is sent again 30 seconds later.
      await resumePendingHandoffs();
      expect(host.call.mock.calls.filter(([method]) => method === 'handoff.reclaim')).toHaveLength(1);
      started = true;
      const forward = host.call.getMockImplementation()!;
      host.call.mockImplementation(async (method: string, params: object) => {
        if (ending === 'the connection ends') throw new CloudDisconnectedError();
        // The person unpairs the computer while the list is on its way.
        host.deviceId = 'another-pairing';
        return forward(method, params);
      });
      expect(await unhandledDuring(async () => { await vi.advanceTimersByTimeAsync(30_000); })).toEqual([]);
      expect(await location(forward)).toMatchObject({ location: 'device', deviceId: office.deviceId, locationCurrent: false });
      expect(host.entry.readOnly).toBe(false);
      // The next connection takes it back.
      host.deviceId = deviceId;
      host.call.mockImplementation(forward);
      await resumePendingHandoffs();
      expect(await location(host.call)).toMatchObject({ location: 'device', deviceId, locationCurrent: true, receivedLines: computerLines.length });
    } finally { await live.close(); dispose(); }
  });

it.each([
  ['zh-CN', 'Notes（这台电脑上的副本）'],
  ['en-US', 'Notes (copy on this computer)'],
] as const)('saves a local copy with its messages when a conversation released after a restore was sent to in the cloud (%s)', async (locale, expectedTitle) => {
  const previousLocale = getLanguageSetting();
  setLanguage(locale);
  const { store, dispose } = testStore();
  const live = await connect(store);
  const office = await openFileSession(store, { router: live.router, events: live.events, name: 'Office' });
  try {
    live.use();
    store.db.prepare(`INSERT INTO conversations(id,title,location,location_epoch,device_id,origin_device_id,status,created_at,updated_at)
      VALUES(?,'Notes','device','epoch-of-the-backup',?,?,'running',1,2)`).run(id, office.device.deviceId, office.device.deviceId);
    const serverDir = join(store.dataDir, 'conversations', id);
    mkdirSync(serverDir, { recursive: true });
    const backupLine = { id: 'backup-1', role: 'user', content: 'Before the backup', timestamp: 1 };
    writeFileSync(join(serverDir, 'messages.jsonl'), JSON.stringify(backupLine) + '\n');
    // 1. After the restore, the conversation is released to the cloud.
    expect(await office.client.call('handoff.release', { conversationId: id, clientRequestId: newRequestId() })).toEqual({ ok: true });
    // 2. This computer holds a writable copy with content written after the backup.
    const localLines = [
      backupLine,
      { id: 'local-after-backup', role: 'user', content: 'Written on this computer after the backup', timestamp: 3 },
    ];
    files.set(createConversationPaths('/Users/testuser/.abu').messagesPath(id), localLines.map(line => JSON.stringify(line) + '\n').join(''));
    const bindings = { triggerId: 'trigger-1', scheduledTaskId: 'schedule-1', imChannelId: 'im-1', imPlatform: 'feishu' };
    host.entry = { ...host.entry, ...bindings };
    // 3. Someone sends a message in the cloud, setting the place under the current data number.
    expect(await office.client.call('tasks.send', { conversationId: id, message: 'Continue in the cloud', clientRequestId: newRequestId() })).toEqual({ ok: true });
    // 4. This computer connects: its copy is saved as a new local conversation before the original becomes read-only.
    // The in-process server switched the shared i18n singleton to its synced settings language when the run started.
    setLanguage(locale);
    await resumePendingHandoffs();
    const copies = Object.values(host.others);
    expect(copies).toHaveLength(1);
    const [copy] = copies;
    expect(copy.id).not.toBe(id);
    expect(copy.title).toBe(expectedTitle);
    expect(copy.readOnly).toBe(false);
    // The schedule, trigger and IM channel stay with the original conversation.
    for (const key of Object.keys(bindings)) expect(copy).not.toHaveProperty(key);
    expect(host.entry).toMatchObject(bindings);
    expect(useChatStore.getState().conversationIndex[copy.id]).toMatchObject({ id: copy.id, title: expectedTitle, readOnly: false });
    const savedMessages = await loadMessages(copy.id, { strictRead: true });
    expect(savedMessages.map(m => ({ id: m.id, role: m.role, content: m.content }))).toEqual([
      { id: 'backup-1', role: 'user', content: 'Before the backup' },
      { id: 'local-after-backup', role: 'user', content: 'Written on this computer after the backup' },
    ]);
    expect(host.entry.readOnly).toBe(true);
    expect(useChatStore.getState().conversationIndex[id].readOnly).toBe(true);
    expect(useHandoffStore.getState().conversations[id]).toBe('cloud');
  } finally {
    const { triggerId: _trigger, scheduledTaskId: _schedule, imChannelId: _im, imPlatform: _platform, ...entry } = host.entry;
    host.entry = entry;
    setLanguage(previousLocale);
    await office.close();
    await live.close();
    dispose();
  }
});

it('does not save a local copy when the server already holds every message of the computer copy', async () => {
  const { store, dispose } = testStore();
  const live = await connect(store);
  const office = await openFileSession(store, { router: live.router, events: live.events, name: 'Office' });
  try {
    live.use();
    store.db.prepare(`INSERT INTO conversations(id,title,location,location_epoch,device_id,origin_device_id,status,created_at,updated_at)
      VALUES(?,'Notes','device','epoch-of-the-backup',?,?,'running',1,2)`).run(id, office.device.deviceId, office.device.deviceId);
    const serverDir = join(store.dataDir, 'conversations', id);
    mkdirSync(serverDir, { recursive: true });
    const backupLine = { id: 'backup-1', role: 'user', content: 'Before the backup', timestamp: 1 };
    const cloudLine = { id: 'cloud-2', role: 'user', content: 'Continue in the cloud', timestamp: 4 };
    writeFileSync(join(serverDir, 'messages.jsonl'), [backupLine, cloudLine].map(line => JSON.stringify(line) + '\n').join(''));
    expect(await office.client.call('handoff.release', { conversationId: id, clientRequestId: newRequestId() })).toEqual({ ok: true });
    files.set(createConversationPaths('/Users/testuser/.abu').messagesPath(id), JSON.stringify(backupLine) + '\n');
    expect(await office.client.call('tasks.send', { conversationId: id, message: 'Continue in the cloud', clientRequestId: newRequestId() })).toEqual({ ok: true });
    host.call.mockClear();
    await resumePendingHandoffs();
    expect(host.call).toHaveBeenCalledWith('conversations.read', expect.objectContaining({ id }));
    expect(Object.values(host.others)).toEqual([]);
    expect(host.entry.readOnly).toBe(true);
    expect(useHandoffStore.getState().conversations[id]).toBe('cloud');
  } finally {
    await office.close();
    await live.close();
    dispose();
  }
});

it('keeps the original conversation writable when saving the local copy fails, and handles it on the next connection', async () => {
  const { store, dispose } = testStore();
  const live = await connect(store);
  const office = await openFileSession(store, { router: live.router, events: live.events, name: 'Office' });
  try {
    live.use();
    store.db.prepare(`INSERT INTO conversations(id,title,location,location_epoch,device_id,origin_device_id,status,created_at,updated_at)
      VALUES(?,'Notes','device','epoch-of-the-backup',?,?,'running',1,2)`).run(id, office.device.deviceId, office.device.deviceId);
    const serverDir = join(store.dataDir, 'conversations', id);
    mkdirSync(serverDir, { recursive: true });
    const backupLine = { id: 'backup-1', role: 'user', content: 'Before the backup', timestamp: 1 };
    writeFileSync(join(serverDir, 'messages.jsonl'), JSON.stringify(backupLine) + '\n');
    expect(await office.client.call('handoff.release', { conversationId: id, clientRequestId: newRequestId() })).toEqual({ ok: true });
    const localLines = [
      backupLine,
      { id: 'local-after-backup', role: 'user', content: 'Written on this computer after the backup', timestamp: 3 },
    ];
    files.set(createConversationPaths('/Users/testuser/.abu').messagesPath(id), localLines.map(line => JSON.stringify(line) + '\n').join(''));
    expect(await office.client.call('tasks.send', { conversationId: id, message: 'Continue in the cloud', clientRequestId: newRequestId() })).toEqual({ ok: true });
    const originalSet = files.set.bind(files);
    let failed = false;
    files.set = ((key: string, value: string) => {
      if (!failed && !key.includes(id)) {
        failed = true;
        throw new Error('Disk write failed');
      }
      return originalSet(key, value);
    }) as typeof files.set;
    try {
      await resumePendingHandoffs();
      expect(failed).toBe(true);
      expect(host.entry.readOnly).toBe(false);
      expect(useHandoffStore.getState().conversations[id]).not.toBe('cloud');
      expect(Object.values(host.others)).toEqual([]);
    } finally {
      files.set = originalSet;
    }
    await resumePendingHandoffs();
    expect(Object.values(host.others)).toHaveLength(1);
    expect(host.entry.readOnly).toBe(true);
    expect(useHandoffStore.getState().conversations[id]).toBe('cloud');
  } finally {
    await office.close();
    await live.close();
    dispose();
  }
});
