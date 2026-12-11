/**
 * S7 交给云端继续、移回这台电脑 and S20 允许远程控制这台电脑, in the real Electron shell with no
 * server connected: a conversation offers no move between this computer and the cloud, its title
 * shows no location tag, and 「设置 → 云端」 shows 「允许远程控制这台电脑」 turned off. The moves
 * themselves need a connected server; their menus and waits are covered by
 * `src/components/cloud/ConversationMove.test.tsx`.
 */
import { expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from 'playwright';
import {
  closeAbuElectron,
  configureLocalMockProvider,
  createElectronDataRoot,
  dismissFirstRunOverlays,
  launchAbuElectron,
  removeElectronDataRoot,
  type ElectronDataRoot,
} from './electronHelpers';
import { CHAT_PLACEHOLDER, READY_TIMEOUT, startOpenAiMock, waitForApp, type OpenAiMock } from './openAiMock';

const REPLY = 'abu-e2e-handoff-menu-reply';

let app: ElectronApplication | undefined;
let dataRoot: ElectronDataRoot | undefined;
let mock: OpenAiMock | undefined;

test.afterEach(async () => {
  if (app) await closeAbuElectron(app);
  app = undefined;
  if (dataRoot) removeElectronDataRoot(dataRoot);
  dataRoot = undefined;
  await mock?.close();
  mock = undefined;
});

async function openApp(): Promise<Page> {
  mock = await startOpenAiMock([{ kind: 'complete', responseText: REPLY }]);
  dataRoot = createElectronDataRoot();
  app = (await launchAbuElectron(dataRoot)).app;
  const page = await app.firstWindow({ timeout: READY_TIMEOUT });
  await waitForApp(page);
  await configureLocalMockProvider(page, mock.baseUrl);
  await dismissFirstRunOverlays(page);
  return page;
}

test('Given no server is connected, When a conversation of this computer is open, Then neither its title nor its menu offers a move, and remote control is off', async () => {
  const page = await openApp();
  const input = page.getByPlaceholder(CHAT_PLACEHOLDER);
  await input.fill('整理这周的周报');
  await input.press('Enter');
  await expect(page.getByText(REPLY, { exact: true })).toBeVisible({ timeout: READY_TIMEOUT });

  // The title shows no location tag while no server is paired, and nothing to move.
  await expect(page.getByTestId('conversation-location-badge')).toHaveCount(0);
  await expect(page.getByTestId('handoff-waiting')).toHaveCount(0);

  // The conversation's row menu lists its usual items and no move.
  const showSidebar = page.getByRole('button', { name: '显示侧栏', exact: true });
  if (await showSidebar.isVisible()) await showSidebar.click();
  const row = page.locator('[data-conversation-row]');
  await expect(row).toHaveCount(1);
  await row.hover();
  await row.getByRole('button', { name: '更多操作', exact: true }).click();
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitem', { name: '删除会话' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: '交给云端继续' })).toHaveCount(0);
  await expect(menu.getByRole('menuitem', { name: '移回这台电脑' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();

  // 「设置 → 云端」 shows 「允许远程控制这台电脑」, off.
  await page.getByRole('button', { name: /^(我|Me|登录 \/ 注册|Sign in \/ Sign up)$/ }).first().click();
  await page.getByRole('menuitem', { name: /^(设置|Settings)$/ }).click();
  await page.getByRole('navigation', { name: '设置' }).getByRole('button', { name: '云端' }).click();
  await expect(page.getByText('还没有连接服务器')).toBeVisible();
  const remoteControl = page.getByRole('switch', { name: '允许远程控制这台电脑' });
  await expect(remoteControl).toBeVisible();
  await expect(remoteControl).not.toBeChecked();
});
