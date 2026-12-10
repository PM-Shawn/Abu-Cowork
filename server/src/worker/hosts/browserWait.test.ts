import { expect, it, vi } from 'vitest';
import type { DaemonChannel } from '../daemonChannel';
import { isVerificationUrl } from '../../../../abu-browser-shared/verificationSites.mjs';
import { browserWaitReason, requestBrowserVerification } from './browserWait';

it.each(['login', 'verification'] as const)('suspends the current tab for an explicit %s request', async reason => {
  const request = vi.fn(async (method: string) => method === 'approvals.lookup' ? null : { ok: true });
  const daemon = { request: request as DaemonChannel['request'] };
  const page = { url: 'https://work.example/signin?ticket=private', targetId: 'owned-page' };
  await expect(requestBrowserVerification(daemon, page, { reason, site: 'work.example' }, 'call')).rejects.toMatchObject({ reason });
  expect(request).toHaveBeenCalledWith('wait.enter', { kind: reason, toolUseId: 'call',
    detail: { site: 'work.example', origin: 'https://work.example', targetId: 'owned-page' } });
  expect(await requestBrowserVerification(daemon, page, { reason, site: 'other.example' }, 'call')).toMatch(/differs/);
});

it.each([
  'https://www.google.com/recaptcha/api2/anchor',
  'https://newassets.hcaptcha.com/captcha',
  'https://challenges.cloudflare.com/turnstile/v0/api.js',
  'https://static.geetest.com/static/js',
  'https://turing.captcha.qcloud.com/cap_union_new_show',
  'https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js',
])('requires human verification for %s', url => {
  expect(isVerificationUrl(url)).toBe(true);
  expect(browserWaitReason('https://work.example', { resources: [url], password: false, oneTimeCode: false })).toBe('verification');
});

it.each(['https://www.google.com/search?q=recaptcha', 'https://hcaptcha.com.example/a',
  'https://www.google.com@work.example/recaptcha', 'https://o.alicdn.com/normal.js', 'about:blank'])(
  'does not identify %s as a challenge', url => expect(isVerificationUrl(url)).toBe(false));

it('gives payment and verification priority on pages with several signals', () => {
  const signals = { password: true, oneTimeCode: true, resources: [] };
  expect(browserWaitReason('https://wx.tenpay.com', signals)).toBe('payment');
  expect(browserWaitReason('https://work.example', signals)).toBe('verification');
  expect(browserWaitReason('https://work.example', { ...signals, oneTimeCode: false })).toBe('login');
  expect(browserWaitReason('https://work.example', { ...signals, password: false, oneTimeCode: false })).toBeNull();
});
