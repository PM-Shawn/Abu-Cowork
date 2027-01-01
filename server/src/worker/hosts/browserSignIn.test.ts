import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signInToolUseIds } from '@abu/protocol/worker';
import { createBrowserPermissionConfig } from '@/core/permissions/browserPermissionConfig';
import type { DaemonChannel } from '../daemonChannel';
import type { BrowserTakeover } from './browserTakeover';
import { signInBrowser, signInFailureText } from './browserSignIn';

// What a sign-in worker writes down when the sign-in fails: the kind of failure, and nothing a web page said. The
// browser is replaced by tools that answer as the real ones do; the real ones run in the Chromium tests.

const PAGE_TEXT = 'Inbox (3) - private.person@example.com';
const url = 'https://mail.example.com/';
const sessionId = 'browser-login-11111111-1111-4111-8111-111111111111';
const ids = signInToolUseIds(sessionId);

const browser = vi.hoisted(() => ({
  answers: {} as Record<string, string>,
  calls: [] as string[],
  closed: 0,
}));
vi.mock('./cloudBrowserTools', () => ({
  createCloudBrowserTools: async () => ({
    tools: ['abu-browser__create_tab', 'abu-browser__request_user_verification'].map(name => ({
      name, execute: async () => { browser.calls.push(name); return browser.answers[name]; },
    })),
    close: async () => { browser.closed++; },
  }),
}));

/** What the worker's console received while the sign-in ran. */
let log: string[];
let finished: Set<string>;
let permissions: ReturnType<typeof createBrowserPermissionConfig>;

const run = () => signInBrowser({
  daemon: { request: async (method: string, params: { toolUseId: string }) => {
    if (method !== 'approvals.lookup') throw new Error('Unexpected request ' + method);
    return finished.has(params.toolUseId) ? { decision: 'allow' } : null;
  } } as unknown as DaemonChannel,
  signal: new AbortController().signal, takeover: {} as BrowserTakeover, config: () => permissions,
  sessionId, url,
});
/** Everything the worker wrote or reported for a failed sign-in. */
const written = (error: unknown) => [...log, signInFailureText(error), error instanceof Error ? error.message : String(error),
  error instanceof Error ? String(error.stack) : ''].join('\n');

afterEach(() => { vi.restoreAllMocks(); });

beforeEach(() => {
  log = [];
  for (const method of ['error', 'warn', 'info', 'log'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { log.push(args.map(String).join(' ')); });
  }
  finished = new Set();
  permissions = createBrowserPermissionConfig();
  browser.calls = [];
  browser.closed = 0;
  browser.answers = {
    'abu-browser__create_tab': JSON.stringify({ tabId: 1, url: url + 'inbox?account=private.person', title: PAGE_TEXT }),
    'abu-browser__request_user_verification': `The person declined the browser step. ${PAGE_TEXT}`,
  };
});

describe('a sign-in that fails', () => {
  it('says that the person did not finish, with nothing of the page that was open', async () => {
    const error = await run().then(() => undefined, (failure: unknown) => failure);
    expect(error).toMatchObject({ message: 'The person did not finish signing in' });
    expect(browser.calls).toEqual(['abu-browser__create_tab', 'abu-browser__request_user_verification']);
    expect(written(error)).not.toContain('private.person');
    expect(written(error)).not.toContain('Inbox');
    expect(written(error)).not.toContain('mail.example.com');
    expect(browser.closed).toBe(1);
  });

  it('says that the page did not open when the browser answered no tab, without repeating the answer', async () => {
    browser.answers['abu-browser__create_tab'] = `Error: Navigation failed at ${url}inbox?account=private.person (${PAGE_TEXT})`;
    const error = await run().then(() => undefined, (failure: unknown) => failure);
    expect(error).toMatchObject({ message: 'The sign-in page did not open' });
    expect(browser.calls).toEqual(['abu-browser__create_tab']);
    expect(written(error)).not.toContain('private.person');
    expect(written(error)).not.toContain('Inbox');
    expect(written(error)).not.toContain('Navigation failed');
    expect(browser.closed).toBe(1);
  });

  it('says that the website permissions refuse the site, and opens nothing', async () => {
    permissions.sites['https://mail.example.com'] = { blocked: true, browse: 'inherit', upload: 'inherit', script: 'inherit' };
    const error = await run().then(() => undefined, (failure: unknown) => failure);
    expect(error).toMatchObject({ message: 'The website permissions do not allow opening this site' });
    expect(browser.calls).toEqual([]);
    expect(browser.closed).toBe(1);
  });

  it('says that the sign-in was stopped when the worker is told to stop while the page opens', async () => {
    const stop = new AbortController();
    browser.answers['abu-browser__create_tab'] = `Error: Browser action cancelled. ${PAGE_TEXT}`;
    const failed = signInBrowser({
      daemon: { request: async () => { stop.abort(new Error('The run was stopped')); return null; } } as unknown as DaemonChannel,
      signal: stop.signal, takeover: {} as BrowserTakeover, config: () => permissions, sessionId, url,
    }).then(() => undefined, (failure: unknown) => failure);
    const error = await failed;
    expect(error).toMatchObject({ message: 'The sign-in was stopped before its page opened' });
    expect(written(error)).not.toContain('Inbox');
  });
});

describe('a sign-in the person finished', () => {
  it('ends without a second call when the page was handed over while it opened, and writes nothing', async () => {
    finished.add(ids.open);
    await run();
    expect(browser.calls).toEqual(['abu-browser__create_tab']);
    expect(log).toEqual([]);
    expect(browser.closed).toBe(1);
  });

  it('hands over a page that showed no sign-in while it opened, and writes nothing', async () => {
    browser.answers['abu-browser__request_user_verification'] = 'The person completed the browser step.';
    // The daemon records the sign-in under the second call once the person pressed 「完成了」.
    finished.add(ids.page);
    await run();
    expect(browser.calls).toEqual(['abu-browser__create_tab', 'abu-browser__request_user_verification']);
    expect(log).toEqual([]);
  });
});
