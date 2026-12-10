import type { methods } from '@abu/protocol';
import type { z } from 'zod';
import { mcpManager } from '@/core/mcp/client';
import { useMCPStore } from '@/stores/mcpStore';
import { useSettingsStore, type SettingsState } from '@/stores/settingsStore';
import { expandConfigEnvVars } from '@/utils/envExpansion';
import { resolvePluginConfiguration } from '@/core/plugin/configuration';
import { getSecret, SECRET_KEYS } from '@/utils/secretStore';
import { invokeCloud } from './bridge';
import { createHlc, type Hlc } from './hlc';
import { createLibrarySync, newLibraryState, type LibraryFile } from './librarySync';
import type { CloudConnection } from './connection';
import type { HelloResult, PairedServer } from './client';
import { rebuildMemoryIndexAt } from '@/core/memdir/write';

type MigrationParams = z.output<typeof methods['migration.apply']['params']>;
type MigrationResult = z.output<typeof methods['migration.apply']['result']>;
type Connector = z.output<typeof methods['connectors.probe']['params']>['connector'];
type ProbeResult = z.output<typeof methods['connectors.probe']['result']>;
type Options = Omit<MigrationParams, 'clientRequestId'>;
type DeviceConnector = NonNullable<Options['deviceTools']>[number];
type Provider = Exclude<NonNullable<Options['providers']>[number], { deleted: true }>;

export interface MigrationSources {
  files: LibraryFile[];
  providers: (Omit<Provider, 'hlc' | 'deleted'> & { name: string })[];
  connectors: { id: string; definition: Connector; tools: DeviceConnector['tools'] }[];
  sitePermissions: Readonly<Record<string, 'allowed' | 'denied'>>;
}

export interface CloudExclusions {
  providers: string[];
  connectors: string[];
}

export interface MigrationLedger {
  providers?: Record<string, string>;
  connectors?: Record<string, string>;
  sitePermissions?: Record<string, string>;
  localOnly?: string[];
  tools?: string;
}

export function fileCategory(path: string): 'memory' | 'skills' | 'agents' {
  const parts = path.split('/');
  const category = parts[0] === 'projects' ? parts[2] : parts[0];
  if (category !== 'memory' && category !== 'skills' && category !== 'agents') throw new Error('Invalid library category');
  return category;
}

export function buildMigrationManifest(sources: MigrationSources) {
  const memory = sources.files.filter(file => fileCategory(file.path) === 'memory').length;
  return {
    ...sources,
    counts: {
      memory, skillsAndAgents: sources.files.length - memory,
      providers: sources.providers.length, connectors: sources.connectors.length,
      sitePermissions: Object.keys(sources.sitePermissions).length,
    },
  };
}

async function providerSource(id: string, name: string, key: string, value: { apiKey: string }) {
  const { apiKey: _apiKey, ...config } = value;
  const secret = await getSecret(key);
  return { id, name, config, secrets: secret ? { apiKey: secret } : {} } as MigrationSources['providers'][number];
}

export async function readMigrationSources(settings: SettingsState = useSettingsStore.getState()): Promise<MigrationSources> {
  const providerPromises = settings.providers
    .filter(provider => provider.source !== 'managed' && (provider.userAdded || provider.source === 'custom' || !!provider.apiKey))
    .map(provider => providerSource(provider.id, provider.name, SECRET_KEYS.provider(provider.id), provider));
  const { webSearch, imageGen } = settings.auxiliaryServices;
  if (webSearch) providerPromises.push(providerSource(SECRET_KEYS.auxWebSearch, webSearch.provider, SECRET_KEYS.auxWebSearch, webSearch));
  if (imageGen) providerPromises.push(providerSource(SECRET_KEYS.auxImageGen, imageGen.model, SECRET_KEYS.auxImageGen, imageGen));
  for (const backend of settings.imageGeneration.backends) {
    const key = SECRET_KEYS.imageGenBackend(backend.id);
    providerPromises.push(providerSource(key, backend.name, key, backend));
  }
  const connectorPromises = Object.entries(useMCPStore.getState().servers).map(async ([id, { config }]) => {
    const expanded = await expandConfigEnvVars((await resolvePluginConfiguration(config)).config);
    const { name, enabled, timeout } = expanded;
    const definition: Connector = expanded.transport === 'http' || (expanded.url && !expanded.command)
      ? { transport: 'http', name, enabled, timeout, url: expanded.url!, headers: expanded.headers }
      : { transport: 'stdio', name, enabled, timeout, command: expanded.command!, env: expanded.env, args: expanded.args };
    const tools = mcpManager.getServerTools(config.name).map(({ name, description, inputSchema }) => ({
      name, description, inputSchema: JSON.parse(JSON.stringify(inputSchema)) as DeviceConnector['tools'][number]['inputSchema'],
    }));
    return { id, definition, tools };
  });
  const [files, providers, connectors] = await Promise.all([
    invokeCloud<LibraryFile[]>('library.snapshot'),
    Promise.all(providerPromises),
    Promise.all(connectorPromises),
  ]);
  return { files, providers, connectors, sitePermissions: settings.browserSitePermissions };
}

async function fingerprint(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

type LibraryState = ReturnType<typeof newLibraryState>;
interface MigrationState {
  cloudExclusions: CloudExclusions;
  ledger: MigrationLedger;
  library: LibraryState;
  settingsClock?: Hlc;
  epoch: string;
}

const stateKey = (server: PairedServer) => `abu-cloud-library:${server.serverId}:${server.deviceId}`;
const requestId = () => crypto.randomUUID();

function savedState(server: PairedServer): MigrationState | null {
  const value = localStorage.getItem(stateKey(server));
  return value ? JSON.parse(value) as MigrationState : null;
}

export function migrationRequired(connection: CloudConnection): boolean {
  const { server } = connection.getSnapshot();
  return !!server && !savedState(server);
}

function activeServer(connection: CloudConnection) {
  const { server } = connection.getSnapshot();
  const clock = connection.connectionClock();
  if (!server || !clock) throw new Error('The cloud server is disconnected');
  return { server, ...clock };
}

function migrationPort(connection: CloudConnection) {
  return {
    send: (params: Options) => connection.call('migration.apply', { ...params, clientRequestId: requestId() }),
    probe: (connector: Connector) => connection.call('connectors.probe', { connector, clientRequestId: requestId() }),
  };
}

async function upload(connection: CloudConnection, { path, sha256, size }: LibraryFile): Promise<string> {
  const header = await connection.call('library.files.put', { path, sha256, size, clientRequestId: requestId() });
  const reply = await invokeCloud<{ ok: true } | { ok: false; reason: string }>('bulk.upload', { path, header });
  if (!reply.ok) throw new Error(`Library upload rejected: ${reply.reason}`);
  return header.transferId;
}

export async function confirmMigration(connection: CloudConnection, sources: MigrationSources, cloudExclusions: CloudExclusions) {
  const { server, hello, correction } = activeServer(connection);
  const clock = createHlc(server.deviceId, Date.now, undefined, correction);
  const port = migrationPort(connection);
  const { ledger, deviceTools } = await syncMigrationSettings(sources, cloudExclusions, {}, clock.tick, port);
  for (const file of sources.files) {
    const result = await port.send({ deviceTools, [fileCategory(file.path)]: [{ ...file, transferId: await upload(connection, file) }] });
    if (result.items.some(item => item.status === 'failed')) throw new Error('Library file was rejected');
  }
  const state: MigrationState = {
    cloudExclusions, ledger, library: { ...newLibraryState(sources.files), correction },
    settingsClock: clock.latest(), epoch: hello.dataEpoch,
  };
  localStorage.setItem(stateKey(server), JSON.stringify(state));
  desktopSync.get(connection)?.();
  return ledger.localOnly ?? [];
}

const desktopSync = new WeakMap<CloudConnection, () => void>();

export function installDesktopLibrarySync(connection: CloudConnection): void {
  if (desktopSync.has(connection)) return;
  let queued = false;
  let running = false;
  let settingsChanged = true;
  let pullRequested = true;
  let lastHello: HelloResult | null = null;
  async function drain() {
    if (running) return;
    running = true;
    try {
      while (queued) {
        queued = false;
        const { server, status } = connection.getSnapshot();
        if (!server) continue;
        const stored = savedState(server);
        if (!stored) continue;
        const save = () => localStorage.setItem(stateKey(server), JSON.stringify(stored));
        const library = createLibrarySync(server.deviceId, Date.now, {
          snapshot: () => invokeCloud('library.snapshot'),
          async apply(change, header, expectedSha256) {
            if (change.deleted) {
              return invokeCloud<boolean>('library.apply', { path: change.path, bytes: null, expectedSha256 });
            } else {
              if (!header || header.kind !== 'download') throw new Error('Library download was not offered');
              const bytes = await invokeCloud<Uint8Array>('bulk.download', { server, header });
              if (bytes.length !== change.size) throw new Error('Library download size does not match');
              return invokeCloud<boolean>('library.apply', { path: change.path, bytes, sha256: change.sha256, expectedSha256 });
            }
          },
          rebuildMemoryIndex: rebuildMemoryIndexAt,
          upload: file => upload(connection, file),
          pull: since => connection.call('library.pull', { since }),
          push: changes => connection.call('library.push', { changes, clientRequestId: requestId() }),
          save(state) { stored.library = state; save(); },
        }, stored.library);
        const connectionTime = status === 'connected' ? connection.connectionClock() : null;
        if (!connectionTime) {
          await library.capture();
          continue;
        }
        const { hello, correction } = connectionTime;
        const reconnected = hello !== lastHello;
        const pull = pullRequested || reconnected;
        pullRequested = false;
        await library.synchronize(reconnected ? Date.now() + correction : undefined, hello.dataEpoch, pull);
        if (settingsChanged || reconnected) {
          settingsChanged = false;
          const prior = stored.epoch === hello.dataEpoch ? stored.ledger : {};
          const clock = createHlc(server.deviceId, Date.now, stored.settingsClock, stored.library.correction);
          const sources = await readMigrationSources();
          const { ledger } = await syncMigrationSettings(sources, stored.cloudExclusions, prior, clock.tick, migrationPort(connection));
          stored.ledger = ledger;
          stored.settingsClock = clock.latest();
          stored.epoch = hello.dataEpoch;
          save();
        }
        lastHello = hello;
      }
    } finally {
      running = false;
    }
  }
  const schedule = () => {
    queued = true;
    void drain().then(undefined, () => {
      settingsChanged = true;
      pullRequested = true;
      if (connection.getSnapshot().status === 'connected') reportError(new Error('Cloud library synchronization failed'));
    });
  };
  const updateSettings = () => { settingsChanged = true; schedule(); };
  desktopSync.set(connection, schedule);
  connection.subscribe(schedule);
  connection.onEvent(event => {
    if (event.type !== 'library.changed') return;
    pullRequested = true;
    schedule();
  });
  useSettingsStore.subscribe((next, previous) => {
    if (next.providers !== previous.providers || next.auxiliaryServices !== previous.auxiliaryServices
      || next.imageGeneration !== previous.imageGeneration || next.browserSitePermissions !== previous.browserSitePermissions) updateSettings();
  });
  useMCPStore.subscribe(updateSettings);
  setInterval(schedule, 1_000);
}

export async function syncMigrationSettings(
  sources: MigrationSources, exclusions: CloudExclusions, prior: MigrationLedger, tick: () => Hlc,
  deps: { send(params: Options): Promise<MigrationResult>; probe(connector: Connector): Promise<ProbeResult> },
): Promise<{ ledger: MigrationLedger; result: MigrationResult; deviceTools: DeviceConnector[] }> {
  const providers = new Map<string, string>();
  const connectors = new Map<string, string>();
  const sitePermissions = new Map<string, string>();
  const localOnly = new Set<string>();
  const options: Required<Pick<Options, 'providers' | 'connectors' | 'sitePermissions' | 'deviceTools'>> = {
    providers: [], connectors: [], sitePermissions: [], deviceTools: [],
  };
  for (const entry of sources.providers) {
    if (exclusions.providers.includes(entry.id)) continue;
    const hash = await fingerprint(entry);
    providers.set(entry.id, hash);
    if (hash !== prior.providers?.[entry.id]) {
      options.providers.push({ id: entry.id, config: entry.config, secrets: entry.secrets, hlc: tick() });
    }
  }
  for (const { id, definition, tools } of sources.connectors) {
    if (exclusions.connectors.includes(id)) {
      localOnly.add(id);
      options.deviceTools.push({ connectorId: id, name: definition.name, reason: 'userExcluded', tools });
      continue;
    }
    const hash = await fingerprint(definition);
    connectors.set(id, hash);
    const previous = prior.connectors?.[id] === hash;
    const probeDefinition = definition.transport === 'http'
      ? { transport: 'http' as const, name: definition.name, url: new URL(definition.url).origin }
      : stdioProbeConfig(definition);
    const onDevice = previous ? prior.localOnly?.includes(id) : (await deps.probe(probeDefinition)).status === 'localOnly';
    if (onDevice) {
      localOnly.add(id);
      options.deviceTools.push({ connectorId: id, name: definition.name, reason: 'localOnly', tools });
    } else if (!previous) {
      options.connectors.push({ id, connector: definition, hlc: tick() });
    }
  }
  for (const [site, verdict] of Object.entries(sources.sitePermissions)) {
    sitePermissions.set(site, verdict);
    if (prior.sitePermissions?.[site] !== verdict) options.sitePermissions.push({ id: site, site, verdict, hlc: tick() });
  }
  for (const id of Object.keys(prior.providers ?? {})) {
    if (!providers.has(id) && !exclusions.providers.includes(id)) options.providers.push({ id, hlc: tick(), deleted: true });
  }
  for (const id of Object.keys(prior.connectors ?? {})) {
    if (prior.localOnly?.includes(id)) continue;
    if (!connectors.has(id) && !exclusions.connectors.includes(id)) options.connectors.push({ id, hlc: tick(), deleted: true });
  }
  for (const id of Object.keys(prior.sitePermissions ?? {})) {
    if (!sitePermissions.has(id)) options.sitePermissions.push({ id, hlc: tick(), deleted: true });
  }
  let tools = await fingerprint(options.deviceTools);
  const changed = tools !== prior.tools || Object.values(options).some(entries => entries !== options.deviceTools && entries.length > 0);
  const result = changed ? await deps.send(options) : { items: [] };
  let placementChanged = false;
  for (const item of result.items) {
    if (item.category === 'connectors' && item.status === 'localOnly' && 'id' in item.item) {
      const id = item.item.id;
      const source = sources.connectors.find(connector => connector.id === id);
      if (!source) throw new Error('Server returned a connector outside the migration manifest');
      localOnly.add(id);
      options.deviceTools.push({ connectorId: id, name: source.definition.name, reason: 'localOnly', tools: source.tools });
      placementChanged = true;
    }
  }
  if (placementChanged) {
    await deps.send({ deviceTools: options.deviceTools });
    tools = await fingerprint(options.deviceTools);
  }
  return {
    result, deviceTools: options.deviceTools,
    ledger: {
      providers: Object.fromEntries(providers), connectors: Object.fromEntries(connectors),
      sitePermissions: Object.fromEntries(sitePermissions), localOnly: [...localOnly], tools,
    },
  };
}

function stdioProbeConfig(definition: Extract<Connector, { transport: 'stdio' }>): Connector {
  const { command, name } = definition;
  const args = definition.args ?? [];
  const knownLauncher = ['npx', 'uvx', 'pipx', 'bunx', 'docker'].includes(command);
  const packageName = /^(@[\w.-]+\/)?[\w.-]+(?:@[\w.+^~-]+)?$/u;
  const allowedFlags = new Set(['-y', '--yes', '--rm', '-i']);
  const publicArgs: string[] = [];
  for (const arg of args) {
    if (knownLauncher && allowedFlags.has(arg)) {
      publicArgs.push(arg);
      continue;
    }
    if (knownLauncher && arg === 'run' && publicArgs.length === 0 && ['pipx', 'docker'].includes(command)) {
      publicArgs.push(arg);
      continue;
    }
    if (knownLauncher && !arg.startsWith('-') && packageName.test(arg)) publicArgs.push(arg);
    else if (!knownLauncher && /^(?:\/|[a-z]:[\\/])/iu.test(arg)) publicArgs.push(arg);
    break;
  }
  return { transport: 'stdio', name, command, args: publicArgs };
}
