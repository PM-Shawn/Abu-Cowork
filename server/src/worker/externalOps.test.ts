import { describe, expect, it } from 'vitest';
import { RuntimeContinuationFailure } from '@/core/agent/runtimeContinuation';
import type { DaemonChannel } from './daemonChannel';
import {
  describeExternalCall, externalInputDigest, isExternalBrowserAction, runBrowserAction, runExternalOperation,
  type BrowserAction, type ExternalCall,
} from './externalOps';

// The daemon double stands for the other end of the stdio protocol; the
// functions under test run as they do in the worker.

interface Recorded { method: string; params: unknown }

function daemon(answers: Partial<Record<string, (params: Record<string, unknown>) => Promise<unknown>>>, log: Recorded[]) {
  return {
    request: (async (method: string, params: Record<string, unknown>) => {
      log.push({ method, params });
      const answer = answers[method];
      if (!answer) throw new Error(`Unexpected request: ${method}`);
      return answer(params);
    }) as unknown as DaemonChannel['request'],
  };
}

const call: ExternalCall = { toolUseId: 'tool-1', toolName: 'http_fetch', input: { url: 'https://example.com/orders', method: 'post', body: '{}' } };
const ack = async () => ({ ok: true });

describe('externalOps', () => {
  describe('runExternalOperation', () => {
    it('runs the tool only after ops.begin has answered', async () => {
      const log: Recorded[] = [];
      let release: (value: unknown) => void = () => {};
      const begun = new Promise(resolve => { release = resolve; });
      let ran = false;
      const pending = runExternalOperation(daemon({ 'ops.begin': () => begun, 'ops.complete': ack }, log), call, async () => {
        ran = true;
        return 'HTTP 201 Created';
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(log.map(entry => entry.method)).toEqual(['ops.begin']);
      expect(ran).toBe(false);
      release({ kind: 'execute', opId: 'op-1' });
      await expect(pending).resolves.toBe('HTTP 201 Created');
      expect(ran).toBe(true);
      expect(log).toEqual([
        { method: 'ops.begin', params: { toolUseId: 'tool-1', toolName: 'http_fetch', inputDigest: externalInputDigest(call.input), userText: 'POST https://example.com/orders' } },
        { method: 'ops.complete', params: { opId: 'op-1', result: 'HTTP 201 Created' } },
      ]);
    });

    it('fails the run without running the tool when ops.begin fails', async () => {
      const log: Recorded[] = [];
      let ran = false;
      const pending = runExternalOperation(daemon({ 'ops.begin': async () => { throw new Error('database is closed'); } }, log), call, async () => {
        ran = true;
        return 'sent';
      });
      await expect(pending).rejects.toBeInstanceOf(RuntimeContinuationFailure);
      expect(ran).toBe(false);
    });

    it('returns the stored result of a completed operation and does not run the tool again', async () => {
      const log: Recorded[] = [];
      let ran = false;
      const result = await runExternalOperation(daemon({ 'ops.begin': async () => ({ kind: 'completed', result: 'HTTP 201 Created' }) }, log), call, async () => {
        ran = true;
        return 'sent twice';
      });
      expect(result).toBe('HTTP 201 Created');
      expect(ran).toBe(false);
      expect(log.map(entry => entry.method)).toEqual(['ops.begin']);
    });

    it('records the status the tool stated for its result, and hands it back with the stored result', async () => {
      const log: Recorded[] = [];
      const stated: { isError?: boolean } = {};
      await runExternalOperation(daemon({ 'ops.begin': async () => ({ kind: 'execute', opId: 'op-1' }), 'ops.complete': ack }, log), call, async () => {
        stated.isError = true;
        return 'The page changed before the action was sent.';
      }, stated);
      expect(log[1]).toEqual({ method: 'ops.complete', params: { opId: 'op-1', result: 'The page changed before the action was sent.', isError: true } });

      const replayed: { isError?: boolean; reused?: true } = {};
      const result = await runExternalOperation(daemon({
        'ops.begin': async () => ({ kind: 'completed', result: 'The page changed before the action was sent.', isError: true }),
      }, []), call, async () => 'sent twice', replayed);
      expect(result).toBe('The page changed before the action was sent.');
      expect(replayed).toEqual({ isError: true, reused: true });
    });

    it('fails the run when the result cannot be recorded', async () => {
      const log: Recorded[] = [];
      const pending = runExternalOperation(daemon({
        'ops.begin': async () => ({ kind: 'execute', opId: 'op-1' }),
        'ops.complete': async () => { throw new Error('disk full'); },
      }, log), call, async () => 'sent');
      await expect(pending).rejects.toBeInstanceOf(RuntimeContinuationFailure);
    });
  });

  describe('describeExternalCall', () => {
    it('names the method and address of a web request and the input of another tool', () => {
      expect(describeExternalCall({ toolUseId: 't', toolName: 'http_fetch', input: { url: 'https://example.com' } })).toBe('GET https://example.com');
      expect(describeExternalCall({ toolUseId: 't', toolName: 'send_mail', input: { to: 'a@example.com', subject: 'Hi' } }))
        .toBe('send_mail {"subject":"Hi","to":"a@example.com"}');
      expect(describeExternalCall({ toolUseId: 't', toolName: 'send_mail', input: { body: 'x'.repeat(900) } })).toHaveLength(500);
    });
  });

  describe('perCall browser actions', () => {
    const submit: BrowserAction = { kind: 'click', target: { tagName: 'BUTTON', type: 'submit', inForm: true } };
    const enter: BrowserAction = { kind: 'press', key: 'Enter', target: { tagName: 'INPUT', type: 'text', inForm: true } };

    it('rejects an incomplete browser action before recording it', async () => {
      const log: Recorded[] = [];
      const action = { kind: 'press', target: enter.target } as BrowserAction;
      const result = await runBrowserAction(daemon({}, log), { toolUseId: 'press', toolName: 'browser_press', input: {} }, action,
        async () => { throw new Error('Unexpected browser dispatch'); });
      expect(result).toMatch(/^Error:/);
      expect(log).toEqual([]);
    });

    it('counts a click on a submit button and Enter in a form field as external operations', () => {
      expect(isExternalBrowserAction(submit)).toBe(true);
      expect(isExternalBrowserAction({ kind: 'click', target: { tagName: 'button', inForm: true } })).toBe(true);
      expect(isExternalBrowserAction({ kind: 'click', target: { tagName: 'input', type: 'submit', inForm: false } })).toBe(true);
      expect(isExternalBrowserAction(enter)).toBe(true);
    });

    it('records clicks and keys that can trigger scripted requests', () => {
      expect(isExternalBrowserAction({ kind: 'click', target: { tagName: 'a', inForm: false } })).toBe(true);
      expect(isExternalBrowserAction({ kind: 'press', key: 'a', target: { tagName: 'input', inForm: true } })).toBe(true);
      expect(isExternalBrowserAction({ kind: 'other' })).toBe(false);
    });

    it('records a form submission before the click runs', async () => {
      const log: Recorded[] = [];
      const order: string[] = [];
      const answers = {
        'ops.begin': async () => { order.push('begin'); return { kind: 'execute', opId: 'op-1' }; },
        'ops.complete': async () => { order.push('complete'); return { ok: true }; },
      };
      const browserCall = { toolUseId: 'tool-2', toolName: 'browser_click', input: { ref: 'e5' } };
      await runBrowserAction(daemon(answers, log), browserCall, submit, async () => { order.push('click'); return 'clicked'; });
      await runBrowserAction(daemon(answers, log), { ...browserCall, toolUseId: 'tool-3' }, enter, async () => { order.push('press'); return 'pressed'; });
      expect(order).toEqual(['begin', 'click', 'complete', 'begin', 'press', 'complete']);
    });

    it('records the action before a scripted navigation', async () => {
      const log: Recorded[] = [];
      const order: string[] = [];
      const answers = {
        'ops.begin': async () => { order.push('begin'); return { kind: 'execute', opId: 'op-1' }; },
        'ops.complete': async () => { order.push('complete'); return { ok: true }; },
      };
      const result = await runBrowserAction(daemon(answers, log), { toolUseId: 'tool-4', toolName: 'browser_click', input: { ref: 'e9' } },
        { kind: 'click', target: { tagName: 'div', inForm: false } }, async observe => {
          order.push('click');
          observe({ method: 'GET', url: 'https://example.com/next' });
          observe({ method: 'post', url: 'https://example.com/cart' });
          return 'clicked';
        });
      expect(result).toBe('clicked');
      expect(order).toEqual(['begin', 'click', 'complete']);
    });

    it('records nothing for an action that sends only GET navigations', async () => {
      const log: Recorded[] = [];
      await runBrowserAction(daemon({}, log), { toolUseId: 'tool-5', toolName: 'browser_click', input: {} },
        { kind: 'other' }, async observe => {
          observe({ method: 'GET', url: 'https://example.com/page' });
          return 'clicked';
        });
      expect(log).toEqual([]);
    });
  });
});
