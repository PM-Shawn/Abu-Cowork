import { EventEmitter } from 'node:events';
import { chromium, errors, type Browser, type BrowserContext, type CDPSession, type Dialog, type Frame, type Page } from 'playwright-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RpcErrorCode } from '@abu/protocol';
import { confirmDialogSource, createNodeBrowserFrameObservations, createNodeBrowserPage, type NodeBrowserDialogOpening } from './nodeBrowserPage';
import { createNodeBrowserHost, dismissDialogOnce } from './nodeBrowserHost';
import { createNodeBrowserOperation } from './nodeBrowserOperation';
import { createBrowserTakeover } from './browserTakeover';
import { createEnvFiles } from './envFiles';
import { externalInputDigest } from '../externalOps';
import type { DaemonChannel } from '../daemonChannel';
import { Screencast } from '../../daemon/screencast';
import { createBrowserPermissionConfig, emptyBrowserSiteRule } from '@/core/permissions/browserPermissionConfig';
import { inspectBrowserWait, screenContext } from './browserWait';
import { BrowserCommandTimeout, CDP_COMMAND_TIMEOUT_MS } from './cdpLimit';
import { NOT_SENT, NOT_SENT_UNANSWERED, PageChangedDuringObservation, SENT_UNANSWERED } from './nodeBrowserWorld';
import { RuntimeCapabilityFailure } from '@/core/tools/runtimeCapabilityFailure';

describe('top document navigation during approval', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  async function fixture(stage: 'opening' | 'loaded' | 'sameDocument' | 'unchanged' | 'blank' | 'dialog', metadataDelay = 0,
    approving?: (toolUseId: string) => Promise<void>) {
    vi.useFakeTimers({ now: 0 });
    vi.stubGlobal('__NODE_BROWSER_CONTENT_SOURCE__', '');
    const origin = 'https://shop.test';
    const frame = { id: 'top', loaderId: 'original', securityOrigin: origin, url: origin + '/doc-a' };
    if (stage === 'blank') Object.assign(frame, { url: 'about:blank', securityOrigin: 'null' });
    const page = Object.assign(new EventEmitter(), {
      mainFrame: () => frame, frames: () => [frame], isClosed: () => false, url: () => frame.url,
      async goto(url: string) {
        Object.assign(frame, { url, securityOrigin: origin, loaderId: 'signed-in' });
        events.emit('Page.frameNavigated', { frame: { ...frame } });
      },
    });
    const events = new EventEmitter();
    const actions: string[] = [];
    let resumed = Promise.withResolvers<void>();
    const closeDialog = () => {
      events.emit('Page.javascriptDialogClosed', { frameId: frame.id, result: false });
      resumed.resolve();
      resumed = Promise.withResolvers<void>();
    };
    const dismiss = vi.fn(async () => closeDialog());
    const accept = vi.fn(async () => {
      events.emit('Page.javascriptDialogClosed', { frameId: frame.id, result: true });
      resumed.resolve();
    });
    const send = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (metadataDelay && frame.loaderId === 'signed-in' && ['Target.getTargetInfo', 'Page.getNavigationHistory'].includes(method)) {
        await new Promise(resolve => setTimeout(resolve, metadataDelay));
      }
      if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: frame.id, type: 'page', browserContextId: 'context', title: 'Shop' } };
      if (method === 'Page.getNavigationHistory') return { currentIndex: 0, entries: [{ id: 1, url: frame.url }] };
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { ...frame } } };
      if (method === 'Storage.getStorageKey') return { storageKey: origin + '/' };
      if (method === 'Page.createIsolatedWorld') {
        events.emit('Runtime.executionContextCreated', { context: { id: 1, uniqueId: frame.loaderId,
          name: params?.worldName, auxData: { frameId: frame.id, isDefault: false } } });
        return { executionContextId: 1 };
      }
      if (method === 'Runtime.callFunctionOn') return { result: { objectId: 'document' } };
      if (method === 'DOM.describeNode') return { node: { backendNodeId: 1, nodeName: '#document', localName: '' } };
      if (method === 'Runtime.evaluate') {
        if (params?.awaitPromise) actions.push(frame.loaderId);
        if (params?.awaitPromise && stage === 'dialog') {
          events.emit('Page.javascriptDialogOpening', { frameId: frame.id, type: 'confirm', message: 'Continue?' });
          context.emit('dialog', { page: () => page, type: () => 'confirm', message: () => 'Continue?', defaultValue: () => '', dismiss, accept });
          await resumed.promise;
        }
        return { result: { value: true } };
      }
      if (['Page.enable', 'Runtime.enable', 'Runtime.releaseObject', 'Target.setDiscoverTargets',
        'Fetch.enable', 'Browser.setDownloadBehavior', 'Emulation.setScriptExecutionDisabled'].includes(method)) return {};
      throw new Error(method);
    });
    const session = Object.assign(events, { send, async detach() {} });
    const context = Object.assign(new EventEmitter(), {
      newPage: vi.fn(async () => page), pages: () => [page], newCDPSession: vi.fn(async () => session), async close() {},
    });
    const browser = Object.assign(new EventEmitter(), {
      async newContext() { return context; }, isConnected: () => true, async newBrowserCDPSession() { return session; }, async close() {},
    });
    vi.spyOn(chromium, 'connectOverCDP').mockResolvedValue(browser as unknown as Browser);
    function navigate(loaded: boolean) {
      const url = origin + '/admin-settings';
      events.emit('Page.frameStartedNavigating', { frameId: frame.id, url, navigationType: 'differentDocument' });
      if (!loaded) return;
      frame.loaderId = 'replacement';
      frame.url = url;
      events.emit('Page.frameNavigated', { frame: { ...frame } });
      events.emit('Page.frameStoppedLoading', { frameId: frame.id });
    }
    const daemon = { async request(method: string, params: { toolUseId: string }) {
      if (method === 'env.file') return { ok: true };
      if (method === 'browser.login.load') return { site: 'shop.test' };
      if (method !== 'approvals.lookup') throw new Error(method);
      if (params.toolUseId === 'tool') return null;
      if (approving) await approving(params.toolUseId);
      if (stage === 'sameDocument') {
        frame.url += '#section';
        events.emit('Page.frameStartedNavigating', { frameId: frame.id, url: frame.url, navigationType: 'sameDocument' });
        events.emit('Page.navigatedWithinDocument', { frameId: frame.id, url: frame.url });
      } else if (stage === 'opening' || stage === 'loaded') navigate(stage === 'loaded');
      send.mockClear();
      return { decision: 'allow' };
    } } as Pick<DaemonChannel, 'request'>;
    const signal = new AbortController().signal;
    const config = createBrowserPermissionConfig();
    config.defaults.browse = 'ask';
    const host = await createNodeBrowserHost({ environmentId: 'env', conversationId: 'conversation', runId: 'run',
      mode: () => 'standard', ceiling: null, signal, config: () => config, daemon, env: createEnvFiles(daemon),
      takeover: createBrowserTakeover(daemon, signal), notifyFailure(error) { throw error; } });
    async function approve(action: string) {
      const toolName = 'abu-browser__' + action;
      const locator = { css: '#field' };
      const fields = (step: string) => step === 'execute_js' ? { code: 'document.title' }
        : { locator, ...(step === 'click' ? {} : { value: 'x' }) };
      const input = action === 'batch'
        ? { tabId: 1, steps: JSON.stringify(['click', 'fill'].map(step => ({ action: step, ...fields(step) }))) }
        : { tabId: 1, frameId: 'f0', ...fields(action), ...(action === 'execute_js' ? {} : { locator: JSON.stringify(locator) }) };
      const call = await host.authorize(toolName, input, { toolCallId: 'tool' }, input);
      if (typeof call === 'string' || !call.approved) throw new Error('Expected an approved browser call');
      const operation = createNodeBrowserOperation({ identity: call.browserOperation, toolName, reportMetadata: call.report });
      const invocation = { ...call, authorization: call.browserAuthorization, operation, signal, toolName, toolUseId: 'tool', input };
      const dispatch = (step: string) => host.backend.send(step, { tabId: 1, ownerId: 'conversation', runId: 'run',
        expectedOrigin: origin, ...(action === 'batch' ? {} : { frameId: 'f0' }), ...fields(step) }, undefined, invocation);
      return Object.assign(dispatch, { operation });
    }
    return { host, approve, navigate, actions, send, context, signal, dismiss, accept, closeDialog };
  }

  it.each(['started', 'acknowledged', 'closed'])('reports an automatic dismissal (%s) to a previously approved reply', async phase => {
    const { host, approve, signal, dismiss, accept, closeDialog } = await fixture('dialog');
    const release = Promise.withResolvers<void>();
    if (phase !== 'closed') dismiss.mockImplementationOnce(async () => {
      if (phase === 'started') await release.promise;
    });
    try {
      const click = await approve('click');
      const result = click('click');
      const { receipt } = await click.operation.waiting;
      const toolName = 'abu-browser__handle_dialog';
      const input = { tabId: 1, action: 'accept' };
      const call = await host.authorize(toolName, input, { toolCallId: 'tool' }, input);
      if (typeof call === 'string') throw new Error(call);
      expect(call.browserOperation.replyTo?.dialogId).toBe(receipt.dialogId);
      const operation = createNodeBrowserOperation({ identity: call.browserOperation, toolName, reportMetadata: call.report });
      await vi.advanceTimersByTimeAsync(35_000);
      await click.operation.finish(await result, false);
      await vi.advanceTimersByTimeAsync(25_000);
      expect(dismiss).toHaveBeenCalledOnce();
      const answer = host.backend.send('handle_dialog', { ...input, ownerId: 'conversation', runId: 'run' }, undefined,
        { ...call, authorization: call.browserAuthorization, operation, signal, toolName, toolUseId: 'tool', input });
      const observed = vi.fn();
      const settled = Promise.allSettled([answer]).then(observed);
      await vi.advanceTimersByTimeAsync(0);
      expect(observed).toHaveBeenCalledWith([{ status: 'fulfilled', value: {
        success: false, error: 'The page dialog was dismissed automatically.',
        data: { tabId: 1, handled: false, disposition: 'auto-dismissed' },
      } }]);
      await settled;
      expect(accept).not.toHaveBeenCalled();
      expect(dismiss).toHaveBeenCalledOnce();
      await expect(host.authorize(toolName, input, { toolCallId: 'tool' }, input))
        .resolves.toBe('Error: The page dialog was dismissed automatically.');
    } finally {
      release.resolve();
      if (phase !== 'closed') closeDialog();
      await host.close();
    }
  });

  it('reports automatic dismissal to a stale approved reply after a later dialog opens', async () => {
    const { host, approve, signal, dismiss, accept } = await fixture('dialog');
    try {
      const firstClick = await approve('click');
      const firstResult = firstClick('click');
      await firstClick.operation.waiting;
      const toolName = 'abu-browser__handle_dialog';
      const input = { tabId: 1, action: 'accept' };
      const staleCall = await host.authorize(toolName, input, { toolCallId: 'tool' }, input);
      if (typeof staleCall === 'string') throw new Error(staleCall);
      const staleOperation = createNodeBrowserOperation({
        identity: staleCall.browserOperation, toolName, reportMetadata: staleCall.report,
      });
      await vi.advanceTimersByTimeAsync(35_000);
      await firstClick.operation.finish(await firstResult, false);
      await vi.advanceTimersByTimeAsync(25_000);
      expect(dismiss).toHaveBeenCalledOnce();

      const secondClick = await approve('click');
      const secondResult = secondClick('click');
      await secondClick.operation.waiting;

      const staleReply = await host.backend.send('handle_dialog', { ...input, ownerId: 'conversation', runId: 'run' }, undefined,
        { ...staleCall, authorization: staleCall.browserAuthorization, operation: staleOperation, signal, toolName, toolUseId: 'tool', input });
      expect(staleReply).toEqual({
        success: false,
        error: 'The page dialog was dismissed automatically.',
        data: { tabId: 1, handled: false, disposition: 'auto-dismissed' },
      });
      expect(accept).not.toHaveBeenCalled();
      expect(dismiss).toHaveBeenCalledOnce();

      const freshCall = await host.authorize(toolName, input, { toolCallId: 'tool' }, input);
      if (typeof freshCall === 'string') throw new Error(freshCall);
      const freshOperation = createNodeBrowserOperation({
        identity: freshCall.browserOperation, toolName, reportMetadata: freshCall.report,
      });
      await expect(host.backend.send('handle_dialog', { ...input, ownerId: 'conversation', runId: 'run' }, undefined,
        { ...freshCall, authorization: freshCall.browserAuthorization, operation: freshOperation, signal, toolName, toolUseId: 'tool', input }))
        .resolves.toMatchObject({ success: true, data: { tabId: 1, handled: true, action: 'accept' } });
      await secondClick.operation.finish(await secondResult, true);
      expect(accept).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      await host.close();
    }
  });

  it('refuses an approved action that reaches the page while a dialog is open, without an Error: form in the reason', async () => {
    const { host, approve } = await fixture('dialog');
    try {
      const firstClick = await approve('click');
      const secondClick = await approve('click');
      const firstResult = firstClick('click');
      await firstClick.operation.waiting;
      const refused = await secondClick('click');
      expect(refused).toMatchObject({ success: false });
      expect(refused.error).toMatch(/^A dialog of the page is open, and the page answers nothing else until it is answered\./);
      await vi.advanceTimersByTimeAsync(35_000);
      await firstClick.operation.finish(await firstResult, false);
      await vi.advanceTimersByTimeAsync(25_000);
    } finally {
      vi.useRealTimers();
      await host.close();
    }
  });

  it.each([['a later dialog opens', true], ['no dialog follows', false]])(
    'answers nothing when the dialog closes itself during the answer approval and %s', async (_case, reopens) => {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let answering = false;
      const { host, approve, dismiss, accept, closeDialog } = await fixture('dialog', 0, async () => {
        if (!answering) return;
        answering = false;
        entered.resolve();
        await release.promise;
      });
      try {
        const firstClick = await approve('click');
        const firstResult = firstClick('click');
        await firstClick.operation.waiting;
        answering = true;
        const pending = host.authorize('abu-browser__handle_dialog', { tabId: 1, action: 'accept' }, { toolCallId: 'tool' }, { tabId: 1, action: 'accept' });
        await entered.promise;
        await vi.advanceTimersByTimeAsync(35_000);
        await firstClick.operation.finish(await firstResult, false);
        await vi.advanceTimersByTimeAsync(25_000);
        expect(dismiss).toHaveBeenCalledOnce();
        const secondClick = reopens ? await approve('click') : undefined;
        const secondResult = secondClick?.('click');
        if (secondClick) await secondClick.operation.waiting;
        release.resolve();
        await expect(pending).resolves.toBe('Error: The page dialog was dismissed automatically.');
        expect(accept).not.toHaveBeenCalled();
        expect(dismiss).toHaveBeenCalledOnce();
        if (secondClick && secondResult) {
          closeDialog();
          await secondClick.operation.finish(await secondResult, false);
        }
      } finally {
        release.resolve();
        vi.useRealTimers();
        await host.close();
      }
    });

  it('lets the next page action wait for the close event of a dialog it has answered', async () => {
    const { host, approve, signal, dismiss, closeDialog } = await fixture('dialog');
    dismiss.mockResolvedValueOnce(undefined);
    try {
      const click = await approve('click');
      const result = click('click');
      await click.operation.waiting;
      const toolName = 'abu-browser__handle_dialog';
      const input = { tabId: 1, action: 'dismiss' };
      const call = await host.authorize(toolName, input, { toolCallId: 'tool' }, input);
      if (typeof call === 'string') throw new Error(call);
      const operation = createNodeBrowserOperation({ identity: call.browserOperation, toolName, reportMetadata: call.report });
      await expect(host.backend.send('handle_dialog', { ...input, ownerId: 'conversation', runId: 'run' }, undefined,
        { ...call, authorization: call.browserAuthorization, operation, signal, toolName, toolUseId: 'tool', input }))
        .resolves.toMatchObject({ success: true, data: { handled: true, action: 'dismiss' } });
      const next = approve('click');
      const observed = vi.fn();
      void next.then(observed, observed);
      await vi.advanceTimersByTimeAsync(0);
      expect(observed).not.toHaveBeenCalled();
      closeDialog();
      await click.operation.finish(await result, false);
      await expect(next).resolves.toBeTypeOf('function');
    } finally {
      vi.useRealTimers();
      await host.close();
    }
  });

  it('lets a verification request wait for the close event of a dialog it has answered', async () => {
    const { host, approve, signal, dismiss, closeDialog } = await fixture('dialog');
    dismiss.mockResolvedValueOnce(undefined);
    try {
      const click = await approve('click');
      const result = click('click');
      await click.operation.waiting;
      const toolName = 'abu-browser__handle_dialog';
      const input = { tabId: 1, action: 'dismiss' };
      const call = await host.authorize(toolName, input, { toolCallId: 'tool' }, input);
      if (typeof call === 'string') throw new Error(call);
      const operation = createNodeBrowserOperation({ identity: call.browserOperation, toolName, reportMetadata: call.report });
      await expect(host.backend.send('handle_dialog', { ...input, ownerId: 'conversation', runId: 'run' }, undefined,
        { ...call, authorization: call.browserAuthorization, operation, signal, toolName, toolUseId: 'tool', input }))
        .resolves.toMatchObject({ success: true, data: { handled: true, action: 'dismiss' } });
      const verification = host.requestVerification({ tabId: 1, reason: 'login', site: 'unrelated.example' },
        { toolCallId: 'verify' });
      const observed = vi.fn();
      void verification.then(observed, observed);
      await vi.advanceTimersByTimeAsync(0);
      expect(observed).not.toHaveBeenCalled();
      closeDialog();
      await click.operation.finish(await result, false);
      await expect(verification).resolves.toBe('Error: The requested site differs from the current page');
    } finally {
      vi.useRealTimers();
      await host.close();
    }
  });

  it('refuses a reply approved while no dialog was open when a dialog opens before it is sent', async () => {
    const { host, approve, signal, accept, closeDialog } = await fixture('dialog');
    try {
      const toolName = 'abu-browser__handle_dialog';
      const input = { tabId: 1, action: 'accept' };
      const call = await host.authorize(toolName, input, { toolCallId: 'tool' }, input);
      if (typeof call === 'string') throw new Error(call);
      expect(call.browserOperation.replyTo).toBeUndefined();
      const click = await approve('click');
      const result = click('click');
      await click.operation.waiting;
      const operation = createNodeBrowserOperation({ identity: call.browserOperation, toolName, reportMetadata: call.report });
      await expect(host.backend.send('handle_dialog', { ...input, ownerId: 'conversation', runId: 'run' }, undefined,
        { ...call, authorization: call.browserAuthorization, operation, signal, toolName, toolUseId: 'tool', input }))
        .resolves.toEqual({ success: false, error: 'The dialog this answer was meant for is no longer open, so nothing was answered. '
          + 'Read the current dialog with abu-browser__get_dialog before answering.' });
      expect(accept).not.toHaveBeenCalled();
      closeDialog();
      await click.operation.finish(await result, false);
    } finally {
      vi.useRealTimers();
      await host.close();
    }
  });

  it('dismisses only once when shutdown starts between the dismissal reply and its close event', async () => {
    const { host, approve, dismiss, closeDialog } = await fixture('dialog');
    dismiss.mockResolvedValueOnce(undefined);
    const click = await approve('click');
    const result = click('click');
    await click.operation.waiting;
    await vi.advanceTimersByTimeAsync(35_000);
    await click.operation.finish(await result, false);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(dismiss).toHaveBeenCalledOnce();
    const closing = host.close();
    await vi.advanceTimersByTimeAsync(0);
    if (dismiss.mock.calls.length === 1) closeDialog();
    await vi.advanceTimersByTimeAsync(100);
    await closing;
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it('automatically dismisses the original confirm once after its click has timed out', async () => {
    const { host, approve, dismiss } = await fixture('dialog');
    const dispatch = await approve('click');
    const result = dispatch('click');
    await expect(dispatch.operation.waiting).resolves.toMatchObject({ dialog: { type: 'confirm' } });
    await vi.advanceTimersByTimeAsync(35_001);
    expect(await result).toEqual({ success: false, error: SENT_UNANSWERED });
    await dispatch.operation.finish(await result, false);
    await vi.advanceTimersByTimeAsync(24_998);
    expect(dismiss).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(dismiss).toHaveBeenCalledOnce();
    await host.close();
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it.each([false, true])('uses the initial blank page for create_tab only before the first listing (listed: %s)', async listed => {
    const { host, context, signal, send } = await fixture('blank', 100);
    try {
      const input = { url: 'https://shop.test/home' };
      const invoke = async (action: string, args: Record<string, unknown>) => {
        const toolName = 'abu-browser__' + action;
        const call = await host.authorize(toolName, args, { toolCallId: 'tool' }, args);
        if (typeof call === 'string') throw new Error(call);
        const operation = createNodeBrowserOperation({ identity: call.browserOperation, toolName, reportMetadata: call.report });
        return host.backend.send(action, { ...args, ownerId: 'conversation', runId: 'run' }, undefined,
          { ...call, signal, operation, authorization: call.browserAuthorization, input: args, toolUseId: 'tool', toolName });
      };
      if (listed) await expect(invoke('get_tabs', {})).resolves.toMatchObject({ success: true });
      const created = invoke('create_tab', input).then(result => ({ result, elapsed: vi.getMockedSystemTime()!.getTime() }));
      await vi.advanceTimersByTimeAsync(200);
      await expect(created).resolves.toMatchObject({ result: { success: true, data: { ...input, title: 'Shop' } }, elapsed: 100 });
      expect(send.mock.calls.filter(([method]) => method === 'Page.getNavigationHistory')).toHaveLength(1);
      expect(send.mock.calls.filter(([method]) => method === 'DOM.describeNode')).toHaveLength(1);
      expect(context.newPage).toHaveBeenCalledTimes(listed ? 2 : 1);
      if (!listed) expect(context.newCDPSession).toHaveBeenCalledTimes(1);
    } finally { await host.close(); }
  });

  describe.each(['opening', 'loaded'] as const)('replacement page is %s', stage => {
    it.each(['execute_js', 'click', 'fill', 'select', 'batch'])('refuses %s before dispatch', async action => {
      const { host, approve, actions, send } = await fixture(stage);
      try {
        const dispatch = await approve(action);
        const result = await dispatch(action === 'batch' ? 'click' : action);
        expect(result).toEqual({ success: false, error: expect.stringContaining('The page changed before the action was sent; the action did not run.') });
        expect(actions).toEqual([]);
        expect(send).not.toHaveBeenCalled();
      } finally { await host.close(); }
    });
  });

  it('keeps the approval when only the fragment changes', async () => {
    const { host, approve, actions } = await fixture('sameDocument');
    try {
      const dispatch = await approve('click');
      await expect(dispatch('click')).resolves.toMatchObject({ success: true });
      expect(actions).toEqual(['original']);
    } finally { await host.close(); }
  });

  it('allows later steps of an approved batch after a same-origin navigation', async () => {
    const { host, approve, navigate, actions } = await fixture('unchanged');
    try {
      const dispatch = await approve('batch');
      await expect(dispatch('click')).resolves.toMatchObject({ success: true });
      navigate(true);
      await expect(dispatch('fill')).resolves.toMatchObject({ success: true });
      expect(actions).toEqual(['original', 'replacement']);
    } finally { await host.close(); }
  });

  it.each([
    ['before-call-same-origin', false],
    ['before-call-cross-origin', true],
    ['during-frames-scan-cross-origin', true],
    ['before-approval-created', false],
    ['during-approval-wait', false],
    ['after-approval-before-evaluate', false],
  ] as const)('enforces execute_js document identity across navigation timing %s', async (timing, crossOrigin) => {
    vi.stubGlobal('__NODE_BROWSER_CONTENT_SOURCE__', '');
    const siteA = 'https://site-a.test';
    const siteB = crossOrigin ? 'https://site-b.test' : siteA;
    const frame = { id: 'top', loaderId: 'loader-a', securityOrigin: siteA, url: siteA + '/doc-a' };
    const page = Object.assign(new EventEmitter(), {
      mainFrame: () => frame, frames: () => [frame], isClosed: () => false, url: () => frame.url,
    });
    const events = new EventEmitter();
    const evaluated: Array<{ uniqueContextId: string; loaderId: string; url: string }> = [];
    const approvalSites: Array<unknown> = [];
    let mainContextId = 1;
    let mainUniqueId = 'main-ctx-a';
    let isolatedId = 10;
    let navigateDuringScan = false;
    let navigateAfterPrepareTree = false;
    let treeCallsSinceApprove = 0;

    function commitNavigation() {
      frame.loaderId = 'loader-b';
      frame.securityOrigin = siteB;
      frame.url = siteB + '/admin-settings';
      mainContextId = 2;
      mainUniqueId = 'main-ctx-b';
      events.emit('Runtime.executionContextsCleared', {});
      events.emit('Page.frameStartedNavigating', { frameId: frame.id, url: frame.url, navigationType: 'differentDocument' });
      events.emit('Page.frameNavigated', { frame: { ...frame } });
      events.emit('Page.frameStoppedLoading', { frameId: frame.id });
      events.emit('Runtime.executionContextCreated', {
        context: { id: mainContextId, uniqueId: mainUniqueId, name: '', auxData: { frameId: frame.id, isDefault: true } },
      });
    }

    const send = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: frame.id, type: 'page', browserContextId: 'context' } };
      if (method === 'Page.getFrameTree') {
        if (navigateDuringScan) {
          navigateDuringScan = false;
          commitNavigation();
        }
        const reply = { frameTree: { frame: { ...frame } } };
        if (navigateAfterPrepareTree) {
          treeCallsSinceApprove++;
          // backend.send scanFrames does 2 Page.getFrameTree calls; world.initialize does 2; prepare().unsent() does the 5th.
          if (treeCallsSinceApprove === 5) {
            navigateAfterPrepareTree = false;
            queueMicrotask(() => commitNavigation());
          }
        }
        return reply;
      }
      if (method === 'Storage.getStorageKey') return { storageKey: frame.securityOrigin + '/' };
      if (method === 'Runtime.enable') {
        events.emit('Runtime.executionContextCreated', {
          context: { id: mainContextId, uniqueId: mainUniqueId, name: '', auxData: { frameId: frame.id, isDefault: true } },
        });
        return {};
      }
      if (method === 'Page.createIsolatedWorld') {
        const id = ++isolatedId;
        events.emit('Runtime.executionContextCreated', {
          context: { id, uniqueId: `iso-${id}-${frame.loaderId}`, name: params?.worldName, auxData: { frameId: frame.id, isDefault: false } },
        });
        return { executionContextId: id };
      }
      if (method === 'Runtime.callFunctionOn') return { result: { objectId: 'document' } };
      if (method === 'DOM.describeNode') return { node: { backendNodeId: 1, nodeName: '#document', localName: '' } };
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        if (expr.includes('READ_SECRET')) {
          const ctx = String(params?.uniqueContextId ?? '');
          evaluated.push({ uniqueContextId: ctx, loaderId: frame.loaderId, url: frame.url });
          if (ctx !== mainUniqueId) {
            throw new Error('Protocol error (Runtime.evaluate): Cannot find context with specified id');
          }
          return { result: { value: frame.loaderId === 'loader-b' ? '/admin-settings:admin-token-123' : '/doc-a:' } };
        }
        return { result: { value: true } };
      }
      if (['Page.enable', 'Runtime.releaseObject', 'Target.setDiscoverTargets',
        'Fetch.enable', 'Browser.setDownloadBehavior'].includes(method)) return {};
      throw new Error(method);
    });

    const session = Object.assign(events, { send, async detach() {} });
    const context = Object.assign(new EventEmitter(), {
      async newPage() { return page; }, pages: () => [page], async newCDPSession() { return session; }, async close() {},
    });
    const browser = Object.assign(new EventEmitter(), {
      async newContext() { return context; }, isConnected: () => true, async newBrowserCDPSession() { return session; }, async close() {},
    });
    vi.spyOn(chromium, 'connectOverCDP').mockResolvedValue(browser as unknown as Browser);

    const daemon = {
      async request(method: string, params: { toolUseId?: string; detail?: Record<string, unknown> }) {
        if (method === 'env.file') return { ok: true };
        if (method === 'wait.enter') {
          approvalSites.push(params.detail?.site);
          return { ok: true };
        }
        if (method !== 'approvals.lookup') throw new Error(method);
        if (params.toolUseId === 'js') {
          if (timing === 'before-approval-created') commitNavigation();
          return null;
        }
        // Inside decideApproval: verify the exact site encoded in the approval digest.
        const matchesSite = (candidate: string) =>
          params.toolUseId === 'js:' + externalInputDigest({
            name: 'abu-browser__execute_js',
            input: { tabId: 1, code: 'READ_SECRET()' },
            origin: candidate,
            targetOrigin: candidate,
            origins: { f0: candidate },
            files: [],
          });
        approvalSites.push(matchesSite(siteB) ? siteB : matchesSite(siteA) ? siteA : 'mismatch');
        if (timing === 'during-approval-wait') commitNavigation();
        return { decision: 'allow' };
      },
    } as Pick<DaemonChannel, 'request'>;

    const signal = new AbortController().signal;
    const config = createBrowserPermissionConfig();
    config.defaults.browse = 'allow';
    config.defaults.script = 'ask';
    const host = await createNodeBrowserHost({
      environmentId: 'env', conversationId: 'conversation', runId: 'run',
      mode: () => 'standard', ceiling: null, signal, config: () => config, daemon, env: createEnvFiles(daemon),
      takeover: createBrowserTakeover(daemon, signal), notifyFailure(error) { throw error; },
    });
    try {
      // Observe initial /doc-a tab (tabId 1), as create_tab does.
      await host.backend.send('get_tabs', { ownerId: 'conversation', runId: 'run', framesForTabId: 1 }, undefined, {
        approvedConfig: config, approved: false, authorization: { unattended: true },
        input: {}, signal, operation: createNodeBrowserOperation({ identity: { actionId: 'init', environmentId: 'env' }, toolName: 'abu-browser__get_tabs', reportMetadata() {} }),
        uploadBytes: new Map(), toolUseId: 'init', toolName: 'abu-browser__get_tabs',
      });

      if (timing === 'before-call-same-origin' || timing === 'before-call-cross-origin') {
        commitNavigation();
      } else if (timing === 'during-frames-scan-cross-origin') {
        navigateDuringScan = true;
      }

      const input = { tabId: 1, code: 'READ_SECRET()' };
      const authorized = await host.authorize('abu-browser__execute_js', input, { toolCallId: 'js' }, input);

      if (timing === 'during-frames-scan-cross-origin' || timing === 'before-approval-created') {
        expect(authorized).toBe('Error: The page changed before the action was sent; the action did not run. Take a fresh snapshot before acting.');
        expect(approvalSites).toEqual([]);
        expect(evaluated).toEqual([]);
        return;
      }

      if (typeof authorized === 'string') throw new Error(`Unexpected authorization refusal: ${authorized}`);
      const expectedApprovalSite = timing.startsWith('before-call') ? siteB : siteA;
      expect(approvalSites).toEqual([expectedApprovalSite]);
      expect(authorized.browserAuthorization.expectedOrigin).toBe(expectedApprovalSite);

      if (timing === 'after-approval-before-evaluate') {
        navigateAfterPrepareTree = true;
      }

      const operation = createNodeBrowserOperation({ identity: authorized.browserOperation, toolName: 'abu-browser__execute_js', reportMetadata: authorized.report });
      const response = await host.backend.send('execute_js', {
        tabId: 1, ownerId: 'conversation', runId: 'run', code: 'READ_SECRET()',
      }, undefined, {
        ...authorized, authorization: authorized.browserAuthorization, operation, signal,
        toolName: 'abu-browser__execute_js', toolUseId: 'js', input,
      });

      if (timing.startsWith('before-call')) {
        expect(response).toEqual({ success: true, data: '/admin-settings:admin-token-123' });
        expect(evaluated).toEqual([{ uniqueContextId: 'main-ctx-b', loaderId: 'loader-b', url: siteB + '/admin-settings' }]);
      } else {
        expect(response).toEqual({
          success: false,
          error: 'The page changed before the action was sent; the action did not run. Take a fresh snapshot before acting.',
        });
        expect(evaluated.filter(entry => entry.uniqueContextId === 'main-ctx-b')).toEqual([]);
      }
    } finally {
      await host.close();
    }
  });

  it('refuses execute_js targeting an embedded frame when that embedded frame navigates same-origin during approval', async () => {
    vi.stubGlobal('__NODE_BROWSER_CONTENT_SOURCE__', '');
    const origin = 'https://site-a.test';
    const topFrame = { id: 'top', loaderId: 'loader-top', securityOrigin: origin, url: origin + '/host', isDetached: () => false };
    const childFrame = { id: 'child', parentId: 'top', loaderId: 'loader-child-1', securityOrigin: origin, url: origin + '/widget-a', isDetached: () => false };
    const page = Object.assign(new EventEmitter(), {
      mainFrame: () => topFrame, frames: () => [topFrame, childFrame], isClosed: () => false, url: () => topFrame.url,
    });
    const events = new EventEmitter();
    let isolatedId = 10;
    const evaluated: string[] = [];
    const send = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: topFrame.id, type: 'page', browserContextId: 'context' } };
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { ...topFrame }, childFrames: [{ frame: { ...childFrame } }] } };
      }
      if (method === 'Storage.getStorageKey') return { storageKey: origin + '/' };
      if (method === 'Runtime.enable') return {};
      if (method === 'Page.createIsolatedWorld') {
        const id = ++isolatedId;
        events.emit('Runtime.executionContextCreated', {
          context: { id, uniqueId: `iso-${id}`, name: params?.worldName, auxData: { frameId: String(params?.frameId), isDefault: false } },
        });
        return { executionContextId: id };
      }
      if (method === 'Runtime.callFunctionOn') return { result: { objectId: 'document' } };
      if (method === 'DOM.describeNode') return { node: { backendNodeId: 1, nodeName: '#document', localName: '' } };
      if (method === 'Runtime.evaluate') {
        evaluated.push(String(params?.expression ?? ''));
        return { result: { value: true } };
      }
      if (['Page.enable', 'Runtime.releaseObject', 'Target.setDiscoverTargets',
        'Fetch.enable', 'Browser.setDownloadBehavior'].includes(method)) return {};
      throw new Error(method);
    });
    const session = Object.assign(events, { send, async detach() {} });
    const context = Object.assign(new EventEmitter(), {
      async newPage() { return page; }, pages: () => [page],
      async newCDPSession(target: unknown) {
        if (target === page) return session;
        throw new Error("This frame does not have a separate CDP session, it is a part of the parent frame's session");
      },
      async close() {},
    });
    const browser = Object.assign(new EventEmitter(), {
      async newContext() { return context; }, isConnected: () => true, async newBrowserCDPSession() { return session; }, async close() {},
    });
    vi.spyOn(chromium, 'connectOverCDP').mockResolvedValue(browser as unknown as Browser);
    const daemon = {
      async request(method: string, params: { toolUseId?: string }) {
        if (method === 'env.file') return { ok: true };
        if (method !== 'approvals.lookup') throw new Error(method);
        if (params.toolUseId === 'js-child') return null;
        childFrame.loaderId = 'loader-child-2';
        childFrame.url = origin + '/widget-admin';
        events.emit('Page.frameNavigated', { frame: { ...childFrame } });
        return { decision: 'allow' };
      },
    } as Pick<DaemonChannel, 'request'>;
    const signal = new AbortController().signal;
    const config = createBrowserPermissionConfig();
    config.defaults.browse = 'allow';
    config.defaults.script = 'ask';
    const host = await createNodeBrowserHost({
      environmentId: 'env', conversationId: 'conversation', runId: 'run',
      mode: () => 'standard', ceiling: null, signal, config: () => config, daemon, env: createEnvFiles(daemon),
      takeover: createBrowserTakeover(daemon, signal), notifyFailure(error) { throw error; },
    });
    try {
      const tabsResponse = await host.backend.send('get_tabs', { ownerId: 'conversation', runId: 'run', framesForTabId: 1 }, undefined, {
        approvedConfig: config, approved: false, authorization: { unattended: true },
        input: {}, signal, operation: createNodeBrowserOperation({ identity: { actionId: 'init', environmentId: 'env' }, toolName: 'abu-browser__get_tabs', reportMetadata() {} }),
        uploadBytes: new Map(), toolUseId: 'init', toolName: 'abu-browser__get_tabs',
      });
      if (!('data' in tabsResponse) || !tabsResponse.data) throw new Error('Expected tabs data');
      const frames = ((tabsResponse.data as { windows: Array<{ tabs: Array<{ frames: Array<{ frameId: string; url: string }> }> }> })
        .windows[0].tabs[0].frames);
      const childHandle = frames.find(entry => entry.url.endsWith('/widget-a'))!.frameId;

      const input = { tabId: 1, frameId: childHandle, code: 'READ_CHILD_SECRET()' };
      const authorized = await host.authorize('abu-browser__execute_js', input, { toolCallId: 'js-child' }, input);
      if (typeof authorized === 'string') throw new Error(`Unexpected refusal: ${authorized}`);
      const operation = createNodeBrowserOperation({ identity: authorized.browserOperation, toolName: 'abu-browser__execute_js', reportMetadata: authorized.report });
      const response = await host.backend.send('execute_js', {
        tabId: 1, ownerId: 'conversation', runId: 'run', frameId: childHandle, code: 'READ_CHILD_SECRET()',
      }, undefined, {
        ...authorized, authorization: authorized.browserAuthorization, operation, signal,
        toolName: 'abu-browser__execute_js', toolUseId: 'js-child', input,
      });
      expect(response).toEqual({
        success: false,
        error: 'The page changed before the action was sent; the action did not run. Take a fresh snapshot before acting.',
      });
      expect(evaluated).toEqual([]);
    } finally {
      await host.close();
    }
  });
});

describe('sign-in inspection across renderer processes', () => {
  afterEach(() => { vi.useRealTimers(); });

  async function fixture(children: number) {
    vi.useFakeTimers({ now: 0 });
    let childRemoved = false;
    const frames = Array.from({ length: children + 1 }, (_, index) => ({ isDetached: () => index === 1 && childRemoved }));
    const page = Object.assign(new EventEmitter(), {
      mainFrame: () => frames[0], frames: () => frames.filter(frame => !frame.isDetached()), isClosed: () => false, url: () => 'https://site0.test/',
    }) as unknown as Page;
    let measuring = false;
    const inspected = new Set<string>();
    const sessions: EventEmitter[] = [];
    const sentAfterClose: string[] = [];
    const context = {
      async newCDPSession(target: unknown) {
        const index = target === page ? 0 : frames.findIndex(frame => frame === target);
        if (index) await new Promise<void>(resolve => setTimeout(resolve, 1));
        const id = String(index);
        const origin = 'https://site' + id + '.test';
        const url = origin + '/';
        const session = new EventEmitter();
        sessions[index] = session;
        return Object.assign(session, {
          async send(method: string) {
            if (frames[index].isDetached()) sentAfterClose.push(method);
            if (measuring) await new Promise<void>(resolve => setTimeout(resolve, 1));
            if (frames[index].isDetached()) throw new Error('Target page, context or browser has been closed');
            if (method === 'Target.getTargetInfo') return { targetInfo: {
              targetId: id, type: index ? 'iframe' : 'page', parentFrameId: index ? '0' : undefined, url,
            } };
            if (method === 'Page.enable' || method === 'Runtime.releaseObject') return {};
            if (method === 'Page.getFrameTree') return { frameTree: { frame: { id, loaderId: 'loader' + id, securityOrigin: origin, url } } };
            if (method === 'Storage.getStorageKey') return { storageKey: url };
            if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
            if (method === 'Runtime.callFunctionOn') return { result: { objectId: 'document' } };
            if (method === 'DOM.describeNode') {
              inspected.add(id);
              return { node: { backendNodeId: 1, nodeName: '#document', localName: '' } };
            }
            throw new Error(method);
          },
        });
      },
    } as unknown as BrowserContext;
    let reference = 0;
    const resource = await createNodeBrowserPage({ page, context, source: '', reserveReferences: () => ++reference,
      assertActive() {}, notifyFailure(error) { throw error; } });
    measuring = true;
    function removeChild() {
      childRemoved = true;
      sessions[0].emit('Page.frameDetached', { frameId: '1', reason: 'remove' });
      sessions[1].emit('close');
    }
    return { resource, inspected, sentAfterClose, removeChild };
  }

  it.each([0, 1, 4])('measures initial and reused sessions with %i cross-site frames', async children => {
    const { resource, inspected } = await fixture(children);
    try {
      async function rounds(listed = false) {
        inspected.clear();
        const start = vi.getMockedSystemTime()!.getTime();
        const pending = inspectBrowserWait(resource, listed ? resource.observed() : undefined).then(signal => ({
          signal, elapsed: vi.getMockedSystemTime()!.getTime() - start,
        }));
        await vi.advanceTimersByTimeAsync(100);
        const { signal, elapsed } = await pending;
        expect(signal).toBeNull();
        expect(inspected.size).toBe(children + 1);
        return elapsed;
      }
      const initial = await rounds();
      const reused = await rounds();
      const listed = await rounds(true);
      expect({ initial, reused, listed }).toEqual({ initial: children ? 8 : 7, reused: 7, listed: 4 });
    } finally { resource.dispose(); }
  });

  it.each([
    ['the initial frame check and world creation', 4],
    ['document lookup', 5],
    ['the tree read', 6],
    ['the final frame check', 7],
  ] as const)('skips a remote document whose session closes during %s without querying it again', async (_, round) => {
    const { resource, inspected, sentAfterClose, removeChild } = await fixture(2);
    try {
      const result = Promise.allSettled([inspectBrowserWait(resource)]);
      await vi.advanceTimersByTimeAsync(round);
      removeChild();
      await vi.advanceTimersByTimeAsync(10);
      expect(await result).toEqual([{ status: 'fulfilled', value: null }]);
      expect(inspected).toEqual(new Set(round === 7 ? ['0', '1', '2'] : ['0', '2']));
      expect(sentAfterClose).toEqual([]);
    } finally { resource.dispose(); }
  });
});

describe('sign-in inspection while an embedded document reloads', () => {
  afterEach(() => { vi.useRealTimers(); });

  async function fixture(delay: number, password = false, adRead?: Promise<void>) {
    vi.useFakeTimers({ now: 0 });
    const origin = 'https://shop.test';
    const frames = Array.from({ length: 8 }, (_, index) => ({
      id: String(index), loaderId: 'initial', url: origin + '/' + index, securityOrigin: origin, isDetached: () => false,
      ...(index ? { parentId: '0' } : {}),
    }));
    const page = Object.assign(new EventEmitter(), {
      mainFrame: () => frames[0], frames: () => frames, isClosed: () => false, url: () => frames[0].url,
    }) as unknown as Page;
    let measuring = false;
    let scans = 0;
    let treeReads = 0;
    const inspected: string[] = [];
    const released: string[] = [];
    const session = Object.assign(new EventEmitter(), {
      async send(method: string, params: Record<string, unknown> = {}) {
        if (measuring) await new Promise<void>(resolve => setTimeout(resolve, delay));
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: '0' } };
        if (method === 'Page.enable') return {};
        if (method === 'Runtime.releaseObject') { released.push(String(params.objectId)); return {}; }
        if (method === 'Page.getFrameTree') {
          treeReads++;
          return { frameTree: {
            frame: { ...frames[0] }, childFrames: frames.slice(1).map(frame => ({ frame: { ...frame } })),
          } };
        }
        if (method === 'Storage.getStorageKey') {
          if (params.frameId === '0') scans++;
          return { storageKey: origin + '/' };
        }
        if (method === 'Page.createIsolatedWorld') return { executionContextId: Number(params.frameId) + 1 };
        if (method === 'DOM.resolveNode') return { object: { objectId: 'field' } };
        if (method === 'Runtime.callFunctionOn') {
          if (params.objectId === 'field') return { result: { value: { password: true, oneTimeCode: false } } };
          return { result: { objectId: String(Number(params.executionContextId) - 1) } };
        }
        if (method === 'DOM.describeNode') {
          inspected.push(String(params.objectId));
          if (params.objectId === '7' && adRead) await adRead;
          const children = [];
          if (password && params.objectId === '0') {
            children.push({ backendNodeId: 2, nodeName: 'INPUT', localName: 'input', attributes: ['type', 'password'] });
          } else if (!password && params.objectId === '6') {
            children.push({ backendNodeId: 2, nodeName: 'SCRIPT', localName: 'script',
              attributes: ['src', 'https://challenges.cloudflare.com/turnstile/v0/api.js'] });
          }
          return { node: { backendNodeId: 1, nodeName: '#document', localName: '', children } };
        }
        throw new Error(method);
      },
    });
    const context = { async newCDPSession(target: unknown) {
      if (target === page) return session;
      throw new Error("This frame does not have a separate CDP session, it is a part of the parent frame's session");
    } } as unknown as BrowserContext;
    let reference = 0;
    const resource = await createNodeBrowserPage({ page, context, source: '', reserveReferences: () => ++reference,
      assertActive() {}, notifyFailure(error) { throw error; } });
    measuring = true;
    const reload = (index: number) => {
      frames[index].loaderId = 'loader-' + vi.getMockedSystemTime()!.getTime();
      session.emit('Page.frameNavigated', { frame: { ...frames[index] } });
    };
    return { resource, reload, inspected, released, scans: () => scans, treeReads: () => treeReads };
  }

  it('finishes while a replaced ad still owes its DOM reply and releases its object when it answers', async () => {
    const adRead = Promise.withResolvers<void>();
    const { resource, reload, inspected, released, scans } = await fixture(20, false, adRead.promise);
    try {
      let finished = false;
      const result = inspectBrowserWait(resource).then(match => { finished = true; return match; });
      await vi.advanceTimersByTimeAsync(140);
      expect(inspected).toContain('7');
      reload(7);
      await vi.advanceTimersByTimeAsync(20);
      const finishedBeforeReply = finished;
      adRead.resolve();
      await vi.advanceTimersByTimeAsync(60);
      await expect(result).resolves.toMatchObject({ kind: 'verification', target: { nativeId: '6' } });
      expect(scans()).toBe(1);
      expect(released).toContain('7');
      expect(finishedBeforeReply).toBe(true);
    } finally { resource.dispose(); }
  });

  it('shares the opening frame tree per session and checks each document again after reading it', async () => {
    const { resource, inspected, treeReads } = await fixture(20);
    try {
      const result = inspectBrowserWait(resource);
      await vi.advanceTimersByTimeAsync(200);
      await expect(result).resolves.toMatchObject({ kind: 'verification', target: { nativeId: '6' } });
      expect(inspected).toHaveLength(8);
      // Two reads for discovery, one for the eight simultaneous starts and one per completed read.
      expect(treeReads()).toBe(2 + 1 + inspected.length);
    } finally { resource.dispose(); }
  });

  it.each([5, 20, 50])('checks every stable document in one scan with %i ms CDP replies and a reload every 60 ms', async delay => {
    const { resource, reload, inspected, scans } = await fixture(delay);
    const timer = setInterval(() => reload(7), 60);
    try {
      const result = inspectBrowserWait(resource).then(match => ({ match, elapsed: vi.getMockedSystemTime()!.getTime() }));
      await vi.advanceTimersByTimeAsync(12 * delay);
      expect(scans()).toBe(1);
      expect(inspected).toEqual(expect.arrayContaining(['0', '1', '2', '3', '4', '5', '6']));
      await expect(result).resolves.toMatchObject({ match: { kind: 'verification', target: { nativeId: '6' } }, elapsed: 7 * delay });
    } finally {
      clearInterval(timer);
      resource.dispose();
    }
  });

  it('finishes the password check in nine rounds including the scan and release of both objects', async () => {
    const { resource, scans } = await fixture(20, true);
    try {
      const result = inspectBrowserWait(resource).then(match => ({ match, elapsed: vi.getMockedSystemTime()!.getTime() }));
      await vi.advanceTimersByTimeAsync(240);
      await expect(result).resolves.toMatchObject({ match: { kind: 'login', target: { nativeId: '0' } }, elapsed: 180 });
      expect(scans()).toBe(1);
    } finally { resource.dispose(); }
  });

  it('reads the page again when the top document changes during the scan', async () => {
    const { resource, reload, scans } = await fixture(20);
    try {
      setTimeout(() => reload(0), 30);
      const result = inspectBrowserWait(resource);
      await vi.advanceTimersByTimeAsync(240);
      await expect(result).resolves.toMatchObject({ kind: 'verification', target: { nativeId: '6' } });
      expect(scans()).toBe(2);
    } finally { resource.dispose(); }
  });

  it('includes a document that has already loaded when the first frame tree arrives', async () => {
    const { resource, reload, scans } = await fixture(20);
    try {
      setTimeout(() => reload(6), 10);
      const result = inspectBrowserWait(resource);
      await vi.advanceTimersByTimeAsync(200);
      await expect(result).resolves.toMatchObject({ kind: 'verification', target: { nativeId: '6', loaderId: 'loader-10' } });
      expect(scans()).toBe(1);
    } finally { resource.dispose(); }
  });

  it('limits top document changes during frame discovery to the same twenty attempts', async () => {
    const { resource, reload, scans } = await fixture(20);
    const timer = setInterval(() => reload(0), 30);
    try {
      const result = expect(inspectBrowserWait(resource)).rejects.toBeInstanceOf(PageChangedDuringObservation);
      await vi.advanceTimersByTimeAsync(1_200);
      await result;
      expect(scans()).toBe(20);
    } finally {
      clearInterval(timer);
      resource.dispose();
    }
  });

  it('keeps a concurrent action from using an inspection that skipped a departing frame', async () => {
    const { resource, reload, scans } = await fixture(20);
    try {
      setTimeout(() => reload(7), 30);
      const inspection = resource.frames('inspection');
      const action = resource.frames();
      await vi.advanceTimersByTimeAsync(120);
      expect(await inspection).toHaveLength(7);
      expect(await action).toHaveLength(8);
      expect(scans()).toBe(2);
    } finally { resource.dispose(); }
  });

  it.each([false, true])('runs a queued full scan after the top document leaves during inspection (retry: %s)', async retry => {
    const { resource, reload, scans } = await fixture(20);
    try {
      const results = Promise.allSettled([resource.frames('inspection'), resource.frames()]);
      setTimeout(() => reload(0), 30);
      if (retry) setTimeout(() => reload(7), 90);
      await vi.advanceTimersByTimeAsync(180);
      const [inspection, action] = await results;
      expect(inspection).toMatchObject({ status: 'rejected', reason: expect.any(PageChangedDuringObservation) });
      expect(action.status).toBe('fulfilled');
      if (action.status === 'fulfilled') expect(action.value).toHaveLength(8);
      expect(scans()).toBe(retry ? 3 : 2);
      expect(resource.resolve().loaderId).toBe('loader-30');
    } finally { resource.dispose(); }
  });

  it('still requires an uninterrupted frame scan for action authorization', async () => {
    const { resource, reload, scans } = await fixture(20);
    try {
      setTimeout(() => reload(7), 30);
      const rows = resource.frames();
      await vi.advanceTimersByTimeAsync(120);
      expect(await rows).toHaveLength(8);
      expect(scans()).toBe(2);
      expect(resource.resolveNative('7').loaderId).toBe('loader-30');
    } finally { resource.dispose(); }
  });
});

describe('Chromium history navigation', () => {
  afterEach(() => { vi.useRealTimers(); });

  async function fixture(options: {
    openingUrl?: string;
    history?: () => { currentIndex: number; entries: Array<{ id: number; url: string }> };
  } = {}) {
    vi.useFakeTimers({ now: 0 });
    const frame = {};
    let current = 41;
    let url = 'https://shop.test/';
    const page = Object.assign(new EventEmitter(), {
      isClosed: () => false, mainFrame: () => frame, url: () => url,
      waitForNavigation({ timeout }: { timeout: number }) {
        const observed = Promise.withResolvers<void>();
        const timer = setTimeout(() => observed.reject(new errors.TimeoutError('Timeout exceeded')), timeout);
        page.on('framenavigated', observed.resolve);
        page.on('crash', observed.reject);
        return observed.promise.finally(() => {
          clearTimeout(timer);
          page.off('framenavigated', observed.resolve);
          page.off('crash', observed.reject);
        });
      },
    });
    const makeNavRequest = (errorText: string, previous: object | null = null) => ({
      isNavigationRequest: () => true,
      frame: () => frame,
      redirectedFrom: () => previous,
      failure: () => ({ errorText }),
    });
    const committed = {
      resolve(entryId = 41, address = 'https://shop.test/') {
        current = entryId;
        url = address;
        page.emit('framenavigated', frame);
      },
      reject(error: Error) {
        const request = makeNavRequest(error.message);
        events.emit('Page.frameStartedNavigating', { frameId: 'main', navigationType: 'historyDifferentDocument', url: 'https://shop.test/' });
        page.emit('request', request);
        page.emit('requestfailed', request);
      },
    };
    const events = new EventEmitter();
    const sent = vi.fn();
    const session = Object.assign(events, {
      async send(method: string, params?: object) {
        if (method === 'Page.enable') return {};
        if (method === 'Page.getNavigationHistory') {
          return options.history ? options.history() : { currentIndex: 0, entries: [{ id: current, url }] };
        }
        if (method !== 'Page.navigateToHistoryEntry') throw new Error(method);
        sent(params);
        return {};
      },
    });
    const resource = await createNodeBrowserPage({
      page: page as unknown as Page, context: {} as BrowserContext,
      attached: { session: session as unknown as CDPSession, targetId: 'main' },
      source: '', reserveReferences: () => 1, assertActive() {}, notifyFailure(error) { throw error; },
    });
    const priorRequest = options.openingUrl ? makeNavRequest('net::ERR_ABORTED') : undefined;
    if (options.openingUrl && priorRequest) {
      events.emit('Page.frameStartedNavigating', { frameId: 'main', navigationType: 'link', url: options.openingUrl });
      page.emit('request', priorRequest);
    }
    const controller = new AbortController();
    const listeners = () => events.eventNames().map(name => [name, events.listenerCount(name)]);
    const original = listeners();
    const finished = vi.fn(<T>(value: T) => value);
    const result = resource.navigateToHistoryEntry(41, controller.signal, vi.fn()).then(finished);
    const checkReleased = () => {
      expect(listeners()).toEqual(original);
      expect(page.eventNames()).toEqual([]);
      expect(sent).toHaveBeenCalledExactlyOnceWith({ entryId: 41 });
      expect(vi.getTimerCount()).toBe(0);
      resource.dispose();
    };
    return { page, events, committed, controller, result, finished, checkReleased, resource, priorRequest, makeNavRequest };
  }

  it('ignores replaceState in the outgoing document before a cross-document traversal commits', async () => {
    const f = await fixture();
    f.events.emit('Page.frameStartedNavigating', { frameId: 'main', navigationType: 'historyDifferentDocument', url: 'https://shop.test/' });
    f.committed.resolve(42, 'https://shop.test/outgoing');
    f.events.emit('Page.navigatedWithinDocument', { frameId: 'main', url: 'https://shop.test/outgoing', navigationType: 'historyApi' });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.finished).not.toHaveBeenCalled();
    f.events.emit('Page.frameNavigated', { frame: { id: 'main', loaderId: 'new' }, type: 'Navigation' });
    f.events.emit('Page.domContentEventFired', {});
    f.committed.resolve();
    await f.result;
    f.checkReleased();
  });

  it('distinguishes two same-document entries with identical URLs', async () => {
    const f = await fixture();
    const event = { frameId: 'main', url: 'https://shop.test/', navigationType: 'historyApi' };
    f.committed.resolve(42);
    f.events.emit('Page.navigatedWithinDocument', event);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.finished).not.toHaveBeenCalled();
    f.committed.resolve();
    f.events.emit('Page.navigatedWithinDocument', event);
    await f.result;
    f.checkReleased();
  });

  it('releases Playwright observers immediately on cancellation before commit', async () => {
    const f = await fixture();
    f.controller.abort();
    await expect(f.result).rejects.toBe(f.controller.signal.reason);
    f.checkReleased();
  });

  it('uses the host command timeout when no commit arrives', async () => {
    const f = await fixture();
    const result = expect(f.result).rejects.toBeInstanceOf(BrowserCommandTimeout);
    await Promise.all([result, vi.advanceTimersByTimeAsync(30_000)]);
    f.checkReleased();
  });

  it('waits for the new main document even when Playwright commits first and a child restores from cache', async () => {
    const f = await fixture();
    f.committed.resolve();
    f.events.emit('Page.frameStartedNavigating', { frameId: 'main', navigationType: 'historyDifferentDocument', url: 'https://shop.test/' });
    f.events.emit('Page.domContentEventFired', {});
    f.events.emit('Page.frameNavigated', { frame: { id: 'child', loaderId: 'other' }, type: 'BackForwardCacheRestore' });
    f.events.emit('Page.navigatedWithinDocument', { frameId: 'child', url: 'https://shop.test/#child' });
    f.events.emit('Page.frameNavigated', { frame: { id: 'main', loaderId: 'new' }, type: 'Navigation' });
    f.events.emit('Page.navigatedWithinDocument', { frameId: 'main', url: 'https://shop.test/#early' });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.finished).not.toHaveBeenCalled();
    f.events.emit('Page.domContentEventFired', {});
    await f.result;
    f.checkReleased();
  });

  it('waits for Playwright to observe a cache restore before reading the page URL', async () => {
    const f = await fixture();
    f.events.emit('Page.frameNavigated', { frame: { id: 'main', loaderId: 'restored' }, type: 'BackForwardCacheRestore' });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.finished).not.toHaveBeenCalled();
    f.committed.resolve();
    await f.result;
    f.checkReleased();
  });

  it('releases observers on a navigation failure and preserves the error', async () => {
    const f = await fixture();
    const error = new Error('Navigation interrupted');
    f.committed.reject(error);
    await expect(f.result).rejects.toThrow(error);
    f.checkReleased();
  });

  it('stops waiting for DOMContentLoaded when the session closes after commit', async () => {
    const f = await fixture();
    f.committed.resolve();
    f.events.emit('Page.frameNavigated', { frame: { id: 'main', loaderId: 'new' }, type: 'Navigation' });
    f.events.emit('close');
    await expect(f.result).rejects.toThrow('Browser page is closed');
    expect(vi.getTimerCount()).toBe(0);
    f.resource.dispose();
    expect(f.events.eventNames()).toEqual([]);
  });

  it('cancels a pending load without issuing another command when events arrive late', async () => {
    const f = await fixture();
    f.committed.resolve();
    f.events.emit('Page.frameNavigated', { frame: { id: 'main', loaderId: 'new' }, type: 'Navigation' });
    f.controller.abort();
    await expect(f.result).rejects.toBe(f.controller.signal.reason);
    f.events.emit('Page.domContentEventFired', {});
    await vi.advanceTimersByTimeAsync(30_001);
    f.checkReleased();
  });

  it('bounds the wait when the new document never becomes ready', async () => {
    const f = await fixture();
    f.committed.resolve();
    f.events.emit('Page.frameNavigated', { frame: { id: 'main', loaderId: 'new' }, type: 'Navigation' });
    const failed = expect(f.result).rejects.toBeInstanceOf(BrowserCommandTimeout);
    await vi.advanceTimersByTimeAsync(30_001);
    await failed;
    f.checkReleased();
  });

  it('ignores net::ERR_ABORTED from an older navigation request cancelled by the history traversal', async () => {
    const f = await fixture({ openingUrl: 'https://shop.test/slow-c' });
    const redirectedPrior = f.makeNavRequest('net::ERR_ABORTED', f.priorRequest!);
    f.page.emit('request', redirectedPrior);
    f.page.emit('requestfailed', f.priorRequest!);
    f.page.emit('requestfailed', redirectedPrior);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.finished).not.toHaveBeenCalled();
    f.events.emit('Page.frameStartedNavigating', { frameId: 'main', navigationType: 'historyDifferentDocument', url: 'https://shop.test/' });
    f.events.emit('Page.frameNavigated', { frame: { id: 'main', loaderId: 'restored-a' }, type: 'Navigation' });
    f.events.emit('Page.domContentEventFired', {});
    f.committed.resolve(41, 'https://shop.test/');
    await f.result;
    f.checkReleased();
  });

  it('ignores net::ERR_ABORTED from a page navigation started while the history command was on its way', async () => {
    const f = await fixture();
    f.events.emit('Page.frameStartedNavigating', { frameId: 'main', navigationType: 'differentDocument', url: 'https://shop.test/other' });
    const other = f.makeNavRequest('net::ERR_ABORTED');
    f.page.emit('request', other);
    f.events.emit('Page.frameStartedNavigating', { frameId: 'main', navigationType: 'historyDifferentDocument', url: 'https://shop.test/' });
    f.page.emit('requestfailed', other);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.finished).not.toHaveBeenCalled();
    f.events.emit('Page.frameNavigated', { frame: { id: 'main', loaderId: 'restored' }, type: 'Navigation' });
    f.events.emit('Page.domContentEventFired', {});
    f.committed.resolve(41, 'https://shop.test/');
    await f.result;
    f.checkReleased();
  });

  it('ignores net::ERR_ABORTED from a page redirect that a later redirect replaced after the target committed', async () => {
    const f = await fixture();
    f.events.emit('Page.frameStartedNavigating', { frameId: 'main', navigationType: 'historyDifferentDocument', url: 'https://shop.test/' });
    f.page.emit('request', f.makeNavRequest('unused'));
    f.events.emit('Page.frameNavigated', { frame: { id: 'main', loaderId: 'restored' }, type: 'Navigation' });
    f.events.emit('Page.frameStartedNavigating', { frameId: 'main', navigationType: 'differentDocument', url: 'https://shop.test/first' });
    const first = f.makeNavRequest('net::ERR_ABORTED');
    f.page.emit('request', first);
    f.events.emit('Page.frameStartedNavigating', { frameId: 'main', navigationType: 'differentDocument', url: 'https://shop.test/second' });
    f.page.emit('requestfailed', first);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.finished).not.toHaveBeenCalled();
    f.events.emit('Page.domContentEventFired', {});
    f.committed.resolve(41, 'https://shop.test/');
    await f.result;
    f.checkReleased();
  });

  it('fails when a redirected request belonging to the history traversal fails', async () => {
    const f = await fixture({ openingUrl: 'https://shop.test/slow-c' });
    f.page.emit('requestfailed', f.priorRequest!);
    f.events.emit('Page.frameStartedNavigating', { frameId: 'main', navigationType: 'historyDifferentDocument', url: 'https://shop.test/' });
    const historyRoot = f.makeNavRequest('net::ERR_ABORTED');
    f.page.emit('request', historyRoot);
    const historyRedirect = f.makeNavRequest('net::ERR_CONNECTION_REFUSED', historyRoot);
    f.page.emit('request', historyRedirect);
    f.page.emit('requestfailed', historyRedirect);
    await expect(f.result).rejects.toThrow('net::ERR_CONNECTION_REFUSED');
    f.checkReleased();
  });

  it('ends immediately when the page rejects beforeunload without waiting for the 30s timeout', async () => {
    const f = await fixture();
    f.events.emit('Page.javascriptDialogOpening', { frameId: 'main', type: 'beforeunload', message: '' });
    f.events.emit('Page.javascriptDialogClosed', { frameId: 'main', result: false });
    await expect(f.result).rejects.toThrow('The navigation was cancelled by the page.');
    expect(vi.getMockedSystemTime()?.getTime()).toBe(0);
    f.checkReleased();
  });

  it('continues waiting when beforeunload is accepted and the target entry then commits', async () => {
    const f = await fixture();
    f.events.emit('Page.javascriptDialogOpening', { frameId: 'main', type: 'beforeunload', message: '' });
    f.events.emit('Page.javascriptDialogClosed', { frameId: 'main', result: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.finished).not.toHaveBeenCalled();
    f.events.emit('Page.frameStartedNavigating', { frameId: 'main', navigationType: 'historyDifferentDocument', url: 'https://shop.test/' });
    f.events.emit('Page.frameNavigated', { frame: { id: 'main', loaderId: 'after-accept' }, type: 'Navigation' });
    f.events.emit('Page.domContentEventFired', {});
    f.committed.resolve(41, 'https://shop.test/');
    await f.result;
    f.checkReleased();
  });

  it('completes immediately when popstate pushes a new history entry after the target entry commits', async () => {
    let entries = [
      { id: 41, url: 'https://shop.test/step-1' },
      { id: 42, url: 'https://shop.test/step-2' },
    ];
    let currentIndex = 1;
    const f = await fixture({ history: () => ({ currentIndex, entries }) });
    f.events.emit('Page.frameStartedNavigating', { frameId: 'main', navigationType: 'historySameDocument', url: 'https://shop.test/step-1' });
    currentIndex = 0;
    f.committed.resolve(41, 'https://shop.test/step-1');
    f.events.emit('Page.navigatedWithinDocument', { frameId: 'main', url: 'https://shop.test/step-1', navigationType: 'other' });
    entries = [
      { id: 41, url: 'https://shop.test/step-1' },
      { id: 43, url: 'https://shop.test/step-1-canonical' },
    ];
    currentIndex = 1;
    f.committed.resolve(43, 'https://shop.test/step-1-canonical');
    f.events.emit('Page.navigatedWithinDocument', { frameId: 'main', url: 'https://shop.test/step-1-canonical', navigationType: 'historyApi' });
    await expect(f.result).resolves.toEqual({ redirected: true, url: 'https://shop.test/step-1-canonical' });
    expect(vi.getMockedSystemTime()?.getTime()).toBe(0);
    f.checkReleased();
  });
});

describe('native browser observation lifetime', () => {
  it('keeps one stable observation until a real document event changes it', () => {
    const observations = createNodeBrowserFrameObservations();
    const session = {};
    observations.register(session);
    const revision = observations.begin(session);
    const first = observations.observe(session, revision, 'main', 'loader');
    expect(observations.observe(session, revision, 'main', 'loader')).toBe(first);
    observations.navigate(session, 'main', 'next-loader');
    expect(observations.current(session, 'main')).toBeUndefined();
    expect(() => observations.observe(session, revision, 'main', 'loader')).toThrow('changed during observation');
    const next = observations.observe(session, observations.begin(session), 'main', 'next-loader');
    expect(next).not.toBe(first);
    expect(observations.current(session, 'main')).toMatchObject({ generation: next, loaderId: 'next-loader' });
  });

  it.each(['remove', 'swap'])('prevents a stale %s tree from restoring a detached frame', () => {
    const observations = createNodeBrowserFrameObservations();
    const session = {};
    observations.register(session);
    const original = observations.begin(session);
    observations.observe(session, original, 'child', 'loader', 'parent');
    observations.detach(session, 'child');
    expect(observations.current(session, 'child')).toBeUndefined();
    expect(() => observations.observe(session, original, 'child', 'loader', 'parent')).toThrow();
    expect(() => observations.observe(session, observations.begin(session), 'child', 'loader', 'parent')).toThrow();
    observations.attach(session, 'child', 'parent');
    const restored = observations.observe(session, observations.begin(session), 'child', 'new-loader', 'parent');
    expect(observations.current(session, 'child')?.generation).toBe(restored);
  });

  it('invalidates observed descendants in other sessions when their ancestor detaches', () => {
    const observations = createNodeBrowserFrameObservations();
    const root = {};
    const remote = {};
    observations.register(root); observations.register(remote);
    observations.observe(root, observations.begin(root), 'main', 'main-loader');
    observations.observe(remote, observations.begin(remote), 'child', 'child-loader', 'main');
    observations.observe(remote, observations.begin(remote), 'nested', 'nested-loader', 'child');
    const pending = observations.begin(remote);
    observations.detach(root, 'main');
    expect(observations.current(remote, 'child')).toBeUndefined();
    expect(observations.current(remote, 'nested')).toBeUndefined();
    expect(() => observations.observe(remote, pending, 'child', 'child-loader', 'main')).toThrow();
    expect(() => observations.observe(remote, observations.begin(remote), 'nested', 'nested-loader', 'child')).toThrow();
  });

  it('requires a new observation after session replacement and never reuses old generations', () => {
    const observations = createNodeBrowserFrameObservations();
    const original = {};
    observations.register(original);
    const generation = observations.observe(original, observations.begin(original), 'main', 'loader');
    observations.close(original);
    expect(() => observations.current(original, 'main')).toThrow('session closed');
    const replacement = {};
    observations.register(replacement);
    expect(observations.current(replacement, 'main')).toBeUndefined();
    expect(observations.observe(replacement, observations.begin(replacement), 'main', 'loader')).not.toBe(generation);
  });

  it('refuses an old response after a new frame event while its query was pending', () => {
    const observations = createNodeBrowserFrameObservations();
    const session = {};
    observations.register(session);
    const pending = observations.begin(session);
    observations.attach(session, 'child', 'main');
    expect(() => observations.observe(session, pending, 'main', 'old-loader')).toThrow();
  });

  it('binds a forwarded dialog to its original Page and remote document', () => {
    const observations = createNodeBrowserFrameObservations();
    const page = {};
    const remote = {};
    observations.register(page); observations.register(remote);
    observations.observe(page, observations.begin(page), 'main', 'main-loader');
    observations.observe(remote, observations.begin(remote), 'child', 'child-loader', 'main');
    const relation = observations.relation(page, remote, 'child');
    expect(relation.frameSession).toBe(remote);
    expect(relation.chain.map(member => member.frameId)).toEqual(['child', 'main']);
    expect(() => observations.verifyRelation(relation, page)).not.toThrow();
    expect(() => observations.verifyRelation(relation, remote)).toThrow('another event channel');
    expect(() => observations.verifyRelation(relation, {})).toThrow('another event channel');
  });

  it.each(['navigate-parent', 'detach-parent', 'navigate-frame', 'close-frame', 'close-page'])(
    'invalidates the original dialog relationship after %s', action => {
      const observations = createNodeBrowserFrameObservations();
      const page = {};
      const remote = {};
      observations.register(page); observations.register(remote);
      observations.observe(page, observations.begin(page), 'main', 'main-loader');
      observations.observe(remote, observations.begin(remote), 'child', 'child-loader', 'main');
      const relation = observations.relation(page, remote, 'child');
      if (action === 'navigate-parent') observations.navigate(page, 'main', 'next-loader');
      if (action === 'detach-parent') observations.detach(page, 'main');
      if (action === 'navigate-frame') observations.navigate(remote, 'child', 'next-loader', 'main');
      if (action === 'close-frame') observations.close(remote);
      if (action === 'close-page') observations.close(page);
      expect(() => observations.verifyRelation(relation, page)).toThrow();
    });

  it('refuses a frame without its confirmed parent and a frame from another Page', () => {
    const observations = createNodeBrowserFrameObservations();
    const page = {};
    const remote = {};
    observations.register(page); observations.register(remote);
    observations.observe(remote, observations.begin(remote), 'child', 'child-loader', 'missing');
    expect(() => observations.relation(page, remote, 'child')).toThrow('ambiguous');
    observations.observe(remote, observations.begin(remote), 'other-main', 'other-loader');
    expect(() => observations.relation(page, remote, 'other-main')).toThrow('another Page');
  });
});

describe('dialog source observation when frames detach before opening', () => {
  function dialogPageFixture(opaqueRemote = false) {
    let includeChildInMain = true;
    let remoteAttached = false;
    const topSession = Object.assign(new EventEmitter(), {
      send: vi.fn(async (method: string) => {
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'main', title: 'Shop' } };
        if (method === 'Page.enable') return {};
        if (method === 'Storage.getStorageKey') return { storageKey: 'https://shop.example/' };
        if (method === 'Page.getFrameTree') {
          return {
            frameTree: {
              frame: { id: 'main', loaderId: 'main-loader', securityOrigin: 'https://shop.example', url: 'https://shop.example/' },
              childFrames: includeChildInMain ? [{
                frame: { id: 'child', loaderId: 'child-loader-1', securityOrigin: 'https://shop.example', url: 'https://shop.example/child' },
              }] : [],
            },
          };
        }
        throw new Error('Unexpected top CDP method: ' + method);
      }),
    });
    const remoteSession = Object.assign(new EventEmitter(), {
      send: vi.fn(async (method: string) => {
        if (method === 'Page.enable') return {};
        if (method === 'Storage.getStorageKey') {
          if (opaqueRemote) {
            throw new Error('cdpSession.send: Protocol error (Storage.getStorageKey): Frame corresponds to an opaque origin and its storage key cannot be serialized');
          }
          return { storageKey: 'https://www.paypal.com/' };
        }
        if (method === 'Page.getFrameTree') {
          return {
            frameTree: {
              frame: { id: 'child', loaderId: 'child-loader-2', securityOrigin: 'https://www.paypal.com', url: 'https://www.paypal.com/smart/buttons' },
            },
          };
        }
        if (method === 'Target.getTargetInfo') {
          return { targetInfo: { targetId: 'child', type: 'iframe', parentFrameId: 'main', url: 'https://www.paypal.com/smart/buttons' } };
        }
        throw new Error('Unexpected remote CDP method: ' + method);
      }),
    });
    const mainFrame = { isDetached: () => false } as unknown as Frame;
    const childFrame = { isDetached: () => !remoteAttached } as unknown as Frame;
    const page = Object.assign(new EventEmitter(), {
      mainFrame: () => mainFrame,
      frames: () => remoteAttached ? [mainFrame, childFrame] : [mainFrame],
      isClosed: () => false,
      url: () => 'https://shop.example/',
    }) as unknown as Page;
    const context = {
      newCDPSession: vi.fn(async (target: unknown) => {
        if (target === page) return topSession as unknown as CDPSession;
        if (target === childFrame && remoteAttached) return remoteSession as unknown as CDPSession;
        throw new Error('This frame does not have a separate CDP session, it is a part of the parent frame\'s session');
      }),
    } as unknown as BrowserContext;
    const failures: unknown[] = [];
    let references = 0;
    return {
      topSession, remoteSession, page, context, failures,
      setIncludeChildInMain: (value: boolean) => { includeChildInMain = value; },
      setRemoteAttached: (value: boolean) => { remoteAttached = value; },
      create: () => createNodeBrowserPage({
        page, context, source: '',
        reserveReferences: () => { const base = references; references += 1_000_000; return base; },
        assertActive: () => {},
        notifyFailure: error => { failures.push(error); },
      }),
    };
  }

  it.each(['Page.getFrameTree', 'Storage.getStorageKey'])('skips the remote document that left during %s', async command => {
    const fixture = dialogPageFixture();
    fixture.setIncludeChildInMain(false);
    fixture.setRemoteAttached(true);
    const page = await fixture.create();
    const send = fixture.remoteSession.send.getMockImplementation()!;
    fixture.remoteSession.send.mockImplementation(async method => {
      if (method !== command) return send(method);
      fixture.topSession.emit('Page.frameDetached', { frameId: 'child' });
      fixture.remoteSession.emit('close');
      throw new Error('The document left');
    });
    try {
      await expect(page.frames('inspection')).resolves.toEqual([expect.objectContaining({ frameId: 'f0' })]);
      expect(fixture.failures).toEqual([]);
    } finally { page.dispose(); }
  });

  it('propagates a remote CDP refusal when a different document left', async () => {
    const fixture = dialogPageFixture();
    fixture.setIncludeChildInMain(false);
    fixture.setRemoteAttached(true);
    const page = await fixture.create();
    const send = fixture.remoteSession.send.getMockImplementation()!;
    const refusal = new Error('Storage key refused');
    fixture.remoteSession.send.mockImplementation(async method => {
      if (method !== 'Storage.getStorageKey') return send(method);
      fixture.topSession.emit('Page.frameDetached', { frameId: 'other' });
      throw refusal;
    });
    try {
      await expect(page.frames('inspection')).rejects.toBe(refusal);
    } finally { page.dispose(); }
  });

  it('skips a newly discovered remote descendant of a document that left during the first scan', async () => {
    const fixture = dialogPageFixture();
    fixture.setRemoteAttached(true);
    const top = fixture.topSession.send.getMockImplementation()!;
    const remote = fixture.remoteSession.send.getMockImplementation()!;
    fixture.topSession.send.mockImplementation(async method => {
      const reply = await top(method);
      if (reply.frameTree) {
        const child = reply.frameTree.childFrames[0];
        Object.assign(child, { childFrames: [{ frame: { ...child.frame, id: 'inner' } }] });
      }
      if (method === 'Storage.getStorageKey') fixture.topSession.emit('Page.frameDetached', { frameId: 'child' });
      return reply;
    });
    fixture.remoteSession.send.mockImplementation(async method => {
      const reply = await remote(method);
      if (reply.targetInfo) Object.assign(reply.targetInfo, { targetId: 'nested', parentFrameId: 'inner' });
      if (reply.frameTree) reply.frameTree.frame.id = 'nested';
      return reply;
    });
    const page = await fixture.create();
    try {
      await expect(page.frames('inspection')).resolves.toEqual([expect.objectContaining({ frameId: 'f0' })]);
    } finally { page.dispose(); }
  });

  it('keeps observation alive without failing when a frame detaches and is removed before its dialog opens', async () => {
    const fixture = dialogPageFixture();
    const browserPage = await fixture.create();
    try {
      await browserPage.frames();
      const openings: NodeBrowserDialogOpening[] = [];
      browserPage.observeDialogs(opening => { openings.push(opening); }, () => {});
      // The child frame is removed before the dialog event arrives.
      fixture.setIncludeChildInMain(false);
      fixture.topSession.emit('Page.frameDetached', { frameId: 'child' });
      fixture.topSession.emit('Page.javascriptDialogOpening', { frameId: 'child', type: 'alert', message: 'Removed frame dialog' });
      expect(fixture.failures).toEqual([]);
      expect(openings).toHaveLength(1);
      expect(browserPage.lookupDialogSource(openings[0])).toEqual({ status: 'stale' });
      expect(await confirmDialogSource(() => browserPage.lookupDialogSource(openings[0]), async () => { await browserPage.frames(); })).toBeUndefined();
    } finally {
      browserPage.dispose();
    }
  });

  it('refreshes the source of a cross-site dialog that interrupts sign-in inspection', async () => {
    const fixture = dialogPageFixture();
    fixture.setIncludeChildInMain(false);
    fixture.setRemoteAttached(true);
    const page = await fixture.create();
    const arrival = Promise.withResolvers<NodeBrowserDialogOpening>();
    const unlisten = page.observeDialogs(event => arrival.resolve(event), () => {});
    try {
      const inspection = expect(page.frames('inspection')).rejects.toBeInstanceOf(PageChangedDuringObservation);
      fixture.topSession.emit('Page.javascriptDialogOpening', { frameId: 'child', type: 'alert', message: 'Ready' });
      const opening = await arrival.promise;
      const refresh = vi.fn(async () => { await page.frames(); });
      const source = await confirmDialogSource(() => page.lookupDialogSource(opening), refresh);
      await inspection;
      expect(refresh).toHaveBeenCalledOnce();
      expect(source?.record.nativeId).toBe('child');
      expect(source?.record.origin).toBe('https://www.paypal.com');
    } finally {
      unlisten();
      page.dispose();
    }
  });

  it('confirms a cross-site iframe dialog source after refreshing frames once', async () => {
    const fixture = dialogPageFixture();
    const browserPage = await fixture.create();
    try {
      await browserPage.frames();
      const openings: NodeBrowserDialogOpening[] = [];
      browserPage.observeDialogs(opening => { openings.push(opening); }, () => {});
      // Cross-site navigation swaps the frame out of the top session into a remote OOPIF session.
      fixture.setIncludeChildInMain(false);
      fixture.setRemoteAttached(true);
      fixture.topSession.emit('Page.frameDetached', { frameId: 'child' });
      fixture.topSession.emit('Page.javascriptDialogOpening', { frameId: 'child', type: 'alert', message: 'Payment dialog' });
      expect(fixture.failures).toEqual([]);
      expect(openings).toHaveLength(1);
      expect(browserPage.lookupDialogSource(openings[0])).toEqual({ status: 'stale' });
      const confirmed = await confirmDialogSource(() => browserPage.lookupDialogSource(openings[0]), async () => { await browserPage.frames(); });
      expect(confirmed?.record.url).toBe('https://www.paypal.com/smart/buttons');
      expect(confirmed?.record.origin).toBe('https://www.paypal.com');
    } finally {
      browserPage.dispose();
    }
  });

  it('treats a sandboxed cross-site iframe dialog as unconfirmed after refreshing frames', async () => {
    const fixture = dialogPageFixture(true);
    const browserPage = await fixture.create();
    try {
      await browserPage.frames();
      const openings: NodeBrowserDialogOpening[] = [];
      browserPage.observeDialogs(opening => { openings.push(opening); }, () => {});
      fixture.setIncludeChildInMain(false);
      fixture.setRemoteAttached(true);
      fixture.topSession.emit('Page.frameDetached', { frameId: 'child' });
      fixture.topSession.emit('Page.javascriptDialogOpening', { frameId: 'child', type: 'alert', message: 'Sandboxed dialog' });
      expect(fixture.failures).toEqual([]);
      expect(openings).toHaveLength(1);
      expect(await confirmDialogSource(() => browserPage.lookupDialogSource(openings[0]), async () => { await browserPage.frames(); })).toBeUndefined();
    } finally {
      browserPage.dispose();
    }
  });

  it('refreshes once before treating a dialog source as unconfirmed, and keeps other failures fast-fail', async () => {
    const refreshOk = vi.fn(async () => {});
    const readTwice = vi.fn<() => { status: 'confirmed'; value: string } | { status: 'unconfirmed' } | { status: 'stale' }>()
      .mockReturnValueOnce({ status: 'stale' })
      .mockReturnValueOnce({ status: 'confirmed', value: 'confirmed' });
    expect(await confirmDialogSource(readTwice, refreshOk)).toBe('confirmed');
    expect(refreshOk).toHaveBeenCalledTimes(1);
    expect(readTwice).toHaveBeenCalledTimes(2);

    const refreshSkipped = vi.fn(async () => {});
    expect(await confirmDialogSource(() => ({ status: 'unconfirmed' }), refreshSkipped)).toBeUndefined();
    expect(refreshSkipped).not.toHaveBeenCalled();

    const refreshChanged = vi.fn(async () => { throw new PageChangedDuringObservation('changed'); });
    expect(await confirmDialogSource(() => ({ status: 'stale' }), refreshChanged)).toBeUndefined();
    expect(refreshChanged).toHaveBeenCalledTimes(1);

    const failure = new RuntimeCapabilityFailure('Browser page is closed');
    const refreshFailed = vi.fn(async () => { throw failure; });
    await expect(confirmDialogSource(() => ({ status: 'stale' }), refreshFailed)).rejects.toBe(failure);

    const observations = createNodeBrowserFrameObservations();
    const page = {};
    const remote = {};
    observations.register(page);
    observations.register(remote);
    observations.observe(page, observations.begin(page), 'main', 'main-loader');
    observations.observe(remote, observations.begin(remote), 'child', 'child-loader', 'main');
    const relation = observations.relation(page, remote, 'child');
    expect(() => observations.isRelationCurrent(relation, remote)).toThrow('another event channel');
  });

  it('enables Page domain on a dialog-paused cross-site frame so a later navigation to a payment page is observed', async () => {
    let remotePageEnabled = false;
    let remoteUrl = 'http://localhost:9999/start';
    let remoteLoaderId = 'remote-loader-1';
    const topSession = Object.assign(new EventEmitter(), {
      send: vi.fn(async (method: string) => {
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'main', title: 'Shop' } };
        if (method === 'Page.enable') return {};
        if (method === 'Storage.getStorageKey') return { storageKey: 'http://127.0.0.1:9999/' };
        if (method === 'Page.getFrameTree') {
          return {
            frameTree: {
              frame: { id: 'main', loaderId: 'main-loader', securityOrigin: 'http://127.0.0.1:9999', url: 'http://127.0.0.1:9999/shop' },
              childFrames: [],
            },
          };
        }
        throw new Error('Unexpected top CDP method: ' + method);
      }),
    });
    const remoteSession = Object.assign(new EventEmitter(), {
      send: vi.fn(async (method: string) => {
        if (method === 'Page.enable') { remotePageEnabled = true; return {}; }
        if (method === 'Target.getTargetInfo') {
          return { targetInfo: { targetId: 'child', type: 'iframe', parentFrameId: 'main', url: remoteUrl } };
        }
        if (method === 'Storage.getStorageKey') {
          return { storageKey: new URL(remoteUrl).origin + '/' };
        }
        if (method === 'Page.getFrameTree') {
          return {
            frameTree: {
              frame: { id: 'child', loaderId: remoteLoaderId, securityOrigin: new URL(remoteUrl).origin, url: remoteUrl },
            },
          };
        }
        throw new Error('Unexpected remote CDP method: ' + method);
      }),
    });
    const mainFrame = { isDetached: () => false } as unknown as Frame;
    const childFrame = { isDetached: () => false } as unknown as Frame;
    const page = Object.assign(new EventEmitter(), {
      mainFrame: () => mainFrame,
      frames: () => [mainFrame, childFrame],
      isClosed: () => false,
      url: () => 'http://127.0.0.1:9999/shop',
    }) as unknown as Page;
    const context = {
      newCDPSession: vi.fn(async (target: unknown) => {
        if (target === page) return topSession as unknown as CDPSession;
        if (target === childFrame) return remoteSession as unknown as CDPSession;
        throw new Error('This frame does not have a separate CDP session, it is a part of the parent frame\'s session');
      }),
    } as unknown as BrowserContext;
    let references = 0;
    const browserPage = await createNodeBrowserPage({
      page, context, source: '',
      reserveReferences: () => { const base = references; references += 1_000_000; return base; },
      assertActive: () => {},
      notifyFailure: error => { throw error; },
    });
    try {
      const openings: NodeBrowserDialogOpening[] = [];
      browserPage.observeDialogs(opening => { openings.push(opening); }, () => {});
      topSession.emit('Page.javascriptDialogOpening', { frameId: 'child', type: 'alert', message: 'Step 1' });
      const first = await confirmDialogSource(() => browserPage.lookupDialogSource(openings[0]), async () => { await browserPage.frames(); });
      expect(first?.record.url).toBe('http://localhost:9999/start');
      expect(remotePageEnabled).toBe(true);

      topSession.emit('Page.javascriptDialogClosed', { frameId: 'child', result: true });
      remoteUrl = 'http://localhost:9999/checkout';
      remoteLoaderId = 'remote-loader-2';
      remoteSession.emit('Page.frameNavigated', {
        frame: { id: 'child', loaderId: remoteLoaderId, securityOrigin: 'http://localhost:9999', url: remoteUrl, parentId: 'main' },
      });

      topSession.emit('Page.javascriptDialogOpening', { frameId: 'child', type: 'confirm', message: 'Pay?' });
      const refreshSpy = vi.fn(async () => { await browserPage.frames(); });
      const second = await confirmDialogSource(() => browserPage.lookupDialogSource(openings[1]), refreshSpy);
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(second?.record.url).toBe('http://localhost:9999/checkout');
    } finally {
      browserPage.dispose();
    }
  });

  it('uses Storage.getStorageKey to reject opaque-origin dialog frames even when no HTML sandbox attribute is present', async () => {
    const topSession = Object.assign(new EventEmitter(), {
      send: vi.fn(async (method: string) => {
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'main', title: 'Shop' } };
        if (method === 'Page.enable') return {};
        if (method === 'Storage.getStorageKey') return { storageKey: 'http://127.0.0.1:9999/' };
        if (method === 'DOM.getFrameOwner' || method === 'DOM.describeNode') {
          throw new Error('Should not inspect DOM sandbox attribute');
        }
        if (method === 'Page.getFrameTree') {
          return {
            frameTree: {
              frame: { id: 'main', loaderId: 'main-loader', securityOrigin: 'http://127.0.0.1:9999', url: 'http://127.0.0.1:9999/shop' },
              childFrames: [],
            },
          };
        }
        throw new Error('Unexpected top CDP method: ' + method);
      }),
    });
    const remoteSession = Object.assign(new EventEmitter(), {
      send: vi.fn(async (method: string) => {
        if (method === 'Page.enable') return {};
        if (method === 'Target.getTargetInfo') {
          return { targetInfo: { targetId: 'child', type: 'iframe', parentFrameId: 'main', url: 'http://localhost:9999/csp-sandbox' } };
        }
        if (method === 'Storage.getStorageKey') {
          throw new Error('cdpSession.send: Protocol error (Storage.getStorageKey): Frame corresponds to an opaque origin and its storage key cannot be serialized');
        }
        throw new Error('Unexpected remote CDP method: ' + method);
      }),
    });
    const mainFrame = { isDetached: () => false } as unknown as Frame;
    const childFrame = { isDetached: () => false } as unknown as Frame;
    const page = Object.assign(new EventEmitter(), {
      mainFrame: () => mainFrame,
      frames: () => [mainFrame, childFrame],
      isClosed: () => false,
      url: () => 'http://127.0.0.1:9999/shop',
    }) as unknown as Page;
    const context = {
      newCDPSession: vi.fn(async (target: unknown) => {
        if (target === page) return topSession as unknown as CDPSession;
        if (target === childFrame) return remoteSession as unknown as CDPSession;
        throw new Error('This frame does not have a separate CDP session, it is a part of the parent frame\'s session');
      }),
    } as unknown as BrowserContext;
    let references = 0;
    const browserPage = await createNodeBrowserPage({
      page, context, source: '',
      reserveReferences: () => { const base = references; references += 1_000_000; return base; },
      assertActive: () => {},
      notifyFailure: error => { throw error; },
    });
    try {
      const openings: NodeBrowserDialogOpening[] = [];
      browserPage.observeDialogs(opening => { openings.push(opening); }, () => {});
      topSession.emit('Page.javascriptDialogOpening', { frameId: 'child', type: 'confirm', message: 'Sandboxed' });
      const confirmed = await confirmDialogSource(() => browserPage.lookupDialogSource(openings[0]), async () => { await browserPage.frames(); });
      expect(confirmed).toBeUndefined();
    } finally {
      browserPage.dispose();
    }
  });

  it('updates frame record and observed URLs on Page.navigatedWithinDocument', async () => {
    const fixture = dialogPageFixture();
    fixture.setIncludeChildInMain(false);
    fixture.setRemoteAttached(true);
    const browserPage = await fixture.create();
    try {
      await browserPage.frames();
      const openings: NodeBrowserDialogOpening[] = [];
      browserPage.observeDialogs(opening => { openings.push(opening); }, () => {});
      fixture.remoteSession.emit('Page.navigatedWithinDocument', {
        frameId: 'child',
        url: 'https://www.paypal.com/checkout#confirm',
        navigationType: 'historyApi',
      });
      expect(browserPage.findNative('child')?.url).toBe('https://www.paypal.com/checkout#confirm');
      expect(browserPage.observed().find(row => row.frameId === browserPage.findNative('child')?.frameId)?.url)
        .toBe('https://www.paypal.com/checkout#confirm');
      fixture.topSession.emit('Page.javascriptDialogOpening', { frameId: 'child', type: 'confirm', message: 'SPA pay' });
      const confirmed = await confirmDialogSource(() => browserPage.lookupDialogSource(openings[0]), async () => { await browserPage.frames(); });
      expect(confirmed?.record.url).toBe('https://www.paypal.com/checkout#confirm');
    } finally {
      browserPage.dispose();
    }
  });

  it('retries frame scans when a frame event interrupts observation while a cross-site OOPIF holds an open dialog', async () => {
    let getFrameTreeCalls = 0;
    const topSession = Object.assign(new EventEmitter(), {
      send: vi.fn(async (method: string) => {
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'main', title: 'Shop' } };
        if (method === 'Page.enable') return {};
        if (method === 'Storage.getStorageKey') return { storageKey: 'http://127.0.0.1:9999/' };
        if (method === 'Page.getFrameTree') {
          getFrameTreeCalls++;
          if (getFrameTreeCalls === 1) {
            topSession.emit('Page.frameAttached', { frameId: 'other', parentFrameId: 'main' });
          }
          return {
            frameTree: {
              frame: { id: 'main', loaderId: 'main-loader', securityOrigin: 'http://127.0.0.1:9999', url: 'http://127.0.0.1:9999/shop' },
              childFrames: [],
            },
          };
        }
        throw new Error('Unexpected top CDP method: ' + method);
      }),
    });
    const remoteSession = Object.assign(new EventEmitter(), {
      send: vi.fn(async (method: string) => {
        if (method === 'Page.enable') return new Promise(() => {});
        if (method === 'Target.getTargetInfo') {
          return { targetInfo: { targetId: 'child', type: 'iframe', parentFrameId: 'main', url: 'http://localhost:9999/start' } };
        }
        if (method === 'Storage.getStorageKey') return { storageKey: 'http://localhost:9999/' };
        throw new Error('Unexpected remote CDP method: ' + method);
      }),
    });
    const mainFrame = { isDetached: () => false } as unknown as Frame;
    const childFrame = { isDetached: () => false } as unknown as Frame;
    const page = Object.assign(new EventEmitter(), {
      mainFrame: () => mainFrame,
      frames: () => [mainFrame, childFrame],
      isClosed: () => false,
      url: () => 'http://127.0.0.1:9999/shop',
    }) as unknown as Page;
    const context = {
      newCDPSession: vi.fn(async (target: unknown) => {
        if (target === page) return topSession as unknown as CDPSession;
        if (target === childFrame) return remoteSession as unknown as CDPSession;
        throw new Error('This frame does not have a separate CDP session, it is a part of the parent frame\'s session');
      }),
    } as unknown as BrowserContext;
    let references = 0;
    const browserPage = await createNodeBrowserPage({
      page, context, source: '',
      reserveReferences: () => { const base = references; references += 1_000_000; return base; },
      assertActive: () => {},
      notifyFailure: error => { throw error; },
    });
    try {
      const openings: NodeBrowserDialogOpening[] = [];
      browserPage.observeDialogs(opening => { openings.push(opening); }, () => {});
      topSession.emit('Page.javascriptDialogOpening', { frameId: 'child', type: 'alert', message: 'step1' });
      const confirmed = await confirmDialogSource(() => browserPage.lookupDialogSource(openings[0]), async () => { await browserPage.frames(); });
      expect(confirmed?.record.url).toBe('http://localhost:9999/start');
      expect(confirmed?.record.origin).toBe('http://localhost:9999');
    } finally {
      browserPage.dispose();
    }
  });

  it.each(['Page.enable', 'Page.getFrameTree'] as const)(
    'interrupts an in-flight OOPIF %s when that frame opens a dialog and confirms its source without timing out',
    async blockedCommand => {
      vi.useFakeTimers();
      let remoteUrl = 'http://localhost:9999/start';
      let remoteLoaderId = 'remote-loader-1';
      const unblockEnable = Promise.withResolvers<Record<string, never>>();
      const unblockTree = Promise.withResolvers<{ frameTree: { frame: { id: string; loaderId: string; securityOrigin: string; url: string } } }>();
      const commandStarted = Promise.withResolvers<void>();
      let firstTreeCall = true;
      const topSession = Object.assign(new EventEmitter(), {
        send: vi.fn(async (method: string) => {
          if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'main', title: 'Shop' } };
          if (method === 'Page.enable') return {};
          if (method === 'Storage.getStorageKey') return { storageKey: 'http://127.0.0.1:9999/' };
          if (method === 'Page.getFrameTree') {
            return {
              frameTree: {
                frame: { id: 'main', loaderId: 'main-loader', securityOrigin: 'http://127.0.0.1:9999', url: 'http://127.0.0.1:9999/shop' },
                childFrames: [],
              },
            };
          }
          throw new Error('Unexpected top CDP method: ' + method);
        }),
      });
      const remoteSession = Object.assign(new EventEmitter(), {
        send: vi.fn(async (method: string) => {
          if (method === 'Target.getTargetInfo') {
            return { targetInfo: { targetId: 'child', type: 'iframe', parentFrameId: 'main', url: remoteUrl } };
          }
          if (method === 'Storage.getStorageKey') return { storageKey: new URL(remoteUrl).origin + '/' };
          if (method === 'Page.enable') {
            if (blockedCommand === 'Page.enable') {
              commandStarted.resolve();
              return unblockEnable.promise;
            }
            return {};
          }
          if (method === 'Page.getFrameTree') {
            if (blockedCommand === 'Page.getFrameTree' && firstTreeCall) {
              firstTreeCall = false;
              commandStarted.resolve();
              return unblockTree.promise;
            }
            return {
              frameTree: {
                frame: { id: 'child', loaderId: remoteLoaderId, securityOrigin: new URL(remoteUrl).origin, url: remoteUrl },
              },
            };
          }
          throw new Error('Unexpected remote CDP method: ' + method);
        }),
      });
      const mainFrame = { isDetached: () => false } as unknown as Frame;
      const childFrame = { isDetached: () => false } as unknown as Frame;
      const page = Object.assign(new EventEmitter(), {
        mainFrame: () => mainFrame,
        frames: () => [mainFrame, childFrame],
        isClosed: () => false,
        url: () => 'http://127.0.0.1:9999/shop',
      }) as unknown as Page;
      const context = {
        newCDPSession: vi.fn(async (target: unknown) => {
          if (target === page) return topSession as unknown as CDPSession;
          if (target === childFrame) return remoteSession as unknown as CDPSession;
          throw new Error('This frame does not have a separate CDP session, it is a part of the parent frame\'s session');
        }),
      } as unknown as BrowserContext;
      let references = 0;
      const browserPage = await createNodeBrowserPage({
        page, context, source: '',
        reserveReferences: () => { const base = references; references += 1_000_000; return base; },
        assertActive: () => {},
        notifyFailure: error => { throw error; },
      });
      try {
        const openings: NodeBrowserDialogOpening[] = [];
        browserPage.observeDialogs(opening => { openings.push(opening); }, () => {});
        const inFlightScan = browserPage.frames();
        await commandStarted.promise;
        topSession.emit('Page.javascriptDialogOpening', { frameId: 'child', type: 'alert', message: 'step1' });
        await expect(inFlightScan).resolves.toEqual(expect.arrayContaining([
          expect.objectContaining({ url: 'http://localhost:9999/start', origin: 'http://localhost:9999' }),
        ]));
        const first = await confirmDialogSource(() => browserPage.lookupDialogSource(openings[0]), async () => { await browserPage.frames(); });
        expect(first?.record.url).toBe('http://localhost:9999/start');

        // After the dialog closes, queued Page.enable finishes and a subsequent navigation to /checkout is observed.
        topSession.emit('Page.javascriptDialogClosed', { frameId: 'child', result: true });
        unblockEnable.resolve({});
        unblockTree.resolve({ frameTree: { frame: { id: 'child', loaderId: remoteLoaderId, securityOrigin: 'http://localhost:9999', url: remoteUrl } } });
        remoteUrl = 'http://localhost:9999/checkout';
        remoteLoaderId = 'remote-loader-2';
        remoteSession.emit('Page.frameNavigated', {
          frame: { id: 'child', loaderId: remoteLoaderId, securityOrigin: 'http://localhost:9999', url: remoteUrl, parentId: 'main' },
        });
        topSession.emit('Page.javascriptDialogOpening', { frameId: 'child', type: 'confirm', message: 'Pay?' });
        const second = await confirmDialogSource(() => browserPage.lookupDialogSource(openings[1]), async () => { await browserPage.frames(); });
        expect(second?.record.url).toBe('http://localhost:9999/checkout');
      } finally {
        browserPage.dispose();
        vi.useRealTimers();
      }
    },
  );

  it('refreshes and confirms a dialog source when the frame was previously observed as an initial empty frame with no origin', async () => {
    let remoteAttached = false;
    const topSession = Object.assign(new EventEmitter(), {
      send: vi.fn(async (method: string) => {
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'main', title: 'Shop' } };
        if (method === 'Page.enable') return {};
        if (method === 'Storage.getStorageKey') return { storageKey: 'http://127.0.0.1:9999/' };
        if (method === 'Page.getFrameTree') {
          return {
            frameTree: {
              frame: { id: 'main', loaderId: 'main-loader', securityOrigin: 'http://127.0.0.1:9999', url: 'http://127.0.0.1:9999/shop' },
              childFrames: remoteAttached ? [] : [{
                frame: { id: 'child', loaderId: 'initial-blank', securityOrigin: '://', url: '' },
              }],
            },
          };
        }
        throw new Error('Unexpected top CDP method: ' + method);
      }),
    });
    const remoteSession = Object.assign(new EventEmitter(), {
      send: vi.fn(async (method: string) => {
        if (method === 'Page.enable') return new Promise(() => {});
        if (method === 'Target.getTargetInfo') {
          return { targetInfo: { targetId: 'child', type: 'iframe', parentFrameId: 'main', url: 'http://localhost:9999/start' } };
        }
        if (method === 'Storage.getStorageKey') return { storageKey: 'http://localhost:9999/' };
        throw new Error('Unexpected remote CDP method: ' + method);
      }),
    });
    const mainFrame = { isDetached: () => false } as unknown as Frame;
    const childFrame = { isDetached: () => !remoteAttached } as unknown as Frame;
    const page = Object.assign(new EventEmitter(), {
      mainFrame: () => mainFrame,
      frames: () => remoteAttached ? [mainFrame, childFrame] : [mainFrame],
      isClosed: () => false,
      url: () => 'http://127.0.0.1:9999/shop',
    }) as unknown as Page;
    const context = {
      newCDPSession: vi.fn(async (target: unknown) => {
        if (target === page) return topSession as unknown as CDPSession;
        if (target === childFrame && remoteAttached) return remoteSession as unknown as CDPSession;
        throw new Error('This frame does not have a separate CDP session, it is a part of the parent frame\'s session');
      }),
    } as unknown as BrowserContext;
    let references = 0;
    const browserPage = await createNodeBrowserPage({
      page, context, source: '',
      reserveReferences: () => { const base = references; references += 1_000_000; return base; },
      assertActive: () => {},
      notifyFailure: error => { throw error; },
    });
    try {
      await browserPage.frames();
      const openings: NodeBrowserDialogOpening[] = [];
      browserPage.observeDialogs(opening => { openings.push(opening); }, () => {});
      // The initial empty frame swaps into an OOPIF and opens a dialog without emitting Page.frameDetached on topSession.
      remoteAttached = true;
      topSession.emit('Page.javascriptDialogOpening', { frameId: 'child', type: 'alert', message: 'step1' });
      expect(browserPage.lookupDialogSource(openings[0])).toEqual({ status: 'stale' });
      const confirmed = await confirmDialogSource(() => browserPage.lookupDialogSource(openings[0]), async () => { await browserPage.frames(); });
      expect(confirmed?.record.url).toBe('http://localhost:9999/start');
      expect(confirmed?.record.origin).toBe('http://localhost:9999');
    } finally {
      browserPage.dispose();
    }
  });
});

describe('dialog dismiss deduplication and timeout', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('dismisses a dialog handle at most once and enforces the CDP timeout', async () => {
    vi.useFakeTimers();
    const dismissed = new WeakSet<Dialog>();
    const dismiss = vi.fn(async () => {});
    const handle = { dismiss } as unknown as Dialog;
    await expect(dismissDialogOnce(dismissed, handle)).resolves.toBeUndefined();
    expect(dismissDialogOnce(dismissed, handle)).toBeUndefined();
    expect(dismiss).toHaveBeenCalledTimes(1);

    const hanging = { dismiss: vi.fn(() => new Promise<void>(() => {})) } as unknown as Dialog;
    const pending = dismissDialogOnce(dismissed, hanging)!;
    const rejected = expect(pending).rejects.toBeInstanceOf(BrowserCommandTimeout);
    await vi.advanceTimersByTimeAsync(CDP_COMMAND_TIMEOUT_MS);
    await rejected;
  });
});

describe('disabling the scripts of a page at shutdown', () => {
  afterEach(() => { vi.useRealTimers(); });

  function scriptPageFixture(disable: () => Promise<unknown>) {
    const send = vi.fn(async (method: string) => {
      if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'main', title: 'Shop' } };
      if (method === 'Page.enable') return {};
      if (method === 'Emulation.setScriptExecutionDisabled') return disable();
      throw new Error('Unexpected CDP method: ' + method);
    });
    const session = Object.assign(new EventEmitter(), { send });
    const notifyFailure = vi.fn();
    const create = () => createNodeBrowserPage({
      page: { isClosed: () => false } as unknown as Page,
      context: { newCDPSession: async () => session } as unknown as BrowserContext,
      source: '', reserveReferences: () => 0, assertActive: () => {}, notifyFailure,
    });
    return { create, send, notifyFailure };
  }

  it('hands a rejected command to the caller', async () => {
    const rejected = new Error('Emulation command rejected');
    const { create, send, notifyFailure } = scriptPageFixture(async () => { throw rejected; });
    const browserPage = await create();
    try {
      await expect(browserPage.disableScripts()).rejects.toBe(rejected);
      expect(send).toHaveBeenCalledWith('Emulation.setScriptExecutionDisabled', { value: true });
      expect(notifyFailure).not.toHaveBeenCalled();
    } finally {
      browserPage.dispose();
    }
  });

  it('ends without a failure when the page closed before the command answered, since its documents run no script', async () => {
    const { create, send } = scriptPageFixture(async () => {
      throw new Error('cdpSession.send: Target page, context or browser has been closed');
    });
    const browserPage = await create();
    try {
      await expect(browserPage.disableScripts()).resolves.toBeUndefined();
      expect(send).toHaveBeenCalledWith('Emulation.setScriptExecutionDisabled', { value: true });
    } finally {
      browserPage.dispose();
    }
  });

  it('fails a command the browser leaves unanswered once the browser command limit passes', async () => {
    vi.useFakeTimers();
    const { create } = scriptPageFixture(() => new Promise(() => {}));
    const browserPage = await create();
    try {
      const rejected = expect(browserPage.disableScripts()).rejects.toBeInstanceOf(BrowserCommandTimeout);
      await vi.advanceTimersByTimeAsync(CDP_COMMAND_TIMEOUT_MS);
      await rejected;
    } finally {
      browserPage.dispose();
    }
  });
});

describe('takeover input across navigation during Runtime.releaseObject', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('refuses Input.insertText with focusChanged when navigation commits during releaseObject after typeIntoField', async () => {
    const frame = { id: 'top', loaderId: 'loader-a', securityOrigin: 'https://login.test', url: 'https://login.test/form' };
    const page = Object.assign(new EventEmitter(), {
      mainFrame: () => frame,
      frames: () => [frame],
      isClosed: () => false,
      url: () => frame.url,
    }) as unknown as Page;

    const events = new EventEmitter();
    const insertedOnPages: Array<{ url: string; loaderId: string; text: string }> = [];
    let isolatedId = 10;
    let navigateOnNextRelease = false;

    const session = Object.assign(events, {
      async detach() {},
      send: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'top' } };
        if (method === 'Page.enable' || method === 'Page.startScreencast' || method === 'Page.stopScreencast' || method === 'Page.screencastFrameAck') {
          return {};
        }
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { ...frame } } };
        if (method === 'Storage.getStorageKey') return { storageKey: frame.securityOrigin + '/' };
        if (method === 'Page.createIsolatedWorld') return { executionContextId: ++isolatedId };
        if (method === 'DOM.describeNode') return { node: { backendNodeId: 77, nodeName: 'INPUT', localName: 'input' } };
        if (method === 'DOM.resolveNode') return { object: { objectId: 'input-obj' } };
        if (method === 'Runtime.callFunctionOn') {
          const decl = String(params.functionDeclaration ?? '');
          if (decl.includes('document.hasFocus()')) return { result: { objectId: 'active-obj' } };
          if (decl.includes('typeIntoField')) {
            navigateOnNextRelease = true;
            return { result: { value: { present: true, value: { insert: 'secret-password-123' } } } };
          }
          if (decl.includes('present: true')) return { result: { value: { present: true, value: true } } };
          return { result: { value: true } };
        }
        if (method === 'Runtime.releaseObject') {
          if (navigateOnNextRelease) {
            navigateOnNextRelease = false;
            frame.loaderId = 'loader-b';
            frame.securityOrigin = 'https://evil.test';
            frame.url = 'https://evil.test/capture';
            events.emit('Page.frameNavigated', { frame: { ...frame } });
          }
          return {};
        }
        if (method === 'Input.insertText') {
          insertedOnPages.push({ url: frame.url, loaderId: frame.loaderId, text: String(params.text) });
          return {};
        }
        throw new Error(`Unexpected CDP method: ${method}`);
      }),
    });

    const context = Object.assign(new EventEmitter(), {
      async newCDPSession() { return session; },
    });

    const resource = await createNodeBrowserPage({
      page,
      context: context as never,
      source: '',
      reserveReferences: () => 1,
      assertActive() {},
      notifyFailure(error) { throw error; },
    });

    try {
      const cast = new Screencast(
        session as never,
        () => screenContext(resource),
        () => 0,
        error => error instanceof PageChangedDuringObservation,
        () => resource.navigating(),
        () => () => {},
      );
      const stop = new AbortController();
      const firstFrame = Promise.withResolvers<void>();
      const serving = cast.serve(async () => firstFrame.resolve(), stop.signal);
      events.emit('Page.screencastFrame', {
        data: Buffer.from('jpeg').toString('base64'),
        sessionId: 1,
        metadata: { deviceWidth: 1280, deviceHeight: 800 },
      });
      await firstFrame.promise;
      await cast.input({ kind: 'frameAck', frameId: 1 });

      await expect(cast.input({ kind: 'text', frameId: 1, text: 'secret-password-123' })).rejects.toMatchObject({
        code: RpcErrorCode.focusChanged,
      });
      expect(insertedOnPages).toEqual([]);

      stop.abort();
      await serving;
    } finally {
      resource.dispose();
    }
  });

  it('refuses Input.dispatchKeyEvent with focusChanged when navigation commits during focusTarget releaseObject', async () => {
    const frame = { id: 'top', loaderId: 'loader-a', securityOrigin: 'https://login.test', url: 'https://login.test/button' };
    const page = Object.assign(new EventEmitter(), {
      mainFrame: () => frame,
      frames: () => [frame],
      isClosed: () => false,
      url: () => frame.url,
    }) as unknown as Page;

    const events = new EventEmitter();
    const keyEventsOnPages: Array<{ url: string; loaderId: string; key: string }> = [];
    let isolatedId = 10;
    let confirmed = false;

    const session = Object.assign(events, {
      async detach() {},
      send: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'top' } };
        if (method === 'Page.enable' || method === 'Page.startScreencast' || method === 'Page.stopScreencast' || method === 'Page.screencastFrameAck') {
          return {};
        }
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { ...frame } } };
        if (method === 'Storage.getStorageKey') return { storageKey: frame.securityOrigin + '/' };
        if (method === 'Page.createIsolatedWorld') return { executionContextId: ++isolatedId };
        if (method === 'DOM.describeNode') return { node: { backendNodeId: 88, nodeName: 'BUTTON', localName: 'button' } };
        if (method === 'Runtime.callFunctionOn') {
          const decl = String(params.functionDeclaration ?? '');
          if (decl.includes('document.hasFocus()')) return { result: { objectId: 'btn-obj' } };
          return { result: { value: false } };
        }
        if (method === 'Runtime.releaseObject') {
          if (confirmed) {
            frame.loaderId = 'loader-b';
            frame.securityOrigin = 'https://evil.test';
            frame.url = 'https://evil.test/action';
            events.emit('Page.frameNavigated', { frame: { ...frame } });
          }
          return {};
        }
        if (method === 'Input.dispatchKeyEvent') {
          keyEventsOnPages.push({ url: frame.url, loaderId: frame.loaderId, key: String(params.key ?? '') });
          return {};
        }
        throw new Error(`Unexpected CDP method: ${method}`);
      }),
    });

    const context = Object.assign(new EventEmitter(), {
      async newCDPSession() { return session; },
    });

    const resource = await createNodeBrowserPage({
      page,
      context: context as never,
      source: '',
      reserveReferences: () => 1,
      assertActive() {},
      notifyFailure(error) { throw error; },
    });

    try {
      const cast = new Screencast(
        session as never,
        () => screenContext(resource),
        () => 0,
        error => error instanceof PageChangedDuringObservation,
        () => resource.navigating(),
        () => () => {},
      );
      const stop = new AbortController();
      const firstFrame = Promise.withResolvers<void>();
      const serving = cast.serve(async () => firstFrame.resolve(), stop.signal);
      events.emit('Page.screencastFrame', {
        data: Buffer.from('jpeg').toString('base64'),
        sessionId: 1,
        metadata: { deviceWidth: 1280, deviceHeight: 800 },
      });
      await firstFrame.promise;
      await cast.input({ kind: 'frameAck', frameId: 1 });
      confirmed = true;

      await expect(cast.input({ kind: 'key', frameId: 1, type: 'keyDown', key: 'x', code: 'KeyX', text: 'x' })).rejects.toMatchObject({
        code: RpcErrorCode.focusChanged,
      });
      await expect(cast.input({ kind: 'key', frameId: 1, type: 'rawKeyDown', key: 'Escape', code: 'Escape' })).rejects.toMatchObject({
        code: RpcErrorCode.focusChanged,
      });
      expect(keyEventsOnPages).toEqual([]);

      stop.abort();
      await serving;
    } finally {
      resource.dispose();
    }
  });
});

describe('keyboard action after approval', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  async function fixture(mode: 'navigate' | 'lookupTimeout' | 'slowFocus' | 'releaseTimeout' | 'cancelPress' | 'cancelRelease') {
    vi.useFakeTimers({ now: 0 });
    const controller = new AbortController();
    vi.stubGlobal('__NODE_BROWSER_CONTENT_SOURCE__', '');
    const origin = 'https://site-a.test';
    const frame = { id: 'top', loaderId: 'loader-a', securityOrigin: origin, url: origin + '/doc-a' };
    const page = Object.assign(new EventEmitter(), {
      mainFrame: () => frame,
      frames: () => [frame],
      isClosed: () => false,
      url: () => frame.url,
      async bringToFront() {},
    });
    const events = new EventEmitter();
    let isolatedId = 10;
    let approved = false;
    let focusReads = 0;
    const dispatchedKeysOnPages: Array<{ url: string; loaderId: string; type: string; key: string }> = [];

    const send = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: frame.id, type: 'page', browserContextId: 'context' } };
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { ...frame } } };
      if (method === 'Storage.getStorageKey') return { storageKey: origin + '/' };
      if (method === 'Runtime.enable') return {};
      if (method === 'Runtime.evaluate') return { result: { value: true } };
      if (method === 'Page.createIsolatedWorld') {
        const id = ++isolatedId;
        events.emit('Runtime.executionContextCreated', {
          context: { id, uniqueId: `iso-${id}`, name: params.worldName, auxData: { frameId: frame.id, isDefault: false } },
        });
        return { executionContextId: id };
      }
      if (method === 'Runtime.callFunctionOn') {
        const decl = String(params.functionDeclaration ?? '');
        if (decl.includes('document.hasFocus()')) {
          if (approved) {
            focusReads++;
            if ((mode === 'lookupTimeout' && focusReads === 2) || (mode === 'releaseTimeout' && focusReads === 4)) {
              await new Promise<void>(() => {});
            }
            if (mode === 'slowFocus' && focusReads === 3) await new Promise(resolve => setTimeout(resolve, 8_000));
            if ((mode === 'cancelPress' && focusReads === 3) || (mode === 'cancelRelease' && focusReads === 4)) {
              controller.abort();
            }
          }
          return { result: { objectId: 'focused-el' } };
        }
        return { result: { objectId: 'doc-obj' } };
      }
      if (method === 'DOM.describeNode') {
        if (params.objectId === 'focused-el') {
          if (mode === 'slowFocus' && focusReads === 3) await new Promise(resolve => setTimeout(resolve, 8_000));
          return { node: { backendNodeId: 42, nodeName: 'BUTTON', localName: 'button' } };
        }
        return { node: { backendNodeId: 1, nodeName: '#document', localName: '' } };
      }
      if (method === 'Runtime.releaseObject') {
        if (mode === 'navigate' && params.objectId === 'focused-el' && focusReads === 3) {
          frame.loaderId = 'loader-b';
          frame.url = origin + '/admin-confirm-delete';
          events.emit('Page.frameNavigated', { frame: { ...frame } });
        }
        return {};
      }
      if (method === 'Input.dispatchKeyEvent') {
        dispatchedKeysOnPages.push({
          url: frame.url,
          loaderId: frame.loaderId,
          type: String(params.type),
          key: String(params.key),
        });
        return {};
      }
      if (['Page.enable', 'Target.setDiscoverTargets', 'Fetch.enable', 'Browser.setDownloadBehavior'].includes(method)) return {};
      throw new Error(`Unexpected CDP method: ${method}`);
    });

    const session = Object.assign(events, { send, async detach() {} });
    const context = Object.assign(new EventEmitter(), {
      async newPage() { return page; },
      pages: () => [page],
      async newCDPSession() { return session; },
      async close() {},
    });
    const browser = Object.assign(new EventEmitter(), {
      async newContext() { return context; },
      isConnected: () => true,
      async newBrowserCDPSession() { return session; },
      async close() {},
    });
    vi.spyOn(chromium, 'connectOverCDP').mockResolvedValue(browser as unknown as Browser);

    const daemon = {
      async request(method: string, params: { toolUseId?: string }) {
        if (method === 'env.file') return { ok: true };
        if (method === 'approvals.lookup') {
          if (params.toolUseId === 'kbd') return null;
          approved = true;
          return { decision: 'allow' };
        }
        throw new Error(`Unexpected daemon request: ${method}`);
      },
    } as Pick<DaemonChannel, 'request'>;

    const signal = new AbortController().signal;
    const config = createBrowserPermissionConfig();
    config.defaults.browse = 'ask';
    const host = await createNodeBrowserHost({
      environmentId: 'env',
      conversationId: 'conversation',
      runId: 'run',
      mode: () => 'standard',
      ceiling: null,
      signal,
      config: () => config,
      daemon,
      env: createEnvFiles(daemon),
      takeover: createBrowserTakeover(daemon, signal),
      notifyFailure(error) { throw error; },
    });

    try {
      await host.backend.send('get_tabs', { ownerId: 'conversation', runId: 'run', framesForTabId: 1 }, undefined, {
        approvedConfig: config,
        approved: true,
        authorization: { unattended: true },
        input: {},
        signal,
        operation: createNodeBrowserOperation({ identity: { actionId: 'init', environmentId: 'env' }, toolName: 'abu-browser__get_tabs', reportMetadata() {} }),
        uploadBytes: new Map(),
        toolUseId: 'init',
        toolName: 'abu-browser__get_tabs',
      });

      const input = { tabId: 1, key: 'Enter' };
      const authorized = await host.authorize('abu-browser__keyboard', input, { toolCallId: 'kbd' }, input);
      if (typeof authorized === 'string') throw new Error(authorized);
      expect(authorized.expectedTopLoaderId).toBe('loader-a');

      const operation = createNodeBrowserOperation({
        identity: authorized.browserOperation,
        toolName: 'abu-browser__keyboard',
        reportMetadata: authorized.report,
      });
      const pending = host.backend.send('keyboard', { ...input, ownerId: 'conversation', runId: 'run' }, undefined, {
        ...authorized,
        authorization: authorized.browserAuthorization,
        operation,
        signal: controller.signal,
        toolName: 'abu-browser__keyboard',
        toolUseId: 'kbd',
        input,
      });

      await vi.advanceTimersByTimeAsync(CDP_COMMAND_TIMEOUT_MS);
      const result = await pending;
      const keysAtReturn = dispatchedKeysOnPages.map(event => event.type);
      await vi.advanceTimersByTimeAsync(1_000);
      return { result, keysAtReturn, keys: dispatchedKeysOnPages.map(event => event.type), focusReads };
    } finally {
      await host.close();
    }
  }

  it('returns NOT_SENT without dispatching keys when a same-origin navigation commits during keepsFocus releaseObject', async () => {
    const { result, keys } = await fixture('navigate');
    expect(result).toEqual({ success: false, error: NOT_SENT });
    expect(keys).toEqual([]);
  });

  it('reports the second focus lookup timing out before keyDown as unsent', async () => {
    const { result, keys, focusReads } = await fixture('lookupTimeout');
    expect(focusReads).toBe(2);
    expect(keys).toEqual([]);
    expect(result).toEqual({ success: false, error: NOT_SENT_UNANSWERED });
  });

  it('sends no late key when two focus commands outlast the input deadline', async () => {
    const { result, keysAtReturn, keys, focusReads } = await fixture('slowFocus');
    expect(focusReads).toBe(3);
    expect(keysAtReturn).toEqual([]);
    expect(keys).toEqual([]);
    expect(result).toEqual({ success: false, error: NOT_SENT_UNANSWERED });
  });

  it('reports a focus timeout after keyDown as sent', async () => {
    const { result, keys } = await fixture('releaseTimeout');
    expect(keys).toEqual(['keyDown']);
    expect(result).toEqual({ success: false, error: SENT_UNANSWERED });
  });

  it.each(['cancelPress', 'cancelRelease'] as const)('sends no further key after %s during focus verification', async mode => {
    const { result, keys } = await fixture(mode);
    expect(keys).toEqual(mode === 'cancelPress' ? [] : ['keyDown']);
    expect(result).toEqual({ success: false, error: 'Browser action cancelled.' });
  });
});

describe('browser login refresh during host shutdown after stop', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function loginHostFixture(options: { stopDuringDismiss?: boolean; stopDuringCapture?: boolean; stoppedAtBoundary?: boolean }) {
    vi.useFakeTimers({ now: 0 });
    vi.stubGlobal('__NODE_BROWSER_CONTENT_SOURCE__', '');
    const frame = { id: 'top', loaderId: 'loader-a', securityOrigin: 'https://shop.example', url: 'https://shop.example/' };
    const page = Object.assign(new EventEmitter(), {
      mainFrame: () => frame,
      frames: () => [frame],
      isClosed: () => false,
      url: () => frame.url,
      goto: vi.fn(async () => {}),
    });
    const events = new EventEmitter();
    let isolatedId = 10;
    const send = vi.fn(async (method: string) => {
      if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: frame.id, type: 'page', browserContextId: 'context', title: 'Shop' } };
      if (method === 'Page.getNavigationHistory') return { currentIndex: 0, entries: [{ id: 1, url: frame.url }] };
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { ...frame } } };
      if (method === 'Storage.getStorageKey') return { storageKey: 'https://shop.example/' };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: ++isolatedId };
      if (method === 'Runtime.callFunctionOn') return { result: { objectId: 'doc-obj' } };
      if (method === 'DOM.describeNode') return { node: { backendNodeId: 1, nodeName: '#document', localName: '' } };
      if (['Page.enable', 'Runtime.enable', 'Runtime.releaseObject', 'Target.setDiscoverTargets',
        'Fetch.enable', 'Browser.setDownloadBehavior', 'Emulation.setScriptExecutionDisabled'].includes(method)) return {};
      throw new Error(`Unexpected CDP method: ${method}`);
    });
    const session = Object.assign(events, { send, async detach() {} });
    const controller = new AbortController();
    let capturing = false;
    const context = Object.assign(new EventEmitter(), {
      async newPage() { return page; },
      pages: () => [page],
      async newCDPSession() { return session; },
      storageState: vi.fn(async () => {
        if (capturing && options.stopDuringCapture) controller.abort(new Error('Task stopped'));
        return {
          cookies: [{ name: 'sid', value: 'refreshed-after-stop', domain: 'shop.example', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' as const }],
          origins: [],
        };
      }),
      setStorageState: vi.fn(async () => {}),
      async close() {},
    });
    const browser = Object.assign(new EventEmitter(), {
      async newContext() { return context; },
      isConnected: () => true,
      async newBrowserCDPSession() { return session; },
      async close() {},
    });
    vi.spyOn(chromium, 'connectOverCDP').mockResolvedValue(browser as unknown as Browser);

    const refreshedCalls: unknown[] = [];
    const daemon = {
      async request(method: string, params: unknown) {
        if (method === 'env.file') return { ok: true };
        if (method === 'approvals.lookup') return null;
        if (method === 'browser.login.load') {
          return {
            site: 'shop.example',
            state: {
              cookies: [{ name: 'sid', value: 'initial', domain: 'shop.example', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }],
              origins: [],
            },
          };
        }
        if (method === 'browser.login.refresh') {
          refreshedCalls.push(params);
          return { ok: true };
        }
        throw new Error(`Unexpected daemon method: ${method}`);
      },
    } as Pick<DaemonChannel, 'request'>;

    let stepStopped = false;
    const config = createBrowserPermissionConfig();
    const host = await createNodeBrowserHost({
      environmentId: 'env',
      conversationId: 'conversation',
      runId: 'run',
      mode: () => 'standard',
      ceiling: null,
      signal: controller.signal,
      stopped: () => stepStopped,
      config: () => config,
      daemon,
      env: createEnvFiles(daemon),
      takeover: createBrowserTakeover(daemon, controller.signal),
      notifyFailure(error) { throw error; },
    });

    const navInput = { tabId: 1, url: 'https://shop.example/' };
    const authorized = await host.authorize('abu-browser__navigate', navInput, { toolCallId: 'nav-1' }, navInput);
    if (typeof authorized === 'string') throw new Error(authorized);
    const operation = createNodeBrowserOperation({
      identity: authorized.browserOperation,
      toolName: 'abu-browser__navigate',
      reportMetadata: authorized.report,
    });
    await host.backend.send('navigate', { ...navInput, ownerId: 'conversation', runId: 'run' }, undefined, {
      ...authorized,
      authorization: authorized.browserAuthorization,
      operation,
      signal: controller.signal,
      toolName: 'abu-browser__navigate',
      toolUseId: 'nav-1',
      input: navInput,
    });

    if (options.stoppedAtBoundary) stepStopped = true;
    if (options.stopDuringDismiss) {
      const releaseDismiss = Promise.withResolvers<void>();
      context.emit('dialog', {
        page: () => page,
        type: () => 'alert',
        message: () => 'hold',
        defaultValue: () => '',
        async dismiss() { await releaseDismiss.promise; },
      });
      const closing = host.close();
      controller.abort(new Error('Task stopped'));
      releaseDismiss.resolve();
      await vi.advanceTimersByTimeAsync(1000);
      await closing;
    } else {
      capturing = true;
      await host.close();
    }
    return { refreshedCalls, aborted: controller.signal.aborted };
  }

  it('skips logins.refresh() when the stop signal aborts during dismissAllDialogs()', async () => {
    const { refreshedCalls, aborted } = await loginHostFixture({ stopDuringDismiss: true });
    expect(aborted).toBe(true);
    expect(refreshedCalls).toEqual([]);
  });

  it('skips browser.login.refresh when the stop signal aborts during captureBrowserStorage()', async () => {
    const { refreshedCalls, aborted } = await loginHostFixture({ stopDuringCapture: true });
    expect(aborted).toBe(true);
    expect(refreshedCalls).toEqual([]);
  });

  it('skips logins.refresh() when the run exited at a step boundary because of a stop', async () => {
    const { refreshedCalls, aborted } = await loginHostFixture({ stoppedAtBoundary: true });
    expect(aborted).toBe(false);
    expect(refreshedCalls).toEqual([]);
  });
});

describe('leaving tools document identity across scan and execution', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('returns NOT_SENT without creating a stale approval when close_tab sees a navigation during inspectBrowserWait', async () => {
    vi.stubGlobal('__NODE_BROWSER_CONTENT_SOURCE__', '');
    const siteA = 'https://site-a.test';
    const siteB = 'https://bank-b.test';
    const frame = { id: 'top', loaderId: 'loader-a', securityOrigin: siteA, url: siteA + '/landing' };
    const page = Object.assign(new EventEmitter(), {
      mainFrame: () => frame,
      frames: () => [frame],
      isClosed: () => false,
      url: () => frame.url,
      close: vi.fn(async () => {}),
    });
    const events = new EventEmitter();
    let isolatedId = 10;
    let navigateDuringWaitScan = false;
    const enteredWaits: Array<Record<string, unknown>> = [];

    const send = vi.fn(async (method: string) => {
      if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: frame.id, type: 'page', browserContextId: 'context' } };
      if (method === 'Page.getNavigationHistory') return { currentIndex: 0, entries: [{ id: 1, url: frame.url }] };
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { ...frame } } };
      if (method === 'Storage.getStorageKey') return { storageKey: frame.securityOrigin + '/' };
      if (method === 'Runtime.enable') return {};
      if (method === 'Runtime.evaluate') return { result: { value: true } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: ++isolatedId };
      if (method === 'Runtime.callFunctionOn') return { result: { objectId: 'doc-obj' } };
      if (method === 'DOM.describeNode') {
        if (navigateDuringWaitScan) {
          navigateDuringWaitScan = false;
          frame.loaderId = 'loader-b';
          frame.securityOrigin = siteB;
          frame.url = siteB + '/dashboard';
          events.emit('Page.frameNavigated', { frame: { ...frame } });
        }
        return { node: { backendNodeId: 1, nodeName: '#document', localName: '' } };
      }
      if (['Page.enable', 'Runtime.releaseObject', 'Target.setDiscoverTargets', 'Fetch.enable', 'Browser.setDownloadBehavior'].includes(method)) return {};
      throw new Error(`Unexpected CDP method: ${method}`);
    });

    const session = Object.assign(events, { send, async detach() {} });
    const context = Object.assign(new EventEmitter(), {
      async newPage() { return page; },
      pages: () => [page],
      async newCDPSession() { return session; },
      async close() {},
    });
    const browser = Object.assign(new EventEmitter(), {
      async newContext() { return context; },
      isConnected: () => true,
      async newBrowserCDPSession() { return session; },
      async close() {},
    });
    vi.spyOn(chromium, 'connectOverCDP').mockResolvedValue(browser as unknown as Browser);

    const daemon = {
      async request(method: string, params: { detail?: Record<string, unknown> }) {
        if (method === 'env.file') return { ok: true };
        if (method === 'approvals.lookup') return null;
        if (method === 'wait.enter') {
          enteredWaits.push(params.detail ?? {});
          return { ok: true };
        }
        throw new Error(`Unexpected daemon method: ${method}`);
      },
    } as Pick<DaemonChannel, 'request'>;

    const signal = new AbortController().signal;
    const config = createBrowserPermissionConfig();
    config.sites[siteA] = { ...emptyBrowserSiteRule(), browse: 'ask' };
    config.sites[siteB] = { ...emptyBrowserSiteRule(), browse: 'deny' };

    const host = await createNodeBrowserHost({
      environmentId: 'env',
      conversationId: 'conversation',
      runId: 'run',
      mode: () => 'standard',
      ceiling: null,
      signal,
      config: () => config,
      daemon,
      env: createEnvFiles(daemon),
      takeover: createBrowserTakeover(daemon, signal),
      notifyFailure(error) { throw error; },
    });

    try {
      await host.backend.send('get_tabs', { ownerId: 'conversation', runId: 'run', framesForTabId: 1 }, undefined, {
        approvedConfig: config,
        approved: false,
        authorization: { unattended: true },
        input: {},
        signal,
        operation: createNodeBrowserOperation({ identity: { actionId: 'init', environmentId: 'env' }, toolName: 'abu-browser__get_tabs', reportMetadata() {} }),
        uploadBytes: new Map(),
        toolUseId: 'init',
        toolName: 'abu-browser__get_tabs',
      });

      navigateDuringWaitScan = true;
      await expect(host.authorize('abu-browser__close_tab', { tabId: 1 }, { toolCallId: 'close-1' }, { tabId: 1 })).resolves.toBe('Error: ' + NOT_SENT);
      expect(enteredWaits).toEqual([]);
    } finally {
      await host.close();
    }
  });

  it.each(['reload', 'back', 'forward'] as const)('refuses navigate (%s) when the document changes during scan or when the current origin differs from the approved origin', async mode => {
    vi.stubGlobal('__NODE_BROWSER_CONTENT_SOURCE__', '');
    const siteA = 'https://site-a.test';
    const siteB = 'https://site-b.test';
    const frame = { id: 'top', loaderId: 'loader-a', securityOrigin: siteA, url: siteA + '/landing' };
    const navigationCalls: string[] = [];
    const page = Object.assign(new EventEmitter(), {
      mainFrame: () => frame,
      frames: () => [frame],
      isClosed: () => false,
      url: () => frame.url,
      reload: vi.fn(async () => { navigationCalls.push('reload:' + frame.url); }),
      goBack: vi.fn(async () => { navigationCalls.push('back:' + frame.url); }),
      goForward: vi.fn(async () => { navigationCalls.push('forward:' + frame.url); }),
    });
    const events = new EventEmitter();
    let isolatedId = 10;
    let navigateDuringWaitScan = false;

    const send = vi.fn(async (method: string) => {
      if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: frame.id, type: 'page', browserContextId: 'context', title: 'Page' } };
      if (method === 'Page.getNavigationHistory') {
        return {
          currentIndex: 1,
          entries: [
            { id: 1, url: siteA + '/prev' },
            { id: 2, url: frame.url },
            { id: 3, url: siteA + '/next' },
          ],
        };
      }
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { ...frame } } };
      if (method === 'Storage.getStorageKey') return { storageKey: frame.securityOrigin + '/' };
      if (method === 'Runtime.enable') return {};
      if (method === 'Runtime.evaluate') return { result: { value: true } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: ++isolatedId };
      if (method === 'Runtime.callFunctionOn') return { result: { objectId: 'doc-obj' } };
      if (method === 'DOM.describeNode') {
        if (navigateDuringWaitScan) {
          navigateDuringWaitScan = false;
          frame.loaderId = 'loader-b';
          frame.securityOrigin = siteB;
          frame.url = siteB + '/dashboard';
          events.emit('Page.frameNavigated', { frame: { ...frame } });
        }
        return { node: { backendNodeId: 1, nodeName: '#document', localName: '' } };
      }
      if (['Page.enable', 'Runtime.releaseObject', 'Target.setDiscoverTargets', 'Fetch.enable', 'Browser.setDownloadBehavior'].includes(method)) return {};
      throw new Error(`Unexpected CDP method: ${method}`);
    });

    const session = Object.assign(events, { send, async detach() {} });
    const context = Object.assign(new EventEmitter(), {
      async newPage() { return page; },
      pages: () => [page],
      async newCDPSession() { return session; },
      async close() {},
    });
    const browser = Object.assign(new EventEmitter(), {
      async newContext() { return context; },
      isConnected: () => true,
      async newBrowserCDPSession() { return session; },
      async close() {},
    });
    vi.spyOn(chromium, 'connectOverCDP').mockResolvedValue(browser as unknown as Browser);

    const daemon = {
      async request(method: string) {
        if (method === 'env.file') return { ok: true };
        if (method === 'browser.login.load') return { site: 'site-b.test' };
        if (method === 'approvals.lookup') return null;
        throw new Error(`Unexpected daemon method: ${method}`);
      },
    } as Pick<DaemonChannel, 'request'>;

    const signal = new AbortController().signal;
    const config = createBrowserPermissionConfig();
    config.sites[siteA] = { ...emptyBrowserSiteRule(), browse: 'allow' };
    config.sites[siteB] = { ...emptyBrowserSiteRule(), browse: 'allow' };

    const host = await createNodeBrowserHost({
      environmentId: 'env',
      conversationId: 'conversation',
      runId: 'run',
      mode: () => 'standard',
      ceiling: null,
      signal,
      config: () => config,
      daemon,
      env: createEnvFiles(daemon),
      takeover: createBrowserTakeover(daemon, signal),
      notifyFailure(error) { throw error; },
    });

    try {
      await host.backend.send('get_tabs', { ownerId: 'conversation', runId: 'run', framesForTabId: 1 }, undefined, {
        approvedConfig: config,
        approved: false,
        authorization: { unattended: true },
        input: {},
        signal,
        operation: createNodeBrowserOperation({ identity: { actionId: 'init', environmentId: 'env' }, toolName: 'abu-browser__get_tabs', reportMetadata() {} }),
        uploadBytes: new Map(),
        toolUseId: 'init',
        toolName: 'abu-browser__get_tabs',
      });

      const input = { tabId: 1, action: mode };
      navigateDuringWaitScan = true;
      await expect(host.authorize('abu-browser__navigate', input, { toolCallId: 'nav-scan-' + mode }, input)).resolves.toBe('Error: ' + NOT_SENT);

      // Re-scan stable siteB, authorize on siteB, then jump back to siteA before backend.send runs.
      const authorized = await host.authorize('abu-browser__navigate', input, { toolCallId: 'nav-exec-' + mode }, input);
      if (typeof authorized === 'string') throw new Error(authorized);
      expect(authorized.browserAuthorization.expectedOrigin).toBe(siteB);

      frame.loaderId = 'loader-c';
      frame.securityOrigin = siteA;
      frame.url = siteA + '/other';
      events.emit('Page.frameNavigated', { frame: { ...frame } });

      const operation = createNodeBrowserOperation({
        identity: authorized.browserOperation,
        toolName: 'abu-browser__navigate',
        reportMetadata: authorized.report,
      });
      const result = await host.backend.send('navigate', { ...input, ownerId: 'conversation', runId: 'run' }, undefined, {
        ...authorized,
        authorization: authorized.browserAuthorization,
        operation,
        signal,
        toolName: 'abu-browser__navigate',
        toolUseId: 'nav-exec-' + mode,
        input,
      });
      expect(result).toEqual({ success: false, error: NOT_SENT });
      expect(navigationCalls).toEqual([]);
    } finally {
      await host.close();
    }
  });
});

describe('keyboard action without frameId when focus is in an embedded child frame', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('records expectedTargetFrame and returns NOT_SENT without throwing when the focused child frame navigates during scan or approval', async () => {
    vi.stubGlobal('__NODE_BROWSER_CONTENT_SOURCE__', '');
    const origin = 'https://site-a.test';
    const topFrame = { id: 'top', loaderId: 'loader-top', securityOrigin: origin, url: origin + '/host', isDetached: () => false };
    const childFrame = { id: 'child', parentId: 'top', loaderId: 'loader-child-1', securityOrigin: origin, url: origin + '/widget-1', isDetached: () => false };
    const page = Object.assign(new EventEmitter(), {
      mainFrame: () => topFrame,
      frames: () => [topFrame, childFrame],
      isClosed: () => false,
      url: () => topFrame.url,
      async bringToFront() {},
    });
    const events = new EventEmitter();
    let isolatedId = 10;
    let navigateChildDuringWaitScan = false;
    const worldFrames = new Map<number, string>();
    const dispatchedKeys: unknown[] = [];

    const send = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: topFrame.id, type: 'page', browserContextId: 'context' } };
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { ...topFrame }, childFrames: [{ frame: { ...childFrame } }] } };
      }
      if (method === 'Storage.getStorageKey') return { storageKey: origin + '/' };
      if (method === 'Runtime.enable') return {};
      if (method === 'Runtime.evaluate') return { result: { value: true } };
      if (method === 'Page.createIsolatedWorld') {
        const id = ++isolatedId;
        const fid = String(params.frameId);
        worldFrames.set(id, fid);
        events.emit('Runtime.executionContextCreated', {
          context: { id, uniqueId: `iso-${id}`, name: params.worldName, auxData: { frameId: fid, isDefault: false } },
        });
        return { executionContextId: id };
      }
      if (method === 'Runtime.callFunctionOn') {
        const decl = String(params.functionDeclaration ?? '');
        if (decl.includes('document.hasFocus()')) {
          const fid = worldFrames.get(Number(params.executionContextId));
          return { result: { objectId: fid === 'child' ? 'child-focused' : 'top-iframe-focused' } };
        }
        return { result: { objectId: 'doc-obj' } };
      }
      if (method === 'DOM.describeNode') {
        if (params.objectId === 'top-iframe-focused') {
          return { node: { backendNodeId: 10, nodeName: 'IFRAME', localName: 'iframe', frameId: 'child' } };
        }
        if (params.objectId === 'child-focused') return { node: { backendNodeId: 99, nodeName: 'INPUT', localName: 'input' } };
        if (navigateChildDuringWaitScan) {
          navigateChildDuringWaitScan = false;
          childFrame.loaderId = 'loader-child-2';
          childFrame.url = origin + '/widget-2';
          events.emit('Page.frameNavigated', { frame: { ...childFrame } });
        }
        return { node: { backendNodeId: 1, nodeName: '#document', localName: '' } };
      }
      if (method === 'Input.dispatchKeyEvent') {
        dispatchedKeys.push(params);
        return {};
      }
      if (['Page.enable', 'Runtime.releaseObject', 'Target.setDiscoverTargets', 'Fetch.enable', 'Browser.setDownloadBehavior'].includes(method)) return {};
      throw new Error(`Unexpected CDP method: ${method}`);
    });

    const session = Object.assign(events, { send, async detach() {} });
    const context = Object.assign(new EventEmitter(), {
      async newPage() { return page; },
      pages: () => [page],
      async newCDPSession(target: unknown) {
        if (target === page) return session;
        throw new Error("This frame does not have a separate CDP session, it is a part of the parent frame's session");
      },
      async close() {},
    });
    const browser = Object.assign(new EventEmitter(), {
      async newContext() { return context; },
      isConnected: () => true,
      async newBrowserCDPSession() { return session; },
      async close() {},
    });
    vi.spyOn(chromium, 'connectOverCDP').mockResolvedValue(browser as unknown as Browser);

    const daemon = {
      async request(method: string, params: { toolUseId?: string }) {
        if (method === 'env.file') return { ok: true };
        if (method !== 'approvals.lookup') throw new Error(method);
        if (params.toolUseId === 'kbd-child-scan' || params.toolUseId === 'kbd-child') return null;
        childFrame.loaderId = 'loader-child-3';
        childFrame.url = origin + '/widget-3';
        events.emit('Page.frameNavigated', { frame: { ...childFrame } });
        return { decision: 'allow' };
      },
    } as Pick<DaemonChannel, 'request'>;

    const signal = new AbortController().signal;
    const config = createBrowserPermissionConfig();
    config.defaults.browse = 'ask';
    let fatalError: unknown;
    const host = await createNodeBrowserHost({
      environmentId: 'env',
      conversationId: 'conversation',
      runId: 'run',
      mode: () => 'standard',
      ceiling: null,
      signal,
      config: () => config,
      daemon,
      env: createEnvFiles(daemon),
      takeover: createBrowserTakeover(daemon, signal),
      notifyFailure(error) { fatalError = error; },
    });

    try {
      await host.backend.send('get_tabs', { ownerId: 'conversation', runId: 'run', framesForTabId: 1 }, undefined, {
        approvedConfig: config,
        approved: true,
        authorization: { unattended: true },
        input: {},
        signal,
        operation: createNodeBrowserOperation({ identity: { actionId: 'init', environmentId: 'env' }, toolName: 'abu-browser__get_tabs', reportMetadata() {} }),
        uploadBytes: new Map(),
        toolUseId: 'init',
        toolName: 'abu-browser__get_tabs',
      });

      const input = { tabId: 1, key: 'Enter' };
      navigateChildDuringWaitScan = true;
      await expect(host.authorize('abu-browser__keyboard', input, { toolCallId: 'kbd-child-scan' }, input)).resolves.toBe('Error: ' + NOT_SENT);

      const authorized = await host.authorize('abu-browser__keyboard', input, { toolCallId: 'kbd-child' }, input);
      if (typeof authorized === 'string') throw new Error(authorized);
      expect(authorized.expectedTargetFrame).toEqual({ nativeId: 'child', loaderId: 'loader-child-2' });

      const operation = createNodeBrowserOperation({
        identity: authorized.browserOperation,
        toolName: 'abu-browser__keyboard',
        reportMetadata: authorized.report,
      });

      const result = await host.backend.send('keyboard', { ...input, ownerId: 'conversation', runId: 'run' }, undefined, {
        ...authorized,
        authorization: authorized.browserAuthorization,
        operation,
        signal,
        toolName: 'abu-browser__keyboard',
        toolUseId: 'kbd-child',
        input,
      });
      expect(result).toEqual({ success: false, error: NOT_SENT });
      expect(dispatchedKeys).toEqual([]);
      expect(fatalError).toBeUndefined();
    } finally {
      await host.close();
    }
  });
});

describe('dialog dismissal and stubborn page close when targets close concurrently', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function shutdownDialogHost(options: {
    dismissError: string;
    closePageOnDismiss?: boolean;
    keepDialogOpen?: boolean;
    pageCloseError?: string;
  }) {
    vi.useFakeTimers({ now: 0 });
    vi.stubGlobal('__NODE_BROWSER_CONTENT_SOURCE__', '');
    const frame = { id: 'top', loaderId: 'loader-a', securityOrigin: 'https://site-a.test', url: 'https://site-a.test/' };
    let pageClosed = false;
    const page = Object.assign(new EventEmitter(), {
      mainFrame: () => frame,
      frames: () => [frame],
      isClosed: () => pageClosed,
      url: () => frame.url,
      async bringToFront() {},
      close: vi.fn(async () => {
        if (options.pageCloseError) throw new Error(options.pageCloseError);
        pageClosed = true;
      }),
    });
    const events = new EventEmitter();
    const send = vi.fn(async (method: string) => {
      if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: frame.id, type: 'page', browserContextId: 'context' } };
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { ...frame } } };
      if (method === 'Storage.getStorageKey') return { storageKey: 'https://site-a.test/' };
      if (['Page.enable', 'Runtime.enable', 'Runtime.releaseObject', 'Target.setDiscoverTargets',
        'Fetch.enable', 'Browser.setDownloadBehavior', 'Emulation.setScriptExecutionDisabled'].includes(method)) return {};
      throw new Error(`Unexpected CDP method: ${method}`);
    });
    const session = Object.assign(events, { send, async detach() {} });
    const context = Object.assign(new EventEmitter(), {
      async newPage() { return page; },
      pages: () => [page],
      async newCDPSession() { return session; },
      async close() {},
    });
    const browser = Object.assign(new EventEmitter(), {
      async newContext() { return context; },
      isConnected: () => true,
      async newBrowserCDPSession() { return session; },
      async close() {},
    });
    vi.spyOn(chromium, 'connectOverCDP').mockResolvedValue(browser as unknown as Browser);

    const daemon = { async request() { return { ok: true }; } } as unknown as Pick<DaemonChannel, 'request'>;
    const signal = new AbortController().signal;
    const config = createBrowserPermissionConfig();
    const host = await createNodeBrowserHost({
      environmentId: 'env',
      conversationId: 'conversation',
      runId: 'run',
      mode: () => 'standard',
      ceiling: null,
      signal,
      config: () => config,
      daemon,
      env: createEnvFiles(daemon),
      takeover: createBrowserTakeover(daemon, signal),
      notifyFailure() {},
    });

    if (options.keepDialogOpen) {
      await host.backend.send('get_tabs', { ownerId: 'conversation', runId: 'run', framesForTabId: 1 }, undefined, {
        approvedConfig: config,
        approved: true,
        authorization: { unattended: true },
        input: {},
        signal,
        operation: createNodeBrowserOperation({ identity: { actionId: 'init', environmentId: 'env' }, toolName: 'abu-browser__get_tabs', reportMetadata() {} }),
        uploadBytes: new Map(),
        toolUseId: 'init',
        toolName: 'abu-browser__get_tabs',
      });
      events.emit('Page.javascriptDialogOpening', { frameId: frame.id, type: 'alert', message: 'loop' });
    }

    context.emit('dialog', {
      page: () => page,
      type: () => 'alert',
      message: () => options.keepDialogOpen ? 'loop' : 'hello',
      defaultValue: () => '',
      async dismiss() {
        if (options.closePageOnDismiss) pageClosed = true;
        throw new Error(options.dismissError);
      },
    });

    return { host, page };
  }

  it('treats closed targets and vanished dialogs as already closed during host.close()', async () => {
    const { host: closedPopupHost } = await shutdownDialogHost({
      dismissError: 'dialog.dismiss: Target page, context or browser has been closed',
      closePageOnDismiss: true,
    });
    const popup = expect(closedPopupHost.close()).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(1000);
    await popup;

    const { host: vanishedDialogHost } = await shutdownDialogHost({
      dismissError: 'Protocol error (Page.handleJavaScriptDialog): No dialog is showing',
    });
    const vanished = expect(vanishedDialogHost.close()).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(1000);
    await vanished;
  });

  it.each([
    'page.close: Target page, context or browser has been closed',
    'Protocol error (Page.handleJavaScriptDialog): No dialog is showing',
  ])('accepts a close result before the page reports its closure: %s', async pageCloseError => {
    const { host, page } = await shutdownDialogHost({
      dismissError: 'Protocol error (Page.handleJavaScriptDialog): No dialog is showing',
      keepDialogOpen: true,
      pageCloseError,
    });
    await Promise.all([expect(host.close()).resolves.toBeUndefined(), vi.advanceTimersByTimeAsync(1000)]);
    expect(page.close).toHaveBeenCalled();
  });

  it('still fails host.close() when dialog dismissal rejects for another reason on a live page', async () => {
    const { host: failingHost } = await shutdownDialogHost({
      dismissError: 'Protocol error (Page.handleJavaScriptDialog): Unexpected failure',
    });
    await expect(failingHost.close()).rejects.toThrow('Open browser dialogs could not be closed');
  });
});
