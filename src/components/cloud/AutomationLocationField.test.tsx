// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { DesignSystemProvider } from '@/components/ds/provider';
import { getI18n, setLanguage } from '@/i18n';
import AutomationLocationField from './AutomationLocationField';
import AutomationFolderField from './AutomationFolderField';
import CloudWebhookAddress from './CloudWebhookAddress';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  setLanguage('system');
});

it('explains the disabled cloud option and the destination of cloud results', async () => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  setLanguage('zh-CN');
  const view = (value: 'device' | 'cloud') => <DesignSystemProvider>
    <AutomationLocationField value={value} cloudDisabled={value === 'device'} onChange={vi.fn()} />
  </DesignSystemProvider>;
  const { rerender } = render(view('device'));
  await act(async () => { fireEvent.keyDown(screen.getByRole('combobox'), { key: 'ArrowDown' }); });
  expect(screen.getByText('先在「设置 → 云端」连接服务器')).toBeVisible();
  rerender(view('cloud'));
  expect(screen.getByText(getI18n().cloud.automationCloudResults)).toBeVisible();
});

it('distinguishes empty folders from loading and confirms a copied Webhook address for two seconds', async () => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  setLanguage('zh-CN');
  const url = 'https://example.test/webhook';
  const writeText = vi.fn(async () => {});
  vi.stubGlobal('navigator', Object.create(navigator, { clipboard: { value: { writeText } } }));
  const session = { serverId: 'server', capabilities: ['triggers'], call: vi.fn()
    .mockResolvedValueOnce({ items: [] }).mockResolvedValueOnce({ url }) };
  render(<DesignSystemProvider>
    <AutomationFolderField session={session} value="" onChange={vi.fn()} />
    <CloudWebhookAddress session={session} triggerId="test" />
  </DesignSystemProvider>);
  expect(screen.getAllByText(getI18n().common.loading)).toHaveLength(2);
  expect(screen.queryByText(/还没有云端文件夹/)).toBeNull();
  await act(async () => {});
  expect(screen.getByText('还没有云端文件夹，可在「设置 → 云端」里新建')).toBeVisible();
  await act(async () => { fireEvent.click(screen.getByText('复制')); });
  expect(writeText).toHaveBeenCalledWith(url);
  await act(() => vi.advanceTimersByTimeAsync(1999));
  expect(screen.getByText('已复制')).toBeVisible();
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(screen.getByText('复制')).toBeVisible();
});
