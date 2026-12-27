import * as fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Conversation, Message } from '@/types';
import { imageEditRequestSchema } from '@/types/media';
import type { GoalState } from '@/core/goal/goalTypes';
import type { SettingsState } from '@/stores/settingsStore';
import type { RuntimeDirectories, RuntimeHost } from '@/core/agent/runtimeHost';
import { RuntimeSuspended, type RuntimeContinuationPort } from '@/core/agent/runtimeContinuation';
import type { AgentLoopResult } from '@/core/agent/agentLoop';
import { requestStopAtStepBoundary } from '@/core/agent/agentLoop';
import { runSubagentLoop } from '@/core/agent/subagentLoop';
import { getCurrentAgentRunContext } from '../../../../sidecar/src/agentRunContext';
import type { HookEvent } from '@/core/agent/lifecycleHooksCore';
import { isAgentRunTerminal } from '@/core/agent/agentRunTerminal';
import { recordFileVersion, recordedFileVersion } from '@/core/tools/fileReadRecordsCore';
import type { ToolFileAccess } from '@/core/tools/fileOperation';
import { snapshotVersion } from '@/utils/canvasVersions';
import { resolveActiveSkillInfo } from '@/core/skill/activeSkillInstructions';
import { recordSkill, type SkillHost } from '@/core/tools/definitions/skillTools';
import { resolveEntryModel } from '@/core/agent/resolveEntryModel';
import { resolveRuntimeModelIdentity } from '@/core/agent/runtimeModelIdentity';
import { getActiveProvider, getActiveApiKey, getModelUnavailableReason, providerRequiresApiKey } from '@/utils/settingsSelectors';
import { createConversationPaths } from '@/core/session/conversationPaths';
import { generateTitle } from '@/core/session/titleModel';
import { callResolvedModel } from '@/core/llm/llmCall';
import { computeProposalSignal } from '@/core/agent/proposalSignal';
import { getMessageText } from '@/core/context/contextUtils';
import { createFailedCompactBoundaryMarker } from '@/core/context/compactBoundary';
import { compactConversation } from '@/core/context/conversationCompaction';
import { sanitizeLoadedLedgerMessages } from '@/core/session/loadedMessageSanitizer';
import type { PermissionMode } from '@/core/permissions/permissionMode';
import type { RunPermissionCeiling } from '@/core/permissions/runPermissionCeiling';
import { resolveLabsFlag } from '@/core/labs/registry';
import { getI18n } from '@/i18n';
import type { SupportedLocale } from '@/i18n/types';
import type { WorkerStartParams } from '@abu/protocol/worker';
import type { SettingsMirror } from '../../../../sidecar/src/settingsMirrorInstance';
import { createNodeConversationFs } from '../../../../sidecar/src/conversationFsNode';
import { createNodeConversationWriter } from '../../../../sidecar/src/conversationWriterNode';
import { runtimeHostContext } from '../../../../sidecar/src/runtimeHostContext';
import {
  handleAgentStart, handleAgentRun, handleStateConvPatch, handleStateExecPatch, buildAgentRunPayloadDigest, type AgentRunParams,
} from '../../../../sidecar/src/agentLoopHost';
import type { PortFrame } from '../../../../sidecar/src/portFrameCoalescer';
import { loadMessages } from '../../../../sidecar/src/shims/conversationStorageRun';
import type { DaemonChannel } from '../daemonChannel';
import type { ExpertStops } from '../expertStops';
import { answerQuestion } from '../waits';
import { workerToolUseId } from '../toolUseId';
import type { BrowserTakeover } from './browserTakeover';
import { createExpertWork } from './expertWork';
import { createWorkerOrchestrationResources, orchestrateEntry } from '../orchestration';
import { decodeSkillFile } from '../skillMount';
import { createNodeContinuation } from './nodeContinuation';
import { createNodeConversationPersistence } from './nodeConversationPersistence';
import { createWriteRegistration } from './writeRegistration';
import { createNodeEventRedactor } from './nodeEventRedactor';
import { contextUsage, type CompactionOutcome } from '@abu/protocol';
import type { WorkerOutput } from './liveOutput';
import type { createNodeSecretRedactor } from './nodeSecretRedactor';
import { createEnvFiles, ENV_WORKSPACE } from './envFiles';
import { createSavedResults } from './savedResults';
import { currentLibraryDraft, runDraftCommand } from './libraryDraft';
import type { WorkerLibrary } from './workerLibraryTools';
import { createWorkerToolInvoker } from './workerToolInvoker';
import { createSkillChecks } from './workerSkillChecks';
import { createWorkerExperts } from './workerDelegation';

declare const __APP_VERSION__: string;


/**
 * Desktop notifications whose purpose has no counterpart in a worker: the
 * model capability cache, the desktop approval queues, the composer's queued
 * inputs and the run that reads them at its steps, desktop task notifications, the sandbox notice, the workspace
 * binding, the window state of computer control around a tool batch, the end of a
 * run's skill checks (they live in the worker of that run alone) and the
 * desktop usage ledger (model usage of a server is metered by its model
 * proxy; message rows keep their token counts). The daemon learns the
 * outcome from `run.settled`.
 */
const DESKTOP_ONLY_NOTIFICATIONS = new Set([
  'caps.record', 'approval.drain', 'input.consumed', 'shell.notifyTask', 'shell.sandboxBlocked', 'workspace.bindFromWrite',
  'cu.setState', 'usage.record', 'input.steeringEnded', 'skillHooks.clearAll',
]);

export type WorkerStopReason = AgentLoopResult['reason'];

export interface WorkerOutcome {
  generatedTitle?: string;
  proposal?: WorkerStartParams['proposal'];
  stopReason: WorkerStopReason;
  roundsUsed: number;
  error?: string;
  compaction?: CompactionOutcome;
}

export interface WorkerRunOptions {
  output: WorkerOutput;
  start: WorkerStartParams;
  /** The conversation's permission mode now; the person can change it while the run works. */
  permissionMode(): PermissionMode;
  settings: SettingsMirror;
  locale: SupportedLocale;
  directories: RuntimeDirectories;
  daemon: DaemonChannel;
  redactor: ReturnType<typeof createNodeSecretRedactor>;
  signal: AbortSignal;
  log(message: string): void;
  handoffRequested(): boolean;
  /** Subscribes to mid-run `worker.goal` updates pushed by the daemon; returns the unsubscribe. */
  onGoalUpdate?: (listener: (goal: GoalState | null) => void) => () => void;
  browserTakeover: BrowserTakeover;
  expertStops: ExpertStops;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an object');
  return value as Record<string, unknown>;
}

function pathIsWithin(target: string, root: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function continuationPort(
  daemon: DaemonChannel,
  options: WorkerRunOptions,
  flushBoundary: () => Promise<void>,
  progress: { confirmed: boolean; stopped: boolean; steering: string[] },
): RuntimeContinuationPort {
  return {
    async assertActive() {
      if (options.handoffRequested()) requestStopAtStepBoundary(options.start.conversationId);
      options.signal.throwIfAborted();
      if (progress.steering.length) {
        await daemon.request('input.acceptSteering', { ids: progress.steering });
        progress.steering = [];
      }
    },
    async load() {
      const loaded = await daemon.request('state.load', {});
      return loaded && { revision: String(loaded.revision), state: loaded.state };
    },
    async save(expectedRevision, state) {
      // Only an acknowledged save permits a login refresh at shutdown.
      progress.confirmed = false;
      const snapshot = state as { status: string; loop?: { turn?: unknown; result?: unknown; delegate?: unknown } };
      if (snapshot.status === 'running' && snapshot.loop && !snapshot.loop.turn && !snapshot.loop.result && !snapshot.loop.delegate) await flushBoundary();
      const saved = await daemon.request('state.save', { expectedRevision: Number(expectedRevision), state: state as never });
      progress.confirmed = true;
      if (saved.stopRequested) progress.stopped = true;
      return { revision: String(saved.revision), stopRequested: saved.stopRequested };
    },
  };
}

/** Runs one attempt of one run: a new start, or a resume of its saved progress. */
export async function runWorkerAttempt(options: WorkerRunOptions): Promise<WorkerOutcome> {
  const { start, daemon, directories, redactor, signal } = options;
  const { runId, conversationId } = start;
  const progress = { confirmed: false, stopped: false, steering: [] as string[] };
  const baseModel = Object.freeze({ providerId: start.model.providerId, modelId: start.model.modelId });
  const entrySettings: SettingsState = { ...options.settings.reader.getSnapshot(), activeModel: baseModel };
  const modelIdentity = Object.freeze(resolveRuntimeModelIdentity(entrySettings, baseModel));
  const continuation = await createNodeContinuation(continuationPort(daemon, options, drain, progress), {
    runId, conversationId, workspacePath: ENV_WORKSPACE, model: baseModel,
  }, redactor.value);
  if (start.mode === 'resume' && !continuation.entry) {
    return { stopReason: 'error', roundsUsed: 0, error: 'No saved progress exists for this run' };
  }
  if (start.mode === 'new' && continuation.entry) throw new Error('A new run found saved progress');

  const env = createEnvFiles(daemon);
  const expertWork = createExpertWork(working => daemon.notify('run.experts', { working }), () => drain());
  const browser =entrySettings.browserPermissionConfigV2 && await (await import('./cloudBrowserTools')).createCloudBrowserTools({
    daemon, env, runId, conversationId, environmentId: start.envId,
    config: () => options.settings.reader.getSnapshot().browserPermissionConfigV2,
    mode: options.permissionMode, ceiling: start.runPermissionCeiling as RunPermissionCeiling ?? null,
    signal, stopped: () => progress.stopped || !progress.confirmed || options.handoffRequested(),
    takeover: options.browserTakeover, expertWork, notifyFailure: error => options.log(error.message) });
  let experts: ReturnType<typeof createWorkerExperts>;
  let skills: SkillHost;
  let library: WorkerLibrary;
  const tools = createWorkerToolInvoker({
    skills: () => skills,
    library: () => library,
    labsFlag: id => resolveLabsFlag(id, options.settings.reader.getSnapshot().labs ?? {}),
    ceiling: start.runPermissionCeiling, browserTools: browser?.tools,
    experts: () => experts,
    savedResults: createSavedResults(createConversationPaths(directories.appDataDir).resultsDir(conversationId)),
    daemon, env, conversationId, runId, signal, permissionMode: options.permissionMode, deviceTools: start.deviceTools,
    serverTools: start.serverTools,
    goalChanged: (goal) => handleStateConvPatch({ runId, patch: { goal } }),
    plan: () => ({
      getExecutionByLoopId: loopId => getCurrentAgentRunContext().executionPort.getExecutionByLoopId(loopId),
      setPlannedSteps: (_executionId, plannedSteps) => handleStateExecPatch({ runId, plannedSteps }),
    }),
  });
  const writer = createNodeConversationWriter({
    appDataDir: directories.appDataDir, appVersion: __APP_VERSION__,
    write: createWriteRegistration(daemon),
    capabilities: { versionSweep: false, dailyBackup: false, indexWriter: false },
    trace: (event, attributes) => options.log(`[persistence] ${event} ${JSON.stringify(redactor.value(attributes))}`),
  });
  const ledgerPath = createConversationPaths(directories.appDataDir).messagesPath(conversationId);
  const nodeFs = createNodeConversationFs();
  async function canonical(target: string): Promise<string> {
    const resolved = await nodeFs.canonicalPath(target);
    if (resolved === null) throw new Error(`Path cannot be resolved: ${target}`);
    return resolved;
  }
  const seenSnapshots = new Set<string>();

  async function ledgerLines(): Promise<string[]> {
    const text = await fs.readFile(ledgerPath, 'utf8').then(undefined, (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    const lines = text.split('\n');
    return lines.slice(0, -1);
  }
  let sentLines = (await ledgerLines()).length;
  async function publishLines(): Promise<void> {
    const lines = await ledgerLines();
    if (lines.length < sentLines) throw new Error('The conversation ledger lost lines during the run');
    if (lines.length === sentLines) return;
    const fromLine = sentLines;
    sentLines = lines.length;
    daemon.notify('run.lines', { conversationId, fromLine, lines: lines.slice(fromLine).map(line => JSON.parse(line) as Record<string, unknown>) });
  }

  function publishUsage(frames: readonly PortFrame[]): void {
    const last = frames.findLast(({ p, m, a }) => p === 'chat' && m === 'setContextUsage' && a[0] === conversationId);
    const usage = contextUsage.safeParse(last?.a[1]);
    if (usage.success) daemon.notify('run.usage', { usage: usage.data });
  }

  let persistence: ReturnType<typeof createNodeConversationPersistence> | undefined;
  let eventRedactor: ReturnType<typeof createNodeEventRedactor> | undefined;
  let queue: Promise<void> = Promise.resolve();
  let queueFailure: unknown;
  function enqueue(task: () => Promise<void>): void {
    queue = queue.then(task);
    queue.then(undefined, (error: unknown) => { queueFailure ??= error; });
  }
  async function drain(): Promise<void> {
    enqueue(async () => {
      await writer.flushWrites();
      await writer.flushStreamSnapshots();
      await publishLines();
    });
    await queue;
    await skillChecks.settled();
  }
  /** Names of the skills the run has loaded; the loop's saved conversation carries them to the next worker. */
  let activeSkills = (): readonly string[] => [];
  const skillChecks = createSkillChecks({
    active: () => activeSkills(), getSkill: name => skills.source.getSkill(name), permissionMode: options.permissionMode, signal, ...tools.skillCommands,
  });
  function notify(method: string, params: unknown): void {
    if (queueFailure) throw queueFailure;
    if (method === 'agent.delta') {
      if (!eventRedactor || !persistence) throw new Error('Conversation events arrived before the conversation was ready');
      const data = record(params);
      const frames = eventRedactor.frames(data.frames as PortFrame[]);
      const target = persistence;
      enqueue(async () => {
        await target.apply(frames);
        options.output.apply(frames);
        await writer.flushWrites();
        await publishLines();
        publishUsage(frames);
      });
    } else if (method === 'agent.terminal') {
      if (!eventRedactor || !persistence) throw new Error('The run ended before the conversation was ready');
      if (!isAgentRunTerminal(params)) throw new Error('Invalid run terminal');
      const remaining = eventRedactor.finish();
      const target = persistence;
      const terminal = redactor.value(params);
      enqueue(async () => {
        if (remaining.length) await target.apply(remaining);
        options.output.apply(remaining);
        options.output.flush();
        await target.terminal(terminal);
        await publishLines();
        publishUsage(remaining);
      });
    } else if (method === 'hook.notify') {
      const event = record(record(params).event) as unknown as HookEvent;
      if (event.type === 'postToolCall') skillChecks.after(event);
    } else if (!DESKTOP_ONLY_NOTIFICATIONS.has(method)) {
      throw new Error(`Runtime notification is unavailable in a worker: ${method}`);
    }
  }

  async function request(method: string, rawParams: unknown): Promise<unknown> {
    const params = record(rawParams);
    if (params.runId !== runId) throw new Error('Request belongs to another execution');
    signal.throwIfAborted();
    switch (method) {
      case 'native.invoke': {
        const args = record(params.args);
        if (params.cmd === 'memory_epoch' && args.forModel === true) return daemon.request('memory.epoch', {});
        const draft = currentLibraryDraft();
        if (draft) return runDraftCommand(draft, String(params.cmd), args);
        if (params.cmd === 'atomic_write_text') {
          if (typeof args.path !== 'string' || typeof args.content !== 'string') throw new Error('Invalid atomic write request');
          const target = await canonical(args.path);
          const canvas = path.join(directories.homeDir, '.abu', 'canvas-history');
          // The data directory may itself be reached through a link, so each path is compared with its own form of the folder.
          if (!pathIsWithin(path.resolve(args.path), canvas) || !pathIsWithin(target, await canonical(canvas))) throw new Error('Internal write is outside this task');
          await nodeFs.atomicWriteText(target, args.content);
          return null;
        }
        throw new Error(`Native capability is unavailable in a worker: ${String(params.cmd)}`);
      }
      case 'tool.list':
        return tools.invoker.getAllTools().map(({ execute, ...definition }) => { void execute; return definition; });
      case 'hook.emit': {
        const event = record(params.event) as unknown as HookEvent;
        if (event.type !== 'preToolCall') throw new Error('Unknown synchronous lifecycle event');
        return await skillChecks.before(event) ? event : { ...event, blocked: true };
      }
      case 'fileReads.record':
      case 'fileReads.get': {
        if (typeof params.path !== 'string') throw new Error('File version path is required');
        const context = { conversationId, agentRunId: params.agentRunId as string | undefined };
        if (method === 'fileReads.record') {
          if (params.version !== null && (typeof params.version !== 'string' || !/^[a-f0-9]{64}$/.test(params.version))) throw new Error('Invalid file version');
          await recordFileVersion(params.path, params.version as string | null, context);
          return null;
        }
        const version = await recordedFileVersion(params.path, context);
        return version === undefined ? { recorded: false } : { recorded: true, version };
      }
      case 'snapshot.beforeAiEdit': {
        if (typeof params.path !== 'string') throw new Error('Snapshot path is required');
        await daemon.request('turn.capture', { path: params.path });
        // The computer keeps a deleted file when the results are written back; the trash of the task holds it until then.
        if (record(params.opts).captureOnly === true) return null;
        const files = record(params.opts).files as ToolFileAccess | undefined;
        if (!files || !tools.owns(files)) throw new Error('Snapshot requires an active file operation');
        if (seenSnapshots.has(params.path)) return null;
        if (await files.exists(params.path)) {
          const content = await files.readTextFile(params.path);
          if (Buffer.byteLength(content) > 5 * 1024 * 1024) throw new Error('File exceeds the version snapshot size limit');
          await snapshotVersion(params.path, content, { source: 'ai', origin: { conversationId, loopId: runId } }, files);
        }
        seenSnapshots.add(params.path);
        return null;
      }
      case 'question.ask': {
        if (typeof params.toolCallId !== 'string' || !params.toolCallId) throw new Error('A question needs its tool call identity');
        if (params.conversationId !== conversationId) throw new Error('Question belongs to another conversation');
        return answerQuestion(daemon, params.toolCallId, { ...tools.questionIdentity(params.toolCallId), payload: params.payload as never });
      }
      case 'input.takeSteering': {
        const taken = await daemon.request('input.takeSteering', {});
        progress.steering.push(...taken.items.map(item => item.id));
        return taken;
      }
      default:
        throw new Error(`Runtime service is unavailable in a worker: ${method}`);
    }
  }

  const resourceRoots = [directories.resourceDir, path.join(directories.homeDir, '.abu')];
  async function resourcePath(target: string): Promise<string> {
    const resolved = await canonical(target);
    if (!resourceRoots.some(root => pathIsWithin(resolved, root))) throw new Error(`Resource path is outside this execution: ${target}`);
    return resolved;
  }
  const host: RuntimeHost = {
    prepareDisplay: redactor.value,
    toolUseId: workerToolUseId(conversationId, runId),
    memoryProjectKey: start.projectKey ?? null,
    runId, conversationId, directories,
    settingsReader: options.settings.reader,
    toolInvoker: tools.invoker,
    transport: { request, notify, drain },
    signal,
    locale: options.locale,
    resourceFiles: {
      exists: async target => nodeFs.exists(await resourcePath(target)),
      readTextFile: async target => decodeSkillFile(await fs.readFile(await resourcePath(target))),
      readDir: async target => (await fs.readdir(await resourcePath(target), { withFileTypes: true })).map(entry => ({
        name: entry.name, isFile: entry.isFile(), isDirectory: entry.isDirectory(), isSymlink: entry.isSymbolicLink(),
      })),
      stat: async target => {
        const info = await fs.stat(await resourcePath(target));
        return { isFile: info.isFile(), isDirectory: info.isDirectory(), isSymlink: false, size: info.size, mtime: info.mtime };
      },
      lstat: async target => {
        const absolute = path.resolve(target);
        const parent = await canonical(path.dirname(absolute));
        const checked = path.join(parent, path.basename(absolute));
        if (!resourceRoots.some(root => pathIsWithin(checked, root))) throw new Error('Resource path is outside this execution');
        const info = await fs.lstat(checked);
        return { isFile: info.isFile(), isDirectory: info.isDirectory(), isSymlink: info.isSymbolicLink(), size: info.size, mtime: info.mtime };
      },
    },
    continuation: continuation.loop,
    delegation: {
      async read({ runId: agentRunId, input }) {
        const child = continuation.subagent(agentRunId);
        const ctx = getCurrentAgentRunContext();
        const expertModel = resolveRuntimeModelIdentity(entrySettings, baseModel, input.agent.model);
        const result = await runSubagentLoop({
          toolUseId: host.toolUseId,
          ...input, agentRunId, parentConversationId: conversationId, authorizationScopeId: runId, signal,
          modelIdentity: expertModel, settingsReader: { getSnapshot: () => entrySettings }, liveSettingsReader: options.settings.reader,
          capsPort: ctx.capsPort, workspaceReader: ctx.workspaceReader, toolInvoker: tools.invoker, continuation: child,
        });
        return { runId: agentRunId, callId: input.callId, result: { ...result },
          presentation: child.restored?.presentation ?? [], maxTurns: child.restored?.maxTurns ?? null };
      },
      async wait() { throw new Error('An in-process expert must complete or suspend during its execution'); },
    },
    modelIdentity,
    openFileOperation: tools.openFileOperation,
  };

  const orchestrationResources = (conversation: Conversation) => createWorkerOrchestrationResources({
    host, conversation, env, locale: options.locale, projectKey: start.projectKey, team: start.team,
    introduceSoul: async () => { await daemon.request('soul.introduced', {}); },
  });

  /** `/compact`: adds the divider with the summary, or the divider of a failed one, as a computer does. */
  async function compactOnRequest(conversation: Conversation): Promise<CompactionOutcome> {
    const addMessage = (marker: Message) => notify('agent.delta', { runId, frames: [{ p: 'chat', m: 'addMessage', a: [conversationId, marker] }] });
    try {
      const resources = await orchestrationResources(conversation);
      const result = await compactConversation({
        conversation, settings: entrySettings,
        credentials: { apiKey: getActiveApiKey(entrySettings), baseUrl: getActiveProvider(entrySettings)?.baseUrl || undefined, forceOpenAiCompatible: false },
        orchestrate: userMessage => orchestrateEntry(resources, {
          conversationId, userMessage, settings: entrySettings, modelIdentity, signal, runId, purpose: 'compaction',
        }),
        toolInvoker: tools.invoker,
        activeSkills: resolveActiveSkillInfo(conversation.activeSkills, resources.skills),
        readCallId: () => `compaction-${randomUUID()}`,
        signal,
      });
      signal.throwIfAborted();
      if (result.reason === 'ok') {
        addMessage(result.marker);
        return 'done';
      }
      return result.reason === 'too-few' ? 'tooFew' : 'failed';
    } catch (error) {
      if (signal.aborted) return 'stopped';
      options.log(`[worker] compaction failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
      addMessage(createFailedCompactBoundaryMarker({ source: 'manual', timestamp: Date.now() }));
      return 'failed';
    }
  }

  return runtimeHostContext.run(host, async (): Promise<WorkerOutcome> => {
    await writer.ensureReady();
    const restored = continuation.loop.restored;
    const entry = continuation.entry;
    const userMessageId = entry?.clientMessageId ?? start.clientMessageId ?? randomUUID();
    let conversation: Conversation;
    if (restored) conversation = structuredClone(restored.conversation);
    else if (entry) conversation = structuredClone(entry.conversationSnapshot) as unknown as Conversation;
    else {
      const loaded = await loadMessages(conversationId, { strictRead: true, uptoBytes: start.history.ledgerWatermark });
      const messages = sanitizeLoadedLedgerMessages(loaded, { text: { errorEmptyBody: getI18n().chat.errorEmptyBody } });
      const now = Date.now();
      conversation = {
        id: conversationId, title: (start.message ?? '').slice(0, 80), createdAt: now, updatedAt: now, status: 'running',
        messages, workspacePath: ENV_WORKSPACE, model: baseModel, ...(start.team && { teamId: start.team.id }),
      };
    }
    // `start.goalState` is authoritative for both fresh and resumed attempts.
    if (start.proposal) conversation.pendingProposalSignal = start.proposal;
    if (start.goalState) conversation.goal = start.goalState;
    else delete conversation.goal;
    if (conversation.model && (conversation.model.providerId !== baseModel.providerId || conversation.model.modelId !== baseModel.modelId)) {
      throw new Error('Saved conversation model differs from the run model');
    }
    persistence = createNodeConversationPersistence(conversation, writer, redactor.value);
    eventRedactor = createNodeEventRedactor(redactor, conversation);
    if (start.compaction) {
      const compaction = await compactOnRequest(conversation);
      await drain();
      await writer.shutdown();
      return { stopReason: compaction === 'stopped' ? 'aborted' : 'completed', roundsUsed: 0, compaction };
    }
    if (restored) {
      const incomplete = new Set(restored.turn && !restored.turn.modelCompleted ? restored.turn.stepIds.map(([, id]) => id) : []);
      const steps = restored.execution.steps.filter(step => !incomplete.has(step.id));
      options.output.apply(eventRedactor.frames(steps.map(step => ({ p: 'exec', m: 'addStep', a: [runId, step] }))));
    }

    let agentStarted = false;
    const pendingGoalUpdate: { next?: { value: GoalState | null } } = {};
    const stopGoalUpdates = options.onGoalUpdate?.((goal) => {
      if (goal) conversation.goal = goal;
      else delete conversation.goal;
      if (agentStarted) handleStateConvPatch({ runId, patch: { goal } });
      else pendingGoalUpdate.next = { value: goal };
    });

    let result: AgentLoopResult;
    try {
      signal.throwIfAborted();
      if (!restored?.result) {
        const unavailable = getModelUnavailableReason(entrySettings, baseModel);
        if (unavailable) throw new Error(`Model is unavailable: ${unavailable}`);
        if (providerRequiresApiKey(entrySettings) && !getActiveApiKey(entrySettings)) throw new Error('Model credentials are required');
      }
      const userMessage = entry?.userMessage ?? start.message!;
      const resources = await orchestrationResources(conversation);
      library = resources.library;
      const disabled = new Set(entrySettings.disabledSkills);
      skills = {
        source: resources.skills, conversationId,
        get disabledSkills() { return [...disabled]; },
        enable: name => disabled.delete(name),
        activate(name, args) {
          recordSkill(conversation, name, args);
          const { activeSkills, activeSkillArgs } = conversation;
          handleStateConvPatch({ runId, patch: structuredClone({
            activeSkills, activeSkillArgs, activeSkillInfo: resolveActiveSkillInfo(activeSkills, resources.skills),
          }) });
        },
      };
      activeSkills = () => conversation.activeSkills ?? [];
      const orchestration = entry?.orchestration as AgentRunParams['orchestration'] | undefined ?? await orchestrateEntry(resources, {
        conversationId, userMessage, settings: entrySettings, modelIdentity, signal, runId,
      });
      experts = createWorkerExperts({ host, continuation, resources, route: orchestration.route, settings: entrySettings, env,
        withPerson: () => options.browserTakeover.waiting, expertWork, expertStops: options.expertStops });
      resolveEntryModel(orchestration.route, entrySettings, modelIdentity);
      const provider = getActiveProvider(entrySettings)!;
      const userEntry: Message = {
        id: userMessageId, role: 'user', content: orchestration.route.cleanInput,
        timestamp: Date.now(), loopId: runId, runState: 'running',
        ...(start.hidden || start.goal ? { isSystem: true } : {}),
        ...(start.goal ? { goalRound: { ...start.goal } } : {}),
        ...(start.imageEdit && { imageEditRequest: imageEditRequestSchema.parse(start.imageEdit) }),
      };
      if (!entry) conversation.messages.push(userEntry);
      const toolList = tools.invoker.getAllTools().map(({ execute, ...definition }) => { void execute; return definition; });
      const params: AgentRunParams = {
        runId, clientMessageId: userMessageId, conversationId, userMessage,
        options: { workspacePathSnapshot: ENV_WORKSPACE, authorizationScopeId: runId, prePersistedUserMessageId: userMessageId,
          runPermissionCeiling: start.runPermissionCeiling,
          // The invoker offers and runs only the tools of this run. A scheduled run hands its exact list to the
          // loop as well; any other list would take away the loading of rarer tools through tool_search.
          ...(start.runPermissionCeiling?.source === 'scheduler' && { allowedTools: toolList.map(tool => tool.name) }) },
        orchestration,
        conversationSnapshot: structuredClone(conversation),
        activeSkillInfoSnapshot: resolveActiveSkillInfo(conversation.activeSkills, resources.skills),
        settingsSnapshot: entrySettings,
        resolvedCreds: { apiKey: getActiveApiKey(entrySettings), baseUrl: provider.baseUrl || undefined, forceOpenAiCompatible: false },
        toolList,
        locale: options.locale,
      };
      if (!entry) {
        await continuation.start({
          userMessage, clientMessageId: userMessageId, orchestration,
          activeSkillInfoSnapshot: params.activeSkillInfoSnapshot, conversationSnapshot: params.conversationSnapshot,
        });
        notify('agent.delta', { runId, frames: [{ p: 'chat', m: 'addMessage', a: [conversationId, userEntry] }] });
      } else {
        await persistence.checkpoint();
      }
      await drain();
      // Goal updates can arrive while the first checkpoint is being saved.
      if (conversation.goal) params.conversationSnapshot.goal = structuredClone(conversation.goal);
      else delete params.conversationSnapshot.goal;
      params.payloadDigest = buildAgentRunPayloadDigest(params);
      pendingGoalUpdate.next = undefined;
      await handleAgentStart(params);
      agentStarted = true;
      const takePendingGoalUpdate = (): { value: GoalState | null } | undefined => {
        const update = pendingGoalUpdate.next;
        pendingGoalUpdate.next = undefined;
        return update;
      };
      const lateGoalUpdate = takePendingGoalUpdate();
      if (lateGoalUpdate) handleStateConvPatch({ runId, patch: { goal: lateGoalUpdate.value } });
      result = await handleAgentRun(params) as AgentLoopResult;
    } catch (error) {
      if (!(error instanceof RuntimeSuspended)) {
        if (!queueFailure) {
          await drain();
          await writer.shutdown();
        }
        throw error;
      }
      await persistence.checkpoint();
      await drain();
      await writer.shutdown();
      const stopped = await continuation.finish('suspended');
      return { stopReason: stopped?.reason ?? 'suspended', roundsUsed: continuation.roundsUsed() };
    } finally {
      stopGoalUpdates?.();
    }
    if (result.reason === 'aborted') progress.stopped = true;
    await drain();
    await writer.shutdown();
    if (result.reason === 'suspended') {
      const stopped = await continuation.finish('suspended');
      return { stopReason: stopped?.reason ?? 'suspended', roundsUsed: continuation.roundsUsed() };
    }
    await continuation.finish('terminal', result);
    if (result.reason === 'completed' && start.initialTitle !== undefined && !signal.aborted) {
      const messages = persistence.conversation.messages;
      const first = messages.find(item => item.role === 'user' && !item.isSystem);
      const content = first && getMessageText(first.content).trim();
      const auto = content && (start.initialTitle === [...content.split('\n')[0].trim()].slice(0, 60).join('')
        || start.initialTitle === content.slice(0, 30) + (content.length > 30 ? '...' : ''));
      const title = first && auto && await generateTitle(messages, first, options.locale, new AbortController(), undefined, conversationId,
        input => callResolvedModel(input, {
          settings: entrySettings, modelIssue: getModelUnavailableReason(entrySettings, baseModel),
          effectiveCreds: { apiKey: getActiveApiKey(entrySettings), baseUrl: getActiveProvider(entrySettings)?.baseUrl || undefined, forceOpenAiCompatible: false },
        }));
      const proposal = computeProposalSignal(messages.filter(item => item.loopId === runId), entrySettings.soul?.proactivity ?? 'companion');
      return { stopReason: result.reason, roundsUsed: continuation.roundsUsed(),
        ...(title && { generatedTitle: redactor.text(title) }),
        ...(proposal && proposal.triggerLevel !== 'shy' && !proposal.hadErrors && {
          proposal: { ...proposal, triggerLevel: proposal.triggerLevel, hadErrors: false as const },
        }) };
    }
    return { stopReason: result.reason, roundsUsed: continuation.roundsUsed(), ...(result.error ? { error: redactor.text(result.error) } : {}) };
  }).finally(() => browser?.close());
}
