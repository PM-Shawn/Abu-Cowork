import { mkdirSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { availableParallelism, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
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
import type { EnvDriver } from '../env/driver';
import { EgressProxy } from '../env/egressProxy';
import { envctlGrantAccess, RunscDriver } from '../env/runscDriver';
import { selectEnvDriver, selectProbeDriver } from '../env/select';
import { setTaskFolderGrant } from '../env/taskFolders';
import { AdminError, prepareAdminDirectory, startAdminSocket, type AdminHandler, type AdminSocket } from './adminSocket';
import { listDeviceTools } from './connectors';
import { registerRunMethods, RunService } from './runs';
import type { SelectConnectorDriver } from './runConnectors';
import { readMigratedConnectors, registerMigrationMethods } from './migration';
import { libraryStagingDirectory } from './library';
import { createCloudFolders, registerCloudFolderMethods } from './cloudFolders';
import { holdWorkingFolder } from './heldFolder';
import { createResults, registerResultMethods } from './results';
import { registerMirrorMethods } from './mirrors';
import { registerHandoffMethods } from './handoff';
import { applyFileOps } from './fileOps';
import { registerRemoteMethods } from './remote';
import { createUploads, registerUploadMethods, type Uploads } from './uploads';
import { createTasks, markWriteBackPending, registerTaskMethods } from './workspaces';
import { readWorkerSettings } from './workerSettings';
import { AutomationService } from '../scheduler/timer';
import { registerAutomationMethods } from '../scheduler/schedules';
import { WebhookTls } from '../scheduler/tls';
import { createWebhookHandler, createWebhookServer } from '../scheduler/webhooks';
import { RpcFailure } from '../link/rpcFailure';
import { RpcErrorCode } from '@abu/protocol';
import { reportUpdateHealth } from '../update/check';

export const DEFAULT_DATA_DIR = '/var/lib/abu';
// `/run/abu` belongs to abu-envctl (root, mode 1770), so the daemon keeps its own directory.
export const DEFAULT_ADMIN_SOCKET = '/run/abu-admin/admin.sock';
export const WORKER_FILENAME = 'abu-worker.mjs';
export const DAEMON_REQUIRED_ENV = {
  envImageVersion: 'ABU_ENV_IMAGE_VERSION',
  resourceDir: 'ABU_RESOURCE_DIR',
} as const;
export const REQUIRED_DAEMON_ENV_VARS = Object.values(DAEMON_REQUIRED_ENV);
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
  webhookOrigin?: string;
  acmeDirectoryUrl?: string;
  /**
   * Set while the supervisor tries this release after an update (`ABU_UPDATE_TRIAL=1`): once
   * everything serves, the daemon checks a worker and a task environment and reports health,
   * or stops. `{}` checks with the real environment driver and reports to the supervisor.
   */
  updateTrial?: Parameters<typeof reportUpdateHealth>[1];
}

export interface RunsConfig {
  envDriver: (dataDir: string) => EnvDriver;
  /** The driver of connector environments, chosen as the connector probe chooses it. */
  connectorDriver: SelectConnectorDriver;
  imageVersion: string;
  workerPath: string;
  resourceDir: string;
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

function absoluteDaemonPaths(options: DaemonOptions): DaemonOptions {
  return {
    ...options,
    dataDir: resolve(options.dataDir),
    adminSocket: resolve(options.adminSocket),
    runs: options.runs && { ...options.runs, workerPath: resolve(options.runs.workerPath), resourceDir: resolve(options.runs.resourceDir) },
  };
}

export async function startDaemon(input: DaemonOptions): Promise<Daemon> {
  const options = absoluteDaemonPaths(input);
  if (options.updateTrial && !options.runs) throw new Error('An update trial checks the task runtime, which this daemon does not run');
  const adminGid = prepareAdminDirectory(options.adminSocket, options.adminGroup);
  mkdirSync(options.dataDir, { recursive: true, mode: 0o750 });
  // Work in a task's folder returns here, a folder no task can move (`inFolder`).
  const startedIn = process.cwd();
  holdWorkingFolder(options.dataDir);
  const store = openStore(join(options.dataDir, 'abu.db'));
  // File changes of handoff steps that committed before the previous daemon stopped.
  applyFileOps(store);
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
  let automation: AutomationService | undefined;
  const address = () => gate && ({
    host: identity.addressLabel + '.' + gate.config.zone, addressKey: identity.addressKey,
    generation: Number(getSetting(store, 'addressGeneration')), gate,
  });
  const tls = new WebhookTls({ dataDir: options.dataDir, now: store.now, address, directoryUrl: options.acmeDirectoryUrl });
  const origin = () => {
    if (options.webhookOrigin) return options.webhookOrigin;
    const registered = address();
    if (!registered) throw new RpcFailure(RpcErrorCode.invalidParams, 'A registered server address is required for webhook callbacks');
    return 'https://' + registered.host;
  };
  const webhooks = {
    tokenHash: (id: string) => automation?.triggers.tokenHash(id),
    dispatch: async (id: string, payload: unknown) => { automation!.dispatch(id, payload); },
    now: store.now,
  };
  const browser = createWebhookHandler({ ...webhooks, context: () => tls.context() });
  function registerAutomations(link: LinkServices, service: AutomationService) {
    registerAutomationMethods(link.router, {
      schedules: service.schedules, triggers: service.triggers, origin, sourcesChanged: () => service.sources.refresh(),
      checkSource: source => service.sources.check(source),
      ensureCertificate: async () => { if (!options.webhookOrigin) await tls.ensureCertificate(); },
    });
  }
  /** The uploads of the running link services; each start of them replaces it. */
  let uploads: Uploads | null = null;
  const startLink = async () => {
    const started = await startLinkServices({ store, identity, versions: options.versions, bindPort: options.port, gate: () => gate, browser: () => browser });
    uploads?.stop();
    uploads = createUploads(store, started.transfers);
    registerUploadMethods(started.router, uploads);
    registerMirrorMethods(started.router, store, started.events);
    registerRemoteMethods(started.router, store, started.registry);
    const results = createResults(store, started.transfers);
    registerResultMethods(started.router, results);
    registerCloudFolderMethods(started.router, createCloudFolders(store, started.transfers));
    if (options.runs) {
      registerHandoffMethods(started.router, store, () => runs!, started.events, async (id) => (await results.changes(id)).changes);
      registerRunMethods(started.router, () => runs!);
      registerTaskMethods(started.router, createTasks(store, () => runs!, started.registry));
    }
    if (automation) registerAutomations(started, automation);
    return started;
  };
  let link = await startLink();
  const localWebhook = options.runs && options.webhookOrigin ? createWebhookServer(webhooks) : undefined;
  if (options.runs) {
    const envDriver = options.runs.envDriver(options.dataDir);
    // Set before RunService.start so leftover connector directories can request grantAccess on startup.
    setTaskFolderGrant(envDriver instanceof RunscDriver
      ? (_dataDir, root, id) => envctlGrantAccess({ workspace: { kind: root === 'cloud-folders' ? 'cloudFolder' : 'upload', id } })
      : undefined);
    runs = await RunService.start({
      store, events: () => link.events, envDriver, imageVersion: options.runs.imageVersion,
      cpus: availableParallelism(), totalMemoryBytes: totalmem(),
      workerPath: options.runs.workerPath, resourceDir: options.runs.resourceDir,
      // What the paired desktops synced, read again for each run.
      settings: () => readWorkerSettings(store), deviceTools: () => listDeviceTools(store),
      connectors: () => readMigratedConnectors(store), connectorDriver: options.runs.connectorDriver,
      deviceSessions: () => link.registry, egress: (envId) => new EgressProxy(envId),
      onRunEnded: (conversationId) => markWriteBackPending(store, conversationId),
    });
    automation = new AutomationService(store, runs, () => link.events);
    registerAutomations(link, automation);
    automation.start();
    if (localWebhook) {
      localWebhook.listen(7811, '127.0.0.1');
      await once(localWebhook, 'listening');
    }
  }
  const settingsSynced = () => runs?.settingsSynced();
  let scanLibrary = registerMigrationMethods(store, link, settingsSynced, options.runs?.imageVersion);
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
  let renewal: Promise<void> | undefined;
  let certificateRenewalError: string | null = null;
  const sweep = setInterval(() => {
    if (!renewal && automation && !options.webhookOrigin &&
        store.db.prepare("SELECT 1 FROM triggers WHERE location='cloud' AND webhook_secret_id IS NOT NULL LIMIT 1").get()) {
      renewal = Promise.allSettled([tls.renewIfDue()]).then(([result]) => {
        if (result.status === 'rejected') certificateRenewalError = String(result.reason);
        else if (result.value) certificateRenewalError = null;
      }).finally(() => { renewal = undefined; });
    }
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
          certificateRenewalError,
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
        scanLibrary = registerMigrationMethods(store, link, settingsSynced, options.runs?.imageVersion);
        await options.extend?.(services());
        return { relay: config.relayUrl };
      }
    }
  };
  const admin: AdminSocket = await startAdminSocket(options.adminSocket, handler, adminGid);

  const daemon: Daemon = {
    services,
    async stop() {
      clearInterval(librarySweep);
      clearInterval(sweep);
      automation?.stop();
      if (localWebhook) await new Promise<void>((resolve, reject) => localWebhook.close(err => err ? reject(err) : resolve()));
      await cleaning;
      await renewal;
      await admin.close();
      await runs?.halt();
      await entry.close();
      await pairing.close();
      await link.stop();
      uploads?.stop();
      store.close();
      holdWorkingFolder(startedIn);
    },
  };
  if (options.updateTrial && options.runs) {
    // The database is migrated, the link and the pairing entry listen, the admin socket answers
    // and the run queue has recovered. The supervisor keeps this release once the report
    // arrives; a release that cannot report stops serving, and the supervisor restores the
    // previous one when the process ends.
    let reported = false;
    try {
      await reportUpdateHealth({ store, link, ...options.runs }, options.updateTrial);
      reported = true;
    } finally {
      if (!reported) await daemon.stop();
    }
  }
  return daemon;
}

export function daemonOptionsFrom(env: NodeJS.ProcessEnv, args: { dataDir?: string; adminSocket?: string; adminGroup?: string; port?: string }, serverVersion: string, workerPath: string): DaemonOptions {
  if (env.ABU_WEBHOOK_ORIGIN) {
    const url = new URL(env.ABU_WEBHOOK_ORIGIN);
    if (url.protocol !== 'https:' || url.href !== url.origin + '/') throw new Error('ABU_WEBHOOK_ORIGIN must be an HTTPS origin');
  }
  const port = Number(args.port ?? env.ABU_PORT ?? PAIR_TCP_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid port ${String(args.port ?? env.ABU_PORT)}`);
  const required = (name: string): string => {
    const value = env[name];
    if (!value) throw new Error(`${name} is not set`);
    return value;
  };
  return absoluteDaemonPaths({
    dataDir: args.dataDir ?? env.ABU_DATA_DIR ?? DEFAULT_DATA_DIR,
    updateTrial: env.ABU_UPDATE_TRIAL === '1' ? {} : undefined,
    webhookOrigin: env.ABU_WEBHOOK_ORIGIN,
    acmeDirectoryUrl: env.ABU_ACME_DIRECTORY_URL,
    adminSocket: args.adminSocket ?? env.ABU_ADMIN_SOCKET ?? DEFAULT_ADMIN_SOCKET,
    adminGroup: args.adminGroup,
    port,
    versions: defaultVersions(serverVersion),
    runs: {
      envDriver: selectEnvDriver,
      connectorDriver: selectProbeDriver,
      imageVersion: required(DAEMON_REQUIRED_ENV.envImageVersion),
      workerPath,
      resourceDir: required(DAEMON_REQUIRED_ENV.resourceDir),
    },
  });
}
