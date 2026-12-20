// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { DesignSystemProvider } from '@/components/ds/provider';
import { setLanguage } from '@/i18n';
import { cloudConnection } from '@/core/cloud/connection';
import type { FolderScan } from '@/core/cloud/uploadRecords';
import CloudPreSendBar, { ConnectedCloudPreSend } from './CloudPreSendBar';

const SAMPLE_SCAN: FolderScan = {
  root: '/Users/demo/work',
  identity: { device: '1', inode: '2' },
  totalBytes: 10 * 1024 * 1024,
  files: [
    {
      path: 'report.docx',
      localPath: '/Users/demo/work/report.docx',
      kind: 'file',
      size: 10 * 1024 * 1024,
      sha256: 'a'.repeat(64),
      mtime: 1_796_860_800_000,
      executable: false,
      chunks: ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)],
    },
  ],
  excluded: [
    { path: '.env', reason: 'sensitive' },
    { path: 'certs/server.pem', reason: 'sensitive' },
    { path: 'Report.docx', reason: 'nameConflict' },
    { path: 'link', reason: 'linkOutside' },
    { path: 'pipe', reason: 'special' },
    { path: 'hard', reason: 'hardLink' },
  ],
};

describe('CloudPreSendBar', () => {
  beforeEach(() => {
    setLanguage('zh-CN');
  });

  afterEach(() => {
    cleanup();
    setLanguage('system');
  });

  it('shows upload size, estimated time, and expandable non-selectable excluded files', () => {
    render(
      <DesignSystemProvider>
        <CloudPreSendBar
          scan={SAMPLE_SCAN}
          scanning={null}
          freeBytes={100 * 1024 * 1024}
          bytesPerSecond={2 * 1024 * 1024}
          permissionMode="smart"
          localOnlyConnectors={[]}
          onSmart={vi.fn()}
          onUseThisComputer={vi.fn()}
        />
      </DesignSystemProvider>,
    );

    expect(screen.getByText(/上传大小/)).toHaveTextContent('10.0 MB');
    expect(screen.getByText(/预计时间/)).toHaveTextContent('约 5 秒');

    const toggle = screen.getByRole('button', { name: /不上传的文件/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('.env')).toHaveAttribute('title', '.env');
    expect(screen.getByText('.env').closest('li')).toHaveTextContent('包含密钥或密码，留在这台电脑');
    expect(screen.getByText('link').closest('li')).toHaveTextContent('指向文件夹外的位置');
    expect(screen.getByText('pipe').closest('li')).toHaveTextContent('特殊系统文件');
    expect(screen.getByText('hard').closest('li')).toHaveTextContent('此文件有其他硬链接');
    expect(screen.getByText('certs/server.pem')).toBeInTheDocument();
    // A file left out for its name says why under it.
    expect(screen.getByText('Report.docx').closest('li')).toHaveTextContent('和另一个文件只差大小写或写法，在有些电脑上会被当成同一个文件');
    expect(screen.getByText('.env').closest('li')).not.toHaveTextContent('和另一个文件');
    // Excluded files cannot be individually toggled.
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('shows both folder size and server free space when folder does not fit', () => {
    render(
      <DesignSystemProvider>
        <CloudPreSendBar
          scan={SAMPLE_SCAN}
          scanning={null}
          freeBytes={4 * 1024 * 1024}
          bytesPerSecond={2 * 1024 * 1024}
          permissionMode="smart"
          localOnlyConnectors={[]}
          onSmart={vi.fn()}
          onUseThisComputer={vi.fn()}
        />
      </DesignSystemProvider>,
    );

    // The 10 MB folder needs one chunk more while the server puts it together (`uploadSpaceNeeded`).
    const notice = screen.getByTestId('cloud-no-space-notice');
    expect(notice).toHaveTextContent('14.0 MB');
    expect(notice).toHaveTextContent('4.0 MB');
  });

  it('shows waiting hint when permission mode is standard', () => {
    const onSmart = vi.fn();
    render(
      <DesignSystemProvider>
        <CloudPreSendBar
          scan={null}
          scanning={null}
          freeBytes={null}
          bytesPerSecond={2 * 1024 * 1024}
          permissionMode="standard"
          localOnlyConnectors={[]}
          onSmart={onSmart}
          onUseThisComputer={vi.fn()}
        />
      </DesignSystemProvider>,
    );

    expect(screen.getByText('需要你确认时，任务会停下等你回来')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '改为替我审批' }));
    expect(onSmart).toHaveBeenCalledOnce();
  });

  it.each([{ connectors: [] }, { connectors: [{ id: 'tool', name: 'Local' }] }])('offers a local switch on a slow scan with $connectors', ({ connectors }) => {
    vi.useFakeTimers();
    try {
      const page = (files: number) => <DesignSystemProvider>
        <CloudPreSendBar scan={null} scanning={{ root: '/work', files, bytes: 0 }} freeBytes={null}
          bytesPerSecond={null} permissionMode="smart" localOnlyConnectors={connectors} onSmart={vi.fn()} onUseThisComputer={vi.fn()} />
      </DesignSystemProvider>;
      const view = render(page(0));
      act(() => vi.advanceTimersByTime(1999));
      view.rerender(page(2));
      const line = screen.getByText(/正在扫描文件夹/).closest('[role="status"]')?.parentElement;
      expect(line?.querySelector('button')).toBeNull();
      act(() => vi.advanceTimersByTime(1));
      expect(line).toContainElement(screen.getByRole('button', { name: '改用这台电脑' }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('lists local-only connectors without requiring confirmation', () => {
    const onUseThisComputer = vi.fn();
    render(
      <DesignSystemProvider>
        <CloudPreSendBar
          scan={null}
          scanning={null}
          freeBytes={null}
          bytesPerSecond={2 * 1024 * 1024}
          permissionMode="smart"
          localOnlyConnectors={[{ id: 'c1', name: '本地数据库' }, { id: 'c2', name: '财务插件' }]}
          onSmart={vi.fn()}
          onUseThisComputer={onUseThisComputer}
        />
      </DesignSystemProvider>,
    );

    expect(screen.getByText(/本地数据库/)).toBeInTheDocument();
    expect(screen.getByText(/财务插件/)).toBeInTheDocument();
    expect(screen.getByText(/只能在这台电脑上用/)).toBeInTheDocument();

    expect(screen.queryByRole('button', { name: '继续发送' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '改用这台电脑' }));
    expect(onUseThisComputer).toHaveBeenCalledTimes(1);
  });
});

describe('ConnectedCloudPreSend', () => {
  beforeEach(() => {
    setLanguage('zh-CN');
    vi.spyOn(cloudConnection, 'getSnapshot').mockReturnValue({
      status: 'connected', revision: 1, server: { serverId: 's', deviceId: 'd', serverName: 'S', serverEndpointId: 'ep' },
    });
    vi.spyOn(cloudConnection, 'start').mockResolvedValue();
    vi.spyOn(cloudConnection, 'call').mockResolvedValue({ freeBytes: 100 * 1024 * 1024, capacityKind: 'disk' });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setLanguage('system');
  });

  it('ends the scanning line with the reason when the folder cannot be read, and scans again on 重新扫描', async () => {
    const outsidePickedFolders = { ok: false, error: { code: 'outsideScope', message: 'fs: path is outside the allowed scope: /Users/Shared/work' } };
    let scanReply: unknown = outsidePickedFolders;
    const host = vi.fn(async (action: string) => {
      if (action === 'upload.scan') return scanReply;
      if (action === 'upload.speed') return { ok: true, value: 1024 * 1024 };
      throw new Error(`Unexpected ${action}`);
    });
    vi.stubGlobal('__ABU_SHELL__', { cloud: host });
    const onSpaceBlockedChange = vi.fn();
    render(
      <DesignSystemProvider>
        <ConnectedCloudPreSend
          localFolderPath="/Users/Shared/work"
          hasCloudFolder={false}
          permissionMode="smart"
          onBlockChange={onSpaceBlockedChange}
          onSmart={vi.fn()}
          onUseThisComputer={vi.fn()}
        />
      </DesignSystemProvider>,
    );

    const failure = await screen.findByTestId('cloud-scan-failure');
    expect(failure).toHaveTextContent('无法读取这个文件夹：这个位置需要你在选择框中选过才能读取。');
    expect(failure).not.toHaveTextContent('allowed scope');
    expect(screen.queryByText(/正在扫描文件夹/)).not.toBeInTheDocument();

    scanReply = { ok: true, value: { ...SAMPLE_SCAN, root: '/Users/Shared/work' } };
    fireEvent.click(screen.getByRole('button', { name: '重新扫描' }));
    expect(await screen.findByText(/上传大小/)).toHaveTextContent('10.0 MB');
    expect(screen.queryByTestId('cloud-scan-failure')).not.toBeInTheDocument();
    expect(host.mock.calls.filter(([action]) => action === 'upload.scan')).toHaveLength(2);
    expect(onSpaceBlockedChange).toHaveBeenCalledWith('scanning');
    expect(onSpaceBlockedChange).toHaveBeenLastCalledWith(null);
  });
});
