// @vitest-environment happy-dom
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { exists, lstat, readDir, readTextFile } from '@tauri-apps/plugin-fs';
import { homeDir, resolve as resolvePath, resolveResource } from '@tauri-apps/api/path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { publishPluginActivation, type PluginActivation } from '@/core/plugin/activationPolicy';
import { useDiscoveryStore } from '@/stores/discoveryStore';
import { boundRequests } from '@/test/cloudRequests';
import { joinPath } from '@/utils/pathUtils';
import type { CloudConnection } from './connection';
import { installDeviceSkillSync, readDeviceSkillFolders, type DeviceSkillFolder } from './deviceSkillSync';

const invokeCloud = vi.hoisted(() => vi.fn());
vi.mock('./bridge', async (importOriginal) => ({ ...(await importOriginal<typeof import('./bridge')>()), invokeCloud }));

const TEST_ROOT = resolve(process.cwd(), '.agent/skills-test');

let home: string;
beforeEach(() => {
  mkdirSync(TEST_ROOT, { recursive: true });
  home = mkdtempSync(join(TEST_ROOT, 't'));
  vi.mocked(homeDir).mockResolvedValue(home);
  vi.mocked(resolveResource).mockResolvedValue(join(home, 'builtin-skills'));
  vi.mocked(resolvePath).mockRejectedValue(new Error('unused'));
  vi.mocked(readDir).mockImplementation(async (path) => readdirSync(String(path), { withFileTypes: true }).map(entry => ({
    name: entry.name, isDirectory: entry.isDirectory(), isFile: entry.isFile(), isSymlink: entry.isSymbolicLink(),
  })));
  vi.mocked(readTextFile).mockImplementation(async (path) => readFileSync(String(path), 'utf8'));
  vi.mocked(exists).mockImplementation(async (path) => existsSync(String(path)));
  vi.mocked(lstat).mockImplementation(async (path) => {
    const info = lstatSync(String(path));
    return { isFile: info.isFile(), isDirectory: info.isDirectory(), isSymlink: info.isSymbolicLink(), size: info.size } as Awaited<ReturnType<typeof lstat>>;
  });
});
afterEach(() => {
  publishPluginActivation({}, [], true);
  rmSync(home, { recursive: true });
  vi.restoreAllMocks();
});

function writeSkill(directory: string, name: string): string {
  const file = join(home, directory, 'SKILL.md');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `---\nname: ${name}\ndescription: ${name}\n---\nBody\n`);
  return joinPath(home, directory);
}

/** Installed plugins, with the skills in the `skills` folder of each package. */
function installPlugins(...plugins: { marketplace: string; name: string; enabled: boolean }[]): void {
  mkdirSync(join(home, '.abu/plugin-packages'), { recursive: true });
  writeFileSync(join(home, '.abu/plugin-packages/installed.json'), JSON.stringify(plugins.map(({ marketplace, name }) => ({
    key: `${name}@${marketplace}`, name, marketplace, version: '1.0.0', installedAt: 1,
    contributed: { skills: [], agents: [], mcpServers: [] },
  }))));
  publishPluginActivation(Object.fromEntries(plugins.map(({ marketplace, name, enabled }) => [`${name}@${marketplace}`, {
    enabled, root: joinPath(home,'.abu/plugin-packages', marketplace, name, '1.0.0'), skillDirs: [], legacySkills: true, agentFiles: [], mcpServers: [],
  } satisfies PluginActivation])), [], true);
}
const pluginSkill = (marketplace: string, plugin: string, name: string) =>
  writeSkill(`.abu/plugin-packages/${marketplace}/${plugin}/1.0.0/skills/${name}`, name);

describe('readDeviceSkillFolders', () => {
  it('names the shared skills and those of enabled plugins that count here', async () => {
    writeSkill('.abu/skills/mine', 'mine');
    writeSkill('.agents/skills/mine', 'mine');
    writeSkill('builtin-skills/built', 'built');
    const shared = writeSkill('.agents/skills/shared', 'shared');
    pluginSkill('market', 'tools', 'shared');
    const draw = pluginSkill('market', 'tools', 'draw');
    pluginSkill('market', 'off', 'sleeping');
    pluginSkill('enterprise', 'company', 'internal');
    installPlugins({ marketplace: 'market', name: 'tools', enabled: true }, { marketplace: 'market', name: 'off', enabled: false },
      { marketplace: 'enterprise', name: 'company', enabled: true });

    const folders = await readDeviceSkillFolders();
    expect(folders.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { source: 'plugin', name: 'draw', directory: draw },
      { source: 'standard', name: 'shared', directory: shared },
    ]);
  });
});

describe('installDeviceSkillSync', () => {
  let connected: { hello: { capabilities: string[] }; correction: number } | null;
  let listeners: Set<() => void>;
  let stop: () => void;
  let connection: CloudConnection;
  /** What the connection awaits before a request that starts a run. */
  let beforeRun: () => Promise<void>;
  /** The contents the server has. */
  let held: Set<string>;
  const call = vi.fn();
  const requests = (method: string) => call.mock.calls.filter(([name]) => name === method);

  function publish(next: typeof connected): void {
    connected = next;
    for (const listener of listeners) listener();
  }
  const hello = (...capabilities: string[]) => ({ hello: { capabilities }, correction: 0 });

  beforeEach(() => {
    connected = null;
    listeners = new Set();
    held = new Set();
    const getSnapshot = () => ({
      status: connected ? 'connected' : 'offline', server: { serverId: 'office', deviceId: 'd1' }, revision: 1, dataEpoch: 'epoch-1',
    });
    connection = {
      subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
      getSnapshot,
      connectionClock: () => connected,
      beforeRuns: (prepare: () => Promise<void>) => { beforeRun = prepare; return () => {}; },
      ...boundRequests(getSnapshot, call),
    } as unknown as CloudConnection;
    call.mockReset().mockImplementation(async (method: string, params: { skills?: { files: { sha256: string }[] }[]; sha256?: string }) => {
      if (method === 'deviceSkills.file.put') return { transferId: params.sha256, kind: 'upload', offset: 0 };
      const missing = params.skills!.flatMap(skill => skill.files.map(file => file.sha256)).filter(sha256 => !held.has(sha256));
      return missing.length ? { missing } : { ok: true };
    });
    // The main process: a digest names what the manifest holds.
    invokeCloud.mockReset().mockImplementation(async (action: string, request: { skills?: DeviceSkillFolder[]; sha256?: string }) => {
      if (action === 'deviceSkills.list') {
        return request.skills!.map(({ source, name, directory }) => {
          const text = readFileSync(join(directory, 'SKILL.md'), 'utf8');
          return { source, name, files: [{ path: 'SKILL.md', sha256: text, size: text.length, executable: false }] };
        });
      }
      held.add(request.sha256!);
      return { ok: true };
    });
    writeSkill('.agents/skills/shared', 'shared');
    stop = installDeviceSkillSync(connection);
  });
  afterEach(() => stop());

  it('sends what the server lacks once connected, and nothing while the list is the same', async () => {
    publish(hello('deviceSkills'));
    await beforeRun();
    expect(requests('deviceSkills.sync')).toHaveLength(2);
    expect(requests('deviceSkills.file.put')).toHaveLength(1);
    expect(held.size).toBe(1);
    await beforeRun();
    expect(requests('deviceSkills.sync')).toHaveLength(2);
  });

  it('sends the list again on every new connection', async () => {
    publish(hello('deviceSkills'));
    await beforeRun();
    call.mockClear();
    publish(null);
    publish(hello('deviceSkills'));
    await beforeRun();
    expect(requests('deviceSkills.sync')).toHaveLength(1);
  });

  it('has sent a skill added a moment ago before a message starts a run', async () => {
    publish(hello('deviceSkills'));
    await beforeRun();
    call.mockClear();
    writeSkill('.agents/skills/newer', 'newer');
    await beforeRun();
    expect(requests('deviceSkills.sync').at(-1)![1].skills.map((skill: { name: string }) => skill.name).sort()).toEqual(['newer', 'shared']);
    expect(held.size).toBe(2);
  });

  it('sends an empty list once the last skill is gone, after a change of the skills', async () => {
    publish(hello('deviceSkills'));
    await beforeRun();
    call.mockClear();
    rmSync(join(home, '.agents/skills/shared'), { recursive: true });
    useDiscoveryStore.setState({ skills: [] });
    await vi.waitFor(() => expect(requests('deviceSkills.sync')).toHaveLength(1));
    expect(requests('deviceSkills.sync')[0][1].skills).toEqual([]);
  });

  it('asks a server without the capability nothing', async () => {
    publish(hello('library'));
    await beforeRun();
    expect(call).not.toHaveBeenCalled();
  });

  it('waits until the plugins are known', async () => {
    publishPluginActivation({}, [], false);
    publish(hello('deviceSkills'));
    await beforeRun();
    expect(call).not.toHaveBeenCalled();
  });

  it('lets the message go when the list cannot be sent, and sends it at the next change', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    call.mockRejectedValueOnce(new Error('No space'));
    publish(hello('deviceSkills'));
    await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(1));
    await beforeRun();
    expect(held.size).toBe(1);
  });

  it('gives up on files that keep changing while they are sent', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const list = invokeCloud.getMockImplementation()!;
    invokeCloud.mockImplementation(async (action: string, request: object) => (action === 'deviceSkills.upload' ? { ok: true } : list(action, request)));
    publish(hello('deviceSkills'));
    await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(1));
    expect(requests('deviceSkills.sync')).toHaveLength(3);
  });
});
