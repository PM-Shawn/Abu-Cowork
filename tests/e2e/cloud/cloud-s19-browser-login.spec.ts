/**
 * S19 云端浏览器保存的登录, in the real Electron shell against a real server
 * (tests/e2e/cloud/cloudHelpers.ts): 「设置 → 云端」 lists the sites the cloud browser keeps a
 * sign-in for, each cleared on its own, and a sign-in the site let expire shows as such with its
 * time and 「重新登录」, which opens the cloud browser on that site and saves the sign-in again at
 * 「完成了」.
 *
 * The saved sign-ins are written through the daemon's own `BrowserLogins` (the write a takeover's
 * 「完成了」 and a task's expired sign-in make). 「重新登录」 runs the cloud browser, which the task
 * image holds only when it was built with Chromium (tests/e2e/cloud/task-image.Dockerfile leaves it
 * out); without it that case is skipped. Pausing a task at 「需要登录」 and taking it over is S8
 * (cloud-s8-local-step.spec.ts).
 */
import { expect, test } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { ElectronApplication, Locator, Page } from 'playwright';
import {
  closeAbuElectron,
  createElectronDataRoot,
  pressWhenSettled,
  removeElectronDataRoot,
  REPO_ROOT,
  type ElectronDataRoot,
} from '../electronHelpers';
import {
  buildCloudServer,
  buildTaskImage,
  CloudServer,
  openAbu,
  openCloudSettings,
  pairAndCarry,
  requireDocker,
  saveEvidence,
} from './cloudHelpers';

const PORT = 27895;
const READY_TIMEOUT = 45_000;
const VALID_SITE = 'example.com';
const EXPIRED_SITE = 'example.org';

let app: ElectronApplication | undefined;
let dataRoot: ElectronDataRoot | undefined;
let server: CloudServer | undefined;

/** When the sign-ins are saved and when the expired ones are found expired; the server's clock otherwise. */
interface SignInTimes {
  savedAt: number;
  expiredAt: number;
}

/**
 * Saves a sign-in to each site through the daemon's `BrowserLogins`, as 「完成了」 of a takeover
 * does, and marks the `expired` ones as a task finds them: the site shows its sign-in page again.
 */
async function saveSignIns(sites: string[], expired: string[], times?: SignInTimes): Promise<void> {
  const { runnerImport } = await import('vite');
  const { module: { openStore } } = await runnerImport<typeof import('../../../server/src/store/store')>(
    path.join(REPO_ROOT, 'server/src/store/store.ts'), { configFile: false },
  );
  const { module: { BrowserLogins } } = await runnerImport<typeof import('../../../server/src/daemon/browserLogins')>(
    path.join(REPO_ROOT, 'server/src/daemon/browserLogins.ts'), { configFile: false },
  );
  let at = times?.savedAt;
  const store = openStore(path.join(server!.dataDir, 'abu.db'), () => at ?? Date.now());
  try {
    const logins = new BrowserLogins(store);
    for (const site of sites) {
      const origin = `https://www.${site}`;
      at = times?.savedAt;
      const saved = logins.beginTakeover(site)({
        cookies: [{ name: 'session', value: `signed-in-${site}`, domain: `.${site}`, path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }],
        origins: [],
      }, [origin]);
      if (!saved) throw new Error(`No sign-in was saved for ${site}`);
      at = times?.expiredAt;
      if (expired.includes(site)) logins.invalidate(site, saved.ref);
    }
  } finally {
    store.close();
  }
}

function serverLogins(): { site: string; invalid: number }[] {
  return server!.query('SELECT site, invalid_at IS NOT NULL AS invalid FROM browser_logins ORDER BY site');
}

/** Whether the server answered a request `method` with these params (the server keeps a digest of each). */
function serverAnswered(method: string, params: Record<string, unknown>): boolean {
  const digest = createHash('sha256').update(JSON.stringify([method, params])).digest('hex');
  return server!.query<{ digest: string }>('SELECT digest FROM request_results').some((row) => row.digest === digest);
}

/** Whether the task image holds the cloud browser that envd starts (`/usr/local/bin/abu-chromium`). */
function taskImageHasChromium(): boolean {
  const probe = spawnSync('docker', ['run', '--rm', '--entrypoint', '/usr/bin/test', 'abu-task:e2e', '-x', '/usr/local/bin/abu-chromium'], {
    encoding: 'utf8', timeout: 60_000,
  });
  if (probe.status !== 0 && probe.status !== 1) throw new Error(`Probing the task image failed: ${probe.stderr || String(probe.error)}`);
  return probe.status === 0;
}

const pad = (value: number) => String(value).padStart(2, '0');

/** A time more than a day ago as the list shows it: `MM-DD HH:MM`, with the year when it is not this year's. */
function shownTime(at: number): string {
  const date = new Date(at);
  const day = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const year = date.getFullYear() === new Date().getFullYear() ? '' : `${date.getFullYear()}-`;
  return `${year}${day} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** The time `days` days ago at `hours`:`minutes` on this computer's clock. */
function daysAgo(days: number, hours: number, minutes: number): number {
  const date = new Date();
  date.setDate(date.getDate() - days);
  date.setHours(hours, minutes, 0, 0);
  return date.getTime();
}

async function connected(sites: string[], expired: string[] = [], times?: SignInTimes): Promise<Locator> {
  dataRoot = createElectronDataRoot();
  server = new CloudServer(dataRoot.rootDir, { port: PORT });
  await server.start();
  await saveSignIns(sites, expired, times);
  const opened = await openAbu(dataRoot);
  app = opened.app;
  await pairAndCarry(opened.page, server);
  await openCloudSettings(opened.page);
  const section = opened.page.getByTestId('cloud-browser-logins');
  await expect(section.getByRole('heading', { name: '云端浏览器保存的登录' })).toBeVisible({ timeout: READY_TIMEOUT });
  return section;
}

function siteRow(section: Locator, site: string): Locator {
  return section.getByRole('table', { name: '云端浏览器保存的登录' }).getByRole('row').filter({ hasText: site });
}

function page(section: Locator): Page {
  return section.page();
}

test.describe('S19 云端浏览器保存的登录', () => {
  test.describe.configure({ timeout: 240_000 });

  test.beforeAll(() => {
    requireDocker();
    buildCloudServer();
    buildTaskImage();
  });

  test.afterEach(async () => {
    if (app) await closeAbuElectron(app);
    app = undefined;
    await server?.stop();
    server = undefined;
    if (dataRoot) removeElectronDataRoot(dataRoot);
    dataRoot = undefined;
  });

  test('S19 Given sites signed in to in the cloud browser, When 设置 → 云端 is opened, Then 云端浏览器保存的登录 lists them and each is cleared on its own', async () => {
    const section = await connected([VALID_SITE, EXPIRED_SITE]);
    const table = section.getByRole('table', { name: '云端浏览器保存的登录' });
    for (const column of ['网站', '保存时间']) {
      await expect(table.getByRole('columnheader', { name: column, exact: true })).toBeVisible();
    }
    await expect(siteRow(section, VALID_SITE)).toHaveCount(1, { timeout: READY_TIMEOUT });
    await expect(siteRow(section, EXPIRED_SITE)).toHaveCount(1);
    await expect(siteRow(section, VALID_SITE).getByRole('cell').nth(1)).toHaveText('刚刚');
    await saveEvidence(page(section), 's19-saved-logins');

    await siteRow(section, VALID_SITE).getByRole('button', { name: '清除', exact: true }).click();
    const question = page(section).getByRole('alertdialog', { name: '清除云端浏览器保存的登录？' });
    await expect(question).toContainText(VALID_SITE);
    await pressWhenSettled(question.getByRole('button', { name: '清除', exact: true }));
    await expect(question).toBeHidden();
    await expect(siteRow(section, VALID_SITE)).toHaveCount(0);
    await expect(siteRow(section, EXPIRED_SITE)).toHaveCount(1);
    expect(serverLogins()).toEqual([{ site: EXPIRED_SITE, invalid: 0 }]);

    await siteRow(section, EXPIRED_SITE).getByRole('button', { name: '清除', exact: true }).click();
    const second = page(section).getByRole('alertdialog', { name: '清除云端浏览器保存的登录？' });
    await expect(second).toContainText(EXPIRED_SITE);
    await pressWhenSettled(second.getByRole('button', { name: '清除', exact: true }));
    await expect(table).toHaveCount(0);
    expect(serverLogins()).toEqual([]);
  });

  test('S19 Given a site\'s sign-in has expired, Then its row shows 已失效，需要重新登录 with when it expired, when it was saved and 重新登录, which signs in to it again in the cloud browser', async () => {
    test.skip(!taskImageHasChromium(), '重新登录 runs the cloud browser, and the task image abu-task:e2e was built without Chromium (tests/e2e/cloud/task-image.Dockerfile)');
    const times = { savedAt: daysAgo(10, 9, 30), expiredAt: daysAgo(3, 14, 10) };
    const section = await connected([VALID_SITE, EXPIRED_SITE], [EXPIRED_SITE], times);
    const expiredRow = siteRow(section, EXPIRED_SITE);
    const invalid = expiredRow.getByText('已失效，需要重新登录', { exact: true });
    await expect(expiredRow).toHaveCount(1, { timeout: READY_TIMEOUT });
    await expect(invalid).toBeVisible();
    await expect(invalid.locator('xpath=following-sibling::span')).toHaveText(shownTime(times.expiredAt));
    await expect(expiredRow.getByRole('cell').nth(1)).toHaveText(shownTime(times.savedAt));
    await expect(siteRow(section, VALID_SITE).getByText('已失效，需要重新登录', { exact: true })).toHaveCount(0);
    await expect(siteRow(section, VALID_SITE).getByRole('button', { name: '重新登录', exact: true })).toHaveCount(0);
    await saveEvidence(page(section), 's19-expired-login');

    await expiredRow.getByRole('button', { name: '重新登录', exact: true }).click();
    const window = page(section).getByRole('dialog', { name: '重新登录' });
    await expect(window).toBeVisible();
    // The window shows the cloud browser on that site, and never the failure of a browser that did not start.
    await expect(window.getByTestId('takeover-origin')).toHaveText(`https://www.${EXPIRED_SITE}`, { timeout: READY_TIMEOUT });
    await expect(window.getByText('无法继续在云端浏览器里接管。')).toHaveCount(0);
    expect(serverAnswered('browserLogins.relogin.open', { site: EXPIRED_SITE })).toBe(true);
    await saveEvidence(page(section), 's19-relogin-window');

    await window.getByRole('button', { name: '完成了', exact: true }).click();
    await expect(window).toBeHidden({ timeout: READY_TIMEOUT });
    await expect(expiredRow.getByText('已失效，需要重新登录', { exact: true })).toHaveCount(0);
    await expect(expiredRow.getByRole('button', { name: '重新登录', exact: true })).toHaveCount(0);
    await expect(expiredRow.getByRole('cell').nth(1)).toHaveText('刚刚');
    expect(serverLogins()).toEqual([{ site: VALID_SITE, invalid: 0 }, { site: EXPIRED_SITE, invalid: 0 }]);
  });
});
