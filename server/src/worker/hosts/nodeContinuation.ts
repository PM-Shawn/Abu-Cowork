import { z } from 'zod';
import type { AgentRunParams } from '../../../../sidecar/src/agentLoopHost';
import type { AgentLoopResult } from '@/core/agent/agentLoop';
import type { RuntimeContinuationPort, RuntimeLoopState } from '@/core/agent/runtimeContinuation';
import { RuntimeContinuationFailure } from '@/core/agent/runtimeContinuation';
import { snapshotConversationFileReads, restoreConversationFileReads, inspectConversationFileReads } from '@/core/tools/fileReadRecordsCore';
import { canonicalize } from 'json-canonicalize';

const id = z.string().min(1).max(1024);
const count = z.number().int().nonnegative();
const jsonRecord = z.record(z.string(), z.json());
const toolCall = z.object({ id: id.refine(value => value !== '__proto__', 'Tool identifier cannot be persisted'), name: id, input: jsonRecord }).passthrough();
const toolResult = z.object({ id, result: z.string(), error: z.boolean(), duration: z.number().nonnegative(),
  resultContent: z.array(z.json()).optional(), metadata: jsonRecord.optional() }).strict();
const runResult = z.object({ reason: z.enum(['completed', 'aborted', 'error', 'max_turns', 'no_progress', 'awaiting_user', 'enqueued',
  'suspended', 'stoppedForHandoff']), error: z.string().optional() }).passthrough();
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
  teamBounds: z.object({ dispatches: count, consecutiveFailures: z.record(z.string(), count), lastFailure: z.record(z.string(), z.string()) }).strict(),
  relevantMemoriesSection: z.string(), runProbedContextWindow: z.number().positive().optional(),
  searchedTools: z.array(id).optional(),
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
  entry: entrySchema, loop: loopSchema.optional(), status: z.enum(['running', 'suspended', 'terminal']),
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
  if (snapshot.loop) {
    const loop = snapshot.loop;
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

  function save(next: NonNullable<typeof snapshot>): Promise<void> {
    const serialized = JSON.stringify(next);
    if (serialized !== JSON.stringify(sanitize(next))) throw new RuntimeContinuationFailure('Progress contains model credentials');
    const state = snapshotSchema.parse(JSON.parse(serialized));
    pending = pending.then(async () => {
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
    roundsUsed: (): number => snapshot?.loop?.turnCount ?? restored?.turnCount ?? 0,
    loop: {
      restored,
      ...(port.assertActive ? { assertActive: () => port.assertActive!() } : {}),
      async save(state: RuntimeLoopState): Promise<void> {
        if (!snapshot) throw new RuntimeContinuationFailure('Execution entry must be saved before progress');
        await save({ ...snapshot, status: 'running', loop: state as unknown as z.infer<typeof loopSchema>, fileReads: snapshotConversationFileReads(identity.conversationId) });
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
      await save({ ...snapshot, status, result: result ? runResult.parse(result) : undefined, fileReads: snapshotConversationFileReads(identity.conversationId) });
      if (status === 'suspended' && stopRequested) {
        const cancelled: AgentLoopResult = { reason: 'aborted' };
        await save({ ...snapshot, status: 'terminal', result: runResult.parse(cancelled) });
        return cancelled;
      }
      return result;
    },
  };
}
