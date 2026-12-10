import { describe, expect, it } from 'vitest';
import { RuntimeSuspended } from '@/core/agent/runtimeContinuation';
import type { DaemonChannel } from './daemonChannel';
import { answerQuestion, decideApproval, enterWait, waitForBrowserHandoff } from './waits';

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
  it.each(['approval', 'question', 'localStep', 'login', 'verification', 'payment'] as const)('records a %s wait and then suspends', async kind => {
    const log: Recorded[] = [];
    const error = await enterWait(daemon({ 'wait.enter': { ok: true } }, log), kind, 'tool-1', { note: 'x' }).then(() => null, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(RuntimeSuspended);
    expect(log).toEqual([{ method: 'wait.enter', params: { kind, toolUseId: 'tool-1', detail: { note: 'x' } } }]);
  });

  it.each(['login', 'verification', 'payment'] as const)('hands a %s page to the person with its address and title', async kind => {
    const log: Recorded[] = [];
    await expect(waitForBrowserHandoff(daemon({ 'wait.enter': { ok: true } }, log), kind, 'tool-2', { url: 'https://shop.example/pay', title: 'Checkout' }))
      .rejects.toBeInstanceOf(RuntimeSuspended);
    expect(log).toEqual([{ method: 'wait.enter', params: { kind, toolUseId: 'tool-2', detail: { url: 'https://shop.example/pay', title: 'Checkout' } } }]);
  });

  it('does not suspend when the wait cannot be recorded', async () => {
    const failing = { request: (async () => { throw new Error('daemon gone'); }) as unknown as DaemonChannel['request'] };
    await expect(enterWait(failing, 'approval', 'tool-1', {})).rejects.toThrow('daemon gone');
  });

  describe('decideApproval', () => {
    it('returns a decision the person already made', async () => {
      const log: Recorded[] = [];
      await expect(decideApproval(daemon({ 'approvals.lookup': { decision: 'deny', reason: 'Not now' } }, log), 'tool-1', {}))
        .resolves.toEqual({ decision: 'deny', reason: 'Not now' });
      expect(log.map(entry => entry.method)).toEqual(['approvals.lookup']);
    });

    it('waits for the person when no decision exists', async () => {
      const log: Recorded[] = [];
      await expect(decideApproval(daemon({ 'approvals.lookup': null, 'wait.enter': { ok: true } }, log), 'tool-1', { command: 'rm a' }))
        .rejects.toBeInstanceOf(RuntimeSuspended);
      expect(log.at(-1)).toEqual({ method: 'wait.enter', params: { kind: 'approval', toolUseId: 'tool-1', detail: { command: 'rm a' } } });
    });
  });

  describe('answerQuestion', () => {
    it('returns answers the person already gave', async () => {
      const answers = [{ header: 'Scope', question: 'Which folder?', selected: ['reports'] }];
      await expect(answerQuestion(daemon({ 'questions.lookup': { answers } }, []), 'tool-1', {})).resolves.toEqual({ answers });
    });

    it('waits for the person when no answer exists', async () => {
      const log: Recorded[] = [];
      await expect(answerQuestion(daemon({ 'questions.lookup': null, 'wait.enter': { ok: true } }, log), 'tool-1', {}))
        .rejects.toBeInstanceOf(RuntimeSuspended);
      expect(log.at(-1)).toMatchObject({ method: 'wait.enter', params: { kind: 'question' } });
    });
  });
});
