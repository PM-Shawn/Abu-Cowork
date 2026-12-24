import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Decrypter, Encrypter, generateX25519Identity, identityToRecipient } from 'age-encryption';
import * as tar from 'tar';
import { afterEach, expect, it, vi } from 'vitest';
import { createServerIdentity } from '../store/identity';
import { createPairingCode } from '../store/pairingCodes';
import { deviceByPublicKey, getDevice, registerDevice, removeDevices, renameDevice } from '../store/devices';
import { RetryableRpcFailure } from '../link/rpcFailure';
import { MethodRouter, type MethodContext } from '../link/session';
import { TransferRegistry, TRANSFER_TTL_MS } from '../link/transfers';
import { getSetting } from '../store/settings';
import { openStore } from '../store/store';
import { manualClock, testDir } from '../testing/fixtures';
import { createBackup, listBackups, pruneAutoBackups, pruneManualBackups, removeManualBackup, setBackupKey } from './create';
import { registerBackupSettings, runAutoBackup, setAutoBackup } from './auto';
import { markBackupChangesSeen, recordBackupChange, unseenBackupChanges } from './changes';
import { localSpaceMeter, registerManagementSettings, storageUsage } from '../daemon/storage';
import { checkRestoreSpace, expireUndoPoint, restoreBackup, undoRestore } from './restore';
import { undoPoint } from './undo';
import { verifyBackup } from './verify';
import type { Manifest } from './format';
import { EnvctlFailure } from '../env/runscDriver';
import { handRestoredFolder, setRestoredFolderOwner, setTaskFolderGrant } from '../env/taskFolders';
import { RpcErrorCode } from '@abu/protocol';

const fault = vi.hoisted(() => ({ directory: '', code: 'EACCES', readsUntilFailure: 0, vanishing: '', readsUntilVanish: 0, relinked: '' }));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, readlinkSync(...args: Parameters<typeof fs.readlinkSync>) {
    // A task replaces the link with a directory right after the backup saw the link.
    if (fault.relinked && String(args[0]).endsWith('/' + fault.relinked)) {
      fs.unlinkSync(args[0]);
      fs.mkdirSync(args[0]);
    }
    return fs.readlinkSync(...args);
  }, readdirSync(...args: Parameters<typeof fs.readdirSync>) {
    if (fault.directory && fs.realpathSync.native(args[0]) === fault.directory && --fault.readsUntilFailure === 0) {
      throw Object.assign(new Error('Directory unavailable'), { code: fault.code, path: args[0] });
    }
    const entries = fs.readdirSync(...args);
    // A task removes entries right after the backup listed the folder.
    if (fault.vanishing && fs.realpathSync.native(args[0]) === fault.vanishing && --fault.readsUntilVanish === 0) {
      for (const name of ['removed-file', 'removed-folder']) fs.rmSync(join(String(args[0]), name), { recursive: true });
    }
    return entries;
  } };
});

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function server() {
  const dir = testDir();
  cleanup.push(dir.remove);
  const clock = manualClock(Date.UTC(2026, 11, 10, 3));
  const store = openStore(join(dir.path, 'abu.db'), clock);
  cleanup.push(() => { if (store.db.isOpen) store.close(); });
  const identity = createServerIdentity(store);
  return { dir: dir.path, store, clock, identity };
}

/** The computer automatic backups are saved to. */
function pc(store: ReturnType<typeof server>['store']): string {
  return registerDevice(store, { name: 'PC', publicKey: 'pc', type: 'desktop', appVersion: '1', protocolVersion: 1 }).deviceId;
}

async function key(store: ReturnType<typeof server>['store'], password = 'backup passphrase') {
  const identity = await generateX25519Identity();
  const encrypt = new Encrypter();
  encrypt.setPassphrase(password);
  encrypt.setScryptWorkFactor(10);
  const blob = await encrypt.encrypt(identity);
  setBackupKey(store, await identityToRecipient(identity), Buffer.from(blob).toString('base64'));
  return identity;
}

it('writes the ordered age archive and hashes the final bytes, with only portable SQLite content', async () => {
  const s = server();
  const identity = await key(s.store);
  createPairingCode(s.store, 'abc', 'pair-password', null);
  s.store.db.exec("INSERT INTO events(type,payload,created_at) VALUES ('hello','{}',1)");
  const desktop = { type: 'desktop' as const, appVersion: '1', protocolVersion: 1 };
  const office = registerDevice(s.store, { ...desktop, name: 'Office', publicKey: 'office' });
  const home = registerDevice(s.store, { ...desktop, name: 'Home', publicKey: 'home' });
  s.clock.advance(1);
  recordBackupChange(s.store, 'passphrase', office.deviceId);
  recordBackupChange(s.store, 'passphrase', office.deviceId);
  markBackupChangesSeen(s.store, home.deviceId, 1);
  s.store.db.prepare("INSERT INTO settings(key,value,updated_at) VALUES('lastRollback',?,1)")
    .run(JSON.stringify({ fromVersion: '1.0.0', toVersion: '1.0.1', at: 1, seq: 1 }));
  mkdirSync(join(s.dir, 'conversations/c'), { recursive: true });
  writeFileSync(join(s.dir, 'conversations/c/messages.jsonl'), '{"text":"保存"}\n{"part"');
  const result = await createBackup(s.store, 'manual');
  expect(createHash('sha256').update(readFileSync(result.path)).digest('hex')).toBe(result.sha256);
  expect(s.store.db.prepare('SELECT file_sha256 FROM backups').get()?.file_sha256).toBe(result.sha256);
  const members: string[] = [];
  await tar.t({ file: result.path, onReadEntry: e => { members.push(e.path); } });
  expect(members).toEqual(['format.json', 'identity.age', 'payload.age']);
  const staging = join(s.dir, 'checked');
  const verified = await verifyBackup(result.path, identity, staging);
  expect(verified.format.entryCount).toBe(verified.manifest.members.length + 1);
  expect(verified.format.originalSize).toBeGreaterThan(0);
  expect(verified.manifest.members.at(-1)?.path).toBe('conversations/c/messages.jsonl');
  const db = new DatabaseSync(join(staging, 'abu.db'), { readOnly: true });
  try {
    for (const table of ['pairing_codes', 'push_registrations', 'events']) {
      expect(db.prepare('SELECT count(*) AS n FROM ' + table).get()?.n).toBe(0);
    }
    expect(db.prepare("SELECT id FROM secrets WHERE kind IN ('endpointKey','pairPassword')").all()).toEqual([]);
    expect(db.prepare('SELECT endpoint_id FROM server_identity').all()).toEqual([]);
    // What the server told each computer of backup setting changes and rollbacks belongs to this server, not to the backup.
    expect(db.prepare("SELECT key FROM settings WHERE key IN ('backupChanges','lastRollback') OR key GLOB 'backup:changes-seen:*'").all()).toEqual([]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally { db.close(); }
  expect(readFileSync(join(staging, 'conversations/c/messages.jsonl'), 'utf8')).toBe('{"text":"保存"}\n');
  expect(readFileSync(join(staging, 'abu.db')).includes(identity)).toBe(false);
  expect(readFileSync(join(staging, 'abu.db')).includes('backup passphrase')).toBe(false);
});

it('requires the original identity, removes failed staging, and refuses low space before upload or creation', async () => {
  const s = server();
  await key(s.store);
  const result = await createBackup(s.store, 'manual');
  const staging = join(s.dir, 'failed');
  await expect(verifyBackup(result.path, await generateX25519Identity(), staging)).rejects.toThrow();
  expect(existsSync(staging)).toBe(false);
  expect(() => checkRestoreSpace(s.store, 100, 1, () => 299)).toThrow('服务器剩余空间不足');
  await expect(createBackup(s.store, 'manual', { availableBytes: () => 0 })).rejects.toThrow('服务器剩余空间不足');
  expect(s.store.db.prepare('SELECT count(*) AS n FROM backups').get()?.n).toBe(1);
});

it('restores the address identity and files, preserves destination pairing, then undoes with a new epoch', async () => {
  const source = server();
  const identity = await key(source.store);
  const target = server();
  const device = { type: 'desktop' as const, appVersion: '1', protocolVersion: 1, name: 'Desktop' };
  registerDevice(source.store, { ...device, publicKey: 'source-pc' });
  const paired = registerDevice(target.store, { ...device, publicKey: 'target-pc' });
  const shared = registerDevice(source.store, { ...device, publicKey: 'target-pc' });
  source.store.db.prepare('UPDATE devices SET id=? WHERE id=?').run(paired.deviceId, shared.deviceId);
  source.store.db.prepare("INSERT INTO device_connectors VALUES(?,'local','Connector','localOnly','[]')").run(paired.deviceId);
  const notify = target.store.secrets.put('notifyKey', Buffer.from('device-notification-key'));
  target.store.db.prepare("INSERT INTO push_registrations VALUES(?,'registration','https://example.test','desktop',?,'en','keep',1)").run(paired.deviceId, notify);
  registerDevice(source.store, { ...device, publicKey: 'removed-pc' });
  const revoked = registerDevice(target.store, { ...device, publicKey: 'removed-pc' });
  for (const [s, content] of [[source, 'source'], [target, 'target']] as const) {
    mkdirSync(join(s.dir, 'workspaces/a'), { recursive: true });
    writeFileSync(join(s.dir, 'workspaces/a/result'), content);
  }
  const result = await createBackup(source.store, 'manual');
  const oldEpoch = getSetting(target.store, 'dataEpoch');
  const lifecycle = { stopRuns: async () => {}, restart: () => {} };
  const epoch = await restoreBackup(target.store, result.path, identity, {
    ...lifecycle, stopRuns: async () => { removeDevices(target.store, [revoked.deviceId]); },
  });
  expect(epoch).not.toBe(oldEpoch);
  const restored = openStore(join(target.dir, 'abu.db'), target.clock);
  cleanup.push(() => { if (restored.db.isOpen) restored.close(); });
  function checkPrivateIdentity(dir: string): void {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, item.name);
      if (item.isDirectory()) checkPrivateIdentity(path);
      else if (item.isFile()) {
        const bytes = readFileSync(path);
        expect(bytes.includes(identity), path).toBe(false);
        expect(bytes.includes('AGE-SECRET-KEY-1'), path).toBe(false);
      }
    }
  }
  checkPrivateIdentity(target.dir);
  expect(createServerIdentity(restored)).toMatchObject({ endpointId: target.identity.endpointId, addressLabel: source.identity.addressLabel });
  expect(deviceByPublicKey(restored, 'target-pc')?.deviceId).toBe(paired.deviceId);
  expect(restored.db.prepare('SELECT connector_id FROM device_connectors WHERE owner_device_id=?').get(paired.deviceId)?.connector_id).toBe('local');
  expect(deviceByPublicKey(restored, 'source-pc')).toBeUndefined();
  expect(deviceByPublicKey(restored, 'removed-pc')).toBeUndefined();
  const retainedNotify = restored.db.prepare('SELECT notify_key_ref FROM push_registrations WHERE device_id=?').get(paired.deviceId);
  expect(Buffer.from(restored.secrets.get(String(retainedNotify?.notify_key_ref))).toString()).toBe('device-notification-key');
  expect(readFileSync(join(target.dir, 'workspaces/a/result'), 'utf8')).toBe('source');
  const gen = Number(getSetting(restored, 'addressGeneration'));
  removeDevices(restored, [paired.deviceId]);
  const added = registerDevice(restored, { ...device, publicKey: 'new-pc' });
  const undoEpoch = await undoRestore(restored, lifecycle);
  expect(undoEpoch).not.toBe(epoch);
  const undone = openStore(join(target.dir, 'abu.db'), target.clock);
  try {
    expect(getSetting(undone, 'dataEpoch')).toBe(undoEpoch);
    expect(deviceByPublicKey(undone, 'target-pc')).toBeUndefined();
    expect(deviceByPublicKey(undone, 'new-pc')?.deviceId).toBe(added.deviceId);
    expect(Number(getSetting(undone, 'addressGeneration'))).toBeGreaterThan(gen);
    expect(createServerIdentity(undone)).toMatchObject({ endpointId: target.identity.endpointId, addressLabel: target.identity.addressLabel });
    expect(readFileSync(join(target.dir, 'workspaces/a/result'), 'utf8')).toBe('target');
  } finally { undone.close(); }
});

it('keeps the undo point until the next restore or for 30 days, and an undo makes no new undo point', async () => {
  const source = server();
  const identity = await key(source.store);
  mkdirSync(join(source.dir, 'workspaces/a'), { recursive: true });
  writeFileSync(join(source.dir, 'workspaces/a/result'), 'backup');
  const archive = await createBackup(source.store, 'manual');
  const target = server();
  let store = target.store;
  const lifecycle = { stopRuns: async () => {}, restart: () => {
    store = openStore(join(target.dir, 'abu.db'), target.clock);
    const opened = store;
    cleanup.push(() => { if (opened.db.isOpen) opened.close(); });
  } };
  const undoDir = join(target.dir, 'backups/undo');
  expect(undoPoint(store)).toBeUndefined();
  await expect(undoRestore(store, lifecycle)).rejects.toThrow(/no restore to undo/i);
  mkdirSync(join(target.dir, 'workspaces/a'), { recursive: true });
  writeFileSync(join(target.dir, 'workspaces/a/result'), 'first');
  const firstAt = target.clock();
  await restoreBackup(store, archive.path, identity, lifecycle);
  expect(undoPoint(store)).toBe(firstAt);
  target.clock.advance(3_600_000);
  writeFileSync(join(target.dir, 'workspaces/a/result'), 'second');
  const secondAt = target.clock();
  await restoreBackup(store, archive.path, identity, lifecycle);
  expect(undoPoint(store)).toBe(secondAt);
  expect(readdirSync(undoDir)).toEqual([secondAt + '.tar.gz']);
  target.clock.advance(3_600_000);
  await undoRestore(store, lifecycle);
  expect(readFileSync(join(target.dir, 'workspaces/a/result'), 'utf8')).toBe('second');
  expect(readdirSync(undoDir)).toEqual([secondAt + '.tar.gz']);
  expect(undoPoint(store)).toBe(secondAt);
  target.clock.advance(secondAt + 30 * 86_400_000 - 1 - target.clock());
  expireUndoPoint(store);
  expect(undoPoint(store)).toBe(secondAt);
  target.clock.advance(1);
  expect(undoPoint(store)).toBeUndefined();
  await expect(undoRestore(store, lifecycle)).rejects.toThrow(/no restore to undo/i);
  expireUndoPoint(store);
  expect(readdirSync(undoDir)).toEqual([]);
  expect(store.db.prepare("SELECT bytes FROM storage_usage WHERE scope='backup' AND scope_id='undo'").get()?.bytes).toBe(lstatSync(undoDir).blocks * 512);
});

it('keeps the create requests a computer abandoned through a restore and its undo', async () => {
  const s = server();
  const identity = await key(s.store);
  const archive = await createBackup(s.store, 'manual');
  let store = s.store;
  const lifecycle = { stopRuns: async () => {}, restart: () => {
    store = openStore(join(s.dir, 'abu.db'), s.clock);
    const opened = store;
    cleanup.push(() => { if (opened.db.isOpen) opened.close(); });
  } };
  // Abandoned after the backup was made: the restored data never heard of it.
  store.db.prepare("INSERT INTO abandoned_task_creates (device_id, request_id, abandoned_at) VALUES ('pc', 'create-1', 5)").run();
  const abandoned = () => store.db.prepare('SELECT device_id, request_id, abandoned_at FROM abandoned_task_creates').all();
  await restoreBackup(store, archive.path, identity, lifecycle);
  expect(abandoned()).toEqual([{ device_id: 'pc', request_id: 'create-1', abandoned_at: 5 }]);
  store.db.prepare("INSERT INTO abandoned_task_creates (device_id, request_id, abandoned_at) VALUES ('pc', 'create-2', 6)").run();
  await undoRestore(store, lifecycle);
  expect(abandoned()).toEqual([
    { device_id: 'pc', request_id: 'create-1', abandoned_at: 5 }, { device_id: 'pc', request_id: 'create-2', abandoned_at: 6 },
  ]);
});

it('keeps the undo point of the last restore when a later restore fails before or after its data is switched', async () => {
  const source = server();
  const identity = await key(source.store);
  const archive = await createBackup(source.store, 'manual');
  const target = server();
  let store = target.store;
  const reopen = () => {
    store = openStore(join(target.dir, 'abu.db'), target.clock);
    const opened = store;
    cleanup.push(() => { if (opened.db.isOpen) opened.close(); });
  };
  const undoDir = join(target.dir, 'backups/undo');
  const firstAt = target.clock();
  await restoreBackup(store, archive.path, identity, { stopRuns: async () => {}, restart: reopen });
  expect(readdirSync(undoDir)).toEqual([firstAt + '.tar.gz']);

  target.clock.advance(3_600_000);
  await expect(restoreBackup(store, archive.path, identity, { stopRuns: async () => {}, restart: reopen, onPrepared: () => {
    throw new Error('The database of the backup could not be prepared');
  } })).rejects.toThrow('The database of the backup could not be prepared');
  expect(readdirSync(undoDir)).toEqual([firstAt + '.tar.gz']);
  expect(undoPoint(store)).toBe(firstAt);

  target.clock.advance(3_600_000);
  let restarts = 0;
  await expect(restoreBackup(store, archive.path, identity, { stopRuns: async () => {}, restart: () => {
    restarts += 1;
    if (restarts === 1) throw new Error('The server did not start on the restored data');
    reopen();
  } })).rejects.toThrow('The server did not start on the restored data');
  expect(readdirSync(undoDir)).toEqual([firstAt + '.tar.gz']);
  expect(existsSync(join(target.dir, 'restore-pending.json'))).toBe(false);
});

it('exposes the automatic list through the session router only to the desktop selected for copies', async () => {
  const s = server(), router = new MethodRouter();
  registerBackupSettings(router, s.store);
  const context = (name: string) => ({ device: registerDevice(s.store, { name, publicKey: name, type: 'desktop', appVersion: '1', protocolVersion: 1 }) }) as MethodContext;
  const first = context('first'), second = context('second');
  const identity = await generateX25519Identity(), encrypt = new Encrypter();
  encrypt.setPassphrase('password');
  encrypt.setScryptWorkFactor(10);
  const identityFile = Buffer.from(await encrypt.encrypt(identity)).toString('base64');
  const request = { recipient: await identityToRecipient(identity), identityFile, clientRequestId: 'key' };
  const set = router.get('backup.setKey')!;
  const keyResult = await set(request, first);
  expect(keyResult).toEqual({ ok: true });
  await expect(async () => set(request, second)).rejects.toThrow(/proof/i);
  const replacement = await generateX25519Identity();
  const nextKey = { ...request, recipient: await identityToRecipient(replacement), identityFile: Buffer.from(await encrypt.encrypt(replacement)).toString('base64') };
  const challengeRequest = { ...nextKey, stage: 'challenge' as const };
  const prepared = await router.preparation('backup.setKey')!(challengeRequest as never, first);
  const offer = await set(challengeRequest, { ...first, prepared });
  if (!('challenge' in offer)) throw new Error('Missing encrypted challenge');
  const reader = new Decrypter();
  reader.addIdentity(identity);
  const proof = Buffer.from(await reader.decrypt(Buffer.from(offer.challenge, 'base64'))).toString('base64');
  await expect(async () => set({ ...nextKey, proof }, second)).rejects.toThrow(/proof/i);
  expect(getSetting(s.store, 'backupRecipient')).toBe(request.recipient);
  expect(await set({ ...nextKey, proof }, first)).toEqual({ ok: true });
  expect(getSetting(s.store, 'backupRecipient')).toBe(nextKey.recipient);
  await expect(async () => set({ ...nextKey, proof }, first)).rejects.toThrow(/proof/i);
  const enable = (device: MethodContext) => router.get('backup.autoSet')!({ enabled: true, copyToDeviceId: device.device.deviceId, clientRequestId: device.device.deviceId }, device);
  expect(enable(first)).toEqual({ ok: true });
  await createBackup(s.store, 'auto');
  const list = (device: MethodContext) => router.get('backup.list')!({}, device);
  expect(list(first)).toEqual({ items: [expect.objectContaining({ createdAt: s.clock() })] });
  expect(list(second)).toEqual({ items: [] });
  expect(enable(second)).toEqual({ ok: true });
  expect(list(first)).toEqual({ items: [] });
  expect(list(second)).toEqual({ items: [expect.objectContaining({ createdAt: s.clock() })] });
});

it('tells every other computer once that the backup password or the automatic backup computer changed elsewhere', async () => {
  const s = server(), router = new MethodRouter();
  registerBackupSettings(router, s.store);
  const context = (name: string) => ({ device: registerDevice(s.store, { name, publicKey: name, type: 'desktop', appVersion: '1', protocolVersion: 1 }) }) as MethodContext;
  const office = context('Office'), home = context('Home');
  const changes = (device: MethodContext) => router.get('backup.changes.list')!({}, device);
  const seen = (device: MethodContext, through: number) =>
    router.get('backup.changes.seen')!({ through, clientRequestId: crypto.randomUUID() }, device);
  const encrypt = new Encrypter();
  encrypt.setPassphrase('password');
  encrypt.setScryptWorkFactor(10);
  const keyRequest = async () => {
    const identity = await generateX25519Identity();
    return { identity, request: { recipient: await identityToRecipient(identity), identityFile: Buffer.from(await encrypt.encrypt(identity)).toString('base64'), clientRequestId: crypto.randomUUID() } };
  };
  const set = router.get('backup.setKey')!;
  const first = await keyRequest();
  // The first password is no change of one.
  await set(first.request, office);
  expect(changes(home)).toEqual({ items: [] });

  s.clock.advance(60_000);
  const replacement = await keyRequest();
  const challenge = { ...replacement.request, stage: 'challenge' as const };
  const offer = await set(challenge, { ...office, prepared: await router.preparation('backup.setKey')!(challenge as never, office) });
  if (!('challenge' in offer)) throw new Error('Missing encrypted challenge');
  const reader = new Decrypter();
  reader.addIdentity(first.identity);
  const proof = Buffer.from(await reader.decrypt(Buffer.from(offer.challenge, 'base64'))).toString('base64');
  await set({ ...replacement.request, proof }, office);
  const passwordChangedAt = s.clock();

  s.clock.advance(60_000);
  const enable = (device: MethodContext) => router.get('backup.autoSet')!({ enabled: true, copyToDeviceId: device.device.deviceId, clientRequestId: crypto.randomUUID() }, device);
  enable(office);
  const locationChangedAt = s.clock();
  // Turning it on again on the same computer changes nothing.
  enable(office);
  s.clock.advance(60_000);
  const later = context('Later');

  const told = [
    { id: 1, kind: 'passphrase', deviceId: office.device.deviceId, deviceName: 'Office', changedAt: passwordChangedAt },
    { id: 2, kind: 'autoBackupLocation', deviceId: office.device.deviceId, deviceName: 'Office', changedAt: locationChangedAt },
  ];
  // The computer that made the changes and a computer paired after them are told of none.
  expect(changes(office)).toEqual({ items: [] });
  expect(changes(later)).toEqual({ items: [] });
  expect(changes(home)).toEqual({ items: told });
  // A computer renamed in the device list is named as the list names it.
  renameDevice(s.store, office.device.deviceId, 'Office desk');
  expect(changes(home)).toEqual({ items: told.map(change => ({ ...change, deviceName: 'Office desk' })) });
  expect(seen(home, 2)).toEqual({ ok: true });
  expect(changes(home)).toEqual({ items: [] });
  // An earlier mark never takes back a later one.
  seen(home, 1);
  expect(changes(home)).toEqual({ items: [] });

  // A removed computer keeps the name it had.
  s.clock.advance(60_000);
  enable(home);
  removeDevices(s.store, [home.device.deviceId]);
  expect(changes(office)).toEqual({ items: [
    { id: 3, kind: 'autoBackupLocation', deviceId: home.device.deviceId, deviceName: 'Home', changedAt: s.clock() },
  ] });
});

it('records the automatic backup computer changed from the cloud settings as well', async () => {
  const s = server(), router = new MethodRouter();
  await key(s.store);
  registerManagementSettings(router, s.store, 4, 8 * 1024 ** 3);
  const context = (name: string) => ({
    device: registerDevice(s.store, { name, publicKey: name, type: 'desktop', appVersion: '1', protocolVersion: 1 }),
    session: { presence: { allowRemoteControl: false } },
  }) as unknown as MethodContext;
  const office = context('Office'), home = context('Home');
  s.clock.advance(1);
  router.get('settings.patch')!({ autoBackup: true, clientRequestId: crypto.randomUUID() }, office);
  expect(unseenBackupChanges(s.store, home.device.deviceId)).toEqual([
    { id: 1, kind: 'autoBackupLocation', deviceId: office.device.deviceId, deviceName: 'Office', changedAt: s.clock() },
  ]);
  // Turning it on again on the computer it already saves to changes nothing.
  router.get('settings.patch')!({ autoBackup: true, clientRequestId: crypto.randomUUID() }, office);
  expect(unseenBackupChanges(s.store, home.device.deviceId).map(change => change.id)).toEqual([1]);
});

it('keeps the backup password, its changes and what each computer was told of through a restore and its undo', async () => {
  const source = server();
  const identity = await key(source.store);
  const target = server();
  await key(target.store, 'password of the target server');
  const device = { type: 'desktop' as const, appVersion: '1', protocolVersion: 1 };
  const elsewhere = registerDevice(source.store, { ...device, name: 'Elsewhere', publicKey: 'elsewhere' });
  recordBackupChange(source.store, 'passphrase', elsewhere.deviceId);
  const archive = await createBackup(source.store, 'manual');
  const office = registerDevice(target.store, { ...device, name: 'Office', publicKey: 'office' });
  const home = registerDevice(target.store, { ...device, name: 'Home', publicKey: 'home' });
  target.clock.advance(60_000);
  recordBackupChange(target.store, 'passphrase', office.deviceId);
  recordBackupChange(target.store, 'autoBackupLocation', office.deviceId);
  markBackupChangesSeen(target.store, home.deviceId, 1);
  const before = unseenBackupChanges(target.store, home.deviceId);
  expect(before.map(change => change.id)).toEqual([2]);
  target.store.db.prepare("INSERT INTO settings(key,value,updated_at) VALUES('lastRollback',?,1)")
    .run(JSON.stringify({ fromVersion: '1.0.0', toVersion: '1.0.1', at: 1, seq: 3 }));
  const saveTo = (store: typeof target.store, deviceId: string) => store.db.prepare(`INSERT INTO settings(key,value,updated_at) VALUES('autoBackup',?,1)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(JSON.stringify({ enabled: true, copyToDeviceId: deviceId }));
  saveTo(target.store, office.deviceId);
  const kept = (store: typeof target.store) => store.db.prepare(`SELECT key,value FROM settings
    WHERE key IN ('autoBackup','backupRecipient','backupIdentityFile','backupChanges','lastRollback') OR key GLOB 'backup:changes-seen:*' ORDER BY key`).all();
  const beforeRestore = kept(target.store);
  let current = target.store;
  const lifecycle = { stopRuns: async () => {}, restart: () => {
    current = openStore(join(target.dir, 'abu.db'), target.clock);
    const opened = current;
    cleanup.push(() => { if (opened.db.isOpen) opened.close(); });
  } };
  await restoreBackup(target.store, archive.path, identity, lifecycle);
  // The password stays the one the notices speak of, not the backup's.
  expect(kept(current)).toEqual(beforeRestore);
  expect(unseenBackupChanges(current, home.deviceId)).toEqual(before);

  // Changes after the restore stay when it is undone: nothing told is told again, and the
  // automatic backups go on to the computer that took them after the restore.
  target.clock.advance(60_000);
  await key(current, 'password set after the restore');
  recordBackupChange(current, 'passphrase', office.deviceId);
  markBackupChangesSeen(current, home.deviceId, 3);
  saveTo(current, home.deviceId);
  const beforeUndo = kept(current);
  await undoRestore(current, lifecycle);
  expect(kept(current)).toEqual(beforeUndo);
  expect(unseenBackupChanges(current, home.deviceId)).toEqual([]);
});

it('keeps the automatic backups made after a restore when it is undone, each listed and able to restore', async () => {
  const s = server();
  const identity = await key(s.store);
  const office = pc(s.store);
  setAutoBackup(s.store, office);
  const options = { timeZone: 'UTC', downloads: new TransferRegistry(s.clock), onLowSpace: () => {}, onFailed: () => {} };
  const result = join(s.dir, 'workspaces/a/result');
  mkdirSync(join(s.dir, 'workspaces/a'), { recursive: true });
  writeFileSync(result, 'first backup');
  await runAutoBackup(s.store, options);
  const [first] = listBackups(s.store);
  let current = s.store;
  const lifecycle = { stopRuns: async () => {}, restart: () => {
    current = openStore(join(s.dir, 'abu.db'), s.clock);
    const opened = current;
    cleanup.push(() => { if (opened.db.isOpen) opened.close(); });
  } };
  s.clock.advance(3_600_000);
  writeFileSync(result, 'before the restore');
  await restoreBackup(s.store, first.path, identity, lifecycle);
  // The next day's automatic backup saves the restored data.
  s.clock.advance(86_400_000);
  writeFileSync(result, 'after the restore');
  await runAutoBackup(current, options);
  const [second] = listBackups(current);
  expect(second.id).not.toBe(first.id);

  await undoRestore(current, lifecycle);
  expect(readFileSync(result, 'utf8')).toBe('before the restore');
  const router = new MethodRouter();
  registerBackupSettings(router, current);
  const listed = (backup: typeof first) => ({ id: backup.id, createdAt: backup.createdAt, sequence: backup.sequence, size: backup.size, sha256: backup.sha256 });
  expect(router.get('backup.list')!({}, { device: getDevice(current, office)! } as MethodContext)).toEqual({ items: [listed(second), listed(first)] });
  // The day's automatic backup is made: no second one that day.
  await runAutoBackup(current, options);
  expect(listBackups(current).map(backup => backup.id)).toEqual([second.id, first.id]);
  await restoreBackup(current, second.path, identity, lifecycle);
  expect(readFileSync(result, 'utf8')).toBe('after the restore');
});

it('gives a new server with no backup password the backup\'s one, so it goes on backing up, also when the restore is undone', async () => {
  const source = server();
  const identity = await key(source.store);
  const archive = await createBackup(source.store, 'manual');
  const password = () => ({ recipient: getSetting(current, 'backupRecipient'), identityFile: getSetting(current, 'backupIdentityFile') });
  const target = server();
  let current = target.store;
  const lifecycle = { stopRuns: async () => {}, restart: () => {
    current = openStore(join(target.dir, 'abu.db'), target.clock);
    const opened = current;
    cleanup.push(() => { if (opened.db.isOpen) opened.close(); });
  } };
  const backupPassword = { recipient: getSetting(source.store, 'backupRecipient'), identityFile: getSetting(source.store, 'backupIdentityFile') };
  expect(password()).toEqual({ recipient: undefined, identityFile: undefined });
  await restoreBackup(target.store, archive.path, identity, lifecycle);
  expect(password()).toEqual(backupPassword);
  // The next backup of the new server opens with the same password.
  const next = await createBackup(current, 'manual');
  await expect(verifyBackup(next.path, identity, join(target.dir, 'checked'))).resolves.toBeDefined();
  target.clock.advance(60_000);
  await undoRestore(current, lifecycle);
  expect(password()).toEqual(backupPassword);
});

it('tells a computer the changes and the rollbacks after it paired by their numbers, also when the server clock went back', () => {
  const s = server();
  const device = { type: 'desktop' as const, appVersion: '1', protocolVersion: 1 };
  const office = registerDevice(s.store, { ...device, name: 'Office', publicKey: 'office' });
  const home = registerDevice(s.store, { ...device, name: 'Home', publicKey: 'home' });
  const kept = () => (JSON.parse(getSetting(s.store, 'backupChanges')!) as { changes: { id: number }[] }).changes.map(change => change.id);
  // The server's clock is set back an hour, before the computers paired.
  s.clock.advance(-3_600_000);
  recordBackupChange(s.store, 'passphrase', office.deviceId);
  expect(unseenBackupChanges(s.store, home.deviceId).map(change => change.id)).toEqual([1]);
  expect(kept()).toEqual([1]);
  // A computer paired after the change, with the clock set ahead again, is told nothing of it.
  s.clock.advance(7_200_000);
  s.store.db.prepare("INSERT INTO settings(key,value,updated_at) VALUES('lastRollback',?,1)")
    .run(JSON.stringify({ fromVersion: '1.0.0', toVersion: '1.0.1', at: s.clock() + 86_400_000, seq: 3 }));
  const later = registerDevice(s.store, { ...device, name: 'Later', publicKey: 'later' });
  expect(unseenBackupChanges(s.store, later.deviceId)).toEqual([]);
  // It lived through no rollback up to the latest when it paired, whatever time that one carries.
  expect([office, home, later].map(paired => getDevice(s.store, paired.deviceId)!.rollbackAtPairing)).toEqual([0, 0, 3]);
});

it('keeps the 50 latest backup setting changes and first drops the ones every paired computer was told of', () => {
  const s = server();
  const device = { type: 'desktop' as const, appVersion: '1', protocolVersion: 1 };
  const office = registerDevice(s.store, { ...device, name: 'Office', publicKey: 'office' });
  const home = registerDevice(s.store, { ...device, name: 'Home', publicKey: 'home' });
  registerDevice(s.store, { ...device, type: 'mobile', name: 'Phone', publicKey: 'phone' });
  const ids = () => (JSON.parse(getSetting(s.store, 'backupChanges')!) as { changes: { id: number }[] }).changes.map(change => change.id);
  s.clock.advance(1);
  for (let i = 0; i < 3; i++) recordBackupChange(s.store, 'passphrase', office.deviceId);
  // The computer that made them and a phone are told nothing: once Home has seen them, no paired computer needs them.
  markBackupChangesSeen(s.store, home.deviceId, 2);
  expect(ids()).toEqual([3]);
  // A computer paired later needs no change made before it paired.
  s.clock.advance(1);
  const later = registerDevice(s.store, { ...device, name: 'Later', publicKey: 'later' });
  markBackupChangesSeen(s.store, home.deviceId, 3);
  expect(ids()).toEqual([]);
  // Changes not yet seen are kept, 50 at most, the latest ones; ids go on from the dropped ones.
  for (let i = 0; i < 60; i++) recordBackupChange(s.store, 'autoBackupLocation', home.deviceId);
  expect(ids()).toEqual(Array.from({ length: 50 }, (_, i) => i + 14));
  expect(unseenBackupChanges(s.store, later.deviceId).map(change => change.id)).toEqual(ids());
  expect(unseenBackupChanges(s.store, office.deviceId)).toHaveLength(50);
});

it.each([1, 2])('identifies the conversation when workspace read %i fails during estimation or capture', async read => {
  const s = server();
  await key(s.store);
  s.store.db.exec("INSERT INTO conversations(id,title,location,status,workspace_id,created_at,updated_at) VALUES('chat','','cloud','finished','folder',0,0)");
  const path = join(s.dir, 'workspaces/folder/private');
  mkdirSync(path, { recursive: true });
  fault.directory = path;
  fault.code = 'EPERM';
  fault.readsUntilFailure = read;
  try { await expect(createBackup(s.store, 'manual')).rejects.toThrow(/chat/); }
  finally {
    fault.directory = '';
    fault.code = 'EACCES';
  }
});

// Review F5: a task closes a folder again after envctl opened it to the server account.
it.each([1, 2])('refuses with a retryable conflict when a task folder is closed to the server account on read %i', async read => {
  const s = server();
  await key(s.store);
  s.store.db.exec("INSERT INTO conversations(id,title,location,status,workspace_id,created_at,updated_at) VALUES('chat','','cloud','finished','folder',0,0)");
  const path = join(s.dir, 'workspaces/folder/private');
  mkdirSync(path, { recursive: true });
  fault.directory = path;
  fault.readsUntilFailure = read;
  try {
    const refused = createBackup(s.store, 'manual');
    await expect(refused).rejects.toMatchObject({ code: RpcErrorCode.requestConflict, message: '任务正在修改文件夹，请稍后重试' });
    // A request that meets it saves no answer: sent again, it makes the backup.
    await expect(refused).rejects.toBeInstanceOf(RetryableRpcFailure);
  } finally { fault.directory = ''; }
});

// Review F4: outside task folders only an entry that is really gone is skipped.
it.each([
  ['conversations/c/dangling', 'missing'], ['conversations/c/loop', 'loop'], ['home/.abu/dangling', 'missing'],
])('fails a backup over the link %s that points nowhere and names it', async (path, target) => {
  const s = server();
  await key(s.store);
  mkdirSync(join(s.dir, path, '..'), { recursive: true });
  symlinkSync(target, join(s.dir, path));
  await expect(createBackup(s.store, 'manual')).rejects.toThrow(path);
});

it.each([1, 2])('skips files a task removes after listing %i and restores the rest', async read => {
  const s = server();
  const identity = await key(s.store);
  const path = join(s.dir, 'workspaces/folder');
  mkdirSync(join(path, 'removed-folder'), { recursive: true });
  writeFileSync(join(path, 'removed-folder/temporary'), 'gone');
  writeFileSync(join(path, 'removed-file'), 'gone');
  writeFileSync(join(path, 'kept'), 'result');
  fault.vanishing = realpathSync.native(path);
  fault.readsUntilVanish = read;
  let archive;
  try { archive = await createBackup(s.store, 'manual'); }
  finally { fault.vanishing = ''; }
  const target = server();
  await restoreBackup(target.store, archive.path, identity, { stopRuns: async () => {}, restart: () => {} });
  expect(readdirSync(join(target.dir, 'workspaces/folder'))).toEqual(['kept']);
  expect(readFileSync(join(target.dir, 'workspaces/folder/kept'), 'utf8')).toBe('result');
});

it('saves task folder links as their text and lists FIFOs as skipped, then restores the same links', async () => {
  const s = server();
  const identity = await key(s.store);
  const folder = join(s.dir, 'workspaces/folder');
  const links = {
    '.venv/bin/python': '/usr/bin/python3',
    '.venv/bin/python3': 'python',
    latest: 'document',
    alias: 'latest',
    outside: '../../secrets/master.key',
  };
  mkdirSync(join(folder, '.venv/bin'), { recursive: true });
  for (const [name, target] of Object.entries(links)) symlinkSync(target, join(folder, name));
  expect(spawnSync('mkfifo', [join(folder, 'pipe')]).status).toBe(0);
  mkdirSync(join(s.dir, 'cloud-folders/shared'), { recursive: true });
  expect(spawnSync('mkfifo', [join(s.dir, 'cloud-folders/shared/pipe')]).status).toBe(0);
  const archive = await createBackup(s.store, 'manual');
  const checked = await verifyBackup(archive.path, identity, join(s.dir, 'checked'));
  expect(checked.manifest.skipped).toEqual([
    { path: 'workspaces/folder/pipe', type: 'FIFO' }, { path: 'cloud-folders/shared/pipe', type: 'FIFO' },
  ]);
  expect(checked.manifest.members.filter(m => m.type === 'SymbolicLink').map(m => [m.path, m.link])).toEqual(
    Object.entries(links).map(([name, text]) => ['workspaces/folder/' + name, text]).sort(([a], [b]) => a < b ? -1 : 1));
  const target = server();
  await restoreBackup(target.store, archive.path, identity, { stopRuns: async () => {}, restart: () => {} });
  const restored = join(target.dir, 'workspaces/folder');
  for (const [name, text] of Object.entries(links)) expect(readlinkSync(join(restored, name)), name).toBe(text);
  expect(lstatSync(join(restored, 'pipe'), { throwIfNoEntry: false })).toBeUndefined();
  expect(lstatSync(join(target.dir, 'cloud-folders/shared/pipe'), { throwIfNoEntry: false })).toBeUndefined();
});

it('skips a link a task replaces with a directory after the backup saw the link', async () => {
  const s = server();
  const identity = await key(s.store);
  const folder = join(s.dir, 'workspaces/folder');
  mkdirSync(folder, { recursive: true });
  symlinkSync('document', join(folder, 'swapped'));
  writeFileSync(join(folder, 'kept'), 'result');
  fault.relinked = 'swapped';
  let archive;
  try { archive = await createBackup(s.store, 'manual'); }
  finally { fault.relinked = ''; }
  const checked = await verifyBackup(archive.path, identity, join(s.dir, 'checked'));
  expect(checked.manifest.members.map(m => m.path).filter(path => path.startsWith('workspaces/'))).toEqual(['workspaces/folder', 'workspaces/folder/kept']);
});

// The walk reaches entries through the directory it holds open (/proc/self/fd), which only Linux offers.
it.runIf(process.platform === 'linux')('backs up a task folder whose directory a task keeps swapping for a link, and saves nothing outside it', async () => {
  const s = server();
  const identity = await key(s.store);
  const outside = join(s.dir, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'f'), 'OUTSIDE-MARKER');
  const workspace = join(s.dir, 'workspaces/task');
  mkdirSync(workspace, { recursive: true });
  const churn = spawn(process.execPath, ['-e', `
    const { mkdirSync, renameSync, symlinkSync, writeFileSync } = require('node:fs');
    const [workspace, outside] = process.argv.slice(1);
    const real = workspace + '/d', parked = workspace + '/d.real', link = workspace + '/d.link';
    mkdirSync(real);
    writeFileSync(real + '/f', 'task file');
    process.send('ready');
    for (;;) {
      symlinkSync(outside, link);
      renameSync(real, parked);
      renameSync(link, real);
      renameSync(real, link);
      renameSync(parked, real);
      renameSync(link, workspace + '/d.old');
    }`, workspace, outside], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  function marked(directory: string): string[] {
    return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) return marked(path);
      return entry.isFile() && readFileSync(path, 'utf8').includes('OUTSIDE-MARKER') ? [path] : [];
    });
  }
  try {
    await once(churn, 'message');
    for (let round = 0; round < 20; round++) {
      const archive = await createBackup(s.store, 'manual');
      const staging = join(s.dir, 'checked-' + round);
      await verifyBackup(archive.path, identity, staging);
      expect(marked(join(staging, 'workspaces'))).toEqual([]);
      removeManualBackup(s.store, archive.id);
    }
  } finally { churn.kill(); }
}, 120_000);

it('gives restored task and cloud folders the abu group with read and write for the group', async () => {
  const source = server();
  const identity = await key(source.store);
  for (const root of ['workspaces/folder', 'cloud-folders/shared']) {
    mkdirSync(join(source.dir, root, 'private/deeper'), { recursive: true });
    chmodSync(join(source.dir, root, 'private'), 0o700);
    writeFileSync(join(source.dir, root, 'private/data'), 'data', { mode: 0o600 });
    writeFileSync(join(source.dir, root, 'private/run.sh'), '#!/bin/sh\n', { mode: 0o700 });
  }
  const archive = await createBackup(source.store, 'manual');
  const target = server();
  let store = target.store;
  const lifecycle = { stopRuns: async () => {}, restart: () => {
    store = openStore(join(target.dir, 'abu.db'), target.clock);
    const opened = store;
    cleanup.push(() => { if (opened.db.isOpen) opened.close(); });
  } };
  const modes = () => Object.fromEntries(['workspaces/folder', 'cloud-folders/shared'].flatMap(root =>
    ['', '/private', '/private/deeper', '/private/data', '/private/run.sh'].map(path => {
      const stat = lstatSync(join(target.dir, root + path));
      return [root + path, [(stat.mode & 0o7777).toString(8), stat.gid]];
    })));
  const expected = Object.fromEntries(['workspaces/folder', 'cloud-folders/shared'].flatMap(root => [
    [root, ['2770', process.getgid!()]], [root + '/private', ['2770', process.getgid!()]], [root + '/private/deeper', ['2770', process.getgid!()]],
    [root + '/private/data', ['660', process.getgid!()]], [root + '/private/run.sh', ['770', process.getgid!()]],
  ]));
  await restoreBackup(store, archive.path, identity, lifecycle);
  expect(modes()).toEqual(expected);
  await undoRestore(store, lifecycle);
  for (const root of ['workspaces/folder', 'cloud-folders/shared']) expect(existsSync(join(target.dir, root))).toBe(false);
  await restoreBackup(store, archive.path, identity, lifecycle);
  writeFileSync(join(target.dir, 'workspaces/folder/private/data'), 'changed');
  await restoreBackup(store, archive.path, identity, lifecycle);
  await undoRestore(store, lifecycle);
  expect(readFileSync(join(target.dir, 'workspaces/folder/private/data'), 'utf8')).toBe('changed');
  expect(modes()).toEqual(expected);
});

it('hands every restored task and cloud folder to the task account once the data is in place, before the server starts again', async () => {
  const source = server();
  const identity = await key(source.store);
  for (const root of ['workspaces/folder', 'cloud-folders/shared']) {
    mkdirSync(join(source.dir, root), { recursive: true });
    writeFileSync(join(source.dir, root, 'result'), 'restored ' + root);
  }
  const archive = await createBackup(source.store, 'manual');
  const target = server();
  mkdirSync(join(target.dir, 'workspaces/current'), { recursive: true });
  writeFileSync(join(target.dir, 'workspaces/current/result'), 'current');
  let store = target.store;
  const events: string[] = [];
  const lifecycle = { stopRuns: async () => {}, restart: () => {
    events.push('restart');
    store = openStore(join(target.dir, 'abu.db'), target.clock);
    const opened = store;
    cleanup.push(() => { if (opened.db.isOpen) opened.close(); });
  } };
  setRestoredFolderOwner(async (dataDir, root, id) => {
    events.push(root + '/' + id + ': ' + readFileSync(join(dataDir, root, id, 'result'), 'utf8'));
  });
  cleanup.push(() => setRestoredFolderOwner(undefined));
  await restoreBackup(store, archive.path, identity, lifecycle);
  expect(events).toEqual(['workspaces/folder: restored workspaces/folder', 'cloud-folders/shared: restored cloud-folders/shared', 'restart']);
  events.length = 0;
  await undoRestore(store, lifecycle);
  expect(events).toEqual(['workspaces/current: current', 'restart']);
  // A folder envctl cannot hand over fails the restore, and the data from before stays.
  setRestoredFolderOwner(async () => { throw new EnvctlFailure('Operation not permitted (os error 1)', false); });
  events.length = 0;
  await expect(restoreBackup(store, archive.path, identity, lifecycle)).rejects.toThrow('Operation not permitted');
  expect(events).toEqual(['restart']);
  expect(readFileSync(join(target.dir, 'workspaces/current/result'), 'utf8')).toBe('current');
  expect(existsSync(join(target.dir, 'workspaces/folder'))).toBe(false);
});

it.runIf(process.platform !== 'win32')('hands restored entries of the server account to the task account itself where it runs as root', async () => {
  const dir = testDir();
  cleanup.push(dir.remove);
  const folder = join(dir.path, 'workspaces/folder');
  mkdirSync(join(folder, 'nested'), { recursive: true });
  chmodSync(folder, 0o2770);
  chmodSync(join(folder, 'nested'), 0o2770);
  writeFileSync(join(folder, 'nested/run.sh'), '#!/bin/sh\n');
  chmodSync(join(folder, 'nested/run.sh'), 0o770);
  symlinkSync('nested/run.sh', join(folder, 'link'));
  const groups = spawnSync('id', ['-G'], { encoding: 'utf8' }).stdout.trim().split(' ').map(Number);
  const second = groups.find(gid => gid !== statSync(folder).gid);
  if (process.getuid!() !== 0 && second === undefined) throw new Error('This test needs the account to belong to a second group');
  const group = process.getuid!() === 0 ? 4242 : second!;
  const linkGroup = lstatSync(join(folder, 'link')).gid;
  handRestoredFolder(folder, process.getuid!() + 1, process.getuid!(), group);
  expect(statSync(folder).gid).not.toBe(group);
  handRestoredFolder(folder, process.getuid!(), process.getuid!(), group);
  for (const [path, mode] of [['', 0o2770], ['nested', 0o2770], ['nested/run.sh', 0o770]] as const) {
    const stat = lstatSync(join(folder, path));
    expect([stat.mode & 0o7777, stat.uid, stat.gid], path).toEqual([mode, process.getuid!(), group]);
  }
  expect(lstatSync(join(folder, 'link')).gid).toBe(linkGroup);
});

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'gets access to every task and cloud folder from envctl before it measures, packs or replaces them, and refuses with a retryable error while a task changes one',
  async () => {
    const source = server();
    const identity = await key(source.store);
    const target = server();
    cleanup.push(() => {
      for (const dir of [source.dir, target.dir]) {
        for (const root of ['workspaces/a', 'workspaces/b', 'cloud-folders/shared']) {
          if (existsSync(join(dir, root, 'private'))) chmodSync(join(dir, root, 'private'), 0o700);
        }
      }
    });
    // envctl gives the daemon what the task account has; here the folders are the daemon's own,
    // closed even to it, and the stand-in opens them.
    const close = (dir: string) => {
      for (const root of ['workspaces/a', 'workspaces/b', 'cloud-folders/shared']) {
        mkdirSync(join(dir, root, 'private'), { recursive: true });
        writeFileSync(join(dir, root, 'private/data'), root);
        chmodSync(join(dir, root, 'private'), 0o000);
      }
    };
    const granted: string[] = [];
    setTaskFolderGrant(async (dataDir, root, id) => {
      granted.push(root + '/' + id);
      chmodSync(join(dataDir, root, id, 'private'), 0o700);
    });
    cleanup.push(() => setTaskFolderGrant(undefined));
    close(source.dir);
    const archive = await createBackup(source.store, 'manual');
    expect(granted.sort()).toEqual(['cloud-folders/shared', 'workspaces/a', 'workspaces/b']);
    close(target.dir);
    granted.length = 0;
    let store = target.store;
    const lifecycle = { stopRuns: async () => { close(target.dir); }, restart: () => {
      store = openStore(join(target.dir, 'abu.db'), target.clock);
      const opened = store;
      cleanup.push(() => { if (opened.db.isOpen) opened.close(); });
    } };
    await restoreBackup(store, archive.path, identity, lifecycle);
    // Once to measure the current data, and again after the runs stopped, before it is packed and replaced.
    expect(granted.sort()).toEqual(['cloud-folders/shared', 'cloud-folders/shared', 'workspaces/a', 'workspaces/a', 'workspaces/b', 'workspaces/b']);
    expect(readFileSync(join(target.dir, 'workspaces/a/private/data'), 'utf8')).toBe('workspaces/a');
    close(target.dir);
    await undoRestore(store, lifecycle);
    expect(readFileSync(join(target.dir, 'cloud-folders/shared/private/data'), 'utf8')).toBe('cloud-folders/shared');
    await key(store);
    setTaskFolderGrant(async () => { throw new EnvctlFailure('Not a directory (os error 20)', true); });
    await expect(createBackup(store, 'manual')).rejects.toMatchObject({ code: RpcErrorCode.conversationBusy });
    setTaskFolderGrant(async () => { throw new EnvctlFailure('Permission denied (os error 13)', false); });
    await expect(createBackup(store, 'manual')).rejects.toThrow('Permission denied');
  });

it('checks the recorded archive digest before stopping any runs', async () => {
  const s = server(), identity = await key(s.store);
  const archive = await createBackup(s.store, 'manual');
  s.store.db.prepare('UPDATE backups SET file_sha256=? WHERE id=?').run('0'.repeat(64), archive.id);
  const lifecycle = { stopRuns: vi.fn(async () => {}), restart: vi.fn() };
  await expect(restoreBackup(s.store, archive.path, identity, lifecycle)).rejects.toThrow(/SHA-256/);
  expect(lifecycle.stopRuns).not.toHaveBeenCalled();
});

it('keeps seven automatic archives, retries space once and leaves unrelated files and manual archives alone', async () => {
  const s = server();
  await key(s.store);
  const manual = await createBackup(s.store, 'manual');
  setAutoBackup(s.store, pc(s.store));
  const lows: number[] = [];
  const options = { timeZone: 'UTC', downloads: new TransferRegistry(s.clock), onLowSpace: (bytes: number) => lows.push(bytes), onFailed: () => {} };
  for (let i = 0; i < 8; i++) {
    await runAutoBackup(s.store, options);
    await runAutoBackup(s.store, options);
    s.clock.advance(86_400_000);
  }
  expect(listBackups(s.store)).toHaveLength(7);
  const last = listBackups(s.store)[0];
  const other = join(s.dir, 'backups/auto/user-file');
  writeFileSync(other, 'user');
  await runAutoBackup(s.store, { ...options, availableBytes: () => 0 });
  await runAutoBackup(s.store, { ...options, availableBytes: () => 0 });
  expect(lows).toEqual([0]);
  expect(listBackups(s.store)).toHaveLength(6);
  expect(listBackups(s.store)[0]).toEqual(last);
  expect(readFileSync(other, 'utf8')).toBe('user');
  expect(existsSync(manual.path)).toBe(true);
});

it('keeps an automatic archive a download was offered for past the seventh and through low space, and removes it after the offer ended', async () => {
  const s = server();
  await key(s.store);
  setAutoBackup(s.store, pc(s.store));
  const downloads = new TransferRegistry(s.clock);
  const lows: number[] = [];
  const options = { timeZone: 'UTC', downloads, onLowSpace: (bytes: number) => lows.push(bytes), onFailed: () => {} };
  for (let i = 0; i < 7; i++) {
    await runAutoBackup(s.store, options);
    s.clock.advance(86_400_000);
  }
  const oldest = listBackups(s.store)[6];
  downloads.offerStoredDownload('pc', 'backup', oldest.id, async () => { throw new Error('not read'); });
  // The eighth backup leaves the oldest one, whose download the computer may still open.
  await runAutoBackup(s.store, options);
  expect(listBackups(s.store)).toHaveLength(8);
  expect(existsSync(oldest.path)).toBe(true);
  pruneAutoBackups(s.store, downloads);
  expect(existsSync(oldest.path)).toBe(true);
  // A later round of maintenance removes it once the offer ended.
  s.clock.advance(TRANSFER_TTL_MS);
  pruneAutoBackups(s.store, downloads);
  expect(existsSync(oldest.path)).toBe(false);
  expect(listBackups(s.store)).toHaveLength(7);

  // The next day, short of space, the oldest archive no download holds makes room.
  s.clock.advance(86_400_000);
  const held = listBackups(s.store)[6];
  const next = listBackups(s.store)[5];
  downloads.offerStoredDownload('pc', 'backup', held.id, async () => { throw new Error('not read'); });
  await runAutoBackup(s.store, { ...options, availableBytes: () => 0 });
  expect(lows).toEqual([0]);
  expect(existsSync(held.path)).toBe(true);
  expect(existsSync(next.path)).toBe(false);
  expect(listBackups(s.store).map(backup => backup.id)).toContain(held.id);
});

it('removes a manual backup the computer never saved a day after its archive was finished, once no download of it is open', async () => {
  const s = server();
  await key(s.store);
  const transfers = new TransferRegistry(s.clock);
  const manual = await createBackup(s.store, 'manual');
  const auto = await createBackup(s.store, 'auto');
  // The archive took an hour to make: the day counts from when it was finished.
  s.store.db.prepare('UPDATE backups SET created_at=created_at-3600000 WHERE id=?').run(manual.id);
  s.clock.advance(24 * 3_600_000 - 1);
  // Made more than a day ago, finished less than a day ago, and no download holds it.
  pruneManualBackups(s.store, transfers);
  expect(existsSync(manual.path)).toBe(true);
  transfers.offerStoredDownload('pc', 'backup', manual.id, async () => { throw new Error('not read'); });
  s.clock.advance(1);
  // A download offered just before the day ended is still open.
  pruneManualBackups(s.store, transfers);
  expect(existsSync(manual.path)).toBe(true);
  s.clock.advance(TRANSFER_TTL_MS);
  pruneManualBackups(s.store, transfers);
  expect(existsSync(manual.path)).toBe(false);
  expect(s.store.db.prepare("SELECT id FROM backups WHERE kind='manual'").all()).toEqual([]);
  expect(s.store.db.prepare("SELECT bytes FROM storage_usage WHERE scope='backup' AND scope_id='staging'").get()?.bytes).toBe(0);
  expect(existsSync(auto.path)).toBe(true);
});

it('numbers a backup made after the clock went back and the only older one was removed above that one, with the time the clock read', async () => {
  const s = server();
  await key(s.store);
  setAutoBackup(s.store, pc(s.store));
  const options = { timeZone: 'UTC', downloads: new TransferRegistry(s.clock), onLowSpace: () => {}, onFailed: () => {} };
  await runAutoBackup(s.store, options);
  const [copied] = listBackups(s.store);
  // The clock is set back by a week; the backup needs the space of the only one there.
  s.clock.advance(-7 * 86_400_000);
  let removed = false;
  await runAutoBackup(s.store, { ...options, availableBytes: () => {
    removed ||= !existsSync(copied.path);
    return removed ? Number.MAX_SAFE_INTEGER : 0;
  } });
  const [made] = listBackups(s.store);
  expect(made.id).not.toBe(copied.id);
  expect(made.createdAt).toBe(s.clock());
  expect(made.sequence).toBeGreaterThan(copied.sequence);
});

it('keeps the backup made after the server clock went back as the newest one, and drops the oldest', async () => {
  const s = server();
  await key(s.store);
  setAutoBackup(s.store, pc(s.store));
  const options = { timeZone: 'UTC', downloads: new TransferRegistry(s.clock), onLowSpace: () => {}, onFailed: () => {} };
  for (let i = 0; i < 7; i++) {
    await runAutoBackup(s.store, options);
    s.clock.advance(86_400_000);
  }
  const before = listBackups(s.store);
  expect(before).toHaveLength(7);
  // The clock is set back by ten days, to the day before the first backup.
  s.clock.advance(-10 * 86_400_000);
  await runAutoBackup(s.store, options);
  const after = listBackups(s.store);
  expect(after).toHaveLength(7);
  expect(before.map(backup => backup.id)).not.toContain(after[0].id);
  expect(after[0].createdAt).toBe(s.clock());
  expect(after[0].createdAt).toBeLessThan(before[6].createdAt);
  expect(after[0].sequence).toBeGreaterThan(before[0].sequence);
  expect(existsSync(after[0].path)).toBe(true);
  expect(after.slice(1)).toEqual(before.slice(0, 6));
  expect(existsSync(before[6].path)).toBe(false);
});

// Root reads a file of mode 0o000, so these failures need another account.
it.runIf(process.getuid?.() !== 0)('retries a failed automatic backup an hour later and records the day only once a backup is written', async () => {
  const s = server();
  await key(s.store);
  setAutoBackup(s.store, pc(s.store));
  const locked = join(s.dir, 'workspaces/one/locked');
  mkdirSync(join(s.dir, 'workspaces/one'), { recursive: true });
  writeFileSync(locked, 'x', { mode: 0o000 });
  cleanup.push(() => chmodSync(locked, 0o600));
  const failed = vi.fn();
  const options = { timeZone: 'UTC', downloads: new TransferRegistry(s.clock), onLowSpace: () => {}, onFailed: failed };
  await expect(runAutoBackup(s.store, options)).rejects.toThrow('任务正在修改文件夹，请稍后重试');
  s.clock.advance(1_800_000);
  await runAutoBackup(s.store, options);
  chmodSync(locked, 0o600);
  await runAutoBackup(s.store, options);
  expect(listBackups(s.store)).toHaveLength(0);
  s.clock.advance(1_800_000);
  await runAutoBackup(s.store, options);
  expect(listBackups(s.store)).toHaveLength(1);
  s.clock.advance(3_600_000);
  await runAutoBackup(s.store, options);
  expect(listBackups(s.store)).toHaveLength(1);
  s.clock.advance(86_400_000);
  await runAutoBackup(s.store, options);
  expect(listBackups(s.store)).toHaveLength(2);
  expect(failed).not.toHaveBeenCalled();
});

it.runIf(process.getuid?.() !== 0)('stops after the third failed automatic backup of a day and tells the computer once', async () => {
  const s = server();
  await key(s.store);
  setAutoBackup(s.store, pc(s.store));
  const locked = join(s.dir, 'workspaces/one/locked');
  mkdirSync(join(s.dir, 'workspaces/one'), { recursive: true });
  writeFileSync(locked, 'x', { mode: 0o000 });
  cleanup.push(() => chmodSync(locked, 0o600));
  const failed = vi.fn();
  const options = { timeZone: 'UTC', downloads: new TransferRegistry(s.clock), onLowSpace: () => {}, onFailed: failed };
  for (let attempt = 1; attempt <= 3; attempt++) {
    await expect(runAutoBackup(s.store, options)).rejects.toThrow('任务正在修改文件夹，请稍后重试');
    expect(failed).toHaveBeenCalledTimes(attempt === 3 ? 1 : 0);
    s.clock.advance(3_600_000);
  }
  chmodSync(locked, 0o600);
  await runAutoBackup(s.store, options);
  expect(listBackups(s.store)).toHaveLength(0);
  s.clock.advance(86_400_000 - 3 * 3_600_000);
  await runAutoBackup(s.store, options);
  expect(listBackups(s.store)).toHaveLength(1);
  expect(failed).toHaveBeenCalledTimes(1);
});

it('keeps old and new password envelopes independent after a password change', async () => {
  const s = server();
  for (const password of ['first passphrase', 'second passphrase']) {
    const identity = await key(s.store, password);
    const archive = await createBackup(s.store, 'manual');
    const dir = testDir();
    cleanup.push(dir.remove);
    await tar.x({ file: archive.path, cwd: dir.path }, ['identity.age']);
    const decrypt = new Decrypter();
    decrypt.addPassphrase(password);
    expect(await decrypt.decrypt(readFileSync(join(dir.path, 'identity.age')), 'text')).toBe(identity);
    const wrong = new Decrypter();
    wrong.addPassphrase('wrong');
    await expect(wrong.decrypt(readFileSync(join(dir.path, 'identity.age')), 'text')).rejects.toThrow();
  }
});

it('records final archive bytes after a concurrent disk scan and removes a backup from an older usage database', async () => {
  const s = server();
  await key(s.store);
  const dir = join(s.dir, 'backups/staging');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'another-file'), 'hello');
  const creating = createBackup(s.store, 'manual');
  const scanning = storageUsage(s.store, localSpaceMeter(s.dir));
  const file = await creating;
  await scanning;
  const usage = () => s.store.db.prepare("SELECT bytes FROM storage_usage WHERE scope='backup' AND scope_id='staging'").get()?.bytes;
  const allocated = (...paths: string[]) => paths.reduce((sum, path) => sum + lstatSync(path).blocks * 512, 0);
  expect(usage()).toBe(allocated(dir, file.path, join(dir, 'another-file')));
  s.store.db.exec("DELETE FROM storage_usage WHERE scope='backup'");
  removeManualBackup(s.store, file.id);
  expect(usage()).toBe(allocated(dir, join(dir, 'another-file')));
  expect(readFileSync(join(dir, 'another-file'), 'utf8')).toBe('hello');
});

it('verifies a backup made while a second process appends messages and rewrites a workspace file', async () => {
  const s = server();
  const identity = await key(s.store);
  const conversations = join(s.dir, 'conversations/c');
  const workspace = join(s.dir, 'workspaces/w');
  mkdirSync(conversations, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  const writer = spawn(process.execPath, ['--input-type=module', '-e', [
    "import { appendFileSync, writeFileSync } from 'node:fs';",
    "let i = 0; function write() { appendFileSync(process.argv[1], JSON.stringify({i}) + '\\n');",
    "writeFileSync(process.argv[2], Buffer.alloc(65536, i % 128));",
    "if (i++ === 0) process.send('ready'); setImmediate(write); } write();",
  ].join('\n'), join(conversations, 'messages.jsonl'), join(workspace, 'result')], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  try {
    await once(writer, 'message');
    const archive = await createBackup(s.store, 'manual');
    const staging = join(s.dir, 'verified');
    await verifyBackup(archive.path, identity, staging);
    const lines = readFileSync(join(staging, 'conversations/c/messages.jsonl'), 'utf8');
    expect(lines.endsWith('\n')).toBe(true);
    expect(lines.trimEnd().split('\n').map(line => JSON.parse(line).i)[0]).toBe(0);
    expect(existsSync(join(staging, 'workspaces/w/result'))).toBe(true);
  } finally {
    const stopped = once(writer, 'exit');
    writer.kill();
    await stopped;
  }
});

it.each(['hash', 'schema version', 'schema object', 'integrity_check', 'link resolution'])('refuses an authenticated archive with a failed %s check before changing current data', async fault => {
  const s = server(), identity = await key(s.store);
  if (fault === 'link resolution') {
    const conversation = join(s.dir, 'conversations/c');
    mkdirSync(conversation, { recursive: true });
    writeFileSync(join(conversation, 'doc'), 'complete');
    symlinkSync('doc', join(conversation, 'latest'));
    symlinkSync('latest', join(conversation, 'alias'));
  }
  const original = await createBackup(s.store, 'manual');
  const outer = testDir(), inner = testDir();
  cleanup.push(outer.remove, inner.remove);
  await tar.x({ file: original.path, cwd: outer.path });
  const decrypt = new Decrypter();
  decrypt.addIdentity(identity);
  const tgz = join(outer.path, 'payload.tar.gz');
  writeFileSync(tgz, await decrypt.decrypt(readFileSync(join(outer.path, 'payload.age'))));
  await tar.x({ file: tgz, cwd: inner.path });
  const mpath = join(inner.path, 'manifest.json');
  const manifest: Manifest = JSON.parse(readFileSync(mpath, 'utf8'));
  if (fault === 'link resolution') {
    const member = manifest.members.find(m => m.path === 'conversations/c/latest')!;
    member.link = 'new';
    member.sha256 = createHash('sha256').update('new').digest('hex');
    unlinkSync(join(inner.path, member.path));
    symlinkSync('new', join(inner.path, member.path));
  }
  if (fault === 'schema version') manifest.schemaVersion++;
  const dbEntry = manifest.members.find(m => m.path === 'abu.db')!;
  if (fault === 'hash') dbEntry.sha256 = 'f'.repeat(64);
  if (fault === 'schema object') {
    const databasePath = join(inner.path, 'abu.db');
    const db = new DatabaseSync(databasePath);
    try {
      // The migrations' trigger name with another body.
      db.exec(`DROP TRIGGER remove_device_mirror_chunks;
        CREATE TRIGGER remove_device_mirror_chunks AFTER UPDATE OF name ON devices BEGIN DELETE FROM conversations; END`);
    } finally { db.close(); }
    dbEntry.sha256 = createHash('sha256').update(readFileSync(databasePath)).digest('hex');
    dbEntry.size = statSync(databasePath).size;
  }
  if (fault === 'integrity_check') {
    const databasePath = join(inner.path, 'abu.db');
    const db = new DatabaseSync(databasePath, { defensive: false });
    try {
      // Change the index definition while keeping the entries built from conversation_id.
      db.exec(`
        INSERT INTO runs(id,conversation_id,source,state) VALUES('run','conversation','user','finished');
        PRAGMA writable_schema=ON;
        UPDATE sqlite_schema SET sql='CREATE INDEX runs_conversation ON runs(id)' WHERE name='runs_conversation';
      `);
    } finally { db.close(); }
    const reopened = new DatabaseSync(databasePath, { readOnly: true });
    try {
      reopened.exec('PRAGMA trusted_schema=OFF');
      expect(reopened.prepare('PRAGMA integrity_check').get()?.integrity_check).toMatch(/missing from index runs_conversation/);
    } finally { reopened.close(); }
    dbEntry.sha256 = createHash('sha256').update(readFileSync(databasePath)).digest('hex');
    dbEntry.size = statSync(databasePath).size;
  }
  writeFileSync(mpath, JSON.stringify(manifest));
  await tar.c({ file: tgz, cwd: inner.path, gzip: true, noDirRecurse: true }, [...manifest.members.map(m => m.path), 'manifest.json']);
  const encrypt = new Encrypter();
  encrypt.addRecipient(await identityToRecipient(identity));
  writeFileSync(join(outer.path, 'payload.age'), await encrypt.encrypt(readFileSync(tgz)));
  const modified = join(outer.path, 'modified.abubackup');
  await tar.c({ file: modified, cwd: outer.path }, ['format.json', 'identity.age', 'payload.age']);
  const oldEpoch = getSetting(s.store, 'dataEpoch');
  const stopRuns = vi.fn(async () => {});
  const restart = vi.fn();
  const result = restoreBackup(s.store, modified, identity, { stopRuns, restart });
  await expect(result)
    .rejects.toThrow(fault === 'hash' ? /SHA-256/ : fault === 'link resolution' ? /ENOENT/ : new RegExp(fault));
  if (fault !== 'link resolution') {
    const reason = fault === 'hash' ? 'Backup archive SHA-256 mismatch'
      : fault === 'schema version' ? 'Unsupported database schema version' : 'Database integrity_check failed';
    await expect(result).rejects.toMatchObject({ reason });
  }
  expect(stopRuns).not.toHaveBeenCalled();
  expect(restart).not.toHaveBeenCalled();
  expect(getSetting(s.store, 'dataEpoch')).toBe(oldEpoch);
  expect(undoPoint(s.store)).toBeUndefined();
});

