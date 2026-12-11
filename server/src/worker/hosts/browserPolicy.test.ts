import { expect, it } from 'vitest';
import { createBrowserPermissionConfig, emptyBrowserSiteRule } from '@/core/permissions/browserPermissionConfig';
import { actsOnPage, evaluateCloudBrowserAction } from './browserPolicy';

const top = 'https://work.example';
const child = 'https://upload.example';
const checkout = 'https://billing.example/checkout';
const config = createBrowserPermissionConfig();
it.each(['click', 'fill', 'keyboard', 'execute_js', 'handle_dialog'])('pauses %s in an allowed embedded checkout document', action => {
  const rules = createBrowserPermissionConfig();
  rules.defaults.browse = 'allow';
  rules.defaults.script = 'allow';
  expect(evaluateCloudBrowserAction({ config: rules, mode: 'autonomous', ceiling: null,
    name: 'abu-browser__' + action, input: { frameId: 'f1' }, topUrl: top,
    frames: [{ url: checkout }], paymentFrames: [{ url: checkout }, { url: top }] }).outcome).toBe('pauseForPayment');
});
it('pauses an action in the top document of a page that shows a checkout document', () => {
  const rules = createBrowserPermissionConfig();
  rules.defaults.browse = 'allow';
  expect(evaluateCloudBrowserAction({ config: rules, mode: 'autonomous', ceiling: null,
    name: 'abu-browser__click', input: { frameId: 'f0' }, topUrl: top,
    frames: [{ url: top }], paymentFrames: [{ url: top }, { url: checkout }] }).outcome).toBe('pauseForPayment');
});
it.each(['snapshot', 'extract_text', 'find', 'screenshot', 'get_dialog', 'get_tabs', 'create_tab', 'navigate'])(
  'never pauses %s for a payment, on a payment website or beside one', action => {
    const rules = createBrowserPermissionConfig();
    rules.defaults.browse = 'allow';
    expect(evaluateCloudBrowserAction({ config: rules, mode: 'autonomous', ceiling: null,
      name: 'abu-browser__' + action, input: { url: checkout }, topUrl: checkout,
      frames: [{ url: checkout }], paymentFrames: [{ url: checkout }] }).outcome).toBe('allow');
  });
it('counts as actions on the page the tools that put input into it, and no tool that reads or moves between pages', () => {
  expect(['click', 'fill', 'select', 'keyboard', 'execute_js', 'handle_dialog', 'download', 'upload_file']
    .filter(action => !actsOnPage('abu-browser__' + action, {}))).toEqual([]);
  expect(['snapshot', 'find', 'extract_text', 'screenshot', 'get_tabs', 'get_dialog', 'get_downloads', 'navigate', 'create_tab', 'close_tab', 'retain_tab']
    .filter(action => actsOnPage('abu-browser__' + action, {}))).toEqual([]);
});
config.sites[top] = { ...emptyBrowserSiteRule(), upload: 'allow' };
config.embeddedSites[top] = { [child]: { browse: 'inherit', script: 'deny', upload: 'allow' } };

it('uses the embedded rule only under its configured parent', () => {
  const check = (host: string) => evaluateCloudBrowserAction({ config, mode: 'autonomous', ceiling: null,
    name: 'abu-browser__upload_file', input: {}, topUrl: host, frames: [{ url: child }], paymentFrames: [] });
  expect(check(top)).toMatchObject({ outcome: 'allow', ask: null });
  expect(check('https://elsewhere.example').ask).not.toBeNull();
});

it('keeps a site denial ahead of the high-risk payment pause', () => {
  const url = 'https://wx.tenpay.com';
  const facts = { config, mode: 'standard' as const, ceiling: null, name: 'abu-browser__click',
    input: {}, topUrl: url, frames: [{ url }], paymentFrames: [] };
  expect(evaluateCloudBrowserAction(facts).outcome).toBe('pauseForPayment');
  expect(evaluateCloudBrowserAction({ ...facts, config: { ...config,
    sites: { [url]: { ...emptyBrowserSiteRule(), blocked: true } } } }).outcome).toBe('deny');
});

it('requires a valid synchronized browser configuration before visiting a website', () => {
  for (const config of [undefined, { [top]: 'allowed' }, { schemaVersion: 2 }]) {
    expect(evaluateCloudBrowserAction({ config, mode: 'autonomous', ceiling: null,
      name: 'abu-browser__navigate', input: { url: top }, topUrl: top, frames: [], paymentFrames: [] }).outcome).toBe('deny');
  }
});
