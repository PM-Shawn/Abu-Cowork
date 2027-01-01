import { CAPABILITIES, type methods } from '@abu/protocol';
import type { z } from 'zod';
import { isFirstPartyMCPServer } from '@/core/agent/mcpDiscovery';
import { agentRegistry } from '@/core/agent/registry';
import { pluginActivationRecordsReady } from '@/core/plugin/activationPolicy';
import { useDiscoveryStore } from '@/stores/discoveryStore';
import { usePluginStore } from '@/stores/pluginStore';
import { mcpManager } from '@/core/mcp/client';
import { useMCPStore } from '@/stores/mcpStore';
import { useSettingsStore, type SettingsState } from '@/stores/settingsStore';
import { expandConfigEnvVars } from '@/utils/envExpansion';
import { resolvePluginConfiguration } from '@/core/plugin/configuration';
import { deleteSecret, getSecret, SECRET_KEYS } from '@/utils/secretStore';
import { CloudHostError, invokeCloud } from './bridge';
import { createHlc, type Hlc } from './hlc';
import { createLibrarySync, newLibraryState, projectFilter, type LibraryFile, type LibrarySnapshot } from './librarySync';
import { waitForProjectStartup } from '@/core/memdir/projectAccess';
import type { CloudConnection } from './connection';
import { CloudDisconnectedError, type CloudClient, type HelloResult, type PairedServer } from './client';
import { rebuildMemoryIndexAt } from '@/core/memdir/write';
import { getResolvedLocale } from '@/i18n';

type MigrationParams = z.output<typeof methods['migration.apply']['params']>;
type MigrationResult = z.output<typeof methods['migration.apply']['result']>;
type Connector = z.output<typeof methods['connectors.probe']['params']>['connector'];
type ProbeResult = z.output<typeof methods['connectors.probe']['result']>;
type Options = Omit<MigrationParams, 'clientRequestId'>;
type DeviceConnector = NonNullable<Options['deviceTools']>[number];
type Provider = Exclude<NonNullable<Options['providers']>[number], { deleted: true }>;
type SettingChange = z.output<typeof methods['settings.pull']['result']>['changes'][number];
type Category = SettingChange['category'];
type EditCategory = Category | 'preferences';
type Preferences = NonNullable<Options['preferences']>['values'];
/** The one item a desktop's preferences are acknowledged as in `migration.apply`. */
const PREFERENCES_ID = 'values';

export interface MigrationSources {
  projects?: MigrationParams['projects'];
  files: (LibraryFile & { migrated?: boolean; edited?: boolean; editedAt?: number })[];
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
  preferences?: string;
}

/** The experts of plugins that are switched off. Their files stay in the library, which the server has as well. */
function expertsSwitchedOff(): string[] {
  if (!pluginActivationRecordsReady()) return [];
  return agentRegistry.getAvailableAgents({ includeDisabledPlugins: true }).map(({ name }) => name).filter(name => !agentRegistry.has(name));
}

/**
 * The settings that shape how a task runs, as this desktop runs with them: the language
 * resolved, the experts of a plugin that is off among the disabled ones, values left
 * unset absent. Interface state, the window, appearance, shortcuts, this computer's paths
 * and the tools a server task cannot use (sandbox, computer control) stay on the desktop.
 * A server refuses preferences it does not know, so those that came with a capability go
 * only to servers with it.
 */
export function readTaskPreferences(settings: SettingsState, capabilities: readonly string[] = CAPABILITIES): Preferences {
  const { defaultId, watermark } = settings.imageGeneration;
  return JSON.parse(JSON.stringify({
    browserPermissionConfigV2: settings.browserPermissionConfigV2,
    activeModel: settings.activeModel,
    maxOutputTokens: settings.maxOutputTokens,
    contextWindowSize: settings.contextWindowSize,
    agentMaxTurns: settings.agentMaxTurns,
    language: getResolvedLocale(settings.language),
    disabledSkills: settings.disabledSkills,
    disabledAgents: [...new Set([...settings.disabledAgents, ...expertsSwitchedOff()])],
    labs: settings.labs,
    permissionMode: settings.permissionMode,
    soul: { proactivity: settings.soul.proactivity },
    soulInitialized: settings.soulInitialized,
    safety: settings.safety,
    ...(capabilities.includes('images') && { imageService: { defaultId, watermark } }),
    ...(capabilities.includes('conversationTools') && { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
  })) as Preferences;
}

/** Abu's personality, one file beside the folders of the library. */
const SOUL_FILE = 'SOUL.md';

export function fileCategory(path: string): 'memory' | 'skills' | 'agents' | 'soul' {
  if (path === SOUL_FILE) return 'soul';
  const parts = path.split('/');
  const category = parts[0] === 'projects' ? parts[2] : parts[0];
  if (category !== 'memory' && category !== 'skills' && category !== 'agents') throw new Error('Invalid library category');
  return category;
}

/** The files a server takes: the personality goes only to one that keeps it. */
function filesTaken<T extends { path: string }>(files: T[], takesSoul: boolean): T[] {
  return takesSoul ? files : files.filter(({ path }) => path !== SOUL_FILE);
}

export function buildMigrationManifest(sources: MigrationSources) {
  const categories = sources.files.map(file => fileCategory(file.path));
  return {
    ...sources,
    counts: {
      memory: categories.filter(category => category === 'memory').length,
      skillsAndAgents: categories.filter(category => category === 'skills' || category === 'agents').length,
      providers: sources.providers.length, connectors: sources.connectors.length,
      sitePermissions: Object.keys(sources.sitePermissions).length,
    },
  };
}

async function readMigrationSettings(settings: SettingsState, editedCredentials?: ReadonlySet<string>) {
  async function providerSource(id: string, name: string, key: string, value: { apiKey: string }) {
    const { apiKey, ...config } = value;
    // Store subscribers see a credential edit before its asynchronous keyring write completes.
    const secret = editedCredentials?.has(id) ? apiKey : await getSecret(key);
    return { id, name, config: JSON.parse(JSON.stringify(config)), secrets: secret ? { apiKey: secret } : {} } as MigrationSources['providers'][number];
  }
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
  const connectorPromises = Object.entries(useMCPStore.getState().servers).filter(([id]) => !isFirstPartyMCPServer(id)).map(async ([id, { config }]) => {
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
  const [providers, connectors] = await Promise.all([Promise.all(providerPromises), Promise.all(connectorPromises)]);
  return { providers, connectors, sitePermissions: settings.browserSitePermissions };
}

export async function readMigrationSources(settings: SettingsState = useSettingsStore.getState()): Promise<MigrationSources> {
  await waitForProjectStartup();
  const [snapshot, sources] = await Promise.all([
    invokeCloud<LibraryFile[] | Pick<MigrationSources, 'files' | 'projects'>>('library.snapshot'), readMigrationSettings(settings),
  ]);
  return { ...(Array.isArray(snapshot) ? { files: snapshot } : snapshot), ...sources };
}

async function fingerprint(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

type LibraryState = ReturnType<typeof newLibraryState>;
interface MigrationProgress {
  migrationId: string;
  revision: number;
  epoch: string;
  items: {
    category: string; id: string; status: MigrationResult['items'][number]['status'] | 'pending' | 'excluded';
    sha256?: string; hlc?: Hlc;
  }[];
}
interface MigrationState {
  cloudExclusions: CloudExclusions;
  ledger: MigrationLedger;
  library: LibraryState;
  settingsClock?: Hlc;
  settingsCursor?: number;
  pendingSettings?: Record<string, Hlc>;
  epoch: string;
}

const stateKey = (server: PairedServer) => `abu-cloud-library:${server.serverId}:${server.deviceId}`;
const requestId = () => crypto.randomUUID();

function savedState(server: PairedServer): MigrationState | null {
  const value = localStorage.getItem(stateKey(server));
  return value ? JSON.parse(value) as MigrationState : null;
}

/** Connectors the person left unchecked in the list of what moves to the cloud. */
export function localOnlyConnectorIds(server: PairedServer): string[] {
  return savedState(server)?.cloudExclusions.connectors ?? [];
}

/**
 * Connectors that run on this computer only (「只能在这台电脑上用」): the server could not start
 * them, or they were left out of the move. A cloud task that uses one waits for this computer.
 */
export function deviceOnlyConnectors(server: PairedServer): { id: string; name: string }[] {
  const ids = savedState(server)?.ledger.localOnly ?? [];
  const { servers } = useMCPStore.getState();
  return ids.filter(id => Object.hasOwn(servers, id)).map(id => ({ id, name: servers[id].config.name }));
}

export function migrationRequired(connection: CloudConnection): boolean {
  const { server } = connection.getSnapshot();
  return !!server && !savedState(server);
}

export async function readMigrationExclusions(connection: CloudConnection): Promise<CloudExclusions> {
  const { server } = activeServer(connection);
  const progress = await invokeCloud<MigrationProgress | null>('migration.read', { serverId: server.serverId, deviceId: server.deviceId });
  const excluded = progress?.items.filter(item => item.status === 'excluded') ?? [];
  return {
    providers: excluded.filter(item => item.category === 'providers').map(item => item.id),
    connectors: excluded.filter(item => item.category === 'connectors').map(item => item.id),
  };
}

function activeServer(connection: CloudConnection) {
  const { server } = connection.getSnapshot();
  const clock = connection.connectionClock();
  if (!server || !clock) throw new Error('The cloud server is disconnected');
  return { server, ...clock, call: callOn(connection, server, clock.hello) };
}

/** Requests about the data `server` was greeted with in `hello`. */
function callOn(connection: CloudConnection, server: PairedServer, hello: HelloResult): CloudClient['call'] {
  return connection.on({ serverId: server.serverId, deviceId: server.deviceId, dataEpoch: hello.dataEpoch }).call;
}

function migrationPort(call: CloudClient['call']) {
  return {
    send: (params: Options) => call('migration.apply', { ...params, clientRequestId: requestId() }),
    probe: (connector: Connector) => call('connectors.probe', { connector, clientRequestId: requestId() }),
  };
}

function uploadKey(server: PairedServer, path: string) {
  return JSON.stringify(['abu-library-upload', server.serverId, server.deviceId, path]);
}

/** Offers a library file to `server` through `call`, which is bound to its data, and sends its bytes. */
export async function uploadLibraryFile(server: PairedServer, call: CloudClient['call'], { path, sha256, size }: LibraryFile): Promise<string> {
  const key = uploadKey(server, path);
  const raw = localStorage.getItem(key);
  const previous = raw ? JSON.parse(raw) as { sha256: string; size: number; clientRequestId: string } : null;
  const clientRequestId = previous?.sha256 === sha256 && previous.size === size ? previous.clientRequestId : requestId();
  localStorage.setItem(key, JSON.stringify({ sha256, size, clientRequestId }));
  const header = await call('library.files.put', { path, sha256, size, clientRequestId });
  const reply = await invokeCloud<{ ok: true } | { ok: false; reason: string }>('bulk.upload', { serverId: server.serverId, path, header });
  if (!reply.ok) throw new Error(`Library upload rejected: ${reply.reason}`);
  return header.transferId;
}

export async function confirmMigration(connection: CloudConnection, sources: MigrationSources, cloudExclusions: CloudExclusions) {
  const { server, hello, correction, call } = activeServer(connection);
  const clock = createHlc(server.deviceId, Date.now, undefined, correction);
  const port = migrationPort(call);
  const pairing = { serverId: server.serverId, deviceId: server.deviceId };
  const saved = await invokeCloud<MigrationProgress | null>('migration.read', pairing);
  for (const item of saved?.items ?? []) if (item.hlc) clock.observe(item.hlc);
  const progress: MigrationProgress = {
    migrationId: saved?.migrationId ?? requestId(), revision: (saved?.revision ?? 0) + 1, epoch: hello.dataEpoch, items: [],
  };
  const save = () => invokeCloud('migration.save', { ...pairing, record: progress });
  const selection = {
    migrationId: progress.migrationId,
    revision: progress.revision,
    providers: sources.providers.map(entry => entry.id).filter(id => !cloudExclusions.providers.includes(id)),
    connectors: sources.connectors.map(entry => entry.id).filter(id => !cloudExclusions.connectors.includes(id)),
    sitePermissions: Object.keys(sources.sitePermissions),
  };
  for (const category of ['providers', 'connectors', 'sitePermissions'] as const) {
    const ids = category === 'sitePermissions' ? selection.sitePermissions : sources[category].map(entry => entry.id);
    for (const id of ids) progress.items.push({ category, id, status: selection[category].includes(id) ? 'pending' : 'excluded' });
  }
  progress.items.push({ category: 'preferences', id: PREFERENCES_ID, status: 'pending' });
  let assignments: MigrationParams['projects'];
  if (sources.projects?.length) {
    const { projects } = await port.send({ projects: sources.projects });
    if (!projects) throw new Error('Missing project decisions');
    assignments = projects;
    await invokeCloud('library.apply', { projects, folders: [], ...pairing });
  }
  const allowed = projectFilter(sources.projects ?? [], assignments ?? []);
  const files = filesTaken(sources.files, !!hello.capabilities?.includes('conversationTools')).filter(file => allowed(file.path));
  if (sources.projects?.some(item => !allowed('projects/' + item.key + '/'))) {
    const snapshot = await invokeCloud<Pick<MigrationSources, 'files' | 'projects'>>('library.snapshot');
    const current = projectFilter(snapshot.projects ?? [], assignments ?? []);
    files.push(...snapshot.files.filter(file => !allowed(file.path) && current(file.path)));
  }
  for (const file of files) {
    const previous = saved?.epoch === hello.dataEpoch && saved.items.find(item => item.id === file.path
      && item.category === fileCategory(file.path) && item.sha256 === file.sha256);
    progress.items.push({ category: fileCategory(file.path), id: file.path, sha256: file.sha256,
      hlc: previous ? previous.hlc : undefined,
      status: previous && ['applied', 'unchanged'].includes(previous.status) ? previous.status : 'pending' });
  }
  await save();
  const preferences = readTaskPreferences(useSettingsStore.getState(), hello.capabilities);
  const { ledger, result: settings } = await syncMigrationSettings({ ...sources, preferences }, cloudExclusions, {}, clock.tick, {
    ...port,
    async send(options) {
      // Persist the original edit times before sending credentials. A lost receipt cannot make
      // an unchanged retry newer than another computer's intervening edit.
      const keptEditTime = async (category: EditCategory, id: string, hlc: Hlc, content: unknown): Promise<Hlc> => {
        const item = progress.items.find(row => row.category === category && row.id === id);
        if (!item) throw new Error('Missing migration item');
        item.sha256 = await fingerprint(content);
        const previous = saved?.items.find(row => row.category === category && row.id === id);
        item.hlc = previous?.hlc && previous.sha256 === item.sha256 && previous.status !== 'excluded'
          ? previous.hlc : hlc;
        return item.hlc;
      };
      for (const category of ['providers', 'connectors', 'sitePermissions'] as const) {
        for (const entry of options[category] ?? []) {
          const { hlc, ...content } = entry;
          entry.hlc = await keptEditTime(category, entry.id, hlc, content);
        }
      }
      if (options.preferences) {
        const { hlc, values } = options.preferences;
        options.preferences.hlc = await keptEditTime('preferences', PREFERENCES_ID, hlc, values);
      }
      await save();
      return port.send(options);
    },
  }, selection);
  for (const item of progress.items) {
    const outcome = settings.items.find(row => row.category === item.category && 'id' in row.item && row.item.id === item.id);
    if (outcome) item.status = outcome.status;
    else if (item.category === 'connectors' && item.status !== 'excluded' && ledger.localOnly?.includes(item.id)) item.status = 'localOnly';
  }
  await save();
  if (settings.items.some(item => item.status === 'failed')) throw new Error('Migration settings were rejected');
  // Confirm the original before its copy, even when the filesystem lists the target first.
  for (const file of [...files].sort((a, b) => Number(!!a.origin) - Number(!!b.origin))) {
    const item = progress.items.find(row => row.category === fileCategory(file.path) && row.id === file.path)!;
    if (item.status !== 'pending') continue;
    const { migrated, edited, editedAt, syncHash: _syncHash, ...source } = file;
    const hlc = migrated ? { time: 0, counter: 0, deviceId: server.deviceId }
      : editedAt !== undefined ? { time: Math.max(0, editedAt + correction), counter: 0, deviceId: server.deviceId }
      : edited ? clock.tick() : undefined;
    const result = await port.send({ [fileCategory(file.path)]: [{ ...source, hlc, transferId: await uploadLibraryFile(server, call, file) }] });
    const outcome = result.items.find(row => 'path' in row.item && row.item.path === file.path);
    if (!outcome) throw new Error('Missing library file acknowledgement');
    item.hlc = result.versions?.find(row => row.path === file.path && row.sha256 === file.sha256)?.hlc;
    item.status = outcome.status;
    await save();
    if (outcome.status === 'failed') throw new Error('Library file was rejected');
    localStorage.removeItem(uploadKey(server, file.path));
  }
  const synced = files.flatMap(({ path, sha256, syncHash }) => {
    const hlc = progress.items.find(row => row.category === fileCategory(path) && row.id === path)?.hlc;
    return hlc ? [[path, { sha256, hlc, syncHash }] as [string, { sha256: string; hlc: Hlc; syncHash?: string }]] : [];
  });
  if (synced.length) await invokeCloud('library.apply', { versions: synced, ...pairing });
  const state: MigrationState = {
    cloudExclusions, ledger, library: { ...newLibraryState(files.map(({ path, size, sha256, origin, syncHash }) => ({ path, size, sha256, origin, syncHash }))),
      origins: files.flatMap(({ path, origin }) => origin ? [{ path, origin }] : []),
      synced, assignments, correction, dataEpoch: hello.dataEpoch },
    settingsClock: clock.latest(), epoch: hello.dataEpoch,
  };
  localStorage.setItem(stateKey(server), JSON.stringify(state));
  desktopSync.get(connection)?.refresh();
  return ledger.localOnly ?? [];
}

const desktopSync = new WeakMap<CloudConnection, { refresh(): void; stop(): Promise<void> }>();

export function applySettingDeletion(change: SettingChange, ledger: MigrationLedger, exclusions: CloudExclusions): void | Promise<void> {
  const { id, category } = change;
  const entries = ledger[category];
  if (!change.deleted || !entries || !Object.hasOwn(entries, id)) return;
  if (category !== 'sitePermissions' && exclusions[category].includes(id)) return;
  if (category === 'connectors' && ledger.localOnly?.includes(id)) return;
  const settings = useSettingsStore.getState();
  if (category === 'connectors') useMCPStore.getState().removeServer(id);
  else if (category === 'sitePermissions') settings.removeBrowserSitePermission(id);
  else if (id === SECRET_KEYS.auxWebSearch) settings.setAuxiliaryWebSearch(undefined);
  else if (id === SECRET_KEYS.auxImageGen) {
    settings.clearAuxiliaryImageGen();
    return deleteSecret(id).then(() => { delete entries[id]; });
  } else if (id.startsWith('imagegen:')) settings.removeImageGenBackend(id.slice('imagegen:'.length));
  else {
    const provider = settings.providers.find(entry => entry.id === id);
    if (provider?.source === 'custom') settings.removeProvider(id);
    if (provider?.source === 'builtin') {
      settings.updateProvider(id, { enabled: false, apiKey: '', status: 'unchecked', userAdded: false });
      if (settings.activeModel.providerId === id) {
        const next = settings.providers.find(entry => entry.id !== id && entry.enabled && entry.models.length);
        if (next) settings.selectModel(next.id, next.models[0].id);
      }
    }
  }
  delete entries[id];
}

function changedIds(previous: Map<string, unknown>, next: Map<string, unknown>): string[] {
  return [...new Set([...previous.keys(), ...next.keys()])].filter(id => {
    const before = previous.get(id);
    const after = next.get(id);
    return before !== after && JSON.stringify(before) !== JSON.stringify(after);
  });
}

function modelSettings(state: SettingsState) {
  return new Map<string, { apiKey: string } | undefined>([
    ...state.providers.map(provider => [provider.id, provider] as const),
    ...state.imageGeneration.backends.map(backend => [SECRET_KEYS.imageGenBackend(backend.id), backend] as const),
    [SECRET_KEYS.auxWebSearch, state.auxiliaryServices.webSearch], [SECRET_KEYS.auxImageGen, state.auxiliaryServices.imageGen],
  ]);
}

/** Reads the project's skills and drafts again; the folders of all tasks have a watcher (`registryWatcher.ts`). */
async function showProjectSkills(): Promise<void> {
  const [{ useDiscoveryStore }, { useSkillDraftsStore }] = await Promise.all([
    import('@/stores/discoveryStore'), import('@/stores/skillDraftsStore'),
  ]);
  await Promise.all([useDiscoveryStore.getState().refresh(), useSkillDraftsStore.getState().refresh()]);
}

export function installDesktopLibrarySync(connection: CloudConnection): () => Promise<void> {
  const installed = desktopSync.get(connection);
  if (installed) return installed.stop;
  let queued = false;
  let running: Promise<void> | undefined;
  let settingsChanged = true;
  let settingsPullRequested = true;
  let pullRequested = true;
  let lastHello: HelloResult | null = null;
  let cached: { key: string; stored: MigrationState } | undefined;
  let removing: string | undefined;
  let projectSkillsChanged = false;
  const editedCredentials = new Set<string>();
  const localState = (server: PairedServer) => {
    const key = stateKey(server);
    if (cached?.key === key) return cached.stored;
    const stored = savedState(server);
    cached = stored ? { key, stored } : undefined;
    return stored;
  };
  async function synchronizeSettings(server: PairedServer, stored: MigrationState, hello: HelloResult, correction: number, save: () => void) {
    settingsChanged = false;
    settingsPullRequested = false;
    const call = callOn(connection, server, hello);
    const clock = createHlc(server.deviceId, Date.now, stored.settingsClock, correction);
    const pending = { ...stored.pendingSettings };
    let prior = stored.ledger;
    if (stored.epoch !== hello.dataEpoch) {
      delete stored.settingsCursor;
      const restored = await call('settings.pull', { since: null });
      // Repopulate missing settings after a restore. Existing rows, including tombstones,
      // keep their original conflict order against any edits made on this desktop.
      prior = { localOnly: prior.localOnly };
      for (const category of ['providers', 'connectors', 'sitePermissions'] as const) {
        const present = new Set(restored.changes.filter(change => change.category === category).map(change => change.id));
        prior[category] = Object.fromEntries(Object.entries(stored.ledger[category] ?? {}).filter(([id]) => present.has(id)));
      }
    }
    const settings = useSettingsStore.getState();
    const sources = { ...await readMigrationSettings(settings, editedCredentials), preferences: readTaskPreferences(settings, hello.capabilities) };
    if (settingsChanged || connection.connectionClock()?.hello !== hello) return;
    const port = migrationPort(call);
    const { ledger, result } = await syncMigrationSettings(sources, stored.cloudExclusions, prior, clock.tick, {
      ...port,
      editClock: (category, id) => pending[JSON.stringify([category, id])],
      async send(options) {
        for (const category of ['providers', 'connectors', 'sitePermissions'] as const) {
          for (const entry of options[category] ?? []) {
            const key = JSON.stringify([category, entry.id]);
            // A retry or reconnect must keep the clock from the local edit.
            (stored.pendingSettings ??= {})[key] ??= entry.hlc;
          }
        }
        if (options.preferences) {
          (stored.pendingSettings ??= {})[JSON.stringify(['preferences', PREFERENCES_ID])] ??= options.preferences.hlc;
        }
        if (stored.settingsClock) clock.observe(stored.settingsClock);
        stored.settingsClock = clock.latest();
        save();
        return port.send(options);
      },
    });
    if (result.items.some(item => item.status === 'failed')) throw new Error('Settings synchronization was rejected');
    stored.ledger = ledger;
    if (result.items.some(item => item.status === 'unchanged')) delete stored.settingsCursor;
    const pulled = await call('settings.pull', { since: stored.settingsCursor ?? null });
    for (const change of pulled.changes) clock.observe(change.hlc);
    if (stored.settingsClock) clock.observe(stored.settingsClock);
    stored.settingsClock = clock.latest();
    for (const change of pulled.changes) {
      if (settingsChanged || connection.connectionClock()?.hello !== hello) break;
      removing = JSON.stringify([change.category, change.id]);
      let removal;
      try {
        removal = applySettingDeletion(change, ledger, stored.cloudExclusions);
      } finally {
        removing = undefined;
      }
      if (removal) await removal;
    }
    if (!settingsChanged && connection.connectionClock()?.hello === hello) {
      stored.settingsCursor = pulled.cursor;
      delete stored.pendingSettings;
    }
    stored.epoch = hello.dataEpoch;
    save();
  }

  async function drain() {
    await waitForProjectStartup();
    while (queued) {
      queued = false;
      const { server, status } = connection.getSnapshot();
      if (!server) continue;
      const stored = localState(server);
      if (!stored) continue;
      const save = () => localStorage.setItem(stateKey(server), JSON.stringify(stored));
      const download = async (change: LibraryFile, header?: z.output<typeof methods['library.pull']['result']>['transfers'][number]) => {
        if (!header || header.kind !== 'download') throw new Error('Library download was not offered');
        const bytes = await invokeCloud<Uint8Array>('bulk.download', { serverId: server.serverId, header });
        if (bytes.length !== change.size) throw new Error('Library download size does not match');
        return bytes;
      };
      const connectionTime = status === 'connected' ? connection.connectionClock() : null;
      const call: CloudClient['call'] = connectionTime
        ? callOn(connection, server, connectionTime.hello) : () => Promise.reject(new CloudDisconnectedError());
      const library = createLibrarySync(server.deviceId, Date.now, {
        async snapshot(offset) {
          const snapshot = await invokeCloud<LibrarySnapshot>('library.snapshot', { offset });
          // Offline, a personality the server already holds stays in the list: leaving it out would delete it there.
          const takesSoul = connection.connectionClock()?.hello.capabilities?.includes('conversationTools')
            ?? stored.library.files.some(({ path }) => path === SOUL_FILE);
          return { ...snapshot, files: filesTaken(snapshot.files, takesSoul) };
        },
        async exchange(projects, origins) {
          const result = await call('library.push', { changes: [], projects, origins, clientRequestId: requestId() });
          if (!result.projects || !result.confirmed) throw new Error('Missing project decisions');
          return { projects: result.projects, confirmed: result.confirmed };
        },
        assignments: (projects, folders) => invokeCloud<void>('library.apply', {
          projects, folders, serverId: server.serverId, deviceId: server.deviceId,
        }),
        remember: versions => invokeCloud<void>('library.apply', { versions, serverId: server.serverId, deviceId: server.deviceId }),
        download,
        async apply(change, header, expectedSha256, content) {
          projectSkillsChanged ||= change.path.startsWith('projects/') && fileCategory(change.path) === 'skills';
          if (change.deleted) {
            return invokeCloud<boolean>('library.apply', { path: change.path, bytes: null, expectedSha256 });
          }
          const bytes = content ?? await download(change, header);
          const applied = await invokeCloud<boolean>('library.apply', { path: change.path, bytes, sha256: change.sha256, expectedSha256 });
          if (applied && change.path === SOUL_FILE && change.size) useSettingsStore.getState().setSoulInitialized(true);
          return applied;
        },
        rebuildMemoryIndex: rebuildMemoryIndexAt,
        upload: file => uploadLibraryFile(server, call, file),
        finishUpload: path => localStorage.removeItem(uploadKey(server, path)),
        pull: since => call('library.pull', { since }),
        push: changes => call('library.push', { changes, clientRequestId: requestId() }),
        save(state) { stored.library = state; save(); },
      }, { ...stored.library, dataEpoch: stored.library.dataEpoch ?? stored.epoch });
      if (!connectionTime) {
        await library.capture();
        continue;
      }
      const { hello, correction } = connectionTime;
      const reconnected = hello !== lastHello;
      const pull = pullRequested || reconnected;
      pullRequested = false;
      if (settingsChanged || reconnected || settingsPullRequested) await synchronizeSettings(server, stored, hello, correction, save);
      await library.synchronize(reconnected ? Date.now() + correction : undefined, hello.dataEpoch, pull);
      if (projectSkillsChanged) {
        projectSkillsChanged = false;
        await showProjectSkills();
      }
      lastHello = hello;
    }
  }
  const schedule = () => {
    queued = true;
    if (running) return;
    running = drain().then(undefined, error => {
      settingsChanged = true;
      pullRequested = true;
      if (error instanceof CloudHostError && error.code === 'libraryFileError') return;
      if (connection.connectionClock()) reportError(new Error('Cloud library synchronization failed'));
    }).finally(() => { running = undefined; if (queued) schedule(); });
  };
  const recordEdits = (category: EditCategory, ids: string[]) => {
    const { server } = connection.getSnapshot();
    const stored = server && localState(server);
    if (!stored || !server) return;
    const correction = connection.connectionClock()?.correction ?? stored.library.correction;
    const clock = createHlc(server.deviceId, Date.now, stored.settingsClock, correction);
    let changed = false;
    for (const id of ids) {
      const key = JSON.stringify([category, id]);
      const excludable = category === 'providers' || category === 'connectors';
      if (key === removing || (excludable && stored.cloudExclusions[category].includes(id))) continue;
      (stored.pendingSettings ??= {})[key] = clock.tick();
      changed = true;
    }
    if (changed) {
      stored.settingsClock = clock.latest();
      localStorage.setItem(stateKey(server), JSON.stringify(stored));
      settingsChanged = true;
    }
  };
  const stopConnection = connection.subscribe(schedule);
  const stopEvents = connection.onEvent(event => {
    if (event.type === 'library.changed') pullRequested = true;
    else if (event.type === 'settings.changed') settingsPullRequested = true;
    else return;
    schedule();
  });
  const stopSettings = useSettingsStore.subscribe((next, previous) => {
    if (next.providers !== previous.providers || next.auxiliaryServices !== previous.auxiliaryServices
      || next.imageGeneration !== previous.imageGeneration) {
      const before = modelSettings(previous);
      const after = modelSettings(next);
      const ids = changedIds(before, after);
      for (const id of ids) {
        const current = after.get(id);
        if (!current) editedCredentials.delete(id);
        else if (current.apiKey !== before.get(id)?.apiKey) editedCredentials.add(id);
      }
      recordEdits('providers', ids);
    }
    if (next.browserSitePermissions !== previous.browserSitePermissions) {
      recordEdits('sitePermissions', changedIds(new Map(Object.entries(previous.browserSitePermissions)), new Map(Object.entries(next.browserSitePermissions))));
    }
    if (JSON.stringify(readTaskPreferences(next)) !== JSON.stringify(readTaskPreferences(previous))) {
      recordEdits('preferences', [PREFERENCES_ID]);
    }
    if (settingsChanged) schedule();
  });
  const stopConnectors = useMCPStore.subscribe((next, previous) => {
    if (next.servers === previous.servers) return;
    const configs = (servers: typeof next.servers) => new Map(Object.entries(servers).map(([id, entry]) => [id, entry.config]));
    recordEdits('connectors', changedIds(configs(previous.servers), configs(next.servers)));
    settingsChanged = true;
    schedule();
  });
  let switchedOff: string | undefined;
  const readSwitchedOff = () => {
    if (!pluginActivationRecordsReady()) return;
    const previous = switchedOff;
    switchedOff = JSON.stringify(expertsSwitchedOff());
    if (previous === switchedOff) return;
    if (previous !== undefined) recordEdits('preferences', [PREFERENCES_ID]);
    settingsChanged = true;
    schedule();
  };
  const stopPlugins = [usePluginStore.subscribe(readSwitchedOff), useDiscoveryStore.subscribe(readSwitchedOff)];
  readSwitchedOff();
  const timer = setInterval(schedule, 1_000);
  const stop = async () => {
    clearInterval(timer);
    stopConnection();
    stopEvents();
    stopSettings();
    stopConnectors();
    for (const stopPlugin of stopPlugins) stopPlugin();
    queued = false;
    await running;
    desktopSync.delete(connection);
  };
  desktopSync.set(connection, { stop, refresh() { cached = undefined; settingsChanged = true; settingsPullRequested = true; schedule(); } });
  return stop;
}

export async function syncMigrationSettings(
  sources: Omit<MigrationSources, 'files'> & { preferences: Preferences }, exclusions: CloudExclusions, prior: MigrationLedger, tick: () => Hlc,
  deps: {
    send(params: Options): Promise<MigrationResult>;
    probe(connector: Connector): Promise<ProbeResult>;
    editClock?(category: EditCategory, id: string): Hlc | undefined;
  },
  selection?: Options['selection'],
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
    const edit = deps.editClock?.('providers', entry.id);
    if (edit || hash !== prior.providers?.[entry.id]) {
      options.providers.push({ id: entry.id, config: entry.config, secrets: entry.secrets, hlc: edit ?? tick() });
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
    const edit = deps.editClock?.('connectors', id);
    const previous = !edit && prior.connectors?.[id] === hash;
    const probeDefinition = definition.transport === 'http'
      ? { transport: 'http' as const, name: definition.name, url: new URL(definition.url).origin }
      : stdioProbeConfig(definition);
    const onDevice = previous ? prior.localOnly?.includes(id) : (await deps.probe(probeDefinition)).status === 'localOnly';
    if (onDevice) {
      localOnly.add(id);
      options.deviceTools.push({ connectorId: id, name: definition.name, reason: 'localOnly', tools });
    } else if (!previous) {
      options.connectors.push({ id, connector: definition, hlc: edit ?? tick() });
    }
  }
  for (const [site, verdict] of Object.entries(sources.sitePermissions)) {
    sitePermissions.set(site, verdict);
    const edit = deps.editClock?.('sitePermissions', site);
    if (edit || prior.sitePermissions?.[site] !== verdict) options.sitePermissions.push({ id: site, site, verdict, hlc: edit ?? tick() });
  }
  for (const id of Object.keys(prior.providers ?? {})) {
    if (!providers.has(id) && !exclusions.providers.includes(id)) {
      options.providers.push({ id, hlc: deps.editClock?.('providers', id) ?? tick(), deleted: true });
    }
  }
  for (const id of Object.keys(prior.connectors ?? {})) {
    if (prior.localOnly?.includes(id)) continue;
    if (!connectors.has(id) && !exclusions.connectors.includes(id)) {
      options.connectors.push({ id, hlc: deps.editClock?.('connectors', id) ?? tick(), deleted: true });
    }
  }
  for (const id of Object.keys(prior.sitePermissions ?? {})) {
    if (!sitePermissions.has(id)) options.sitePermissions.push({ id, hlc: deps.editClock?.('sitePermissions', id) ?? tick(), deleted: true });
  }
  // Preferences are always carried, as one item: the whole set goes whenever any of it changed.
  const preferences = await fingerprint(sources.preferences);
  const preferencesEdit = deps.editClock?.('preferences', PREFERENCES_ID);
  const preferencesEntry = preferencesEdit || preferences !== prior.preferences
    ? { hlc: preferencesEdit ?? tick(), values: sources.preferences } : undefined;
  let tools = await fingerprint(options.deviceTools);
  const changed = tools !== prior.tools || !!preferencesEntry
    || Object.values(options).some(entries => entries !== options.deviceTools && entries.length > 0);
  const chosen = selection && { ...selection, connectors: selection.connectors.filter(id => !localOnly.has(id)) };
  const result = changed || chosen
    ? await deps.send({ ...options, ...(preferencesEntry && { preferences: preferencesEntry }), ...(chosen && { selection: chosen }) })
    : { items: [] };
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
    await deps.send({ deviceTools: options.deviceTools, ...(chosen && {
      selection: { ...chosen, connectors: chosen.connectors.filter(id => !localOnly.has(id)) },
    }) });
    tools = await fingerprint(options.deviceTools);
  }
  return {
    result, deviceTools: options.deviceTools,
    ledger: {
      providers: Object.fromEntries(providers), connectors: Object.fromEntries(connectors),
      sitePermissions: Object.fromEntries(sitePermissions), localOnly: [...localOnly], tools, preferences,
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
