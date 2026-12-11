import { createHash } from 'node:crypto';
import { createWriteStream, mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { duplexPair } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { expect, it } from 'vitest';
import { methods, type RpcMethod } from '@abu/protocol';
import { createEventLog } from '../link/events';
import { IdempotencyCache } from '../link/idempotency';
import { MethodRouter, Session, SessionRegistry, type MethodContext } from '../link/session';
import { TransferRegistry } from '../link/transfers';
import { registerDevice, type Device } from '../store/devices';
import { createServerIdentity } from '../store/identity';
import { openStore, type Store } from '../store/store';
import { testStore } from '../testing/fixtures';
import { registerBackupOperations } from './operations';
import { createBackup, createPayload, setBackupKey } from './create';
import { autoCopyDevice, registerBackupSettings, setAutoBackup } from './auto';
import request from '../../../protocol/fixtures/v1/backup.setKey.request.json';

const requestId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const versions = { protocolVersion: 1, minClientProtocol: 1, serverVersion: '1', capabilities: ['backup'] };

async function connected(store: Store, device: Device, trialPending?: () => boolean) {
  const router = new MethodRouter();
  const transfers = new TransferRegistry(store.now);
  const registry = new SessionRegistry(trialPending);
  const identity = createServerIdentity(store);
  registerBackupSettings(router, store);
  registerBackupOperations(router, store, transfers, (ctx: MethodContext) => ({
    stopRuns: () => registry.quiesce(ctx), restart: () => {},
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
  function send(method: RpcMethod, params: object) {
    client.write(JSON.stringify({ jsonrpc: '2.0', method, id: ++id, params }) + '\n');
  }
  async function read() {
    return JSON.parse((await responses.next()).value!);
  }
  send('session.hello', { deviceId: device.deviceId, appVersion: '1', platform: 'linux', protocolVersion: 1, capabilities: ['backup'], minServerProtocol: 1 });
  expect(await read()).toMatchObject({ result: { serverId: identity.serverId } });
  return { send, read, transfers, registry, async close() { client.end(); server.end(); await serving; } };
}

function pair(store: Store) {
  return registerDevice(store, { publicKey: 'paired', name: 'Computer', type: 'desktop', protocolVersion: 1, appVersion: '1' });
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
    expect(await session.read()).toMatchObject({ error: { message: 'Server maintenance in progress' } });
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
    link.send('backup.restore', { clientRequestId: requestId, stage: 'prepare', size: Number.MAX_SAFE_INTEGER, originalSize: 1 });
    expect((await link.read()).error.message).toBe('服务器剩余空间不足');
    link.send('backup.restore', { clientRequestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaac', stage: 'prepare', size: 100, originalSize: 1 });
    expect((await link.read()).error.message).toMatch(/restore upload/i);
    const identity = 'AGE-SECRET-KEY-1example';
    const commitId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab';
    link.send('backup.restore', { clientRequestId: commitId, stage: 'commit', transferId: 'unconfirmed', identity });
    expect((await link.read()).error.message).toMatch(/restore upload/i);
    const receipt = store.db.prepare('SELECT * FROM request_results WHERE request_id=?').get(commitId);
    expect(receipt?.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(receipt)).not.toContain(identity);
  } finally { await link.close(); dispose(); }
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
    expect((await link.read()).error.code).toBe(-32003);
    const restored = openStore(join(dir.path, 'abu.db'), clock);
    const reconnected = await connected(restored, device);
    try {
      reconnected.send('backup.undoRestore', { clientRequestId: requestId });
      expect((await reconnected.read()).result).toEqual(receipt);
      expect(restored.db.isOpen).toBe(true);
    } finally { await reconnected.close(); if (restored.db.isOpen) restored.close(); }
  } finally { await link.close(); if (store.db.isOpen) store.close(); dir.remove(); }
});
