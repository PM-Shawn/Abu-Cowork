// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DesignSystemProvider } from '@/components/ds/provider';
import { setLanguage } from '@/i18n';
import { cloudConnection } from '@/core/cloud/connection';
import { fakeRequests } from '@/test/cloudRequests';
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

  it('keeps upload estimates and excluded files out of the composer', () => {
    render(
      <DesignSystemProvider>
        <CloudPreSendBar
          scan={SAMPLE_SCAN}
          freeBytes={100 * 1024 * 1024}
        />
      </DesignSystemProvider>,
    );

    expect(screen.queryByTestId('cloud-pre-send-bar')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('shows both folder size and server free space when folder does not fit', () => {
    render(
      <DesignSystemProvider>
        <CloudPreSendBar
          scan={SAMPLE_SCAN}
          freeBytes={4 * 1024 * 1024}
        />
      </DesignSystemProvider>,
    );

    // The 10 MB folder needs one chunk more while the server puts it together (`uploadSpaceNeeded`).
    const notice = screen.getByTestId('cloud-no-space-notice');
    expect(notice).toHaveTextContent('14.0 MB');
    expect(notice).toHaveTextContent('4.0 MB');
  });

  it('keeps permission settings out of the composer', () => {
    const onSmart = vi.fn();
    render(
      <DesignSystemProvider>
        <CloudPreSendBar
          scan={null}
          freeBytes={null}
          {...{ permissionMode: 'standard', onSmart }}
        />
      </DesignSystemProvider>,
    );

    expect(screen.queryByTestId('cloud-pre-send-bar')).toBeNull();
    expect(onSmart).not.toHaveBeenCalled();
  });

  it.each([{ connectors: [] }, { connectors: [{ id: 'tool', name: 'Local' }] }])('keeps a slow scan silent with $connectors', ({ connectors }) => {
    vi.useFakeTimers();
    try {
      const page = (files: number) => <DesignSystemProvider>
        <CloudPreSendBar scan={null} freeBytes={null}
          {...{ scanning: { root: '/work', files, bytes: 0 }, localOnlyConnectors: connectors }} />
      </DesignSystemProvider>;
      const view = render(page(0));
      act(() => vi.advanceTimersByTime(1999));
      view.rerender(page(2));
      expect(screen.queryByRole('status')).toBeNull();
      act(() => vi.advanceTimersByTime(1));
      expect(screen.queryByRole('button')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps local-only connectors out of the composer', () => {
    const onUseThisComputer = vi.fn();
    render(
      <DesignSystemProvider>
        <CloudPreSendBar
          scan={null}
          freeBytes={null}
          {...{ localOnlyConnectors: [{ id: 'c1', name: '本地数据库' }], onUseThisComputer }}
        />
      </DesignSystemProvider>,
    );

    expect(screen.queryByTestId('cloud-pre-send-bar')).toBeNull();
    expect(onUseThisComputer).not.toHaveBeenCalled();
  });
});

describe('ConnectedCloudPreSend', () => {
  beforeEach(() => {
    setLanguage('zh-CN');
    vi.spyOn(cloudConnection, 'getSnapshot').mockReturnValue({
      status: 'connected', revision: 1, dataEpoch: 'epoch-1', server: { serverId: 's', deviceId: 'd', serverName: 'S', serverEndpointId: 'ep' },
    });
    vi.spyOn(cloudConnection, 'start').mockResolvedValue();
    fakeRequests().call.mockResolvedValue({ freeBytes: 100 * 1024 * 1024, capacityKind: 'disk' });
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
          onBlockChange={onSpaceBlockedChange}
        />
      </DesignSystemProvider>,
    );

    const failure = await screen.findByTestId('cloud-scan-failure');
    expect(failure).toHaveTextContent('无法读取这个文件夹：这个位置需要你在选择框中选过才能读取。');
    expect(failure).not.toHaveTextContent('allowed scope');
    expect(screen.queryByText(/正在扫描文件夹/)).not.toBeInTheDocument();

    scanReply = { ok: true, value: { ...SAMPLE_SCAN, root: '/Users/Shared/work' } };
    fireEvent.click(screen.getByRole('button', { name: '重新扫描' }));
    await waitFor(() => expect(onSpaceBlockedChange).toHaveBeenLastCalledWith(null));
    expect(screen.queryByText(/上传大小/)).toBeNull();
    expect(screen.queryByTestId('cloud-scan-failure')).not.toBeInTheDocument();
    expect(host.mock.calls.filter(([action]) => action === 'upload.scan')).toHaveLength(2);
    expect(onSpaceBlockedChange).toHaveBeenCalledWith('scanning');
    expect(onSpaceBlockedChange).toHaveBeenLastCalledWith(null);
  });
});
