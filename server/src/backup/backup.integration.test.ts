import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Decrypter, Encrypter, generateX25519Identity, identityToRecipient } from 'age-encryption';
import * as tar from 'tar';
import { afterEach, expect, it, vi } from 'vitest';
import { createServerIdentity } from '../store/identity';
import { createPairingCode } from '../store/pairingCodes';
import { deviceByPublicKey, registerDevice, removeDevices } from '../store/devices';
import { MethodRouter, type MethodContext } from '../link/session';
import { getSetting } from '../store/settings';
import { openStore } from '../store/store';
import { hasServiceCapabilities, manualClock, testDir } from '../testing/fixtures';
import { createBackup, listBackups, removeManualBackup, setBackupKey } from './create';
import { registerBackupSettings, runAutoBackup, setAutoBackup } from './auto';
import { localSpaceMeter, storageUsage } from '../daemon/storage';
import { checkRestoreSpace, expireUndoPoint, restoreBackup, undoRestore } from './restore';
import { undoPoint } from './undo';
import { verifyBackup } from './verify';
import type { Manifest } from './format';

const fault = vi.hoisted(() => ({ directory: '', readsUntilFailure: 0, vanishing: '', readsUntilVanish: 0 }));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, readdirSync(...args: Parameters<typeof fs.readdirSync>) {
    if (fault.directory && fs.realpathSync.native(args[0]) === fault.directory && --fault.readsUntilFailure === 0) {
      throw Object.assign(new Error('Directory unavailable'), { code: 'EACCES', path: args[0] });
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

it.each([1, 2])('identifies the conversation when workspace read %i fails during estimation or capture', async read => {
  const s = server();
  await key(s.store);
  s.store.db.exec("INSERT INTO conversations(id,title,location,status,workspace_id,created_at,updated_at) VALUES('chat','','cloud','finished','folder',0,0)");
  const path = join(s.dir, 'workspaces/folder/private');
  mkdirSync(path, { recursive: true });
  fault.directory = path;
  fault.readsUntilFailure = read;
  try { await expect(createBackup(s.store, 'manual')).rejects.toThrow(/chat/); }
  finally { fault.directory = ''; }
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

// A task closes folders to everyone but its own account. Mode 000 lets no account in through
// file permissions, the owner included, so only the service's capabilities can open them.
function closeToAll(path: string) {
  for (const child of readdirSync(path, { withFileTypes: true })) {
    if (child.isDirectory()) closeToAll(join(path, child.name));
    else chmodSync(join(path, child.name), 0o000);
  }
  chmodSync(path, 0o000);
}

it.runIf(hasServiceCapabilities())('backs up, restores over and undoes task folders closed to the server account', async () => {
  const s = server();
  const identity = await key(s.store);
  const lifecycle = { stopRuns: async () => {}, restart: () => {} };
  for (const [root, text] of [['workspaces/folder', 'result'], ['cloud-folders/shared', 'shared']]) {
    mkdirSync(join(s.dir, root, 'private'), { recursive: true });
    writeFileSync(join(s.dir, root, 'private/file'), text);
    closeToAll(join(s.dir, root, 'private'));
  }
  const archive = await createBackup(s.store, 'manual');
  writeFileSync(join(s.dir, 'workspaces/later'), 'after the backup');
  await restoreBackup(s.store, archive.path, identity, lifecycle);
  const restored = openStore(join(s.dir, 'abu.db'), s.clock);
  cleanup.push(() => { if (restored.db.isOpen) restored.close(); });
  expect(readFileSync(join(s.dir, 'workspaces/folder/private/file'), 'utf8')).toBe('result');
  expect(readFileSync(join(s.dir, 'cloud-folders/shared/private/file'), 'utf8')).toBe('shared');
  expect(existsSync(join(s.dir, 'workspaces/later'))).toBe(false);
  closeToAll(join(s.dir, 'workspaces/folder/private'));
  await undoRestore(restored, lifecycle);
  expect(readFileSync(join(s.dir, 'workspaces/later'), 'utf8')).toBe('after the backup');
  expect(readFileSync(join(s.dir, 'workspaces/folder/private/file'), 'utf8')).toBe('result');
});

it('requires a complete resolution of linked workspace files', async () => {
  const s = server();
  await key(s.store);
  const path = join(s.dir, 'workspaces/folder');
  mkdirSync(path, { recursive: true });
  symlinkSync('document', join(path, 'latest'));
  symlinkSync('latest', join(path, 'alias'));
  await expect(createBackup(s.store, 'manual')).rejects.toThrow();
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
  setAutoBackup(s.store, 'pc');
  const lows: number[] = [];
  const options = { timeZone: 'UTC', onLowSpace: (bytes: number) => lows.push(bytes), onFailed: () => {} };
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

// A file's mode refuses no reader holding the daemon's service capabilities, nor root.
const modeRefusesReader = process.getuid?.() !== 0 && !hasServiceCapabilities();

it.runIf(modeRefusesReader)('retries a failed automatic backup an hour later and records the day only once a backup is written', async () => {
  const s = server();
  await key(s.store);
  setAutoBackup(s.store, 'pc');
  const locked = join(s.dir, 'workspaces/one/locked');
  mkdirSync(join(s.dir, 'workspaces/one'), { recursive: true });
  writeFileSync(locked, 'x', { mode: 0o000 });
  cleanup.push(() => chmodSync(locked, 0o600));
  const failed = vi.fn();
  const options = { timeZone: 'UTC', onLowSpace: () => {}, onFailed: failed };
  await expect(runAutoBackup(s.store, options)).rejects.toThrow(/无法读取/);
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

it.runIf(modeRefusesReader)('stops after the third failed automatic backup of a day and tells the computer once', async () => {
  const s = server();
  await key(s.store);
  setAutoBackup(s.store, 'pc');
  const locked = join(s.dir, 'workspaces/one/locked');
  mkdirSync(join(s.dir, 'workspaces/one'), { recursive: true });
  writeFileSync(locked, 'x', { mode: 0o000 });
  cleanup.push(() => chmodSync(locked, 0o600));
  const failed = vi.fn();
  const options = { timeZone: 'UTC', onLowSpace: () => {}, onFailed: failed };
  for (let attempt = 1; attempt <= 3; attempt++) {
    await expect(runAutoBackup(s.store, options)).rejects.toThrow(/无法读取/);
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

it.each(['hash', 'schema version', 'integrity_check', 'link resolution'])('refuses an authenticated archive with a failed %s check before changing current data', async fault => {
  const s = server(), identity = await key(s.store);
  if (fault === 'link resolution') {
    const workspace = join(s.dir, 'workspaces/c');
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'doc'), 'complete');
    symlinkSync('doc', join(workspace, 'latest'));
    symlinkSync('latest', join(workspace, 'alias'));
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
    const member = manifest.members.find(m => m.path === 'workspaces/c/latest')!;
    member.link = 'new';
    member.sha256 = createHash('sha256').update('new').digest('hex');
    unlinkSync(join(inner.path, member.path));
    symlinkSync('new', join(inner.path, member.path));
  }
  if (fault === 'schema version') manifest.schemaVersion++;
  const dbEntry = manifest.members.find(m => m.path === 'abu.db')!;
  if (fault === 'hash') dbEntry.sha256 = 'f'.repeat(64);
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
  await expect(restoreBackup(s.store, modified, identity, { stopRuns, restart }))
    .rejects.toThrow(fault === 'hash' ? /SHA-256/ : fault === 'link resolution' ? /ENOENT/ : new RegExp(fault));
  expect(stopRuns).not.toHaveBeenCalled();
  expect(restart).not.toHaveBeenCalled();
  expect(getSetting(s.store, 'dataEpoch')).toBe(oldEpoch);
  expect(existsSync(join(s.dir, 'backups/undo/current.tar.gz'))).toBe(false);
});

