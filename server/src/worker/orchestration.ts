import * as fs from 'node:fs/promises';
import path from 'node:path';
import type { Conversation, Skill, ToolExecutionContext } from '@/types';
import type { RuntimeHost } from '@/core/agent/runtimeHost';
import type { RuntimeModelIdentity } from '@/core/agent/runtimeModelIdentity';
import type { OrchestrationResources } from '@/core/agent/orchestrationResources';
import type { SupportedLocale } from '@/i18n/types';
import { SkillLoader } from '@/core/skill/loader';
import { AgentRegistry } from '@/core/agent/registry';
import { loadAllRules, type ProjectRulesSource } from '@/core/agent/projectRules';
import { createOrchestrator } from '@/core/agent/orchestratorCore';
import { createEntryOrchestration } from '@/core/agent/entryOrchestrationCore';
import { runtimeHostContext } from '../../../sidecar/src/runtimeHostContext';
import { ENV_SKILLS_DIR, ENV_WORKSPACE, isEnvPath, withEnvSkillFiles, type EnvFiles } from './hosts/envFiles';

function environmentSkill<T extends Skill | undefined | null>(skill: T): T {
  if (!skill || skill.source === 'project' || skill.source === 'project-standard') return skill;
  const skillDir = path.posix.join(ENV_SKILLS_DIR, skill.name);
  return { ...skill, skillDir, filePath: path.posix.join(skillDir, path.basename(skill.filePath)) };
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

async function readOptional(target: string): Promise<string> {
  return fs.readFile(target, 'utf8').then(undefined, (error: unknown) => {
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
      if (isEnvPath(target)) return new TextDecoder().decode(await env.read(target));
      return fs.readFile(serverPath(target), 'utf8');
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
}

/**
 * The resources the entry orchestration reads, taken from the server: the
 * skills and experts under the server home, the person's rules and memory
 * index, and the settings brought to the server.
 */
export async function createWorkerOrchestrationResources(input: WorkerOrchestrationInput): Promise<OrchestrationResources> {
  const { host, conversation, env, locale, projectKey } = input;
  const { homeDir } = host.directories;
  const skills = new SkillLoader();
  const agents = new AgentRegistry();
  const skillHost = { ...host, resourceFiles: withEnvSkillFiles(host.resourceFiles, env) };
  await runtimeHostContext.run(skillHost, async () => {
    await skills.discoverWorkspaceSkills(ENV_WORKSPACE, projectKey);
    await agents.discoverAgents();
  });
  const rules = createRuleSource(homeDir, env);
  return {
    skills: {
      fileReferenceRoot: ENV_SKILLS_DIR,
      getSkill: name => environmentSkill(skills.getSkill(name)),
      getAvailableSkills: () => skills.getAvailableSkills(),
      refreshSkill: name => runtimeHostContext.run(skillHost, async () => environmentSkill(await skills.refreshSkill(name))),
      loadSkill: name => runtimeHostContext.run(skillHost, async () => environmentSkill(await skills.loadSkill(name))),
      listSupportingFiles: name => runtimeHostContext.run(skillHost, () => skills.listSupportingFiles(name)),
    },
    agents: {
      getAgent: name => agents.getAgent(name),
      getAvailableAgents: () => agents.getAvailableAgents(),
    },
    settingsReader: host.settingsReader,
    conversationReader: { getConversation: id => id === conversation.id ? conversation : undefined },
    workspaceReader: { getCurrentPath: () => ENV_WORKSPACE },
    chatDelta: {
      setPendingProposalSignal: (id, value) => {
        if (id !== conversation.id) throw new Error('Conversation is outside this execution');
        conversation.pendingProposalSignal = value;
      },
    },
    getConversations: async () => [conversation],
    setSoulInitialized: () => { throw new Error('A worker does not edit the personality settings'); },
    loadSoul: async () => (await readOptional(path.join(homeDir, '.abu', 'SOUL.md'))).trim(),
    loadAllRules: workspace => loadAllRules(workspace, rules),
    loadMemoryIndex: async workspace => {
      if (!workspace) return readOptional(path.join(homeDir, '.abu', 'memory', 'MEMORY.md'));
      if (!projectKey) return '';
      return readOptional(path.join(homeDir, '.abu', 'projects', projectKey, 'memory', 'MEMORY.md'));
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
}) {
  const toolContext: ToolExecutionContext = {
    conversationId: request.conversationId, workspacePath: ENV_WORKSPACE, authorizationScopeId: request.runId,
  };
  return createEntryOrchestration(resources, createOrchestrator(resources))(
    request.conversationId, request.userMessage, undefined,
    { settingsForModel: request.settings, modelIdentity: request.modelIdentity }, request.signal, toolContext,
  );
}
