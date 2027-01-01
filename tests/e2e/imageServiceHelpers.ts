import { expect } from '@playwright/test';
import type { Locator, Page } from 'playwright';

export async function openModelSettings(page: Page): Promise<Locator> {
  const sidebar = page.getByRole('button', { name: '显示侧栏', exact: true });
  if (await sidebar.isVisible()) await sidebar.click();
  await page.getByRole('button', { name: /^(我|Me|登录 \/ 注册|Sign in \/ Sign up)$/ }).first().click();
  await page.getByRole('menuitem', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await settings.getByRole('button', { name: '模型', exact: true }).click();
  return settings;
}

/** A key of its own, so a test can tell it from the key of the mock model. */
export const IMAGE_SERVICE_KEY = 'abu-e2e-image-key-not-a-real-secret';

/** Adds an image service that takes comments, drawings and selected regions. */
export async function addRegionImageBackend(page: Page): Promise<void> {
  const settings = await openModelSettings(page);
  const imageServices = settings.getByRole('group', { name: '图片生成', exact: true });
  await imageServices.getByRole('button', { name: '添加', exact: true }).click();
  const backend = page.getByRole('dialog', { name: '添加后端', exact: true });
  await backend.getByLabel('名称', { exact: true }).fill('Region service');
  await backend.getByRole('combobox', { name: '供应商', exact: true }).click();
  await page.getByRole('option', { name: '火山引擎（Seedream）', exact: true }).click();
  await backend.getByLabel('API 地址', { exact: true }).fill('https://ark.cn-beijing.volces.com/api/v3/images/generations');
  await backend.getByLabel('API Key', { exact: true }).fill(IMAGE_SERVICE_KEY);
  await backend.getByLabel('模型 ID', { exact: true }).fill('doubao-seedream-5.0-pro');
  await backend.getByRole('button', { name: '保存', exact: true }).click();
  await expect(backend).toBeHidden();
  await expect(imageServices.getByRole('button', { name: '已配置 1 个后端', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(settings).toBeHidden();
}
