import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import type { TeamDefinition } from '@abu/protocol';
import type { RuntimeHost } from '@/core/agent/runtimeHost';
import { setSkillNamePolicy } from '@/core/skill/skillNamePolicy';
import type { Conversation } from '@/types';
import { currentRuntimeHost } from '../../../sidecar/src/runtimeHostContext';
import { createLibrary } from '../daemon/library';
import { refreshSkills } from '../env/skills';
import { TransferRegistry } from '../link/transfers';
import { testStore } from '../testing/fixtures';
import type { DaemonChannel, DaemonParams } from './daemonChannel';
import { ENV_SKILLS_DIR, type EnvFiles } from './hosts/envFiles';
import { currentLibraryDraft, runDraftCommand } from './hosts/libraryDraft';
import { createWorkerLibraryTools } from './hosts/workerLibraryTools';
import { createWorkerOrchestrationResources } from './orchestration';

// The replacements that scripts/build-worker.mjs makes for the worker.
vi.mock('@tauri-apps/plugin-fs', () => import('./hosts/workerResourceFs'));
vi.mock('@/core/plugin/skillRoots', () => import('./hosts/workerPluginSkills'));
vi.mock('@/core/skill/skillFolder', () => import('./hosts/workerSkillFolder'));
vi.mock('@/core/skill/skillNamePolicy', () => import('../../../sidecar/src/shims/skillNamePolicyRun'));
vi.mock('@/core/skill/organizationSkillPolicy', () => import('./hosts/workerSkillPolicy'));
vi.mock('@/core/tools/helpers/libraryHost', () => import('./hosts/workerLibraryHost'));
vi.mock('@tauri-apps/api/path', () => ({
  homeDir: async () => currentRuntimeHost()!.directories.homeDir,
  appDataDir: async () => currentRuntimeHost()!.directories.appDataDir,
  resolveResource: async (name: string) => join(currentRuntimeHost()!.directories.resourceDir, name),
  resolve: async (...parts: string[]) => join(...parts),
}));

let fixture: ReturnType<typeof testStore>;
beforeEach(() => {
  setSkillNamePolicy(() => true);
  fixture = testStore();
  fixture.store.db.exec(`INSERT INTO conversations (id, title, location, location_epoch, workspace_kind, permission_mode, model, status, created_at, updated_at)
    VALUES ('c', 't', 'cloud', 1, 'empty', 'standard', '{}', 'running', 1, 1)`);
  fixture.store.db.exec("INSERT INTO runs(id,conversation_id,source,state) VALUES('r','c','user','running')");
});
afterEach(() => fixture.dispose());

/** A task whose computer has the shared skill `notes` and the plugin skill `contract`, as the daemon mounts them. */
async function openTask(team?: TeamDefinition) {
  const { dataDir } = fixture.store;
  const deviceSkills = ['home', '.abu', 'device-skills', 'office', 'version'];
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(dataDir, path)), { recursive: true });
    writeFileSync(join(dataDir, path), text);
  };
  for (const [source, name] of [['standard', 'notes'], ['plugin', 'contract']]) {
    put(join(...deviceSkills, source, name, 'SKILL.md'), `---\nname: ${name}\ndescription: Keeps ${name}\n---\nBody of ${name}`);
    put(join(...deviceSkills, source, name, 'reference.md'), `Reference of ${name}`);
  }
  const mount = join(dataDir, 'mount');
  mkdirSync(mount);
  await refreshSkills(mount, { dataDir, resourceDir: join(dataDir, 'resources'), runId: 'r', deviceSkills });
  const mounted = (target: string) => target === ENV_SKILLS_DIR || target.startsWith(ENV_SKILLS_DIR + '/')
    ? join(mount, posix.relative(ENV_SKILLS_DIR, target)) : undefined;
  const env = {
    read: async (target: string) => readFileSync(mounted(target)!),
    list: async (target: string) => mounted(target) ? readdirSync(mounted(target)!, { withFileTypes: true })
      .map(entry => ({ name: entry.name, kind: entry.isDirectory() ? 'directory' as const : 'file' as const })) : [],
    kind: async (target: string) => {
      const path = mounted(target);
      return path && existsSync(path) ? (lstatSync(path).isDirectory() ? 'directory' as const : 'file' as const) : null;
    },
  } as unknown as EnvFiles;
  const info = (path: string) => {
    const stat = lstatSync(path);
    return { isFile: stat.isFile(), isDirectory: stat.isDirectory(), isSymlink: stat.isSymbolicLink(), size: stat.size, mtime: null };
  };
  const host = {
    runId: 'r', conversationId: 'c', memoryProjectKey: null,
    directories: { homeDir: join(dataDir, 'home'), appDataDir: dataDir, resourceDir: join(dataDir, 'resources') },
    resourceFiles: {
      exists: async (path: string) => existsSync(path), readTextFile: async (path: string) => readFileSync(path, 'utf8'),
      readDir: async (path: string) => readdirSync(path).map(name => ({ name, ...info(join(path, name)) })),
      stat: async (path: string) => info(path), lstat: async (path: string) => info(path),
    },
  } as unknown as RuntimeHost;
  const resources = await createWorkerOrchestrationResources({
    host, env, conversation: { id: 'c' } as Conversation, locale: 'en-US', team, introduceSoul: async () => {},
  });
  return resources;
}

it('offers a task the shared skills and the plugin skills of its computer', async () => {
  const { skills } = await openTask();
  expect(skills.getAvailableSkills().map(({ name }) => name).sort()).toEqual(['contract', 'notes']);
  expect(skills.getSkill('notes')).toMatchObject({ source: 'standard', skillDir: `${ENV_SKILLS_DIR}/notes` });
  expect(skills.getSkill('contract')).toMatchObject({ source: 'plugin', skillDir: `${ENV_SKILLS_DIR}/contract` });
  expect(await skills.loadSupportingFile('contract', 'reference.md')).toBe('Reference of contract');
});

it('leads the team of the conversation with the experts of this server and counts the ones it does not have', async () => {
  const agent = (name: string) => {
    const path = join(fixture.store.dataDir, 'home/.abu/agents', name, 'AGENT.md');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `---\nname: ${name}\ndescription: Works as ${name}\n---\nBody of ${name}`);
  };
  agent('lead');
  agent('writer');
  const team: TeamDefinition = {
    id: 'team-1', name: 'Reports', leader: 'lead', members: ['writer', 'gone'], missingMembers: 1,
    leaderNote: 'Short.', requirePlanApproval: true, lastPlan: { request: 'June', steps: ['Draft @writer'], savedAt: 5 },
  };
  const resources = await openTask(team);
  expect(await resources.resolveTeamRouteContext(undefined)).toBeNull();
  const route = await resources.resolveTeamRouteContext('team-1');
  expect(route).toMatchObject({
    teamId: 'team-1', teamName: 'Reports', leader: { name: 'lead' }, leaderNote: 'Short.', requirePlanApproval: true,
    lastPlan: { request: 'June', steps: ['Draft @writer'] },
  });
  expect(route!.members.map(member => member.name)).toEqual(['writer']);
  expect(route!.unresolvedMemberRoleIds).toHaveLength(2);
  await expect(resources.resolveTeamRouteContext('team-2')).rejects.toThrow('teamUnavailable');
});

it('does not run a team whose leader is gone', async () => {
  const resources = await openTask({ id: 'team-1', name: 'Reports', leader: 'lead', members: [], missingMembers: 0, requirePlanApproval: false });
  await expect(resources.resolveTeamRouteContext('team-1')).rejects.toThrow('teamUnavailable');
});

it('makes no skill under the name of one the computer has', async () => {
  const { library } = await openTask();
  const { store, clock } = fixture;
  const saved = createLibrary(store, new TransferRegistry(clock), () => undefined as never);
  const daemon = { request: async (method: string, params: unknown) => {
    if (method === 'library.result') return saved.commitResult('r', params as DaemonParams<'library.result'>);
    if (method === 'library.commit') return saved.commitFiles({ runId: 'r', conversationId: 'c', projectKey: null }, params as DaemonParams<'library.commit'>);
    throw new Error(`Unexpected request: ${method}`);
  } } as unknown as Pick<DaemonChannel, 'request'>;
  vi.mocked(invoke).mockImplementation(async (command, args) => runDraftCommand(currentLibraryDraft()!, command, args as Record<string, unknown>));
  const tool = createWorkerLibraryTools(daemon, 'r', () => library).find(({ name }) => name === 'skill_manage')!;
  const create = async (name: string) => JSON.parse(String(await tool.execute(
    { action: 'create', name, frontmatter: { description: 'Mine' }, content: 'Write short notes.' }, { toolCallId: `call-${name}` })));

  expect(await create('notes')).toMatchObject({ success: false, error: expect.stringContaining('notes') });
  expect(await create('contract')).toMatchObject({ success: false, error: expect.stringContaining('contract') });
  expect(existsSync(join(store.dataDir, 'home/.abu/skills'))).toBe(false);
  expect(await create('letters')).toMatchObject({ success: true });
  expect(existsSync(join(store.dataDir, 'home/.abu/skills/letters/SKILL.md'))).toBe(true);
});
