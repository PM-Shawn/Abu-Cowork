import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Validator, type Schema } from '@cfworker/json-schema';
import type { ToolDefinition, ToolExecutionContext, ToolResult } from '@/types';
import type { ToolInvoker } from '@/core/agent/ports/toolInvoker';
import type { ToolFileAccess } from '@/core/tools/fileOperation';
import { getPermissionStrategy, type PermissionMode } from '@/core/permissions/permissionMode';
import { analyzeCommand } from '@/core/tools/commandSafety';
import { decideCommandUnderRunPermissionCeiling, decideFileUnderRunPermissionCeiling, decideStateChangingToolUnderRunPermissionCeiling,
  decideToolUnderRunPermissionCeiling, getReadOnlyRunToolAllowlist, getSafeRunToolAllowlist } from '@/core/permissions/runPermissionCeiling';
import { classifySelfExtension, skillWriteAffectsAllTasks } from '@/core/permissions/selfExtensionPolicy';
import { saveAgentWouldReplace } from '@/core/tools/helpers/abuItemPaths';
import { LABS_GATED_TOOLS } from '@/core/labs/registry';
import { matchesToolName } from '@/core/skill/toolFilter';
import { daemonMethods, type WorkerStartParams } from '@abu/protocol/worker';
import { resultCount, searchLimits } from '@abu/protocol/tool-limits';
import { reviewAction } from '@/core/safety/reviewer';
import { batchDefinition, delegateDefinition, type createWorkerExperts } from './workerDelegation';
import { toolResultToString } from '@/core/tools/toolResultToString';
import { format, getI18n } from '@/i18n';
import { commandPurpose } from '@/utils/commandPurpose';
import {
  readFileTool, writeFileTool, editFileTool, deleteFileTool, listDirectoryTool, searchFilesTool, findFilesTool,
} from '@/core/tools/definitions/fileTools';
import { createReportPlanTool } from '@/core/tools/definitions/memoryToolSpecs';
import { applyPatchTool, parsePatchOperations, resolvePatchPath } from '@/core/tools/definitions/patchTools';
import { createPresentFilesTool, parsePresentedFilesInput } from '@/core/tools/definitions/presentTools';
import { readMeTool, showWidgetInputError, showWidgetTool } from '@/core/tools/definitions/widgetTools';
import { createCapabilitySnapshotTool, createToolSearchTool, formatSystemInfo, systemInfoSpec } from '@/core/tools/definitions/runtimeInfoSpecs';
import { classifyConcurrencySafety } from '@/core/tools/toolInventory';
import { TOOL_NAMES } from '@/core/tools/toolNames';
import { runCommandTool } from '@/core/tools/definitions/commandTools';
import { processImageTool } from '@/core/tools/definitions/processImageTool';
import { createWorkerEditImageTool, createWorkerGenerateImageTool, generateImageTargets } from './workerImages';
import { createEnvFetchTool } from './envFetch';
import { createWebSearchTool, DEFAULT_SEARCH_MARKET } from '@/core/tools/definitions/webTools';
import { commandInput, createEnvJobTools, runEnvCommand, startEnvJob } from './envJobs';
import { askUserQuestionInputError, askUserQuestionTool } from '@/core/tools/definitions/askUserQuestionTool';
import type { DeviceToolDefinition, ServerToolDefinition } from '@abu/protocol/worker';
import { manageGoalSpec } from '@/core/goal/manageGoalSpec';
import type { GoalState } from '@/core/goal/goalTypes';
import type { DaemonChannel } from '../daemonChannel';
import { enterWait, type WaitDetail } from '../waits';
import { externalInputDigest } from '../externalOps';
import { createLocalStepTools } from '../localStepTools';
import { createConnectorTools } from '../connectorTools';
import { ENV_HOME, ENV_WORKSPACE, isEnvPath, type EnvFiles } from './envFiles';
import { createEnvFileAccess } from './envFileAccess';
import type { SavedResults } from './savedResults';
import { workerMemoryTools } from './workerMemory';
import { createWorkerAutomationTools } from './workerAutomations';
import { createWorkerLibraryTools, createWorkerSkillEvalTools, type WorkerLibrary } from './workerLibraryTools';
import { createWorkerRecordTools } from './workerRecordTools';
import type { SkillCheckOptions } from './workerSkillChecks';
import { createSkillTools, type SkillHost } from '@/core/tools/definitions/skillTools';

/** How long a command a skill runs around a tool call may take, the same as on the computer. */
const SKILL_COMMAND_TIMEOUT_MS = 10_000;

/** Tools that act on the one entry their `path` names. */
const FILE_TOOLS: readonly ToolDefinition[] = [
  readFileTool,writeFileTool, editFileTool, deleteFileTool, listDirectoryTool, searchFilesTool, findFilesTool,
];
const WRITING_FILE_TOOLS: ReadonlySet<string> = new Set([writeFileTool, editFileTool, deleteFileTool].map(tool => tool.name));
/** Tools that name their files in arguments of their own and resolve them themselves. */
const MULTI_FILE_TOOLS: readonly ToolDefinition[] = [
  applyPatchTool,
  createPresentFilesTool(() => ({ allows: async target => isEnvPath(target), release: () => {} })),
  processImageTool,
];

/** The entries a file tool acts on, for the run's permission ceiling. A patch that cannot be parsed names none; the tool reports it. */
function fileTargets(name: string, input: Record<string, unknown>): Array<{ path: string; capability: 'read' | 'write' }> {
  const resolve = (target: unknown) => path.posix.resolve(ENV_WORKSPACE, typeof target === 'string' ? target : '.');
  if (FILE_TOOLS.some(tool => tool.name === name)) {
    return [{ path: resolve(input.path), capability: WRITING_FILE_TOOLS.has(name) ? 'write' : 'read' }];
  }
  if (name === applyPatchTool.name) {
    const parsed = parsePatchOperations(typeof input.input === 'string' ? input.input : '');
    if ('error' in parsed) return [];
    return parsed.operations.flatMap(op => [op.path, ...(op.type === 'update' && op.moveTo ? [op.moveTo] : [])])
      .map(target => ({ path: resolvePatchPath(target, ENV_WORKSPACE), capability: 'write' }));
  }
  if (name === TOOL_NAMES.PRESENT_FILES) return parsePresentedFilesInput(input.files).map(file => ({ path: resolve(file.path), capability: 'read' }));
  if (name === TOOL_NAMES.PROCESS_IMAGE) {
    return [{ path: resolve(input.input_path), capability: 'read' }, { path: resolve(input.output_path), capability: 'write' }];
  }
  if (name === TOOL_NAMES.GENERATE_IMAGE) return generateImageTargets(input);
  if (name === TOOL_NAMES.EDIT_IMAGE) return [{ path: ENV_WORKSPACE, capability: 'write' }];
  return [];
}

/**
 * Tools that throw on input they cannot use. A throw ends the run here, because it may hide an unknown
 * outcome, so their input is checked first and the model gets the answer the computer gives it.
 */
const INPUT_ERRORS: Readonly<Record<string, ((input: Record<string, unknown>) => string | undefined) | undefined>> = {
  [TOOL_NAMES.SHOW_WIDGET]: showWidgetInputError,
  [TOOL_NAMES.ASK_USER_QUESTION]: askUserQuestionInputError,
};

/** Tools that write skills, experts and the personality, whose answer the daemon keeps with the write. */
const LIBRARY_TOOLS: ReadonlySet<string> = new Set([TOOL_NAMES.SKILL_MANAGE, TOOL_NAMES.SAVE_AGENT, TOOL_NAMES.UPDATE_SOUL]);

/** Tools that use their input as it is declared, for the same reason: it is checked against their schema. */
const SCHEMA_CHECKED_TOOLS: ReadonlySet<string> = new Set([
  ...LIBRARY_TOOLS, TOOL_NAMES.MANAGE_SCHEDULED_TASK, TOOL_NAMES.MANAGE_TRIGGER, TOOL_NAMES.CREATE_TODO, TOOL_NAMES.LOG_TASK_COMPLETION,
  TOOL_NAMES.TEST_SKILL_TRIGGER, TOOL_NAMES.IMPROVE_SKILL_DESCRIPTION,
]);

function schemaError(tool: ToolDefinition, input: Record<string, unknown>): string | undefined {
  if (!SCHEMA_CHECKED_TOOLS.has(tool.name)) return undefined;
  const checked = new Validator(tool.inputSchema as unknown as Schema).validate(input);
  return checked.valid ? undefined : checked.errors.map(({ instanceLocation, error }) => `${instanceLocation}: ${error}`).join('\n');
}

type Gate ={ decision: 'allow' } | { decision: 'deny'; reason: string } | { decision: 'confirm'; detail: WaitDetail };

export interface WorkerToolInvokerOptions {
  skills: () => SkillHost;
  library: () => WorkerLibrary;
  /** Whether the person has turned a Labs experiment on. */
  labsFlag(id: string): boolean;
  ceiling?: WorkerStartParams['runPermissionCeiling'];
  daemon: Pick<DaemonChannel, 'request'>;
  env: EnvFiles;
  savedResults: SavedResults;
  conversationId: string;
  runId: string;
  signal: AbortSignal;
  /** Read for every call: the person can change the mode while the run works. */
  permissionMode(): PermissionMode;
  experts: () => ReturnType<typeof createWorkerExperts>;
  deviceTools: readonly DeviceToolDefinition[];
  serverTools: readonly ServerToolDefinition[];
  /** The conversation's goal changed through `manage_goal`: the run's own view of it follows. */
  goalChanged: (goal: GoalState | null) => void;
  /** The run's own progress, which `report_plan` reads and writes. */
  plan: Parameters<typeof createReportPlanTool>[0];
  browserTools?: readonly ToolDefinition[];
}

/**
 * The tools a worker offers: files and commands in the task environment,
 * web requests, questions to the person, the tools of the connectors on the
 * server, and the tools of the person's computer. Each call is gated by the run's permission mode; a call that
 * needs the person's decision waits for it.
 */
export function createWorkerToolInvoker(options: WorkerToolInvokerOptions) {
  const ceiling = options.ceiling ?? null;
  const roster = ceiling?.capability === 'read_tools' ? getReadOnlyRunToolAllowlist()
    : ceiling?.capability === 'safe_tools' ? getSafeRunToolAllowlist()
    : ceiling && 'allowedTools' in ceiling ? ceiling.allowedTools : undefined;
  const owned = new WeakSet<ToolFileAccess>();
  const invocation = new AsyncLocalStorage<{ toolUseId: string; toolName: string; input: Record<string, unknown> }>();

  function questionIdentity(toolUseId: string) {
    const call = invocation.getStore();
    if (call?.toolUseId !== toolUseId) throw new Error('Question requires its invoking tool');
    return { toolName: call.toolName, inputDigest: externalInputDigest(call.input) };
  }
  const catalog = new Map<string, ToolDefinition>();
  const search = createWebSearchTool((query, params, context) => {
    if (!context?.toolCallId) throw new Error('Search requires a tool identity');
    return options.daemon.request('web.search', { toolUseId: context.toolCallId, query, ...params });
  });
  catalog.set(search.name, {
    ...search, location: 'server', externalEffect: 'none',
    async execute(input, context) {
      const parsed = daemonMethods['web.search'].params.safeParse({
        toolUseId: context?.toolCallId, query: input.query, count: resultCount(input.count, searchLimits),
        market: input.market === undefined ? DEFAULT_SEARCH_MARKET : input.market, freshness: input.freshness,
      });
      if (!parsed.success || !parsed.data.query.trim()) return format(getI18n().toolResult.web.invalidSearch, searchLimits);
      return search.execute(parsed.data, context);
    },
  });
  for (const tool of [
    ...workerMemoryTools(options.daemon), ...createWorkerLibraryTools(options.daemon, options.runId, options.library),
    ...createWorkerSkillEvalTools(options.library), ...createWorkerAutomationTools(options.daemon), ...createWorkerRecordTools(options.daemon),
  ]) catalog.set(tool.name, tool);
  for (const tool of Object.values(createSkillTools(options.skills))) {
    catalog.set(tool.name, { ...tool, externalEffect: 'none', location: 'server' });
  }
  catalog.set(delegateDefinition.name, { ...delegateDefinition, execute: (input, context) => options.experts().delegate(input, context) });
  catalog.set(batchDefinition.name, { ...batchDefinition, execute: (input, context) => options.experts().batch(input, context) });
  for (const tool of [
    ...FILE_TOOLS, ...MULTI_FILE_TOOLS, showWidgetTool, readMeTool, createReportPlanTool(options.plan),
    createToolSearchTool(() => invoker.getAllTools()),
    createCapabilitySnapshotTool(() => ({
      permissionMode: options.permissionMode(),
      computerUseEnabled: false,
      entries: invoker.getAllTools().map(offered => {
        const separator = offered.name.indexOf('__');
        return {
          name: offered.name,
          source: separator > 0 ? { kind: 'mcp', server: offered.name.slice(0, separator) } : { kind: 'builtin' },
          unavailableReasons: [], concurrencySafety: classifyConcurrencySafety(offered), policy: { decision: 'allow' },
        };
      }),
    })),
    { ...systemInfoSpec, execute: async () => formatSystemInfo([
      ['Platform', 'linux (the task environment on the server)'], ['Username', path.posix.basename(ENV_HOME)],
      ['Home Directory', ENV_HOME], ['Task Folder', ENV_WORKSPACE],
    ]) } satisfies ToolDefinition,
  ]) catalog.set(tool.name, { ...tool, externalEffect: 'none', location: 'server' });
  catalog.set(runCommandTool.name, {
    ...runCommandTool,
    description: `${runCommandTool.description}\nCommands run with /bin/sh in a Linux task environment; the task folder is ${ENV_WORKSPACE}.`,
    descriptionByFamily: undefined,
    externalEffect: 'none',
    location: 'server',
    execute: (input, context) => {
      if (!context?.toolCallId) throw new Error('Command requires a tool call identity');
      return input.background === true
        ? startEnvJob(options.daemon, input, context.toolCallId)
        : runEnvCommand(options.env, input, context.toolCallId, context);
    },
  });
  const fetchTool = createEnvFetchTool(options.daemon);
  catalog.set(fetchTool.name, fetchTool);
  for (const tool of createEnvJobTools(options.daemon)) catalog.set(tool.name, tool);
  for (const tool of [createWorkerGenerateImageTool(options.daemon), createWorkerEditImageTool(options.daemon)]) catalog.set(tool.name, tool);
  for (const tool of options.browserTools ?? []) catalog.set(tool.name, tool);
  catalog.set(askUserQuestionTool.name, { ...askUserQuestionTool, externalEffect: 'none', location: 'server' });
  // The daemon owns the conversation's goal: it applies the call and words the result.
  catalog.set(manageGoalSpec.name, {
    ...manageGoalSpec,
    externalEffect: 'none',
    location: 'server',
    execute: async (input, context) => {
      // A delegated agent never changes the goal; the daemon cannot tell its calls apart.
      if (context?.agentRunId) return getI18n().toolResult.goal.deniedSubagent;
      const answer = await options.daemon.request('goal.manage', { input: input as never });
      options.goalChanged(answer.goal);
      return answer.result;
    },
  });
  for (const tool of createLocalStepTools(options.daemon, options.deviceTools)) {
    if (catalog.has(tool.name)) throw new Error(`Device tool name is already taken: ${tool.name}`);
    catalog.set(tool.name, tool);
  }
  for (const tool of createConnectorTools(options.daemon, options.serverTools)) {
    if (catalog.has(tool.name)) throw new Error(`Connector tool name is already taken: ${tool.name}`);
    catalog.set(tool.name, tool);
  }

  function openFileOperation(_toolName: string, input: Record<string, unknown>, context?: ToolExecutionContext): Promise<ToolFileAccess> {
    if (context?.conversationId && context.conversationId !== options.conversationId) throw new Error('Conversation is outside this execution');
    const signal = context?.abortSignal ? AbortSignal.any([options.signal, context.abortSignal]) : options.signal;
    const files = createEnvFileAccess(options.env, options.savedResults, input, signal, context?.toolCallId);
    const dispose = files.dispose;
    files.dispose = async () => { owned.delete(files); await dispose(); };
    owned.add(files);
    return Promise.resolve(files);
  }

  function answered({ decision, reason }: { decision: 'allow' | 'deny'; reason?: string }): Gate {
    if (decision === 'allow') return { decision };
    return { decision, reason: [getI18n().commandConfirm.userCancelled, reason].filter(Boolean).join(': ') };
  }

  /** What Abu writes to change its own abilities or to work later by itself needs the person's yes, as on the computer. */
  async function gateSelfExtension(name: string, input: Record<string, unknown>, toolUseId: string): Promise<Gate> {
    const facts = name === TOOL_NAMES.SAVE_AGENT
      ? { saveAgentReplaces: input.overwrite === true || await saveAgentWouldReplace(input.name) } : {};
    const extension = name === TOOL_NAMES.SKILL_MANAGE
      ? skillWriteAffectsAllTasks(input, Boolean(options.library().host.memoryProjectKey))
      : classifySelfExtension(name, input, facts);
    if (!extension) return { decision: 'allow' };
    const allowed = decideStateChangingToolUnderRunPermissionCeiling(ceiling, 'self-extension');
    if (allowed.decision === 'deny') return { decision: 'deny', reason: allowed.reason! };
    // The computer that carries out one of its own tools asks there.
    if (options.deviceTools.some(tool => tool.name === name)) return { decision: 'allow' };
    if (LIBRARY_TOOLS.has(name)) {
      // A step that runs again after its write finds the changed library: its answer is there already.
      const finished = await options.daemon.request('library.result', { toolUseId, inputDigest: externalInputDigest(input) });
      if (finished) return { decision: 'allow' };
    }
    if (getPermissionStrategy(options.permissionMode()).decideOtherTool('state-changing', false) === 'allow') return { decision: 'allow' };
    // An expert of that name that appears while the person decides makes this another request.
    const identity = { toolName: name, inputDigest: externalInputDigest({ input, ...facts }) };
    const recorded = await options.daemon.request('approvals.lookup', { toolUseId, ...identity });
    if (recorded && recorded.decision !== 'confirm') return answered({ decision: recorded.decision, reason: recorded.reason });
    return { decision: 'confirm', detail: {
      ...identity, summary: extension.summary, level: 'warn', reason: getI18n().commandConfirm.selfExtensionReason,
    } };
  }

  async function gate(name: string, input: Record<string, unknown>, toolUseId: string): Promise<Gate> {
    const toolDecision = decideToolUnderRunPermissionCeiling(ceiling, name, input);
    if (toolDecision.decision === 'deny') return { decision: 'deny', reason: toolDecision.reason! };
    for (const target of ceiling ? fileTargets(name, input) : []) {
      const inRunScope = target.path === ENV_WORKSPACE || target.path.startsWith(ENV_WORKSPACE + '/')
        || (target.capability === 'read' && options.savedResults.holds(target.path));
      const decision = decideFileUnderRunPermissionCeiling(ceiling, target.capability, inRunScope);
      if (decision.decision === 'deny') return { decision: 'deny', reason: decision.reason! };
    }
    if (name !== runCommandTool.name) return gateSelfExtension(name, input, toolUseId);
    const parsed = commandInput.safeParse(input);
    if (!parsed.success) return { decision: 'deny', reason: `Error: Invalid command arguments: ${parsed.error.issues[0].message}` };
    const { command, cwd } = parsed.data;
    const analysis = analyzeCommand(command);
    const commandDecision = decideCommandUnderRunPermissionCeiling(ceiling, { command, level: analysis.level, reason: analysis.reason }, analysis.readOnly, 'inside');
    if (commandDecision.decision === 'deny') return { decision: 'deny', reason: commandDecision.reason! };
    const t = getI18n();
    if (analysis.level === 'block') return { decision: 'deny', reason: `Error: ${t.commandConfirm.blocked}: ${analysis.reason}` };
    const identity = { toolName: name, inputDigest: externalInputDigest(input) };
    const recorded = await options.daemon.request('approvals.lookup', { toolUseId, ...identity });
    if (recorded && recorded.decision !== 'confirm') return answered({ decision: recorded.decision, reason: recorded.reason });
    const purpose = commandPurpose(input);
    const detail = { ...identity, command, level: analysis.level, reason: analysis.reason,
      ...(purpose !== undefined && { purpose }), ...(cwd !== ENV_WORKSPACE && { cwd }) };
    if (recorded?.decision === 'confirm') return { decision: 'confirm', detail };
    // The task environment is the isolation boundary: no command writes outside it.
    const decide = () => getPermissionStrategy(options.permissionMode())
      .decideCommand({ command, level: analysis.level, reason: analysis.reason }, analysis.readOnly, 'inside');
    const decision = decide();
    if (decision === 'allow') return { decision: 'allow' };
    if (decision === 'review') {
      const verdict = await reviewAction({
        kind: 'command', detail: cwd === ENV_WORKSPACE ? command : JSON.stringify({ command, cwd }),
        staticReason: analysis.reason, conversationId: options.conversationId,
      }, options.signal);
      if (verdict.decision === 'deny') return { decision: 'deny', reason: `${t.commandConfirm.aiDenied}: ${verdict.reason}` };
      if (verdict.decision === 'allow') {
        // The person may have asked to approve commands themselves while the review ran.
        return decide() === 'confirm' ? { decision: 'confirm', detail } : { decision: 'allow' };
      }
      return { decision: 'confirm', detail: { ...detail, reason: verdict.reason || analysis.reason } };
    }
    return { decision: 'confirm', detail };
  }

  async function execute(tool: ToolDefinition, input: Record<string, unknown>, context: ToolExecutionContext | undefined): Promise<ToolResult> {
    const signal = context?.abortSignal ? AbortSignal.any([options.signal, context.abortSignal]) : options.signal;
    const base: ToolExecutionContext = {
      ...context, conversationId: options.conversationId, workspacePath: ENV_WORKSPACE, abortSignal: signal,
    };
    let resolved = input;
    if (FILE_TOOLS.some(fileTool => fileTool.name === tool.name)) {
      const target = typeof input.path === 'string' && input.path ? path.posix.resolve(ENV_WORKSPACE, input.path) : ENV_WORKSPACE;
      resolved = { ...input, path: target };
    } else if (tool.name === processImageTool.name) {
      const [source, output] = fileTargets(tool.name, input);
      resolved = { ...input, input_path: source.path, output_path: output.path };
    } else if (!MULTI_FILE_TOOLS.some(fileTool => fileTool.name === tool.name)) {
      return tool.execute(input, base);
    }
    const files = await openFileOperation(tool.name, resolved, base);
    try {
      return await tool.execute(resolved, { ...base, files });
    } finally {
      await files.dispose();
    }
  }

  /** A command a skill runs around a tool call, decided on and executed as `run_command` is. */
  const skillCommands: Pick<SkillCheckOptions, 'permit' | 'run'> = {
    async permit({ id, command, skillDir }, ask) {
      const decided = await gate(runCommandTool.name, { command, cwd: skillDir }, id);
      if (decided.decision === 'confirm' && ask) return enterWait(options.daemon, 'approval', id, decided.detail);
      return decided.decision === 'allow';
    },
    async run({ id, command, skillDir }) {
      const result = await options.env.exec(['/bin/sh', '-c', command], {
        toolUseId: id, cwd: skillDir, timeoutMs: SKILL_COMMAND_TIMEOUT_MS, maxOutputBytes: 64 * 1024,
      });
      return result.exitCode === 0;
    },
  };

  function gatedOff(name: string): boolean {
    const experiment = LABS_GATED_TOOLS[name];
    return experiment !== undefined && !options.labsFlag(experiment);
  }

  let memoryRevision = 0;
  const invoker: ToolInvoker = {
    get memoryRevision() { return memoryRevision; },
    failureMode: 'terminate',
    getAllTools: () => [...catalog.values()].filter(tool => !gatedOff(tool.name)).filter(tool => !roster || roster.some(pattern => matchesToolName(tool.name, pattern))).map(tool => ({
      ...tool,
      execute: (input: Record<string, unknown>, context?: ToolExecutionContext) => invoker.executeAnyTool(tool.name, input, undefined, undefined, context),
    })),
    async executeAnyTool(name, input, _confirm, _filePermission, context) {
      options.signal.throwIfAborted();
      const tool = catalog.get(name);
      if (!tool || gatedOff(name)) return `Error: Unknown tool "${name}"`;
      const toolUseId = context?.toolCallId;
      if (!toolUseId) throw new Error(`Tool call identity is required: ${name}`);
      const inputError = INPUT_ERRORS[name]?.(input) ?? schemaError(tool, input);
      if (inputError) return `Error executing tool "${name}": ${inputError}`;
      const decided = await gate(name, input, toolUseId);
      if (decided.decision === 'deny') return decided.reason;
      if (decided.decision === 'confirm') return enterWait(options.daemon, 'approval', toolUseId, decided.detail);
      const result = await invocation.run({ toolUseId, toolName: name, input }, execute, tool, input, context);
      if (name === 'update_memory') memoryRevision++;
      return result;
    },
    toolResultToString,
  };
  return { invoker, questionIdentity, skillCommands, openFileOperation, owns: (files: ToolFileAccess) => owned.has(files) };
}
