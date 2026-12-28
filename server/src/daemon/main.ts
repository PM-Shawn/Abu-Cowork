import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
import { availableParallelism, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { PAIR_TCP_PORT } from '@abu/protocol';
import { listDevices } from '../store/devices';
import { createServerIdentity, setPrimaryRelay, type ServerIdentity } from '../store/identity';
import { deleteSetting, getSetting, setSetting } from '../store/settings';
import { openStore, type Store } from '../store/store';
import { removePairedDevices } from '../link/coreMethods';
import { GateClient, selfDeployedGate } from '../link/gate';
import { flushGateOperations } from '../link/gateOperations';
import { pruneRequestResults } from '../link/idempotency';
import { PairingService, type PairEntry } from '../link/pairing';
import { defaultVersions, startLinkServices, type LinkServices } from '../link/services';
import type { ServerVersions } from '../link/session';
import type { RuntimeEnvDriver } from '../env/driver';
import { EgressProxy } from '../env/egressProxy';
import { selectEnvDriver, selectProbeDriver } from '../env/select';
import { AdminError, prepareAdminDirectory, startAdminSocket, type AdminHandler, type AdminSocket } from './adminSocket';
import { listDeviceTools } from './connectors';
import { registerRunMethods, RunService, startedRunService } from './runs';
import type { SelectConnectorDriver } from './runConnectors';
import { readMigratedConnectors, registerMigrationMethods } from './migration';
import { BrowserLogins, registerBrowserLoginMethods } from './browserLogins';
import { registerBrowserTakeoverMethods } from './browserTakeover';
import { BrowserRelogin, registerBrowserReloginMethods, removeLeftoverSignInBrowsers } from './browserRelogin';
import { createLibrary, libraryStagingDirectory } from './library';
import { computerOfRun, createDeviceSkills, registerDeviceSkillMethods } from './deviceSkills';
import { registerTeamMethods } from './teams';
import { createCloudFolders, registerCloudFolderMethods } from './cloudFolders';
import { holdWorkingFolder } from './heldFolder';
import { createResults, registerResultMethods } from './results';
import { registerMirrorMethods } from './mirrors';
import { leaveDevices, leaveRemovedDevices } from './deviceRemoval';
import { registerHandoffMethods } from './handoff';
import { applyFileOps } from './fileOps';
import { registerInputMethods } from './inputMethods';
import { registerRemoteMethods } from './remote';
import { registerSnapshotMethod } from './snapshot';
import { createUploads, registerUploadMethods, type Uploads } from './uploads';
import { createTasks, markWriteBackPending, registerTaskMethods } from './workspaces';
import { registerRerunMethods } from './rerun';
import { registerTodoMethods } from './todoProposals';
import { readTimezone, readWorkerSettings } from './workerSettings';
import type { FileSource } from '@/types/trigger';
import { AutomationService } from '../scheduler/timer';
import { createConversationAutomations, type ConversationAutomations } from '../scheduler/conversationAutomations';
import { createAutomationChecks, registerAutomationMethods } from '../scheduler/schedules';
import { WebhookTls } from '../scheduler/tls';
import { createWebhookHandler, createWebhookServer } from '../scheduler/webhooks';
import { RpcFailure } from '../link/rpcFailure';
import { RpcErrorCode } from '@abu/protocol';
import { DockerDriver } from '../env/dockerDriver';
import { envctlAdoptRestored, envctlGrantAccess, RunscDriver } from '../env/runscDriver';
import { setTaskAccount } from '../env/taskAccess';
import { dockerRestoredFolderOwner, setRestoredFolderOwner, setTaskFolderGrant } from '../env/taskFolders';
import {
  localDiskSpace, localSpaceMeter, notifyLowSpace, registerManagementSettings, registerStorageMethods, startStorageMonitor, storageUsage, type SpaceMeter,
} from './storage';
import { registerBackupSettings, runAutoBackup } from '../backup/auto';
import { expireUndoPoint, recoverRestore, restoreBackup, undoRestore } from '../backup/restore';
import { createBackup, listBackups, pruneAutoBackups, pruneManualBackups, reconcileBackups } from '../backup/create';
import { pruneUpdateSnapshots } from '../update/install';
import { runMaintenance } from './maintenance';
import { reportUpdateHealth } from '../update/check';
import { UpdateManager } from '../update/manager';
import { registerBackupOperations } from '../backup/operations';
import { requireDesktop } from '../link/requireDesktop';
import type { MethodContext } from '../link/session';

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
  restart?: () => void;
  acmeDirectoryUrl?: string;
  /**
   * Set while the supervisor tries this release after an update (`ABU_UPDATE_TRIAL=1`): once
   * everything serves, the daemon checks a worker and a task environment and reports health,
   * or stops. `{}` checks with the real environment driver and reports to the supervisor.
   */
  updateTrial?: Parameters<typeof reportUpdateHealth>[1];
}

export interface RunsConfig {
  envDriver: (dataDir: string) => RuntimeEnvDriver;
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
  let trialPending = options.updateTrial !== undefined;
  const trialReady = trialPending ? Promise.withResolvers<void>() : undefined;
  if (trialPending && !options.runs) throw new Error('An update trial checks the task runtime, which this daemon does not run');
  const adminGid = prepareAdminDirectory(options.adminSocket, options.adminGroup);
  mkdirSync(options.dataDir, { recursive: true, mode: 0o750 });
  recoverRestore(options.dataDir);
  pruneUpdateSnapshots(options.dataDir);
  // Work in a task's folder returns here, a folder no task can move (`inFolder`).
  const startedIn = process.cwd();
  holdWorkingFolder(options.dataDir);
  const store = openStore(join(options.dataDir, 'abu.db'));
  // File changes of handoff steps that committed before the previous daemon stopped.
  applyFileOps(store);
  reconcileBackups(store);
  const browserLogins = new BrowserLogins(store);
  const deviceSkills = createDeviceSkills(store);
  deviceSkills.start();
  rmSync(libraryStagingDirectory(store), { recursive: true, force: true });
  // Offers live in memory: staged downloads and unfinished folder files of a previous run are
  // no longer anyone's. Upload chunks stay; their uploads resume.
  rmSync(join(options.dataDir, 'staging'), { recursive: true, force: true });
  const identity = createServerIdentity(store);
  let gate = gateFor(store, identity);
  async function registerRestoredAddress() {
    const relay = gate;
    if (!relay || getSetting(store, 'addressRegistrationPending') !== 'true') return;
    await relay.registerServer();
    const generation = Number(getSetting(store, 'addressGeneration'));
    const endpoint = await relay.registerDomain(identity.addressKey, identity.addressLabel + '.' + relay.config.zone, identity.endpointId, generation);
    if (gate === relay) store.transaction(() => {
      setSetting(store, 'gateEndpointId', endpoint);
      deleteSetting(store, 'addressRegistrationPending');
    });
  }
  const pairing = new PairingService({
    store,
    identity,
    versions: options.versions,
    gate: () => gate,
    primaryRelay: () => gate?.config.relayUrl,
    trialReady: trialReady?.promise,
  });
  let runs: RunService | undefined;
  let restoring = false;
  let freezingUpdate = false;
  let changingRelay = false;
  const driver = options.runs?.envDriver(options.dataDir);
  // Register before startup cleanup: runsc tasks and connectors write as uid 1000.
  setTaskFolderGrant(driver instanceof RunscDriver ? (_dataDir, root, id) =>
    envctlGrantAccess({ workspace: { kind: root === 'cloud-folders' ? 'cloudFolder' : 'upload', id } }) : undefined);
  // An upload and a restore write task folders as the daemon's account; tasks of both drivers run as 1000:1000.
  setTaskAccount(driver instanceof DockerDriver && process.getuid?.() === 0 ? { uid: 1000, gid: 1000 } : undefined);
  setRestoredFolderOwner(driver instanceof RunscDriver
    ? (_dataDir, root, id) => envctlAdoptRestored({ kind: root === 'cloud-folders' ? 'cloudFolder' : 'upload', id })
    : driver instanceof DockerDriver ? dockerRestoredFolderOwner(process.getuid?.()) : undefined);
  let stopStorage: (() => Promise<void>) | undefined;
  let resumeHandoffs: () => void;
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
    tokenHash: (id: string) => restoring || freezingUpdate || trialPending ? undefined : automation?.triggers.tokenHash(id),
    dispatch: async (id: string, payload: unknown) => {
      if (restoring || freezingUpdate || trialPending) throw new Error('Server maintenance in progress');
      automation!.dispatch(id, payload);
    },
    now: store.now,
  };
  const browser = createWebhookHandler({ ...webhooks, context: () => tls.context() });
  const automationServices = (service: AutomationService) => ({
    schedules: service.schedules, triggers: service.triggers, origin, sourcesChanged: () => service.sources.refresh(),
    checkSource: (source: FileSource) => service.sources.check(source),
    ensureCertificate: async () => { if (!options.webhookOrigin) await tls.ensureCertificate(); },
  });
  function registerAutomations(link: LinkServices, service: AutomationService) {
    registerAutomationMethods(link.router, automationServices(service));
  }
  let conversationAutomations: ConversationAutomations | undefined;
  const syncBrowserPermissions = async () => { await runs?.syncBrowserPermissions(); };
  const relogin = options.runs && driver ? new BrowserRelogin({
    store, logins: browserLogins, select: options.runs.connectorDriver, imageVersion: options.runs.imageVersion,
    totalMemoryBytes: driver.totalMemoryBytes, workerPath: options.runs.workerPath, resourceDir: options.runs.resourceDir,
    settings: () => readWorkerSettings(store),
    admit: signal => startedRunService(() => runs)().admitEnvironment(signal),
  }) : undefined;
  // An entry that was really removed closes the browser signing in to it; a clearing answered from the record of an
  // earlier request removes nothing and closes nothing.
  browserLogins.onDeleted = site => relogin?.siteCleared(site);
  /** The uploads of the running link services; each start of them replaces it. */
  let uploads: Uploads | null = null;
  /** The cloud folders of the running link services; each start of them replaces it. */
  let cloudFolders: ReturnType<typeof createCloudFolders> | null = null;
  const leaving = options.runs && driver ? (deviceIds: readonly string[]) => leaveDevices(store, startedRunService(() => runs)(), deviceIds) : undefined;
  const startLink = async () => {
    const started = await startLinkServices({ store, identity, versions: options.versions, bindPort: options.port,
      gate: () => gate, browser: () => browser, trialPending: () => trialPending, leaveDevices: leaving });
    uploads?.stop();
    uploads = createUploads(store, started.transfers);
    registerUploadMethods(started.router, uploads);
    registerMirrorMethods(started.router, store, started.events);
    registerRemoteMethods(started.router, store, started.registry);
    const results = createResults(store, started.transfers);
    registerResultMethods(started.router, results);
    cloudFolders = createCloudFolders(store, started.transfers, conversationId => runs?.hasLiveAttempt(conversationId) === true);
    registerCloudFolderMethods(started.router, cloudFolders);
    await cloudFolders.removeDeleted();
    registerBrowserLoginMethods(started.router, browserLogins);
    if (options.runs) {
      const service = startedRunService(() => runs);
      resumeHandoffs = registerHandoffMethods(started.router, store, service, started.events, async (id) => (await results.changes(id)).changes);
      registerRunMethods(started.router, () => runs);
      registerInputMethods(started.router, store, () => runs);
      registerSnapshotMethod(started.router, store, () => runs);
      registerTaskMethods(started.router, createTasks(store, service, started.registry));
      registerRerunMethods(started.router, store, service, uploads.freeBytes);
      registerTodoMethods(started.router, store);
      for (const method of ['devices.remove', 'devices.removeOthers', 'devices.signOut'] as const) {
        started.router.onCommitted(method, async () => {
          await syncBrowserPermissions();
          deviceSkills.devicesRemoved();
        });
      }
      registerDeviceSkillMethods(started.router, deviceSkills, started.transfers);
      registerTeamMethods(started.router, store);
      registerBrowserTakeoverMethods(started.router, service, started.transfers);
    }
    if (relogin) registerBrowserReloginMethods(started.router, relogin, started.transfers);
    if (automation) registerAutomations(started, automation);
    // The parallel runs shown are the ones the run service allows: a server without tasks sizes them against the host.
    registerManagementSettings(started.router, store, availableParallelism(), driver ? driver.totalMemoryBytes : totalmem());
    registerBackupSettings(started.router, store);
    return started;
  };
  let link = await startLink();
  let pauseDispatch = false, pauseAtBoundary = false;
  const updates = new UpdateManager({ store, events: () => link.events, version: options.versions.serverVersion,
    beforeSnapshot: async () => {
      if (restoring || changingRelay) throw new AdminError('服务器正在处理其他管理操作');
      freezingUpdate = true;
      await freezeWriters();
    },
    setUpdatePause: (paused, atBoundary = false) => {
      pauseDispatch = paused;
      pauseAtBoundary = atBoundary;
      runs?.setUpdatePause(paused, atBoundary);
    } });
  updates.register(link.router);
  const library = createLibrary(store, link.transfers, link.events.publishEvent);
  await library.start();
  const localWebhook = options.runs && options.webhookOrigin ? createWebhookServer(webhooks) : undefined;
  if (options.runs && driver) {
    // A sign-in browser belongs to one sign-in; none survives a daemon stop.
    await removeLeftoverSignInBrowsers(options.dataDir, options.runs.connectorDriver, line => console.warn(line));
    runs = await RunService.start({
      store, browserLogins, library: () => library, automations: () => conversationAutomations!, deviceSkills, events: () => link.events, envDriver: driver, imageVersion: options.runs.imageVersion,
      // Environments, the parallel runs and reclaiming fit the memory the runtime has.
      cpus: availableParallelism(), totalMemoryBytes: driver.totalMemoryBytes,
      workerPath: options.runs.workerPath, resourceDir: options.runs.resourceDir,
      // What the paired desktops synced, read again for each run.
      settings: () => readWorkerSettings(store), deviceTools: () => listDeviceTools(store),
      connectors: () => readMigratedConnectors(store), connectorDriver: options.runs.connectorDriver,
      deviceSessions: () => link.registry, egress: (envId) => new EgressProxy(envId),
      onRunEnded: (conversationId) => markWriteBackPending(store, conversationId),
    }, pauseDispatch || trialPending);
    runs.setUpdatePause(pauseDispatch || trialPending, pauseAtBoundary);
    leaveRemovedDevices(store, runs);
    resumeHandoffs!();
    automation = new AutomationService(store, runs, () => link.events);
    const automationParts = automationServices(automation);
    conversationAutomations = createConversationAutomations({
      ...automationParts, checks: createAutomationChecks(store, automationParts),
      timezone: () => readTimezone(store), computer: runId => computerOfRun(store, runId), changed: kind => link.events.publishEvent('automations.changed', null, { kind }),
    });
    registerAutomations(link, automation);
    if (!trialPending) automation.start();
    if (localWebhook) {
      localWebhook.listen(7811, '127.0.0.1');
      await once(localWebhook, 'listening');
    }
  }
  const meter: SpaceMeter = driver instanceof DockerDriver
    ? { environmentBytes: async id => ({ bytes: await driver.writableBytes(id), includesWorkspace: false, initialWorkspaceBytes: 0, projectQuota: false }), workspaceBytes: localSpaceMeter(store.dataDir).workspaceBytes }
    : driver instanceof RunscDriver ? driver.meter : localSpaceMeter(store.dataDir);
  const registerStorage = () => {
    if (!runs || !driver) {
      link.router.register('storage.usage', (_params, context) => {
        requireDesktop(context);
        return storageUsage(store, meter);
      });
      return;
    }
    const service = runs;
    // A delete has the monitor clean its conversation at once; the monitor is made from the methods' sweep.
    let cleanDeletedNow = () => false;
    const cleanDeleted = registerStorageMethods(link.router, store, service, driver, meter, () => cleanDeletedNow(), link.events.viewers);
    const monitor = startStorageMonitor(store, link.events, {
      cleanDeleted, failRun: (id, reason, stopEnvironment) => service.failForDisk(id, reason, stopEnvironment), meter,
      diskSpace: () => localDiskSpace(store.dataDir),
    });
    cleanDeletedNow = monitor.cleanDeletedNow;
    stopStorage = monitor;
  };
  registerStorage();
  const settingsSynced = () => runs?.settingsSynced();
  let scanLibrary = registerMigrationMethods(store, link, settingsSynced, options.runs?.imageVersion, syncBrowserPermissions, library);
  const librarySweep = setInterval(() => scanLibrary(), 1_000);
  librarySweep.unref();
  const entry: PairEntry = await pairing.startEntry(options.port, undefined);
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
    if (trialPending) return;
    if (!renewal && automation && !options.webhookOrigin &&
        store.db.prepare("SELECT 1 FROM triggers WHERE location='cloud' AND webhook_secret_id IS NOT NULL LIMIT 1").get()) {
      renewal = Promise.allSettled([tls.renewIfDue()]).then(([result]) => {
        if (result.status === 'rejected') certificateRenewalError = String(result.reason);
        else if (result.value) certificateRenewalError = null;
      }).finally(() => { renewal = undefined; });
    }
    if (cleaning) return;
    cleaning = runMaintenance({
      pairingSweep: () => pairing.sweep(),
      gateOperations: () => flushGateOperations(store, gate),
      addressRegistration: registerRestoredAddress,
      autoBackup: () => runAutoBackup(store, {
        productVersion: options.versions.serverVersion, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, downloads: link.transfers,
        onLowSpace: bytes => notifyLowSpace(store, link.events, bytes),
        onFailed: () => link.events.publishEvent('backup.autoFailed', null, { failedAt: store.now() }),
      }),
      undoExpiry: () => expireUndoPoint(store),
      manualBackupExpiry: () => pruneManualBackups(store, link.transfers),
      autoBackupExpiry: () => pruneAutoBackups(store, link.transfers),
      deletedCloudFolders: () => cloudFolders?.removeDeleted(),
    }).then(error => {
      cleanupFailures = error ? cleanupFailures + 1 : 0;
      cleanupError = error;
    }).finally(() => { cleaning = undefined; });
    link.events.prune();
    pruneRequestResults(store);
    runs?.expireMoves();
  }, SWEEP_INTERVAL_MS);
  sweep.unref();
  const updateTimer = setInterval(() => {
    if (trialPending) return;
    void updates.poll().then(undefined, error => console.error('[daemon] update check failed:', error));
  }, SWEEP_INTERVAL_MS);
  updateTimer.unref();

  async function freezeWriters(context?: MethodContext) {
    runs?.beginShutdown();
    // The sign-in browser closes and the requests for one are answered now: the requests below finish without them.
    const signInClosed = relogin?.stop();
    const drained = link.registry.quiesce(context);
    clearInterval(librarySweep);
    clearInterval(sweep);
    clearInterval(updateTimer);
    automation?.stop();
    uploads?.stop();
    await drained;
    if (restoring) await updates.stop();
    await stopStorage?.();
    await cleaning;
    await renewal;
    await signInClosed;
    await runs?.halt();
    await Promise.all([entry.close(), pairing.close()]);
    if (localWebhook?.listening) await new Promise<void>((resolve, reject) => localWebhook.close(err => err ? reject(err) : resolve()));
  }

  const lifecycle = (afterReply: (work: () => void) => void, context?: MethodContext) => ({
    async stopRuns() {
      if (!options.restart) throw new AdminError('当前服务器启动方式不支持恢复后重启');
      if (!runs && store.db.prepare(`SELECT 1 FROM task_environments
        UNION ALL SELECT 1 FROM runs WHERE env_state!='none'
        UNION ALL SELECT 1 FROM settings WHERE key GLOB 'run:remove-environment:*' LIMIT 1`).get()) {
        throw new AdminError('恢复备份需要启动任务环境服务');
      }
      if (changingRelay || restoring || freezingUpdate || ['waitingForTasks', 'downloading', 'installing'].includes(updates.status().state)) {
        throw new AdminError('服务器正在处理其他管理操作');
      }
      restoring = true;
      let ready = false;
      try {
        await freezeWriters(context);
        await runs?.disposeRestoreEnvironments();
        ready = true;
      } finally { if (!ready) afterReply(options.restart); }
    },
    restart() { afterReply(options.restart!); },
  });
  const registerBackups = () => registerBackupOperations(link.router, store, link.transfers, context => lifecycle(context.afterReply, context));
  registerBackups();
  const manage: AdminHandler = async (method, params, afterReply) => {
    if (restoring) throw new AdminError('服务器正在恢复备份');
    switch (method) {
      case 'update.status': return updates.status();
      case 'update.start': {
        if (params.mode !== 'whenIdle' && params.mode !== 'now') throw new AdminError('更新方式无效');
        return updates.start(params.mode);
      }
      case 'update.cancel': return updates.cancel();
      case 'backup.undoRestore': return { dataEpoch: await undoRestore(store, lifecycle(afterReply)) };
      case 'backup.restore': {
        if (typeof params.file !== 'string' || typeof params.identity !== 'string' || !params.identity.startsWith('AGE-SECRET-KEY-1')) throw new AdminError('备份文件或 age 身份格式错误');
        return { dataEpoch: await restoreBackup(store, params.file, params.identity, lifecycle(afterReply)) };
      }
      case 'storage.usage': return storageUsage(store, meter);
      case 'backup.list': return listBackups(store);
      case 'backup.create': return createBackup(store, 'manual', { productVersion: options.versions.serverVersion });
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
        await removePairedDevices({ store, registry: link.registry, transfers: link.transfers, gate: () => gate, leaveDevices: leaving }, [deviceId]);
        await syncBrowserPermissions();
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
        // The endpoint is bound with its relay list, so it is bound again with the new one. No sign-in browser opens
        // for the connections that are about to be replaced.
        try {
          await relogin?.suspend();
          await stopStorage?.();
          await link.stop();
          link = await startLink();
        } finally {
          relogin?.resume();
        }
        updates.register(link.router);
        registerBackups();
        registerStorage();
        library.reconnect(link.transfers, link.events.publishEvent);
        scanLibrary = registerMigrationMethods(store, link, settingsSynced, options.runs?.imageVersion, syncBrowserPermissions, library);
        await options.extend?.(services());
        return { relay: config.relayUrl };
      }
    }
  };
  const handler: AdminHandler = async (method, params, afterReply) => {
    if (freezingUpdate || restoring || link.registry.quiescing) throw new AdminError('服务器正在处理其他管理操作');
    if (method === 'backup.restore' || method === 'backup.undoRestore') return manage(method, params, afterReply);
    if (method === 'config.setRelay') {
      if (changingRelay || restoring) throw new AdminError('服务器正在处理其他管理操作');
      changingRelay = true;
    }
    const finish = link.registry.beginActivity();
    try { return await manage(method, params, afterReply); }
    finally {
      finish();
      if (method === 'config.setRelay') changingRelay = false;
    }
  };
  const admin: AdminSocket = await startAdminSocket(options.adminSocket, handler, adminGid);

  const daemon: Daemon = {
    services,
    async stop() {
      runs?.beginShutdown();
      // The sign-in browser closes and the requests for one are answered now: the requests below finish without them.
      const signInClosed = relogin?.stop();
      const drained = link.registry.quiesce();
      clearInterval(librarySweep);
      clearInterval(sweep);
      clearInterval(updateTimer);
      automation?.stop();
      await drained;
      await stopStorage?.();
      await updates.stop();
      if (localWebhook?.listening) await new Promise<void>((resolve, reject) => localWebhook.close(err => err ? reject(err) : resolve()));
      await cleaning;
      await renewal;
      await admin.close();
      await entry.close();
      await pairing.close();
      await link.stop();
      uploads?.stop();
      await signInClosed;
      await runs?.halt();
      if (store.db.isOpen) store.close();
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
    // Until the supervisor commits the trial, a rollback restores the data snapshot taken before
    // the update, so sessions, pairing, automations and runs wait. Both supervisors remove this
    // marker only after committing a successful trial.
    const pending = join(options.dataDir, 'update', 'pending');
    const signal = AbortSignal.timeout(120_000);
    while (existsSync(pending)) await delay(100, undefined, { signal });
    // Committed: no rollback restores the snapshot of this update any more.
    pruneUpdateSnapshots(options.dataDir);
    trialPending = false;
    automation?.start();
    runs?.setUpdatePause(pauseDispatch, pauseAtBoundary);
    trialReady?.resolve();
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
    restart: () => process.exit(1),
    webhookOrigin: env.ABU_WEBHOOK_ORIGIN,
    acmeDirectoryUrl: env.ABU_ACME_DIRECTORY_URL,
    adminSocket: args.adminSocket ?? env.ABU_ADMIN_SOCKET ?? DEFAULT_ADMIN_SOCKET,
    adminGroup: args.adminGroup ?? env.ABU_ADMIN_GROUP,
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
