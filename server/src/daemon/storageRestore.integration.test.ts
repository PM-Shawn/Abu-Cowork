import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Encrypter, generateX25519Identity, identityToRecipient } from 'age-encryption';
import { afterEach, expect, it, vi } from 'vitest';
import { setBackupKey } from '../backup/create';
import { createEventLog } from '../link/events';
import { PairingService } from '../link/pairing';
import * as linkServices from '../link/services';
import { MethodRouter, SessionRegistry } from '../link/session';
import { TransferRegistry } from '../link/transfers';
import type { Store } from '../store/store';
import { testDir } from '../testing/fixtures';
import { newRequestId } from '../testing/linkFixture';
import * as adminSocket from './adminSocket';
import { startDaemon, type Daemon } from './main';
import { openFileSession } from './testing/fileServer';
import { LocalConnectorDriver, LocalEnvDriver } from './testing/localEnvDriver';
import { newTaskIds } from './testing/requests';
import { workspaceDirectory } from './workspaces';

// The daemon as it starts (`startDaemon`), with its storage methods, its storage monitor and its
// restore of a backup. Only what reaches outside the process is replaced: the iroh endpoint, the
// pairing entry and the admin socket, whose handler the test calls as `abu restore` does.

afterEach(() => { vi.restoreAllMocks(); });

function daemonOnDisk() {
  const dir = testDir();
  const dataDir = join(dir.path, 'data');
  mkdirSync(dataDir);
  vi.spyOn(linkServices, 'startLinkServices').mockImplementation(async ({ store, identity }) => ({
    endpointId: identity.endpointId, router: new MethodRouter(), registry: new SessionRegistry(),
    events: createEventLog(store), transfers: new TransferRegistry(store.now), stop: async () => {},
  }));
  vi.spyOn(PairingService.prototype, 'startEntry').mockResolvedValue({ port: 0, close: async () => {} });
  vi.spyOn(adminSocket, 'prepareAdminDirectory').mockReturnValue(1);
  let admin: adminSocket.AdminHandler | undefined;
  vi.spyOn(adminSocket, 'startAdminSocket').mockImplementation(async (_path, handler) => {
    admin = handler;
    return { close: async () => {} };
  });
  // The supervisor starts the server again when it exits after a restore.
  const restart = vi.fn();
  const start = () => startDaemon({
    dataDir, adminSocket: join(dir.path, 'admin.sock'), port: 0, versions: linkServices.defaultVersions('0.63.0'), restart,
    runs: {
      envDriver: () => new LocalEnvDriver(join(dir.path, 'environments')),
      connectorDriver: async () => new LocalConnectorDriver(join(dir.path, 'connectors')),
      imageVersion: 'test', workerPath: join(dir.path, 'worker.mjs'), resourceDir: dir.path,
    },
  });
  /** Gives the server a backup key and makes a backup on its command line; resolves to a copy of the archive. */
  async function backup(store: Store): Promise<{ file: string; identity: string }> {
    const identity = await generateX25519Identity();
    const encrypt = new Encrypter();
    encrypt.setPassphrase('backup passphrase');
    encrypt.setScryptWorkFactor(10);
    setBackupKey(store, await identityToRecipient(identity), Buffer.from(await encrypt.encrypt(identity)).toString('base64'));
    const made = await admin!('backup.create', {}, () => {}) as { path: string };
    const file = join(dir.path, 'saved-backup');
    copyFileSync(made.path, file);
    return { file, identity };
  }
  /** Restores the backup on the command line, and starts the server again as the supervisor does. */
  async function restore(daemon: Daemon, saved: { file: string; identity: string }): Promise<Daemon> {
    const afterReply: Array<() => void> = [];
    await admin!('backup.restore', saved, work => afterReply.push(work));
    for (const work of afterReply) work();
    expect(restart).toHaveBeenCalledTimes(1);
    await daemon.stop();
    return start();
  }
  return { dir, dataDir, start, backup, restore };
}

it('restores a backup taken before a delete, measures the conversation again, and removes its files once it is deleted again', async () => {
  const startedIn = process.cwd();
  const { dir, dataDir, start, backup, restore } = daemonOnDisk();
  const workspace = join(dataDir, 'workspaces/one');
  const ledger = join(dataDir, 'conversations/one');
  /** A desktop's session with the daemon: what it measures, and its delete of `one`. */
  const desktop = async (daemon: Daemon) => {
    const { store, link } = daemon.services();
    const desk = await openFileSession(store, { ...link });
    return {
      close: desk.close,
      measured: async () => (await desk.client.call('storage.usage', {})).conversations.map(item => item.conversationId),
      remove: () => desk.client.call('conversations.delete', { id: 'one', clientRequestId: newRequestId() }),
      changes: () => link.events.since(0).filter(event => event.type === 'storage.changed').length,
    };
  };
  let daemon: Daemon | undefined = await start();
  try {
    const { store } = daemon.services();
    store.db.exec("INSERT INTO conversations(id,title,location,status,workspace_kind,workspace_id,created_at,updated_at) VALUES('one','One','cloud','finished','empty','one',1,2)");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'result.md'), 'result');
    mkdirSync(ledger, { recursive: true });
    writeFileSync(join(ledger, 'messages.jsonl'), '{"text":"report"}\n');
    const saved = await backup(store);

    const before = await desktop(daemon);
    expect(await before.measured()).toEqual(['one']);
    expect(await before.remove()).toEqual({ ok: true });
    expect(await before.measured()).toEqual([]);
    expect(existsSync(workspace)).toBe(false);
    expect(existsSync(ledger)).toBe(false);
    await before.close();

    // The restore stops the monitor and the cleanups it started, replaces the data and asks for the restart.
    const restoring = daemon;
    daemon = undefined;
    daemon = await restore(restoring, saved);

    const after = await desktop(daemon);
    try {
      // The backup holds the conversation as it was before its delete: it is measured with its files.
      expect(await after.measured()).toEqual(['one']);
      expect(existsSync(join(workspace, 'result.md'))).toBe(true);
      expect(after.changes()).toBe(0);
      // Deleted again, the monitor of the server that started after the restore removes its files.
      expect(await after.remove()).toEqual({ ok: true });
      expect(await after.measured()).toEqual([]);
      expect(existsSync(workspace)).toBe(false);
      expect(existsSync(ledger)).toBe(false);
      await vi.waitFor(() => expect(after.changes()).toBe(1));
    } finally { await after.close(); }
  } finally {
    await daemon?.stop();
    process.chdir(startedIn);
    dir.remove();
  }
});

it('keeps a task its computer took back after the backup deleted through the restore: it neither lists nor runs', async () => {
  const startedIn = process.cwd();
  const { dir, dataDir, start, backup, restore } = daemonOnDisk();
  let daemon: Daemon | undefined = await start();
  try {
    const { store, link, runs } = daemon.services();
    // The task waits in the queue while the backup is made.
    runs!.setUpdatePause(true);
    const desk = await openFileSession(store, { ...link });
    const create = {
      message: 'Prepare the weekly report.', permissionMode: 'standard' as const, model: { providerId: 'p', modelId: 'm' },
      workspace: { kind: 'empty' as const }, origin: { deviceId: desk.device.deviceId }, ...newTaskIds(),
    };
    const { conversationId, messageId } = create;
    const revoke = {
      conversationId, messageId, sourceKind: 'create' as const, sourceRequestId: create.clientRequestId, mode: 'always' as const, clientRequestId: newRequestId(),
    };
    let saved: Awaited<ReturnType<typeof backup>>;
    try {
      await desk.client.call('tasks.create', create);
      expect(store.db.prepare('SELECT state FROM runs WHERE conversation_id = ?').all(conversationId)).toEqual([{ state: 'queued' }]);
      saved = await backup(store);
      expect(await desk.client.call('inputs.revoke', revoke)).toMatchObject({ outcome: 'accepted', conversation: 'removed' });
    } finally { await desk.close(); }
    const restoring = daemon;
    daemon = undefined;
    daemon = await restore(restoring, saved);

    const restored = daemon.services();
    const after = await openFileSession(restored.store, { ...restored.link });
    try {
      const listed = await after.client.call('conversations.list', {});
      expect(listed.items.map(item => item.id)).not.toContain(conversationId);
      expect(listed.deletedIds).toContain(conversationId);
      await vi.waitFor(() => expect(restored.store.db.prepare('SELECT state FROM runs WHERE conversation_id = ?').all(conversationId))
        .toEqual([{ state: 'stopped' }]));
      expect(restored.store.db.prepare('SELECT COUNT(*) AS count FROM run_queue').get()).toEqual({ count: 0 });
      // The revocation sent again gets its answer; the create request sent again brings nothing back.
      expect(await after.client.call('inputs.revoke', revoke)).toMatchObject({ outcome: 'accepted', conversation: 'removed' });
      expect(await after.client.call('tasks.create', create)).toMatchObject({ input: 'ended', replayed: true, now: { deleted: true } });
      // The storage monitor removes its files.
      await vi.waitFor(() => expect(existsSync(workspaceDirectory(dataDir, 'empty', conversationId))).toBe(false));
    } finally { await after.close(); }
  } finally {
    await daemon?.stop();
    process.chdir(startedIn);
    dir.remove();
  }
});
