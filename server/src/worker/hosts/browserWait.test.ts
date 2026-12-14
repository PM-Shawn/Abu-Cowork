import { describe, expect, it, vi } from 'vitest';
import { isVerificationUrl } from '../../../../abu-browser-shared/verificationSites.mjs';
import { browserWaitChecks, browserWaitReason, inspectBrowserWait, screenContext, signalElements } from './browserWait';
import type { NodeBrowserPage } from './nodeBrowserPage';
import { PageChangedDuringObservation, type DescribedNode } from './nodeBrowserWorld';

it.each([
  'https://www.google.com/recaptcha/api2/anchor',
  'https://newassets.hcaptcha.com/captcha',
  'https://challenges.cloudflare.com/turnstile/v0/api.js',
  'https://static.geetest.com/static/js',
  'https://turing.captcha.qcloud.com/cap_union_new_show',
  'https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js',
])('requires human verification for %s', url => {
  expect(isVerificationUrl(url)).toBe(true);
  expect(browserWaitReason({ resources: [url], password: false, oneTimeCode: false })).toBe('verification');
});

it.each(['https://www.google.com/search?q=recaptcha', 'https://hcaptcha.com.example/a',
  'https://www.google.com@work.example/recaptcha', 'https://o.alicdn.com/normal.js', 'about:blank'])(
  'does not identify %s as a challenge', url => expect(isVerificationUrl(url)).toBe(false));

it('gives verification priority on pages with several signals', () => {
  const signals = { password: true, oneTimeCode: true, resources: [] };
  expect(browserWaitReason(signals)).toBe('verification');
  expect(browserWaitReason({ ...signals, oneTimeCode: false })).toBe('login');
  expect(browserWaitReason({ ...signals, password: false, oneTimeCode: false })).toBeNull();
});

it.each([
  ['download', 'click', true, true],
  ['download', 'wait', false, false],
  ['click', undefined, true, true],
  ['navigate', 'goto', false, true],
  ['fill', undefined, true, false],
] as const)('checks sign-in around %s (%s)', (action, mode, before, after) => {
  expect(browserWaitChecks(action, { action: mode }, 'abu-browser__' + action)).toEqual({ before, after });
});

it('checks before a read in a batch', () => {
  expect(browserWaitChecks('extract_text', {}, 'abu-browser__batch')).toEqual({ before: true, after: false });
});

describe('finding the elements of a document that can show a sign-in', () => {
  const element = (backendNodeId: number, localName: string, attributes: string[] = [], more: Partial<DescribedNode> = {}): DescribedNode =>
    ({ backendNodeId, nodeName: localName.toUpperCase(), localName, attributes, ...more });
  const shadow = (shadowRootType: string, children: DescribedNode[]): DescribedNode =>
    ({ backendNodeId: 0, nodeName: '#document-fragment', localName: '', shadowRootType, children });

  it('reads all 130,000 siblings under one parent', () => {
    const children = Array.from({ length: 130_000 }, (_, index) => element(index + 2, 'li'));
    const list = element(1, 'ul', [], { children });
    expect(signalElements(list)).toEqual({ fields: [], resources: [] });
    children[0].children = [element(130_002, 'input', ['type', 'password'])];
    children.at(-1)!.children = [element(130_003, 'input', ['autocomplete', 'one-time-code'])];
    expect(signalElements(list).fields.sort()).toEqual([130_002, 130_003]);
  });

  it('finds password and one-time code fields in open and closed shadow roots, and no other field', () => {
    const document: DescribedNode = { backendNodeId: 1, nodeName: '#document', localName: '', baseURL: 'https://shop.test/', children: [
      element(2, 'html', [], { children: [
        element(3, 'input', ['type', 'PassWord']),
        element(4, 'input', ['name', 'user']),
        element(5, 'x-open', [], { shadowRoots: [shadow('open', [element(6, 'input', ['autocomplete', 'One-Time-Code'])])] }),
        element(7, 'x-closed', [], { shadowRoots: [shadow('closed', [element(8, 'div', [], {
          shadowRoots: [shadow('closed', [element(9, 'input', ['type', 'password'])])] })])] }),
        // The browser's own parts of a control are no page content.
        element(10, 'input', ['type', 'date'], { shadowRoots: [shadow('user-agent', [element(11, 'input', ['type', 'password'])])] }),
        element(12, 'input', ['type', 'password'], { isSVG: true }),
      ] }),
    ] };
    expect(signalElements(document).fields.sort((a, b) => a - b)).toEqual([3, 6, 9]);
  });

  it('gives the address of every frame and script, closed shadow roots included, and leaves embedded documents to their own reading', () => {
    const embedded: DescribedNode = { backendNodeId: 30, nodeName: '#document', localName: '', children: [element(31, 'input', ['type', 'password'])] };
    const document: DescribedNode = { backendNodeId: 1, nodeName: '#document', localName: '', baseURL: 'https://shop.test/cart/', children: [
      element(2, 'script', ['src', '/app.js']),
      element(3, 'iframe', ['src', 'https://www.google.com/recaptcha/api2/anchor'], { contentDocument: embedded } as Partial<DescribedNode>),
      element(4, 'x-captcha', [], { shadowRoots: [shadow('closed', [element(5, 'script', ['src', 'https://challenges.cloudflare.com/turnstile/v0/api.js'])])] }),
      element(6, 'script'),
    ] };
    expect(signalElements(document)).toEqual({ fields: [], resources: expect.arrayContaining(['https://shop.test/app.js',
      'https://www.google.com/recaptcha/api2/anchor', 'https://challenges.cloudflare.com/turnstile/v0/api.js']) });
    expect(signalElements(document).resources).toHaveLength(3);
  });
});

describe('reading the documents of a page for a sign-in', () => {
  type Signals = { password: boolean; oneTimeCode: boolean; resources: string[] };
  const rows = [
    { frameId: 'f0', url: 'https://shop.test/', origin: 'https://shop.test' },
    { frameId: 'f1', url: 'https://ads.test/slot', origin: 'https://ads.test' },
    { frameId: 'f2', url: 'https://login.test/form', origin: 'https://login.test' },
    { frameId: 'f3', url: 'about:blank', origin: null },
  ];
  /** The tree a document read as `signals` gives, and what its fields read. */
  const described = (signals: Signals) => ({
    document: { backendNodeId: 1, nodeName: '#document', localName: '', baseURL: 'https://shop.test/',
      children: signals.resources.map((src, index) => ({ backendNodeId: 10 + index, nodeName: 'SCRIPT', localName: 'script', attributes: ['src', src] })) },
    read: [{ password: signals.password, oneTimeCode: signals.oneTimeCode }],
  });
  function pageFixture() {
    const reads = new Map<string, PromiseWithResolvers<Signals>>();
    const targets = new Map(rows.map(row => [row.frameId, { frameId: row.frameId, world: {
      inspectTree: vi.fn(() => {
        const read = Promise.withResolvers<Signals>();
        reads.set(row.frameId, read);
        return read.promise.then(described);
      }),
    } }]));
    const frames = vi.fn(async () => rows);
    const page = { frames, resolve: (frameId: string) => targets.get(frameId)! } as unknown as NodeBrowserPage;
    return { page, reads, targets, frames };
  }
  const none = (): Signals => ({ password: false, oneTimeCode: false, resources: [] });

  it('asks the person for a verification whose challenge script an embedded document loads', async () => {
    const { page, reads, targets } = pageFixture();
    const found = inspectBrowserWait(page, rows);
    reads.get('f0')!.resolve(none());
    reads.get('f1')!.resolve({ ...none(), resources: ['https://challenges.cloudflare.com/turnstile/v0/api.js'] });
    reads.get('f2')!.resolve({ ...none(), password: true });
    await expect(found).resolves.toEqual({ kind: 'verification', target: targets.get('f1') });
  });

  it('reads every web document at once and passes over an embedded document that left', async () => {
    const { page, reads, targets } = pageFixture();
    const found = inspectBrowserWait(page, rows);
    expect([...reads.keys()]).toEqual(['f0', 'f1', 'f2']);
    reads.get('f2')!.resolve({ ...none(), password: true });
    reads.get('f1')!.reject(new PageChangedDuringObservation('Browser document changed during inspection'));
    reads.get('f0')!.resolve(none());
    await expect(found).resolves.toEqual({ kind: 'login', target: targets.get('f2') });
  });

  it('reads the page again when its top document left', async () => {
    const { page, reads, targets, frames } = pageFixture();
    const found = inspectBrowserWait(page, rows);
    const first = new Map(reads);
    first.get('f0')!.reject(new PageChangedDuringObservation('Browser document changed during inspection'));
    first.get('f1')!.resolve(none());
    first.get('f2')!.resolve(none());
    // Every pending promise continuation runs before the next turn of the event loop.
    await new Promise(resolve => setImmediate(resolve));
    expect(frames).toHaveBeenCalledOnce();
    expect(targets.get('f0')!.world.inspectTree).toHaveBeenCalledTimes(2);
    for (const read of reads.values()) read.resolve(none());
    await expect(found).resolves.toBeNull();
  });

  it('reads focus across all web frames concurrently in screenContext', async () => {
    const activeFocusReads: string[] = [];
    const pendingFocus = new Map<string, PromiseWithResolvers<{ node: number; text: boolean } | null>>();
    const worlds = new Map(rows.map(row => [row.frameId, {
      focusTarget: vi.fn(() => {
        activeFocusReads.push(row.frameId);
        const deferred = Promise.withResolvers<{ node: number; text: boolean } | null>();
        pendingFocus.set(row.frameId, deferred);
        return deferred.promise;
      }),
      callOnNode: vi.fn(async () => ({ value: true })),
      insertText: vi.fn(async () => true),
    }]));
    const page = {
      page: { url: () => 'https://shop.test/' },
      dialogOpen: () => false,
      opening: () => undefined,
      currentTopLoaderId: () => 'loader-f0',
      hasTopDocument: (loaderId: string) => loaderId === 'loader-f0',
      hasFrameDocument: (nativeId: string, loaderId: string) => loaderId === 'loader-' + nativeId,
      frames: vi.fn(async () => rows),
      resolve: (frameId: string) => ({ frameId, nativeId: frameId, loaderId: 'loader-' + frameId, world: worlds.get(frameId)! }),
    } as unknown as NodeBrowserPage;

    const reading = screenContext(page);
    await new Promise(resolve => setImmediate(resolve));
    expect(activeFocusReads).toEqual(['f0', 'f1', 'f2']);

    pendingFocus.get('f0')!.resolve(null);
    pendingFocus.get('f1')!.resolve(null);
    pendingFocus.get('f2')!.resolve({ node: 55, text: true });

    const context = await reading;
    expect(context.focusOrigin).toBe('https://login.test');
    expect(context.field?.text).toBe(true);
    expect(worlds.get('f2')!.callOnNode).not.toHaveBeenCalled();
    await expect(context.field!.write({ type: 'text', text: 'a' })).resolves.toBe(true);
    expect(worlds.get('f2')!.callOnNode).toHaveBeenCalledWith(55, expect.any(Function), { type: 'text', text: 'a' });
  });
});
