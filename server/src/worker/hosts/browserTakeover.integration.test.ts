import { afterEach, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright-core';
import { testDir } from '../../testing/fixtures';
import { screenContext } from './browserWait';
import { createBrowserTakeover } from './browserTakeover';
import { createNodeBrowserPage } from './nodeBrowserPage';

let browser: Browser | undefined;
let dir: ReturnType<typeof testDir> | undefined;
afterEach(async () => { await browser?.close(); browser = undefined; dir?.remove(); dir = undefined; });

let sequence = 0;
const resourceOf = (page: Page) => createNodeBrowserPage({ page, context: page.context(), source: '',
  reserveReferences: () => ++sequence, assertActive() {}, notifyFailure(error) { throw error; } });

/** Runs `script` in `page` after the call returns and waits until the page reaches `url`. */
async function navigatesItself(page: Page, url: string) {
  await Promise.all([page.waitForURL(url), page.evaluate(target => { setTimeout(() => { location.href = target; }, 0); }, url)]);
}

it('counts among the sites of the login only the addresses the screen showed, whatever moved the window there', async () => {
  dir = testDir();
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, artifactsDir: dir.path });
  const context = await browser.newContext();
  await context.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<title>page</title><input type=password>' }));
  const page = await context.newPage();
  await page.goto('https://shop.example/login');
  const resource = await resourceOf(page);
  const entered = Promise.withResolvers<unknown>();
  const daemon = { request: async (method: string) => method === 'wait.enter' ? entered.promise
    : method === 'approvals.lookup' ? { decision: 'allow' } : { ok: true } };
  const takeover = createBrowserTakeover(daemon as never, new AbortController().signal);
  const ids = { toolUseId: 'tool-1', transferId: 'display-1' };
  const waiting = takeover.wait(page, 'login', 'tool-1', { site: 'shop.example', origin: 'https://shop.example', targetId: 'x' },
    { read: () => screenContext(resource), navigating: () => resource.navigating() });
  try {
    await takeover.open(ids);
    // The shown page signs in through another website by its own script.
    await navigatesItself(page, 'https://sso.example/start');
    const [popup] = await Promise.all([page.waitForEvent('popup'), page.evaluate(() => { window.open('https://help.example/'); })]);
    await popup.waitForLoadState();
    const popupResource = await resourceOf(popup);
    await takeover.opened(popup, page, { read: () => screenContext(popupResource), navigating: () => popupResource.navigating() });
    expect(takeover.holds(popup)).toBe(true);
    // The page behind the shown window moves by itself; the shown window moves by its own script as well.
    await navigatesItself(page, 'https://bank.example/account');
    await navigatesItself(popup, 'https://tracker.example/');
    expect((await takeover.snapshot(ids)).visitedOrigins)
      .toEqual(['https://shop.example', 'https://sso.example', 'https://help.example', 'https://tracker.example']);
    await takeover.close(ids);
    entered.resolve({ ok: true });
    expect(await waiting).toBe(true);
    expect(popup.isClosed()).toBe(true);
    popupResource.dispose();
  } finally { resource.dispose(); }
});
