import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { vi } from 'vitest';
import { createEventLog } from '../../link/events';
import { MethodRouter, SessionRegistry } from '../../link/session';
import { DATA_EPOCH_SQL } from '../../store/settings';
import { testStore } from '../../testing/fixtures';
import { registerHandoffMethods } from '../handoff';
import { registerInputMethods } from '../inputMethods';
import { registerRerunMethods } from '../rerun';
import { registerRunMethods, RunService } from '../runs';
import { registerSnapshotMethod } from '../snapshot';
import { localSpaceMeter, registerStorageMethods } from '../storage';
import * as workerProcess from '../workerProcess';
import { createTasks, registerTaskMethods, workspaceDirectory } from '../workspaces';
import { openFileSession } from './fileServer';
import { LocalConnectorDriver, LocalEnvDriver } from './localEnvDriver';

/** The conversation the fixture has in the cloud. */
export const ID = 'notes';

type Worker = { handler: workerProcess.WorkerHandler; exit: PromiseWithResolvers<number> };

/**
 * One conversation of a server with the real run service, and a computer connected to it. Only the
 * worker process is a stand-in: it runs until a test ends it. `source` is the data the server
 * starts with, which can hold the conversation already. `changes` are the files a run changed, as a
 * move to a computer brings them.
 */
export async function openConversation(source: Pick<ReturnType<typeof testStore>, 'store' | 'clock' | 'dispose'> = testStore(),
  changes: Parameters<typeof registerHandoffMethods>[4] = async () => []) {
  const { store, clock, dispose } = source;
  const events = createEventLog(store);
  const router = new MethodRouter();
  const dir = store.dataDir;
  const driver = new LocalEnvDriver(dir);
  const workers: Worker[] = [];
  vi.spyOn(workerProcess, 'spawnWorker').mockImplementation(({ handler }) => {
    const exit = Promise.withResolvers<number>();
    return {
      exited: exit.promise, stderr: () => '', running: () => true, notify: () => {},
      request: async (method) => {
        if (method === 'worker.start') workers.push({ handler, exit });
        return { ok: true };
      },
      kill: async () => { exit.resolve(-1); return exit.promise; },
    };
  });
  const service = await RunService.start({
    store, events: () => events, cpus: 2, totalMemoryBytes: 4 * 1024 ** 3,
    settings: () => ({ revision: 1, settings: { language: 'en-US', permissionMode: 'smart', activeModel: { providerId: 'p', modelId: 'm' } } }),
    deviceTools: () => [], connectors: () => [], connectorDriver: async () => new LocalConnectorDriver(join(dir, 'connector-environments')),
    envDriver: driver, imageVersion: 'test', resourceDir: dir, workerPath: join(dir, 'worker.mjs'),
    egress: () => { throw new Error('Unexpected worker request'); },
  });
  const runs = () => service;
  registerRunMethods(router, runs);
  registerInputMethods(router, store, runs);
  registerSnapshotMethod(router, store, runs);
  registerTaskMethods(router, createTasks(store, runs));
  const disk = { freeBytes: 1024 ** 3 };
  registerRerunMethods(router, store, runs, () => disk.freeBytes);
  registerHandoffMethods(router, store, runs, events, changes);
  const cleanDeleted = registerStorageMethods(router, store, service, driver, localSpaceMeter(dir), () => true, events.viewers);
  const registry = new SessionRegistry();
  const desk = await openFileSession(store, { router, events, registry });
  store.db.prepare(`INSERT OR IGNORE INTO conversations(id,title,location,location_epoch,workspace_kind,workspace_id,status,permission_mode,model,origin_device_id,created_at,updated_at)
    VALUES(?,'Notes','cloud',${DATA_EPOCH_SQL},'empty',?,'finished','standard','{"providerId":"p","modelId":"m"}',?,1,2)`).run(ID, ID, desk.device.deviceId);
  mkdirSync(join(dir, 'conversations', ID, 'runs'), { recursive: true });
  mkdirSync(workspaceDirectory(dir, 'empty', ID), { recursive: true });
  return {
    store, clock, events, service, driver, workers, router, registry, desk, disk,
    /** The sweep that removes the files of deleted conversations. */
    cleanDeleted,
    /** Moves the clocks on, and waits for the work of the run service. */
    async advance(ms = 0) {
      clock.advance(ms);
      await vi.advanceTimersByTimeAsync(ms);
      while (service['work'].size) await Promise.all(service['work']);
    },
    close: async () => {
      await desk.close();
      await service.halt();
      dispose();
    },
  };
}
