import { join } from 'node:path';
import type { RuntimeToolResult } from '@/core/agent/runtimeContinuation';
import { TOOL_NAMES } from '@/core/tools/toolNames';
import { isBrowserToolName } from '@/core/permissions/browserToolPolicy';
import { conversationDirectory } from './runState';
import { legacyExpertTurn, scopedId, startedExpert } from '../worker/toolUseId';
import { externalInputDigest } from '../worker/externalOps';

// The restart decision (tech plan §13). A run whose worker died with the server resumes
// from its continuation state. For each tool of the interrupted step that has no
// result yet:
//   - an external operation the daemon recorded as completed, or one the person settled,
//     keeps no result here: `ops.begin` hands back the stored result on resume;
//   - an external operation that only started waits for the person (`waiting(outcome)`);
//   - a command that had its input gets "the server restarted, the command was
//     interrupted" with the output received so far;
//   - a question with an answer for its saved input resumes with that answer;
//   - any other tool that had its input gets "interrupted";
//   - a tool without input runs on resume as usual.
// Tools of the step that already have results, and tools waiting for the person, stay as
// they are. A model request that
// was cut off is sent again on resume, which needs nothing here.

export interface RecoveryTexts {
  commandInterrupted: string;
  commandOutputBefore: string;
  commandNoOutput: string;
  toolInterrupted: string;
  browserPageClosed: string;
}

export type OperationState = 'started' | 'completed' | 'uncertain' | 'resolved';

interface ToolCallShape { id: string; name: string }
interface TurnShape {
  assistantMessageId: string;
  modelCompleted: boolean;
  calls: ToolCallShape[];
  dispatchCalls?: ToolCallShape[];
  records: Record<string, { input?: Record<string, unknown>; result?: RuntimeToolResult }>;
}

export function commandOutputDirectory(dataDir: string, conversationId: string): string {
  return join(conversationDirectory(dataDir, conversationId), 'command-output');
}

export function commandOutputPath(dataDir: string, conversationId: string, toolUseId: string): string {
  return join(commandOutputDirectory(dataDir, conversationId), `${encodeURIComponent(toolUseId)}.log`);
}

export interface InterruptedTurnDecision {
  state: Record<string, unknown>;
  /** Whether any tool result was written. */
  changed: boolean;
  /** Tool uses whose external operation started and has no known outcome. */
  uncertain: string[];
}

/** An interrupted browser call carries the failed status its result would have stated; no other tool states one. */
function interruptedResult(call: { id: string; name: string }, text: string): RuntimeToolResult {
  return { id: call.id, result: text, error: true, duration: 0, ...(isBrowserToolName(call.name) ? { metadata: { resultIsError: true } } : {}) };
}

interface RecoveryInput {
  state: Record<string, unknown>;
  operation(toolUseId: string): OperationState | undefined;
  /** Whether the tool use waits for an approval, an answer or another step of the person. */
  waiting(toolUseId: string): boolean;
  answered?(toolUseId: string, call: { toolName: string; inputDigest: string }): boolean;
  closedBrowserPage?(toolUseId: string): string | undefined;
  commandOutput(toolUseId: string): string | undefined;
  texts: RecoveryTexts;
}

interface SavedLoop { turn?: TurnShape }
interface DispatchedExpert extends SavedLoop { agentRunId: string; messages: { id: string; cloudToolIds?: true }[] }

export function decideInterruptedTurn(input: RecoveryInput): InterruptedTurnDecision {
  const state = { ...input.state };
  const dispatched = state.dispatched as Record<string, DispatchedExpert> | undefined;
  const uncertain: string[] = [];
  let changed = false;
  for (const key of ['loop', 'subagent']) {
    const loop = state[key] as SavedLoop | undefined;
    if (!loop?.turn) continue;
    const turn = recoverTurn(input, loop.turn, uncertain, key === 'loop' ? dispatched : undefined);
    if (turn !== loop.turn) {
      state[key] = { ...loop, turn };
      changed = true;
    }
  }
  if (dispatched) {
    const children = { ...dispatched };
    for (const [id, child] of Object.entries(children)) {
      if (!child.turn) continue;
      const turn = recoverTurn(input, child.turn, uncertain, undefined, legacyExpertTurn(child) ? child.agentRunId : undefined);
      if (turn !== child.turn) {
        children[id] = { ...child, turn };
        changed = true;
      }
    }
    state.dispatched = children;
  }
  return { state: changed ? state : input.state, changed, uncertain };
}

function recoverTurn(input: RecoveryInput, turn: TurnShape, uncertain: string[], children?: Record<string, SavedLoop>, legacyAgentRunId?: string) {
  const records = { ...turn.records };
  let changed = false;
  for (const call of turn.dispatchCalls ?? turn.calls) {
    const record = records[call.id];
    // An expert with saved progress goes on from it, so the call that started it runs again.
    if (record?.result || (children && Object.keys(children).some(key => startedExpert(call, key)))) continue;
    const id = legacyAgentRunId ? scopedId(legacyAgentRunId, turn.assistantMessageId, call.id) : call.id;
    if (input.waiting(id)) continue;
    const closed = input.closedBrowserPage?.(id);
    if (closed) {
      records[call.id] = { ...record, result: interruptedResult(call, closed) };
      changed = true;
      continue;
    }
    const operation = input.operation(id);
    if (operation !== undefined) {
      if (operation === 'started') uncertain.push(id);
      continue;
    }
    if (!record?.input) continue;
    // The saved input includes hook changes and is the input replayed on resume.
    if (call.name === TOOL_NAMES.ASK_USER_QUESTION && input.answered?.(id, {
      toolName: call.name, inputDigest: externalInputDigest(record.input),
    })) continue;
    let text = input.texts.toolInterrupted;
    if (call.name === TOOL_NAMES.RUN_COMMAND) {
      const output = input.commandOutput(id);
      text = output
        ? `${input.texts.commandInterrupted}\n${input.texts.commandOutputBefore}\n${output}`
        : `${input.texts.commandInterrupted}\n${input.texts.commandNoOutput}`;
    }
    records[call.id] = { ...record, result: interruptedResult(call, text) };
    changed = true;
  }
  return changed ? { ...turn, records } : turn;
}
