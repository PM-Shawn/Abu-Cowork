import { format, getI18n } from '@/i18n';
import { batchTaskLabel } from '@/core/agent/agentBatch';
import type { RuntimeLoopState, RuntimeToolRecord, RuntimeToolResult } from '@/core/agent/runtimeContinuation';
import type { SubagentLoopState } from '@/core/agent/subagentContinuation';
import { SubagentPresentation } from '@/core/agent/subagentPresentation';
import { isToolResultError } from '@/core/agent/toolResultErrors';
import { toolResultToString } from '@/core/tools/toolResultToString';
import { TOOL_NAMES } from '@/core/tools/toolNames';
import type { Message, ToolCall, ToolResult } from '@/types';
import type { Store } from '../store/store';
import { expertKey } from '../worker/toolUseId';
import { operationResult } from './waits';

/** What a move reads of the progress a worker saved: the step of the task, and the experts at work in it. */
interface SavedProgress {
  loop?: RuntimeLoopState;
  /** The expert that has the whole turn (`@name`). */
  subagent?: SubagentLoopState;
  /** The experts the calls of the step started, by `expertKey`. */
  dispatched?: Record<string, SubagentLoopState>;
}

type MovedCall = ToolCall & { result: string };
interface MovedRun {
  conversationId: string;
  runId: string;
  /** The experts the person stopped, by `expertKey`. */
  stopped: string[];
}

/**
 * The step a run waits in, as the last message of the moved conversation: each call with its result, or
 * with the word that it has not run. A call that started experts holds what they finished, so the place
 * that goes on from here does not do it again.
 */
export function portableStep(store: Store, run: MovedRun, state: SavedProgress, ledger: string) {
  const { loop } = state;
  if (!loop) return;
  const { plannedSteps } = loop.execution;
  const message = loop.turn ? stepMessage(store, run, loop, state.dispatched ?? {}) : expertReply(store, run, loop, state.subagent);
  const moved = message ? ledger + JSON.stringify(message) + '\n' : ledger;
  return { ledger: moved, plan: { todos: plannedSteps, plannedSteps, ledgerChars: moved.length } };
}

function stepMessage(store: Store, run: MovedRun, loop: RuntimeLoopState, experts: Record<string, SubagentLoopState>): Message {
  const turn = withRecordedOperations(store, run, loop.turn!);
  const message = loop.conversation.messages.find(item => item.id === turn.assistantMessageId);
  if (!message) throw new Error('Missing the assistant message of the waiting step');
  const toolCalls = turn.calls.map((call): MovedCall => {
    const result = turn.records[call.id]?.result;
    const moved = { ...call, isExecuting: false };
    if (!result) return { ...moved, result: expertsProgress(store, run, call, experts) ?? getI18n().cloudRun.stepNotExecuted };
    return { ...moved, result: result.result, ...(result.error && { isError: true }), ...(result.resultContent && { resultContent: result.resultContent }),
      ...(result.metadata?.userConfirmed && { userConfirmed: true as const }) };
  });
  return { ...message, isStreaming: false, toolCalls, toolCallsForContext: toolCalls };
}

/** The reply of an expert that has the whole turn, which the task writes only once the expert has ended. */
function expertReply(store: Store, run: MovedRun, loop: RuntimeLoopState, expert?: SubagentLoopState): Message | undefined {
  const { delegate } = loop;
  if (!delegate || !expert || loop.conversation.messages.some(message => message.id === delegate.replyId)) return;
  const content = expert.result?.text ?? expert.resultBuffer;
  const toolCalls = expertCalls(store, run, expert).map((call): MovedCall =>
    ({ ...call, isExecuting: false, result: call.result ?? getI18n().cloudRun.stepNotExecuted }));
  if (!content && !toolCalls.length) return;
  return { id: delegate.replyId, role: 'assistant', content, timestamp: delegate.timestamp, loopId: loop.loopId,
    ...(toolCalls.length && { toolCalls, toolCallsForContext: toolCalls }) };
}

/** The result of a call whose experts have not all ended; undefined when none of them has ended or finished a step. */
function expertsProgress(store: Store, run: MovedRun, call: ToolCall, experts: Record<string, SubagentLoopState>): string | undefined {
  const progress = (key: string) => {
    const expert = Object.hasOwn(experts, key) ? experts[key] : undefined;
    // One that has had no attempt since the person stopped it ends here, as its next attempt would have ended it.
    if (run.stopped.includes(key) && !expert?.result) return endedText('aborted', expert?.resultBuffer || getI18n().chat.subagent.taskCancelled);
    return expert && expertProgress(store, run, expert);
  };
  if (call.name === TOOL_NAMES.DELEGATE_TO_AGENT) return progress(expertKey(call.id));
  if (call.name !== TOOL_NAMES.RUN_AGENT_BATCH || !Array.isArray(call.input.tasks)) return undefined;
  const tasks = call.input.tasks as { task: string }[];
  const sections = tasks.map((_, index) => progress(expertKey(call.id, index)));
  if (sections.every(section => section === undefined)) return undefined;
  const t = getI18n();
  return tasks.map(({ task }, index) => {
    const title = format(t.toolResult.orchestration.batchSectionTitle, { n: index + 1, label: batchTaskLabel(task) });
    return `${title}\n${sections[index] ?? t.cloudRun.stepNotExecuted}`;
  }).join('\n\n');
}

function endedText(stopReason: NonNullable<SubagentLoopState['result']>['stopReason'], text: string): string {
  if (stopReason === 'completed') return text;
  const { orchestration, agent } = getI18n().toolResult;
  return `${format(orchestration.batchStoppedSuffix, { reason: agent.stopReasonLabel[stopReason] })}\n${text}`;
}

function expertProgress(store: Store, run: MovedRun, expert: SubagentLoopState): string | undefined {
  const t = getI18n();
  if (expert.result) return endedText(expert.result.stopReason, expert.result.text);
  const calls = expertCalls(store, run, expert);
  const done = calls.filter(call => call.result !== undefined);
  if (!done.length) return undefined;
  const left = calls.filter(call => call.result === undefined);
  const step = (call: ToolCall) => `- ${call.name} ${JSON.stringify(call.input)}`;
  const result = (call: ToolCall) => call.isError && !isToolResultError(call.result!) ? `Error: ${call.result}` : call.result;
  return [
    t.cloudRun.expertUnfinished,
    ...(expert.resultBuffer ? [`${t.cloudRun.expertWrote}\n${expert.resultBuffer}`] : []),
    `${t.cloudRun.expertStepsDone}\n${done.map(call => `${step(call)}\n${result(call)}`).join('\n\n')}`,
    ...(left.length ? [`${t.cloudRun.expertStepsLeft}\n${left.map(step).join('\n')}`] : []),
  ].join('\n\n');
}

/** Every call the expert made, in order, with the results there are. */
function expertCalls(store: Store, run: MovedRun, expert: SubagentLoopState): ToolCall[] {
  return new SubagentPresentation(expert.presentation).snapshot(expert.turn && withRecordedOperations(store, run, expert.turn));
}

/** The step with the results of the operations that took effect and that the worker had no time to save with it. */
function withRecordedOperations<T extends { calls: ToolCall[]; records: Record<string, RuntimeToolRecord> }>(
  store: Store, run: MovedRun, turn: T): T {
  const records = { ...turn.records };
  for (const { id } of turn.calls) {
    if (records[id]?.result) continue;
    const operation = operationResult(store, { ...run, toolUseId: id, confirmedText: getI18n().cloudRun.outcomeConfirmed });
    if (!operation) continue;
    const given = operation.result as ToolResult;
    const result: RuntimeToolResult = { id, result: toolResultToString(given), error: operation.isError === true, duration: 0,
      ...(typeof given !== 'string' && { resultContent: given }), ...(operation.userConfirmed && { metadata: { userConfirmed: true } }) };
    records[id] = { ...records[id], result };
  }
  return { ...turn, records };
}
