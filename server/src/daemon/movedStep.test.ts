import { afterEach, beforeEach, expect, it } from 'vitest';
import { getI18n } from '@/i18n';
import type { SubagentLoopState } from '@/core/agent/subagentContinuation';
import type { ToolCall } from '@/types';
import { testStore } from '../testing/fixtures';
import { portableStep } from './movedStep';
import { beginOperation, completeOperation, markUncertain, pendingItems, resolveOutcome } from './waits';

let fixture: ReturnType<typeof testStore>;
const run = { conversationId: 'c1', runId: 'r1', stopped: [] as string[] };
const t = getI18n();

beforeEach(() => {
  fixture = testStore();
  fixture.store.db.exec(`INSERT INTO conversations (id, title, status, location, workspace_kind, permission_mode, created_at, updated_at) VALUES ('c1', 'Orders', 'running', 'cloud', 'empty', 'standard', 1, 1);
    INSERT INTO runs (id, conversation_id, source, state, model, started_at) VALUES ('r1', 'c1', 'user', 'running', '{"providerId":"p","modelId":"m"}', 1)`);
});
afterEach(() => fixture.dispose());

const call = (id: string, name = 'http_fetch', input: Record<string, unknown> = { url: id }): ToolCall => ({ id, name, input });
const ended = (id: string, result: string, error = false) => ({ [id]: { result: { id, result, error, duration: 1 } } });

/** Records an operation that the worker began and, given a result, completed. */
function operation(toolUseId: string, result?: unknown, isError?: boolean): string {
  const begun = beginOperation(fixture.store, { ...run, toolUseId, toolName: 'http_fetch', inputDigest: 'a'.repeat(64), userText: toolUseId, confirmedText: '' });
  const { opId } = begun as { opId: string };
  if (result !== undefined) completeOperation(fixture.store, { runId: 'r1', opId, result, isError });
  return opId;
}

function expert(state: Partial<Omit<SubagentLoopState, 'turn'>> & { calls?: ToolCall[]; records?: object }): SubagentLoopState {
  const { calls, records = {}, ...rest } = state;
  return { resultBuffer: '', ...rest, ...(calls && { turn: { assistantMessageId: 'turn-2', calls, records } }) } as unknown as SubagentLoopState;
}

/** The calls of the last message of the ledger after the move. */
function moved(calls: ToolCall[], records: object, dispatched: Record<string, SubagentLoopState> = {}, stopped: string[] = []): ToolCall[] {
  const loop = { loopId: 'r1', execution: { plannedSteps: [] }, turn: { assistantMessageId: 'reply', calls, records },
    conversation: { messages: [{ id: 'reply', role: 'assistant', content: '', timestamp: 1, isStreaming: true }] } };
  const step = portableStep(fixture.store, { ...run, stopped }, { loop, dispatched } as unknown as Parameters<typeof portableStep>[2], '')!;
  const message = JSON.parse(step.ledger);
  expect(message).toMatchObject({ id: 'reply', isStreaming: false });
  expect(message.toolCallsForContext).toEqual(message.toolCalls);
  expect(step.plan.ledgerChars).toBe(step.ledger.length);
  return message.toolCalls;
}

it('gives a call the result the server recorded when the worker saved none', () => {
  operation('sent', 'SENT');
  operation('refused', 'No such page', true);
  operation('picture', [{ type: 'text', text: 'Shown' }, { type: 'text', text: 'below' }]);
  operation('open');
  const confirmed = operation('confirmed');
  markUncertain(fixture.store, confirmed);
  resolveOutcome(fixture.store, { opId: confirmed, revision: pendingItems(fixture.store, 'r1')[0].revision, choice: 'completed' });
  const calls = moved(['saved', 'sent', 'refused', 'picture', 'open', 'confirmed', 'never'].map(id => call(id)), ended('saved', 'Not allowed', true));
  expect(calls.map(({ id, result, isError, userConfirmed }) => [id, result, isError, userConfirmed])).toEqual([
    ['saved', 'Not allowed', true, undefined],
    ['sent', 'SENT', undefined, undefined],
    ['refused', 'No such page', true, undefined],
    ['picture', 'Shown\nbelow', undefined, undefined],
    ['open', t.cloudRun.stepNotExecuted, undefined, undefined],
    ['confirmed', t.cloudRun.outcomeConfirmed, undefined, true],
    ['never', t.cloudRun.stepNotExecuted, undefined, undefined],
  ]);
  expect(calls[3].resultContent).toHaveLength(2);
});

it('lists the steps of every turn of an expert with their results, and the ones that have not run', () => {
  operation('second', 'SECOND_RESULT');
  const [{ result }] = moved([call('d', 'delegate_to_agent', { task: 'Read' })], {}, { d: expert({
    resultBuffer: 'The first page is read.',
    presentation: [{ ...call('one'), result: 'FIRST_RESULT' }, { ...call('two'), result: 'No such page', isError: true }],
    calls: [call('second'), call('third')],
  }) });
  expect(result).toBe([
    t.cloudRun.expertUnfinished,
    `${t.cloudRun.expertWrote}\nThe first page is read.`,
    `${t.cloudRun.expertStepsDone}\n- http_fetch {"url":"one"}\nFIRST_RESULT`,
    '- http_fetch {"url":"two"}\nError: No such page',
    '- http_fetch {"url":"second"}\nSECOND_RESULT',
    `${t.cloudRun.expertStepsLeft}\n- http_fetch {"url":"third"}`,
  ].join('\n\n'));
});

it('says that an expert the person stopped was interrupted, whether or not it had begun', () => {
  const batch = call('b', 'run_agent_batch', { tasks: ['Read', 'Check', 'Write'].map(task => ({ task })) });
  const ended = { result: { stopReason: 'completed', text: 'Read it all.' } as SubagentLoopState['result'] };
  const working = expert({ resultBuffer: 'Half checked.', calls: [call('left')] });
  const [{ result }] = moved([batch], {}, { 'b:0': expert(ended), 'b:1': working }, ['b:0', 'b:1', 'b:2']);
  const [read, check, write] = result!.split('\n\n');
  const interrupted = t.toolResult.agent.stopReasonLabel.aborted;
  expect(read).toMatch(/Read\nRead it all\.$/u);
  expect(check).toContain(interrupted);
  expect(check).toMatch(/\nHalf checked\.$/u);
  expect(write).toContain(interrupted);
  expect(write).not.toContain(t.cloudRun.stepNotExecuted);
});

it('shows each task of a batch in its place: ended, stopped early, or not begun', () => {
  const batch = call('b', 'run_agent_batch', { tasks: ['Read', 'Check', 'Write'].map(task => ({ task })) });
  const end = (stopReason: string, text: string) => expert({ result: { stopReason, text } as SubagentLoopState['result'] });
  const [{ result }] = moved([batch], {}, { 'b:0': end('completed', 'Read it all.'), 'b:1': end('max_turns', 'Half checked.') });
  const sections = result!.split('\n\n');
  expect(sections).toHaveLength(3);
  expect(sections[0]).toMatch(/Read\nRead it all\.$/u);
  expect(sections[1]).toContain(t.toolResult.agent.stopReasonLabel.max_turns);
  expect(sections[1]).toContain('Half checked.');
  expect(sections[2]).toContain(t.cloudRun.stepNotExecuted);
});
