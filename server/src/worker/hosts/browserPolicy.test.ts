import { expect, it } from 'vitest';
import { createBrowserPermissionConfig, emptyBrowserSiteRule } from '@/core/permissions/browserPermissionConfig';
import { evaluateCloudBrowserAction } from './browserPolicy';

const top = 'https://work.example';
const child = 'https://upload.example';
const config = createBrowserPermissionConfig();
it.each(['click', 'fill'])('pauses %s in an allowed embedded checkout document', action => {
  const rules = createBrowserPermissionConfig();
  rules.defaults.browse = 'allow';
  expect(evaluateCloudBrowserAction({ config: rules, mode: 'autonomous', ceiling: null,
    name: 'abu-browser__' + action, input: { frameId: 'f1' }, topUrl: top,
    frames: [{ url: 'https://billing.example/checkout' }], pageFrames: [] }).outcome).toBe('pauseForPayment');
});
it('pauses an action in the top document of a page that embeds a checkout document', () => {
  const rules = createBrowserPermissionConfig();
  rules.defaults.browse = 'allow';
  expect(evaluateCloudBrowserAction({ config: rules, mode: 'autonomous', ceiling: null,
    name: 'abu-browser__click', input: { frameId: 'f0' }, topUrl: top,
    frames: [{ url: top }], pageFrames: [{ url: top }, { url: 'https://billing.example/checkout' }] }).outcome).toBe('pauseForPayment');
});
config.sites[top] = { ...emptyBrowserSiteRule(), upload: 'allow' };
config.embeddedSites[top] = { [child]: { browse: 'inherit', script: 'deny', upload: 'allow' } };

it('uses the embedded rule only under its configured parent', () => {
  const check = (host: string) => evaluateCloudBrowserAction({ config, mode: 'autonomous', ceiling: null,
    name: 'abu-browser__upload_file', input: {}, topUrl: host, frames: [{ url: child }], pageFrames: [] });
  expect(check(top)).toMatchObject({ outcome: 'allow', ask: null });
  expect(check('https://elsewhere.example').ask).not.toBeNull();
});

it('keeps a site denial ahead of the high-risk payment pause', () => {
  const url = 'https://wx.tenpay.com';
  const facts = { config, mode: 'standard' as const, ceiling: null, name: 'abu-browser__click',
    input: {}, topUrl: url, frames: [{ url }], pageFrames: [] };
  expect(evaluateCloudBrowserAction(facts).outcome).toBe('pauseForPayment');
  expect(evaluateCloudBrowserAction({ ...facts, config: { ...config,
    sites: { [url]: { ...emptyBrowserSiteRule(), blocked: true } } } }).outcome).toBe('deny');
});

it('requires a valid synchronized browser configuration before visiting a website', () => {
  for (const config of [undefined, { [top]: 'allowed' }, { schemaVersion: 2 }]) {
    expect(evaluateCloudBrowserAction({ config, mode: 'autonomous', ceiling: null,
      name: 'abu-browser__navigate', input: { url: top }, topUrl: top, frames: [], pageFrames: [] }).outcome).toBe('deny');
  }
});
