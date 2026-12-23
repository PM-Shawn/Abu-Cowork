import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { memoryIdentity } from '@/core/memdir/privateMemory';
import { createNodeSecretRedactor } from '../worker/hosts/nodeSecretRedactor';
import { workerOutput } from '../worker/workerOutput';
import { createDaemonChannel } from '../worker/daemonChannel';
import { loadMemoryIndex, readMemory } from '../../../sidecar/src/shims/memdirScan';
import { daemonMethods } from '@abu/protocol/worker';
import type { RuntimeHost } from '@/core/agent/runtimeHost';
import { runtimeHostContext } from '../../../sidecar/src/runtimeHostContext';
import { workerMemoryTools, withMemoryLock } from '../worker/hosts/workerMemory';
import type { DaemonParams } from '../worker/daemonChannel';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEventLog } from '../link/events';
import { TransferRegistry } from '../link/transfers';
import { testStore } from '../testing/fixtures';
import { createLibrary } from './library';

vi.mock('@/core/memdir/paths', () => import('../../../sidecar/src/shims/memdirPaths'));
vi.mock('@/core/memdir/scan', () => import('../../../sidecar/src/shims/memdirScan'));

describe('server library', () => {
  let fixture: ReturnType<typeof testStore>;
  let library: ReturnType<typeof createLibrary>;
  let events: ReturnType<typeof createEventLog>;

  beforeEach(() => {
    fixture = testStore();
    events = createEventLog(fixture.store);
    library = createLibrary(fixture.store, new TransferRegistry(fixture.clock), (...args) => events.publishEvent(...args));
  });
  afterEach(() => fixture.dispose());

  it('refuses direct reads of linked files and removes withheld targets from the worker index', async () => {
    const home = join(fixture.store.dataDir, 'home');
    const folder = join(home, '.abu/memory');
    writeMemory('bad.md');
    symlinkSync(join(folder, 'bad.md'), join(folder, 'link.md'));
    writeFileSync(join(folder, 'MEMORY.md'), '- [label](bad.md) private\nsensitive continuation\n- [label](link.md) private');
    const host = { memoryProjectKey: null, directories: { homeDir: home } } as unknown as RuntimeHost;
    await runtimeHostContext.run(host, async () => {
      expect(await readMemory(folder, 'link.md')).toEqual({ status: 'unreadable' });
      expect(await loadMemoryIndex(null)).toBe('');
    });
  });

  it.each(['clear', 'delete', 'edit'])('refuses a same-content replacement during worker %s', async action => {
    const home = join(fixture.store.dataDir, 'home');
    const folder = join(home, '.abu/memory');
    const filename = 'note.md';
    const file = join(folder, filename);
    const content = '---\nname: note\ncreated: 1\nupdated: 1\n---\nbody';
    writeMemory(filename);
    writeFileSync(file, content);
    let calls = 0;
    const tools = workerMemoryTools({ request: async (method: string, params: unknown) => {
      expect(method).toBe('memory.commit');
      const batch = daemonMethods['memory.commit'].params.parse(params);
      if (++calls === 1) {
        renameSync(file, join(folder, 'previous'));
        writeFileSync(file, content);
        writeFileSync(join(folder, 'another.md'), content);
      }
      return library.commitMemory(null, batch) as never;
    } });
    const host = { memoryProjectKey: null, directories: { homeDir: home, appDataDir: fixture.store.dataDir } } as unknown as RuntimeHost;
    const update = tools.find(t => t.name === 'update_memory')!;
    vi.useFakeTimers({ toFake: ['Date'], now: fixture.clock() });
    try {
      const result = await runtimeHostContext.run(host, () => update.execute({ action, filename, content: 'edited' }));
      expect(result).toContain('Error updating memory');
    } finally { vi.useRealTimers(); }
    expect(readFileSync(file, 'utf8')).toBe(content);
    expect(readFileSync(join(folder, 'another.md'), 'utf8')).toBe(content);
    expect(calls).toBe(1);
  });

  it('sends a private edit as one conditional batch and only exposes the replacement name', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: fixture.clock() });
    const home = join(fixture.store.dataDir, 'home');
    const filename = 'project_salary_73000.md';
    const file = join(home, '.abu/memory', filename);
    writeMemory(filename);
    writeFileSync(file, '---\nname: salary 73000\ncreated: 42\ndescription: salary 73000\nprivate: no\n---\n\nsalary 73000\n');
    const calls: DaemonParams<'memory.commit'>[] = [];
    const tools = workerMemoryTools({ request: async (method: string, params: unknown) => {
      expect(method).toBe('memory.commit');
      const batch = daemonMethods['memory.commit'].params.parse(params);
      calls.push(batch);
      return library.commitMemory(null, batch) as never;
    } });
    const host = { memoryProjectKey: null, directories: { homeDir: home, appDataDir: fixture.store.dataDir } } as unknown as RuntimeHost;
    const edit = tools.find(t => t.name === 'update_memory')!;
    try {
      const result = await runtimeHostContext.run(host, () => edit.execute({ action: 'edit', filename, private: true, content: 'new note' }));
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ action: 'edit', changes: [
        { content: expect.stringContaining('new note'), path: expect.stringMatching(/^memory\/private_[a-f0-9]{32}\.md$/) },
        { content: null, path: 'memory/' + filename },
      ] });
      expect(existsSync(file)).toBe(false);
      const path = calls[0].changes[0].path;
      expect(readFileSync(join(home, '.abu', path), 'utf8')).toContain('private: true');
      expect(result).not.toContain('73000');
      expect(await runtimeHostContext.run(host, () => edit.execute({ action: 'delete', filename }))).not.toContain('73000');
      await runtimeHostContext.run(host, () => edit.execute({ action: 'delete', filename: path.slice('memory/'.length) }));
      expect(calls[1]).toMatchObject({ action: 'delete' });
      expect(existsSync(join(home, '.abu', path))).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('keeps invalid memory parameters out of worker diagnostics and the rejected error', async () => {
    const fatal = vi.fn();
    const write = vi.fn();
    const channel = createDaemonChannel({ write, fatal });
    const marker = 'BODY_MARKER ollama';
    const change = { path: 'memory/ollama.md', content: marker, sha256: null, [marker]: marker };
    const request = channel.request('memory.commit', { action: 'add', changes: [change] });
    await expect(request).rejects.toThrow('Invalid params for memory.commit');
    expect(write).not.toHaveBeenCalled();
    expect(fatal).toHaveBeenCalledOnce();
    expect(fatal.mock.calls[0][0].cause).toBeUndefined();
  });

  it.each(['edit', 'delete'])('keeps a desktop %s arriving between a memory read and its access update', async change => {
    vi.useFakeTimers({ toFake: ['Date'], now: fixture.clock() });
    const { store } = fixture;
    const home = join(store.dataDir, 'home');
    const path = 'memory/note.md';
    const target = join(home, '.abu', path);
    const note = '---\nname: note\ncreated: 1\nupdated: 1\naccessCount: 0\n---\n';
    writeMemory('note.md');
    writeFileSync(target, note + 'old');
    const transfers = new TransferRegistry(fixture.clock);
    library = createLibrary(store, transfers, events.publishEvent);
    library.scan();
    const staged = join(store.dataDir, 'incoming');
    const content = note + 'new';
    writeFileSync(staged, content);
    vi.spyOn(transfers, 'confirmedUpload').mockReturnValue(staged);
    const deviceId = 'desktop';
    const hlc = { deviceId, time: fixture.clock() + 1, counter: 0 };
    const prior = library.pull(deviceId, null).changes[0];
    const expected = { hlc: prior.hlc, sha256: createHash('sha256').update(note + 'old').digest('hex') };
    const apply = () => library.apply(deviceId, change === 'delete' ? { path, hlc, deleted: true, expected } : {
      path, hlc, deleted: false, transferId: 'incoming', size: Buffer.byteLength(content),
      sha256: createHash('sha256').update(content).digest('hex'),
    });
    let applied: ReturnType<typeof apply> | undefined;
    const host = { memoryProjectKey: null, directories: { homeDir: home, appDataDir: store.dataDir } } as unknown as RuntimeHost;
    const tools = workerMemoryTools({ request: async (method: string, params: unknown) => {
      expect(method).toBe('memory.touch');
      expect(params).toEqual({ paths: [path] });
      applied = apply();
      return library.touchMemory(null, params as DaemonParams<'memory.touch'>) as never;
    } });
    try {
      const read = tools.find(tool => tool.name === 'read_memory')!;
      const result = await runtimeHostContext.run(host, () => read.execute({ filename: 'note.md' }));
      expect(applied).toEqual({ status: 'applied' });
      if (change === 'delete') expect(existsSync(target)).toBe(false);
      else {
        expect(readFileSync(target, 'utf8')).toContain('new');
        expect(readFileSync(target, 'utf8')).toContain('accessCount: 1');
        expect(result).toContain('old');
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves file data across the worker output boundary and filters other messages', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: fixture.clock() });
    const home = join(fixture.store.dataDir, 'home');
    const redactor = createNodeSecretRedactor();
    redactor.add(['ollama']);
    const calls: unknown[] = [];
    const tools = workerMemoryTools({ request: async (method: string, params: unknown) => {
      const output = workerOutput({ jsonrpc: '2.0', id: 'sq-1', method, params }, redactor);
      calls.push(output);
      if (method === 'memory.touch') return library.touchMemory(null, daemonMethods[method].params.parse(output.params)) as never;
      if (method === 'memory.commit') return library.commitMemory(null, daemonMethods[method].params.parse(output.params)) as never;
      if (method === 'memory.conversations' || method === 'memory.conversations.search') return [] as never;
      throw new Error('Unexpected request');
    } });
    const host = { memoryProjectKey: null, directories: { homeDir: home, appDataDir: fixture.store.dataDir } } as unknown as RuntimeHost;
    const call = (name: string, input: Record<string, unknown>) =>
      runtimeHostContext.run(host, () => tools.find(t => t.name === name)!.execute(input));
    try {
      const filename = 'project_ollama.md';
      const file = join(home, '.abu/memory', filename);
      const body = 'Run the local ollama model\nupdated: 34\naccessCount: 91';
      await call('update_memory', { name: 'ollama', content: body });
      expect(readFileSync(file, 'utf8')).toContain(body);
      const result = await call('read_memory', { filename });
      expect(result).toContain(body);
      expect(readFileSync(file, 'utf8')).toContain(body);
      await call('update_memory', { action: 'edit', filename, content: body + ' edited' });
      expect(await call('recall', { query: 'local' })).toContain('edited');
      expect(readFileSync(file, 'utf8')).toContain(body + ' edited');
      expect(readFileSync(file, 'utf8')).toContain('accessCount: 2');
      expect(calls).toHaveLength(6);
      for (const i of [1, 5]) expect(calls[i]).toMatchObject({ method: 'memory.touch', params: { paths: ['memory/' + filename] } });
      for (const message of [{ method: 'state.save', params: { toolResult: result, model: 'ollama' } },
        { method: 'run.settled', params: { error: 'ollama' } }, { error: { message: 'ollama' } }]) {
        const text = JSON.stringify(workerOutput(message, redactor));
        expect(text).not.toContain('ollama');
        expect(text).toContain('[REDACTED]');
      }
    } finally { vi.useRealTimers(); }
  });

  it('checks a whole touch batch before writing and skips missing and malformed notes', () => {
    const folder = join(fixture.store.dataDir, 'home/.abu/memory');
    writeMemory('bad.md');
    const raw = '---\nname: note\ndescription: ' + 'a'.repeat(1300) + '\nprivate: YES\n---\naccessCount: 77\n';
    writeFileSync(join(folder, 'note.md'), raw);
    const touch = (...paths: string[]) => library.touchMemory(null, { paths });
    for (const invalid of ['memory/MEMORY.md', 'memory/../memory/note.md', 'projects/other/memory/a.md', 'memory/note.md']) {
      expect(() => touch('memory/note.md', invalid)).toThrow('Invalid memory path');
      expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe(raw);
    }
    expect(touch('memory/bad.md', 'memory/missing.md', 'memory/note.md')).toEqual({ ok: true });
    expect(existsSync(join(folder, 'missing.md'))).toBe(false);
    expect(readFileSync(join(folder, 'bad.md'), 'utf8')).toBe('A memory written by the cloud worker.');
    expect(readFileSync(join(folder, 'note.md'), 'utf8')).toContain('accessCount: 1');
    expect(readFileSync(join(folder, 'MEMORY.md'), 'utf8')).not.toContain('note.md');
    expect(library.pull('desk', null).changes).toEqual([expect.objectContaining({ path: 'memory/note.md' })]);
  });

  it('commits while the worker holds its lock and registers edits made since the scan', async () => {
    const path = 'memory/note.md';
    const content = '---\nname: note\n---\nbody';
    const folder = join(fixture.store.dataDir, 'home/.abu/memory');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, '.abu-sync-temp.md'), content);
    library.scan();
    const add = () => library.commitMemory(null, { action: 'add', changes: [{ path, content, sha256: null }] });
    await withMemoryLock(fixture.store.dataDir, async () => {
      expect(await add()).toEqual({ committed: true });
    });
    const sha = createHash('sha256').update(content).digest('hex');
    const identity = memoryIdentity(lstatSync(join(folder, 'note.md'), { bigint: true }));
    const edit = () => library.commitMemory(null, { action: 'edit', changes: [{ path, content, sha256: sha, identity }] });
    expect(readFileSync(join(folder, 'MEMORY.md'), 'utf8')).toContain('note.md');
    expect(readFileSync(join(folder, 'MEMORY.md'), 'utf8')).not.toContain('.abu-sync-');
    expect(library.pull('desk', null).changes).toMatchObject([{ path, sha256: sha }]);
    writeFileSync(join(folder, 'note.md'), 'external');
    expect(await edit()).toEqual({ committed: false });
    expect(library.pull('desk', null).changes).toMatchObject([{ path, sha256: createHash('sha256').update('external').digest('hex') }]);
    unlinkSync(join(folder, 'note.md'));
    expect(await edit()).toEqual({ committed: false });
    expect(library.pull('desk', null).changes).toMatchObject([{ path, deleted: true }]);
    for (const invalid of ['projects/other/memory/note.md', 'memory/MEMORY.md', 'memory/../memory/note.md']) {
      await expect(library.commitMemory('demo', { action: 'add', changes: [{ path: invalid, content, sha256: null }] })).rejects.toThrow();
    }
    symlinkSync(join(folder, 'MEMORY.md'), join(folder, 'note.md'));
    await expect(add()).rejects.toThrow();
  });

  it('refuses linked parents, linked indexes and oversized existing memory files', async () => {
    const root = join(fixture.store.dataDir, 'home/.abu');
    const path = 'projects/demo/memory/note.md';
    const commit = () => library.commitMemory('demo', { action: 'add', changes: [{ path, content: 'new', sha256: null }] });
    mkdirSync(join(root, 'projects'));
    symlinkSync(root, join(root, 'projects/demo'));
    await expect(commit()).rejects.toThrow('Invalid memory path');
    unlinkSync(join(root, 'projects/demo'));
    const folder = join(root, 'projects/demo/memory');
    mkdirSync(folder, { recursive: true });
    symlinkSync(join(root, 'missing'), join(folder, 'MEMORY.md'));
    await expect(commit()).rejects.toThrow('Invalid memory path');
    expect(existsSync(join(root, path))).toBe(false);
    unlinkSync(join(folder, 'MEMORY.md'));
    writeFileSync(join(root, path), '');
    truncateSync(join(root, path), 512 * 1024 ** 2 + 1);
    await expect(commit()).rejects.toThrow('Memory file is too large');
  });

  function writeMemory(name: string) {
    const root = join(fixture.store.dataDir, 'home', '.abu', 'memory');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, name), 'A memory written by the cloud worker.');
  }

  it('syncs creation, revision and deletion of worker notes without staging files', () => {
    const dir = join(fixture.store.dataDir, 'home', '.abu', 'projects', 'cloud_folder_42', 'memory');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '.abu-sync-note'), 'pending');
    const note = join(dir, 'note.md');
    for (const content of ['first', 'second revision', null]) {
      fixture.clock.advance(10);
      if (content === null) unlinkSync(note);
      else writeFileSync(note, content);
      library.scan();
      expect(library.pull('desktop-a', null).changes).toMatchObject([
        { path: 'projects/cloud_folder_42/memory/note.md', deleted: content === null },
      ]);
    }
  });

  it('keeps offline library changes available through pull without replaying notifications', () => {
    const since = events.currentSeq();
    writeMemory('travel.md');
    library.scan();
    expect(library.pull('desktop-a', null).changes.map(change => change.path)).toEqual(['memory/travel.md']);
    expect(events.since(since).map(event => event.type)).not.toContain('library.changed');
  });

  it('rejects an offer above the desktop download limit', () => {
    expect(() => library.offer('desktop-a', {
      path: 'memory/travel.md', size: 512 * 1024 ** 2 + 1, sha256: 'a'.repeat(64),
    })).toThrow();
  });

  it('keeps an oversized server file out of the list of downloads', () => {
    writeMemory('large.md');
    writeMemory('small.md');
    truncateSync(join(fixture.store.dataDir, 'home', '.abu', 'memory', 'large.md'), 512 * 1024 ** 2 + 1);
    library.scan();
    expect(library.pull('desktop', null).changes.map(change => change.path)).toEqual(['memory/small.md']);
  });

  it('publishes a cloud memory change and an online desktop pulls the corresponding file', async () => {
    const observed: unknown[] = [];
    const transfers = new TransferRegistry(fixture.clock);
    library = createLibrary(fixture.store, transfers, (...args) => events.publishEvent(...args));
    let transferId: string | undefined;
    events.listen((event) => {
      observed.push(event);
      const pulled = library.pull('desktop-a', null);
      transferId = pulled.transfers[0]?.transferId;
      observed.push(pulled);
    });
    writeMemory('preferences.md');
    writeMemory('MEMORY.md');
    library.scan();
    expect(observed).toMatchObject([
      { type: 'library.changed', payload: { cursor: { time: fixture.clock() } } },
      { changes: [{ path: 'memory/preferences.md', deleted: false }] },
    ]);
    const streamEnded = new Error('Test download complete');
    const chunks: Uint8Array[] = [];
    let first = true;
    let header: Buffer | null = Buffer.from(JSON.stringify({ transferId, kind: 'download', offset: 0 }) + '\n');
    await expect(transfers.serve({
      async acceptBi() {
        if (!first) throw streamEnded;
        first = false;
        return {
          async read() { const bytes = header; header = null; return bytes; },
          async write(bytes) { chunks.push(Uint8Array.from(bytes)); },
          async finish() {},
        };
      },
      close() { throw new Error('Unexpected connection close'); },
    }, 'desktop-a', () => {})).rejects.toBe(streamEnded);
    expect(Buffer.concat(chunks).toString()).toBe('A memory written by the cloud worker.');
  });

  it('rejects an unconfirmed transfer in both migration and library updates', () => {
    const file = { path: 'memory/preferences.md', sha256: 'a'.repeat(64), size: 12 };
    const transferId = library.offer('desktop-a', file).transferId;
    expect(library.apply('desktop-a', { ...file, transferId })).toEqual({ status: 'failed', reason: 'unconfirmedUpload' });
    const hlc = { time: fixture.clock(), counter: 0, deviceId: 'desktop-a' };
    expect(library.apply('desktop-a', { ...file, transferId, deleted: false, hlc })).toEqual({
      status: 'failed', reason: 'unconfirmedUpload',
    });
    expect(library.pull('desktop-a', null).changes).toEqual([]);
  });

  it('keeps later file changes and returns offline tombstones after the last server cursor', () => {
    writeMemory('preferences.md');
    library.scan();
    const before = library.pull('desktop-a', null);
    const latest = before.changes[0].hlc;
    const expected = { hlc: latest, sha256: before.changes[0].sha256! };
    const path = 'memory/preferences.md';
    expect(library.apply('desktop-a', { path, deleted: true, expected, hlc: { ...latest, deviceId: 'desktop-a', time: latest.time - 1 } })).toEqual({
      status: 'unchanged',
    });
    expect(readFileSync(join(fixture.store.dataDir, 'home', '.abu', path), 'utf8')).toContain('cloud worker');
    expect(library.apply('desktop-a', { path, deleted: true, expected, hlc: { ...latest, deviceId: 'desktop-a', counter: latest.counter + 1 } })).toEqual({
      status: 'applied',
    });
    expect(library.pull('desktop-b', before.cursor).changes).toMatchObject([{ path, deleted: true }]);
  });

  it('fails a change stamped more than an hour after the server time and keeps the file', () => {
    writeMemory('preferences.md');
    library.scan();
    const path = 'memory/preferences.md';
    const now = fixture.clock();
    const prior = library.pull('desktop-a', null).changes[0];
    const expected = { hlc: prior.hlc, sha256: prior.sha256! };
    const result = library.apply('desktop-a', { path, deleted: true, expected, hlc: { time: now + 60 * 60 * 1000 + 1, counter: 0, deviceId: 'desktop-a' } });
    expect(result).toEqual({ status: 'failed', reason: expect.stringMatching(/^clockAhead: /) });
    expect(readFileSync(join(fixture.store.dataDir, 'home', '.abu', path), 'utf8')).toContain('cloud worker');
    expect(library.apply('desktop-a', { path, deleted: true, expected, hlc: { time: now + 60 * 60 * 1000, counter: 0, deviceId: 'desktop-a' } }))
      .toEqual({ status: 'applied' });
  });
});
