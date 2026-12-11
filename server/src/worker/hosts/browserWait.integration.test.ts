import { afterEach, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright-core';
import { testDir } from '../../testing/fixtures';
import { inspectBrowserWait, screenContext } from './browserWait';
import { createNodeBrowserPage } from './nodeBrowserPage';

let browser: Browser | undefined;
let dir: ReturnType<typeof testDir> | undefined;
afterEach(async () => { await browser?.close(); dir?.remove(); });

it('recognizes visible password fields and verification in a child document', async () => {
  dir = testDir();
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, artifactsDir: dir.path });
  const page = await browser.newPage();
  const url = 'https://shop.example/order';
  const idp = 'https://identity.example/login';
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html',
    body: route.request().url() === url ? '<iframe src="' + idp + '"></iframe>' : '<input type=password hidden>' }));
  await page.goto(url);
  let sequence = 0;
  const resource = await createNodeBrowserPage({ page, context: page.context(), source: '', reserveReferences: () => ++sequence,
    assertActive() {}, notifyFailure(error) { throw error; } });
  try {
    expect(await inspectBrowserWait(resource)).toBeNull();
    const field = page.frameLocator('iframe').locator('input');
    await field.evaluate(input => input.removeAttribute('hidden'));
    const child = (await resource.frames()).find(frame => frame.url === idp)!;
    const target = resource.resolve(child.frameId);
    expect(await inspectBrowserWait(resource)).toMatchObject({ kind: 'login', target: { nativeId: target.nativeId, url: idp } });
    await field.focus();
    expect(await screenContext(resource)).toEqual({ url, focusOrigin: 'https://identity.example' });
    await field.evaluate(input => input.setAttribute('autocomplete', 'one-time-code'));
    expect(await inspectBrowserWait(resource)).toMatchObject({ kind: 'verification' });
    await page.frames().find(frame => frame.url() === idp)!.goto('https://billing.example/checkout');
    expect(await inspectBrowserWait(resource)).toMatchObject({ kind: 'payment', target: { url: 'https://billing.example/checkout' } });
  } finally { resource.dispose(); }
});
