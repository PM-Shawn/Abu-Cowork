import { createHash } from 'node:crypto';
import fs, { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, open, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { create as createTar } from 'tar';
import { expect, it, vi } from 'vitest';
import { observeBackupConnection, restoreBackupFromComputer } from '@/core/cloud/backupCopy';
import type { CloudConnection } from '@/core/cloud/connection';
import { createBackupKey } from '@/core/cloud/backupKey';
import { CloudDisconnectedError } from '@/core/cloud/client';
import { createBackup, setBackupKey } from '../../server/src/backup/create';
import { registerBackupOperations } from '../../server/src/backup/operations';
import { undoPoint } from '../../server/src/backup/undo';
import { memoryBulk, openFileSession } from '../../server/src/daemon/testing/fileServer';
import { IDEMPOTENCY_TTL_MS } from '../../server/src/link/idempotency';
import { SessionRegistry } from '../../server/src/link/session';
import { TransferRegistry } from '../../server/src/link/transfers';
import { createServerIdentity } from '../../server/src/store/identity';
import { getSetting } from '../../server/src/store/settings';
import { openStore } from '../../server/src/store/store';
import { testDir, manualClock, T0 } from '../../server/src/testing/fixtures';
import { createBackupHost, inspectArchive } from './backup.cjs';
import { cloudReply, createCloudHost, createLinkHost } from './linkHost.cjs';
import { installBackupKeyWorker } from '@/test/backupKeyWorker';

installBackupKeyWorker();

const server = { serverId: 'server', deviceId: 'desktop', serverName: 'Cloud', serverEndpointId: 'endpoint' };
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

it.each(['open', 'choose', 'receive'] as const)('redacts backup paths in the %s reply and diagnostic', async action => {
  const dir = testDir();
  const folder = join(dir.path, 'private-user', 'client-records');
  const path = join(folder, 'sensitive.abubackup');
  const host = createCloudHost({
    dataDir: dir.path,
    dialog: {
      showOpenDialog: async () => ({ filePaths: [action === 'choose' ? folder : path] }),
      showSaveDialog: async () => ({ filePath: path }),
    },
  });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    await writeFile(join(dir.path, 'server.json'), JSON.stringify(server));
    const { serverId } = server;
    const request = { serverId, mode: 'auto' };
    if (action === 'receive') {
      const { token } = await host.dispatch('backup.choose', { serverId, mode: 'manual' });
      Object.assign(request, { token, transfer: {
        id: 'archive', createdAt: 1, sequence: 1, size: 3, sha256: hash(Buffer.from('abc')),
        kind: 'backup', offset: 0, transferId: 'transfer', fileName: 'Abu.abubackup',
      } });
      vi.spyOn(fs.promises, 'open').mockImplementationOnce(async stage => {
        throw Object.assign(new Error(`Cannot write ${stage} for ${path}`), { code: 'EACCES' });
      });
    }
    const reply = await cloudReply(host, { action: 'backup.' + action, request });
    expect(reply).toMatchObject({ ok: false, error: { code: action === 'receive' ? 'EACCES' : 'ENOENT' } });
    expect(JSON.stringify([reply, log.mock.calls, warn.mock.calls])).not.toMatch(/private-user|client-records|sensitive\.abubackup|\.partial/);
  } finally {
    vi.restoreAllMocks();
    await host.dispose();
    dir.remove();
  }
});

it('removes both paths of a failed backup rename and keeps its error code', async () => {
  const path = '/Users/private-user/client-records/staging.partial';
  const dest = '/Users/other-user/archive/sensitive.abubackup';
  const dispatch = async () => { throw Object.assign(new Error(`rename '${path}' -> '${dest}'`), { path, dest, code: 'EIO' }); };
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const reply = await cloudReply({ dispatch }, { action: 'backup.receive' });
    expect(reply.error.code).toBe('EIO');
    expect(JSON.stringify([reply, log.mock.calls])).not.toMatch(/private-user|other-user|client-records|archive|staging|sensitive/);
  } finally { log.mockRestore(); }
});

it.each(['first', 'replacement', 'newer', 'failed', 'edited', 'missing', 'replaced'])(
  'recovers an interrupted desktop copy with real files (%s)', async scenario => {
    vi.useFakeTimers({ now: T0, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const dir = testDir();
    const folder = join(dir.path, 'copies');
    const key = 'abu-backup-copy:server:desktop';
    const files = async () => (await readdir(folder)).filter(name => name !== 'personal.abubackup');
    let sequence = 1;
    const bytes = () => Buffer.from('archive ' + sequence);
    const item = () => ({ id: 'archive' + sequence, sequence, createdAt: sequence, size: bytes().length, sha256: hash(bytes()) });
    let fail = false;
    const download = vi.fn(async (_server: unknown, _header: unknown, write: (data: Buffer) => Promise<void>) => {
      if (fail) throw new Error('interrupted download');
      await write(bytes());
    });
    const host = createBackupHost(dir.path, () => ({ download }), { showOpenDialog: async () => ({ filePaths: [folder] }) });
    let beforeRecord = '';
    let placed: string[] = [];
    const cloud = async (action: string, request: Record<string, unknown>) => {
      const value = await host.dispatch(action, request, server);
      if (action === 'backup.receive' && request.transfer) {
        beforeRecord = localStorage.getItem(key)!;
        placed = await files();
      }
      return { ok: true, value };
    };
    const call = vi.fn(async (method: string) => {
      if (method === 'backup.list') return { items: [item()] };
      if (method === 'backup.download') return { ...item(), transferId: 'transfer', kind: 'backup', offset: 0, fileName: 'Abu.abubackup' };
      throw new Error(method);
    });
    const load = async () => {
      const finished = Promise.withResolvers<void>();
      vi.stubGlobal('navigator', { locks: { request: async (_key: string, run: () => Promise<void>) => {
        try { await run(); } finally { finished.resolve(); }
      } } });
      const snapshot = { server, revision: 1, status: 'connected', dataEpoch: 'epoch-1' };
      observeBackupConnection({ on: () => ({ call }), getSnapshot: () => snapshot, subscribe: vi.fn(), onEvent: vi.fn() } as unknown as CloudConnection);
      await finished.promise;
      await vi.advanceTimersByTimeAsync(0);
    };
    try {
      await mkdir(folder);
      await writeFile(join(folder, 'personal.abubackup'), 'mine');
      const { token } = await host.dispatch('backup.choose', { mode: 'auto' }, server);
      localStorage.setItem(key, JSON.stringify({ token, directory: folder, enabled: true }));
      vi.stubGlobal('__ABU_SHELL__', { cloud });
      if (scenario === 'replacement' || scenario === 'newer') {
        await load();
        sequence++;
      }
      // Stop the renderer at the host reply so its recording and cleanup never run.
      const stopped = Promise.withResolvers<void>();
      vi.stubGlobal('__ABU_SHELL__', { cloud: async (action: string, request: Record<string, unknown>) => {
        const answer = await cloud(action, request);
        if (action !== 'backup.receive' || !request.transfer) return answer;
        stopped.resolve();
        return new Promise<never>(() => {});
      } });
      void load();
      await stopped.promise;
      expect(placed).toHaveLength(sequence);
      const interrupted = JSON.parse(beforeRecord).incoming;
      expect(interrupted).toEqual({ name: expect.stringMatching(/^Abu-.*\.abubackup$/), sha256: item().sha256 });
      const target = join(folder, interrupted.name);
      expect(await readFile(target)).toEqual(bytes());
      const original = bytes();
      if (scenario === 'edited') await writeFile(target, 'edited');
      if (scenario === 'missing' || scenario === 'replaced') await rename(target, join(dir.path, 'moved'));
      if (scenario === 'replaced') await writeFile(target, original);
      if (scenario === 'newer' || scenario === 'failed') sequence++;
      vi.stubGlobal('__ABU_SHELL__', { cloud });
      download.mockClear();
      if (scenario === 'failed') {
        fail = true;
        await load();
        const failed = localStorage.getItem(key)!;
        await load();
        expect(localStorage.getItem(key)!.length).toBe(failed.length);
        expect(await readFile(target)).toEqual(original);
        fail = false;
      }
      await load();
      const recorded = JSON.parse(localStorage.getItem(key)!);
      expect(recorded.incoming).toBeUndefined();
      expect(await readFile(join(folder, recorded.copy.name))).toEqual(bytes());
      if (scenario === 'newer') expect(placed).toHaveLength(3);
      if (scenario === 'first' || scenario === 'replacement') {
        expect(download).not.toHaveBeenCalled();
        expect(recorded.copy.name).toBe(interrupted.name);
      }
      if (scenario === 'edited' || scenario === 'replaced') {
        expect(recorded.copy.name).not.toBe(interrupted.name);
        expect(await readFile(target)).toEqual(scenario === 'edited' ? Buffer.from('edited') : original);
        expect(await files()).toHaveLength(2);
      } else expect(await files()).toEqual([recorded.copy.name]);
      expect(await readFile(join(folder, 'personal.abubackup'), 'utf8')).toBe('mine');
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      await host.close();
      dir.remove();
    }
  });

it('writes a verified backup from the transfer registry and preserves edited or unrelated copies', async () => {
  const dir = testDir();
  const transfers = new TransferRegistry(manualClock());
  const bytes = Buffer.alloc(700_000, 0x41);
  const transferId = transfers.offerDownload(server.deviceId, 'backup', async () => bytes);
  const transfer = { id: 'archive', createdAt: 1, sequence: 1, size: bytes.length, sha256: hash(bytes), kind: 'backup', offset: 0, transferId, fileName: 'Abu.abubackup' };
  const done = new Error('Connection finished');
  const download = async (_server: unknown, header: unknown, write: (chunk: Uint8Array) => Promise<void>) => {
    let accepted = false;
    const read = vi.fn().mockResolvedValueOnce(Buffer.from(JSON.stringify(header) + '\n'));
    await expect(transfers.serve({
      async acceptBi() {
        if (accepted) throw done;
        accepted = true;
        return { read, write, finish: async () => {} };
      },
      close: () => { throw new Error('Unexpected bulk close'); },
    }, server.deviceId, () => {})).rejects.toBe(done);
  };
  const target = join(dir.path, 'chosen.abubackup');
  const dialogs = { showOpenDialog: async () => ({ filePaths: [dir.path] }), showSaveDialog: async () => ({ filePath: target }) };
  const host = createBackupHost(dir.path, () => ({ download }), dialogs);
  const call = (action: string, params: Record<string, unknown>) => host.dispatch('backup.' + action, params, server);
  try {
    const { token } = await call('choose', { mode: 'auto' });
    const name = 'Abu-00000000-0000-4000-8000-000000000002.abubackup';
    const saved = await call('receive', { token, transfer, name });
    expect(saved.name).toBe(name);
    expect(hash(await readFile(saved.path))).toBe(transfer.sha256);
    const unrelated = 'Abu-00000000-0000-4000-8000-000000000001.abubackup';
    await writeFile(join(dir.path, unrelated), bytes);
    await call('remove', { token, name: unrelated, sha256: transfer.sha256 });
    expect(hash(await readFile(join(dir.path, unrelated)))).toBe(transfer.sha256);
    await writeFile(saved.path, 'edited');
    await call('remove', { token, name: saved.name, sha256: transfer.sha256 });
    expect(await readFile(saved.path, 'utf8')).toBe('edited');
    await writeFile(saved.path, bytes);
    const chosenAgain = await call('choose', { mode: 'auto' });
    await call('remove', { token: chosenAgain.token, name: saved.name, sha256: transfer.sha256 });
    await expect(readFile(saved.path)).rejects.toMatchObject({ code: 'ENOENT' });
    await writeFile(target, 'earlier backup');
    for (const invalid of [{ sha256: '0'.repeat(64) }, { size: bytes.length + 1 }]) {
      const choice = await call('choose', { mode: 'manual' });
      await expect(call('receive', { token: choice.token, transfer: { ...transfer, ...invalid } })).rejects.toThrow('SHA-256');
      expect(await readFile(target, 'utf8')).toBe('earlier backup');
    }
  } finally { await host.close(); dir.remove(); }
}, 30_000);

it('reports an unreadable outer archive to the desktop without exposing parser diagnostics', async () => {
  const dir = testDir();
  const path = join(dir.path, 'invalid.abubackup');
  const host = createBackupHost(dir.path, () => ({}), { showOpenDialog: async () => ({ filePaths: [path] }) });
  const open = () => cloudReply({ dispatch: () => host.dispatch('backup.open', {}, server) }, { action: 'backup.open' });
  try {
    await writeFile(path, 'incomplete');
    expect(await open()).toMatchObject({ ok: false, error: { message: 'Invalid backup archive' } });
    await writeFile(join(dir.path, 'format.json'), '{');
    await writeFile(join(dir.path, 'identity.age'), 'encrypted identity');
    await writeFile(join(dir.path, 'payload.age'), 'encrypted payload');
    await createTar({ cwd: dir.path, file: path, portable: true }, ['format.json', 'identity.age', 'payload.age']);
    expect(await open()).toMatchObject({ ok: false, error: { message: 'Invalid backup archive' } });
  } finally { await host.close(); dir.remove(); }
});

it('accepts an archive that ends in empty blocks, and none that is cut there or has data after the first', async () => {
  const dir = testDir();
  const path = join(dir.path, 'selected.abubackup');
  const inspect = async (bytes: Buffer) => {
    await writeFile(path, bytes);
    const file = await open(path);
    try { return await inspectArchive(file); } finally { await file.close(); }
  };
  try {
    await writeFile(join(dir.path, 'format.json'), '{"version":2}');
    await writeFile(join(dir.path, 'identity.age'), 'encrypted identity');
    await writeFile(join(dir.path, 'payload.age'), 'encrypted payload');
    await createTar({ cwd: dir.path, file: path, portable: true }, ['format.json', 'identity.age', 'payload.age']);
    // Three members, each with a header and one block of content.
    const members = (await readFile(path)).subarray(0, 6 * 512);
    const empty = (blocks: number) => Buffer.alloc(blocks * 512);
    await expect(inspect(Buffer.concat([members, empty(2)]))).resolves.toMatchObject({ format: { version: 2 } });
    await expect(inspect(Buffer.concat([members, empty(2048)]))).resolves.toMatchObject({ format: { version: 2 } });
    for (const end of [empty(0), empty(1), Buffer.concat([empty(1), Buffer.alloc(512, 'A')]), Buffer.concat([empty(2048), Buffer.from('A')])]) {
      await expect(inspect(Buffer.concat([members, end]))).rejects.toThrow('Invalid backup archive');
    }
  } finally { dir.remove(); }
});

it('remembers the restore request by archive digest and pairing across host restarts until success or unpairing', async () => {
  const dir = testDir();
  let path = join(dir.path, 'chosen.abubackup');
  const createHost = () => createBackupHost(dir.path, () => ({}), { showOpenDialog: async () => ({ filePaths: [path] }) });
  let host = createHost();
  const select = async (paired = server, restored = false) => {
    const selected = await host.dispatch('backup.open', {}, paired);
    host.markRestoreSent(paired, selected.clientRequestId);
    await host.dispatch('backup.close', { token: selected.token, restored }, paired);
    return { clientRequestId: selected.clientRequestId, commitRequestId: selected.commitRequestId };
  };
  const pack = async (payload: string) => {
    await writeFile(join(dir.path, 'payload.age'), payload);
    await createTar({ cwd: dir.path, file: path, portable: true }, ['format.json', 'identity.age', 'payload.age']);
  };
  try {
    await writeFile(join(dir.path, 'format.json'), '{"version":2}');
    await writeFile(join(dir.path, 'identity.age'), 'encrypted identity');
    await pack('one');
    const first = await select();
    expect(first).toEqual({ clientRequestId: expect.any(String), commitRequestId: expect.any(String) });
    expect(first.commitRequestId).not.toBe(first.clientRequestId);
    await host.close();
    host = createHost();
    await rename(path, path + '.copy');
    path += '.copy';
    expect(await select(server, true)).toEqual(first);
    const next = await select();
    expect(next.clientRequestId).not.toBe(first.clientRequestId);
    expect(next.commitRequestId).not.toBe(first.commitRequestId);
    await pack('two');
    const changed = await select();
    expect(changed).not.toEqual(next);
    expect(await select({ ...server, serverId: 'elsewhere' })).not.toEqual(changed);
    const paired = await select();
    expect(paired).toEqual(changed);
    expect(await select({ ...server, deviceId: 'other' })).not.toEqual(paired);
    const beforeRemoval = await select();
    expect(beforeRemoval).toEqual(paired);
    await host.forget();
    expect(await select()).not.toEqual(beforeRemoval);
  } finally { await host.close(); dir.remove(); }
});

function desktopLink(transfers: TransferRegistry, deviceId: string) {
  return createLinkHost({ LinkEndpoint: { async bind() {
    const bulk = memoryBulk(transfers, deviceId);
    return { connect: async () => ({ openBi: () => bulk.openStream(), close() {} }), close: () => bulk.close() };
  } } }, { deviceSeed: () => new Uint8Array(32) });
}

it.each([
  { restart: false, answer: null }, { restart: false, answer: 'wrong password' },
  { restart: true, answer: null }, { restart: true, answer: 'wrong password' },
])('removes an unsent restore request after a password answer of $answer (restart: $restart)', async ({ restart, answer }) => {
  vi.useFakeTimers({ now: T0, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const dir = testDir();
  const store = openStore(join(dir.path, 'abu.db'), manualClock());
  const pending = join(dir.path, 'backup-restore.json');
  const call = vi.fn();
  const upload = vi.fn();
  try {
    createServerIdentity(store, 'Cloud');
    const key = await createBackupKey('backup password', 10);
    setBackupKey(store, key.recipient, key.identityFile);
    const archive = await createBackup(store, 'manual');
    const createHost = () => createBackupHost(dir.path, () => ({ upload }), {
      showOpenDialog: async () => ({ filePaths: [archive.path] }),
    });
    if (restart) {
      const first = createHost();
      await first.dispatch('backup.open', {}, server);
      await first.close();
      expect(existsSync(pending)).toBe(true);
    }
    const select = async () => {
      const host = createHost();
      const selected = await host.dispatch('backup.open', {}, server);
      return {
        ...selected, upload,
        close: (restored: boolean | null) => host.dispatch('backup.close', { token: selected.token, restored }, server),
      };
    };
    const attempt = restoreBackupFromComputer({ call, hello: null }, select, async () => answer);
    if (answer === null) await expect(attempt).resolves.toBeNull();
    else await expect(attempt).rejects.toThrow("no identity matched any of the file's recipients");
    expect(call).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    expect(existsSync(pending)).toBe(false);
  } finally { store.close(); dir.remove(); vi.useRealTimers(); }
});

it('discards the unsent IDs when the connection closes during local password verification', async () => {
  vi.useFakeTimers({ now: T0, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const dir = testDir();
  const store = openStore(join(dir.path, 'abu.db'), manualClock());
  const session = await openFileSession(store, {});
  const pair = { serverId: session.identity.serverId, deviceId: session.device.deviceId };
  const password = 'backup password';
  const pending = join(dir.path, 'backup-restore.json');
  try {
    const key = await createBackupKey(password, 10);
    setBackupKey(store, key.recipient, key.identityFile);
    const archive = await createBackup(store, 'manual');
    const dispatched = vi.spyOn(session.router, 'durableHandler');
    const upload = vi.fn();
    const select = async () => {
      const host = createBackupHost(dir.path, () => ({ upload }), {
        showOpenDialog: async () => ({ filePaths: [archive.path] }),
      });
      const file = await host.dispatch('backup.open', {}, pair);
      return {
        ...file, upload,
        onIdentityCheck(active: boolean) { if (active) session.client.close(); },
        close: (restored: boolean | null) => host.dispatch('backup.close', { token: file.token, restored }, pair),
      };
    };
    await expect(restoreBackupFromComputer(session.client, select, async () => password)).rejects.toBeInstanceOf(CloudDisconnectedError);
    expect(session.client.state).toBe('disconnected');
    expect(dispatched).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    expect(existsSync(pending)).toBe(false);
    await expect(restoreBackupFromComputer(session.client, select, async () => null)).resolves.toBeNull();
    expect(existsSync(pending)).toBe(false);
  } finally { await session.close(); store.close(); dir.remove(); vi.useRealTimers(); }
});

it.each(['marker write', 'marker rename', 'stream write'])('handles an interrupted restore at the first %s', async point => {
  vi.useFakeTimers({ now: T0, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const dir = testDir();
  const path = join(dir.path, 'chosen.abubackup');
  const pending = join(dir.path, 'backup-restore.json');
  const records = () => JSON.parse(readFileSync(pending, 'utf8'));
  const write = vi.fn(async () => {
    expect(records()).toMatchObject([{ sent: true }]);
    throw new Error('Interrupted write');
  });
  const connection = { openBi: async () => ({ write }), close() {} };
  const makeHost = () => createCloudHost({
    dataDir: dir.path, dialog: { showOpenDialog: async () => ({ filePaths: [path] }) },
    native: { LinkEndpoint: { bind: async () => ({ connect: async () => connection, close: async () => {} }) } },
    secrets: { get: () => Buffer.alloc(32).toString('base64') },
  });
  let host = makeHost();
  const { serverId } = server;
  try {
    await writeFile(join(dir.path, 'server.json'), JSON.stringify(server));
    await writeFile(join(dir.path, 'format.json'), '{"version":2}');
    await writeFile(join(dir.path, 'identity.age'), 'encrypted identity');
    await writeFile(join(dir.path, 'payload.age'), 'encrypted payload');
    await createTar({ cwd: dir.path, file: path, portable: true }, ['format.json', 'identity.age', 'payload.age']);
    const { token, clientRequestId, commitRequestId, size } = await host.dispatch('backup.open', { serverId });
    const line = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'backup.restore',
      params: { stage: 'prepare', clientRequestId, size, originalSize: 4096 } }) + '\n';
    await expect(host.dispatch('link.send', { linkId: 0, line })).rejects.toThrow('closed');
    expect(records()).toMatchObject([{ clientRequestId, commitRequestId, sent: false }]);
    const linkId = await host.dispatch('link.open', { serverId });
    if (point !== 'stream write') {
      const failure = new Error(point);
      const before = records();
      const other = 'backup-restore.json.00000000-0000-4000-8000-000000000001';
      await writeFile(join(dir.path, other), 'unrelated');
      const staged = () => fs.readdirSync(dir.path).filter(name => name.startsWith('backup-restore.json.'));
      if (point === 'marker rename') {
        vi.spyOn(fs, 'renameSync').mockImplementationOnce((stage, destination) => {
          expect(destination).toBe(pending);
          expect(JSON.parse(readFileSync(stage, 'utf8'))).toMatchObject([{ sent: true }]);
          throw failure;
        });
      } else {
        const writeFileSync = fs.writeFileSync;
        vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(file => {
          writeFileSync(file, '[');
          throw failure;
        });
      }
      await expect(host.dispatch('link.send', { linkId, line })).rejects.toBe(failure);
      if (point === 'marker rename') {
        vi.spyOn(fs, 'renameSync').mockImplementationOnce((stage, destination) => {
          throw Object.assign(new Error(`Cannot rename ${stage} to ${destination}`), { code: 'EPERM' });
        });
        const reply = await cloudReply(host, { action: 'link.send', request: { linkId, line } });
        expect(reply.error.code).toBe('EPERM');
        expect(reply.error.message).not.toContain('backup-restore.json');
        expect(reply.error.message).not.toContain(dir.path);
      }
      expect(write).not.toHaveBeenCalled();
      expect(records()).toEqual(before);
      expect(staged()).toEqual([other]);
      await host.dispatch('backup.close', { serverId, token, restored: false });
      expect(existsSync(pending)).toBe(false);
      await host.dispose();
      host = makeHost();
      expect(staged()).toEqual([other]);
      return;
    }
    await expect(host.dispatch('link.send', { linkId, line })).rejects.toThrow('Interrupted write');
    expect(write).toHaveBeenCalledOnce();
    await host.dispose();
    host = makeHost();
    const retry = await host.dispatch('backup.open', { serverId });
    expect(retry).toMatchObject({ clientRequestId, commitRequestId });
    await host.dispatch('backup.close', { serverId, token: retry.token, restored: null });
    expect(records()).toMatchObject([{ clientRequestId, commitRequestId, sent: true }]);
  } finally { vi.restoreAllMocks(); await host.dispose(); dir.remove(); vi.useRealTimers(); }
});

it.each([
  'restart', 'undo', 'another backup', 'undo and expiry',
] as const)('retries a lost restore receipt after %s and preserves the correct undo point', async change => {
  vi.useFakeTimers({ now: T0, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const dir = testDir();
  const clock = manualClock();
  const db = join(dir.path, 'abu.db');
  const desktop = join(dir.path, 'desktop');
  const copy = join(desktop, 'copy.abubackup');
  const other = join(desktop, 'other.abubackup');
  const pending = join(desktop, 'backup-restore.json');
  const document = join(dir.path, 'workspaces', 'note');
  const password = 'backup password';
  let store = openStore(db, clock);
  const restarted = Promise.withResolvers<void>();
  async function connect(disconnect = false) {
    const registry = new SessionRegistry();
    const session = await openFileSession(store, { registry });
    const transfers = new TransferRegistry(clock);
    registerBackupOperations(session.router, store, transfers, context => ({
      stopRuns: async () => {
        await registry.quiesce(context);
        if (disconnect) session.client.close();
      },
      restart: () => context.afterReply(restarted.resolve),
    }));
    return { session, transfers };
  }
  let current = await connect(true);
  const paired = { ...server, serverId: current.session.identity.serverId, deviceId: current.session.device.deviceId };
  const upload = vi.fn(async (header, host, token) => host.dispatch('backup.upload', { token, header }, paired));
  async function reopen() {
    await current.session.close();
    if (store.db.isOpen) store.close();
    store = openStore(db, clock);
    current = await connect();
    expect(current.session.device.deviceId).toBe(paired.deviceId);
  }
  async function restore(path = copy, answer: string | null = password) {
    const host = createBackupHost(desktop, () => desktopLink(current.transfers, paired.deviceId), {
      showOpenDialog: async () => ({ filePaths: [path] }),
    });
    try {
      return await restoreBackupFromComputer(current.session.client, async () => {
        const selected = await host.dispatch('backup.open', {}, paired);
        return {
          ...selected,
          upload: (header: unknown) => upload(header, host, selected.token),
          close: (restored: boolean | null) => host.dispatch('backup.close', { token: selected.token, restored }, paired),
        };
      }, async () => answer);
    } finally { await host.close(); }
  }
  try {
    await mkdir(desktop);
    const key = await createBackupKey(password, 10);
    setBackupKey(store, key.recipient, key.identityFile);
    await mkdir(join(dir.path, 'workspaces'));
    if (change === 'another backup') {
      await writeFile(document, 'B');
      const archiveB = await createBackup(store, 'manual');
      await writeFile(other, await readFile(archiveB.path));
    }
    await writeFile(document, 'in backup');
    const archive = await createBackup(store, 'manual');
    await writeFile(copy, await readFile(archive.path));
    await writeFile(document, 'before restore');
    await expect(restore()).rejects.toThrow('The cloud server connection closed');
    await restarted.promise;
    expect(await readFile(document, 'utf8')).toBe('in backup');
    expect(existsSync(pending)).toBe(true);
    await reopen();
    const originalEpoch = getSetting(store, 'dataEpoch');
    expect(undoPoint(store)).toBe(T0);
    clock.advance(60_000);
    if (change === 'restart') {
      await expect(restore(copy, null)).resolves.toBeNull();
    } else {
      if (change === 'another backup') await restore(other);
      else await current.session.client.call('backup.undoRestore', { clientRequestId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' });
      await reopen();
      expect(getSetting(store, 'dataEpoch')).not.toBe(originalEpoch);
      expect(await readFile(document, 'utf8')).toBe(change === 'another backup' ? 'B' : 'before restore');
      clock.advance(change === 'undo and expiry' ? IDEMPOTENCY_TTL_MS : 60_000);
    }
    expect(existsSync(pending)).toBe(true);
    const beforeRetry = getSetting(store, 'dataEpoch');
    const uploads = upload.mock.calls.length;
    const receipt = await restore();
    await reopen();
    const dataEpoch = getSetting(store, 'dataEpoch');
    expect.soft(receipt).toMatchObject({ stage: 'commit', restored: true, verified: true, dataEpoch });
    expect.soft(upload).toHaveBeenCalledTimes(uploads + Number(change !== 'restart'));
    expect.soft(await readFile(document, 'utf8')).toBe('in backup');
    expect(existsSync(pending)).toBe(false);
    if (change === 'restart') expect(dataEpoch).toBe(beforeRetry);
    else expect(dataEpoch).not.toBe(beforeRetry);
    expect(undoPoint(store)).toBe(change === 'restart' ? T0 : clock());
    await current.session.client.call('backup.undoRestore', { clientRequestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' });
    expect(await readFile(document, 'utf8')).toBe(change === 'another backup' ? 'B' : 'before restore');
  } finally {
    await current.session.close();
    if (store.db.isOpen) store.close();
    dir.remove();
    vi.useRealTimers();
  }
});

it('accepts a confirmed upload when hashing its local copy takes over six seconds', async () => {
  const dir = testDir();
  const clock = manualClock();
  const transfers = new TransferRegistry(clock);
  const client = desktopLink(transfers, server.deviceId);
  const path = join(dir.path, 'backup');
  const content = Buffer.alloc(131_072, 65);
  await writeFile(path, content);
  const file = await open(path, 'r');
  const prepare = () => ({ kind: 'restore', ...transfers.offerRestoreUpload(server.deviceId, join(dir.path, 'staging'), content.length, 'same') });
  vi.useFakeTimers({ now: T0, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    const first = prepare();
    expect(await client.upload(server, first, async () => file, hash(content))).toEqual({ ok: true });
    const second = prepare();
    expect(second).toEqual({ ...first, offset: content.length });
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const slowFile = {
      stat: () => file.stat(),
      async read(bytes: Buffer, start: number, length: number, position: number) {
        started.resolve();
        await resume.promise;
        return file.read(bytes, start, length, position);
      },
    };
    const reply = client.upload(server, second, async () => slowFile, hash(content));
    await started.promise;
    clock.advance(6500);
    await vi.advanceTimersByTimeAsync(6500);
    resume.resolve();
    await expect(reply).resolves.toEqual({ ok: true });
    await expect(client.upload(server, second, async () => file, '0'.repeat(64))).rejects.toThrow('SHA-256');
  } finally { vi.useRealTimers(); await file.close(); dir.remove(); }
});

it('delivers a disk refusal to the computer mid-upload and resumes from the saved bytes', async () => {
  const dir = testDir();
  const folder = join(dir.path, 'staging');
  let staged = '';
  const transfers = new TransferRegistry(manualClock(), () => staged && statSync(staged).size > 0 ? 0 : 32 * 1024 * 1024);
  const client = desktopLink(transfers, server.deviceId);
  const path = join(dir.path, 'backup');
  const content = Buffer.alloc(2 * 1024 * 1024, 65);
  await writeFile(path, content);
  const file = await open(path, 'r');
  const prepare = () => ({ kind: 'restore', ...transfers.offerRestoreUpload(server.deviceId, folder, content.length, 'same') });
  try {
    const first = prepare();
    staged = join(folder, first.transferId);
    await expect.soft(client.upload(server, first, async () => file, hash(content))).resolves.toMatchObject({
      ok: false, reason: 'refused', error: { message: '服务器剩余空间不足' },
    });
    const saved = staged;
    staged = '';
    const second = prepare();
    expect(second).toEqual({ ...first, offset: 65_536 });
    expect(await client.upload(server, second, async () => file, hash(content))).toEqual({ ok: true });
    expect(hash(await readFile(saved))).toBe(hash(content));
  } finally { await file.close(); dir.remove(); }
});

it('inspects the selected archive and uploads from the same open file after a path replacement', async () => {
  const dir = testDir();
  const path = join(dir.path, 'selected.abubackup');
  const upload = vi.fn(async (_server, _header, source, digest) => {
    const handle = await source();
    expect(hash(await handle.readFile())).toBe(digest);
    return { ok: true };
  });
  const host = createBackupHost(dir.path, () => ({ upload }), { showOpenDialog: async () => ({ filePaths: [path] }) });
  try {
    await writeFile(join(dir.path, 'format.json'), '{"version":2}');
    await writeFile(join(dir.path, 'identity.age'), 'encrypted identity');
    await writeFile(join(dir.path, 'payload.age'), Buffer.alloc(600_000));
    await createTar({ cwd: dir.path, file: path, portable: true }, ['format.json', 'identity.age', 'payload.age']);
    const selected = await host.dispatch('backup.open', {}, server);
    expect(selected.format).toEqual({ version: 2 });
    expect(Buffer.from(selected.encryptedIdentity).toString()).toBe('encrypted identity');
    await rename(path, path + '.original');
    await writeFile(path, 'different content');
    const request = { token: selected.token, header: { kind: 'restore', offset: 0, transferId: 'transfer' } };
    await host.dispatch('backup.upload', request, server);
    await host.dispatch('backup.close', { token: selected.token }, server);
    await expect(host.dispatch('backup.upload', request, server)).rejects.toThrow('Unknown restore file');
    expect(upload).toHaveBeenCalledOnce();
  } finally { await host.close(); dir.remove(); }
}, 30_000);
