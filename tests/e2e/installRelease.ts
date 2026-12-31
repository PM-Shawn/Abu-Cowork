import { expect } from '@playwright/test';
import type { Locator, Page } from 'playwright';

/** Answers the 「连接服务器」 page's request for the newest server version with a fixed one. */
export async function serveInstallRelease(page: Page): Promise<void> {
  await page.route('**/server/latest.json', route => route.fulfill({
    headers: { 'access-control-allow-origin': '*' },
    json: { version: '1.2.3' },
  }));
}

/** The commands make the window taller and move its controls, so a spec points at one only after this. */
export async function expectInstallCommands(dialog: Locator): Promise<void> {
  await expect(dialog.getByText(/^curl -fsSL https:\/\/\S+\/install\.sh \| sudo sh$/)).toBeVisible();
  await expect(dialog.getByText(/\/abu-server:1\.2\.3/)).toBeVisible();
}
