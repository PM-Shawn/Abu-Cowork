import { afterEach, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright-core';
import { testDir } from '../../testing/fixtures';
import { inspectBrowserWait } from './browserWait';

let browser: Browser | undefined;
let dir: ReturnType<typeof testDir> | undefined;
afterEach(async () => { await browser?.close(); dir?.remove(); });

it('recognizes visible password fields and verification in a child document', async () => {
  dir = testDir();
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, artifactsDir: dir.path });
  const page = await browser.newPage();
  await page.setContent('<input type=password hidden>');
  expect(await inspectBrowserWait(page)).toBeNull();
  await page.locator('input').evaluate(input => input.removeAttribute('hidden'));
  expect(await inspectBrowserWait(page)).toBe('login');
  await page.setContent('<iframe srcdoc="<input autocomplete=one-time-code>"></iframe>');
  expect(await inspectBrowserWait(page)).toBe('verification');
});
