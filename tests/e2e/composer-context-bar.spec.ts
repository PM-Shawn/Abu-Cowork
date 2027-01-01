/**
 * The bar under the new-task composer (where the task runs, which folder it uses) hangs from
 * the composer card, and the connect window it leads to keeps the server requirements in a tooltip.
 */
import { expect, test } from '@playwright/test';
import {
  closeAbuElectron,
  createElectronDataRoot,
  dismissFirstRunOverlays,
  launchAbuElectron,
  removeElectronDataRoot,
} from './electronHelpers';
import { expectInstallCommands, serveInstallRelease } from './installRelease';

const READY_TIMEOUT = 45_000;
const CHAT_PLACEHOLDER = '想让阿布帮你做点什么？';

test('the bar hangs from the composer card and 云端 opens the connect window with a requirements tooltip', async () => {
  test.setTimeout(120_000);
  const dataRoot = createElectronDataRoot();
  const { app } = await launchAbuElectron(dataRoot);
  try {
    const page = await app.firstWindow();
    await serveInstallRelease(page);
    await expect(page.getByPlaceholder(CHAT_PLACEHOLDER)).toBeVisible({ timeout: READY_TIMEOUT });
    await dismissFirstRunOverlays(page);

    const location = page.getByRole('combobox', { name: '在哪里运行' });
    await expect(location).toHaveText('这台电脑');
    const place = await page.evaluate(() => {
      const bar = document.querySelector<HTMLElement>('[data-abu-workspace-context]')!;
      const card = bar.previousElementSibling!.getBoundingClientRect();
      const box = bar.getBoundingClientRect();
      const [run, folder] = Array.from(bar.querySelectorAll<HTMLElement>('button'), button => {
        const style = getComputedStyle(button);
        return { height: button.offsetHeight, font: style.font, color: style.color, fill: style.backgroundColor };
      });
      return {
        gap: box.top - card.bottom,
        left: box.left - card.left,
        right: card.right - box.right,
        cardRadius: parseFloat(getComputedStyle(bar.previousElementSibling!).borderBottomLeftRadius),
        topRadius: getComputedStyle(bar).borderTopLeftRadius,
        run,
        folder,
      };
    });
    expect(Math.abs(place.gap)).toBeLessThan(1);
    expect(place.left).toBeGreaterThanOrEqual(place.cardRadius);
    expect(place.right).toBeCloseTo(place.left, 0);
    expect(place.topRadius).toBe('0px');
    expect(place.run).toEqual(place.folder);
    await page.screenshot({ path: test.info().outputPath('composer-context-bar.png') });

    await location.click();
    await page.getByRole('option', { name: '云端' }).click();
    const dialog = page.getByTestId('cloud-connect-page');
    await expect(dialog.getByRole('heading', { name: '1. 在服务器上运行安装命令' })).toBeVisible();
    await expect(dialog.getByLabel('地址', { exact: true })).toBeFocused();
    await expect(dialog.getByRole('switch')).toHaveCount(0);
    await expectInstallCommands(dialog);
    await expect(page.getByText(/^服务器要求/)).toHaveCount(0);
    await dialog.getByRole('button', { name: '查看服务器配置要求' }).hover();
    await expect(page.getByRole('tooltip')).toHaveText(/^服务器要求/);
    await page.screenshot({ path: test.info().outputPath('connect-requirements.png') });
    // Radix judges a leaving pointer by its next move, so one jump is not enough.
    const heading = (await dialog.getByRole('heading', { name: '连接服务器' }).boundingBox())!;
    await page.mouse.move(heading.x + 10, heading.y + 5, { steps: 10 });
    await expect(page.getByRole('tooltip')).toHaveCount(0);
  } finally {
    await closeAbuElectron(app);
    removeElectronDataRoot(dataRoot);
  }
});
