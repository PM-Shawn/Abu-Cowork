import { join } from 'node:path';
import type { RuntimeToolResult } from '@/core/agent/runtimeContinuation';
import { TOOL_NAMES } from '@/core/tools/toolNames';
import { isBrowserToolName } from '@/core/permissions/browserToolPolicy';
import { conversationDirectory } from './runState';

// The restart decision (tech plan §13). A run whose worker died with the server resumes
// from its continuation state. For each tool of the interrupted step that has no
// result yet:
//   - an external operation the daemon recorded as completed, or one the person settled,
//     keeps no result here: `ops.begin` hands back the stored result on resume;
//   - an external operation that only started waits for the person (`waiting(outcome)`);
//   - a command that had its input gets "the server restarted, the command was
//     interrupted" with the output received so far;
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

export function decideInterruptedTurn(input: {
  state: Record<string, unknown>;
  operation(toolUseId: string): OperationState | undefined;
  /** Whether the tool use waits for an approval, an answer or another step of the person. */
  waiting(toolUseId: string): boolean;
  closedBrowserPage?(toolUseId: string): string | undefined;
  commandOutput(toolUseId: string): string | undefined;
  texts: RecoveryTexts;
}): InterruptedTurnDecision {
  const loop = input.state.loop as { turn?: TurnShape } | undefined;
  const turn = loop?.turn;
  if (!turn) return { state: input.state, changed: false, uncertain: [] };
  const records = { ...turn.records };
  const uncertain: string[] = [];
  let changed = false;
  for (const call of turn.dispatchCalls ?? turn.calls) {
    const record = records[call.id];
    if (record?.result || input.waiting(call.id)) continue;
    const closed = input.closedBrowserPage?.(call.id);
    if (closed) {
      records[call.id] = { ...record, result: interruptedResult(call, closed) };
      changed = true;
      continue;
    }
    const operation = input.operation(call.id);
    if (operation !== undefined) {
      if (operation === 'started') uncertain.push(call.id);
      continue;
    }
    if (!record?.input) continue;
    let text = input.texts.toolInterrupted;
    if (call.name === TOOL_NAMES.RUN_COMMAND) {
      const output = input.commandOutput(call.id);
      text = output
        ? `${input.texts.commandInterrupted}\n${input.texts.commandOutputBefore}\n${output}`
        : `${input.texts.commandInterrupted}\n${input.texts.commandNoOutput}`;
    }
    records[call.id] = { ...record, result: interruptedResult(call, text) };
    changed = true;
  }
  if (!changed) return { state: input.state, changed, uncertain };
  return { state: { ...input.state, loop: { ...loop, turn: { ...turn, records } } }, changed, uncertain };
}
