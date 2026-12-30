import { z } from 'zod';
import type { AgentRunParams } from '../../../../sidecar/src/agentLoopHost';
import type { AgentLoopResult } from '@/core/agent/agentLoop';
import type { RuntimeContinuationPort, RuntimeLoopState } from '@/core/agent/runtimeContinuation';
import { RuntimeContinuationFailure } from '@/core/agent/runtimeContinuation';
import type { SubagentLoopState } from '@/core/agent/subagentContinuation';
import { snapshotConversationFileReads, restoreConversationFileReads, inspectConversationFileReads } from '@/core/tools/fileReadRecordsCore';
import { TOOL_NAMES } from '@/core/tools/toolNames';
import { canonicalize } from 'json-canonicalize';
import { startedExpert } from '../toolUseId';

const EXPERT_CALLS: ReadonlySet<string> = new Set([TOOL_NAMES.DELEGATE_TO_AGENT, TOOL_NAMES.RUN_AGENT_BATCH]);

const id = z.string().min(1).max(1024);
const count = z.number().int().nonnegative();
const jsonRecord = z.record(z.string(), z.json());
const toolCall = z.object({ id: id.refine(value => value !== '__proto__', 'Tool identifier cannot be persisted'), name: id, input: jsonRecord }).passthrough();
const toolResult = z.object({ id, result: z.string(), error: z.boolean(), duration: z.number().nonnegative(),
  resultContent: z.array(z.json()).optional(), metadata: jsonRecord.optional() }).strict();
const runResult = z.object({ reason: z.enum(['completed', 'aborted', 'error', 'max_turns', 'no_progress', 'awaiting_user', 'enqueued',
  'suspended', 'stoppedForHandoff']), error: z.string().optional() }).passthrough();
const subagentResult = z.strictObject({
  text: z.string(), turnCount: count, toolCallCount: count, tokenUsage: z.strictObject({ input: count, output: count }),
  duration: z.number().nonnegative(), stopReason: z.enum(['completed', 'aborted', 'error', 'max_turns']), upstream: jsonRecord.optional(),
});
const toolRecord = z.strictObject({ input: jsonRecord.optional(), result: toolResult.optional() });
const instructions = z.array(z.strictObject({ id, text: z.string() }));
const subagentSchema = z.strictObject({
  version: z.literal(1), agentRunId: id,
  model: z.strictObject({ providerId: id, modelId: id, endpointDigest: id, adapterKind: id }),
  profile: jsonRecord, requestSettings: z.strictObject({ maxOutputTokens: count, contextWindowSize: count }),
  tools: z.array(z.object({ name: id, description: z.string(), inputSchema: jsonRecord }).catchall(z.json())),
  systemPrompt: z.string(), messages: z.array(z.object({ id, role: z.enum(['user', 'assistant', 'system']),
    content: z.union([z.string(), z.array(z.json())]) }).catchall(z.json())),
  nextTurn: count, maxTurns: z.number().positive().nullable(), completedTurns: count, totalToolCalls: count,
  totalInputTokens: count, totalOutputTokens: count, resultBuffer: z.string(), elapsedMilliseconds: z.number().nonnegative(),
  terminalStopReason: subagentResult.shape.stopReason, consecutiveNoProgress: count, malformedToolCallRetried: z.boolean(),
  maxOutputTokensRecoveryCount: count, usageAnchor: jsonRecord.nullable(), resumingFromTruncation: z.boolean(),
  probedContextWindow: count.optional(), discoveredCapabilities: jsonRecord.optional(), pendingInstructions: instructions,
  presentation: z.array(toolCall).optional(), result: subagentResult.optional(),
  turn: z.strictObject({
    index: count, assistantMessageId: id, modelCompleted: z.boolean(), calls: z.array(toolCall)
      .refine(calls => new Set(calls.map(call => call.id)).size === calls.length, 'Tool identifiers must be unique'),
    records: z.record(z.string(), toolRecord), compactionReads: z.record(z.string(), toolRecord), compactionSummary: z.string().optional(),
    instructions, text: z.string(), shouldContinue: z.boolean(), stopReason: z.string(), sawThinking: z.boolean(), malformedToolCallSeen: z.boolean(),
  }).optional(),
});
const loopSchema = z.object({
  version: z.literal(1), loopId: id,
  conversation: z.object({ id, model: z.object({ providerId: id, modelId: id }).optional(), messages: z.array(z.object({ id, role: z.enum(['user', 'assistant', 'system']), content: z.union([z.string(), z.array(z.json())]) }).passthrough()) }).passthrough(),
  execution: z.object({ id, conversationId: id, loopId: id, steps: z.array(z.json()), plannedSteps: z.array(z.json()) }).passthrough(),
  turnCount: count, maxTurns: z.number().positive().nullable(), consecutiveNoProgress: count,
  semanticToolHistory: z.array(z.json()), usageAnchor: jsonRecord.nullable(), maxOutputTokensRecoveryCount: count,
  malformedToolCallRetried: z.boolean(),
  textOnlyEndTurnNudge: z.object({ count, sawToolCall: z.boolean(), lastBatchAskedUser: z.boolean() }).strict(),
  browserDenials: z.object({ consecutiveDenials: count, streakHasScripting: z.boolean(), tripped: z.boolean() }).strict(),
  planMode: z.enum(['off', 'planning', 'approved']),
  teamBounds: z.object({ dispatches: count, consecutiveFailures: z.record(z.string(), count), lastFailure: z.record(z.string(), z.string()),
    admitted: z.array(id).optional() }).strict(),
  relevantMemoriesSection: z.string(), runProbedContextWindow: z.number().positive().optional(),
  searchedTools: z.array(id).optional(),
  delegate: z.strictObject({
    runId: z.uuid(), input: z.object({ callId: id, agent: z.object({ name: id, systemPrompt: z.string() }).catchall(z.json()),
      task: z.string(), parentLoopId: id }).catchall(z.json()),
    phase: z.enum(['prepared', 'waiting', 'result_received', 'applied']), stepId: id, replyId: id, capMessageId: id, timestamp: count,
    receipt: z.strictObject({ runId: id, callId: id, result: subagentResult, presentation: z.array(toolCall),
      maxTurns: z.number().positive().nullable() }).optional(),
  }).optional(),
  turn: z.object({
    assistantMessageId: id, modelCompleted: z.boolean(), calls: z.array(toolCall).refine(calls => new Set(calls.map(call => call.id)).size === calls.length, 'Tool identifiers must be unique'),
    dispatchCalls: z.array(toolCall).optional(), stepIds: z.array(z.tuple([id, id])),
    records: z.record(z.string(), z.object({ input: jsonRecord.optional(), result: toolResult.optional() }).strict()),
    thinking: z.string(), stopReason: z.string(), malformedToolCallSeen: z.boolean(), continueLoop: z.boolean(),
    compaction: jsonRecord.optional(),
  }).strict().optional(),
  result: runResult.optional(),
}).strict();

export type NodeContinuationEntry = Pick<AgentRunParams, 'userMessage' | 'clientMessageId' | 'orchestration' | 'activeSkillInfoSnapshot' | 'conversationSnapshot'>;
const entrySchema = z.object({
  userMessage: z.string().min(1), clientMessageId: id,
  orchestration: z.object({ route: jsonRecord, systemPromptSections: z.array(z.json()) }).passthrough(),
  activeSkillInfoSnapshot: z.array(z.json()).optional(),
  conversationSnapshot: loopSchema.shape.conversation,
}).strict();
const snapshotSchema = z.object({
  version: z.literal(1), runId: id, conversationId: id, workspacePath: z.string(),
  model: z.object({ providerId: id, modelId: id }).strict(),
  entry: entrySchema, loop: loopSchema.optional(), subagent: subagentSchema.optional(), status: z.enum(['running', 'suspended', 'terminal']),
  dispatched: z.record(id, subagentSchema).optional(),
  result: runResult.optional(),
  fileReads: z.array(z.object({ reader: z.string(), path: z.string(), version: z.string().regex(/^[a-f0-9]{64}$/).nullable() }).strict()),
}).strict();

export interface NodeContinuationIdentity {
  runId: string;
  conversationId: string;
  workspacePath: string;
  model: { providerId: string; modelId: string };
}

function readNodeContinuationSnapshot(value: unknown, identity: NodeContinuationIdentity) {
  const parsed = snapshotSchema.safeParse(value);
  if (!parsed.success) return { valid: false as const, reason: 'Invalid saved execution structure' };
  const snapshot = parsed.data;
  const reads = inspectConversationFileReads(snapshot.fileReads);
  if (!reads.valid) return { valid: false as const, reason: reads.reason };
  if ((snapshot.status === 'terminal' && !snapshot.result)
    || (snapshot.result && snapshot.loop?.result && canonicalize(snapshot.result) !== canonicalize(snapshot.loop.result))) {
    return { valid: false as const, reason: 'Saved execution result does not match' };
  }
  if (snapshot.entry.conversationSnapshot.id !== identity.conversationId
    || [snapshot.entry.conversationSnapshot.model, snapshot.loop?.conversation.model].some(hint => hint
      && (hint.providerId !== snapshot.model.providerId || hint.modelId !== snapshot.model.modelId))) {
    return { valid: false as const, reason: 'Saved execution scope does not match' };
  }
  if (snapshot.runId !== identity.runId || snapshot.conversationId !== identity.conversationId
    || snapshot.workspacePath !== identity.workspacePath || snapshot.model.providerId !== identity.model.providerId
    || snapshot.model.modelId !== identity.model.modelId) {
    return { valid: false as const, reason: 'Saved progress does not match the execution configuration' };
  }
  if (snapshot.subagent && snapshot.loop?.delegate?.runId !== snapshot.subagent.agentRunId) {
    return { valid: false as const, reason: 'Saved expert does not belong to this execution' };
  }
  if (snapshot.loop) {
    const loop = snapshot.loop;
    const delegate = loop.delegate;
    if (delegate && (delegate.input.parentLoopId !== identity.runId
      || (delegate.receipt && (delegate.receipt.runId !== delegate.runId || delegate.receipt.callId !== delegate.input.callId))
      || (delegate.phase === 'result_received' && !delegate.receipt)
      || (delegate.phase === 'applied' && !loop.result))) {
      return { valid: false as const, reason: 'Saved expert does not belong to this execution' };
    }
    const expertTurn = snapshot.subagent?.turn;
    if (expertTurn) {
      const ids = new Set(expertTurn.calls.map(call => call.id));
      if (Object.entries(expertTurn.records).some(([key, record]) => !ids.has(key) || (record.result && record.result.id !== key))) {
        return { valid: false as const, reason: 'Invalid saved expert tool batch' };
      }
    }
    if (loop.loopId !== identity.runId || loop.execution.loopId !== identity.runId || loop.execution.id !== identity.runId
      || loop.conversation.id !== identity.conversationId || loop.execution.conversationId !== identity.conversationId) {
      return { valid: false as const, reason: 'Saved execution scope does not match' };
    }
    if (loop.turn) {
      const ids = new Set(loop.turn.calls.map(call => call.id));
      if (ids.size !== loop.turn.calls.length || Object.entries(loop.turn.records).some(([key, value]) => !ids.has(key) || (value.result && value.result.id !== key))
        || !loop.conversation.messages.some(message => message.id === loop.turn?.assistantMessageId)) {
        return { valid: false as const, reason: 'Invalid saved tool batch' };
      }
    }
  }
  return { valid: true as const, snapshot };
}

export function parseNodeContinuationSnapshot(value: unknown, identity: NodeContinuationIdentity) {
  const inspected = readNodeContinuationSnapshot(value, identity);
  if (!inspected.valid) throw new RuntimeContinuationFailure(inspected.reason);
  return inspected.snapshot;
}

/** Versioned writes are serialized across parallel tool completions. */
export async function createNodeContinuation(
  port: RuntimeContinuationPort,
  identity: NodeContinuationIdentity,
  sanitize: <T>(value: T) => T,
) {
  const loaded = await port.load();
  let revision = loaded?.revision ?? '0';
  if (!/^(0|[1-9][0-9]*)$/.test(revision)) throw new RuntimeContinuationFailure('Invalid progress revision');
  const saved = loaded ? readNodeContinuationSnapshot(loaded.state, identity) : undefined;
  if (saved && !saved.valid) throw new RuntimeContinuationFailure(saved.reason);
  let snapshot = saved?.snapshot;
  if (snapshot?.status === 'terminal') throw new RuntimeContinuationFailure('Execution already reached its terminal state');
  if (snapshot) restoreConversationFileReads(identity.conversationId, snapshot.fileReads);
  const restored = snapshot?.loop as unknown as RuntimeLoopState | undefined;
  let pending = Promise.resolve();
  let stopRequested = false;

  function save(update: Partial<NonNullable<typeof snapshot>>): Promise<void> {
    const serialized = JSON.stringify(update);
    if (serialized !== JSON.stringify(sanitize(update))) throw new RuntimeContinuationFailure('Progress contains model credentials');
    const patch = snapshotSchema.partial().parse(JSON.parse(serialized));
    pending = pending.then(async () => {
      const state = snapshotSchema.parse({ ...snapshot, ...patch,
        dispatched: patch.dispatched ? { ...snapshot?.dispatched, ...patch.dispatched } : snapshot?.dispatched });
      if (patch.loop && state.dispatched) {
        const turn = patch.loop.turn;
        for (const key of Object.keys(state.dispatched)) {
          if (!turn?.calls.some(call => startedExpert(call, key) && !turn.records[call.id]?.result)) delete state.dispatched[key];
        }
        if (!Object.keys(state.dispatched).length) delete state.dispatched;
      }
      const saved = await port.save(revision, state);
      if (!/^[1-9][0-9]*$/.test(saved.revision) || BigInt(saved.revision) <= BigInt(revision)) {
        throw new RuntimeContinuationFailure('Progress revision did not advance');
      }
      revision = saved.revision;
      snapshot = state;
      stopRequested ||= saved.stopRequested === true;
    });
    return pending;
  }

  return {
    entry: snapshot?.entry as unknown as NodeContinuationEntry | undefined,
    /** Rounds of the latest saved progress. */
    roundsUsed: (): number => (snapshot?.loop?.turnCount ?? restored?.turnCount ?? 0) + (snapshot?.subagent?.completedTurns ?? 0),
    /** The progress of one expert: of the run itself, or of a call (`key`, see `expertKey`) of the current step. */
    subagent(runId: string, key?: string) {
      const prepared = key ? snapshot?.loop?.turn?.calls.some(call => EXPERT_CALLS.has(call.name) && startedExpert(call, key))
        : snapshot?.loop?.delegate?.runId === runId;
      if (!prepared) throw new RuntimeContinuationFailure('Expert progress requires its saved delegation');
      return {
        get restored() { return (key ? snapshot?.dispatched?.[key] : snapshot?.subagent) as unknown as SubagentLoopState | undefined; },
        assertActive: port.assertActive,
        async save(state: SubagentLoopState) {
          if (!snapshot || state.agentRunId !== runId) throw new RuntimeContinuationFailure('Expert identity changed');
          // Up to sixteen experts of a batch are saved together. One that has its result needs nothing else to go on.
          const kept = key && state.result ? { ...state, systemPrompt: '', tools: [], messages: [], turn: undefined } : state;
          const subagent = kept as unknown as z.infer<typeof subagentSchema>;
          await save({ status: 'running', ...(key ? { dispatched: { [key]: subagent } } : { subagent }),
            fileReads: snapshotConversationFileReads(identity.conversationId) });
        },
      };
    },
    loop: {
      restored,
      ...(port.assertActive ? { assertActive: () => port.assertActive!() } : {}),
      async save(state: RuntimeLoopState): Promise<void> {
        if (!snapshot) throw new RuntimeContinuationFailure('Execution entry must be saved before progress');
        await save({ status: 'running', loop: state as unknown as z.infer<typeof loopSchema>, fileReads: snapshotConversationFileReads(identity.conversationId) });
      },
    },
    async start(entry: NodeContinuationEntry): Promise<void> {
      if (snapshot) throw new RuntimeContinuationFailure('Execution entry already exists');
      const { runId, conversationId, workspacePath, model } = identity;
      await save({ version: 1, runId, conversationId, workspacePath, model: { providerId: model.providerId, modelId: model.modelId },
        entry: entrySchema.parse(JSON.parse(JSON.stringify(entry))), status: 'running', fileReads: snapshotConversationFileReads(conversationId) });
    },
    async finish(status: 'suspended' | 'terminal', result?: AgentLoopResult): Promise<AgentLoopResult | undefined> {
      await pending;
      if (!snapshot) throw new RuntimeContinuationFailure('Execution progress is unavailable');
      if (status === 'terminal' && !result) throw new RuntimeContinuationFailure('Terminal execution requires its result');
      // The sidecar terminal projects public fields only. Keep the loop's retry decision in the saved result.
      const terminal = result ? runResult.parse(result) : undefined;
      if (terminal?.reason === 'error' && snapshot.loop?.result?.retryableLLMError === true) {
        terminal.retryableLLMError = true;
      }
      await save({ status, result: terminal, fileReads: snapshotConversationFileReads(identity.conversationId) });
      if (status === 'suspended' && stopRequested) {
        const cancelled: AgentLoopResult = { reason: 'aborted' };
        await save({ status: 'terminal', result: runResult.parse(cancelled) });
        return cancelled;
      }
      return result;
    },
  };
}
