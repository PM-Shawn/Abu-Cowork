// @vitest-environment happy-dom
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homeDir } from '@tauri-apps/api/path';
import { exists, lstat, readDir, readTextFile } from '@tauri-apps/plugin-fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { methods } from '@abu/protocol';
import { agentRegistry } from '@/core/agent/registry';
import { usePluginStore } from '@/stores/pluginStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { createLibraryTransfers, createLibraryWatcher } from '../../../electron/cloud/libraryWatcher.cjs';
import { createCloudHost, cloudReply } from '../../../electron/cloud/linkHost.cjs';
import { createProjectHost } from '../../../electron/projectHost.cjs';
import { createLibrary } from '../../../server/src/daemon/library';
import { createMigration } from '../../../server/src/daemon/migration';
import { TransferRegistry } from '../../../server/src/link/transfers';
import { registerDevice } from '../../../server/src/store/devices';
import { testStore } from '../../../server/src/testing/fixtures';
import { boundRequests } from '@/test/cloudRequests';
import { joinPath, normalizeSeparators } from '@/utils/pathUtils';
import type { CloudConnection } from './connection';
import { confirmMigration, installDesktopLibrarySync } from './migrationManifest';

let fixture: ReturnType<typeof testStore>;
let stop: (() => Promise<void>) | undefined;
beforeEach(() => { fixture = testStore(); });
afterEach(async () => {
  await stop?.();
  stop = undefined;
  fixture.dispose();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** A desktop paired with a real library of a server; only the wire between them is replaced. */
async function pair(capabilities: string[], soul?: string) {
  const { store, clock } = fixture;
  vi.spyOn(Date, 'now').mockImplementation(() => clock());
  const { deviceId } = registerDevice(store, { name: 'Office', type: 'desktop', publicKey: 'office', appVersion: '1', protocolVersion: 2 });
  const server = { deviceId, serverId: 'test-server', serverEndpointId: 'endpoint', serverName: 'Test' };
  const transfers = new TransferRegistry(clock);
  const library = createLibrary(store, transfers, () => 0);
  await library.start();
  const migration = createMigration(store, async () => ({ status: 'ready' }), library);
  const root = join(store.dataDir, 'office/.abu');
  mkdirSync(root, { recursive: true });
  const local = join(root, 'SOUL.md');
  const remote = join(store.dataDir, 'home/.abu/SOUL.md');
  if (soul !== undefined) writeFileSync(local, soul);
  writeFileSync(join(dirname(root), 'server.json'), JSON.stringify(server));
  const journal = createLibraryTransfers(root);
  const projectHost = createProjectHost({ home: dirname(root), onCopies: journal.record, now: clock });
  await projectHost.start([]);
  const host = createCloudHost({ dataDir: dirname(root), libraryRoot: root, native: {}, secrets: {}, libraryMigration: { projectHost, transfers: journal } });
  const offered = new Map<string, string>();
  vi.stubGlobal('__ABU_SHELL__', { cloud: async (action: string, request: { header?: { transferId: string } }) => {
    if (action === 'migration.read') return { ok: true, value: null };
    if (action === 'bulk.upload') return { ok: true, value: { ok: true } };
    if (action === 'bulk.download') return { ok: true, value: new Uint8Array(readFileSync(offered.get(request.header!.transferId)!)) };
    if (!action.startsWith('library.') && action !== 'migration.save') throw new Error(`Unexpected request: ${action}`);
    return cloudReply(host, { action, request });
  } });
  let serial = 0;
  const call = vi.fn(async (method: string, params: never) => {
    if (method === 'migration.apply') return migration(deviceId, methods[method].params.parse(params));
    if (method === 'settings.pull') return { changes: [], cursor: 0 };
    if (method === 'library.pull') {
      const pulled = library.pull(deviceId, methods[method].params.parse(params).since);
      for (const change of pulled.changes) if (!change.deleted) offered.set(change.transferId, join(store.dataDir, 'home/.abu', change.path));
      return pulled;
    }
    if (method === 'library.push') {
      const { changes } = methods[method].params.parse(params);
      for (const change of changes) expect(library.apply(deviceId, change).status).not.toBe('failed');
      return { ok: true, versions: library.versions(changes) };
    }
    if (method !== 'library.files.put') throw new Error(`Unexpected RPC: ${method}`);
    const file = methods[method].params.parse(params);
    const transferId = `upload-${++serial}`;
    writeFileSync(join(store.dataDir, transferId), readFileSync(join(root, file.path)));
    transfers.offerFinishedUpload(deviceId, transferId, store.dataDir, file);
    return { transferId, kind: 'upload', offset: 0 };
  });
  const hello = { dataEpoch: 'epoch', capabilities };
  let connected = true;
  let changed = () => {};
  let received: (event: { type: string }) => void = () => {};
  const getSnapshot = () => ({ server, status: connected ? 'connected' : 'offline', revision: 1, dataEpoch: hello.dataEpoch });
  const connection = {
    getSnapshot, ...boundRequests(getSnapshot, call),
    connectionClock: () => connected ? { hello, correction: 0 } : null,
    subscribe: (listener: () => void) => { changed = listener; return () => {}; },
    onEvent: (listener: typeof received) => { received = listener; return () => {}; },
  } as unknown as CloudConnection;
  await confirmMigration(connection, { files: createLibraryWatcher(root).snapshot(), providers: [], connectors: [], sitePermissions: {} },
    { providers: [], connectors: [] });
  stop = installDesktopLibrarySync(connection);
  return {
    local, remote, call,
    /** The edits this computer has yet to send. */
    waiting: () => JSON.parse(localStorage.getItem(`abu-cloud-library:${server.serverId}:${deviceId}`)!).library.pending,
    setConnected(value: boolean) { connected = value; changed(); },
    /** What a cloud task's `update_soul` leaves behind. */
    editOnServer(text: string) {
      clock.advance(1_000);
      mkdirSync(dirname(remote), { recursive: true });
      writeFileSync(remote, text);
      library.scan();
      received({ type: 'library.changed' });
    },
    editHere(text: string) {
      clock.advance(1_000);
      writeFileSync(local, text);
      changed();
    },
  };
}

const text = (path: string) => existsSync(path) ? readFileSync(path, 'utf8') : null;

it('keeps the personality the same on both sides, an emptied one included', async () => {
  useSettingsStore.setState({ soulInitialized: false });
  const { local, remote, editOnServer, editHere, setConnected, waiting } = await pair(['conversationTools'], 'Be brief.\n');
  expect(text(remote)).toBe('Be brief.\n');

  editOnServer('Be kind.\n');
  await vi.waitFor(() => expect(text(local)).toBe('Be kind.\n'), 5_000);
  await vi.waitFor(() => expect(useSettingsStore.getState().soulInitialized).toBe(true));

  editHere('Be bold.\n');
  await vi.waitFor(() => expect(text(remote)).toBe('Be bold.\n'), 5_000);

  setConnected(false);
  editHere('Be calm.\n');
  await vi.waitFor(() => expect(waiting()).toEqual([expect.objectContaining({ path: 'SOUL.md', deleted: false })]));
  expect(text(remote)).toBe('Be bold.\n');
  setConnected(true);
  await vi.waitFor(() => expect(text(remote)).toBe('Be calm.\n'), 5_000);

  editHere('');
  await vi.waitFor(() => expect(text(remote)).toBe(''), 5_000);
});

it('introduces the personality of the server to a computer that has none', async () => {
  useSettingsStore.setState({ soulInitialized: false });
  const { local, editOnServer } = await pair(['conversationTools']);
  editOnServer('Be kind.\n');
  await vi.waitFor(() => expect(text(local)).toBe('Be kind.\n'), 5_000);
  await vi.waitFor(() => expect(useSettingsStore.getState().soulInitialized).toBe(true));
});

it('disables the experts of a plugin on the server while the plugin is switched off here', async () => {
  const file = join(fixture.dir.path, '.abu/agents/reviewer/AGENT.md');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, '---\nname: reviewer\ndescription: Reviews\n---\nReview the text.\n');
  const kind = (entry: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }) =>
    ({ isFile: entry.isFile(), isDirectory: entry.isDirectory(), isSymlink: entry.isSymbolicLink() });
  vi.mocked(homeDir).mockResolvedValue(fixture.dir.path);
  vi.mocked(exists).mockImplementation(async path => existsSync(String(path)));
  vi.mocked(readTextFile).mockImplementation(async path => readFileSync(String(path), 'utf8'));
  vi.mocked(lstat).mockImplementation(async path => kind(lstatSync(String(path))) as Awaited<ReturnType<typeof lstat>>);
  vi.mocked(readDir).mockImplementation(async path => readdirSync(String(path), { withFileTypes: true })
    .map(entry => ({ name: entry.name, ...kind(entry) })));
  await agentRegistry.discoverAgents();
  const before = usePluginStore.getState();
  const plugin = (enabled: boolean) => usePluginStore.setState({ activationReady: true, activationByKey: {
    'office@market': {
      enabled, root: joinPath(fixture.dir.path, 'office'), skillDirs: [], legacySkills: false, agentFiles: [normalizeSeparators(file)], mcpServers: [],
    },
  } });
  plugin(true);
  const { call } = await pair([]);
  const disabled = () => call.mock.calls.flatMap(([method, params]) => {
    if (method !== 'migration.apply') return [];
    const { preferences } = methods['migration.apply'].params.parse(params);
    return preferences ? [preferences.values.disabledAgents] : [];
  }).at(-1);
  try {
    expect(disabled()).not.toContain('reviewer');
    plugin(false);
    await vi.waitFor(() => expect(disabled()).toContain('reviewer'), 5_000);
    plugin(true);
    await vi.waitFor(() => expect(disabled()).not.toContain('reviewer'), 5_000);
    expect(useSettingsStore.getState().disabledAgents).not.toContain('reviewer');
  } finally { usePluginStore.setState(before); }
});

it('sends no personality to a server that does not keep it', async () => {
  const { remote, call, editHere } = await pair([], 'Be brief.\n');
  editHere('Be bold.\n');
  await vi.waitFor(() => expect(call.mock.calls.filter(([method]) => method === 'library.pull').length).toBeGreaterThan(0), 5_000);
  await stop!();
  expect(text(remote)).toBeNull();
  expect(JSON.stringify(call.mock.calls)).not.toContain('SOUL.md');
});
