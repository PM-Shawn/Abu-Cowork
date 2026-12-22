// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createProjectHost } from '../../../electron/projectHost.cjs';
import { createLibraryTransfers, createLibraryWatcher } from '../../../electron/cloud/libraryWatcher.cjs';
import { memoryHash, memoryIdentity, privateFilename } from '../memdir/privateMemory';
import { parseMemoryEntry } from '../memdir/memoryEntry';
import { recordMemoryAccess } from '../memdir/types';
import { createLibrarySync } from './librarySync';
import { projectKey } from '../memdir/projectKey';
import { sanitizePath } from '../memdir/legacyProjectKey';
import type { LibraryTransfer } from './librarySync';
import { createCloudHost, cloudReply } from '../../../electron/cloud/linkHost.cjs';
import { createMigration, readMigratedProviders } from '../../../server/src/daemon/migration';
import { registerDevice } from '../../../server/src/store/devices';
import { testStore } from '../../../server/src/testing/fixtures';
import { TransferRegistry } from '../../../server/src/link/transfers';
import { IdempotencyCache } from '../../../server/src/link/idempotency';
import { createLibrary } from '../../../server/src/daemon/library';
import { methods, type BulkHeader } from '@abu/protocol';
import { cloudConnection } from './connection';
import { confirmMigration, readMigrationExclusions, uploadLibraryFile } from './migrationManifest';

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each(['upgrade', 'known-empty', 'late', 'edited', 'private'] as const)('keeps a cloud deletion through confirmMigration on a second computer and restart (%s)', async when => {
  const fixture = testStore();
  const { store, clock } = fixture;
  try {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(clock());
    const transfers = new TransferRegistry(clock);
    const remote = join(store.dataDir, 'home/.abu');
    const workspace = '/desk/合同';
    const key = projectKey(workspace);
    const source = 'projects/' + sanitizePath(workspace) + '/memory/note.md';
    const copy = 'projects/' + key + '/memory/note.md';
    const content = '---\nname: note\n---\n\nfirst';
    const addTask = () => store.db.prepare(`INSERT INTO conversations
      (id, title, location, status, workspace_kind, origin_path, created_at, updated_at)
      VALUES ('id', 'Review', 'cloud', 'idle', 'upload', ?, 1, 1)`).run(workspace);
    if (when !== 'late') addTask();
    const edit = when === 'edited' || when === 'private';
    if (when === 'upgrade' || edit) {
      mkdirSync(dirname(join(remote, source)), { recursive: true });
      writeFileSync(join(remote, source), content);
    }
    let library = createLibrary(store, transfers, () => 0);
    if (edit) library.scan();
    await library.start();
    clock.advance(200);
    vi.setSystemTime(clock());
    let serial = 0;
    async function pair(label: string) {
      const { deviceId } = registerDevice(store, {
        name: label, type: 'desktop', publicKey: label, appVersion: '1', protocolVersion: 2,
      });
      const server = { deviceId, serverId: 'test-server', serverEndpointId: 'endpoint', serverName: 'Test' };
      const root = join(store.dataDir, label, '.abu');
      mkdirSync(dirname(join(root, source)), { recursive: true });
      writeFileSync(join(root, source), content);
      const lastCopies = ['memory/last-' + label + '.md', 'skills/last-' + label + '/SKILL.md'];
      const legacy = join(root, 'projects', sanitizePath(workspace));
      if (when === 'known-empty') {
        for (const path of lastCopies) {
          mkdirSync(dirname(join(legacy, path)), { recursive: true });
          writeFileSync(join(legacy, path), content + label);
        }
      }
      const journal = createLibraryTransfers(root);
      const host = createProjectHost({ home: dirname(root), onCopies: journal.record, now: clock,
        onTransfer: (item: LibraryTransfer) => journal.record([item]) });
      await host.start(when === 'upgrade' ? [workspace] : []);
      await host.prepare(workspace);
      const personal = 'projects/' + key + '/memory/' + label + '.md';
      if (when === 'known-empty') {
        for (const path of lastCopies) rmSync(join(legacy, path));
        writeFileSync(join(root, personal), content + label);
      }
      if (label === 'second' && (when === 'upgrade' || when === 'late')) {
        const raw = readFileSync(join(root, copy), 'utf8');
        const entry = parseMemoryEntry(raw);
        if (entry.status !== 'present') throw new Error('Missing migrated note');
        writeFileSync(join(root, copy), recordMemoryAccess(raw, entry, clock()));
      }
      if (label === 'first' && when === 'edited') writeFileSync(join(root, copy), content + ' update');
      if (label === 'first' && when === 'private') {
        await host.makePrivate({ workspacePath: workspace, filename: 'note.md', originalHash: memoryHash(content) });
      }
      const watcher = createLibraryWatcher(root);
      const files = journal.initial(watcher.snapshot());
      const migration = createMigration(store, async () => ({ status: 'ready' }), library);
      vi.spyOn(cloudConnection, 'getSnapshot').mockReturnValue({ server, status: 'connected', revision: 1 });
      vi.spyOn(cloudConnection, 'connectionClock').mockReturnValue({
        correction: 0, hello: { dataEpoch: 'epoch' } as NonNullable<ReturnType<typeof cloudConnection.connectionClock>>['hello'],
      });
      const dataDir = dirname(root);
      writeFileSync(join(dataDir, 'server.json'), JSON.stringify(server));
      const desktop = createCloudHost({ dataDir, libraryRoot: root, native: {}, secrets: {},
        libraryMigration: { projectHost: host, transfers: journal } });
      vi.stubGlobal('__ABU_SHELL__', { cloud: async (action: string, request: unknown) => {
        if (action === 'library.snapshot' || action === 'library.apply') return cloudReply(desktop, { action, request });
        if (action === 'migration.read' || action === 'migration.save') return { ok: true, value: null };
        if (action === 'bulk.upload') return { ok: true, value: { ok: true } };
        throw new Error('Unexpected request');
      } });
      vi.spyOn(cloudConnection, 'call').mockImplementation(async (method, params) => {
        if (method === 'migration.apply') return migration(deviceId, methods[method].params.parse(params));
        if (method !== 'library.files.put') throw new Error('Unexpected method');
        const file = methods[method].params.parse(params);
        const transferId = 'confirmed-' + ++serial;
        writeFileSync(join(store.dataDir, transferId), readFileSync(join(root, file.path)));
        transfers.offerFinishedUpload(deviceId, transferId, store.dataDir, file);
        return { transferId, kind: 'upload', offset: 0 };
      });
      await confirmMigration(cloudConnection, { files, projects: await host.projectAssignments(), providers: [], connectors: [], sitePermissions: {} },
        { providers: [], connectors: [] });
      if (when === 'known-empty') {
        await host.prepare(workspace);
        expect(existsSync(join(root, copy))).toBe(false);
        expect(readFileSync(join(remote, personal), 'utf8')).toBe(content + label);
        expect(readFileSync(join(remote, source), 'utf8')).toBe(content);
        expect(existsSync(join(remote, copy))).toBe(false);
        for (const path of lastCopies) {
          for (const base of [root, remote]) {
            expect(readFileSync(join(base, 'projects', key, path), 'utf8')).toBe(content + label);
          }
        }
        expect(library.pull(deviceId, null).changes.some(change => change.deleted)).toBe(false);
        return;
      }
      if (edit || label === 'second') {
        const stored = localStorage.getItem(`abu-cloud-library:${server.serverId}:${deviceId}`);
        if (!stored) throw new Error('Missing paired library');
        const sync = createLibrarySync(deviceId, clock, {
          snapshot: async offset => ({ files: watcher.snapshot(), transfers: journal.since(offset), projects: await host.projectAssignments() }),
          exchange: async (projects, origins) => library.exchange(projects, origins),
          assignments: (projects, folders) => host.acceptAssignments(projects, folders),
          remember: versions => journal.remember(versions),
          apply: async (change, _header, expected) => watcher.apply(change.path, change.deleted ? null : readFileSync(join(remote, change.path)),
            change.deleted ? null : change.sha256, expected),
          upload: async () => { throw new Error('Unexpected repeat upload'); },
          pull: async since => library.pull(deviceId, since),
          push: async changes => {
            for (const change of changes) expect(library.apply(deviceId, change).status).not.toBe('failed');
            return { ok: true, versions: library.versions(changes) };
          },
          save: () => {},
        }, JSON.parse(stored).library);
        await sync.synchronize();
        const path = when === 'private' ? copy.replace('note.md', privateFilename('note.md')) : copy;
        for (const home of [root, remote]) {
          if (label === 'second') {
            for (const target of [source, copy, path]) expect(existsSync(join(home, target))).toBe(false);
          }
          else if (when === 'edited') expect(readFileSync(join(home, path), 'utf8')).toBe(content + ' update');
          else {
            expect(existsSync(join(home, copy))).toBe(false);
            expect(readFileSync(join(home, path), 'utf8')).toContain('private: true');
          }
        }
      }
    }
    await pair('first');
    if (when === 'known-empty') {
      library = createLibrary(store, transfers, () => 0);
      await library.start();
      await pair('second');
      expect(library.pull('second', null).projects).toContainEqual({ key, folder: sanitizePath(workspace), owns: false });
      return;
    }
    if (!edit) for (const path of [source, copy]) {
      expect.soft(library.pull('first', null).changes.find(row => row.path === path)?.hlc).toMatchObject({ time: 0, counter: 0 });
    }
    if (when === 'late') addTask();
    library = createLibrary(store, transfers, () => 0);
    await library.start();
    const actual = when === 'private' ? copy.replace('note.md', privateFilename('note.md')) : copy;
    const file = join(remote, actual);
    if (!edit) expect(readFileSync(file, 'utf8')).toBe(content);
    clock.advance(100);
    expect(await library.commitMemory(key, { action: 'delete', changes: [{ path: actual, content: null,
      sha256: memoryHash(readFileSync(file, 'utf8')), identity: memoryIdentity(lstatSync(file, { bigint: true })) }] })).toEqual({ committed: true });
    for (const path of [source, copy, actual]) expect(existsSync(join(remote, path))).toBe(false);
    clock.advance(200);
    vi.setSystemTime(clock());
    await pair('second');
    library = createLibrary(store, transfers, () => 0);
    await library.start();
    for (const path of [source, copy, actual]) {
      expect(existsSync(join(remote, path))).toBe(false);
      expect(library.pull('first', null).changes).toContainEqual(expect.objectContaining({ path, deleted: true }));
    }
  } finally {
    fixture.dispose();
  }
});

it('sends each file byte once across a broken bulk connection and starts changed content at zero', async () => {
  const fixture = testStore();
  try {
    const transfers = new TransferRegistry(fixture.clock);
    const cache = new IdempotencyCache(fixture.store);
    const library = createLibrary(fixture.store, transfers, () => 0);
    const server = { deviceId: 'desktop', serverId: 'server', serverEndpointId: 'endpoint', serverName: 'Review' };
    const disconnected = new Error('Connection interrupted');
    const closed = new Error('Connection finished');
    const headers: BulkHeader[] = [];
    const received: Buffer[] = [];
    let interrupt = true;
    const native = { LinkEndpoint: { bind: async () => ({
      close: async () => {},
      connect: async () => ({ close: () => {}, openBi: async () => {
        const chunks: Buffer[] = [];
        const replies: Buffer[] = [];
        return {
          write: async (chunk: Uint8Array) => { chunks.push(Buffer.from(chunk)); },
          finish: async () => {
            const header = chunks.shift()!;
            headers.push(JSON.parse(header.toString()));
            const cut = interrupt;
            interrupt = false;
            const body = cut ? chunks.slice(0, 1) : chunks;
            received.push(...body);
            const network = [header, ...body];
            let accepted = false;
            const served = transfers.serve({
              close: () => {},
              acceptBi: async () => {
                if (accepted) throw closed;
                accepted = true;
                return {
                  read: async () => {
                    if (!network.length && cut) throw disconnected;
                    return network.shift() ?? null;
                  },
                  write: async chunk => { replies.push(Buffer.from(chunk)); },
                  finish: async () => {},
                };
              },
            }, server.deviceId, () => {});
            if (cut) return served;
            await expect(served).rejects.toBe(closed);
          },
          read: async () => replies.shift() ?? null,
        };
      } }),
    }) } };
    const libraryRoot = join(fixture.dir.path, 'desktop-library');
    mkdirSync(join(libraryRoot, 'skills'), { recursive: true });
    const host = createCloudHost({ native, libraryRoot, dataDir: fixture.dir.path,
      secrets: { get: () => Buffer.alloc(32).toString('base64'), unreadable: () => false } });
    writeFileSync(join(fixture.dir.path, 'server.json'), JSON.stringify(server));
    vi.stubGlobal('__ABU_SHELL__', { cloud: (action: string, request: unknown) => cloudReply(host, { action, request }) });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(cloudConnection, 'getSnapshot').mockReturnValue({ server, status: 'connected', revision: 1 });
    vi.spyOn(cloudConnection, 'connectionClock').mockReturnValue({
      correction: 0, hello: { dataEpoch: 'epoch' } as NonNullable<ReturnType<typeof cloudConnection.connectionClock>>['hello'],
    });
    vi.spyOn(cloudConnection, 'call').mockImplementation(async (method, params) => {
      if (method !== 'library.files.put') throw new Error('Unexpected request');
      const file = params as Parameters<typeof library.offer>[1];
      return cache.run(server.deviceId, method, file, () => library.offer(server.deviceId, file));
    });
    const bytes = Buffer.concat([Buffer.alloc(65536, 23), Buffer.alloc(65536, 19)]);
    const file = { path: 'skills/note', sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length };
    writeFileSync(join(libraryRoot, file.path), bytes);
    await expect(uploadLibraryFile(cloudConnection, file)).rejects.toMatchObject({ code: 'libraryFileError' });
    const transferId = await uploadLibraryFile(cloudConnection, file);
    expect(headers.map(({ offset }) => offset)).toEqual([0, 65536]);
    expect(headers[0].transferId).toBe(transferId);
    expect(Buffer.concat(received)).toEqual(bytes);
    expect(readFileSync(transfers.confirmedUpload(server.deviceId, transferId, file)!)).toEqual(bytes);
    bytes.fill(42);
    writeFileSync(join(libraryRoot, file.path), bytes);
    const changed = await uploadLibraryFile(cloudConnection, { ...file, sha256: createHash('sha256').update(bytes).digest('hex') });
    expect(changed).not.toBe(transferId);
    expect(headers.at(-1)?.offset).toBe(0);
  } finally {
    fixture.dispose();
  }
});

it('reopens the paired migration after a lost reply and withdraws the deselected model', async () => {
  const fixture = testStore();
  try {
    vi.useFakeTimers();
    vi.setSystemTime(fixture.clock());
    const device = registerDevice(fixture.store, {
      type: 'desktop', name: 'Review', publicKey: 'test-device', appVersion: '1', protocolVersion: 1,
    });
    const server = { deviceId: device.deviceId, serverId: 'server', serverEndpointId: 'endpoint', serverName: 'Review' };
    const open = () => createCloudHost({ dataDir: fixture.dir.path, native: {}, secrets: {} });
    let host = open();
    writeFileSync(join(fixture.dir.path, 'server.json'), JSON.stringify(server));
    vi.stubGlobal('__ABU_SHELL__', { cloud: (action: string, request: unknown) => cloudReply(host, { action, request }) });
    vi.spyOn(cloudConnection, 'getSnapshot').mockReturnValue({ server, status: 'connected', revision: 1 });
    vi.spyOn(cloudConnection, 'connectionClock').mockReturnValue({
      correction: 0, hello: { dataEpoch: 'epoch' } as NonNullable<ReturnType<typeof cloudConnection.connectionClock>>['hello'],
    });
    const migrate = createMigration(fixture.store, async () => ({ status: 'ready' }));
    let drop = true;
    vi.spyOn(cloudConnection, 'call').mockImplementation(async (method, params) => {
      if (method !== 'migration.apply') throw new Error('Unexpected request');
      const result = await migrate(server.deviceId, params as Parameters<typeof migrate>[1]);
      if (drop) { drop = false; throw new Error('Lost reply'); }
      return result;
    });
    const sources = { files: [], providers: [{ id: 'model', name: 'Model', config: {}, secrets: { apiKey: 'fixture' } }],
      connectors: [], sitePermissions: {} };
    await expect(confirmMigration(cloudConnection, sources, { providers: [], connectors: [] })).rejects.toThrow('Lost reply');
    expect(readMigratedProviders(fixture.store)).toHaveLength(1);
    host = open();
    await confirmMigration(cloudConnection, sources, { providers: ['model'], connectors: [] });
    expect(await readMigrationExclusions(cloudConnection)).toEqual({ providers: ['model'], connectors: [] });
    expect(readMigratedProviders(fixture.store)).toEqual([]);
    expect(fixture.store.db.prepare('SELECT id FROM secrets').all()).toEqual([]);
  } finally {
    fixture.dispose();
  }
});
