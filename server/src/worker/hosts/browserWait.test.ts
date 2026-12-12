import { describe, expect, it, vi } from 'vitest';
import { isVerificationUrl } from '../../../../abu-browser-shared/verificationSites.mjs';
import { browserWaitReason, inspectBrowserWait } from './browserWait';
import type { NodeBrowserPage } from './nodeBrowserPage';
import { PageChangedDuringObservation } from './nodeBrowserWorld';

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

describe('reading the documents of a page for a sign-in', () => {
  type Signals = { password: boolean; oneTimeCode: boolean; resources: string[] };
  const rows = [
    { frameId: 'f0', url: 'https://shop.test/', origin: 'https://shop.test' },
    { frameId: 'f1', url: 'https://ads.test/slot', origin: 'https://ads.test' },
    { frameId: 'f2', url: 'https://login.test/form', origin: 'https://login.test' },
    { frameId: 'f3', url: 'about:blank', origin: null },
  ];
  function pageFixture() {
    const reads = new Map<string, PromiseWithResolvers<Signals>>();
    const targets = new Map(rows.map(row => [row.frameId, { frameId: row.frameId, world: {
      inspect: vi.fn(() => {
        const read = Promise.withResolvers<Signals>();
        reads.set(row.frameId, read);
        return read.promise;
      }),
    } }]));
    const frames = vi.fn(async () => rows);
    const page = { frames, resolve: (frameId: string) => targets.get(frameId)! } as unknown as NodeBrowserPage;
    return { page, reads, targets, frames };
  }
  const none = (): Signals => ({ password: false, oneTimeCode: false, resources: [] });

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
    expect(targets.get('f0')!.world.inspect).toHaveBeenCalledTimes(2);
    for (const read of reads.values()) read.resolve(none());
    await expect(found).resolves.toBeNull();
  });
});
