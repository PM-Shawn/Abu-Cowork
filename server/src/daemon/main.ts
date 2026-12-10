import { mkdirSync, rmSync } from 'node:fs';
import { availableParallelism, totalmem } from 'node:os';
import { join } from 'node:path';
import { PAIR_TCP_PORT } from '@abu/protocol';
import { listDevices } from '../store/devices';
import { createServerIdentity, setPrimaryRelay, type ServerIdentity } from '../store/identity';
import { getSetting, setSetting } from '../store/settings';
import { openStore, type Store } from '../store/store';
import { removePairedDevices } from '../link/coreMethods';
import { GateClient, selfDeployedGate } from '../link/gate';
import { flushGateOperations } from '../link/gateOperations';
import { pruneRequestResults } from '../link/idempotency';
import { PairingService, type PairEntry } from '../link/pairing';
import { defaultVersions, startLinkServices, type LinkServices } from '../link/services';
import type { ServerVersions } from '../link/session';
import type { DeviceToolDefinition } from '@abu/protocol/worker';
import type { EnvDriver } from '../env/driver';
import { EgressProxy } from '../env/egressProxy';
import { selectEnvDriver } from '../env/select';
import { AdminError, prepareAdminDirectory, startAdminSocket, type AdminHandler, type AdminSocket } from './adminSocket';
import { registerRunMethods, RunService, type WorkerSettings } from './runs';
import { registerMigrationMethods } from './migration';
import { libraryStagingDirectory } from './library';
import { createCloudFolders, registerCloudFolderMethods } from './cloudFolders';
import { createResults, registerResultMethods } from './results';
import { registerMirrorMethods } from './mirrors';
import { registerHandoffMethods } from './handoff';
import { registerRemoteMethods } from './remote';
import { listDeviceTools } from './connectors';
import { createUploads, registerUploadMethods } from './uploads';
import { createTasks, markWriteBackPending, registerTaskMethods } from './workspaces';

export const DEFAULT_DATA_DIR = '/var/lib/abu';
// `/run/abu` belongs to abu-envctl (root, mode 1770), so the daemon keeps its own directory.
export const DEFAULT_ADMIN_SOCKET = '/run/abu-admin/admin.sock';
/** Expired pairing codes and old events are cleared this often. */
const SWEEP_INTERVAL_MS = 30_000;

export interface DaemonOptions {
  dataDir: string;
  adminSocket: string;
  adminGroup?: string;
  /** TCP pairing entry and iroh UDP share this port number (tech plan §6). */
  port: number;
  versions: ServerVersions;
  /** Runs once the link services are up; later work packages register their RPC methods here. */
  extend?: (services: DaemonServices) => void | Promise<void>;
  /** Task runs: the queue, worker processes and their environments. */
  runs?: RunsConfig;
}

export interface RunsConfig {
  envDriver: () => EnvDriver;
  imageVersion: string;
  workerPath: string;
  resourceDir: string;
  settings: () => WorkerSettings;
  deviceTools: () => DeviceToolDefinition[];
}

export interface DaemonServices {
  store: Store;
  identity: ServerIdentity;
  link: LinkServices;
  pairing: PairingService;
  runs?: RunService;
}

export interface Daemon {
  services(): DaemonServices;
  stop(): Promise<void>;
}

function gateFor(store: Store, identity: ServerIdentity): GateClient | undefined {
  const relay = getSetting(store, 'relayUrl');
  return relay === undefined ? undefined : new GateClient(selfDeployedGate(relay), identity.endpointKey, store.now);
}

export async function startDaemon(options: DaemonOptions): Promise<Daemon> {
  const adminGid = prepareAdminDirectory(options.adminSocket, options.adminGroup);
  mkdirSync(options.dataDir, { recursive: true, mode: 0o750 });
  const store = openStore(join(options.dataDir, 'abu.db'));
  rmSync(libraryStagingDirectory(store), { recursive: true, force: true });
  // Offers live in memory: staged downloads and unfinished folder files of a previous run are
  // no longer anyone's. Upload chunks stay; their uploads resume.
  rmSync(join(options.dataDir, 'staging'), { recursive: true, force: true });
  const identity = createServerIdentity(store);
  let gate = gateFor(store, identity);
  const pairing = new PairingService({
    store,
    identity,
    versions: options.versions,
    gate: () => gate,
    primaryRelay: () => gate?.config.relayUrl,
  });
  let runs: RunService | undefined;
  const startLink = async () => {
    const started = await startLinkServices({ store, identity, versions: options.versions, bindPort: options.port, gate: () => gate });
    registerUploadMethods(started.router, createUploads(store, started.transfers));
    registerMirrorMethods(started.router, store, started.events);
    registerRemoteMethods(started.router, store, started.registry);
    const results = createResults(store, started.transfers);
    registerResultMethods(started.router, results);
    registerCloudFolderMethods(started.router, createCloudFolders(store, started.transfers));
    if (options.runs) {
      registerHandoffMethods(started.router, store, () => runs!, started.events, results.changes);
      registerRunMethods(started.router, () => runs!);
      registerTaskMethods(started.router, createTasks(store, () => runs!, started.registry));
    }
    return started;
  };
  let link = await startLink();
  if (options.runs) {
    runs = await RunService.start({
      store, events: () => link.events, envDriver: options.runs.envDriver(), imageVersion: options.runs.imageVersion,
      cpus: availableParallelism(), totalMemoryBytes: totalmem(),
      workerPath: options.runs.workerPath, resourceDir: options.runs.resourceDir, settings: options.runs.settings,
      deviceTools: () => [...new Map([...listDeviceTools(store), ...options.runs!.deviceTools()].map(tool => [tool.name, tool])).values()],
      deviceSessions: () => link.registry, egress: (envId) => new EgressProxy(envId),
      onRunEnded: (conversationId) => markWriteBackPending(store, conversationId),
    });
  }
  let scanLibrary = registerMigrationMethods(store, link);
  const librarySweep = setInterval(() => scanLibrary(), 1_000);
  librarySweep.unref();
  const entry: PairEntry = await pairing.startEntry(options.port, undefined, store.now);
  const services = (): DaemonServices => ({ store, identity, link, pairing, runs });
  await options.extend?.(services());

  await pairing.replaceUnservedCode();
  // A server nobody paired yet shows its first code right away (`abu pair --print-current`).
  if (listDevices(store).length === 0 && pairing.currentCode() === undefined) await pairing.newCode();

  let cleanupFailures = 0;
  let cleanupError: string | null = null;
  let cleaning: Promise<void> | undefined;
  const sweep = setInterval(() => {
    if (cleaning) return;
    cleaning = Promise.allSettled([pairing.sweep(), flushGateOperations(store, gate)]).then(results => {
      const failure = results.find(result => result.status === 'rejected');
      cleanupFailures = failure ? cleanupFailures + 1 : 0;
      cleanupError = failure ? String(failure.reason) : null;
      if (failure) console.warn('[daemon] pairing cleanup failed:', failure.reason);
    }).finally(() => { cleaning = undefined; });
    link.events.prune();
    pruneRequestResults(store);
  }, SWEEP_INTERVAL_MS);
  sweep.unref();

  const handler: AdminHandler = async (method, params) => {
    switch (method) {
      case 'status':
        return {
          version: options.versions.serverVersion,
          serverId: identity.serverId,
          name: identity.name,
          endpointId: identity.endpointId,
          port: entry.port,
          relay: gate?.config.relayUrl ?? null,
          devices: listDevices(store).length,
          connectedDevices: link.registry.connectedDeviceIds().size,
          cleanupFailures, cleanupError,
        };
      case 'pair.new':
        return pairing.newCode();
      case 'pair.current':
        return pairing.currentCode() ?? null;
      case 'devices.list':
        return listDevices(store).map((device) => ({
          deviceId: device.deviceId,
          name: device.name,
          type: device.type,
          pairedAt: device.pairedAt,
          lastSeenAt: device.lastSeenAt,
          connected: link.registry.connectedDeviceIds().has(device.deviceId),
        }));
      case 'devices.remove': {
        const deviceId = params.deviceId;
        if (typeof deviceId !== 'string' || !listDevices(store).some((device) => device.deviceId === deviceId)) {
          throw new AdminError(`没有编号为 ${String(deviceId)} 的设备`);
        }
        await removePairedDevices({ store, registry: link.registry, transfers: link.transfers, gate: () => gate }, [deviceId]);
        return { ok: true };
      }
      case 'config.setRelay': {
        const url = params.url;
        if (typeof url !== 'string') throw new AdminError('缺少连接服务地址');
        let config;
        try {
          config = selfDeployedGate(url);
        } catch (error) {
          throw new AdminError(`连接服务地址不正确：${(error as Error).message}`);
        }
        const next = new GateClient(config, identity.endpointKey, store.now);
        await next.registerServer();
        const generation = Number(getSetting(store, 'addressGeneration'));
        const gateEndpointId = await next.registerDomain(identity.addressKey, `${identity.addressLabel}.${config.zone}`, identity.endpointId, generation);
        setSetting(store, 'relayUrl', config.relayUrl);
        setSetting(store, 'gateEndpointId', gateEndpointId);
        setPrimaryRelay(store, config.relayUrl);
        gate = next;
        // The endpoint is bound with its relay list, so it is bound again with the new one.
        await link.stop();
        link = await startLink();
        scanLibrary = registerMigrationMethods(store, link);
        await options.extend?.(services());
        return { relay: config.relayUrl };
      }
    }
  };
  const admin: AdminSocket = await startAdminSocket(options.adminSocket, handler, adminGid);

  return {
    services,
    async stop() {
      clearInterval(librarySweep);
      clearInterval(sweep);
      await cleaning;
      await admin.close();
      await runs?.halt();
      await entry.close();
      await pairing.close();
      await link.stop();
      store.close();
    },
  };
}

export function daemonOptionsFrom(env: NodeJS.ProcessEnv, args: { dataDir?: string; adminSocket?: string; adminGroup?: string; port?: string }, serverVersion: string, workerPath: string): DaemonOptions {
  const port = Number(args.port ?? env.ABU_PORT ?? PAIR_TCP_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid port ${String(args.port ?? env.ABU_PORT)}`);
  const required = (name: string): string => {
    const value = env[name];
    if (!value) throw new Error(`${name} is not set`);
    return value;
  };
  return {
    dataDir: args.dataDir ?? env.ABU_DATA_DIR ?? DEFAULT_DATA_DIR,
    adminSocket: args.adminSocket ?? env.ABU_ADMIN_SOCKET ?? DEFAULT_ADMIN_SOCKET,
    adminGroup: args.adminGroup,
    port,
    versions: defaultVersions(serverVersion),
    runs: {
      envDriver: selectEnvDriver,
      imageVersion: required('ABU_ENV_IMAGE_VERSION'),
      workerPath,
      resourceDir: required('ABU_RESOURCE_DIR'),
      settings: () => {
        // The model and tool settings a worker runs with come from the desktop's library sync (W9).
        throw new Error('No desktop has synced its settings to this server yet');
      },
      // The computer-only tool definitions arrive with the desktop's migration (W9 `listDeviceTools`).
      deviceTools: () => [],
    },
  };
}
