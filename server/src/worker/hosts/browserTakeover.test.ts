import { EventEmitter } from 'node:events';
import type { Page } from 'playwright-core';
import { expect, it, vi } from 'vitest';
import type { DaemonChannel } from '../daemonChannel';
import { closingTakeoverWindows, createBrowserTakeover } from './browserTakeover';

const detail = { site: 'workspace.example', origin: 'https://workspace.example', targetId: 'target' };
const context = { read: async () => ({ url: detail.origin, focusOrigin: null, field: null }), navigating: () => false };
function pageFixture() {
  const browser = Object.assign(new EventEmitter(), { isConnected: () => true });
  const events = Object.assign(new EventEmitter(), { frames: () => [], isClosed: () => false,
    context: () => ({ browser: () => browser }) });
  return { page: events as unknown as Page, events, browser };
}

it.each([
  ['login', 'allow', true], ['verification', 'allow', true], ['payment', 'deny', false],
] as const)('retains the page during a %s handoff until the %s decision', async (kind, decision, expected) => {
  const done = Promise.withResolvers<{ ok: true }>();
  const request = vi.fn((method: string) => method === 'wait.enter' ? done.promise : Promise.resolve({ decision }));
  const browser = createBrowserTakeover({ request: request as DaemonChannel['request'] }, new AbortController().signal);
  const waiting = browser.wait(pageFixture().page, kind, 'tool', detail, context);

  expect(browser.waiting).toBe(true);
  expect(request).toHaveBeenCalledExactlyOnceWith('wait.enter', { kind, toolUseId: 'tool', detail });
  await expect(browser.open({ toolUseId: 'different-tool', transferId: 'display' })).rejects.toThrow('unavailable');
  done.resolve({ ok: true });
  await expect(waiting).resolves.toBe(expected);
  expect(request).toHaveBeenLastCalledWith('approvals.lookup', { toolUseId: 'tool' });
  expect(browser.waiting).toBe(false);
});

it('gives the person one page at a time when several need them', async () => {
  const answers = new Map(['first', 'second', 'third'].map(id => [id, Promise.withResolvers<{ ok: true }>()]));
  const request = vi.fn((method: string, params: { toolUseId: string }) =>
    method === 'wait.enter' ? answers.get(params.toolUseId)!.promise : Promise.resolve({ decision: 'allow' }));
  const browser = createBrowserTakeover({ request: request as unknown as DaemonChannel['request'] }, new AbortController().signal);
  const asked = () => request.mock.calls.filter(([method]) => method === 'wait.enter').map(([, params]) => params.toolUseId);
  const waits = ['first', 'second', 'third'].map(id => browser.wait(pageFixture().page, 'login', id, detail, context));
  for (const [index, id] of ['first', 'second', 'third'].entries()) {
    await vi.waitFor(() => expect(asked()).toHaveLength(index + 1));
    expect(asked().at(-1)).toBe(id);
    answers.get(id)!.resolve({ ok: true });
    await expect(waits[index]).resolves.toBe(true);
  }
  expect(browser.waiting).toBe(false);
});

it('ends a page that waits for its turn when the worker aborts', async () => {
  const request = vi.fn(() => new Promise<never>(() => {}));
  const controller = new AbortController();
  const browser = createBrowserTakeover({ request: request as DaemonChannel['request'] }, controller.signal);
  const waits = ['first', 'second'].map(id => browser.wait(pageFixture().page, 'login', id, detail, context));
  controller.abort(new Error('Worker stopped'));
  for (const wait of await Promise.allSettled(waits)) expect(wait).toMatchObject({ status: 'rejected', reason: { message: 'Worker stopped' } });
  expect(request).toHaveBeenCalledTimes(1);
});

it('keeps waiting on the same page when confirmation is needed again', async () => {
  const decisions = ['confirm', 'allow'];
  const request = vi.fn(async (method: string) => method === 'wait.enter' ? { ok: true } : { decision: decisions.shift() });
  const browser = createBrowserTakeover({ request: request as DaemonChannel['request'] }, new AbortController().signal);
  await expect(browser.wait(pageFixture().page, 'login', 'tool', detail, context)).resolves.toBe(true);
  expect(request).toHaveBeenNthCalledWith(3, 'wait.enter', { kind: 'login', toolUseId: 'tool', detail });
});

it('releases the page wait when the worker aborts', async () => {
  const done = Promise.withResolvers<{ ok: true }>();
  const request = vi.fn(() => done.promise);
  const controller = new AbortController();
  const browser = createBrowserTakeover({ request: request as DaemonChannel['request'] }, controller.signal);
  const { page: originalPage, events } = pageFixture();
  const waiting = browser.wait(originalPage, 'login', 'tool', detail, context);
  controller.abort(new Error('Worker stopped'));
  await expect(waiting).rejects.toThrow('Worker stopped');
  expect(browser.waiting).toBe(false);
  expect(events.listenerCount('request')).toBe(0);
  done.resolve({ ok: true });
});

it.each([
  ['a window that closes as soon as it opened', 'cdpSession.send: Target page, context or browser has been closed', undefined],
  ['another failure to follow a window', 'Internal error', 'Internal error'],
] as const)('keeps the takeover open for %s', async (_case, message, thrown) => {
  const decided = Promise.withResolvers<{ ok: true }>();
  const request = vi.fn((method: string) => method === 'wait.enter' ? decided.promise : Promise.resolve({ decision: 'allow' }));
  const browser = createBrowserTakeover({ request: request as unknown as DaemonChannel['request'] }, new AbortController().signal);
  const { page: original, browser: owner } = pageFixture();
  const session = { detach: vi.fn(async () => { throw new Error('cdpSession.detach: Target page, context or browser has been closed'); }) };
  Object.assign(original, { bringToFront: async () => {}, context: () => ({ browser: () => owner, newCDPSession: async () => session }) });
  const waiting = browser.wait(original, 'login', 'tool', detail, context);
  await browser.open({ toolUseId: 'tool', transferId: 'display' });
  const { page: window } = pageFixture();
  Object.assign(window, { mainFrame: () => ({ url: () => 'https://identity.example/' }), close: async () => {},
    context: () => ({ newCDPSession: async () => { throw new Error(message); } }) });
  const opened = browser.opened(window, original, context);
  if (thrown) await expect(opened).rejects.toThrow(thrown);
  else await expect(opened).resolves.toBeUndefined();
  // The session of a page that closed meanwhile has ended with it.
  await expect(browser.close({ toolUseId: 'tool', transferId: 'display' })).resolves.toEqual({ ok: true });
  expect(session.detach).toHaveBeenCalledOnce();
  decided.resolve({ ok: true });
  await expect(waiting).resolves.toBe(true);
});

it.each(['close', 'disconnected'] as const)('ends the handoff after the %s event', async event => {
  const done = Promise.withResolvers<{ ok: true }>();
  const request = vi.fn(() => done.promise);
  const browser = createBrowserTakeover({ request: request as DaemonChannel['request'] }, new AbortController().signal);
  const { page: originalPage, events, browser: browserEvents } = pageFixture();
  const waiting = browser.wait(originalPage, 'login', 'tool', detail, context);
  if (event === 'close') events.emit(event);
  else browserEvents.emit(event);
  await expect(waiting).rejects.toThrow(event === 'close' ? 'The browser page closed' : 'The browser disconnected');
  expect(browser.waiting).toBe(false);
  done.resolve({ ok: true });
});

it.each([
  ['the takeover\'s failure when both fail', new Error('The browser disconnected'), new Error('Target.closeTarget: Internal error'), 'The browser disconnected'],
  ['the failure of closing the windows after a takeover that ended', undefined, new Error('Target.closeTarget: Internal error'), 'Internal error'],
] as const)('closes the takeover\'s windows after it ends and throws %s', async (_case, takeover, closing, thrown) => {
  const closed = vi.fn(async () => { throw closing; });
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await expect(closingTakeoverWindows(takeover ? Promise.reject(takeover) : Promise.resolve(true), closed, 'TARGET-1')).rejects.toThrow(thrown);
    expect(closed).toHaveBeenCalledOnce();
    // A closing failure the takeover's own failure hides leaves one line naming the page and the error.
    expect(logged.mock.calls).toEqual(takeover ? [['[browser] Closing the windows of a takeover failed', 'TARGET-1', closing.message]] : []);
  } finally { logged.mockRestore(); }
});

it('closes the takeover\'s windows after it ends and returns the person\'s answer', async () => {
  const closed = vi.fn(async () => {});
  await expect(closingTakeoverWindows(Promise.resolve(false), closed, 'TARGET-1')).resolves.toBe(false);
  expect(closed).toHaveBeenCalledOnce();
});
