import { describe, expect, it, vi } from 'vitest';
import { useMCPStore } from '@/stores/mcpStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { buildMigrationManifest, readMigrationSources, readTaskPreferences, syncMigrationSettings } from './migrationManifest';
import { createHlc } from './hlc';

const scope = {
  files: [
    { path: 'memory/global.md', size: 4, sha256: 'a'.repeat(64) },
    { path: 'projects/project-a/memory/local.md', size: 4, sha256: 'a'.repeat(64) },
    { path: 'skills/example/SKILL.md', size: 5, sha256: 'b'.repeat(64) },
    { path: 'projects/project-a/skills/local/SKILL.md', size: 5, sha256: 'b'.repeat(64) },
    { path: 'agents/expert.md', size: 6, sha256: 'c'.repeat(64) },
  ],
  providers: [
    { id: 'provider-a', name: 'Model A', config: { name: 'Model A' }, secrets: {} },
    { id: 'provider-b', name: 'Model B', config: { name: 'Model B' }, secrets: {} },
  ],
  connectors: [{
    id: 'connector-a',
    definition: { transport: 'http' as const, name: 'Connector A', url: 'https://example.com' },
    tools: [{ name: 'read', description: 'Read an item', inputSchema: {} }],
  }],
  sitePermissions: { 'example.com': 'allowed' as const },
  preferences: { language: 'en-US', maxOutputTokens: 2048 },
};

describe('migration manifest and settings', () => {
  it('counts global and project memory, skills, agents, models, connectors and website permissions', () => {
    const manifest = buildMigrationManifest({ ...scope, files: [...scope.files, { path: 'SOUL.md', size: 4, sha256: 'd'.repeat(64) }] });
    expect(manifest.counts).toEqual({ memory: 2, skillsAndAgents: 3, providers: 2, connectors: 1, sitePermissions: 1 });
    expect(manifest.files.map(file => file.path)).toEqual([...scope.files.map(file => file.path), 'SOUL.md']);
    expect(Object.keys(manifest.counts)).not.toContain('channels');
  });

  it('leaves the connectors Abu sets up itself out of the list and the upload', async () => {
    (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__ = { cloud: async () => ({ ok: true, value: [] }) };
    const servers = useMCPStore.getState().servers;
    try {
      useMCPStore.getState().addServer({ name: 'abu-browser-bridge', transport: 'stdio', command: 'abu-chrome-bridge-runtime', args: [], env: {}, enabled: true });
      useMCPStore.getState().addServer({ name: 'Weather', transport: 'http', url: 'https://example.com/mcp', enabled: false });
      const sources = await readMigrationSources(useSettingsStore.getState());
      expect(sources.connectors.map(connector => connector.id)).toEqual(['Weather']);
      expect(buildMigrationManifest(sources).counts.connectors).toBe(1);
    } finally {
      useMCPStore.setState({ servers });
      delete (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__;
    }
  });

  it('sends only tool definitions for excluded connectors and skips excluded models in later increments', async () => {
    const clock = createHlc('desktop', () => 500);
    const send = vi.fn(async () => ({ items: [] }));
    const probe = vi.fn();
    const exclusions = { providers: ['provider-a'], connectors: ['connector-a'] };
    const first = await syncMigrationSettings(scope, exclusions, {}, clock.tick, { send, probe });
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({
      providers: [expect.objectContaining({ id: 'provider-b' })],
      connectors: [],
      deviceTools: [{ connectorId: 'connector-a', name: 'Connector A', reason: 'userExcluded', tools: scope.connectors[0].tools }],
    }));
    await syncMigrationSettings(scope, exclusions, first.ledger, clock.tick, { send, probe });
    expect(send).toHaveBeenCalledOnce();
    expect(probe).not.toHaveBeenCalled();
  });

  it('sends a newly added model as soon as connected settings change', async () => {
    const clock = createHlc('desktop', () => 500);
    const send = vi.fn(async () => ({ items: [] }));
    const deps = { send, probe: vi.fn() };
    const initial = { ...scope, connectors: [], providers: scope.providers.slice(0, 1) };
    const exclusions = { providers: [], connectors: [] };
    const first = await syncMigrationSettings(initial, exclusions, {}, clock.tick, deps);
    await syncMigrationSettings({ ...initial, providers: scope.providers }, exclusions, first.ledger, clock.tick, deps);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({
      providers: [expect.objectContaining({ id: 'provider-b' })],
    }));
  });

  it('sends added and edited providers, connectors and site permissions and skips excluded deletions', async () => {
    const clock = createHlc('desktop', () => 500);
    const send = vi.fn(async () => ({ items: [] }));
    const deps = { send, probe: async () => ({ status: 'ready' as const }) };
    const included = { providers: [], connectors: [] };
    const empty = { ...scope, providers: [], connectors: [], sitePermissions: {} };
    const initial = await syncMigrationSettings(empty, included, {}, clock.tick, deps);
    const added = await syncMigrationSettings(scope, included, initial.ledger, clock.tick, deps);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({
      providers: scope.providers.map(({ id }) => expect.objectContaining({ id })),
      connectors: [expect.objectContaining({ connector: scope.connectors[0].definition })],
      sitePermissions: [expect.objectContaining({ id: 'example.com', verdict: 'allowed' })],
    }));
    const edited = { ...scope, providers: [{ ...scope.providers[0], secrets: { apiKey: 'new-test-key' } }, scope.providers[1]],
      connectors: [{ ...scope.connectors[0], definition: { ...scope.connectors[0].definition, url: 'https://changed.example' } }],
      sitePermissions: { 'example.com': 'denied' as const } };
    const next = await syncMigrationSettings(edited, included, added.ledger, clock.tick, deps);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({
      providers: [expect.objectContaining({ id: 'provider-a', secrets: edited.providers[0].secrets })],
      connectors: [expect.objectContaining({ connector: edited.connectors[0].definition })],
      sitePermissions: [expect.objectContaining({ id: 'example.com', verdict: 'denied' })],
    }));
    await syncMigrationSettings(empty, { providers: ['provider-a'], connectors: ['connector-a'] }, next.ledger, clock.tick, deps);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({
      providers: [expect.objectContaining({ id: 'provider-b', deleted: true })], connectors: [],
      sitePermissions: [expect.objectContaining({ id: 'example.com', deleted: true })],
    }));
  });

  it('carries the settings that shape a task with the language resolved, and nothing of the interface or this computer', () => {
    const settings = { ...useSettingsStore.getState(), language: 'system' as const, agentMaxTurns: undefined, maxOutputTokens: 4096 };
    const preferences = readTaskPreferences(settings);
    expect(Object.keys(preferences).sort()).toEqual([
      'activeModel', 'browserPermissionConfigV2', 'contextWindowSize', 'disabledAgents', 'disabledSkills', 'imageService', 'labs', 'language', 'maxOutputTokens',
      'permissionMode', 'safety', 'soul', 'soulInitialized', 'timezone',
    ]);
    expect(preferences.timezone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(readTaskPreferences(settings, ['images'])).not.toHaveProperty('timezone');
    expect(preferences).toMatchObject({ language: 'en-US', maxOutputTokens: 4096, soul: { proactivity: settings.soul.proactivity } });
    expect(readTaskPreferences({ ...settings, agentMaxTurns: 30 })).toMatchObject({ agentMaxTurns: 30 });
  });

  it('carries the default image service and the watermark switch, without a service or a key, to servers that take them', () => {
    const backend = { id: 'b1', name: 'Ark', vendor: 'volcengine' as const, baseUrl: 'https://image.example', apiKey: 'image-key', model: 'm' };
    const settings = { ...useSettingsStore.getState(), imageGeneration: { backends: [backend], defaultId: 'b1', watermark: false } };
    const preferences = readTaskPreferences(settings, ['images']);
    expect(preferences.imageService).toEqual({ defaultId: 'b1', watermark: false });
    expect(JSON.stringify(preferences)).not.toContain('image-key');
    expect(readTaskPreferences(settings, ['liveOutput'])).not.toHaveProperty('imageService');
  });

  it('sends the whole preferences on the first sync and again only after one of them changed', async () => {
    const clock = createHlc('desktop', () => 500);
    const send = vi.fn(async () => ({ items: [] }));
    const deps = { send, probe: vi.fn() };
    const sources = { ...scope, providers: [], connectors: [], sitePermissions: {} };
    const exclusions = { providers: [], connectors: [] };
    const first = await syncMigrationSettings(sources, exclusions, {}, clock.tick, deps);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({
      preferences: { hlc: { time: 500, counter: 0, deviceId: 'desktop' }, values: scope.preferences },
    }));
    const same = await syncMigrationSettings(sources, exclusions, first.ledger, clock.tick, deps);
    expect(send).toHaveBeenCalledOnce();
    const changed = { ...sources, preferences: { ...scope.preferences, maxOutputTokens: 8192 } };
    await syncMigrationSettings(changed, exclusions, same.ledger, clock.tick, deps);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({
      preferences: { hlc: expect.objectContaining({ deviceId: 'desktop' }), values: changed.preferences },
    }));
  });

  it('keeps stdio credentials out of the probe and local-only migration', async () => {
    const clock = createHlc('desktop', () => 500);
    const send = vi.fn(async () => ({ items: [] }));
    const probe = vi.fn(async () => ({ status: 'localOnly' as const, reason: 'startupFailed' }));
    const sources = { ...scope, connectors: [{
      id: 'local',
      definition: {
        name: 'Stdio', transport: 'stdio' as const, command: 'npx',
        args: ['-y', '@example/server', '--token', 'synthetic-probe-token'],
        env: { TOKEN: 'synthetic-probe-token' },
      },
      tools: [],
    }] };
    await syncMigrationSettings(sources, { providers: [], connectors: [] }, {}, clock.tick, { send, probe });
    expect(probe).toHaveBeenCalledWith({ name: 'Stdio', transport: 'stdio', command: 'npx', args: ['-y', '@example/server'] });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      connectors: [], deviceTools: [{ connectorId: 'local', name: 'Stdio', reason: 'localOnly', tools: [] }],
    }));
  });
});
