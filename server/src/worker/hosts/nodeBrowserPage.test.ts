import { EventEmitter } from 'node:events';
import type { BrowserContext, CDPSession, Dialog, Frame, Page } from 'playwright-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { confirmDialogSource, createNodeBrowserFrameObservations, createNodeBrowserPage, type NodeBrowserDialogOpening } from './nodeBrowserPage';
import { dismissDialogOnce } from './nodeBrowserHost';
import { BrowserCommandTimeout, CDP_COMMAND_TIMEOUT_MS } from './cdpLimit';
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
