import { createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { createGzip, gzipSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { createServerIdentity } from '../store/identity';
import { runCommand } from '../daemon/deviceCommands';
import { RunStateStore } from '../daemon/runState';
import { environmentLimits } from '../env/driver';
import { setRestoredFolderOwner } from '../env/taskFolders';
import { createPairingCode } from '../store/pairingCodes';
import { deviceByPublicKey, registerDevice, removeDevices } from '../store/devices';
import { getSetting } from '../store/settings';
import { openStore } from '../store/store';
import { testDir, testStore } from '../testing/fixtures';
import { parseNodeContinuationSnapshot } from '../worker/hosts/nodeContinuation';
import { createPayload, removeManualBackup } from './create';
import { checkRestoreSpace, prepareRestoreDatabase, recoverRestore, undoRestore } from './restore';
import { unpackPayload } from './verify';
import { dataSize, stagingMarker } from './format';

function savedEnvironments(store: ReturnType<typeof testStore>['store']) {
  const insert = store.db.prepare("INSERT INTO runs(id,conversation_id,source,state,env_state) VALUES(?,?,'user','finished',?)");
  for (const [id, state] of [['paused', 'ready'], ['reclaimed', 'deleting'], ['running', 'creating']]) {
    store.db.prepare("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES(?,'','cloud','idle',1,1)").run(id);
    insert.run(id, id, id);
    store.db.prepare('INSERT INTO task_environments(env_id,conversation_id,options,state) VALUES(?,?,?,?)').run(id, id, JSON.stringify({
      workspace: { kind: 'empty', id }, imageKind: 'task', imageVersion: 'test', limits: environmentLimits(4 * 2 ** 30),
    }), state);
  }
}

it('accepts a payload that ends in empty blocks, and none that is cut there or has data after the first', async () => {
  const { store, dispose } = testStore();
  try {
    createServerIdentity(store);
    const scratch = mkdtempSync(join(store.dataDir, 'snapshot-'));
    const info = { originalSize: 0, manifestSha256: '' };
    const tar = await buffer(createPayload(store, scratch, true, '1', info));
    const oneBlock = tar.subarray(0, -512);
    const unpack = (bytes: Buffer) => unpackPayload(
      Readable.from([gzipSync(bytes)]), mkdtempSync(join(store.dataDir, 'verify-')), info.originalSize);
    await expect(unpack(Buffer.concat([tar, Buffer.alloc(2 ** 20)]))).resolves.toBeDefined();
    await expect(unpack(tar.subarray(0, -1024))).rejects.toThrow('Truncated tar archive');
    await expect(unpack(oneBlock)).rejects.toThrow('Truncated tar archive');
    await expect(unpack(Buffer.concat([oneBlock, Buffer.alloc(512, 'A')]))).rejects.toThrow('Data after the end');
    await expect(unpack(Buffer.concat([tar, Buffer.alloc(2 ** 20), Buffer.from('A')]))).rejects.toThrow('Data after the end');
  } finally { dispose(); }
});

it('verifies the portable database and the final complete ledger line in the streamed payload', async () => {
  const { store, dispose } = testStore();
  try {
    const server = createServerIdentity(store);
    createPairingCode(store, '0001', 'one-use-password');
    store.db.exec("INSERT INTO settings(key,value,updated_at) VALUES('storageLowNotifiedAt','10',10)");
    const conversations = join(store.dataDir, 'conversations/c');
    mkdirSync(conversations, { recursive: true });
    writeFileSync(join(conversations, 'messages.jsonl'), '{"id":1}\n{"id":');
    const userFiles = join(store.dataDir, 'workspaces/project');
    mkdirSync(userFiles, { recursive: true });
    writeFileSync(join(userFiles, 'messages.jsonl'), '{"document":true}');
    const scratch = mkdtempSync(join(store.dataDir, 'snapshot-'));
    const info = { originalSize: 0, manifestSha256: '' };
    const payload = join(store.dataDir, 'payload.gz');
    await pipeline(createPayload(store, scratch, true, '1', info), createGzip(), createWriteStream(payload));
    const limited = mkdtempSync(join(store.dataDir, 'limited-'));
    await expect(unpackPayload(createReadStream(payload), limited, info.originalSize, true, 1)).rejects.toThrow(/entry count/);
    expect(existsSync(join(limited, 'conversations'))).toBe(false);
    const staging = mkdtempSync(join(store.dataDir, 'verify-'));
    const manifest = await unpackPayload(createReadStream(payload), staging, info.originalSize);
    expect(manifest.members.at(-1)?.path).toBe('workspaces/project/messages.jsonl');
    expect(readFileSync(join(staging, 'conversations/c/messages.jsonl'), 'utf8')).toBe('{"id":1}\n');
    expect(readFileSync(join(staging, 'workspaces/project/messages.jsonl'), 'utf8')).toBe('{"document":true}');
    const copy = new DatabaseSync(join(staging, 'abu.db'), { readOnly: true });
    try {
      expect(copy.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(copy.prepare('SELECT * FROM server_identity').all()).toEqual([]);
      expect(copy.prepare("SELECT id FROM secrets WHERE kind IN ('endpointKey','pairPassword')").all()).toEqual([]);
      expect(copy.prepare('SELECT * FROM pairing_codes').all()).toEqual([]);
      expect(copy.prepare("SELECT value FROM settings WHERE key='storageLowNotifiedAt'").get()).toBeUndefined();
      expect(copy.prepare('SELECT address_label FROM backup_server_address').get()?.address_label).toBe(server.addressLabel);
    } finally { copy.close(); }
  } finally { dispose(); }
});

it('installs a verified undo payload, removes newer workspace files, and retains the local endpoint', async () => {
  const { store, dir, clock } = testStore();
  try {
    const server = createServerIdentity(store);
    const epoch = getSetting(store, 'dataEpoch');
    savedEnvironments(store);
    const workspaces = join(dir.path, 'workspaces');
    mkdirSync(workspaces);
    writeFileSync(join(workspaces, 'before'), 'restored');
    const scratch = mkdtempSync(join(dir.path, 'snapshot-'));
    const undo = join(dir.path, 'backups/undo');
    mkdirSync(undo, { recursive: true });
    await pipeline(createPayload(store, scratch, false, '1', { originalSize: 0, manifestSha256: '' }),
      createGzip(), createWriteStream(join(undo, clock() + '.tar.gz')));
    writeFileSync(join(workspaces, 'after'), 'newer');
    const next = await undoRestore(store, { stopRuns: async () => {}, restart: () => {} });
    expect(next).not.toBe(epoch);
    expect(existsSync(join(workspaces, 'after'))).toBe(false);
    expect(readFileSync(join(workspaces, 'before'), 'utf8')).toBe('restored');
    const reopened = openStore(join(dir.path, 'abu.db'), clock);
    try {
      expect(createServerIdentity(reopened).endpointId).toBe(server.endpointId);
      expect(getSetting(reopened, 'dataEpoch')).toBe(next);
      expect(reopened.db.prepare("SELECT env_state, COUNT(*) AS n FROM runs GROUP BY env_state").all()).toEqual([{ env_state: 'none', n: 3 }]);
      expect(reopened.db.prepare('SELECT * FROM task_environments').all()).toEqual([]);
    } finally { reopened.close(); }
  } finally { if (store.db.isOpen) store.close(); dir.remove(); }
});

it('returns the data from before the restore when the power fails while restored folders are handed to the task account', async () => {
  const { store, dir, clock } = testStore();
  const entered = Promise.withResolvers<void>();
  try {
    createServerIdentity(store);
    const epoch = getSetting(store, 'dataEpoch');
    const project = join(dir.path, 'workspaces/project');
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, 'before'), 'restored');
    const scratch = mkdtempSync(join(dir.path, 'snapshot-'));
    const undo = join(dir.path, 'backups/undo');
    mkdirSync(undo, { recursive: true });
    await pipeline(createPayload(store, scratch, false, '1', { originalSize: 0, manifestSha256: '' }),
      createGzip(), createWriteStream(join(undo, clock() + '.tar.gz')));
    writeFileSync(join(project, 'after'), 'newer');
    // The power fails while the first restored folder is handed over: the process never goes on.
    setRestoredFolderOwner(() => {
      entered.resolve();
      return new Promise<void>(() => {});
    });
    void undoRestore(store, { stopRuns: async () => {}, restart: () => {} });
    await entered.promise;
    recoverRestore(dir.path);
    expect(readFileSync(join(project, 'after'), 'utf8')).toBe('newer');
    expect(existsSync(join(dir.path, 'restore-pending.json'))).toBe(false);
    expect(existsSync(join(dir.path, 'restore-previous'))).toBe(false);
    const reopened = openStore(join(dir.path, 'abu.db'), clock);
    try { expect(getSetting(reopened, 'dataEpoch')).toBe(epoch); } finally { reopened.close(); }
  } finally {
    setRestoredFolderOwner(undefined);
    if (store.db.isOpen) store.close();
    dir.remove();
  }
});

function runningSnapshot() {
  const identity = { runId: 'r', conversationId: 'c', workspacePath: '/workspace', model: { providerId: 'p', modelId: 'm' } };
  const running = {
    ...identity, version: 1, status: 'running', fileReads: [],
    entry: {
      userMessage: 'original', clientMessageId: 'msg-1', activeSkillInfoSnapshot: [],
      orchestration: { route: { type: 'general', name: 'general', cleanInput: 'original' }, systemPromptSections: [] },
      conversationSnapshot: {
        id: 'c', title: 'original', createdAt: 1, updatedAt: 1, status: 'running', model: identity.model,
        messages: [{ id: 'msg-1', role: 'user', content: 'original', timestamp: 1, loopId: 'r', runState: 'running' }],
      },
    },
  };
  return { identity, running };
}

it('captures start parameters and the matching SQLite continuation revision before a run advances and finishes', async () => {
  const { store, dispose, clock } = testStore();
  try {
    createServerIdentity(store);
    store.db.exec("INSERT INTO runs(id,conversation_id,source,state) VALUES('r','c','user','running')");
    const runsDir = join(store.dataDir, 'conversations/c/runs');
    mkdirSync(runsDir, { recursive: true });
    writeFileSync(join(runsDir, 'r.json'), JSON.stringify({ message: 'original', hidden: false }));
    writeFileSync(join(runsDir, 'ended.json'), '{}');
    const state = new RunStateStore(store);
    const { identity, running } = runningSnapshot();
    await state.save('c', 'r', 0, running);
    const scratch = mkdtempSync(join(store.dataDir, 'snapshot-'));
    const info = { originalSize: 0, manifestSha256: '' };
    const stream = createPayload(store, scratch, true, '1', info);
    await state.save('c', 'r', 1, { ...running, status: 'suspended' });
    await state.save('c', 'r', 2, { ...running, status: 'terminal', result: { reason: 'aborted' } });
    state.clearRevision('r');
    await state.discardFile('c', 'r');
    rmSync(join(runsDir, 'r.json'));
    writeFileSync(join(store.dataDir, 'conversations/c/run-state.json.4.tmp'), 'incomplete');
    const file = join(scratch, 'payload.gz');
    await pipeline(stream, createGzip(), createWriteStream(file));
    const staging = mkdtempSync(join(store.dataDir, 'verified-'));
    await unpackPayload(createReadStream(file), staging, info.originalSize);
    const copy = openStore(join(staging, 'abu.db'), clock);
    try {
      const restored = await new RunStateStore(copy).load('c', 'r');
      expect(restored).toEqual({ revision: 1, state: running });
      expect(parseNodeContinuationSnapshot(restored!.state, identity).status).toBe('running');
      expect(JSON.parse(readFileSync(join(staging, 'conversations/c/runs/r.json'), 'utf8')).message).toBe('original');
      expect(existsSync(join(staging, 'conversations/c/runs/ended.json'))).toBe(false);
      expect(existsSync(join(staging, 'conversations/c/run-state.json.4.tmp'))).toBe(false);
    } finally { copy.close(); }
  } finally { dispose(); }
});

it('captures the state a running run saved at the step boundary where a move back stopped it, and restores it', async () => {
  const { store, dispose, clock } = testStore();
  try {
    createServerIdentity(store);
    store.db.exec("INSERT INTO runs(id,conversation_id,source,state) VALUES('r','c','user','running')");
    const runsDir = join(store.dataDir, 'conversations/c/runs');
    mkdirSync(runsDir, { recursive: true });
    writeFileSync(join(runsDir, 'r.json'), JSON.stringify({ message: 'original', hidden: false }));
    const state = new RunStateStore(store);
    const { running } = runningSnapshot();
    await state.save('c', 'r', 0, running);
    writeFileSync(join(runsDir, 'r.boundary'), readFileSync(join(store.dataDir, 'conversations/c/run-state.json')));
    const scratch = mkdtempSync(join(store.dataDir, 'snapshot-'));
    const info = { originalSize: 0, manifestSha256: '' };
    const stream = createPayload(store, scratch, true, '1', info);
    // The run continues from its boundary after the backup was taken.
    rmSync(join(runsDir, 'r.boundary'));
    const file = join(scratch, 'payload.gz');
    await pipeline(stream, createGzip(), createWriteStream(file));
    const staging = mkdtempSync(join(store.dataDir, 'verified-'));
    await unpackPayload(createReadStream(file), staging, info.originalSize);
    expect(JSON.parse(readFileSync(join(staging, 'conversations/c/runs/r.boundary'), 'utf8'))).toMatchObject({ revision: 1, runId: 'r', state: running });
    const copy = openStore(join(staging, 'abu.db'), clock);
    try {
      expect(await new RunStateStore(copy).load('c', 'r')).toEqual({ revision: 1, state: running });
    } finally { copy.close(); }
  } finally { dispose(); }
});

it('preserves the shared device connector while binding the verified database to the destination', async () => {
  const source = testStore(), target = testStore();
  try {
    createServerIdentity(source.store);
    const identity = createServerIdentity(target.store);
    savedEnvironments(source.store);
    const directory = getSetting(source.store, 'dataDirectoryId');
    expect(directory).toMatch(/^[0-9a-f]{32}$/u);
    expect(directory).not.toBe(getSetting(target.store, 'dataDirectoryId'));
    target.store.db.exec("INSERT INTO settings(key,value,updated_at) VALUES('storageLowNotifiedAt','20',20)");
    const device = { name: 'Desktop', publicKey: 'same', type: 'desktop' as const, appVersion: '1', protocolVersion: 1 };
    const shared = registerDevice(target.store, device);
    const saved = registerDevice(source.store, device);
    source.store.db.prepare('UPDATE devices SET id=? WHERE id=?').run(shared.deviceId, saved.deviceId);
    source.store.db.prepare("INSERT INTO device_connectors VALUES(?,'printer','Printer','localOnly','[]')").run(shared.deviceId);
    const old = registerDevice(source.store, { ...device, name: 'Old name', publicKey: 'repaired' });
    const paired = registerDevice(target.store, { ...device, name: 'New name', publicKey: 'repaired' });
    // The backup shows a conversation on each computer: one paired with the destination, one it no longer has.
    const place = source.store.db.prepare(`INSERT INTO conversations(id,title,location,location_epoch,device_id,status,created_at,updated_at)
      VALUES(?,'Notes','device','source-epoch',?,'running',1,2)`);
    place.run('on-shared', shared.deviceId);
    place.run('on-old', old.deviceId);
    const scratch = mkdtempSync(join(source.dir.path, 'undo-'));
    const info = { originalSize: 0, manifestSha256: '' };
    const file = join(scratch, 'payload.gz');
    await pipeline(createPayload(source.store, scratch, true, '1', info), createGzip(), createWriteStream(file));
    const verified = mkdtempSync(join(target.dir.path, 'verified-'));
    await unpackPayload(createReadStream(file), verified, info.originalSize);
    prepareRestoreDatabase(target.store, verified, false);
    const copy = openStore(join(verified, 'abu.db'), target.clock);
    try {
      expect(getSetting(copy, 'dataDirectoryId')).toBe(directory);
      expect(getSetting(copy, 'dataEpoch')).not.toBe(getSetting(source.store, 'dataEpoch'));
      expect(copy.db.prepare("SELECT updated_at FROM settings WHERE key='storageLowNotifiedAt'").get()?.updated_at).toBe(20);
      expect(copy.db.prepare("SELECT env_state, COUNT(*) AS n FROM runs GROUP BY env_state").all()).toEqual([{ env_state: 'none', n: 3 }]);
      expect(copy.db.prepare('SELECT * FROM task_environments').all()).toEqual([]);
      expect(source.store.db.prepare('SELECT state FROM task_environments ORDER BY state').all())
        .toEqual([{ state: 'creating' }, { state: 'deleting' }, { state: 'ready' }]);
      expect(deviceByPublicKey(copy, 'same')?.deviceId).toBe(shared.deviceId);
      expect(copy.db.prepare('SELECT connector_id FROM device_connectors WHERE owner_device_id=?').get(shared.deviceId)?.connector_id).toBe('printer');
      expect(deviceByPublicKey(copy, 'repaired')?.deviceId).toBe(paired.deviceId);
      expect(copy.db.prepare('SELECT name FROM devices WHERE id=? AND removed_at IS NOT NULL').get(old.deviceId)?.name).toBe('Old name');
      // The conversation on the computer the destination does not have goes to the cloud, as unpairing it does.
      const placeOf = (id: string) => copy.db.prepare('SELECT location,device_id,location_epoch,status FROM conversations WHERE id=?').get(id);
      expect(placeOf('on-old')).toEqual({ location: 'cloud', device_id: null, location_epoch: 'source-epoch', status: 'finished' });
      expect(placeOf('on-shared')).toEqual({ location: 'device', device_id: shared.deviceId, location_epoch: 'source-epoch', status: 'running' });
      expect(createServerIdentity(copy).endpointId).toBe(identity.endpointId);
      expect(copy.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally { copy.close(); }
  } finally { source.dispose(); target.dispose(); }
});

it('recovers the original files after power loss partway through switching verified data', () => {
  const dir = testDir();
  try {
    mkdirSync(join(dir.path, 'restore-previous/workspaces'), { recursive: true });
    writeFileSync(join(dir.path, 'restore-previous/workspaces/original'), 'old');
    mkdirSync(join(dir.path, 'workspaces'));
    writeFileSync(join(dir.path, 'workspaces/imported'), 'new');
    mkdirSync(join(dir.path, 'shares'));
    const auto = join(dir.path, 'restore-staging');
    mkdirSync(join(auto, '.creating-interrupted'), { recursive: true });
    writeFileSync(join(auto, '.creating-interrupted', stagingMarker), '');
    mkdirSync(join(auto, '.creating-user'));
    writeFileSync(join(auto, '.creating-user/document'), 'user');
    writeFileSync(join(dir.path, 'restore-pending.json'), JSON.stringify(['workspaces']));
    recoverRestore(dir.path);
    recoverRestore(dir.path);
    expect(readFileSync(join(dir.path, 'workspaces/original'), 'utf8')).toBe('old');
    expect(existsSync(join(dir.path, 'workspaces/imported'))).toBe(false);
    expect(existsSync(join(dir.path, 'shares'))).toBe(false);
    expect(existsSync(join(auto, '.creating-interrupted'))).toBe(false);
    expect(readFileSync(join(auto, '.creating-user/document'), 'utf8')).toBe('user');
  } finally { dir.remove(); }
});

it('checks the larger of declared size and three times the upload, plus the archive and current contents', () => {
  const { store, dispose } = testStore();
  try {
    const used = dataSize(store);
    for (const [original, minimum] of [[100, used + 400], [600, used + 700]]) {
      expect(() => checkRestoreSpace(store, 100, original, () => minimum - 1)).toThrow('服务器剩余空间不足');
      expect(() => checkRestoreSpace(store, 100, original, () => minimum)).not.toThrow();
    }
  } finally { dispose(); }
});

it('measures retained files when deleting an old archive that has no storage_usage row', () => {
  const { store, dispose } = testStore();
  try {
    const dir = join(store.dataDir, 'backups/staging');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'old-backup.abubackup');
    writeFileSync(file, 'archive');
    writeFileSync(join(dir, 'unrelated'), 'keep');
    store.db.prepare(`INSERT INTO backups(id,kind,path,bytes,file_sha256,manifest_sha256,created_at,completed_at,sequence)
      VALUES('old-backup','manual',?,7,?,?,0,0,1)`).run(file, 'a'.repeat(64), 'b'.repeat(64));
    removeManualBackup(store, 'old-backup');
    expect(existsSync(file)).toBe(false);
    const allocated = lstatSync(dir).blocks * 512 + lstatSync(join(dir, 'unrelated')).blocks * 512;
    expect(store.db.prepare("SELECT bytes FROM storage_usage WHERE scope='backup' AND scope_id='staging'").get()?.bytes).toBe(allocated);
  } finally { dispose(); }
});

it('goes on from the last command of the restored data, which still answers the requests it holds', async () => {
  const { store, dir, clock } = testStore();
  try {
    createServerIdentity(store);
    store.db.exec(`INSERT INTO conversations(id,title,location,workspace_kind,workspace_id,status,created_at,updated_at) VALUES
      ('notes','Notes','cloud','empty','notes','finished',1,2), ('gone','Gone','cloud','empty','gone','finished',1,2);
      UPDATE conversations SET deleted_at=3, files_deleted_at=3 WHERE id='gone';`);
    const send = (requestId: string, runId: string) => (target: typeof store) => runCommand(target,
      { deviceId: 'desk', method: 'tasks.send', params: { conversationId: 'notes', message: 'Go on', clientRequestId: requestId } },
      () => ({ conversationId: 'notes', kind: 'send' }), () => ({ runId }), () => undefined);
    const kept = '11111111-1111-4111-8111-111111111111';
    const lost = '22222222-2222-4222-8222-222222222222';
    send(kept, 'run-1')(store);
    const scratch = mkdtempSync(join(dir.path, 'snapshot-'));
    const staged = mkdtempSync(join(dir.path, 'verified-'));
    const file = join(scratch, 'payload.gz');
    const info = { originalSize: 0, manifestSha256: '' };
    await pipeline(createPayload(store, scratch, true, '1', info), createGzip(), createWriteStream(file));
    await unpackPayload(createReadStream(file), staged, info.originalSize, true);
    send(lost, 'run-2')(store);
    prepareRestoreDatabase(store, staged, false);
    const restored = openStore(join(staged, 'abu.db'), clock);
    try {
      const commands = () => restored.db.prepare('SELECT conversation_id,seq,kind FROM commands ORDER BY conversation_id,seq').all();
      expect(commands()).toEqual([
        { conversation_id: 'notes', seq: 1, kind: 'send' }, { conversation_id: 'notes', seq: 2, kind: 'restore' },
      ]);
      expect(send(kept, 'run-3')(restored)).toEqual({ runId: 'run-1' });
      expect(send(lost, 'run-4')(restored)).toEqual({ runId: 'run-4' });
      expect(commands().at(-1)).toEqual({ conversation_id: 'notes', seq: 3, kind: 'send' });
    } finally { restored.close(); }
  } finally { if (store.db.isOpen) store.close(); dir.remove(); }
});

it('releases conversations on a computer removed or re-paired after a restore when undoing the restore', async () => {
  const { store, dir, clock } = testStore();
  try {
    createServerIdentity(store);
    const removed = registerDevice(store, { publicKey: 'pk-removed', name: 'Removed', type: 'desktop', appVersion: '1', protocolVersion: 1 });
    const repaired = registerDevice(store, { publicKey: 'pk-repaired', name: 'Repaired', type: 'desktop', appVersion: '1', protocolVersion: 1 });
    const place = store.db.prepare(`INSERT INTO conversations(id,title,location,location_epoch,device_id,status,created_at,updated_at)
      VALUES(?,'Notes','device','before-restore',?,'running',1,2)`);
    place.run('on-removed', removed.deviceId);
    place.run('on-repaired', repaired.deviceId);
    const mirror = store.db.prepare('INSERT INTO conversation_mirrors(conversation_id,device_id,received_lines,updated_at,ledger_bytes) VALUES(?,?,1,1,10)');
    mirror.run('on-removed', removed.deviceId);
    mirror.run('on-repaired', repaired.deviceId);
    const scratch = mkdtempSync(join(dir.path, 'snapshot-'));
    const undo = join(dir.path, 'backups/undo');
    mkdirSync(undo, { recursive: true });
    await pipeline(createPayload(store, scratch, false, '1', { originalSize: 0, manifestSha256: '' }),
      createGzip(), createWriteStream(join(undo, clock() + '.tar.gz')));
    // After the restore, one computer is removed and the other is removed and paired again under a new ID.
    removeDevices(store, [removed.deviceId, repaired.deviceId]);
    const replacement = registerDevice(store, { publicKey: 'pk-repaired', name: 'Repaired again', type: 'desktop', appVersion: '1', protocolVersion: 1 });
    expect(replacement.deviceId).not.toBe(repaired.deviceId);
    await undoRestore(store, { stopRuns: async () => {}, restart: () => {} });
    const reopened = openStore(join(dir.path, 'abu.db'), clock);
    try {
      expect(reopened.db.prepare('SELECT removed_at FROM devices WHERE id=?').get(removed.deviceId)?.removed_at).not.toBeNull();
      expect(reopened.db.prepare('SELECT removed_at FROM devices WHERE id=?').get(repaired.deviceId)?.removed_at).not.toBeNull();
      expect(deviceByPublicKey(reopened, 'pk-repaired')?.deviceId).toBe(replacement.deviceId);
      const placeOf = (id: string) => reopened.db.prepare('SELECT location,device_id,location_epoch,status FROM conversations WHERE id=?').get(id);
      expect(placeOf('on-removed')).toEqual({ location: 'cloud', device_id: null, location_epoch: 'before-restore', status: 'finished' });
      expect(placeOf('on-repaired')).toEqual({ location: 'cloud', device_id: null, location_epoch: 'before-restore', status: 'finished' });
      expect(reopened.db.prepare('SELECT count(*) AS count FROM conversation_mirrors').get()).toEqual({ count: 0 });
    } finally { reopened.close(); }
  } finally { if (store.db.isOpen) store.close(); dir.remove(); }
});
