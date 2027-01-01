import * as fs from 'node:fs/promises';
import path from 'node:path';
import type { runFailureReason, TeamDefinition } from '@abu/protocol';
import type { z } from 'zod';
import type { Conversation, SubagentDefinition, ToolExecutionContext } from '@/types';
import type { TeamRouteContext } from '@/core/team/leaderRoute';
import type { RuntimeHost } from '@/core/agent/runtimeHost';
import type { RuntimeModelIdentity } from '@/core/agent/runtimeModelIdentity';
import type { OrchestrationResources } from '@/core/agent/orchestrationResources';
import type { SupportedLocale } from '@/i18n/types';
import { SkillLoader } from '@/core/skill/loader';
import { cloudToolPlacement } from '@/core/tools/cloudToolPlacement';
import type { SkillSourcePort } from '@/core/tools/definitions/skillTools';
import { AgentRegistry } from '@/core/agent/registry';
import { loadAllRules, type ProjectRulesSource } from '@/core/agent/projectRules';
import { createOrchestrator } from '@/core/agent/orchestratorCore';
import { createEntryOrchestration } from '@/core/agent/entryOrchestrationCore';
import { runtimeHostContext } from '../../../sidecar/src/runtimeHostContext';
import { scanMemoryAt } from '../../../sidecar/src/shims/memdirScan';
import { promptMemoryIndex } from '@/core/memdir/privateMemory';
import { resolveProjectKey } from '@/core/memdir/projectKey';
import { LEGACY_BUILTIN_MARKER, SKILL_SOURCE_MARKER, decodeSkillFile, SKILL_MANIFESTS } from './skillMount';
import type { WorkerLibrary } from './hosts/workerLibraryTools';
import { pluginSkillsRoot } from './hosts/workerPluginSkills';
import { ENV_SKILLS_DIR, ENV_WORKSPACE, EnvPathNotFound, isEnvPath, withEnvSkillFiles, type EnvFiles } from './hosts/envFiles';

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

async function readOptional(target: string): Promise<string> {
  return fs.readFile(target).then(decodeSkillFile, (error: unknown) => {
    if (isMissing(error)) return '';
    throw error;
  });
}

/**
 * Rule files: the person's own rules are on the server under its home, the
 * task folder's rules are inside the task environment.
 */
export function createRuleSource(homeDir: string, env: EnvFiles): ProjectRulesSource {
  const serverRoot = path.join(homeDir, '.abu');
  function serverPath(target: string): string {
    const resolved = path.resolve(target);
    if (resolved !== serverRoot && !resolved.startsWith(serverRoot + path.sep)) throw new Error(`Rule file is outside the rule directories: ${target}`);
    return resolved;
  }
  return {
    userRulesPath: path.join(serverRoot, 'ABU.md'),
    async readTextFile(target) {
      if (isEnvPath(target)) return decodeSkillFile(await env.read(target));
      return decodeSkillFile(await fs.readFile(serverPath(target)));
    },
    async exists(target) {
      if (isEnvPath(target)) return (await env.kind(target)) !== null;
      return fs.lstat(serverPath(target)).then(() => true, (error: unknown) => {
        if (isMissing(error)) return false;
        throw error;
      });
    },
    async readDir(target) {
      if (isEnvPath(target)) {
        return (await env.list(target)).map(entry => ({ name: entry.name, isFile: entry.kind === 'file', isSymlink: entry.kind === 'symlink' }));
      }
      const entries = await fs.readdir(serverPath(target), { withFileTypes: true });
      return entries.map(entry => ({ name: entry.name, isFile: entry.isFile(), isSymlink: entry.isSymbolicLink() }));
    },
    async lstat(target) {
      if (isEnvPath(target)) {
        const kind = await env.kind(target);
        if (!kind) throw new Error(`No such file or directory: ${target}`);
        return { isFile: kind === 'file', isDirectory: kind === 'directory', isSymlink: kind === 'symlink' };
      }
      const info = await fs.lstat(serverPath(target));
      return { isFile: info.isFile(), isDirectory: info.isDirectory(), isSymlink: info.isSymbolicLink() };
    },
  };
}

export interface WorkerOrchestrationInput {
  host: RuntimeHost;
  conversation: Conversation;
  env: EnvFiles;
  locale: SupportedLocale;
  projectKey?: string;
  /** The team of the conversation, as the run started with it. */
  team?: TeamDefinition;
  /** This run asks the person about the personality; no later task asks again. */
  introduceSoul(): Promise<void>;
}

/** The desktop words this failure itself (`runFailureReason`). */
const TEAM_UNAVAILABLE: z.output<typeof runFailureReason> = 'teamUnavailable';

/** The team with the experts on this server. A switched-off expert still works in a team, as on the computer. */
function workerTeam(team: TeamDefinition, findExpert: (name: string) => SubagentDefinition | undefined): TeamRouteContext {
  const leader = findExpert(team.leader);
  if (!leader) throw new Error(TEAM_UNAVAILABLE);
  const members = team.members.flatMap(name => findExpert(name) ?? []);
  const found = new Set(members.map(member => member.name));
  return {
    teamId: team.id, teamName: team.name, leader, members,
    unresolvedMemberRoleIds: [
      ...team.members.filter(name => !found.has(name)),
      ...Array.from({ length: team.missingMembers }, (_, index) => `missing-${index}`),
    ],
    leaderNote: team.leaderNote,
    requirePlanApproval: team.requirePlanApproval,
    ...(team.lastPlan && { lastPlan: { request: team.lastPlan.request, steps: team.lastPlan.steps } }),
  };
}

interface MountedSkill { name: string; source: string; manifests: Map<string, Uint8Array> }

async function readMountedSkills(env: EnvFiles): Promise<MountedSkill[]> {
  const skills: MountedSkill[] = [];
  for (const entry of await env.list(ENV_SKILLS_DIR)) {
    if (entry.kind !== 'directory') continue;
    const directory = path.posix.join(ENV_SKILLS_DIR, entry.name);
    const contents = await env.list(directory);
    const has = (name: string) => contents.some(item => item.name === name && item.kind === 'file');
    const copies = new Map<string, Uint8Array>();
    for (const filename of SKILL_MANIFESTS) {
      if (has(filename)) copies.set(filename, await env.read(path.posix.join(directory, filename)));
    }
    const source = has(SKILL_SOURCE_MARKER)
      ? decodeSkillFile(await env.read(path.posix.join(directory, SKILL_SOURCE_MARKER)))
      : has(LEGACY_BUILTIN_MARKER) ? 'builtin' : 'user';
    skills.push({ name: entry.name, source, manifests: copies });
  }
  return skills;
}

type SkillRoots = ReadonlyMap<string, string>;

/** The skills of the computer a run belongs to. The server's library does not hold them. */
function deviceSkillRoots({ homeDir }: RuntimeHost['directories']): SkillRoots {
  return new Map([['standard', path.join(homeDir, '.agents', 'skills')], ['plugin', pluginSkillsRoot(homeDir)]]);
}

function skillRoots(directories: RuntimeHost['directories'], projectKey?: string): SkillRoots {
  const library = path.join(directories.homeDir, '.abu');
  const project = projectKey && path.join(library, 'projects', projectKey, 'skills');
  return new Map([
    ...deviceSkillRoots(directories),
    ['user', path.join(library, 'skills')], ['builtin', path.join(directories.resourceDir, 'builtin-skills')],
    ...(project ? [['workspace-auto', project], ['draft', path.join(project, 'drafts')]] as const : []),
  ]);
}

/** Presents mounted skills as SkillLoader's source directories. */
function withMountedSkills(files: RuntimeHost['resourceFiles'], sources: SkillRoots, skills: readonly MountedSkill[]): RuntimeHost['resourceFiles'] {
  const roots = new Map<string, string[]>();
  for (const root of sources.values()) roots.set(root, []);
  const manifests = new Map<string, Uint8Array>();
  for (const skill of skills) {
    const root = sources.get(skill.source);
    if (!root) throw new Error('Invalid mounted skill source');
    roots.get(root)!.push(skill.name);
    for (const [filename, bytes] of skill.manifests) manifests.set(path.join(root, skill.name, filename), bytes);
  }
  function manifest(target: string) {
    if (!roots.has(path.dirname(path.dirname(target)))) return;
    const bytes = manifests.get(target);
    if (!bytes) throw new EnvPathNotFound(target);
    return bytes;
  }
  return {
    ...files,
    exists: async target => roots.has(target) || files.exists(target),
    async readDir(target) {
      const names = roots.get(target);
      if (!names) return files.readDir(target);
      return names.map(name => ({ name, isDirectory: true, isFile: false, isSymlink: false }));
    },
    async lstat(target) {
      const bytes = manifest(target);
      if (!bytes) return files.lstat!(target);
      return { isDirectory: false, isFile: true, isSymlink: false, size: bytes.length, mtime: null };
    },
    async readTextFile(target) {
      const bytes = manifest(target);
      return bytes ? decodeSkillFile(bytes) : files.readTextFile(target);
    },
  };
}

/** Build the worker's routing and prompt resources for this task environment. */
export async function createWorkerOrchestrationResources(input: WorkerOrchestrationInput): Promise<OrchestrationResources & { skills: SkillSourcePort; library: WorkerLibrary }> {
  const { host, conversation, env, locale } = input;
  const projectKey = resolveProjectKey(null, input.projectKey);
  const { homeDir } = host.directories;
  const skills = new SkillLoader();
  const agents = new AgentRegistry();
  const skillHost = { ...host, resourceFiles: withEnvSkillFiles(host.resourceFiles, env) };
  // Read before the loader's optional directory scans, so a failed env.file request stops startup.
  const mounted = await readMountedSkills(env);
  const discoveryHost = { ...skillHost, resourceFiles: withMountedSkills(skillHost.resourceFiles, skillRoots(host.directories, projectKey), mounted) };
  // The tools that write skills read the library on the server, and the skills of the computer as they are mounted.
  const deviceRoots = deviceSkillRoots(host.directories);
  const libraryHost = { ...skillHost,
    resourceFiles: withMountedSkills(skillHost.resourceFiles, deviceRoots, mounted.filter(skill => deviceRoots.has(skill.source))) };
  await runtimeHostContext.run(discoveryHost, async () => {
    await skills.discoverWorkspaceSkills(ENV_WORKSPACE, projectKey);
    // Refresh and supporting-file lookups use the loader's own records.
    for (const { name } of skills.getAvailableSkills({ includeDrafts: true })) {
      const skill = skills.getSkill(name);
      if (!skill || skill.source === 'project' || skill.source === 'project-standard') continue;
      skill.skillDir = path.posix.join(ENV_SKILLS_DIR, name);
      skill.filePath = path.posix.join(skill.skillDir, path.basename(skill.filePath));
    }
  });
  const reloadExperts = () => runtimeHostContext.run(skillHost, () => agents.discoverAgents());
  await reloadExperts();
  const rules = createRuleSource(homeDir, env);
  return {
    library: { host: libraryHost, reloadExperts: async () => { await reloadExperts(); } },
    skills: {
      fileReferenceRoot: ENV_SKILLS_DIR,
      ready: options => skills.ready(options),
      getSkill: name => skills.getSkill(name),
      isBlockedByPolicy: name => skills.isBlockedByPolicy(name),
      loadSupportingFile: (name, file) => runtimeHostContext.run(skillHost, () => skills.loadSupportingFile(name, file)),
      getAvailableSkills: () => skills.getAvailableSkills(),
      refreshSkill: name => runtimeHostContext.run(skillHost, () => skills.refreshSkill(name)),
      loadSkill: name => runtimeHostContext.run(skillHost, () => skills.loadSkill(name)),
      listSupportingFiles: name => runtimeHostContext.run(skillHost, () => skills.listSupportingFiles(name)),
    },
    agents: {
      getAgent: name => agents.getAgent(name),
      getAvailableAgents: () => agents.getAvailableAgents(),
    },
    settingsReader: host.settingsReader,
    conversationReader: { getConversation: id => id === conversation.id ? conversation : undefined },
    workspaceReader: { getCurrentPath: () => ENV_WORKSPACE },
    getConversations: async () => [conversation],
    setSoulInitialized: input.introduceSoul,
    loadSoul: async () => (await readOptional(path.join(homeDir, '.abu', 'SOUL.md'))).trim(),
    loadAllRules: workspace => loadAllRules(workspace, rules),
    loadMemoryIndex: async workspace => {
      if (workspace && !projectKey) return '';
      const project = workspace && projectKey ? ['projects', projectKey] : [];
      const dir = path.join(homeDir, '.abu', ...project, 'memory');
      return promptMemoryIndex((await scanMemoryAt(dir)).headers);
    },
    getSessionOutputDir: async () => ENV_WORKSPACE,
    prepareSuggestedWorkspace: async () => ENV_WORKSPACE,
    resolveTeamRouteContext: async teamId => {
      if (!teamId) return null;
      if (input.team?.id !== teamId) throw new Error(TEAM_UNAVAILABLE);
      return workerTeam(input.team, name => agents.getAgent(name));
    },
    isWindows: () => false,
    hasElectronCommandHost: () => false,
    isMcpConnected: () => false,
    hasEmbeddedPython: async () => false,
    supportsMediaOut: async () => false,
    isLabsFlagOn: () => false,
    getLocale: () => locale,
    now: () => new Date(),
    getCapabilities: () => ({
      toolNames: new Set(host.toolInvoker.getAllTools().map(tool => tool.name)),
      directDelegation: true,
      skillsDir: ENV_SKILLS_DIR,
      agentsDir: ENV_SKILLS_DIR,
    }),
    strictResourceReads: true,
  };
}

/** The route and system prompt of a new run, computed by the worker itself. */
export async function orchestrateEntry(resources: OrchestrationResources, request: {
  conversationId: string;
  userMessage: string;
  settings: Parameters<ReturnType<typeof createEntryOrchestration>>[3]['settingsForModel'];
  modelIdentity: RuntimeModelIdentity;
  signal: AbortSignal;
  runId: string;
  purpose?: 'compaction';
}) {
  const toolContext: ToolExecutionContext = {
    conversationId: request.conversationId, workspacePath: ENV_WORKSPACE, authorizationScopeId: request.runId,
  };
  const entry = await createEntryOrchestration(resources, createOrchestrator(resources))(
    request.conversationId, request.userMessage, undefined,
    { settingsForModel: request.settings, modelIdentity: request.modelIdentity, purpose: request.purpose }, request.signal, toolContext,
  );
  entry.systemPromptSections.push({
    name: 'computer-only-tools', cacheable: false,
    text: [
      "The following capabilities are available only on the user's computer.",
      'When a step requires one of them, tell the user directly that this step must be performed on that computer. Never claim it has been completed.',
      ...Object.entries(cloudToolPlacement).flatMap(([name, placement]) =>
        placement === 'cloud' ? [] : [`- ${name}: ${placement.reason}`]),
    ].join('\n'),
  });
  return entry;
}
