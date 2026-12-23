import * as fs from 'node:fs/promises';
import path from 'node:path';
import type { Conversation, ToolExecutionContext } from '@/types';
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
  /** This run asks the person about the personality; no later task asks again. */
  introduceSoul(): Promise<void>;
}

// Present the merged mount as SkillLoader's source directories. Read the manifests
// before its optional directory scans so a failed env.file request stops startup.
async function skillDiscoveryFiles(host: RuntimeHost, env: EnvFiles, projectKey?: string): Promise<RuntimeHost['resourceFiles']> {
  const files = host.resourceFiles;
  const user = path.join(host.directories.homeDir, '.abu', 'skills');
  const builtin = path.join(host.directories.resourceDir, 'builtin-skills');
  const sources = new Map([['user', user], ['builtin', builtin]]);
  if (projectKey) {
    const project = path.join(host.directories.homeDir, '.abu', 'projects', projectKey, 'skills');
    sources.set('workspace-auto', project);
    sources.set('draft', path.join(project, 'drafts'));
  }
  const roots = new Map<string, string[]>();
  for (const root of sources.values()) roots.set(root, []);
  roots.set(path.join(host.directories.homeDir, '.agents', 'skills'), []);
  const manifests = new Map<string, Uint8Array>();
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
    const root = sources.get(source);
    if (!root) throw new Error('Invalid mounted skill source');
    roots.get(root)!.push(entry.name);
    for (const [filename, bytes] of copies) manifests.set(path.join(root, entry.name, filename), bytes);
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
  const discoveryHost = { ...skillHost, resourceFiles: await skillDiscoveryFiles(skillHost, env, projectKey) };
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
    library: { host: skillHost, reloadExperts: async () => { await reloadExperts(); } },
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
      if (teamId) throw new Error('A worker does not run teams');
      return null;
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
