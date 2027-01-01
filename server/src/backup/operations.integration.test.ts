import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { duplexPair } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { Encrypter, generateX25519Identity, identityToRecipient } from 'age-encryption';
import * as tar from 'tar';
import { expect, it, vi } from 'vitest';
import { BULK_CLOSE_ENDED, bulkUploadAckSchema, methods, RpcErrorCode, type RpcMethod } from '@abu/protocol';
import { memoryBulk, openFileSession } from '../daemon/testing/fileServer';
import { dockerRestoredFolderOwner, setRestoredFolderOwner, setTaskFolderGrant } from '../env/taskFolders';
import { EnvctlFailure } from '../env/runscDriver';
import { createEventLog } from '../link/events';
import { IdempotencyCache, IDEMPOTENCY_TTL_MS } from '../link/idempotency';
import { MethodRouter, Session, SessionRegistry, type MethodContext } from '../link/session';
import { TransferRegistry, TRANSFER_TTL_MS } from '../link/transfers';
import { registerDevice, removeDevices, type Device } from '../store/devices';
import { createServerIdentity } from '../store/identity';
import { getSetting } from '../store/settings';
import { openStore, type Store } from '../store/store';
import { manualClock, testStore } from '../testing/fixtures';
import { registerBackupOperations } from './operations';
import { withBackupOperation } from './operation';
import { undoPoint } from './undo';
import { uploadUnlockedBackup } from '../../../src/core/cloud/backupCopy';
import { createBackup, createPayload, pruneManualBackups, setBackupKey } from './create';
import { autoCopyDevice, registerBackupSettings, setAutoBackup } from './auto';
import request from '../../../protocol/fixtures/v1/backup.setKey.request.json';

const requestId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const versions = { protocolVersion: 1, minClientProtocol: 1, serverVersion: '1', capabilities: ['backup'] };

const switchFault = vi.hoisted(() => ({ destination: '' }));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, renameSync(from: string, to: string) {
    if (to === switchFault.destination) {
      switchFault.destination = '';
      throw Object.assign(new Error('Folder unavailable'), { code: 'EIO' });
    }
    fs.renameSync(from, to);
  } };
});

async function connected(store: Store, device: Device, trialPending?: () => boolean, transfers = new TransferRegistry(store.now),
  restart: () => void = () => {}) {
  const router = new MethodRouter();
  const registry = new SessionRegistry(trialPending);
  const identity = createServerIdentity(store);
  registerBackupSettings(router, store);
  registerBackupOperations(router, store, transfers, (ctx: MethodContext) => ({
    stopRuns: () => registry.quiesce(ctx), restart: () => ctx.afterReply(restart),
  }));
  const [client, server] = duplexPair();
  const incoming = server[Symbol.asyncIterator]();
  const responses = createInterface({ input: client })[Symbol.asyncIterator]();
  const stream = {
    read: async () => (await incoming.next()).value ?? null,
    write: async (bytes: Uint8Array) => { server.write(bytes); },
  };
  const session = new Session({ acceptBi: async () => stream, close: () => server.end() } as never, device, {
    router, registry, store, identity, versions, events: createEventLog(store), idempotency: new IdempotencyCache(store),
  });
  const serving = session.run().finally(() => session.dispose());
  let id = 0;
  // The data this device was greeted with, which every later request names.
  const greeted: { dataEpoch?: string } = {};
  function send(method: RpcMethod, params: object) {
    client.write(JSON.stringify({ jsonrpc: '2.0', method, id: ++id, ...greeted, params }) + '\n');
  }
  async function read() {
    return JSON.parse((await responses.next()).value!);
  }
  send('session.hello', { deviceId: device.deviceId, appVersion: '1', platform: 'linux', protocolVersion: 1, capabilities: ['backup'], minServerProtocol: 1 });
  const { result: greeting } = await read();
  expect(greeting).toMatchObject({ serverId: identity.serverId });
  greeted.dataEpoch = greeting.dataEpoch;
  return { send, read, transfers, registry, ended: async () => (await responses.next()).done,
    async close() { client.end(); server.end(); await serving; } };
}

function pair(store: Store) {
  return registerDevice(store, { publicKey: 'paired', name: 'Computer', type: 'desktop', protocolVersion: 1, appVersion: '1' });
}

async function sendArchive(transfers: TransferRegistry, device: Device, offer: { transferId: string; offset: number }, bytes: Buffer) {
  const bulk = memoryBulk(transfers, device.deviceId);
  try {
    const stream = await bulk.openStream();
    await stream.write(Buffer.from(JSON.stringify({ kind: 'restore', transferId: offer.transferId, offset: offer.offset }) + '\n'));
    await stream.write(bytes);
    await stream.finish();
    const reply = await stream.read(4096);
    expect(await stream.read(4096)).toBeNull();
    return bulkUploadAckSchema.parse(JSON.parse(Buffer.from(reply!).toString()));
  } finally { await bulk.close(); }
}

it.each(['mobile', 'web'] as const)('refuses every backup method from a paired %s device', async type => {
  const { store, dispose } = testStore();
  createServerIdentity(store);
  setBackupKey(store, request.params.recipient, request.params.identityFile);
  const device = registerDevice(store, { publicKey: type, name: 'Phone', type, protocolVersion: 1, appVersion: '1' });
  setAutoBackup(store, device.deviceId);
  const backup = await createBackup(store, 'auto');
  const session = await connected(store, device);
  try {
    const calls: [RpcMethod, object][] = [
      ['backup.setKey', { ...request.params, clientRequestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaab1' }],
      ['backup.setKey', { ...request.params, stage: 'challenge', clientRequestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaab2' }],
      ['backup.autoSet', { enabled: false, clientRequestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaab3' }],
      ['backup.list', {}],
      ['backup.changes.list', {}],
      ['backup.changes.seen', { through: 1, clientRequestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaab7' }],
      ['backup.create', { clientRequestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaab4' }],
      ['backup.download', { id: backup.id }],
      ['backup.restore', { stage: 'prepare', size: 1, originalSize: 1, clientRequestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaab5' }],
      ['backup.undoRestore', { clientRequestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaab6' }],
    ];
    for (const [method, params] of calls) {
      session.send(method, params);
      expect(await session.read(), method).toMatchObject({ error: { code: -32600, message: 'Server management requires a paired desktop' } });
    }
    expect(store.db.prepare('SELECT count(*) AS n FROM backups').get()?.n).toBe(1);
    expect(autoCopyDevice(store)).toBe(device.deviceId);
  } finally { await session.close(); dispose(); }
});

it('accepts a mutation only after the update trial is committed', async () => {
  const { store, dispose } = testStore();
  let pending = false;
  const session = await connected(store, pair(store), () => pending);
  try {
    pending = true;
    session.send('backup.undoRestore', { clientRequestId: requestId });
    expect(await session.read()).toMatchObject({ error: { code: RpcErrorCode.maintenance, message: 'Server maintenance in progress' } });
    expect(store.db.prepare('SELECT count(*) AS n FROM request_results').get()?.n).toBe(0);
    pending = false;
    session.send('backup.list', {});
    expect(await session.read()).toMatchObject({ result: { items: [] } });
  } finally { await session.close(); dispose(); }
});

it('creates one encrypted archive for concurrent retries and serves its verified bytes to the paired computer', async () => {
  const { store, dispose } = testStore();
  const device = pair(store);
  setBackupKey(store, request.params.recipient, request.params.identityFile);
  const link = await connected(store, device);
  try {
    link.send('backup.create', { clientRequestId: requestId });
    link.send('backup.create', { clientRequestId: requestId });
    const offer = methods['backup.create'].result.parse((await link.read()).result);
    expect((await link.read()).result).toEqual(offer);
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM backups').get()?.n).toBe(1);
    const replies: Uint8Array[] = [];
    const header = Buffer.from(JSON.stringify({ kind: 'backup', transferId: offer.transferId, offset: 0 }) + '\n');
    const stream = { read: async () => header, write: async (bytes: Uint8Array) => { replies.push(bytes); }, finish: async () => {} };
    const end = new Error('finished');
    let served = false;
    await expect(link.transfers.serve({ acceptBi: async () => {
      if (served) throw end;
      served = true;
      return stream;
    }, close: () => { throw new Error('unexpected close'); } }, device.deviceId, () => {})).rejects.toBe(end);
    expect(createHash('sha256').update(Buffer.concat(replies)).digest('hex')).toBe(offer.sha256);
    link.send('backup.restore', { clientRequestId: requestId, stage: 'prepare', size: 10, originalSize: 0 });
    expect((await link.read()).error.code).toBe(-32003);
  } finally { await link.close(); dispose(); }
});

/** Bytes gzip cannot shrink, the same in every run: a chain of SHA-256 digests. */
function incompressible(size: number): Buffer {
  const bytes = Buffer.alloc(size);
  let block = createHash('sha256').update('backup').digest();
  for (let offset = 0; offset < size; offset += block.length) {
    block.copy(bytes, offset);
    block = createHash('sha256').update(block).digest();
  }
  return bytes;
}

/** Serves one bulk stream asking for `transferId` and returns what was written to it. */
async function download(transfers: TransferRegistry, deviceId: string, transferId: string): Promise<Buffer> {
  const replies: Uint8Array[] = [];
  const header = Buffer.from(JSON.stringify({ kind: 'backup', transferId, offset: 0 }) + '\n');
  // The registry reuses its read buffer for the next chunk once a write returns.
  const stream = { read: async () => header, write: async (bytes: Uint8Array) => { replies.push(Buffer.from(bytes)); }, finish: async () => {} };
  const end = new Error('finished');
  let served = false;
  await expect(transfers.serve({ acceptBi: async () => {
    if (served) throw end;
    served = true;
    return stream;
  }, close: () => { throw new Error('unexpected close'); } }, deviceId, () => {})).rejects.toBe(end);
  return Buffer.concat(replies);
}

it('streams a backup larger than 16 MiB to the computer and removes it from the server once the computer saved it', async () => {
  const { store, dispose } = testStore();
  const device = pair(store);
  setBackupKey(store, request.params.recipient, request.params.identityFile);
  mkdirSync(join(store.dataDir, 'workspaces/large'), { recursive: true });
  writeFileSync(join(store.dataDir, 'workspaces/large/data.bin'), incompressible(17 * 1024 * 1024));
  const link = await connected(store, device);
  try {
    link.send('backup.create', { clientRequestId: requestId });
    const offer = methods['backup.create'].result.parse((await link.read()).result);
    expect(offer.size).toBeGreaterThan(16 * 1024 * 1024);
    const archive = join(store.dataDir, 'backups/staging', offer.id + '.abubackup');
    expect(existsSync(archive)).toBe(true);
    const sent = await download(link.transfers, device.deviceId, offer.transferId);
    expect(sent.length).toBe(offer.size);
    expect(createHash('sha256').update(sent).digest('hex')).toBe(offer.sha256);
    link.send('backup.saved', { id: offer.id });
    expect(await link.read()).toMatchObject({ result: { ok: true } });
    expect(existsSync(archive)).toBe(false);
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM backups').get()?.n).toBe(0);
    // Only the empty folder itself is left.
    expect(store.db.prepare("SELECT bytes FROM storage_usage WHERE scope='backup' AND scope_id='staging'").get()?.bytes)
      .toBe(statSync(join(store.dataDir, 'backups/staging')).blocks * 512);
    link.send('backup.download', { id: offer.id });
    expect((await link.read()).error.code).toBe(-32004);
  } finally { await link.close(); dispose(); }
}, 30_000);

it('answers a backup asked for during another backup as maintenance, and makes it under the same request once that backup ended', async () => {
  const { store, dispose } = testStore();
  const device = pair(store);
  setBackupKey(store, request.params.recipient, request.params.identityFile);
  const link = await connected(store, device);
  try {
    await withBackupOperation(store, async () => {
      link.send('backup.create', { clientRequestId: requestId });
      expect(await link.read()).toMatchObject({ error: { code: RpcErrorCode.maintenance } });
    });
    link.send('backup.create', { clientRequestId: requestId });
    expect(methods['backup.create'].result.parse((await link.read()).result)).toMatchObject({ kind: 'backup' });
  } finally { await link.close(); dispose(); }
});

it('refuses a backup while a task changes a folder the backup opens, and makes it under the same request once the task let go', async () => {
  const { store, dispose } = testStore();
  const device = pair(store);
  setBackupKey(store, request.params.recipient, request.params.identityFile);
  mkdirSync(join(store.dataDir, 'workspaces/folder'), { recursive: true });
  let taskChanging = true;
  setTaskFolderGrant(async () => { if (taskChanging) throw new EnvctlFailure('The task changed the folder while it was opened', true); });
  const link = await connected(store, device);
  try {
    link.send('backup.create', { clientRequestId: requestId });
    expect(await link.read()).toMatchObject({ error: { code: RpcErrorCode.conversationBusy } });
    taskChanging = false;
    link.send('backup.create', { clientRequestId: requestId });
    expect(methods['backup.create'].result.parse((await link.read()).result)).toMatchObject({ kind: 'backup' });
  } finally { setTaskFolderGrant(undefined); await link.close(); dispose(); }
});

it('keeps a sent manual backup for another download until the computer reports it saved, and answers a repeated report', async () => {
  const { store, dispose } = testStore();
  const device = pair(store);
  setBackupKey(store, request.params.recipient, request.params.identityFile);
  const link = await connected(store, device);
  try {
    link.send('backup.create', { clientRequestId: requestId });
    const offer = methods['backup.create'].result.parse((await link.read()).result);
    const archive = join(store.dataDir, 'backups/staging', offer.id + '.abubackup');
    // The computer received the file and could not write it where its user chose.
    await download(link.transfers, device.deviceId, offer.transferId);
    expect(existsSync(archive)).toBe(true);
    link.send('backup.download', { id: offer.id });
    const again = methods['backup.download'].result.parse((await link.read()).result);
    const sent = await download(link.transfers, device.deviceId, again.transferId);
    expect(createHash('sha256').update(sent).digest('hex')).toBe(offer.sha256);
    link.send('backup.saved', { id: offer.id });
    expect(await link.read()).toMatchObject({ result: { ok: true } });
    expect(existsSync(archive)).toBe(false);
    link.send('backup.saved', { id: offer.id });
    expect(await link.read()).toMatchObject({ result: { ok: true } });
  } finally { await link.close(); dispose(); }
});

it('refuses a report of a saved backup from a computer that was not given it', async () => {
  const { store, dispose } = testStore();
  const device = pair(store);
  const other = registerDevice(store, { publicKey: 'other', name: 'Other', type: 'desktop', protocolVersion: 1, appVersion: '1' });
  setBackupKey(store, request.params.recipient, request.params.identityFile);
  const link = await connected(store, device);
  const second = await connected(store, other, undefined, link.transfers);
  try {
    link.send('backup.create', { clientRequestId: requestId });
    const offer = methods['backup.create'].result.parse((await link.read()).result);
    second.send('backup.saved', { id: offer.id });
    expect((await second.read()).error.code).toBe(-32004);
    expect(existsSync(join(store.dataDir, 'backups/staging', offer.id + '.abubackup'))).toBe(true);
  } finally { await second.close(); await link.close(); dispose(); }
});

it('lets the computer that made a manual backup download it and report it saved after its request receipt is gone', async () => {
  // Each reading of this clock is a millisecond later than the one before.
  const base = manualClock();
  const ticking = Object.assign(() => { base.advance(1); return base(); }, { advance: base.advance });
  const { store, dispose } = testStore(ticking);
  const device = pair(store);
  const other = registerDevice(store, { publicKey: 'other', name: 'Other', type: 'desktop', protocolVersion: 1, appVersion: '1' });
  setBackupKey(store, request.params.recipient, request.params.identityFile);
  const link = await connected(store, device);
  const second = await connected(store, other, undefined, link.transfers);
  try {
    link.send('backup.create', { clientRequestId: requestId });
    const offer = methods['backup.create'].result.parse((await link.read()).result);
    // The backup is finished at the moment its answer is recorded.
    const receipt = store.db.prepare('SELECT created_at FROM request_results WHERE device_id=? AND request_id=?').get(device.deviceId, requestId);
    expect(store.db.prepare('SELECT completed_at FROM backups WHERE id=?').get(offer.id)).toEqual({ completed_at: receipt?.created_at });
    store.db.prepare('DELETE FROM request_results').run();
    second.send('backup.download', { id: offer.id });
    expect((await second.read()).error.code).toBe(-32004);
    link.send('backup.download', { id: offer.id });
    const again = methods['backup.download'].result.parse((await link.read()).result);
    const sent = await download(link.transfers, device.deviceId, again.transferId);
    expect(createHash('sha256').update(sent).digest('hex')).toBe(offer.sha256);
    second.send('backup.saved', { id: offer.id });
    expect((await second.read()).error.code).toBe(-32004);
    link.send('backup.saved', { id: offer.id });
    expect(await link.read()).toMatchObject({ result: { ok: true } });
    expect(existsSync(join(store.dataDir, 'backups/staging', offer.id + '.abubackup'))).toBe(false);
  } finally { await second.close(); await link.close(); dispose(); }
});

/** A bulk stream for `transferId` whose writes wait until `release` is called. */
function heldDownload(transfers: TransferRegistry, deviceId: string, transferId: string) {
  const replies: Uint8Array[] = [];
  const header = Buffer.from(JSON.stringify({ kind: 'backup', transferId, offset: 0 }) + '\n');
  const held = Promise.withResolvers<void>();
  const writing = Promise.withResolvers<void>();
  const closed: [number, string][] = [];
  let finished = false;
  const stream = {
    read: async () => header,
    write: async (bytes: Uint8Array) => { replies.push(Buffer.from(bytes)); writing.resolve(); await held.promise; },
    finish: async () => { finished = true; },
  };
  const end = new Error('finished');
  let served = false;
  const serving = transfers.serve({ acceptBi: async () => {
    if (served) throw end;
    served = true;
    return stream;
  }, close: (code: number, reason: string) => { closed.push([code, reason]); } }, deviceId, () => {})
    .then(() => 'returned', error => { if (error !== end) throw error; return 'served'; });
  return { writing: writing.promise, release: () => held.resolve(), serving, closed,
    bytes: () => Buffer.concat(replies), finished: () => finished };
}

it('reads a manual backup to its end in every download when one computer reports it saved, then removes it', async () => {
  const { store, dispose } = testStore();
  const device = pair(store);
  setBackupKey(store, request.params.recipient, request.params.identityFile);
  const link = await connected(store, device);
  try {
    link.send('backup.create', { clientRequestId: requestId });
    const offer = methods['backup.create'].result.parse((await link.read()).result);
    link.send('backup.download', { id: offer.id });
    const second = methods['backup.download'].result.parse((await link.read()).result);
    const archive = join(store.dataDir, 'backups/staging', offer.id + '.abubackup');
    const slow = heldDownload(link.transfers, device.deviceId, offer.transferId);
    await slow.writing;
    await download(link.transfers, device.deviceId, second.transferId);
    link.send('backup.saved', { id: offer.id });
    expect(await link.read()).toMatchObject({ result: { ok: true } });
    // The slower download still reads the archive: it stays until that read ends.
    expect(existsSync(archive)).toBe(true);
    pruneManualBackups(store, link.transfers);
    expect(existsSync(archive)).toBe(true);
    slow.release();
    expect(await slow.serving).toBe('served');
    expect(slow.finished()).toBe(true);
    expect(createHash('sha256').update(slow.bytes()).digest('hex')).toBe(offer.sha256);
    pruneManualBackups(store, link.transfers);
    expect(existsSync(archive)).toBe(false);
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM backups').get()?.n).toBe(0);
  } finally { await link.close(); dispose(); }
});

it('closes the connection of a download whose device is removed while it reads', async () => {
  const { store, dispose } = testStore();
  const device = pair(store);
  setBackupKey(store, request.params.recipient, request.params.identityFile);
  // More than one chunk, so the read is stopped between two of them.
  mkdirSync(join(store.dataDir, 'workspaces/large'), { recursive: true });
  writeFileSync(join(store.dataDir, 'workspaces/large/data.bin'), incompressible(1024 * 1024));
  const link = await connected(store, device);
  try {
    link.send('backup.create', { clientRequestId: requestId });
    const offer = methods['backup.create'].result.parse((await link.read()).result);
    const reading = heldDownload(link.transfers, device.deviceId, offer.transferId);
    await reading.writing;
    link.transfers.revoke(device.deviceId);
    reading.release();
    expect(await reading.serving).toBe('returned');
    expect(reading.finished()).toBe(false);
    expect(reading.closed).toEqual([[BULK_CLOSE_ENDED.code, BULK_CLOSE_ENDED.reason]]);
  } finally { await link.close(); dispose(); }
});

it('only offers an automatic archive to the computer selected for copies', async () => {
  const { store, dispose } = testStore();
  const device = pair(store);
  const link = await connected(store, device);
  try {
    setBackupKey(store, request.params.recipient, request.params.identityFile);
    const archive = await createBackup(store, 'auto');
    link.send('backup.download', { id: archive.id });
    expect((await link.read()).error.code).toBe(-32004);
    setAutoBackup(store, device.deviceId);
    link.send('backup.download', { id: archive.id });
    expect(await link.read()).toMatchObject({ result: { id: archive.id, sha256: archive.sha256, kind: 'backup' } });
  } finally { await link.close(); dispose(); }
});

it('checks restore space before offering an upload and rejects unconfirmed transfer IDs', async () => {
  const { store, dispose } = testStore();
  const link = await connected(store, pair(store));
  try {
    link.send('backup.restore', { clientRequestId: requestId, stage: 'prepare', size: 100, originalSize: Number.MAX_SAFE_INTEGER });
    expect((await link.read()).error.message).toBe('服务器剩余空间不足');
    expect(existsSync(join(store.dataDir, 'staging', 'restore'))).toBe(false);
    link.send('backup.restore', { clientRequestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaac', stage: 'prepare', size: 100, originalSize: 1 });
    const { result } = await link.read();
    expect(result).toEqual({ stage: 'prepare', kind: 'restore', transferId: expect.any(String), offset: 0 });
    const identity = 'AGE-SECRET-KEY-1example';
    const commitId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab';
    link.send('backup.restore', { clientRequestId: commitId, stage: 'commit', transferId: result.transferId, identity });
    expect((await link.read()).error.message).toMatch(/restore upload/i);
    const receipt = store.db.prepare('SELECT * FROM request_results WHERE request_id=?').get(commitId);
    expect(receipt).toBeUndefined();
  } finally { await link.close(); dispose(); }
});

it('checks space again and renews the same request after expiry, cancellation and link replacement', async () => {
  const { store, clock, dispose } = testStore();
  let space = 0;
  const device = pair(store);
  const transfers = new TransferRegistry(clock, () => space);
  const link = await connected(store, device, undefined, transfers);
  const prepare = { clientRequestId: requestId, stage: 'prepare', size: 8, originalSize: 16 };
  try {
    link.send('backup.restore', prepare);
    expect((await link.read()).error.message).toBe('服务器剩余空间不足');
    space = 32 * 1024 * 1024;
    let previous: string | undefined;
    for (const step of ['expire', 'cancel', 'replace']) {
      link.send('backup.restore', prepare);
      const { result } = await link.read();
      expect(result).toMatchObject({ offset: 0, transferId: expect.any(String) });
      expect(result.transferId).not.toBe(previous);
      previous = result.transferId;
      expect(await sendArchive(transfers, device, result, Buffer.from('abc'))).toMatchObject({ reason: 'sizeMismatch' });
      if (step === 'expire') { clock.advance(TRANSFER_TTL_MS); transfers.sweep(); }
      if (step === 'cancel') transfers.cancelUpload(device.deviceId, result.transferId);
    }
    expect(store.db.prepare('SELECT result FROM request_results WHERE request_id=?').get(requestId)).toBeUndefined();
    const next = await connected(store, device);
    try {
      next.send('backup.restore', prepare);
      const { result } = await next.read();
      expect(result.offset).toBe(0);
      expect(result.transferId).not.toBe(previous);
      expect(await sendArchive(next.transfers, device, result, Buffer.from('abcdefgh'))).toEqual({ ok: true });
    } finally { await next.close(); }
  } finally { await link.close(); dispose(); }
});

it('prevents another or removed desktop from committing an archive', async () => {
  const { store, dispose } = testStore();
  const device = pair(store);
  const other = registerDevice(store, { publicKey: 'other', name: 'Other', type: 'desktop', protocolVersion: 1, appVersion: '1' });
  const link = await connected(store, device);
  const second = await connected(store, other, undefined, link.transfers);
  try {
    link.send('backup.restore', { stage: 'prepare', size: 8, originalSize: 16, clientRequestId: requestId });
    const { result } = await link.read();
    await sendArchive(link.transfers, device, result, Buffer.from('abcdefgh'));
    const commit = { stage: 'commit', clientRequestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab', transferId: result.transferId, identity: await generateX25519Identity() };
    second.send('backup.restore', commit);
    expect((await second.read()).error.code).toBe(-32602);
    expect(link.transfers.confirmedRestoreUpload(device.deviceId, result.transferId)).toBeDefined();
    removeDevices(store, [device.deviceId]);
    link.transfers.revoke(device.deviceId);
    link.send('backup.restore', commit);
    expect(await link.ended()).toBe(true);
    expect(link.transfers.confirmedRestoreUpload(device.deviceId, result.transferId)).toBeUndefined();
  } finally { await second.close(); await link.close(); dispose(); }
});

it('excludes outstanding upload reservations from the space available for extraction and undo', async () => {
  const { store, dispose } = testStore();
  const reserved = 32 * 1024 * 1024;
  const transfers = new TransferRegistry(store.now, () => reserved + 100);
  const link = await connected(store, pair(store), undefined, transfers);
  try {
    transfers.offerRestoreUpload('other', join(store.dataDir, 'other'), reserved, 'other-request');
    link.send('backup.restore', { clientRequestId: requestId, stage: 'prepare', size: 100, originalSize: 1 });
    expect(await link.read()).toMatchObject({ error: { message: '服务器剩余空间不足' } });
    expect(existsSync(join(store.dataDir, 'staging', 'restore'))).toBe(false);
  } finally { await link.close(); dispose(); }
});

it('resumes the same restore request and discards the uploaded archive when verification fails', async () => {
  const { store, dispose } = testStore();
  const device = pair(store);
  const link = await connected(store, device);
  const prepare = { clientRequestId: requestId, stage: 'prepare', size: 8, originalSize: 16 };
  const epoch = getSetting(store, 'dataEpoch');
  try {
    link.send('backup.restore', prepare);
    const { result: first } = await link.read();
    expect(first).toMatchObject({ stage: 'prepare', kind: 'restore', offset: 0 });
    expect(await sendArchive(link.transfers, device, first, Buffer.from('abcd'))).toEqual({ ok: false, reason: 'sizeMismatch' });
    link.send('backup.restore', { ...prepare, originalSize: 17 });
    expect((await link.read()).error.code).toBe(-32003);
    link.send('backup.restore', prepare);
    const { result: resumed } = await link.read();
    expect(resumed).toEqual({ ...first, offset: 4 });
    expect(await sendArchive(link.transfers, device, resumed, Buffer.from('efgh'))).toEqual({ ok: true });
    const path = link.transfers.confirmedRestoreUpload(device.deviceId, first.transferId)!;
    expect(readFileSync(path, 'utf8')).toBe('abcdefgh');
    const identity = await generateX25519Identity();
    link.send('backup.restore', { stage: 'commit', clientRequestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab', transferId: first.transferId, identity });
    expect(await link.read()).toMatchObject({ error: { code: -32602, message: 'Invalid backup archive' } });
    link.send('backup.list', {});
    expect(await link.read()).toMatchObject({ result: { items: [] } });
    expect(getSetting(store, 'dataEpoch')).toBe(epoch);
    expect(existsSync(path)).toBe(false);
    expect(link.transfers.confirmedRestoreUpload(device.deviceId, first.transferId)).toBeUndefined();
    link.send('backup.restore', prepare);
    const { result: replacement } = await link.read();
    expect(replacement.transferId).not.toBe(first.transferId);
    expect(replacement.offset).toBe(0);
  } finally { await link.close(); dispose(); }
});

it('restores an encrypted desktop upload, replays its receipt after restart and undoes the restore', async () => {
  const { store, dir, clock } = testStore();
  const device = pair(store);
  const link = await connected(store, device);
  const document = join(dir.path, 'workspaces', 'document');
  const database = join(dir.path, 'abu.db');
  try {
    const identity = await generateX25519Identity();
    const encrypt = new Encrypter();
    encrypt.setPassphrase('backup password');
    encrypt.setScryptWorkFactor(10);
    setBackupKey(store, await identityToRecipient(identity), Buffer.from(await encrypt.encrypt(identity)).toString('base64'));
    mkdirSync(join(dir.path, 'workspaces'));
    writeFileSync(document, 'in backup');
    const backup = await createBackup(store, 'manual');
    writeFileSync(document, 'before restore');
    const { inspectArchive } = createRequire(import.meta.url)('../../../electron/cloud/backup.cjs') as {
      inspectArchive(file: FileHandle): Promise<{ size: number; format: { originalSize: number } }>;
    };
    const file = await open(backup.path, 'r');
    const { size, format } = await inspectArchive(file).finally(() => file.close());
    const prepare = { clientRequestId: requestId, stage: 'prepare', size, originalSize: format.originalSize };
    link.send('backup.restore', prepare);
    const { result: offer } = await link.read();
    expect(offer).toMatchObject({ stage: 'prepare', kind: 'restore', offset: 0 });
    expect(await sendArchive(link.transfers, device, offer, readFileSync(backup.path))).toEqual({ ok: true });
    const path = link.transfers.confirmedRestoreUpload(device.deviceId, offer.transferId)!;
    expect(existsSync(path)).toBe(true);
    const commit = { stage: 'commit', clientRequestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab', transferId: offer.transferId, identity };
    link.send('backup.restore', { ...commit, clientRequestId: prepare.clientRequestId });
    expect(await link.read()).toMatchObject({ error: { code: -32003 } });
    expect(undoPoint(store)).toBeUndefined();
    await withBackupOperation(store, async () => {
      link.send('backup.restore', commit);
      expect(await link.read()).toMatchObject({ error: { code: RpcErrorCode.maintenance } });
      expect(link.transfers.confirmedRestoreUpload(device.deviceId, offer.transferId)).toBe(path);
    });
    link.send('backup.restore', commit);
    const { result: restored } = await link.read();
    expect(restored).toMatchObject({ stage: 'commit', verified: true, restored: true });
    expect(existsSync(path)).toBe(false);
    expect(readFileSync(document, 'utf8')).toBe('in backup');
    const current = openStore(database, clock);
    const reconnected = await connected(current, device);
    try {
      expect(getSetting(current, 'dataEpoch')).toBe(restored.dataEpoch);
      reconnected.send('backup.restore', commit);
      expect((await reconnected.read()).result).toEqual(restored);
      reconnected.send('backup.restore', prepare);
      expect((await reconnected.read()).result).toEqual(restored);
      for (const change of [{ ...prepare, size: size + 1 }, { ...commit, transferId: 'different-transfer' }]) {
        reconnected.send('backup.restore', change);
        expect(await reconnected.read()).toMatchObject({ error: { code: -32003 } });
      }
      clock.advance(IDEMPOTENCY_TTL_MS);
      for (const retry of [prepare, commit]) {
        reconnected.send('backup.restore', retry);
        expect((await reconnected.read()).result).toEqual(restored);
      }
      reconnected.send('backup.undoRestore', { clientRequestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaac' });
      const undo = methods['backup.undoRestore'].result.parse((await reconnected.read()).result);
      expect(undo.dataEpoch).not.toBe(restored.dataEpoch);
      expect(readFileSync(document, 'utf8')).toBe('before restore');
    } finally { await reconnected.close(); if (current.db.isOpen) current.close(); }
  } finally { await link.close(); if (store.db.isOpen) store.close(); dir.remove(); }
});

it('answers a disk refusal and resumes a multi-chunk upload without losing the prefix', async () => {
  const { store, dispose } = testStore();
  const device = pair(store);
  let space = 32 * 1024 * 1024;
  const transfers = new TransferRegistry(store.now, () => space);
  const link = await connected(store, device, undefined, transfers);
  const bytes = Buffer.alloc(900_000, 65);
  const prepare = { clientRequestId: requestId, stage: 'prepare', size: bytes.length, originalSize: 0 };
  try {
    link.send('backup.restore', prepare);
    const { result: first } = await link.read();
    await sendArchive(transfers, device, first, bytes.subarray(0, 4096));
    space = 0;
    expect(await sendArchive(transfers, device, { ...first, offset: 4096 }, bytes.subarray(4096))).toMatchObject({
      ok: false, reason: 'refused', error: { message: '服务器剩余空间不足' },
    });
    space = 32 * 1024 * 1024;
    link.send('backup.restore', prepare);
    const { result } = await link.read();
    expect(result).toEqual({ ...first, offset: 4096 });
    expect(await sendArchive(transfers, device, result, bytes.subarray(result.offset))).toEqual({ ok: true });
  } finally { await link.close(); dispose(); }
});

it('reports a damaged encrypted payload inside a readable archive through the desktop client', async () => {
  const { store, dispose } = testStore();
  const link = await openFileSession(store, {});
  const transfers = new TransferRegistry(store.now);
  const stopRuns = vi.fn();
  registerBackupOperations(link.router, store, transfers, () => ({ stopRuns, restart: vi.fn() }));
  try {
    const identity = await generateX25519Identity();
    setBackupKey(store, await identityToRecipient(identity), request.params.identityFile);
    const backup = await createBackup(store, 'manual');
    const cwd = mkdtempSync(join(store.dataDir, 'outer-'));
    await tar.x({ cwd, file: backup.path });
    const payload = join(cwd, 'payload.age');
    const encrypted = readFileSync(payload);
    encrypted[encrypted.length - 1] ^= 1;
    writeFileSync(payload, encrypted);
    const file = join(cwd, 'damaged.abubackup');
    await tar.c({ cwd, file }, ['format.json', 'identity.age', 'payload.age']);
    const bytes = readFileSync(file);
    await expect(uploadUnlockedBackup(link.client, {
      clientRequestId: requestId, commitRequestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab', size: bytes.length, originalSize: 0,
      async upload(header) {
        expect(await sendArchive(transfers, link.device, header, bytes)).toEqual({ ok: true });
      },
    }, identity)).rejects.toMatchObject({ code: -32602, message: 'Backup decryption failed' });
    expect(stopRuns).not.toHaveBeenCalled();
    expect(undoPoint(store)).toBeUndefined();
  } finally { await link.close(); dispose(); }
});

it('resumes a desktop request over the real control and bulk protocols', async () => {
  const { store, dir } = testStore();
  const link = await openFileSession(store, {});
  const transfers = new TransferRegistry(store.now);
  registerBackupOperations(link.router, store, transfers, () => ({ stopRuns: async () => {}, restart: () => {} }));
  try {
    const identity = await generateX25519Identity();
    setBackupKey(store, await identityToRecipient(identity), request.params.identityFile);
    const backup = await createBackup(store, 'manual');
    const bytes = readFileSync(backup.path);
    const offsets: number[] = [];
    const restore = () => uploadUnlockedBackup(link.client, {
      clientRequestId: requestId, commitRequestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab', size: bytes.length, originalSize: 0,
      async upload(header) {
        offsets.push(header.offset);
        const sent = offsets.length === 1 ? bytes.subarray(0, 4096) : bytes.subarray(header.offset);
        const ack = await sendArchive(transfers, link.device, header, sent);
        if (!ack.ok) throw new Error(ack.reason);
      },
    }, identity);
    await expect(restore()).rejects.toThrow('sizeMismatch');
    await expect(restore()).resolves.toMatchObject({ restored: true });
    expect(offsets).toEqual([0, 4096]);
  } finally { await link.close(); if (store.db.isOpen) store.close(); dir.remove(); }
});

it('hands Docker folders to the task account only when the daemon runs as root', () => {
  expect(dockerRestoredFolderOwner(501)).toBeUndefined();
  expect(dockerRestoredFolderOwner(0)).toBeTypeOf('function');
});

it.each(['grant', 'switch', 'adopt'])('restarts after a failed %s and serves the original data over RPC', async step => {
  const { store, dir, clock } = testStore();
  const device = pair(store);
  const restartedAfterReply = Promise.withResolvers<void>();
  const restart = vi.fn(restartedAfterReply.resolve);
  const link = await connected(store, device, undefined, new TransferRegistry(clock), restart);
  const folder = join(dir.path, 'workspaces', 'task');
  const document = join(folder, 'document');
  const epoch = getSetting(store, 'dataEpoch');
  try {
    const identity = await generateX25519Identity();
    setBackupKey(store, await identityToRecipient(identity), request.params.identityFile);
    mkdirSync(folder, { recursive: true });
    writeFileSync(document, 'snapshot');
    const backup = await createBackup(store, 'manual');
    writeFileSync(document, 'current');
    link.send('backup.restore', { clientRequestId: requestId, stage: 'prepare', size: backup.size, originalSize: 0 });
    const { result } = await link.read();
    expect(await sendArchive(link.transfers, device, result, readFileSync(backup.path))).toEqual({ ok: true });
    const fail = vi.fn(async () => { throw new EnvctlFailure('folder unavailable', true); });
    if (step === 'grant') setTaskFolderGrant(async () => { if (link.registry.quiescing) await fail(); });
    else if (step === 'switch') switchFault.destination = join(dir.path, 'workspaces');
    else setRestoredFolderOwner(fail);
    link.send('backup.restore', { stage: 'commit', transferId: result.transferId, identity, clientRequestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab' });
    expect((await link.read()).error).toBeDefined();
    if (step === 'switch') expect(switchFault.destination).toBe('');
    else expect(fail).toHaveBeenCalledOnce();
    await restartedAfterReply.promise;
    expect(restart).toHaveBeenCalledOnce();
    expect(readFileSync(document, 'utf8')).toBe('current');
    expect(store.db.isOpen).toBe(step === 'grant');
    if (store.db.isOpen) store.close();
    setRestoredFolderOwner(undefined);
    setTaskFolderGrant(undefined);
    const current = openStore(join(dir.path, 'abu.db'), clock);
    const restarted = await connected(current, device);
    try {
      expect(getSetting(current, 'dataEpoch')).toBe(epoch);
      restarted.send('backup.list', {});
      expect(await restarted.read()).toMatchObject({ result: { items: expect.any(Array) } });
      // A restore that did not commit leaves the undo point as it was: none here.
      expect(undoPoint(current)).toBeUndefined();
      expect(existsSync(join(dir.path, 'backups/undo'))).toBe(false);
    } finally { await restarted.close(); if (current.db.isOpen) current.close(); }
  } finally {
    switchFault.destination = '';
    setRestoredFolderOwner(undefined);
    setTaskFolderGrant(undefined);
    await link.close();
    if (store.db.isOpen) store.close();
    dir.remove();
  }
});

it('returns the original undo receipt after switching databases and reconnecting', async () => {
  const fixture = testStore();
  const { store, dir, clock } = fixture;
  const device = pair(store);
  const link = await connected(store, device);
  try {
    const work = mkdtempSync(join(dir.path, 'snapshot-'));
    const undo = join(dir.path, 'backups/undo');
    mkdirSync(undo, { recursive: true });
    await pipeline(createPayload(store, work, false, '1', { originalSize: 0, manifestSha256: '' }), createGzip(), createWriteStream(join(undo, clock() + '.tar.gz')));
    link.send('backup.undoRestore', { clientRequestId: requestId });
    const receipt = methods['backup.undoRestore'].result.parse((await link.read()).result);
    expect(store.db.isOpen).toBe(false);
    link.send('backup.undoRestore', { clientRequestId: requestId });
    expect((await link.read()).error.code).toBe(RpcErrorCode.maintenance);
    const restored = openStore(join(dir.path, 'abu.db'), clock);
    const reconnected = await connected(restored, device);
    try {
      reconnected.send('backup.undoRestore', { clientRequestId: requestId });
      expect((await reconnected.read()).result).toEqual(receipt);
      expect(restored.db.isOpen).toBe(true);
    } finally { await reconnected.close(); if (restored.db.isOpen) restored.close(); }
  } finally { await link.close(); if (store.db.isOpen) store.close(); dir.remove(); }
});
