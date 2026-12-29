import { EventEmitter } from 'node:events';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'esbuild';
import { chromium, errors, type Browser, type Page } from 'playwright-core';
import { RpcErrorCode } from '@abu/protocol';
import { Screencast } from '../../daemon/screencast';
import { testDir } from '../../testing/fixtures';
import { inspectBrowserWait, screenContext } from './browserWait';
import { createNodeBrowserPage, type NodeBrowserPage } from './nodeBrowserPage';
import { NOT_SENT, NOT_SENT_UNANSWERED, PageChangedDuringObservation, SENT_UNANSWERED } from './nodeBrowserWorld';
import { createBrowserPermissionConfig } from '@/core/permissions/browserPermissionConfig';
import type { DaemonChannel } from '../daemonChannel';
import { createNodeBrowserHost } from './nodeBrowserHost';
import { createNodeBrowserOperation } from './nodeBrowserOperation';
import { createBrowserTakeover } from './browserTakeover';
import { createEnvFiles } from './envFiles';
import { CDP_COMMAND_TIMEOUT_MS } from './cdpLimit';

describe('browser actions during a history lookup and dialog shutdown', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  async function fixture(mode: 'changed' | 'timeout' | 'stable' | 'failure' | 'sameUrl' | 'opening' | 'beforeSend'
    | 'loadedBeforeSend' | 'secondRead' | 'lateRead' | 'noEntry' | 'slowCommand' | 'restore' | 'sameDocument' | 'noCommit'
    | 'openingAborted' | 'beforeunloadRejected' | 'popstatePushState') {
    vi.useFakeTimers({ now: 0 });
    vi.stubGlobal('__NODE_BROWSER_CONTENT_SOURCE__', '');
    const origin = 'https://page.test';
    const frame = { id: 'top', loaderId: 'first', securityOrigin: origin, url: origin + '/one' };
    const navigate = vi.fn<(entryId: number | 'reload') => void>();
    const observingCommit = vi.fn();
    let reached: number | undefined;
    let pushedEntries: Array<{ id: number; url: string }> | undefined;
    const pendingRequest = {
      isNavigationRequest: () => true,
      frame: () => frame,
      redirectedFrom: () => null,
      failure: () => ({ errorText: 'net::ERR_ABORTED' }),
    };
    const committed = Promise.withResolvers<void>();
    const domReady = Promise.withResolvers<void>();
    const waitForNavigation = vi.fn(async ({ waitUntil, timeout }: { waitUntil: string; timeout: number }) => {
      if (mode === 'noCommit') setTimeout(() => committed.reject(new errors.TimeoutError('Timeout exceeded')), timeout);
      await committed.promise;
      if (waitUntil === 'domcontentloaded') await domReady.promise;
    });
    let lookups = 0;
    const delayed = Promise.withResolvers<void>();
    async function history() {
      if (pushedEntries) return { currentIndex: pushedEntries.length - 1, entries: pushedEntries };
      if (reached !== undefined) return { currentIndex: 0, entries: [{ id: reached, url: frame.url }] };
      if (approved) {
        lookups++;
        if (mode === 'failure') throw lookupError;
        if (mode === 'timeout') await delayed.promise;
        if (mode === 'changed' || mode === 'sameUrl' || (lookups === 2 && mode === 'secondRead')) {
          if (mode === 'changed') frame.url = origin + '/two';
          replaceDocument();
        }
        if (lookups === 2 && mode === 'lateRead') await delayed.promise;
      }
      if (mode === 'noEntry') return { currentIndex: 0, entries: [{ id: 2, url: frame.url }] };
      return { currentIndex: 1, entries: [{ id: 41, url: origin + '/zero' }, { id: 2, url: frame.url }, { id: 93, url: origin + '/three' }] };
    }
    // Playwright's Chromium delegate looks up the destination inside the timed operation.
    async function go(offset: number) {
      const work = history().then(({ entries, currentIndex }) => {
        const entry = entries[currentIndex + offset];
        if (entry) navigate(entry.id);
      });
      await Promise.race([work, new Promise<void>(resolve => setTimeout(resolve, 30_000))]);
    }
    const lookupError = new Error('History lookup failed');
    const page = Object.assign(new EventEmitter(), {
      mainFrame: () => frame, frames: () => [frame], isClosed: () => false, url: () => frame.url,
      goBack: () => go(-1), goForward: () => go(1), reload: async () => navigate('reload'), waitForNavigation,
    });
    let approved = false;
    let isolated = 10;
    const events = new EventEmitter();
    function replaceDocument() {
      frame.loaderId = 'second';
      events.emit('Page.frameNavigated', { frame: { ...frame } });
      events.emit('Page.frameStoppedLoading', { frameId: frame.id });
    }
    const session = Object.assign(events, {
      async detach() {},
      async send(method: string, params: Record<string, unknown> = {}) {
        if (method === 'Target.getTargetInfo') {
          if (mode === 'noEntry' && approved && lookups) await delayed.promise;
          return { targetInfo: { targetId: frame.id, type: 'page', browserContextId: 'context', title: 'One' } };
        }
        if (method === 'Page.getNavigationHistory') return history();
        if (method === 'Page.navigateToHistoryEntry') {
          if (page.listenerCount('framenavigated')) observingCommit();
          navigate(Number(params.entryId));
          if (mode === 'noCommit') return {};
          if (mode === 'beforeunloadRejected') {
            queueMicrotask(() => {
              events.emit('Page.javascriptDialogOpening', { frameId: frame.id, type: 'beforeunload', message: '' });
              context.emit('dialog', {
                page: () => page,
                type: () => 'beforeunload',
                message: () => '',
                defaultValue: () => '',
                async accept() {
                  events.emit('Page.javascriptDialogClosed', { frameId: frame.id, result: true });
                },
                async dismiss() {
                  events.emit('Page.javascriptDialogClosed', { frameId: frame.id, result: false });
                  events.emit('Page.frameStoppedLoading', { frameId: frame.id });
                },
              });
            });
            return {};
          }
          if (mode === 'openingAborted') {
            page.emit('requestfailed', pendingRequest);
          }
          const url = origin + (params.entryId === 41 ? '/zero' : '/three');
          const same = mode === 'sameDocument' || mode === 'popstatePushState';
          events.emit('Page.frameStartedNavigating', {
            frameId: frame.id, url, navigationType: same ? 'historySameDocument' : 'historyDifferentDocument',
          });
          frame.url = url;
          reached = Number(params.entryId);
          if (same) {
            events.emit('Page.navigatedWithinDocument', { frameId: frame.id, url, navigationType: 'other' });
            page.emit('framenavigated', frame);
            if (mode === 'popstatePushState') {
              const redirectedUrl = url + '-canonical';
              frame.url = redirectedUrl;
              reached = 105;
              pushedEntries = [{ id: Number(params.entryId), url }, { id: 105, url: redirectedUrl }];
              events.emit('Page.navigatedWithinDocument', { frameId: frame.id, url: redirectedUrl, navigationType: 'historyApi' });
              page.emit('framenavigated', frame);
            }
          } else {
            frame.loaderId = 'destination';
            events.emit('Page.frameNavigated', { frame: { ...frame }, type: mode === 'restore' ? 'BackForwardCacheRestore' : 'Navigation' });
            if (mode !== 'restore') {
              events.emit('Page.domContentEventFired', {});
              domReady.resolve();
            }
            page.emit('framenavigated', frame);
          }
          committed.resolve();
          events.emit('Page.frameStoppedLoading', { frameId: frame.id });
          if (mode === 'slowCommand') await delayed.promise;
          return {};
        }
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { ...frame } } };
        if (method === 'Storage.getStorageKey') return { storageKey: origin + '/' };
        if (method === 'Runtime.evaluate') return { result: { value: true } };
        if (method === 'Page.createIsolatedWorld') {
          const id = ++isolated;
          events.emit('Runtime.executionContextCreated', { context: { id, uniqueId: 'iso-' + id, name: params.worldName, auxData: { frameId: frame.id, isDefault: false } } });
          return { executionContextId: id };
        }
        if (method === 'Runtime.callFunctionOn') return { result: { objectId: 'document' } };
        if (method === 'DOM.describeNode') return { node: { backendNodeId: 1, nodeName: '#document', localName: '' } };
        if (['Runtime.releaseObject', 'Runtime.enable', 'Page.enable', 'Target.setDiscoverTargets', 'Fetch.enable',
          'Browser.setDownloadBehavior', 'Emulation.setScriptExecutionDisabled'].includes(method)) return {};
        throw new Error('Unexpected CDP ' + method);
      },
    });
    const context = Object.assign(new EventEmitter(), {
      async newPage() { return page; }, pages: () => [page], async newCDPSession() { return session; }, async close() {},
    });
    const connected = Object.assign(new EventEmitter(), {
      async newContext() { return context; }, isConnected: () => true, async newBrowserCDPSession() { return session; }, async close() {},
    });
    vi.spyOn(chromium, 'connectOverCDP').mockResolvedValue(connected as unknown as Browser);
    const daemon = { async request(method: string, params: Record<string, unknown>) {
      if (method === 'env.file') return { ok: true };
      if (method === 'browser.login.load') return {};
      if (method === 'approvals.lookup') return String(params.toolUseId).includes(':') ? { decision: 'allow' } : null;
      throw new Error('Unexpected method ' + method);
    } } as Pick<DaemonChannel, 'request'>;
    const signal = new AbortController().signal;
    const config = createBrowserPermissionConfig();
    config.defaults.browse = 'allow';
    const options = { environmentId: 'env', conversationId: 'conversation', runId: 'run', signal, daemon, notifyFailure(error: unknown) { throw error; } };
    const host = await createNodeBrowserHost({ ...options, mode: () => 'standard', ceiling: null, config: () => config,
      env: createEnvFiles(daemon), takeover: createBrowserTakeover(daemon, signal) });
    async function execute(action: string, withUrl = false) {
      try {
        const toolName = 'abu-browser__get_tabs';
        await host.backend.send('get_tabs', { ownerId: 'conversation', runId: 'run', framesForTabId: 1 }, undefined, {
          approvedConfig: config, approved: true, authorization: { unattended: true }, input: {}, signal,
          operation: createNodeBrowserOperation({ identity: { actionId: 'init', environmentId: 'env' }, toolName, reportMetadata() {} }),
          uploadBytes: new Map(), toolUseId: 'init', toolName,
        });
        config.defaults.browse = mode === 'loadedBeforeSend' ? 'allow' : 'ask';
        const input = { tabId: 1, action, ...(withUrl ? { url: frame.url } : {}) };
        if (mode === 'sameUrl' || mode === 'opening' || mode === 'beforeSend') {
          events.emit('Page.frameStartedNavigating', { frameId: frame.id, url: frame.url, navigationType: 'reload' });
        }
        if (mode === 'openingAborted') {
          events.emit('Page.frameStartedNavigating', { frameId: frame.id, url: origin + '/pending', navigationType: 'link' });
          page.emit('request', pendingRequest);
        }
        const authorized = await host.authorize('abu-browser__navigate', input, { toolCallId: 'tool' }, input);
        if (typeof authorized === 'string') throw new Error(authorized);
        if (mode === 'beforeSend' || mode === 'loadedBeforeSend') replaceDocument();
        approved = true;
        const operation = createNodeBrowserOperation({ identity: authorized.browserOperation,
          toolName: 'abu-browser__navigate', reportMetadata: authorized.report });
        return await host.backend.send('navigate', { ...input, ownerId: 'conversation', runId: 'run' }, undefined, {
          ...authorized, authorization: authorized.browserAuthorization, operation, signal, input,
          toolName: 'abu-browser__navigate', toolUseId: 'tool',
        });
      } finally {
        await host.close();
      }
    }
    function dismiss(message: string) {
      context.emit('dialog', { page: () => page, type: () => 'alert', message: () => 'sample', defaultValue: () => '',
        async dismiss() { throw new Error(message); } });
      return host.close();
    }
    return { host, signal, config, navigate, execute, dismiss, lookupError, observingCommit, waitForNavigation, resume: delayed.resolve, lookups: () => lookups };
  }

  describe.each(['beforeSend', 'loadedBeforeSend'] as const)('same URL replacement %s', mode => {
    it.each(['back', 'forward', 'reload'])('checks the original document for %s with a redundant URL', async action => {
      const f = await fixture(mode);
      const result = await f.execute(action, true);
      expect(f.navigate).not.toHaveBeenCalled();
      expect(result).toEqual({ success: false, error: NOT_SENT });
    });
  });

  it.each([['back', 41], ['forward', 93]] as const)('uses the checked entry for %s with one lookup before dispatch', async (action, id) => {
    const f = await fixture('secondRead');
    await expect(f.execute(action)).resolves.toMatchObject({ success: true });
    expect(f.lookups()).toBe(1);
    expect(f.navigate).toHaveBeenCalledExactlyOnceWith(id);
    expect(f.observingCommit).toHaveBeenCalledBefore(f.navigate);
    expect(f.waitForNavigation).not.toHaveBeenCalled();
  });

  describe.each(['restore', 'sameDocument'] as const)('history %s', mode => {
    it.each([['back', 41, '/zero'], ['forward', 93, '/three']] as const)('finishes %s without a new DOMContentLoaded', async (action, id, path) => {
      const f = await fixture(mode);
      const finished = vi.fn();
      const result = f.execute(action).then(finished);
      await vi.advanceTimersByTimeAsync(0);
      expect(f.navigate).toHaveBeenCalledExactlyOnceWith(id);
      expect(f.lookups()).toBe(1);
      expect(finished).toHaveBeenCalledWith(expect.objectContaining({
        success: true, data: expect.objectContaining({ url: 'https://page.test' + path }),
      }));
      await result;
    });
  });

  it.each(['back', 'forward'])('cannot issue %s after a late history reply', async action => {
    const f = await fixture('lateRead');
    const result = f.execute(action);
    await vi.advanceTimersByTimeAsync(30_001);
    await result;
    const issued = f.navigate.mock.calls.length;
    f.resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.navigate).toHaveBeenCalledTimes(issued);
    expect(issued).toBe(1);
  });

  it.each(['back', 'forward'])('does not mark %s sent if history ends and the title query times out', async action => {
    const f = await fixture('noEntry');
    const [result] = await Promise.all([f.execute(action), vi.advanceTimersByTimeAsync(CDP_COMMAND_TIMEOUT_MS + 1)]);
    expect(result).toEqual({ success: false, error: NOT_SENT_UNANSWERED });
    expect(f.navigate).not.toHaveBeenCalled();
    expect(f.waitForNavigation).not.toHaveBeenCalled();
  });

  it('reports the unanswered history command as sent and never issues another command', async () => {
    const f = await fixture('slowCommand');
    const [result] = await Promise.all([f.execute('forward'), vi.advanceTimersByTimeAsync(CDP_COMMAND_TIMEOUT_MS + 1)]);
    expect(result).toEqual({ success: false, error: SENT_UNANSWERED });
    f.resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.navigate).toHaveBeenCalledExactlyOnceWith(93);
  });

  it('reports a history command acknowledged without a commit as sent and unanswered', async () => {
    const f = await fixture('noCommit');
    const outcome = expect(f.execute('back')).resolves.toEqual({ success: false, error: SENT_UNANSWERED });
    await Promise.all([outcome, vi.advanceTimersByTimeAsync(30_000)]);
    expect(f.navigate).toHaveBeenCalledExactlyOnceWith(41);
  });

  describe.each(['changed', 'timeout', 'sameUrl', 'beforeSend'] as const)('history %s', mode => {
    it.each(['back', 'forward', 'reload'])('reports %s as unsent', async action => {
      const f = await fixture(mode);
      const [result] = await Promise.all([f.execute(action), vi.advanceTimersByTimeAsync(CDP_COMMAND_TIMEOUT_MS + 1)]);
      f.resume();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.navigate).not.toHaveBeenCalled();
      expect(result).toEqual({ success: false, error: mode === 'timeout' ? NOT_SENT_UNANSWERED : NOT_SENT });
    });
  });

  it('allows history navigation while the same document is still opening', async () => {
    const f = await fixture('opening');
    await expect(f.execute('back')).resolves.toMatchObject({ success: true });
    expect(f.navigate).toHaveBeenCalledOnce();
  });

  it('completes history navigation when an older pending navigation request aborts with net::ERR_ABORTED', async () => {
    const f = await fixture('openingAborted');
    await expect(f.execute('back')).resolves.toEqual({
      success: true,
      data: { tabId: 1, url: 'https://page.test/zero', title: 'One' },
    });
    expect(f.navigate).toHaveBeenCalledExactlyOnceWith(41);
  });

  it('reports actual destination URL when popstate pushes a new history entry after commit', async () => {
    const f = await fixture('popstatePushState');
    const finished = vi.fn();
    const pending = f.execute('back').then(finished);
    await vi.advanceTimersByTimeAsync(0);
    expect(finished).toHaveBeenCalledWith({
      success: true,
      data: {
        tabId: 1,
        url: 'https://page.test/zero-canonical',
        title: 'One',
        navigation: 'The history entry committed and the page navigated to https://page.test/zero-canonical.',
      },
    });
    await pending;
  });

  it('ends immediately and releases the tab when beforeunload cancels history navigation', async () => {
    const f = await fixture('beforeunloadRejected');
    try {
      await f.host.backend.send('get_tabs', { ownerId: 'conversation', runId: 'run', framesForTabId: 1 }, undefined, {
        approvedConfig: f.config, approved: true, authorization: { unattended: true }, input: {}, signal: f.signal,
        operation: createNodeBrowserOperation({ identity: { actionId: 'init', environmentId: 'env' }, toolName: 'abu-browser__get_tabs', reportMetadata() {} }),
        uploadBytes: new Map(), toolUseId: 'init', toolName: 'abu-browser__get_tabs',
      });
      const navInput = { tabId: 1, action: 'back' };
      const navCall = await f.host.authorize('abu-browser__navigate', navInput, { toolCallId: 'nav-call' }, navInput);
      if (typeof navCall === 'string') throw new Error(navCall);
      const navOp = createNodeBrowserOperation({ identity: navCall.browserOperation, toolName: 'abu-browser__navigate', reportMetadata: navCall.report });
      const navResult = f.host.backend.send('navigate', { ...navInput, ownerId: 'conversation', runId: 'run' }, undefined, {
        ...navCall, authorization: navCall.browserAuthorization, operation: navOp, signal: f.signal,
        input: navInput, toolName: 'abu-browser__navigate', toolUseId: 'nav-call',
      });
      await navOp.waiting;
      const dialogInput = { tabId: 1, action: 'dismiss' };
      const dialogCall = await f.host.authorize('abu-browser__handle_dialog', dialogInput, { toolCallId: 'dlg-call' }, dialogInput);
      if (typeof dialogCall === 'string') throw new Error(dialogCall);
      const dialogOp = createNodeBrowserOperation({ identity: dialogCall.browserOperation, toolName: 'abu-browser__handle_dialog', reportMetadata: dialogCall.report });
      const dialogResult = await f.host.backend.send('handle_dialog', { ...dialogInput, ownerId: 'conversation', runId: 'run' }, undefined, {
        ...dialogCall, authorization: dialogCall.browserAuthorization, operation: dialogOp, signal: f.signal,
        input: dialogInput, toolName: 'abu-browser__handle_dialog', toolUseId: 'dlg-call',
      });
      expect(dialogResult).toMatchObject({ success: true, data: { tabId: 1, handled: true, action: 'dismiss' } });
      const navSettled = vi.fn();
      void navResult.then(navSettled);
      await vi.advanceTimersByTimeAsync(0);
      expect(navSettled).toHaveBeenCalledWith({ success: false, error: 'The navigation was cancelled by the page.' });
      expect(vi.getMockedSystemTime()?.getTime()).toBe(0);
      const reloadInput = { tabId: 1, action: 'reload' };
      const reloadCall = await f.host.authorize('abu-browser__navigate', reloadInput, { toolCallId: 'reload-call' }, reloadInput);
      if (typeof reloadCall === 'string') throw new Error(reloadCall);
      const reloadOp = createNodeBrowserOperation({ identity: reloadCall.browserOperation, toolName: 'abu-browser__navigate', reportMetadata: reloadCall.report });
      await expect(f.host.backend.send('navigate', { ...reloadInput, ownerId: 'conversation', runId: 'run' }, undefined, {
        ...reloadCall, authorization: reloadCall.browserAuthorization, operation: reloadOp, signal: f.signal,
        input: reloadInput, toolName: 'abu-browser__navigate', toolUseId: 'reload-call',
      })).resolves.toMatchObject({ success: true, data: { tabId: 1, url: 'https://page.test/one' } });
    } finally {
      await f.host.close();
    }
  });

  it('preserves the cause of a failed history query', async () => {
    const f = await fixture('failure');
    await expect(f.execute('back')).rejects.toMatchObject({ cause: f.lookupError });
    expect(f.navigate).not.toHaveBeenCalled();
  });

  it.each(['Cannot dismiss dialog which is already handled!', 'Protocol error (Page.handleJavaScriptDialog): No dialog is showing'])('accepts %s', async message => {
    const f = await fixture('stable');
    await Promise.all([expect(f.dismiss(message)).resolves.toBeUndefined(), vi.advanceTimersByTimeAsync(3000)]);
  });

  it.each(['Route is already handled!', 'Unexpected failure'])('propagates %s', async message => {
    const f = await fixture('stable');
    await Promise.all([expect(f.dismiss(message)).rejects.toMatchObject({
      message: 'Open browser dialogs could not be closed', errors: [new Error(message)],
    }), vi.advanceTimersByTimeAsync(3000)]);
  });
});

let browser: Browser | undefined;
let dir: ReturnType<typeof testDir> | undefined;
afterEach(async () => { await browser?.close(); browser = undefined; dir?.remove(); dir = undefined; });

/** A page at `url` whose every request is answered with `body`, in a browser that writes dates and times as en-US does. */
async function open(url: string, body: string, source = '') {
  dir = testDir();
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, artifactsDir: dir.path });
  const page = await (await browser.newContext({ locale: 'en-US' })).newPage();
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body }));
  await page.goto(url);
  let sequence = 0;
  const resource = await createNodeBrowserPage({ page, context: page.context(), source, reserveReferences: () => ++sequence,
    assertActive() {}, notifyFailure(error) { throw error; } });
  return { page, resource };
}

it('reaches the selected Chromium entry when two history states share the same URL', async () => {
  const { page, resource } = await open('https://history.example/first', '<title>First</title>');
  try {
    await page.evaluate(() => history.replaceState('first', '', location.href));
    const first = await resource.session.send('Page.getNavigationHistory');
    const target = first.entries[first.currentIndex];
    await page.evaluate(() => history.pushState('second', '', location.href));
    const second = await resource.session.send('Page.getNavigationHistory');
    expect(second.entries[second.currentIndex].id).not.toBe(target.id);
    expect(second.entries[second.currentIndex].url).toBe(target.url);
    const sent = vi.fn();
    await resource.navigateToHistoryEntry(target.id, new AbortController().signal, sent);
    expect(sent).toHaveBeenCalledOnce();
    const reached = await resource.session.send('Page.getNavigationHistory');
    expect(reached.entries[reached.currentIndex].id).toBe(target.id);
    expect(await page.evaluate(() => history.state)).toBe('first');
  } finally { resource.dispose(); }
});

it('ignores net::ERR_ABORTED from an in-flight Chromium navigation cancelled by a history traversal', async () => {
  const { page, resource } = await open('https://history.example/a', '<title>A</title>');
  const releaseSlow = Promise.withResolvers<void>();
  try {
    await page.goto('https://history.example/b');
    const history = await resource.session.send('Page.getNavigationHistory');
    const entryA = history.entries.find(entry => entry.url === 'https://history.example/a')!;
    await page.unroute('**/*');
    await page.route('**/*', async route => {
      if (route.request().url().endsWith('/slow-c')) {
        await releaseSlow.promise;
        if (!page.isClosed()) await route.abort();
        return;
      }
      await route.fulfill({ contentType: 'text/html', body: '<title>Restored</title>' });
    });
    const started = new Promise<void>(resolve => {
      page.once('request', request => { if (request.url().endsWith('/slow-c')) resolve(); });
    });
    void page.evaluate(() => { location.href = 'https://history.example/slow-c'; });
    await started;
    const outcome = await resource.navigateToHistoryEntry(entryA.id, new AbortController().signal, vi.fn());
    expect(outcome).toEqual({ redirected: false, url: 'https://history.example/a' });
    expect(page.url()).toBe('https://history.example/a');
  } finally {
    releaseSlow.resolve();
    resource.dispose();
  }
});

it('ends Chromium history navigation immediately when the page rejects beforeunload', async () => {
  const { page, resource } = await open('https://history.example/a', '<title>A</title>');
  try {
    await page.goto('https://history.example/b');
    await page.evaluate(() => {
      const button = document.createElement('button');
      button.id = 'touch';
      button.textContent = 'Touch';
      document.body.append(button);
      window.addEventListener('beforeunload', event => {
        event.preventDefault();
        event.returnValue = '';
      });
    });
    await page.click('#touch');
    const history = await resource.session.send('Page.getNavigationHistory');
    const entryA = history.entries.find(entry => entry.url === 'https://history.example/a')!;
    // Like the host, answer through a dialog listener: without one Playwright accepts beforeunload itself.
    page.once('dialog', dialog => { void dialog.dismiss(); });
    await expect(resource.navigateToHistoryEntry(entryA.id, new AbortController().signal, vi.fn()))
      .rejects.toThrow('The navigation was cancelled by the page.');
    expect(page.url()).toBe('https://history.example/b');
  } finally { resource.dispose(); }
});

it('completes Chromium history navigation with the new entry when popstate calls pushState', async () => {
  const { page, resource } = await open('https://history.example/step-1', '<title>Steps</title>');
  try {
    const first = await resource.session.send('Page.getNavigationHistory');
    const target = first.entries[first.currentIndex];
    await page.evaluate(() => {
      history.pushState({ step: 2 }, '', '/step-2');
      window.addEventListener('popstate', () => {
        history.pushState({ step: 'canonical' }, '', '/step-1-canonical');
      }, { once: true });
    });
    const outcome = await resource.navigateToHistoryEntry(target.id, new AbortController().signal, vi.fn());
    // Chromium commits the entry before the page's popstate handler runs, so the entry itself may be read first.
    expect([{ redirected: false, url: 'https://history.example/step-1' },
      { redirected: true, url: 'https://history.example/step-1-canonical' }]).toContainEqual(outcome);
    await expect.poll(() => page.url()).toBe('https://history.example/step-1-canonical');
  } finally { resource.dispose(); }
});

describe('cloud browser input in Chromium', () => {
  let source: string;
  beforeAll(async () => {
    const bundle = await build({ entryPoints: ['abu-chrome-extension/src/content/index.ts'], bundle: true,
      format: 'iife', write: false, target: 'chrome120' });
    source = bundle.outputFiles[0].text;
  });

  it.each([
    ['click', '<button id="target">Submit</button>', 'mousedown', 'pointerup,mouseup,click'],
    ['fill', '<input id="target">', 'input', 'change,blur'],
    ['upload_file', '<input type="file" id="target">', 'input', 'change'],
    ['select', '<select id="target"><option>Value</option></select>', 'focus', 'input,change'],
    ['select', '<button id="target" role="combobox" aria-controls="list">Choose</button><div id="list"></div>', 'click', 'option'],
  ])('sends no further input after a timeout during %s on %s', async (action, html, event, later) => {
    const { page, resource } = await open('https://input.example/', html + `<script>
      const target = document.getElementById('target');
      for (const name of '${later}'.split(',')) target.addEventListener(name, () => document.title += ',' + name);
      target.addEventListener('${event}', () => {
        document.title = '${event}';
        const list = document.getElementById('list');
        if (list) {
          list.innerHTML = '<div role="option">Value</div>';
          list.firstElementChild.onclick = () => document.title += ',option';
        }
        if (confirm('hold input')) document.title += ',accepted';
      });
    </script>`, source);
    resource.dispose();
    const context = page.context();
    const connected = context.browser()!;
    vi.spyOn(chromium, 'connectOverCDP').mockResolvedValueOnce(connected);
    vi.spyOn(connected, 'newContext').mockResolvedValueOnce(context);
    vi.spyOn(context, 'newPage').mockResolvedValueOnce(page);
    vi.stubGlobal('__NODE_BROWSER_CONTENT_SOURCE__', source);
    const daemon = { async request(method: string) {
      if (method === 'env.file') return { ok: true };
      throw new Error('Unexpected method ' + method);
    } } as Pick<DaemonChannel, 'request'>;
    const config = createBrowserPermissionConfig();
    const signal = new AbortController().signal;
    const host = await createNodeBrowserHost({ environmentId: 'env', conversationId: 'conversation', runId: 'run',
      mode: () => 'standard', ceiling: null, signal, config: () => config, daemon, env: createEnvFiles(daemon),
      takeover: createBrowserTakeover(daemon, signal), notifyFailure(error) { throw error; } });
    try {
      const toolName = 'abu-browser__' + action;
      const operation = createNodeBrowserOperation({ identity: { actionId: 'action', environmentId: 'env' }, toolName, reportMetadata() {} });
      const expectedOrigin = 'https://input.example';
      const file = { path: '/workspace/data.txt', name: 'data.txt', size: 1, mtimeMs: 0 };
      const input = { tabId: 1, locator: { css: '#target' }, value: 'Value' };
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const pending = host.backend.send(action, { ...input, ownerId: 'conversation', runId: 'run', expectedOrigin }, undefined, {
        approvedConfig: config, approved: true, authorization: { unattended: true, expectedOrigin, approvedUploadFiles: [file] },
        input, signal, operation, uploadBytes: new Map([[file.path, Uint8Array.of(120)]]), toolUseId: 'tool', toolName,
      });
      await expect(Promise.race([operation.waiting, pending])).resolves.toMatchObject({ dialog: { type: 'confirm', message: 'hold input' } });
      await vi.advanceTimersByTimeAsync(35_000);
      const result = await pending;
      expect(result).toEqual({ success: false, error: SENT_UNANSWERED });
      await operation.finish(result, false);
      await vi.advanceTimersByTimeAsync(25_000);
      vi.useRealTimers();
      expect(await page.title()).toBe(event);
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      await host.close();
    }
  });

  it('keeps a context error thrown after changing the page distinct from a refused command', async () => {
    const { page, resource } = await open('https://input.example/', '<title>Before</title>', source);
    try {
      await resource.frames();
      const error = 'Protocol error (Runtime.evaluate): Cannot find context with specified id';
      const result = resource.resolve().world.evaluateMain(`document.title = 'After'; throw Error(${JSON.stringify(error)})`).result;
      await expect(result).rejects.toThrow('The action was sent');
      await expect(result).rejects.toThrow(error);
      expect(await page.title()).toBe('After');
    } finally { resource.dispose(); }
  });
});

/** Writes `text` into the field the page has focused now, one key press per character. */
async function typeInto(resource: NodeBrowserPage, text: string) {
  const { field } = await screenContext(resource);
  const written: boolean[] = [];
  for (const character of text) {
    written.push(await field!.write({ type: 'keyDown', key: character, code: '', text: character }));
    written.push(await field!.write({ type: 'keyUp', key: character, code: '', text: '' }));
  }
  return written;
}

/**
 * The screen of a page, as the desktop shows it: a frame is confirmed only when the test asks, so input aims at one
 * frame. The page repaints itself, so Chromium keeps sending frames.
 */
async function screenOf(page: Page, resource: NodeBrowserPage) {
  const cast = new Screencast(await page.context().newCDPSession(page), () => screenContext(resource), () => 0,
    error => error instanceof PageChangedDuringObservation, () => resource.navigating(), () => () => {});
  const delivered: { frameId: number; url: string }[] = [];
  let arrived = Promise.withResolvers<void>();
  const display = new AbortController();
  const serving = cast.serve(async bytes => {
    const header = Buffer.from(bytes).subarray(0, Buffer.from(bytes).indexOf(10)).toString();
    delivered.push(JSON.parse(header) as { frameId: number; url: string });
    arrived.resolve();
  }, display.signal);
  let frameId = 0;
  let step = 0;
  return {
    /** Confirms the first frame read after this call: the address carries a mark set now, after the page's focus moved. */
    async confirm() {
      const mark = '#step' + ++step;
      await page.evaluate(hash => { history.replaceState(null, '', hash); }, mark);
      for (;;) {
        while (!delivered.length) {
          arrived = Promise.withResolvers<void>();
          await arrived.promise;
        }
        const frame = delivered.shift()!;
        await cast.input({ kind: 'frameAck', frameId: frame.frameId });
        if (frame.url.endsWith(mark)) {
          frameId = frame.frameId;
          return;
        }
      }
    },
    /** Presses and releases the key that types `character` on the confirmed frame. */
    async press(character: string, key = character, code = /^\d$/.test(character) ? 'Digit' + character : 'Key' + character.toUpperCase()) {
      await cast.input({ kind: 'key', frameId, type: 'keyDown', key, code, text: character });
      await cast.input({ kind: 'key', frameId, type: 'keyUp', key, code });
    },
    /** Presses and releases a key that types nothing. */
    async key(key: string, windowsVirtualKeyCode: number) {
      await cast.input({ kind: 'key', frameId, type: 'rawKeyDown', key, code: key, windowsVirtualKeyCode });
      await cast.input({ kind: 'key', frameId, type: 'keyUp', key, code: key, windowsVirtualKeyCode });
    },
    async close() {
      display.abort();
      await serving;
    },
  };
}

const CLOCK = '<p id="clock"></p><script>setInterval(() => { clock.textContent = String(performance.now()); }, 30);</script>';

it('recognizes visible password fields and verification in a child document', async () => {
  const url = 'https://shop.example/order';
  const idp = 'https://identity.example/login';
  dir = testDir();
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, artifactsDir: dir.path });
  const page = await browser.newPage();
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html',
    body: route.request().url() === url ? '<iframe src="' + idp + '"></iframe>' : '<input type=password hidden>' }));
  await page.goto(url);
  let sequence = 0;
  const resource = await createNodeBrowserPage({ page, context: page.context(), source: '', reserveReferences: () => ++sequence,
    assertActive() {}, notifyFailure(error) { throw error; } });
  try {
    expect(await inspectBrowserWait(resource)).toBeNull();
    const field = page.frameLocator('iframe').locator('input');
    await field.evaluate(input => input.removeAttribute('hidden'));
    const child = (await resource.frames()).find(frame => frame.url === idp)!;
    const target = resource.resolve(child.frameId);
    expect(await inspectBrowserWait(resource)).toMatchObject({ kind: 'login', target: { nativeId: target.nativeId, url: idp } });
    await field.focus();
    expect(await screenContext(resource)).toEqual({ url, focusOrigin: 'https://identity.example', field: expect.any(Object) });
    await field.evaluate(input => input.setAttribute('autocomplete', 'one-time-code'));
    expect(await inspectBrowserWait(resource)).toMatchObject({ kind: 'verification' });
    // A payment page is the action's concern (browserPolicy); the page asks the person for no sign-in there.
    await page.frames().find(frame => frame.url() === idp)!.goto('https://billing.example/checkout');
    expect(await inspectBrowserWait(resource)).toBeNull();
  } finally { resource.dispose(); }
});

it('writes into the field the screen showed focused only while it holds the focus, and refuses once it is gone', async () => {
  const url = 'https://portal.example/';
  const embedded = 'https://portal.example/sign-in';
  const signIn = '<form><input id="user" maxlength="5"><button>Go</button></form><div id="notes" contenteditable></div>'
    + '<script>window.events = [];'
    + 'for (const id of ["user", "notes"]) document.getElementById(id).addEventListener("input", event => events.push(id + " " + event.inputType));'
    + 'notes.addEventListener("keydown", event => { if (event.key === "x") event.preventDefault(); });'
    + 'document.querySelector("form").addEventListener("submit", event => { event.preventDefault(); events.push("submit"); });</script>';
  dir = testDir();
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, artifactsDir: dir.path });
  const page = await browser.newPage();
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html',
    body: route.request().url() === url ? '<input id="mine"><iframe src="' + embedded + '"></iframe>' : signIn }));
  await page.goto(url);
  let sequence = 0;
  const resource = await createNodeBrowserPage({ page, context: page.context(), source: '', reserveReferences: () => ++sequence,
    assertActive() {}, notifyFailure(error) { throw error; } });
  const frame = page.frames().find(candidate => candidate.url() === embedded)!;
  const events = () => frame.evaluate(() => (window as unknown as { events: string[] }).events);
  try {
    await frame.locator('#user').focus();
    const user = await screenContext(resource);
    expect(user).toMatchObject({ url, focusOrigin: 'https://portal.example', field: expect.any(Object) });
    // The page moved the focus after the frame was confirmed: nothing is written anywhere.
    await page.locator('#mine').focus();
    expect(await user.field!.write({ type: 'text', text: 'abcdefg' })).toBe(false);
    expect(await frame.locator('#user').inputValue()).toBe('');
    expect(await page.locator('#mine').inputValue()).toBe('');
    await frame.locator('#user').focus();
    expect(await user.field!.write({ type: 'text', text: 'abcdefg' })).toBe(true);
    expect(await frame.locator('#user').inputValue()).toBe('abcde');
    expect(await user.field!.write({ type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r' })).toBe(true);
    expect(await events()).toEqual(['user insertText', 'submit']);

    await frame.locator('#notes').focus();
    const notes = await screenContext(resource);
    expect(await notes.field!.write({ type: 'keyDown', key: 'h', code: 'KeyH', text: 'h' })).toBe(true);
    expect(await notes.field!.write({ type: 'keyDown', key: 'x', code: 'KeyX', text: 'x' })).toBe(true);
    expect(await notes.field!.write({ type: 'char', key: 'i', text: 'i' })).toBe(true);
    expect(await frame.locator('#notes').textContent()).toBe('hi');
    expect(await page.locator('#mine').inputValue()).toBe('');
    await frame.locator('#notes').evaluate(element => element.remove());
    expect(await notes.field!.write({ type: 'text', text: 'lost' })).toBe(false);
    await frame.goto('https://portal.example/next');
    expect(await user.field!.write({ type: 'text', text: 'lost' })).toBe(false);
    expect(await page.locator('#mine').inputValue()).toBe('');
  } finally { resource.dispose(); }
});

it('writes into a field inside a closed shadow root and one inside an open shadow root', async () => {
  const { page, resource } = await open('https://shadow.example/', `<x-closed></x-closed><x-open></x-open><script>
    window.closedInput = document.createElement('input');
    document.querySelector('x-closed').attachShadow({ mode: 'closed' }).append(window.closedInput);
    window.openInput = document.createElement('input');
    document.querySelector('x-open').attachShadow({ mode: 'open' }).append(window.openInput);
  </script>`);
  type Inputs = { closedInput: HTMLInputElement; openInput: HTMLInputElement };
  try {
    for (const name of ['openInput', 'closedInput'] as const) {
      await page.evaluate(field => (window as unknown as Inputs)[field].focus(), name);
      expect(await screenContext(resource)).toMatchObject({ focusOrigin: 'https://shadow.example', field: expect.any(Object) });
      expect(await typeInto(resource, 'abc'), name).toEqual(Array(6).fill(true));
      expect(await page.evaluate(field => (window as unknown as Inputs)[field].value, name)).toBe('abc');
    }
  } finally { resource.dispose(); }
});

it('types at the caret and over the selection in every kind of text field', async () => {
  const fields = [
    { id: 'text', html: '<input id="text" value="ab@x.com">', character: 'Z', value: 'ab@x.com' },
    { id: 'email', html: '<input id="email" type="email" value="ab@x.com">', character: 'Z', value: 'ab@x.com' },
    { id: 'number', html: '<input id="number" type="number" value="25">', character: '7', value: '25' },
    { id: 'password', html: '<input id="password" type="password" value="secret">', character: 'Z', value: 'secret' },
    { id: 'area', html: '<textarea id="area">notes</textarea>', character: 'Z', value: 'notes' },
    { id: 'editable', html: '<div id="editable" contenteditable>notes</div>', character: 'Z', value: 'notes' },
  ];
  const { page, resource } = await open('https://caret.example/', fields.map(field => field.html).join('')
    + '<script>window.inputTypes = []; document.addEventListener("input", event => inputTypes.push(event.inputType));</script>');
  const value = (id: string) => page.locator('#' + id).evaluate(element =>
    element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement ? element.value : element.textContent);
  try {
    for (const field of fields) {
      await page.locator('#' + field.id).focus();
      await page.keyboard.press('Home');
      expect(await typeInto(resource, field.character)).toEqual([true, true]);
      expect(await value(field.id), field.id).toBe(field.character + field.value);
      await page.locator('#' + field.id).selectText();
      expect(await typeInto(resource, field.character)).toEqual([true, true]);
      expect(await value(field.id), field.id).toBe(field.character);
    }
    expect(await page.evaluate(() => (window as unknown as { inputTypes: string[] }).inputTypes))
      .toEqual(Array(fields.length * 2).fill('insertText'));
  } finally { resource.dispose(); }
});

it('writes text as the keyboard does where the page or the field refuses it, and at the end of an editable region with no caret', async () => {
  const { page, resource } = await open('https://field.example/', `
    <input id="blocked"><input id="number" type="number"><input id="full" maxlength="3" value="abc">
    <div id="norange" contenteditable="true">text</div><input id="mover"><input id="other">
    <script>
      window.inputTypes = [];
      document.addEventListener('beforeinput', event => { if (event.isTrusted) inputTypes.push(event.target.id + ' ' + event.inputType); }, true);
      blocked.addEventListener('beforeinput', event => event.preventDefault());
      mover.addEventListener('beforeinput', () => other.focus());
    </script>`);
  const write = async (id: string, text: string) => {
    await page.locator('#' + id).focus();
    const { field } = await screenContext(resource);
    return field!.write({ type: 'keyDown', key: text, code: '', text });
  };
  const value = (id: string) => page.locator('#' + id).evaluate(element =>
    element instanceof HTMLInputElement ? element.value : element.textContent);
  try {
    expect(await write('blocked', 'a')).toBe(true);
    expect(await value('blocked')).toBe('');
    expect(await write('number', 'a')).toBe(true);
    expect(await value('number')).toBe('');
    expect(await write('number', '7')).toBe(true);
    expect(await value('number')).toBe('7');
    expect(await write('full', 'd')).toBe(true);
    expect(await value('full')).toBe('abc');
    await page.locator('#norange').focus();
    await page.evaluate(() => { getSelection()!.removeAllRanges(); });
    const { field } = await screenContext(resource);
    expect(await field!.write({ type: 'keyDown', key: 'a', code: 'KeyA', text: 'a' })).toBe(true);
    expect(await value('norange')).toBe('texta');
    // A page that moves the focus while the character goes in sends it on, as with a keyboard.
    expect(await write('mover', 'a')).toBe(true);
    expect([await value('mover'), await value('other')]).toEqual(['', 'a']);
    // Every character reached the page as the browser's own trusted input.
    expect(await page.evaluate(() => (window as unknown as { inputTypes: string[] }).inputTypes))
      .toEqual(['blocked insertText', 'number insertText', 'number insertText', 'full insertText', 'norange insertText', 'mover insertText']);
  } finally { resource.dispose(); }
});

it('types into the controlled inputs of a React page', async () => {
  const bundle = await build({ bundle: true, write: false, format: 'iife', define: { 'process.env.NODE_ENV': '"production"' },
    stdin: { resolveDir: process.cwd(), loader: 'js', contents: `
      import React, { useState } from 'react';
      import { createRoot } from 'react-dom/client';
      function Form() {
        const [user, setUser] = useState('');
        const [code, setCode] = useState('');
        const [changes, setChanges] = useState(0);
        return React.createElement('form', null,
          React.createElement('input', { id: 'user', value: user, onChange: event => { setUser(event.target.value); setChanges(count => count + 1); } }),
          React.createElement('input', { id: 'code', type: 'password', value: code, onChange: event => setCode(event.target.value.toUpperCase()) }),
          React.createElement('output', { id: 'state' }, JSON.stringify({ user, code, changes })));
      }
      createRoot(document.getElementById('root')).render(React.createElement(Form));
    ` } });
  const { page, resource } = await open('https://react.example/',
    '<div id="root"></div><script>' + bundle.outputFiles[0].text.replaceAll('</script>', '<\\/script>') + '</script>');
  try {
    await page.locator('#user').focus();
    expect(await typeInto(resource, 'shawn')).toEqual(Array(10).fill(true));
    await page.locator('#code').focus();
    expect(await (await screenContext(resource)).field!.write({ type: 'text', text: 'abc123' })).toBe(true);
    expect(JSON.parse((await page.locator('#state').textContent())!)).toEqual({ user: 'shawn', code: 'ABC123', changes: 5 });
    expect(await page.locator('#user').inputValue()).toBe('shawn');
  } finally { resource.dispose(); }
});

it('presses keys on the control the confirmed frame showed focused, and on the page when nothing is focused', async () => {
  const { page, resource } = await open('https://keys.example/', CLOCK + '<input type="checkbox" id="agree">'
    + '<button id="go" onclick="window.clicked = true">Go</button><select id="pick"><option>apple<option>banana</select>'
    + '<input type="date" id="date"><input type="month" id="month"><input type="week" id="week"><input type="time" id="time">'
    + '<input type="datetime-local" id="datetime"><input id="note">'
    + '<script>window.pageKeys = []; document.addEventListener("keydown", event => pageKeys.push(event.target.localName + " " + event.key));</script>');
  const screen = await screenOf(page, resource);
  const pageKeys = () => page.evaluate(() => (window as unknown as { pageKeys: string[] }).pageKeys);
  try {
    await page.locator('#agree').focus();
    await screen.confirm();
    await screen.press(' ', ' ', 'Space');
    expect(await page.locator('#agree').isChecked()).toBe(true);

    await page.locator('#go').focus();
    await screen.confirm();
    await screen.press('\r', 'Enter', 'Enter');
    expect(await page.evaluate(() => (window as unknown as { clicked?: boolean }).clicked)).toBe(true);

    await page.locator('#pick').focus();
    await screen.confirm();
    await screen.press('b');
    expect(await page.locator('#pick').inputValue()).toBe('banana');

    // The arrow key moves on from the month name and from a year, which takes up to six digits.
    for (const [id, typed, value] of [['date', '12112026', '2026-12-11'], ['month', '12>2026', '2026-12'], ['week', '502026', '2026-W50'],
      ['time', '0930a', '09:30'], ['datetime', '12112026>0930a', '2026-12-11T09:30']]) {
      await page.locator('#' + id).focus();
      await screen.confirm();
      for (const character of typed) {
        if (character === '>') await screen.key('ArrowRight', 39);
        else await screen.press(character);
      }
      expect(await page.locator('#' + id).inputValue(), id).toBe(value);
    }

    await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    await screen.confirm();
    await screen.press('j');
    expect((await pageKeys()).at(-1)).toBe('body j');

    // The page moves the focus to a text field after the frame that showed the checkbox focused was confirmed.
    await page.locator('#agree').focus();
    await screen.confirm();
    await page.locator('#note').focus();
    const keys = (await pageKeys()).length;
    await expect(screen.press('a')).rejects.toMatchObject({ code: RpcErrorCode.focusChanged });
    expect(await page.locator('#note').inputValue()).toBe('');
    expect(await page.locator('#agree').isChecked()).toBe(true);
    expect(await pageKeys()).toHaveLength(keys);
  } finally {
    await screen.close();
    resource.dispose();
  }
}, 60_000);

it('keeps showing the sign-in page while its embedded advert navigates every 60 ms', async () => {
  dir = testDir();
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, artifactsDir: dir.path });
  const page = await browser.newPage();
  const url = 'https://shop.example/login';
  // 140 advert documents at one every 60 ms take more than 8 seconds.
  let adverts = 0;
  const enough = Promise.withResolvers<void>();
  await page.route('**/*', route => {
    const requested = route.request().url();
    if (requested !== url && ++adverts === 140) enough.resolve();
    return route.fulfill({ contentType: 'text/html', body: requested === url
      ? '<input type=password autofocus><iframe id=ad src="https://ads.example/slot?0" width=100 height=40></iframe>'
        + '<script>let n = 0; setInterval(() => { document.getElementById("ad").src = "https://ads.example/slot?" + ++n; }, 60);</script>'
      : '<p>advert</p>' });
  });
  await page.goto(url);
  let sequence = 0;
  const resource = await createNodeBrowserPage({ page, context: page.context(), source: '', reserveReferences: () => ++sequence,
    assertActive() {}, notifyFailure(error) { throw error; } });
  // The same wiring as the worker's takeover: every frame event of the page is a new document version.
  let version = 0;
  const changed = () => { version++; };
  page.on('framenavigated', changed);
  page.on('frameattached', changed);
  page.on('framedetached', changed);
  const cast = new Screencast(await page.context().newCDPSession(page), () => screenContext(resource), () => version,
    error => error instanceof PageChangedDuringObservation, () => resource.navigating(), () => () => {});
  const display = new AbortController();
  let typed = 0;
  const refusals: unknown[] = [];
  const inputs: Promise<void>[] = [];
  const serving = cast.serve(async bytes => {
    const header = JSON.parse(Buffer.from(bytes).subarray(0, Buffer.from(bytes).indexOf(10)).toString()) as { frameId: number };
    queueMicrotask(() => {
      inputs.push(cast.input({ kind: 'frameAck', frameId: header.frameId })
        .then(() => cast.input({ kind: 'text', frameId: header.frameId, text: 'a' }))
        .then(() => { typed++; }, (error: unknown) => { refusals.push(error); }));
    });
  }, display.signal);
  try {
    expect(await Promise.race([enough.promise.then(() => 'serving'), serving.then(() => 'ended', (error: Error) => 'ended: ' + error.message)]))
      .toBe('serving');
  } finally {
    display.abort();
    await Promise.allSettled([serving]);
    await Promise.all(inputs);
    resource.dispose();
  }
  await serving;
  expect(typed).toBeGreaterThan(0);
  // Input that arrives after the screen closed is refused as not displayed; the rest only for a moved focus.
  for (const error of refusals) {
    expect(error instanceof Error && ((error as { code?: number }).code === RpcErrorCode.focusChanged
      || error.message === 'The browser is not being displayed'), String(error)).toBe(true);
  }
  expect(await page.locator('input').inputValue()).toBe('a'.repeat(typed));
}, 60_000);

/**
 * The screen of `page` with the takeover's wiring: every frame event of the page is a new document version, and the
 * page reports when its top document navigates. The desktop confirms every frame it is shown.
 */
async function watchedScreen(page: Page, resource: NodeBrowserPage) {
  let version = 0;
  const changed = () => { version++; };
  page.on('framenavigated', changed);
  page.on('frameattached', changed);
  page.on('framedetached', changed);
  const cast = new Screencast(await page.context().newCDPSession(page), () => screenContext(resource), () => version,
    error => error instanceof PageChangedDuringObservation, () => resource.navigating(), () => () => {});
  const shown: { at: number; url: string; version: number }[] = [];
  const display = new AbortController();
  const serving = cast.serve(async bytes => {
    const header = JSON.parse(Buffer.from(bytes).subarray(0, Buffer.from(bytes).indexOf(10)).toString()) as { frameId: number; url: string };
    shown.push({ at: performance.now(), url: header.url, version });
    queueMicrotask(() => { void cast.input({ kind: 'frameAck', frameId: header.frameId }); });
  }, display.signal);
  const outcome = serving.then(() => 'ended', (error: Error) => 'ended: ' + error.message);
  return { shown, version: () => version, outcome, async close() { display.abort(); expect(await outcome).toBe('ended'); } };
}

it.each([
  ['a caret blinking in the focused password field', ''],
  ['no focused field and a spinner shown on submit', 'document.activeElement.blur(); document.body.insertAdjacentHTML("beforeend", '
    + '"<style>@keyframes s { to { transform: rotate(360deg) } }</style><p style=\\"animation: s 1s linear infinite; width: 20px\\">|</p>");'],
])('keeps the screen of a sign-in form submitted to a server that answers after 14 s, with %s, and shows the page it opens', async (_name, onSubmit) => {
  dir = testDir();
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, artifactsDir: dir.path });
  const page = await browser.newPage();
  await page.route('**/*', async route => {
    if (route.request().url().includes('/session')) {
      await delay(14_000);
      await route.fulfill({ contentType: 'text/html', body: '<title>Welcome</title><p>signed in</p>' });
    } else await route.fulfill({ contentType: 'text/html', body: '<title>Sign in</title><form action="/session"><input type="password" name="p" autofocus><button>Sign in</button></form>' });
  });
  await page.goto('https://slow.example/login');
  let sequence = 0;
  const resource = await createNodeBrowserPage({ page, context: page.context(), source: '', reserveReferences: () => ++sequence,
    assertActive() {}, notifyFailure(error) { throw error; } });
  const screen = await watchedScreen(page, resource);
  try {
    await expect.poll(() => screen.shown.length).toBeGreaterThan(0);
    const submittedAt = performance.now();
    await page.evaluate(script => { document.querySelector('form')!.submit(); new Function(script)(); }, onSubmit);
    const opened = 'https://slow.example/session?p=';
    expect(await Promise.race([screen.outcome, expect.poll(() => screen.shown.some(frame => frame.url === opened), { timeout: 25_000 }).toBe(true)
      .then(() => 'shown')])).toBe('shown');
    expect(screen.shown.find(frame => frame.url === opened)!.at - submittedAt).toBeGreaterThan(14_000);
  } finally {
    await screen.close();
    resource.dispose();
  }
}, 60_000);

it('shows within 20 s the picture of a page that changes once while hidden frames come and go for 400 ms, and then holds still', async () => {
  const { page, resource } = await open('https://calm.example/', '<title>Account</title><p id="state">loading</p>');
  const screen = await watchedScreen(page, resource);
  try {
    await expect.poll(() => screen.shown.length).toBeGreaterThan(0);
    await page.evaluate(() => {
      document.getElementById('state')!.textContent = 'ready';
      document.body.style.background = 'yellow';
      const end = performance.now() + 400;
      const turn = () => {
        const frame = document.createElement('iframe');
        frame.hidden = true;
        document.body.append(frame);
        setTimeout(() => frame.remove(), 2);
        if (performance.now() < end) setTimeout(turn, 4);
      };
      turn();
    });
    const changes = Promise.withResolvers<number>();
    let last = -1;
    const still = setInterval(() => { if (screen.version() === last) changes.resolve(last); last = screen.version(); }, 500);
    const final = await changes.promise.finally(() => clearInterval(still));
    expect(final).toBeGreaterThan(10);
    // The screen leaves the first picture for one read after the page changed. A hidden frame that leaves after
    // that picture repaints nothing, so Chromium sends no new picture and the version counted here may move past it.
    expect(await Promise.race([screen.outcome, expect.poll(() => screen.shown.at(-1)!.version, { timeout: 20_000 }).toBeGreaterThan(0)
      .then(() => 'shown')])).toBe('shown');
  } finally {
    await screen.close();
    resource.dispose();
  }
}, 60_000);

it('refuses takeover keys for an earlier confirmed frame after the page navigated to a new document', async () => {
  const { page, resource } = await open('https://keys.example/', CLOCK
    + '<script>window.pageKeys = []; document.addEventListener("keydown", event => pageKeys.push(event.key));</script>');
  const screen = await screenOf(page, resource);
  try {
    await screen.confirm();
    await page.goto('https://other.example/');
    await expect(screen.press('j')).rejects.toMatchObject({ code: RpcErrorCode.focusChanged });
    await expect(screen.key('Escape', 27)).rejects.toMatchObject({ code: RpcErrorCode.focusChanged });
    expect(await page.evaluate(() => (window as unknown as { pageKeys?: string[] }).pageKeys ?? [])).toEqual([]);
  } finally {
    await screen.close();
    resource.dispose();
  }
});
