import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { RuntimeHost } from '@/core/agent/runtimeHost';
import { agentRegistry } from '@/core/agent/registry';
import { saveAgentTool } from '@/core/tools/definitions/saveItemTool';
import { improveSkillDescriptionTool, testSkillTriggerTool } from '@/core/tools/definitions/skillEvalTools';
import { skillManageTool } from '@/core/tools/definitions/skillManageTool';
import { updateSoulTool } from '@/core/tools/definitions/updateSoulTool';
import { rescanSkills } from '@/core/skill/skillFolder';
import type { ToolDefinition, ToolExecutionContext, ToolResult } from '@/types';
import { getI18n } from '@/i18n';
import { runtimeHostContext } from '../../../../sidecar/src/runtimeHostContext';
import type { DaemonChannel } from '../daemonChannel';
import { externalInputDigest } from '../externalOps';
import { ENV_WORKSPACE } from './envFiles';
import { createLibraryDraft, runWithLibraryDraft, type LibraryChange } from './libraryDraft';
import { runWithDownloads } from './workerHttp';

/** Another device can change the same files while a tool works; the tool then starts again from what is there now. */
const ATTEMPTS = 3;

export interface WorkerLibrary {
  /** The host the tools read with: the library on the server and the files of the task environment. */
  host: RuntimeHost;
  /** Read the experts again, so that this run can delegate to a new one. */
  reloadExperts(): Promise<void>;
}

// The loader and the registry the tools use are one per process, and experts call tools at the same time.
let next = Promise.resolve();
async function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const previous = next;
  const { promise, resolve } = Promise.withResolvers<void>();
  next = promise;
  await previous;
  try { return await work(); } finally { resolve(); }
}

async function stage(directory: string, changes: readonly LibraryChange[]) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const staged = [];
  for (const { path: target, expected, content } of changes) {
    if (content === null) {
      staged.push({ path: target, expected, staged: null });
      continue;
    }
    const sha256 = createHash('sha256').update(content).digest('hex');
    const file = path.join(directory, sha256);
    // The name is the digest. A file that is there is whole, and an accepted write can still need it.
    if (!existsSync(file)) {
      const temporary = path.join(directory, randomUUID());
      await fs.writeFile(temporary, content, { mode: 0o600 });
      await fs.rename(temporary, file);
    }
    staged.push({ path: target, expected, staged: { sha256, size: content.byteLength } });
  }
  return staged;
}

/** What `skill_manage` answers. */
const skillAnswer = z.discriminatedUnion('success', [
  z.looseObject({ success: z.literal(true), message: z.string(), notice_card: z.unknown().optional() }),
  z.looseObject({ success: z.literal(false) }),
]);

/** What the tool answers and whether its changes are to be kept: `skill_manage` states a failure in its answer. */
function outcome(tool: ToolDefinition, result: ToolResult): { answer: string; keep: boolean } {
  if (typeof result !== 'string') throw new Error(`Unexpected result: ${tool.name}`);
  if (tool !== skillManageTool) return { answer: result, keep: true };
  const parsed = skillAnswer.parse(JSON.parse(result));
  // A proposed draft is no skill yet.
  if (!parsed.success || parsed.notice_card !== undefined) return { answer: result, keep: parsed.success };
  // The task environment holds the skills as they were when the run started.
  const message = `${parsed.message} ${getI18n().toolResult.library.skillsFromNextMessage}`;
  return { answer: JSON.stringify({ ...parsed, message }, null, 2), keep: true };
}

/** The tools that write skills, experts and the personality on the server. */
export function createWorkerLibraryTools(daemon: Pick<DaemonChannel, 'request'>, runId: string, library: () => WorkerLibrary): ToolDefinition[] {
  async function run(tool: ToolDefinition, input: Record<string, unknown>, context: ToolExecutionContext | undefined): Promise<ToolResult> {
    const toolUseId = context?.toolCallId;
    if (!toolUseId) throw new Error(`Tool call identity is required: ${tool.name}`);
    const inputDigest = externalInputDigest(input);
    const { host, reloadExperts } = library();
    const finished = await daemon.request('library.result', { toolUseId, inputDigest });
    if (finished) return finished.result;
    const { homeDir, appDataDir } = host.directories;
    // Without a project no draft is kept: the person has approved this very change to their own skills.
    const effective = tool === skillManageTool && !host.memoryProjectKey ? { ...input, agent_proposed: false } : input;
    return runtimeHostContext.run(host, () => runWithDownloads(daemon, toolUseId, async () => {
      for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        const draft = createLibraryDraft(homeDir, host.memoryProjectKey ?? null);
        const result = await runWithLibraryDraft(draft, async () => {
          await rescanSkills(ENV_WORKSPACE);
          await agentRegistry.discoverAgents();
          return tool.execute(effective, { ...context, workspacePath: ENV_WORKSPACE });
        });
        const changes = draft.changes();
        const { answer, keep } = outcome(tool, result);
        if (!changes.length || !keep) return result;
        const { committed } = await daemon.request('library.commit', {
          toolUseId, inputDigest, result: answer, changes: await stage(path.join(appDataDir, 'library-staging', runId), changes),
        });
        if (!committed) continue;
        await reloadExperts();
        return answer;
      }
      return `Error: ${getI18n().toolResult.library.conflict}`;
    }));
  }

  return [skillManageTool, saveAgentTool, updateSoulTool].map(tool => ({
    ...tool,
    ...(tool === skillManageTool && {
      description: `${tool.description}\nIn this cloud task a new or changed skill can be used from the next message on. Without a project folder, skills are saved to the person's own skills, which every task uses.`,
    }),
    location: 'server', externalEffect: 'none', isConcurrencySafe: false,
    execute: (input, context) => oneAtATime(() => run(tool, input, context)),
  }));
}

/** The tools that try out a skill's description. They write nothing and ask the model of the run. */
export function createWorkerSkillEvalTools(library: () => WorkerLibrary): ToolDefinition[] {
  return [testSkillTriggerTool, improveSkillDescriptionTool].map(tool => ({
    ...tool, location: 'server', externalEffect: 'none',
    execute(input, context) {
      const { host } = library();
      return runtimeHostContext.run(host, async () => {
        // The tool reads the list of skills before it first waits, so the list is the one just read.
        const { answer } = await oneAtATime(async () => {
          // A draft reads the skills on the server, those saved in this run included.
          const saved = createLibraryDraft(host.directories.homeDir, host.memoryProjectKey ?? null);
          await runWithLibraryDraft(saved, () => rescanSkills(ENV_WORKSPACE));
          return { answer: tool.execute(input, context) };
        });
        return answer;
      });
    },
  }));
}
