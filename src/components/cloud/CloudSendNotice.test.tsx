// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DesignSystemProvider } from '@/components/ds/provider';
import { putOfferBack, retrySend, runOfferHere, runSendHere } from '@/core/cloud/cloudSend';
import { setLanguage } from '@/i18n';
import { useCloudTaskStore, type CloudSendFailure, type CloudSendState } from '@/stores/cloudTaskStore';
import CloudSendNotice from './CloudSendNotice';

vi.mock('@/core/cloud/cloudSend', () => ({
  putOfferBack: vi.fn(async () => {}), retrySend: vi.fn(async () => {}), runOfferHere: vi.fn(async () => {}), runSendHere: vi.fn(async () => {}),
}));

const HERE = 'local-1';
const TASK = { message: '整理收据', permissionMode: 'smart' as const, model: { providerId: 'p', modelId: 'm' } };

function show(patch: Partial<CloudSendState>) {
  useCloudTaskStore.setState({ sends: { [HERE]: {
    phase: 'failed', sentBytes: 0, totalBytes: 0, request: { task: TASK, localFolderPath: null, attachments: [], messageId: 'm1' }, ...patch,
  } as CloudSendState } });
  render(<DesignSystemProvider><CloudSendNotice conversationId={HERE} /></DesignSystemProvider>);
}

const names = () => within(screen.getByTestId('cloud-send-notice')).getAllByRole('button').map(button => button.textContent);
const press = (name: string) => act(async () => { fireEvent.click(screen.getByRole('button', { name })); });

describe('CloudSendNotice', () => {
  beforeEach(() => {
    setLanguage('zh-CN');
    useCloudTaskStore.setState({ sends: {}, offers: {} });
    vi.clearAllMocks();
  });
  afterEach(() => {
    cleanup();
    setLanguage('system');
  });

  it('shows nothing while the task is on its way', () => {
    show({ phase: 'uploading' });
    expect(screen.queryByTestId('cloud-send-notice')).toBeNull();
  });

  it.each<[CloudSendFailure, string[]]>([
    [{ kind: 'waiting', asked: false }, ['改用这台电脑']],
    [{ kind: 'unconfirmed', busy: false }, ['改用这台电脑']],
    [{ kind: 'otherServer' }, ['改用这台电脑']],
    [{ kind: 'nameConflict' }, ['改用这台电脑']],
    [{ kind: 'sourceChanged' }, ['重新上传', '改用这台电脑']],
  ])('offers for %o only what changes something', (failure, buttons) => {
    show({ failure });
    expect(names()).toEqual(buttons);
  });

  it.each<[CloudSendFailure['kind'], string]>([
    ['nameConflict', '和另一个文件只差大小写或写法，在有些电脑上会被当成同一个文件'],
    ['nameTakenByFolder', '已经有同名的文件夹'],
    ['nameTakenByFile', '已经有同名的文件'],
  ])('says why a cloud folder refused an attachment (%s)', (kind, reason) => {
    show({ failure: { kind } as CloudSendFailure });
    expect(screen.getByText(reason)).toBeInTheDocument();
  });

  it('says how much room is missing, and tries again on a press', async () => {
    show({ phase: 'noSpace', neededBytes: 3 * 1024 ** 3, freeBytes: 1024 ** 3 });
    expect(screen.getByTestId('cloud-send-notice')).toHaveTextContent('文件夹大小 3.00 GB，超过服务器剩余空间 1.00 GB');
    await press('重试');
    expect(retrySend).toHaveBeenCalledExactlyOnceWith(HERE);
  });

  it('warns that an offline run may repeat the task, and opens on going on waiting', async () => {
    const answers: boolean[] = [];
    vi.mocked(runSendHere).mockImplementation(async (_id, ask) => { answers.push(await ask('repeat')); });
    show({ failure: { kind: 'waiting', asked: true } });
    await press('改用这台电脑');
    const question = await screen.findByRole('alertdialog');
    expect(question).toHaveTextContent('服务器当前离线');
    const wait = within(question).getByRole('button', { name: '继续等待服务器' });
    await waitFor(() => expect(wait).toHaveFocus());
    await act(async () => { fireEvent.click(wait); });
    await waitFor(() => expect(answers).toEqual([false]));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await press('改用这台电脑');
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: '仍然在这台电脑运行' })); });
    await waitFor(() => expect(answers).toEqual([false, true]));
  });

  it('starts one action however often it is pressed', async () => {
    let end = () => {};
    vi.mocked(runSendHere).mockReturnValue(new Promise(resolve => { end = resolve; }));
    show({ failure: { kind: 'waiting', asked: false } });
    await press('改用这台电脑');
    await press('改用这台电脑');
    expect(runSendHere).toHaveBeenCalledOnce();
    await act(async () => { end(); });
  });

  it('lets the person run a message the cloud did not run, or have it back in the message field', async () => {
    useCloudTaskStore.setState({ offers: { [HERE]: { opId: 'op', messageId: 'm1', task: {
      conversationId: HERE, content: '整理收据', timestamp: 1, text: '整理收据', imagePaths: [], filePaths: [], folderPath: null,
    } } } });
    render(<DesignSystemProvider><CloudSendNotice conversationId={HERE} /></DesignSystemProvider>);
    expect(screen.getByTestId('cloud-send-notice')).toHaveTextContent('云端没有执行这个任务。');
    await press('在这台电脑执行');
    expect(runOfferHere).toHaveBeenCalledExactlyOnceWith(HERE);
    await press('编辑后发送');
    expect(putOfferBack).toHaveBeenCalledExactlyOnceWith(HERE);
  });
});
