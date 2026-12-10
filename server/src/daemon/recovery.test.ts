import { describe, expect, it } from 'vitest';
import { decideInterruptedTurn, type OperationState, type RecoveryTexts } from './recovery';

const texts: RecoveryTexts = {
  commandInterrupted: 'COMMAND_INTERRUPTED',
  commandOutputBefore: 'OUTPUT_BEFORE',
  commandNoOutput: 'NO_OUTPUT',
  toolInterrupted: 'TOOL_INTERRUPTED',
};

function state(records: Record<string, { input?: Record<string, unknown>; result?: unknown }>, calls: Array<{ id: string; name: string }>, modelCompleted = true) {
  return {
    version: 1, runId: 'r1', status: 'running',
    loop: { turnCount: 1, turn: { assistantMessageId: 'a1', modelCompleted, calls, records } },
  };
}

function decide(input: ReturnType<typeof state>, operations: Record<string, OperationState> = {}, outputs: Record<string, string> = {}, waits: string[] = []) {
  return decideInterruptedTurn({
    state: input,
    operation: (id) => operations[id],
    waiting: (id) => waits.includes(id),
    commandOutput: (id) => outputs[id],
    texts,
  });
}

function recordOf(result: ReturnType<typeof decide>, id: string): { result?: { result: string; error: boolean } } | undefined {
  return ((result.state.loop as { turn: { records: Record<string, never> } }).turn.records)[id];
}

describe('decideInterruptedTurn', () => {
  it('leaves an external operation recorded as completed without a result, so ops.begin hands back the stored one', () => {
    const decision = decide(state({ send: { input: { to: 'a@b.c' } } }, [{ id: 'send', name: 'send_mail' }]), { send: 'completed' });
    expect(decision).toMatchObject({ changed: false, uncertain: [] });
    expect(recordOf(decision, 'send')?.result).toBeUndefined();
  });

  it('marks an external operation that only started as uncertain, for the person to settle', () => {
    const decision = decide(state({ send: { input: { to: 'a@b.c' } } }, [{ id: 'send', name: 'send_mail' }]), { send: 'started' });
    expect(decision).toMatchObject({ changed: false, uncertain: ['send'] });
  });

  it('writes "the server restarted, the command was interrupted" with the output received so far for a command that had its input', () => {
    const decision = decide(state({ cmd: { input: { command: 'make' } } }, [{ id: 'cmd', name: 'run_command' }]), {}, { cmd: 'PARTIAL_OUTPUT' });
    expect(decision.changed).toBe(true);
    expect(recordOf(decision, 'cmd')?.result).toMatchObject({ error: true, result: 'COMMAND_INTERRUPTED\nOUTPUT_BEFORE\nPARTIAL_OUTPUT' });
    const silent = decide(state({ cmd: { input: { command: 'make' } } }, [{ id: 'cmd', name: 'run_command' }]));
    expect(recordOf(silent, 'cmd')?.result?.result).toBe('COMMAND_INTERRUPTED\nNO_OUTPUT');
  });

  it('writes "interrupted" for any other tool that had its input', () => {
    const decision = decide(state({ write: { input: { path: 'a.txt' } } }, [{ id: 'write', name: 'write_file' }]));
    expect(recordOf(decision, 'write')?.result).toMatchObject({ error: true, result: 'TOOL_INTERRUPTED' });
  });

  it('writes nothing for a tool that had no input, which runs on resume as usual', () => {
    const decision = decide(state({}, [{ id: 'read', name: 'read_file' }]));
    expect(decision).toMatchObject({ changed: false, uncertain: [] });
    expect(recordOf(decision, 'read')).toBeUndefined();
  });

  it('keeps the results the step already has', () => {
    const done = { id: 'read', result: 'FILE_TEXT', error: false, duration: 3 };
    const decision = decide(state({ read: { input: { path: 'a' }, result: done }, cmd: { input: { command: 'x' } } },
      [{ id: 'read', name: 'read_file' }, { id: 'cmd', name: 'run_command' }]));
    expect(recordOf(decision, 'read')?.result).toEqual(done);
    expect(recordOf(decision, 'cmd')?.result?.result).toContain('COMMAND_INTERRUPTED');
  });

  it('leaves a tool that waits for an approval to the approval, while a command beside it gets "interrupted"', () => {
    const decision = decide(state({ rm: { input: { command: 'rm x' } }, cmd: { input: { command: 'make' } } },
      [{ id: 'rm', name: 'run_command' }, { id: 'cmd', name: 'run_command' }]), {}, {}, ['rm']);
    expect(recordOf(decision, 'rm')?.result).toBeUndefined();
    expect(recordOf(decision, 'cmd')?.result?.result).toContain('COMMAND_INTERRUPTED');
  });

  it('changes nothing when the model request itself was cut off, which resume sends again', () => {
    const input = state({}, [], false);
    expect(decide(input)).toEqual({ state: input, changed: false, uncertain: [] });
    const noTurn = { version: 1, loop: { turnCount: 0 } };
    expect(decideInterruptedTurn({ state: noTurn, operation: () => undefined, waiting: () => false, commandOutput: () => undefined, texts }).changed).toBe(false);
  });
});
