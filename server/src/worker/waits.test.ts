import { describe, expect, it } from 'vitest';
import { RuntimeSuspended } from '@/core/agent/runtimeContinuation';
import type { DaemonChannel } from './daemonChannel';
import { answerQuestion, decideApproval, enterWait } from './waits';
import { createLocalStepTools } from './localStepTools';

interface Recorded { method: string; params: unknown }

function daemon(answers: Record<string, unknown>, log: Recorded[]) {
  return {
    request: (async (method: string, params: unknown) => {
      log.push({ method, params });
      if (!(method in answers)) throw new Error(`Unexpected request: ${method}`);
      return answers[method];
    }) as unknown as DaemonChannel['request'],
  };
}

describe('waits', () => {
  const call = { toolName: 'run_command', inputDigest: 'a'.repeat(64) };
  const question = { toolName: 'ask_user_question', inputDigest: 'b'.repeat(64) };
  it.each(['approval', 'question', 'localStep'] as const)('records a %s wait and then suspends', async kind => {
    const log: Recorded[] = [];
    const error = await enterWait(daemon({ 'wait.enter': { ok: true } }, log), kind, 'tool-1', { note: 'x' }).then(() => null, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(RuntimeSuspended);
    expect(log).toEqual([{ method: 'wait.enter', params: { kind, toolUseId: 'tool-1', detail: { note: 'x' } } }]);
  });

  it('does not suspend when the wait cannot be recorded', async () => {
    const failing = { request: (async () => { throw new Error('daemon gone'); }) as unknown as DaemonChannel['request'] };
    await expect(enterWait(failing, 'approval', 'tool-1', {})).rejects.toThrow('daemon gone');
  });

  it('waits before sending a device step that needs another confirmation', async () => {
    const log: Recorded[] = [];
    const [tool] = createLocalStepTools(daemon({ 'approvals.lookup': { decision: 'confirm' }, 'wait.enter': { ok: true } }, log), [{
      name: 'open_local_file', description: 'Open file', deviceId: 'pc', location: 'device', inputSchema: { type: 'object' },
    }]);
    await expect(tool.execute({}, { toolCallId: 'call' })).rejects.toBeInstanceOf(RuntimeSuspended);
    expect(log.map(item => item.method)).toEqual(['approvals.lookup', 'wait.enter']);
  });

  describe('decideApproval', () => {
    it('returns a decision the person already made', async () => {
      const log: Recorded[] = [];
      await expect(decideApproval(daemon({ 'approvals.lookup': { decision: 'deny', reason: 'Not now' } }, log), 'tool-1', call))
        .resolves.toEqual({ decision: 'deny', reason: 'Not now' });
      expect(log).toEqual([{ method: 'approvals.lookup', params: { toolUseId: 'tool-1', ...call } }]);
    });

    it.each([null, { decision: 'confirm' as const }])('waits for the person on lookup result %j', async answer => {
      const log: Recorded[] = [];
      await expect(decideApproval(daemon({ 'approvals.lookup': answer, 'wait.enter': { ok: true } }, log), 'tool-1', { ...call, command: 'rm a' }))
        .rejects.toBeInstanceOf(RuntimeSuspended);
      expect(log.at(-1)).toEqual({ method: 'wait.enter', params: { kind: 'approval', toolUseId: 'tool-1', detail: { ...call, command: 'rm a' } } });
    });
  });

  describe('answerQuestion', () => {
    it('returns answers the person already gave', async () => {
      const answers = [{ header: 'Scope', question: 'Which folder?', selected: ['reports'] }];
      await expect(answerQuestion(daemon({ 'questions.lookup': { answers } }, []), 'tool-1', question)).resolves.toEqual({ answers });
    });

    it('hands on what the person wrote in the message field, and null for a question they closed', async () => {
      const reply = { answers: [], chatReply: 'Ask me tomorrow' };
      await expect(answerQuestion(daemon({ 'questions.lookup': reply }, []), 'tool-1', question)).resolves.toEqual(reply);
      await expect(answerQuestion(daemon({ 'questions.lookup': { answers: null } }, []), 'tool-1', question)).resolves.toBeNull();
    });

    it('waits for the person when no answer exists', async () => {
      const log: Recorded[] = [];
      await expect(answerQuestion(daemon({ 'questions.lookup': null, 'wait.enter': { ok: true } }, log), 'tool-1', question))
        .rejects.toBeInstanceOf(RuntimeSuspended);
      expect(log[0]).toEqual({ method: 'questions.lookup', params: { toolUseId: 'tool-1', ...question } });
      expect(log.at(-1)).toMatchObject({ method: 'wait.enter', params: { kind: 'question' } });
    });
  });
});
