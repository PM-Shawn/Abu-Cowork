// @vitest-environment happy-dom
/** The 「连接服务器」 page once Abu has a route of its own. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DesignSystemProvider } from '@/components/ds/provider';
import type { CloudConnection, CloudSnapshot, PairOutcome } from '@/core/cloud/connection';
import { CloudConnectionContext } from '@/hooks/useCloudConnection';
import { setLanguage } from '@/i18n';
import ConnectServerPage from './ConnectServerPage';

vi.mock('@/core/cloud/connection', async (original) => ({
  ...await original<typeof import('@/core/cloud/connection')>(),
  OFFICIAL_ZONES: { cn: 'cn.example.com', global: null },
}));

const ROUTE_UNAVAILABLE = '暂时无法通过阿布的线路连接。请打开「使用自己的地址」。';

function renderPage() {
  const snapshot: CloudSnapshot = { status: 'unpaired', server: null, revision: 0 };
  const pair = vi.fn(async (_code: string, _ownAddress: string | null): Promise<PairOutcome> => ({ kind: 'routeUnavailable' }));
  const connection = {
    subscribe: () => () => {},
    getSnapshot: () => snapshot,
    start: async () => {},
    pair,
  } as unknown as CloudConnection;
  render(
    <DesignSystemProvider>
      <CloudConnectionContext.Provider value={connection}>
        <ConnectServerPage open onOpenChange={() => {}} />
      </CloudConnectionContext.Provider>
    </DesignSystemProvider>,
  );
  return pair;
}

describe('ConnectServerPage with a route of Abu', () => {
  beforeEach(() => {
    setLanguage('zh-CN');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
  });

  afterEach(() => {
    cleanup();
    setLanguage('system');
    vi.unstubAllGlobals();
  });

  it('explains the route and pairs with the code alone', async () => {
    const pair = renderPage();
    expect(screen.getByText(/^服务器装好后会通过阿布的线路和你的电脑连接/)).toBeVisible();
    const ownAddress = screen.getByRole('switch', { name: '使用自己的地址' });
    expect(ownAddress).not.toBeChecked();
    expect(ownAddress).toHaveFocus();
    expect(screen.queryByLabelText('地址')).toBeNull();
    expect(screen.queryByText(ROUTE_UNAVAILABLE)).toBeNull();
    fireEvent.change(screen.getByLabelText('配对码'), { target: { value: 'K7M2-9QXA-P4TB' } });
    fireEvent.click(screen.getByRole('button', { name: '连接' }));
    await waitFor(() => expect(pair).toHaveBeenCalledWith('K7M2-9QXA-P4TB', null));
    expect(await screen.findByText(ROUTE_UNAVAILABLE)).toBeInTheDocument();
  });

  it('asks for an address once 「使用自己的地址」 is on', async () => {
    const pair = renderPage();
    fireEvent.click(screen.getByRole('switch', { name: '使用自己的地址' }));
    fireEvent.change(screen.getByLabelText('地址'), { target: { value: '100.64.0.5' } });
    fireEvent.change(screen.getByLabelText('配对码'), { target: { value: 'K7M2-9QXA-P4TB' } });
    fireEvent.click(screen.getByRole('button', { name: '连接' }));
    await waitFor(() => expect(pair).toHaveBeenCalledWith('K7M2-9QXA-P4TB', '100.64.0.5'));
  });
});
