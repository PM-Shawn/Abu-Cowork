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
import { testDir } from '../testing/fixtures';
import { newRequestId } from '../testing/linkFixture';
import * as adminSocket from './adminSocket';
import { startDaemon, type Daemon } from './main';
import { openFileSession } from './testing/fileServer';
import { LocalConnectorDriver, LocalEnvDriver } from './testing/localEnvDriver';

// The daemon as it starts (`startDaemon`), with its storage methods, its storage monitor and its
// restore of a backup. Only what reaches outside the process is replaced: the iroh endpoint, the
// pairing entry and the admin socket, whose handler the test calls as `abu restore` does.

afterEach(() => { vi.restoreAllMocks(); });

it('restores a backup taken before a delete, measures the conversation again, and removes its files once it is deleted again', async () => {
  const startedIn = process.cwd();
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
  let daemon = await start();
  let stopped = false;
  try {
    const { store } = daemon.services();
    const identity = await generateX25519Identity();
    const encrypt = new Encrypter();
    encrypt.setPassphrase('backup passphrase');
    encrypt.setScryptWorkFactor(10);
    setBackupKey(store, await identityToRecipient(identity), Buffer.from(await encrypt.encrypt(identity)).toString('base64'));
    store.db.exec("INSERT INTO conversations(id,title,location,status,workspace_kind,workspace_id,created_at,updated_at) VALUES('one','One','cloud','finished','empty','one',1,2)");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'result.md'), 'result');
    mkdirSync(ledger, { recursive: true });
    writeFileSync(join(ledger, 'messages.jsonl'), '{"text":"report"}\n');
    const backup = await admin!('backup.create', {}, () => {}) as { path: string };
    const file = join(dir.path, 'saved-backup');
    copyFileSync(backup.path, file);

    const before = await desktop(daemon);
    expect(await before.measured()).toEqual(['one']);
    expect(await before.remove()).toEqual({ ok: true });
    expect(await before.measured()).toEqual([]);
    expect(existsSync(workspace)).toBe(false);
    expect(existsSync(ledger)).toBe(false);
    await before.close();

    // The restore stops the monitor and the cleanups it started, replaces the data and asks for the restart.
    const afterReply: Array<() => void> = [];
    await admin!('backup.restore', { file, identity }, work => afterReply.push(work));
    for (const work of afterReply) work();
    expect(restart).toHaveBeenCalledTimes(1);
    await daemon.stop();
    stopped = true;
    daemon = await start();
    stopped = false;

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
    if (!stopped) await daemon.stop();
    process.chdir(startedIn);
    dir.remove();
  }
});
