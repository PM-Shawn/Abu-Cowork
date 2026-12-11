import { EventEmitter } from 'node:events';
import type { BrowserContext, CDPSession, Frame, Page } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';
import { confirmDialogSource, createNodeBrowserFrameObservations, createNodeBrowserPage, type NodeBrowserDialogOpening } from './nodeBrowserPage';
import { PageChangedDuringObservation } from './nodeBrowserWorld';
import { RuntimeCapabilityFailure } from '@/core/tools/runtimeCapabilityFailure';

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
  function dialogPageFixture(ownerAttributes: string[] = []) {
    let includeChildInMain = true;
    let remoteAttached = false;
    const topSession = Object.assign(new EventEmitter(), {
      send: vi.fn(async (method: string) => {
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'main', title: 'Shop' } };
        if (method === 'Page.enable') return {};
        if (method === 'DOM.getFrameOwner') return { backendNodeId: 10 };
        if (method === 'DOM.describeNode') return { node: { attributes: ownerAttributes } };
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
    const fixture = dialogPageFixture(['sandbox', 'allow-scripts allow-modals']);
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
});
