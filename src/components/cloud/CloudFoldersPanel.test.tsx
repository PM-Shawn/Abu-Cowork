// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { RpcErrorCode } from '@abu/protocol';
import { DesignSystemProvider } from '@/components/ds/provider';
import { setLanguage } from '@/i18n';
import { CloudRpcError } from '@/core/cloud/client';
import { cloudConnection } from '@/core/cloud/connection';
import type { CloudTaskDeps } from '@/core/cloud/uploadPlan';
import { passSettleInterval } from '@/test/dsWindows';
import CloudFoldersPanel from './CloudFoldersPanel';

const T = 1_796_860_800_000;

function fakeCloudFolderDeps(sendAnswer: Record<string, unknown> = { ok: true }) {
  let folders = [{ id: 'f1', name: '每周资料', createdAt: T }];
  const filesByFolder: Record<string, Array<{ path: string; size: number; sha256: string; mtime: number; executable: boolean }>> = {
    f1: [{ path: 'data.xlsx', size: 4096, sha256: 'a'.repeat(64), mtime: T, executable: false }],
  };
  const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method === 'cloudFolders.list') return { items: folders };
    if (method === 'cloudFolders.create') {
      const id = `f${folders.length + 1}`;
      folders = [...folders, { id, name: String(params.name), createdAt: T }];
      filesByFolder[id] = [];
      return { folderId: id };
    }
    if (method === 'cloudFolders.delete') {
      folders = folders.filter((f) => f.id !== params.folderId);
      return { ok: true };
    }
    if (method === 'cloudFolders.files.list') {
      return { items: filesByFolder[String(params.folderId)] ?? [] };
    }
    if (method === 'cloudFolders.files.put') {
      const fid = String(params.folderId);
      filesByFolder[fid] = [
        ...(filesByFolder[fid] ?? []).filter((f) => f.path !== params.path),
        {
          path: String(params.path),
          size: Number(params.size),
          sha256: String(params.sha256),
          mtime: Number(params.mtime),
          executable: Boolean(params.executable),
        },
      ];
      return { transferId: 't1', kind: 'upload', offset: 0 };
    }
    if (method === 'cloudFolders.files.get') {
      return { transferId: 't2', kind: 'download', offset: 0 };
    }
    if (method === 'cloudFolders.files.delete') {
      const fid = String(params.folderId);
      filesByFolder[fid] = (filesByFolder[fid] ?? []).filter((f) => f.path !== params.path);
      return { ok: true };
    }
    throw new Error(`Unexpected method ${method}`);
  });
  const host = vi.fn(async (action: string, req: Record<string, unknown>) => {
    if (action === 'file.describe') {
      const name = String(req.path).split('/').pop()!;
      return { token: 'tok-1', name, size: 1024, sha256: 'b'.repeat(64), mtime: T, executable: false };
    }
    if (action === 'file.send') return sendAnswer;
    if (action === 'file.chooseFolder') return '/Users/demo/Downloads';
    if (action === 'file.save') return { placed: true, path: String(req.name) };
    throw new Error(`Unexpected action ${action}`);
  });
  let seq = 0;
  const deps: CloudTaskDeps = {
    call: call as unknown as CloudTaskDeps['call'],
    host: host as unknown as CloudTaskDeps['host'],
    serverId: 's1',
    deviceId: 'd1',
    newRequestId: () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`,
  };
  return { deps, call, host };
}

describe('CloudFoldersPanel', () => {
  beforeEach(() => {
    vi.spyOn(cloudConnection, 'getSnapshot').mockReturnValue({ status: 'connected', revision: 1,
      server: { serverId: 's1', deviceId: 'd1', serverName: 'Server', serverEndpointId: 'e' } });
    setLanguage('zh-CN');
    vi.mocked(openDialog).mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
    setLanguage('system');
  });

  it.each(['create', 'delete'])('allows retry after a failed refresh during %s', async kind => {
    vi.useFakeTimers({ now: T });
    const { deps, call } = fakeCloudFolderDeps();
    await act(async () => { render(<CloudFoldersPanel deps={deps} revision={1} />, { wrapper: DesignSystemProvider }); });
    await act(async () => { fireEvent.click(screen.getByText('每周资料')); });
    if (kind === 'create') {
      fireEvent.click(screen.getByText('新建云端文件夹'));
      fireEvent.change(screen.getByLabelText('文件夹名称'), { target: { value: '新文件夹' } });
      call.mockImplementationOnce(call.getMockImplementation()!).mockRejectedValueOnce(new Error('refresh'));
      await act(async () => { fireEvent.click(screen.getByText('创建')); });
      expect(screen.queryByRole('dialog')).toBeNull();
    } else {
      fireEvent.click(screen.getAllByText('删除')[0]);
      passSettleInterval();
      call.mockRejectedValueOnce(new Error('refresh'));
      await act(async () => { fireEvent.click(within(screen.getByRole('alertdialog')).getByText('删除')); });
      expect(screen.getByText('上传文件').closest('button')).toBeDisabled();
    }
    expect(screen.getByText(/显示的是上次读取/)).toBeVisible();
    await act(async () => { fireEvent.click(screen.getByText('重试')); });
    expect(screen.queryByText(/显示的是上次读取/)).toBeNull();
    expect(screen.getByText('上传文件').closest('button')).toBeEnabled();
    expect(screen.getAllByText('删除')[0].closest('button')).toBeEnabled();
    if (kind === 'create') expect(screen.getByRole('button', { name: '新文件夹' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('ignores an earlier failure after a fresh folder list', async () => {
    vi.useFakeTimers({ now: T });
    const { deps, call } = fakeCloudFolderDeps();
    let fail!: (error: Error) => void;
    call.mockReturnValueOnce(new Promise<never>((_, reject) => { fail = reject; }));
    const view = render(<CloudFoldersPanel deps={deps} revision={1} />, { wrapper: DesignSystemProvider });
    await act(async () => { view.rerender(<CloudFoldersPanel deps={{ ...deps }} revision={1} />); });
    await act(async () => { fail(new Error('old')); });
    await act(async () => { fireEvent.click(screen.getByText('每周资料')); });
    expect(screen.getByText('上传文件').closest('button')).toBeEnabled();
  });

  it.each(['revision', 'server', 'offer', 'second', 'picker', 'download'])('stops a transfer at %s when the connection changes', async stage => {
    vi.useFakeTimers({ now: T });
    const { deps, call, host } = fakeCloudFolderDeps();
    await act(async () => { render(<CloudFoldersPanel deps={deps} revision={1} />, { wrapper: DesignSystemProvider }); });
    await act(async () => { fireEvent.click(screen.getByText('每周资料')); });
    const snapshot = cloudConnection.getSnapshot();
    const change = () => vi.mocked(cloudConnection.getSnapshot).mockReturnValue(stage === 'server'
      ? { ...snapshot, server: { ...snapshot.server!, serverId: 'other' } }
      : { ...snapshot, revision: 2 });
    const local = host.getMockImplementation()!;
    const remote = call.getMockImplementation()!;
    host.mockImplementation(async (action, req) => {
      const result = await local(action, req);
      if (action === 'file.describe' && ['revision', 'server'].includes(stage)
        || action === 'file.send' && stage === 'second' || action === 'file.chooseFolder' && stage === 'picker') change();
      return result;
    });
    call.mockImplementation(async (method, params) => {
      const result = await remote(method, params);
      if (stage === 'offer' || stage === 'download') change();
      return result;
    });
    const downloading = stage === 'picker' || stage === 'download';
    vi.mocked(openDialog).mockResolvedValueOnce(['/one', '/two']);
    await act(async () => { fireEvent.click(screen.getByText(downloading ? '下载到电脑' : '上传文件')); });
    expect(call.mock.calls.filter(([m]) => m.endsWith('.put'))).toHaveLength(['offer', 'second'].includes(stage) ? 1 : 0);
    expect(call.mock.calls.filter(([m]) => m.endsWith('.get'))).toHaveLength(stage === 'download' ? 1 : 0);
    expect(host.mock.calls.filter(([m]) => m === 'file.save' || m === 'file.send')).toHaveLength(stage === 'second' ? 1 : 0);
    expect(host.mock.calls.filter(([m]) => m === 'file.describe')).toHaveLength(downloading ? 0 : 1);
  });

  it.each(['folder', 'file', 'connection'])('checks the %s again before deleting from cloud storage', async change => {
    vi.useFakeTimers({ now: T });
    const { deps, call } = fakeCloudFolderDeps();
    await act(async () => { render(<CloudFoldersPanel deps={deps} revision={1} />, { wrapper: DesignSystemProvider }); });
    if (change === 'file') await act(async () => { fireEvent.click(screen.getByRole('button', { name: '每周资料' })); });
    fireEvent.click(screen.getAllByRole('button', { name: '删除' }).at(-1)!);
    passSettleInterval();
    if (change === 'file') await deps.call('cloudFolders.files.put', {
      folderId: 'f1', path: 'data.xlsx', size: 4096, sha256: 'c'.repeat(64), mtime: T, executable: false, clientRequestId: deps.newRequestId(),
    });
    if (change === 'folder') await deps.call('cloudFolders.delete', { folderId: 'f1', clientRequestId: deps.newRequestId() });
    if (change === 'connection') vi.mocked(cloudConnection.getSnapshot).mockReturnValue({ ...cloudConnection.getSnapshot(), revision: 2 });
    call.mockClear();
    await act(async () => { fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '删除' })); });
    expect(call.mock.calls.map(([method]) => method)).not.toContain(change === 'file' ? 'cloudFolders.files.delete' : 'cloudFolders.delete');
    if (change === 'folder') expect(screen.queryByText('每周资料')).toBeNull();
  });

  it('creates a folder, views files, uploads, downloads to computer, and deletes file and folder', async () => {
    const { deps, call, host } = fakeCloudFolderDeps();
    render(
      <DesignSystemProvider>
        <CloudFoldersPanel deps={deps} revision={1} />
      </DesignSystemProvider>,
    );

    expect(await screen.findByText('每周资料')).toBeInTheDocument();

    // Create a new cloud folder.
    fireEvent.click(screen.getByRole('button', { name: '新建云端文件夹' }));
    const createDialog = await screen.findByRole('dialog', { name: '新建云端文件夹' });
    expect(within(createDialog).getByRole('button', { name: '创建' })).toHaveAttribute('form', createDialog.querySelector('form')!.id);
    fireEvent.change(within(createDialog).getByLabelText('文件夹名称'), { target: { value: '月报素材' } });
    fireEvent.click(within(createDialog).getByRole('button', { name: '创建' }));
    const folder = await screen.findByRole('button', { name: '月报素材' });
    expect(folder).toHaveAttribute('aria-expanded', 'true');
    expect((await screen.findByText('文件夹里还没有文件')).tagName).not.toBe('P');

    // Open existing folder and view its files.
    fireEvent.click(screen.getByRole('button', { name: '每周资料' }));
    expect(await screen.findByText('data.xlsx')).toBeInTheDocument();
    expect(folder).toHaveAttribute('aria-expanded', 'false');

    // Upload a file into the opened folder.
    vi.mocked(openDialog).mockResolvedValueOnce(['/Users/demo/notes.txt']);
    fireEvent.click(screen.getByRole('button', { name: '上传文件' }));
    expect(await screen.findByText('notes.txt')).toBeInTheDocument();

    // Download a file to computer, into the folder picked in the main process's dialog.
    fireEvent.click(screen.getAllByRole('button', { name: '下载到电脑' })[0]);
    await waitFor(() => expect(host).toHaveBeenCalledWith('file.chooseFolder', { serverId: 's1', title: '下载到电脑' }));
    await waitFor(() => expect(host).toHaveBeenCalledWith('file.save', expect.objectContaining({
      folder: '/Users/demo/Downloads',
      name: 'data.xlsx',
    })));

    // Delete a file with confirmation.
    const files = screen.getByRole('list', { name: '每周资料' });
    expect(within(files).getByText('data.xlsx').closest('li')).toHaveTextContent('4.0 KB');
    fireEvent.click(within(files).getAllByRole('button', { name: '删除' })[0]);
    const fileConfirm = await screen.findByRole('alertdialog', { name: '删除文件？' });
    expect(fileConfirm).toHaveTextContent('data.xlsx');
    passSettleInterval();
    fireEvent.click(within(fileConfirm).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(screen.queryByText('data.xlsx')).toBeNull());

    // Delete a cloud folder with confirmation.
    const folderSection = screen.getByTestId('cloud-folders-list');
    fireEvent.click(within(folderSection).getAllByRole('button', { name: '删除' })[0]);
    const folderConfirm = await screen.findByRole('alertdialog', { name: '删除云端文件夹？' });
    expect(folderConfirm).toHaveTextContent('每周资料');
    passSettleInterval();
    fireEvent.click(within(folderConfirm).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('cloudFolders.delete', expect.objectContaining({ folderId: 'f1' })));
    await waitFor(() => expect(within(folderSection).queryByText('每周资料')).toBeNull());
  });

  it('keeps the list of the folder in view when an upload into the folder left before finishes, and deletes the file there', async () => {
    const { deps, call, host } = fakeCloudFolderDeps();
    await deps.call('cloudFolders.create', { name: '月报素材', clientRequestId: deps.newRequestId() });
    const put = { mtime: T, executable: false, clientRequestId: deps.newRequestId() };
    await deps.call('cloudFolders.files.put', { ...put, folderId: 'f1', path: 'report.docx', size: 1, sha256: 'c'.repeat(64) });
    await deps.call('cloudFolders.files.put', { ...put, folderId: 'f2', path: 'report.docx', size: 2048, sha256: 'd'.repeat(64) });
    let finishSend = () => {};
    const sent = new Promise<void>((resolve) => { finishSend = resolve; });
    const answer = host.getMockImplementation()!;
    host.mockImplementation(async (action: string, req: Record<string, unknown>) => {
      if (action === 'file.send') await sent;
      return answer(action, req);
    });
    render(
      <DesignSystemProvider>
        <CloudFoldersPanel deps={deps} revision={1} />
      </DesignSystemProvider>,
    );

    fireEvent.click(await screen.findByRole('button', { name: '每周资料' }));
    expect(await screen.findByText('data.xlsx')).toBeInTheDocument();
    vi.mocked(openDialog).mockResolvedValueOnce(['/Users/demo/notes.txt']);
    fireEvent.click(screen.getByRole('button', { name: '上传文件' }));
    await waitFor(() => expect(host).toHaveBeenCalledWith('file.send', expect.anything()));

    fireEvent.click(screen.getByRole('button', { name: '月报素材' }));
    const shown = await screen.findByRole('list', { name: '月报素材' });
    expect(within(shown).getByText('report.docx').closest('li')).toHaveTextContent('2.0 KB');
    finishSend();
    await waitFor(() => expect(call).toHaveBeenCalledWith('cloudFolders.files.list', { folderId: 'f1' }));
    await waitFor(() => expect(call.mock.calls.filter(([method]) => method === 'cloudFolders.files.list')).toHaveLength(3));

    const files = screen.getByRole('list', { name: '月报素材' });
    expect(within(files).getByText('report.docx').closest('li')).toHaveTextContent('2.0 KB');
    expect(within(files).queryByText('data.xlsx')).toBeNull();
    fireEvent.click(within(files).getByRole('button', { name: '删除' }));
    const confirmDelete = await screen.findByRole('alertdialog', { name: '删除文件？' });
    passSettleInterval();
    fireEvent.click(within(confirmDelete).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('cloudFolders.files.delete', expect.objectContaining({ folderId: 'f2', path: 'report.docx' })));
  });

  it('says a file another computer deleted is gone, and shows the folder as it is now', async () => {
    const { deps, call } = fakeCloudFolderDeps();
    render(
      <DesignSystemProvider>
        <CloudFoldersPanel deps={deps} revision={1} />
      </DesignSystemProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: '每周资料' }));
    const files = await screen.findByRole('list', { name: '每周资料' });
    expect(within(files).getByText('data.xlsx')).toBeInTheDocument();
    // Another computer deletes the file between the final read and the delete.
    const answer = call.getMockImplementation()!;
    call.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === 'cloudFolders.files.delete') {
        await answer(method, params);
        throw new CloudRpcError(RpcErrorCode.notFound, 'File not found');
      }
      return answer(method, params);
    });

    fireEvent.click(within(files).getByRole('button', { name: '删除' }));
    const confirmDelete = await screen.findByRole('alertdialog', { name: '删除文件？' });
    passSettleInterval();
    fireEvent.click(within(confirmDelete).getByRole('button', { name: '删除' }));

    expect(await screen.findByText('这个文件已经不在云端文件夹里了。')).toBeInTheDocument();
    expect(screen.queryByText('File not found')).toBeNull();
    await waitFor(() => expect(screen.queryByText('data.xlsx')).toBeNull());
  });

  it('says why the files of a folder could not be read, in place of a list, and reads them again on 重试', async () => {
    const { deps, call } = fakeCloudFolderDeps();
    const answer = call.getMockImplementation()!;
    // The connection drops while the files are read.
    call.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === 'cloudFolders.files.list') throw new CloudRpcError(RpcErrorCode.internalError, 'Socket hang up at 10.0.0.2');
      return answer(method, params);
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    render(
      <DesignSystemProvider>
        <CloudFoldersPanel deps={deps} revision={1} />
      </DesignSystemProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: '每周资料' }));

    const failure = await screen.findByTestId('cloud-folder-files-failure');
    expect(failure).toHaveTextContent('没能读取这个文件夹里的文件');
    expect(screen.queryByText(/Socket hang up/)).toBeNull();
    expect(within(screen.getByTestId('cloud-folder-files-panel')).queryByText('加载中...')).toBeNull();

    call.mockImplementation(answer);
    fireEvent.click(within(failure).getByRole('button', { name: '重试' }));
    expect(await screen.findByText('data.xlsx')).toBeInTheDocument();
    expect(screen.queryByTestId('cloud-folder-files-failure')).toBeNull();
  });

  it('reads the list of folders again when the folder in view was deleted on another device', async () => {
    const { deps, call } = fakeCloudFolderDeps();
    render(
      <DesignSystemProvider>
        <CloudFoldersPanel deps={deps} revision={1} />
      </DesignSystemProvider>,
    );
    expect(await screen.findByRole('button', { name: '每周资料' })).toBeInTheDocument();
    // Another device deletes the whole folder before its files are read.
    await deps.call('cloudFolders.delete', { folderId: 'f1', clientRequestId: deps.newRequestId() });
    const answer = call.getMockImplementation()!;
    call.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === 'cloudFolders.files.list') throw new CloudRpcError(RpcErrorCode.notFound, 'Cloud folder not found');
      return answer(method, params);
    });

    fireEvent.click(screen.getByRole('button', { name: '每周资料' }));

    expect(await screen.findByText('这个云端文件夹已经被删除了。')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '每周资料' })).toBeNull();
    expect(screen.queryByTestId('cloud-folder-files-panel')).toBeNull();
    expect(await screen.findByText('还没有云端文件夹')).toBeInTheDocument();
  });

  it('says why the list of folders could not be read, and reads it again on 重试', async () => {
    const { deps, call } = fakeCloudFolderDeps();
    const answer = call.getMockImplementation()!;
    call.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === 'cloudFolders.list') throw new CloudRpcError(RpcErrorCode.internalError, 'database is locked');
      return answer(method, params);
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    render(
      <DesignSystemProvider>
        <CloudFoldersPanel deps={deps} revision={1} />
      </DesignSystemProvider>,
    );

    const failure = await screen.findByTestId('cloud-folders-failure');
    expect(failure).toHaveTextContent('没能读取云端文件夹');
    expect(screen.queryByText(/database is locked/)).toBeNull();
    call.mockImplementation(answer);
    fireEvent.click(within(failure).getByRole('button', { name: '重试' }));
    expect(await screen.findByRole('button', { name: '每周资料' })).toBeInTheDocument();
    expect(screen.queryByTestId('cloud-folders-failure')).toBeNull();
  });

  it('says why a file the folder holds in another spelling was not uploaded', async () => {
    const { deps } = fakeCloudFolderDeps({
      ok: false, reason: 'refused', error: { code: RpcErrorCode.nameTakenBySpelling, message: 'DATA.xlsx and data.xlsx are one name on some computers' },
    });
    render(
      <DesignSystemProvider>
        <CloudFoldersPanel deps={deps} revision={1} />
      </DesignSystemProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: '每周资料' }));
    expect(await screen.findByText('data.xlsx')).toBeInTheDocument();

    vi.mocked(openDialog).mockResolvedValueOnce(['/Users/demo/DATA.xlsx']);
    fireEvent.click(screen.getByRole('button', { name: '上传文件' }));
    expect(await screen.findByText('上传失败：和另一个文件只差大小写或写法，在有些电脑上会被当成同一个文件')).toBeInTheDocument();
  });

  it('says a folder of the same name is there when the cloud folder refused a file for that', async () => {
    const { deps } = fakeCloudFolderDeps({
      ok: false, reason: 'refused', error: { code: RpcErrorCode.nameTakenByFolder, message: 'drafts is a folder' },
    });
    render(
      <DesignSystemProvider>
        <CloudFoldersPanel deps={deps} revision={1} />
      </DesignSystemProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: '每周资料' }));
    expect(await screen.findByText('data.xlsx')).toBeInTheDocument();

    vi.mocked(openDialog).mockResolvedValueOnce(['/Users/demo/drafts']);
    fireEvent.click(screen.getByRole('button', { name: '上传文件' }));
    expect(await screen.findByText('上传失败：已经有同名的文件夹')).toBeInTheDocument();
  });

  it('says a file of the same name is there when the cloud folder refused a file for a folder on its way', async () => {
    const { deps } = fakeCloudFolderDeps({
      ok: false, reason: 'refused', error: { code: RpcErrorCode.nameTakenByFile, message: 'a.txt/b.txt is not inside a folder' },
    });
    render(
      <DesignSystemProvider>
        <CloudFoldersPanel deps={deps} revision={1} />
      </DesignSystemProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: '每周资料' }));
    expect(await screen.findByText('data.xlsx')).toBeInTheDocument();

    vi.mocked(openDialog).mockResolvedValueOnce(['/Users/demo/b.txt']);
    fireEvent.click(screen.getByRole('button', { name: '上传文件' }));
    expect(await screen.findByText('上传失败：已经有同名的文件')).toBeInTheDocument();
  });
});
