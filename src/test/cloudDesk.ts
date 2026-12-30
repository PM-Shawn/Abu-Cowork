/**
 * This computer against a real server in one process, for the conversations the server started:
 * the desktop's own `CloudConnection` and `CloudClient` speak to the server's real session,
 * methods, RunService and SQLite. Only the desktop's files are in memory, and the link between
 * the two can be held or cut as a network holds or cuts it. A test file mocks `./connection` and
 * `@/core/session/conversationFsRenderer` with `@/test/cloudDeskFiles`.
 */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { JSONType } from 'zod';
import type { CloudLink, CloudTransport, PairedServer } from '@/core/cloud/client';
import type { Desk } from './cloudDeskFiles';
import type { EnvDriver } from '../../server/src/env/driver';
import { registerCoreMethods } from '../../server/src/link/coreMethods';
import { createEventLog, type EventLog } from '../../server/src/link/events';
import { MethodRouter, SessionRegistry } from '../../server/src/link/session';
import { TransferRegistry } from '../../server/src/link/transfers';
import { registerHandoffMethods } from '../../server/src/daemon/handoff';
import { createMigration } from '../../server/src/daemon/migration';
import { RunService } from '../../server/src/daemon/runs';
import { conversationDirectory } from '../../server/src/daemon/runState';
import { registerSnapshotMethod } from '../../server/src/daemon/snapshot';
import { localSpaceMeter, registerStorageMethods } from '../../server/src/daemon/storage';
import { LocalConnectorDriver, LocalEnvDriver } from '../../server/src/daemon/testing/localEnvDriver';
import { fileTransport, openFileSession, type FileSession } from '../../server/src/daemon/testing/fileServer';
import { readWorkerSettings } from '../../server/src/daemon/workerSettings';
import { createTasks, registerTaskMethods } from '../../server/src/daemon/workspaces';
import { registerBackupSettings } from '../../server/src/backup/auto';
import { UpdateService } from '../../server/src/update/check';
import { DATA_EPOCH_SQL } from '../../server/src/store/settings';
import type { Store } from '../../server/src/store/store';
import { testStore } from '../../server/src/testing/fixtures';

export interface CloudDeskOptions {
  /**
   * The connection follows the server's events (`conversation.lines`, `handoff.ready`) and takes
   * up the moves of conversations when it connects, as the app's connection does (`onConnected`).
   */
  followEvents?: boolean;
}

/** The server this computer is paired with: its store, event log, RunService and task environments. */
export interface CloudDeskServer {
  store: Store;
  events: EventLog;
  service: RunService;
  envDriver: EnvDriver;
}

/**
 * Serves the real methods of `server` to this computer over a link the test can hold or cut,
 * and makes the app's connection to it, not started yet.
 */
export function serveCloudDesk(desk: Desk, server: CloudDeskServer, options: CloudDeskOptions = {}) {
  const { store, events, service } = server;
  const router = new MethodRouter();
  registerCoreMethods(router, { store, registry: new SessionRegistry(), transfers: new TransferRegistry(store.now, () => 0), gate: () => undefined });
  registerHandoffMethods(router, store, () => service, events, async () => []);
  registerSnapshotMethod(router, store, () => service);
  registerTaskMethods(router, createTasks(store, () => service));
  registerStorageMethods(router, store, () => service, server.envDriver, localSpaceMeter(store.dataDir));
  registerBackupSettings(router, store);
  new UpdateService(store, events, '1.0.0').register(router, () => {});
  const served = fileTransport(store, { router, events });
  let link: CloudLink | null = null;
  const held = new Map<string, Promise<void>>();
  const sent: { method: string; params: Record<string, unknown> }[] = [];
  const transport: CloudTransport = {
    open: async (paired) => {
      const opened = await served.transport.open(paired);
      let closed = false;
      const close = () => { closed = true; opened.close(); };
      link = { ...opened, close };
      return { ...opened, close, send: async (line: string) => {
        const { method, params } = JSON.parse(line) as { method?: string; params?: Record<string, unknown> };
        if (method) sent.push({ method, params: params ?? {} });
        const gate = method && (held.get(method + ':' + String(params?.conversationId)) ?? held.get(method));
        if (gate) await gate;
        // A request held while the link was cut is lost with it.
        if (!closed) await opened.send(line);
      } };
    },
  };
  const paired: PairedServer = { serverId: served.identity.serverId, deviceId: served.device.deviceId, serverName: 'Cloud', serverEndpointId: served.identity.endpointId };
  desk.connection = new desk.Connection({
    loadServer: async () => paired, register: async () => ({ kind: 'offline' }), forgetServer: async () => null,
    transport, cursor: () => ({ load: () => null, save: () => {} }), zones: { cn: null, global: null },
    appVersion: '1', platform: () => 'darwin', newRequestId: () => '00000000-0000-4000-8000-' + String(++desk.requests).padStart(12, '0'),
    ...(options.followEvents ? { onConnected: () => () => {} } : {}),
  });
  const migrate = createMigration(store, async () => ({ status: 'ready' }));
  let syncs = 0;
  const others: FileSession[] = [];
  return {
    paired,
    /** The requests of `method` this computer sent, in order. */
    sent: (method: string) => sent.filter((request) => request.method === method).map((request) => request.params),
    /** Requests of `method` (for one conversation) wait until the returned function is called. */
    hold(method: string, conversationId?: string) {
      const key = conversationId === undefined ? method : method + ':' + conversationId;
      const gate = Promise.withResolvers<void>();
      held.set(key, gate.promise);
      return () => { held.delete(key); gate.resolve(); };
    },
    /** The network drops the link. */
    cut: () => link?.close(),
    /** The desktop `deviceId` syncs its settings `values` (`migration.apply`), later than every earlier sync. */
    sync: (deviceId: string, values: Record<string, JSONType>) => migrate(deviceId, {
      clientRequestId: crypto.randomUUID(), preferences: { hlc: { time: store.now(), counter: syncs++, deviceId }, values },
    }),
    /** Another computer paired with the server, connected over the same methods. */
    async otherComputer(name: string) {
      const session = await openFileSession(store, { name, router, events });
      others.push(session);
      return session;
    },
    async closeOthers() {
      for (const session of others) await session.close();
    },
  };
}

/**
 * A server with its real methods and a RunService whose run settings are the ones the desktops
 * synced, serving this computer, which synced its own, and the app's connection to it, not started yet.
 */
export async function startCloudDesk(desk: Desk, now: number, options: CloudDeskOptions = {}) {
  const db = testStore();
  db.clock.advance(now - db.clock());
  const { store, clock } = db;
  const events = createEventLog(store);
  const envDriver = new LocalEnvDriver(join(store.dataDir, 'env'));
  const service = await RunService.start({
    store, events: () => events, deviceTools: () => [], settings: () => readWorkerSettings(store),
    connectors: () => [], connectorDriver: async () => new LocalConnectorDriver(join(store.dataDir, 'connector-environments')),
    cpus: 2, totalMemoryBytes: 4 * 1024 ** 3, imageVersion: 'test', resourceDir: store.dataDir,
    envDriver, workerPath: join(store.dataDir, 'worker.mjs'),
    egress: () => { throw new Error('Unexpected worker'); },
  });
  const served = serveCloudDesk(desk, { store, events, service, envDriver }, options);
  // The permission mode new tasks get, as this computer synced it.
  await served.sync(served.paired.deviceId, { language: 'en-US', permissionMode: 'smart', activeModel: { providerId: 'p', modelId: 'm' } });
  const inCloud = (id: string, line: string, updatedAt: number, origin: string | null) => {
    store.db.prepare(`INSERT INTO conversations (id,title,location,location_epoch,origin_device_id,workspace_kind,status,created_at,updated_at)
      VALUES (?,?,'cloud',${DATA_EPOCH_SQL},?,'empty','finished',?,?)`).run(id, 'Report ' + id, origin, updatedAt, updatedAt);
    mkdirSync(conversationDirectory(store.dataDir, id), { recursive: true });
    writeFileSync(join(conversationDirectory(store.dataDir, id), 'messages.jsonl'), line);
  };
  return {
    ...served, store, clock, events,
    /** A run of a cloud scheduled task created this conversation, with no computer's run settings. */
    scheduled: (id: string, line: string, updatedAt = clock()) => inCloud(id, line, updatedAt, null),
    /** The computer `deviceId` gave this conversation to the cloud. */
    sentBy: (deviceId: string, id: string, line: string) => inCloud(id, line, clock(), deviceId),
    /** The run writes another line; its time is the server's clock. */
    write(id: string, line: string) {
      appendFileSync(join(conversationDirectory(store.dataDir, id), 'messages.jsonl'), line);
      store.db.prepare("UPDATE conversations SET status='finished',updated_at=? WHERE id=?").run(clock(), id);
    },
    async close() {
      desk.connection.stop();
      await served.closeOthers();
      await service.halt();
      db.dispose();
    },
  };
}
