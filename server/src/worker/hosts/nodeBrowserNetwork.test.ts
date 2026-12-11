import { EventEmitter } from 'node:events';
import type { Browser } from 'playwright-core';
import { describe, expect, it } from 'vitest';
import { createNodeBrowserNetwork } from './nodeBrowserNetwork';

// Stands in for Chromium's browser-level CDP session: Fetch answers fail as they do once the browser has gone.
function browserSession(answer: (method: string) => Promise<unknown>) {
  const session = Object.assign(new EventEmitter(), {
    send(method: string): Promise<unknown> {
      if (method === 'Target.setDiscoverTargets' || method === 'Fetch.enable') return Promise.resolve({});
      return answer(method);
    },
  });
  return session;
}

async function closingNetwork(answer: (method: string) => Promise<unknown>, connected = () => true) {
  const session = browserSession(answer);
  const failures: unknown[] = [];
  const browser = Object.assign(new EventEmitter(), { newBrowserCDPSession: async () => session, isConnected: connected });
  const network = await createNodeBrowserNetwork({
    browser: browser as unknown as Browser,
    browserContextId: 'context', conversationId: 'conversation', runId: 'run',
    permitsDocument: () => true, takeoverOpens: () => false,
    notifyFailure: error => { failures.push(error); },
  });
  return { session, network, failures, browser };
}

/** Whether `closing` has settled once every task queued so far has run. */
async function settledNow(closing: Promise<unknown>): Promise<boolean> {
  let settled = false;
  void closing.then(() => { settled = true; }, () => { settled = true; });
  await flush();
  return settled;
}

const flush = () => new Promise(resolve => setImmediate(resolve));
const paused = { requestId: 'request-1', frameId: 'frame-1', resourceType: 'Document', request: { url: 'https://shop.example/' } };

describe('browser request control while the browser closes', () => {
  it('ends quietly when the browser closes before Chromium answers a request the closing network refused', async () => {
    const { session, network, failures } = await closingNetwork(
      () => Promise.reject(new Error('cdpSession.send: Target page, context or browser has been closed')));
    network.beginClosing();
    session.emit('Fetch.requestPaused', paused);
    await flush();
    // Chromium reports the session's end after the answer to the request has already failed.
    session.emit('close');
    await expect(network.close()).resolves.toBeUndefined();
    expect(failures).toEqual([]);
    expect(network.shutdownErrors).toHaveLength(1);
  });

  it('ends quietly when the browser has disconnected and Chromium has not yet reported the end of the session', async () => {
    let connected = true;
    const { session, network, failures } = await closingNetwork(
      () => Promise.reject(new Error('cdpSession.send: Target page, context or browser has been closed')), () => connected);
    network.beginClosing();
    session.emit('Fetch.requestPaused', paused);
    await flush();
    connected = false;
    await expect(network.close()).resolves.toBeUndefined();
    expect(failures).toEqual([]);
  });

  it('ends without the answer to a refused request that the closed browser never gives', async () => {
    let connected = true;
    const { session, network, failures } = await closingNetwork(() => new Promise(() => {}), () => connected);
    network.beginClosing();
    session.emit('Fetch.requestPaused', paused);
    await flush();
    connected = false;
    const closing = network.close();
    expect(await settledNow(closing)).toBe(true);
    await expect(closing).resolves.toBeUndefined();
    expect(failures).toEqual([]);
  });

  it('waits for an answer while the browser is open, and ends once the browser disconnects', async () => {
    let connected = true;
    const { session, network, browser } = await closingNetwork(() => new Promise(() => {}), () => connected);
    network.beginClosing();
    session.emit('Fetch.requestPaused', paused);
    await flush();
    const closing = network.close();
    expect(await settledNow(closing)).toBe(false);
    connected = false;
    browser.emit('disconnected');
    expect(await settledNow(closing)).toBe(true);
    await expect(closing).resolves.toBeUndefined();
  });

  it('fails the browser when an answer fails while the network closes and the browser is still open', async () => {
    const { session, network } = await closingNetwork(() => Promise.reject(new Error('Fetch.failRequest: Internal error')));
    network.beginClosing();
    session.emit('Fetch.requestPaused', paused);
    await flush();
    await expect(network.close()).rejects.toThrow('Browser request control failed');
  });
});

describe('closing a window the task keeps no tab for', () => {
  it.each([
    ['ends with no page when the window it closes has already gone', 'Protocol error (Target.closeTarget): No target found for targetId', null],
    ['throws when Chromium refuses to close the window for another reason', 'Protocol error (Target.closeTarget): Internal error', 'Internal error'],
  ] as const)('%s', async (_case, refusal, thrown) => {
    const closed: string[] = [];
    const { network } = await closingNetwork(method => {
      closed.push(method);
      return Promise.reject(new Error(refusal));
    });
    // A window no action of the task opened, as a page script opens one by a timer.
    const target = { targetId: 'window-1', type: 'page', url: 'https://shop.example/ad', browserContextId: 'context', openerId: 'tab-1' };
    const page = { session: { send: async () => ({ targetInfo: target }) }, nativeTree: async () => ({ frame: { id: 'window-1' } }) };
    const bound = network.bind(page as unknown as Parameters<typeof network.bind>[0]);
    if (thrown === null) await expect(bound).resolves.toBeNull();
    else await expect(bound).rejects.toThrow(thrown);
    expect(closed).toEqual(['Target.closeTarget']);
  });
});
