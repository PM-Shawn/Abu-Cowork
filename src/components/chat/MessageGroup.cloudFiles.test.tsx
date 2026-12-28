// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { act, cleanup, fireEvent, render as renderBare, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { DesignSystemProvider } from '@/components/ds/provider';
import { cloudConnection, type CloudSnapshot } from '@/core/cloud/connection';
import type { CloudResultFile } from '@/core/cloud/resultFiles';
import * as imageEditing from '@/core/media/imageEditing';
import { useMediaJobStore } from '@/core/media/mediaJobs';
import { TOOL_NAMES } from '@/core/tools/toolNames';
import { __testing as turnChangesCache } from '@/hooks/useTurnChanges';
import { initLanguage } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore, type CloudWriteBackTurn } from '@/stores/cloudTaskStore';
import { usePreviewStore } from '@/stores/previewStore';
import { useToastStore } from '@/stores/toastStore';
import { useWorkProcessFoldStore } from '@/stores/workProcessFoldStore';
import { cloudImageEdit } from '@/test/cloudImageEdit';
import type { Conversation, Message } from '@/types';
import type { ImageEditRequest } from '@/types/media';
import MessageGroup from './MessageGroup';

const exists = vi.fn<(path: string) => Promise<boolean>>();
vi.mock('@/core/tools/fsBridge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/core/tools/fsBridge')>()),
  exists: (path: string) => exists(path),
}));

vi.mock('@/utils/pathUtils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/pathUtils')>()),
  loadLocalImage: vi.fn(async () => 'blob:image'),
}));

const readTurnIndex = vi.fn();
vi.mock('@/core/session/turnChanges', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/core/session/turnChanges')>()),
  readTurnIndex: (...args: unknown[]) => readTurnIndex(...args),
}));

const render = (ui: ReactElement) => renderBare(ui, { wrapper: DesignSystemProvider });

const ID = 'conversation-cloud-files';
const CONNECTED: CloudSnapshot = { status: 'connected', revision: 1, server: { serverId: 's', deviceId: 'd', serverName: 'S', serverEndpointId: 'ep' } };

function reply(loopId: string, paths: string[], answer = 'All done.'): Message[] {
  const files = paths.map((path) => ({ path }));
  return [
    { id: `${loopId}-user`, role: 'user', content: 'make the files', timestamp: 1_000, loopId, runState: 'completed', runEndedAt: 3_000 },
    { id: `${loopId}-work`, role: 'assistant', content: '', timestamp: 2_000, loopId, fileCards: 'declared',
      toolCalls: [{ id: `${loopId}-present`, name: TOOL_NAMES.PRESENT_FILES, input: { files },
        result: paths.map((path) => `Presented ${path}`).join('\n') }] },
    { id: `${loopId}-answer`, role: 'assistant', content: answer, timestamp: 2_500, loopId, fileCards: 'declared' },
  ];
}

function setConversation(messages: Message[], workspacePath?: string) {
  const conversation: Conversation = { id: ID, title: 'Files', messages, createdAt: 1_000, updatedAt: 3_000, status: 'idle', workspacePath };
  useChatStore.setState({ activeConversationId: ID, conversations: { [ID]: conversation }, agentStates: new Map() });
}

const result = (path: string, extra: Partial<CloudResultFile> = {}): CloudResultFile => ({ path, size: 42, sha256: 'a'.repeat(64), executable: false, ...extra });
const turn = (patch: Partial<CloudWriteBackTurn>): CloudWriteBackTurn => ({ loopId: null, asideNames: {}, keptFiles: [], ...patch });
const cards = () => screen.queryAllByTitle('Click to preview');
const names = () => cards().map((card) => within(card).queryByTitle(/\./)?.getAttribute('title') ?? card.querySelector('img')?.alt);
const group = (messages: Message[], extra: { last?: boolean; running?: boolean; moved?: boolean } = {}) => (
  <MessageGroup conversationId={ID} messages={messages} readOnly={!extra.moved} cloudConversation={!extra.moved} cloudRunning={extra.running}
    isLastGroup={extra.last ?? true} isLastGroupOfLoop />
);

describe('MessageGroup files of a cloud task', () => {
  let snapshot: CloudSnapshot;
  let onDisk: Set<string>;
  const openPreview = vi.fn();
  const originalOpenPreview = usePreviewStore.getState().openPreview;

  beforeEach(() => {
    initLanguage('en-US');
    turnChangesCache.reset();
    snapshot = CONNECTED;
    vi.spyOn(cloudConnection, 'getSnapshot').mockImplementation(() => snapshot);
    onDisk = new Set();
    exists.mockReset().mockImplementation(async (path) => onDisk.has(path));
    readTurnIndex.mockReset().mockResolvedValue({});
    openPreview.mockReset();
    usePreviewStore.setState({ openPreview });
    useToastStore.setState({ toasts: [] });
    useCloudTaskStore.setState({ links: {}, writeBackTurns: {}, resultFiles: {}, conversations: {}, sends: {}, needsFolder: {} });
    useCloudTaskStore.getState().link(ID, 'cloud-1', 's');
  });

  afterEach(() => {
    cleanup();
    useWorkProcessFoldStore.getState().reset();
    useCloudTaskStore.setState({ links: {}, writeBackTurns: {}, resultFiles: {} });
    usePreviewStore.setState({ openPreview: originalOpenPreview });
    useToastStore.setState({ toasts: [] });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('without a folder of this computer', () => {
    function hostAnswers(answers: Record<string, (input: Record<string, unknown>) => unknown>) {
      const host = vi.fn(async (action: string, input: Record<string, unknown>) => {
        const answer = answers[action];
        if (!answer) throw new Error(`No answer for ${action}`);
        return { ok: true, value: answer(input) };
      });
      vi.stubGlobal('__ABU_SHELL__', { cloud: host });
      return host;
    }

    it('shows what each reply presented, and in the last one also the results no reply presented', () => {
      const first = reply('run-1', ['/workspace/plan.md']);
      const second = reply('run-2', ['/workspace/report.md', '/workspace/gone.md']);
      setConversation([...first, ...second]);
      useCloudTaskStore.getState().setResultFiles(ID, [result('data.csv'), result('plan.md'), result('report.md')]);

      const { unmount } = render(group(first, { last: false }));
      expect(names()).toEqual(['plan.md']);
      unmount();
      render(group(second));
      expect(names()).toEqual(['report.md', 'data.csv']);
      expect(exists).not.toHaveBeenCalledWith(expect.stringContaining('/workspace/'));
    });

    it('waits with the files of the last reply while the server works on it', () => {
      const messages = reply('run-1', ['/workspace/report.md']);
      setConversation(messages);
      useCloudTaskStore.getState().setResultFiles(ID, [result('report.md')]);
      render(group(messages, { running: true }));
      expect(cards()).toHaveLength(0);
    });

    it('opens a kept copy in the preview', async () => {
      const messages = reply('run-1', ['/workspace/out/report.md']);
      setConversation(messages);
      useCloudTaskStore.getState().setResultFiles(ID, [result('out/report.md')]);
      const host = hostAnswers({ 'file.keep': () => '/kept/report.md' });
      render(group(messages));
      await act(async () => { fireEvent.click(cards()[0]); });
      expect(host).toHaveBeenCalledExactlyOnceWith('file.keep', { serverId: 's', localConversationId: ID, name: 'report.md', sha256: 'a'.repeat(64) });
      expect(openPreview).toHaveBeenCalledExactlyOnceWith('/kept/report.md', { keptCopyOf: '/workspace/out/report.md' });
    });

    it('opens the last file a reply presented by itself once the results of the watched run are here', async () => {
      const messages = reply('run-1', ['/workspace/plan.md', '/workspace/out/report.md', '/workspace/photo.png']);
      setConversation(messages);
      usePreviewStore.setState({ currentConversationId: ID });
      const files = [result('plan.md'), result('out/report.md'), result('photo.png'), result('zzz.csv')];
      useCloudTaskStore.getState().setResultFiles(ID, files);
      const host = hostAnswers({ 'file.keep': (input) => `/kept/${input.name}` });
      const { rerender } = render(group(messages, { running: true }));
      rerender(group(messages));
      await act(async () => {});
      // The list is still the one from before the run ended.
      expect(host.mock.calls.filter(([, input]) => input.name === 'report.md')).toEqual([]);

      await act(async () => { useCloudTaskStore.getState().setResultFiles(ID, [...files]); });
      await waitFor(() => expect(openPreview).toHaveBeenCalledExactlyOnceWith('/kept/report.md', { keptCopyOf: '/workspace/out/report.md' }));
      await act(async () => { useCloudTaskStore.getState().setResultFiles(ID, [...files]); });
      expect(openPreview).toHaveBeenCalledTimes(1);
    });

    it('opens a presented file by itself when the results arrive before the end of the reply has been shown', async () => {
      const messages = reply('run-1', ['/workspace/report.md']);
      const streaming = messages.map((message, index) => (index === messages.length - 1 ? { ...message, isStreaming: true } : message));
      setConversation(streaming);
      usePreviewStore.setState({ currentConversationId: ID });
      hostAnswers({ 'file.keep': () => '/kept/report.md' });
      const { rerender } = render(group(streaming, { running: true }));
      rerender(group(streaming));
      await act(async () => { useCloudTaskStore.getState().setResultFiles(ID, [result('report.md')]); });
      expect(openPreview).not.toHaveBeenCalled();

      setConversation(messages);
      rerender(group(messages));
      await waitFor(() => expect(openPreview).toHaveBeenCalledExactlyOnceWith('/kept/report.md', { keptCopyOf: '/workspace/report.md' }));
    });

    it('opens nothing by itself for a run that had ended when the reply was shown', async () => {
      const messages = reply('run-1', ['/workspace/report.md']);
      setConversation(messages);
      usePreviewStore.setState({ currentConversationId: ID });
      hostAnswers({ 'file.keep': () => '/kept/report.md' });
      render(group(messages));
      await act(async () => { useCloudTaskStore.getState().setResultFiles(ID, [result('report.md')]); });
      expect(openPreview).not.toHaveBeenCalled();
    });

    it('says that the server is offline when there is no copy to open and nothing to save from', async () => {
      const messages = reply('run-1', ['/workspace/report.md']);
      setConversation(messages);
      useCloudTaskStore.getState().setResultFiles(ID, [result('report.md')]);
      snapshot = { ...CONNECTED, status: 'offline' };
      const host = hostAnswers({ 'file.keep': () => null });
      render(group(messages));
      await act(async () => { fireEvent.click(cards()[0]); });
      expect(openPreview).not.toHaveBeenCalled();
      expect(useToastStore.getState().toasts.map((toast) => toast.title)).toEqual(['The server is not online']);
      host.mockClear();
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save to computer' })); });
      expect(host).not.toHaveBeenCalled();
    });

    it('draws an image from its kept copy, and a file card for it while there is none', async () => {
      const messages = reply('run-1', ['/workspace/chart.png']);
      setConversation(messages);
      useCloudTaskStore.getState().setResultFiles(ID, [result('chart.png')]);
      snapshot = { ...CONNECTED, status: 'offline' };
      let kept: string | null = null;
      hostAnswers({ 'file.keep': () => kept });
      const { unmount } = render(group(messages));
      expect(await screen.findByTitle('chart.png')).toBeInTheDocument();
      unmount();

      kept = '/kept/chart.png';
      snapshot = CONNECTED;
      render(group(messages));
      await waitFor(() => expect(screen.getByRole('img', { name: 'chart.png' })).toBeInTheDocument());
      expect(screen.queryByRole('button', { name: 'Edit image' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Save to computer' })).toBeInTheDocument();
    });

    it('edits the picture an edit_image saved from its kept copy, in a conversation listed on this computer', async () => {
      const messages = reply('run-1', []);
      messages[1].toolCalls = [{ id: 'edit-call', name: TOOL_NAMES.EDIT_IMAGE, input: { request_id: 'edit-1' }, result: 'Image saved to: /workspace/abu-image-1.png' }];
      setConversation(messages);
      useChatStore.setState({ conversationIndex: { [ID]: { id: ID, title: 'Files', createdAt: 1, updatedAt: 2 } } as never });
      useCloudTaskStore.getState().setResultFiles(ID, [result('abu-image-1.png')]);
      hostAnswers({ 'file.keep': () => '/kept/abu-image-1.png' });
      const edit = vi.spyOn(imageEditing, 'activateImageEditing').mockResolvedValue(true);
      render(group(messages));
      const button = await screen.findByRole('button', { name: 'Edit image' });
      await act(async () => { fireEvent.click(button); });
      expect(edit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ conversationId: ID, filePath: '/kept/abu-image-1.png' }));
      expect(openPreview).toHaveBeenCalledExactlyOnceWith('/kept/abu-image-1.png', { keptCopyOf: '/workspace/abu-image-1.png' });
      useChatStore.setState({ conversationIndex: {} });
    });

    it('shows the state of an image edit on the computer that carries it out only', () => {
      const messages = reply('run-1', []).slice(0, 1);
      const cloud = cloudImageEdit('run-1-user', 'a'.repeat(64));
      const own = { ...cloud, id: 'edit-1' };
      const shown = (imageEditRequest: ImageEditRequest) => {
        const edited = [{ ...messages[0], imageEditRequest }];
        setConversation(edited);
        render(group(edited, { moved: true }));
        const texts = screen.queryAllByText('Editing image…').length;
        const reply = screen.queryAllByRole('img', { name: 'Abu' }).length;
        cleanup();
        return texts > 0 || reply > 0;
      };
      expect(shown(cloud)).toBe(false);
      // Another computer carries this one out.
      expect(shown(own)).toBe(false);
      onTestFinished(() => { useMediaJobStore.setState({ records: {} }); });
      useMediaJobStore.setState({ records: { 'edit-1': {
        request: own, artifacts: [],
        job: {
          schemaVersion: 1, id: 'job', requestId: 'edit-1', scope: 'local', conversationId: ID, attempt: 1,
          generationState: 'running', waitState: 'waiting', sequence: 1, outputArtifactIds: [],
        },
      } } });
      expect(shown(own)).toBe(true);
    });

    it('saves all results through one folder choice, and nothing when the choice is cancelled', async () => {
      const messages = reply('run-1', []);
      setConversation(messages);
      useCloudTaskStore.getState().setResultFiles(ID, [result('sub/a.md'), result('b.md')]);
      let folder: string | null = null;
      const host = hostAnswers({
        'file.chooseFolder': () => folder,
        'writeBack.cached': () => true,
        'file.save': (input) => ({ placed: true, path: input.name }),
      });
      render(group(messages));
      const save = screen.getByRole('button', { name: 'Save all to computer' });
      await act(async () => { fireEvent.click(save); });
      expect(host).toHaveBeenCalledTimes(1);
      expect(useToastStore.getState().toasts).toEqual([]);
      host.mockClear();
      folder = '/reports';
      await act(async () => { fireEvent.click(save); });
      expect(host.mock.calls.filter(([action]) => action === 'file.save').map(([, input]) => [input.folder, input.name]))
        .toEqual([['/reports', 'a.md'], ['/reports', 'b.md']]);
      expect(useToastStore.getState().toasts.map((toast) => toast.title)).toEqual(['Saved 2 files to your computer']);
    });
  });

  describe('with a folder of this computer', () => {
    it('shows a presented file once the write-back put it into the folder, under the name it got there', async () => {
      const messages = reply('run-1', ['/workspace/report.md', '/workspace/plan.md', '/etc/hosts']);
      setConversation(messages, '/Users/demo/work');
      render(group(messages));
      await waitFor(() => expect(exists).toHaveBeenCalledWith('/Users/demo/work/report.md'));
      expect(cards()).toHaveLength(0);

      onDisk = new Set(['/Users/demo/work/report (cloud).md', '/Users/demo/work/plan.md']);
      act(() => useCloudTaskStore.getState().addWriteBackTurn(ID, turn({ runId: 'run-1', root: '/Users/demo/work', asideNames: { 'report.md': 'report (cloud).md' } })));
      await waitFor(() => expect(names()).toEqual(['report (cloud).md', 'plan.md']));
      fireEvent.click(cards()[1]);
      expect(openPreview).toHaveBeenCalledWith('/Users/demo/work/plan.md');
    });

    it('opens a presented file by itself once the write-back of the watched run has ended, under the name it got there', async () => {
      const messages = reply('run-1', ['/workspace/report.md']);
      setConversation(messages, '/Users/demo/work');
      usePreviewStore.setState({ currentConversationId: ID });
      // An earlier version is in the folder already.
      onDisk = new Set(['/Users/demo/work/report.md', '/Users/demo/work/report (cloud).md']);
      const { rerender } = render(group(messages, { running: true }));
      rerender(group(messages));
      await waitFor(() => expect(names()).toEqual(['report.md']));
      expect(openPreview).not.toHaveBeenCalled();

      act(() => useCloudTaskStore.getState().addWriteBackTurn(ID, turn({ runId: 'run-1', root: '/Users/demo/work', asideNames: { 'report.md': 'report (cloud).md' } })));
      await waitFor(() => expect(openPreview).toHaveBeenCalledExactlyOnceWith('/Users/demo/work/report (cloud).md'));
    });

    it('opens the file on this computer that the reply names in its text', async () => {
      const messages = reply('run-1', ['/workspace/report.md'], 'See `report.md`.');
      setConversation(messages, '/Users/demo/work');
      onDisk.add('/Users/demo/work/report.md');
      useCloudTaskStore.getState().addWriteBackTurn(ID, turn({ runId: 'run-1', root: '/Users/demo/work' }));
      render(group(messages));
      fireEvent.click(await screen.findByRole('button', { name: 'Preview report.md' }));
      await waitFor(() => expect(openPreview).toHaveBeenCalledWith('/Users/demo/work/report.md', { line: undefined }));
    });

    it('shows each write-back in the reply of its run, and one without a reply in the last', async () => {
      const first = reply('run-1', []);
      const second = reply('run-2', []);
      setConversation([...first, ...second], '/Users/demo/work');
      const add = useCloudTaskStore.getState().addWriteBackTurn;
      add(ID, turn({ runId: 'run-1', keptFiles: ['first.md'] }));
      add(ID, turn({ keptFiles: ['unnamed.md'] }));
      add(ID, turn({ runId: 'run-lost', keptFiles: ['lost.md'] }));

      const { unmount } = render(group(first, { last: false }));
      expect(screen.getAllByTestId('write-back-notes').map((notes) => /\w+\.md/u.exec(notes.textContent)![0])).toEqual(['first.md']);
      unmount();
      render(group(second));
      expect(screen.getAllByTestId('write-back-notes').map((notes) => /\w+\.md/u.exec(notes.textContent)![0])).toEqual(['unnamed.md', 'lost.md']);
    });

    it('keeps the files and changes of the cloud replies after the conversation moved back', async () => {
      const messages = reply('run-1', ['/workspace/report.md']);
      setConversation(messages, '/Users/demo/elsewhere');
      onDisk.add('/Users/demo/work/report.md');
      readTurnIndex.mockResolvedValue({ 'write-back': {
        total: 1, added: 3, deleted: 0, firstFile: 'report.md', restorable: 1,
        files: [{ path: '/Users/demo/work/report.md', display: 'report.md', status: 'created', added: 3, deleted: 0 }],
      } });
      useCloudTaskStore.getState().addWriteBackTurn(ID, turn({ loopId: 'write-back', runId: 'run-1', root: '/Users/demo/work' }));
      render(group(messages, { moved: true }));
      await waitFor(() => expect(names()).toEqual(['report.md']));
      expect(await screen.findByTestId('changed-files-card')).toHaveTextContent('report.md');
    });
  });
});
