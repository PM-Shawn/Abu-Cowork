// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />

import { act, cleanup, fireEvent, render as renderBare, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exists as fileExists } from '@tauri-apps/plugin-fs';
import { loadLocalImage } from '@/utils/pathUtils';
import { DesignSystemProvider } from '@/components/ds/provider';
import { initLanguage } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { usePreviewStore } from '@/stores/previewStore';
import { useWorkProcessFoldStore } from '@/stores/workProcessFoldStore';
import { TOOL_NAMES } from '@/core/tools/toolNames';
import type { Conversation, Message, ToolCall } from '@/types';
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

const render = (ui: ReactElement) => renderBare(ui, { wrapper: DesignSystemProvider });

const CONVERSATION_ID = 'conversation-file-cards';

function presentCall(files: { path: string; description?: string }[], id = 'present'): ToolCall {
  return {
    id,
    name: TOOL_NAMES.PRESENT_FILES,
    input: { files },
    result: files.map((file) => `Presented ${file.path}`).join('\n'),
  };
}

function writeCall(path: string, id = 'write'): ToolCall {
  return { id, name: TOOL_NAMES.WRITE_FILE, input: { path, content: 'text' }, result: 'ok' };
}

function turn(toolCalls: ToolCall[], options: { declared: boolean; answer?: string } = { declared: true }): Message[] {
  const marker = options.declared ? { fileCards: 'declared' as const } : {};
  return [
    { id: 'user', role: 'user', content: 'make the files', timestamp: 1_000, loopId: 'loop', runState: 'completed', runEndedAt: 3_000 },
    { id: 'work', role: 'assistant', content: '', timestamp: 2_000, loopId: 'loop', toolCalls, ...marker },
    { id: 'answer', role: 'assistant', content: options.answer ?? 'All done.', timestamp: 2_500, loopId: 'loop', ...marker },
  ];
}

function setConversation(messages: Message[], status: Conversation['status'] = 'idle') {
  const conversation: Conversation = {
    id: CONVERSATION_ID, title: 'Files', messages, createdAt: 1_000, updatedAt: 3_000, status,
  };
  useChatStore.setState({
    activeConversationId: conversation.id,
    conversations: { [conversation.id]: conversation },
    agentStates: new Map(),
  });
  return conversation;
}

/** File cards are the buttons that open the side preview. */
const cardButtons = () => screen.queryAllByTitle('Click to preview');

function numberedFiles(count: number) {
  return Array.from({ length: count }, (_, index) => ({ path: `/ws/file-${index + 1}.md` }));
}

describe('MessageGroup file cards', () => {
  let onDisk: (path: string) => boolean;
  const originalOpenPreview = usePreviewStore.getState().openPreview;

  beforeEach(() => {
    initLanguage('en-US');
    onDisk = () => true;
    exists.mockReset();
    exists.mockImplementation(async (path) => onDisk(path));
    usePreviewStore.setState({
      openPreview: originalOpenPreview,
      tabs: [], currentConversationId: CONVERSATION_ID, activeTabId: null,
      panelStateByConversation: {}, lastActiveTabByConversation: {},
    });
  });

  afterEach(() => {
    useWorkProcessFoldStore.getState().reset();
    cleanup();
    vi.restoreAllMocks();
    usePreviewStore.setState({ openPreview: originalOpenPreview });
  });

  describe('declared turn', () => {
    it('shows its cards in the first render when the row mounts again (switching back to the conversation)', async () => {
      const messages = turn([presentCall([{ path: '/ws/remounted-report.md' }])]);
      setConversation(messages);
      const first = render(<MessageGroup conversationId={CONVERSATION_ID} messages={messages} isLastGroup />);
      await waitFor(() => expect(cardButtons()).toHaveLength(1));
      first.unmount();

      render(<MessageGroup conversationId={CONVERSATION_ID} messages={messages} isLastGroup />);

      expect(cardButtons()).toHaveLength(1);
    });

    it('shows four of six presented files, then all six, and no card for a file that was only written', async () => {
      const messages = turn([writeCall('/ws/draft.md'), presentCall(numberedFiles(6))]);
      setConversation(messages);

      render(<MessageGroup conversationId={CONVERSATION_ID} messages={messages} isLastGroup />);

      const expand = await screen.findByRole('button', { name: 'All 6 files' });
      expect(cardButtons()).toHaveLength(4);
      expect(expand).toHaveAttribute('aria-expanded', 'false');
      expect(screen.queryByTitle('draft.md')).toBeNull();

      fireEvent.click(expand);
      expect(cardButtons()).toHaveLength(6);
      const collapse = screen.getByRole('button', { name: 'Collapse' });
      expect(collapse).toHaveAttribute('aria-expanded', 'true');
      expect(screen.queryByRole('button', { name: 'All 6 files' })).toBeNull();
      expect(screen.queryByTitle('draft.md')).toBeNull();

      fireEvent.click(collapse);
      expect(cardButtons()).toHaveLength(4);
    });

    it('shows no expand button for four files', async () => {
      const messages = turn([presentCall(numberedFiles(4))]);
      setConversation(messages);

      render(<MessageGroup conversationId={CONVERSATION_ID} messages={messages} isLastGroup />);

      await waitFor(() => expect(cardButtons()).toHaveLength(4));
      expect(screen.queryByRole('button', { name: /All \d+ files/ })).toBeNull();
    });

    it('leaves out a presented file that is not on disk and counts only the cards shown', async () => {
      onDisk = (path) => path !== '/ws/file-2.md';
      const messages = turn([presentCall(numberedFiles(6))]);
      setConversation(messages);

      render(<MessageGroup conversationId={CONVERSATION_ID} messages={messages} isLastGroup />);

      await screen.findByRole('button', { name: 'All 5 files' });
      fireEvent.click(screen.getByRole('button', { name: 'All 5 files' }));
      expect(cardButtons()).toHaveLength(5);
      expect(screen.queryByTitle('file-2.md')).toBeNull();
      expect(screen.getByTitle('file-3.md')).toBeInTheDocument();
    });

    it('renders no card and no placeholder when none of the presented files is on disk', async () => {
      onDisk = () => false;
      const messages = turn([presentCall(numberedFiles(2))]);
      setConversation(messages);

      render(<MessageGroup conversationId={CONVERSATION_ID} messages={messages} isLastGroup />);

      await waitFor(() => expect(exists).toHaveBeenCalledTimes(2));
      await act(async () => {});
      expect(cardButtons()).toHaveLength(0);
      expect(screen.queryByTitle('file-1.md')).toBeNull();
      expect(screen.queryByText('The file is no longer there')).toBeNull();
    });

    it('renders no card before the disk check answers', async () => {
      const pending: ((present: boolean) => void)[] = [];
      exists.mockImplementation(() => new Promise<boolean>((resolve) => { pending.push(resolve); }));
      const messages = turn([presentCall(numberedFiles(1))]);
      setConversation(messages);

      render(<MessageGroup conversationId={CONVERSATION_ID} messages={messages} isLastGroup />);

      await waitFor(() => expect(pending).toHaveLength(1));
      expect(cardButtons()).toHaveLength(0);
      await act(async () => { pending[0](true); });
      expect(cardButtons()).toHaveLength(1);
    });

    it('shows the description under the file name, and the file type when there is none', async () => {
      const messages = turn([presentCall([
        { path: '/ws/report.docx', description: 'Quarterly report' },
        { path: '/ws/notes.md' },
      ])]);
      setConversation(messages);

      render(<MessageGroup conversationId={CONVERSATION_ID} messages={messages} isLastGroup />);

      expect(await screen.findByText('Quarterly report')).toBeInTheDocument();
      expect(screen.getByTitle('report.docx')).toHaveTextContent('report');
      expect(screen.queryByText('Document · DOCX')).toBeNull();
      expect(screen.getByText('Document · MD')).toBeInTheDocument();
    });

    it('shows a file written but not presented without a card', async () => {
      const messages = turn([writeCall('/ws/draft.md')]);
      setConversation(messages);

      render(<MessageGroup conversationId={CONVERSATION_ID} messages={messages} isLastGroup />);

      await act(async () => {});
      expect(cardButtons()).toHaveLength(0);
      expect(exists).not.toHaveBeenCalled();
    });

    it('takes the cards of a failed present_files call off the list', async () => {
      const failed: ToolCall = {
        id: 'present-failed',
        name: TOOL_NAMES.PRESENT_FILES,
        input: { files: [{ path: '/ws/missing.md' }] },
        result: 'Error: Nothing was presented.',
      };
      const messages = turn([failed]);
      setConversation(messages);

      render(<MessageGroup conversationId={CONVERSATION_ID} messages={messages} isLastGroup />);

      await act(async () => {});
      expect(cardButtons()).toHaveLength(0);
      expect(exists).not.toHaveBeenCalled();
    });

    it.each([
      ['[已取消]'],
      ['[Cancelled]'],
      ['[被 hook 拦截]'],
    ])('shows no card and no file button for a present_files call that ended with %s', async (result) => {
      const stopped: ToolCall = {
        id: 'present-stopped',
        name: TOOL_NAMES.PRESENT_FILES,
        input: { files: [{ path: '/ws/report.md' }] },
        result,
      };
      const messages = turn([stopped], { declared: true, answer: 'See `report.md`.' });
      setConversation(messages);

      render(<MessageGroup conversationId={CONVERSATION_ID} messages={messages} isLastGroup />);

      await act(async () => {});
      expect(cardButtons()).toHaveLength(0);
      expect(exists).not.toHaveBeenCalled();
      expect(screen.queryByRole('button', { name: 'Preview report.md' })).toBeNull();
    });

    it('shows one card for a file presented by a relative and by an absolute path', async () => {
      const relative: ToolCall = {
        id: 'present-relative',
        name: TOOL_NAMES.PRESENT_FILES,
        input: { files: [{ path: './a.md' }] },
        result: 'Presented /ws/a.md',
      };
      const messages = turn([relative, presentCall([{ path: '/ws/a.md' }], 'present-absolute')]);
      setConversation(messages);

      render(<MessageGroup conversationId={CONVERSATION_ID} messages={messages} isLastGroup />);

      await waitFor(() => expect(cardButtons()).toHaveLength(1));
      expect(exists.mock.calls).toEqual([['/ws/a.md']]);
    });

    it('shows the cards and file names of a turn an expert ran, from the calls kept on its reply', async () => {
      const kept = { hidden: true, fromSubagent: true } as const;
      const messages: Message[] = [
        { id: 'user', role: 'user', content: '@专家 写报告', timestamp: 1_000, loopId: 'loop', runState: 'completed', runEndedAt: 3_000 },
        {
          id: 'answer', role: 'assistant', content: 'See `report.md` and `notes.md`.', timestamp: 2_500, loopId: 'loop', fileCards: 'declared',
          toolCalls: [
            { id: 'expert-write-notes', name: TOOL_NAMES.WRITE_FILE, input: { path: '/ws/notes.md' }, result: 'ok', ...kept },
            { id: 'expert-write-report', name: TOOL_NAMES.WRITE_FILE, input: { path: '/ws/report.md' }, result: 'ok', ...kept },
            {
              id: 'expert-present', name: TOOL_NAMES.PRESENT_FILES,
              input: { files: [{ path: 'report.md', description: 'The report' }] },
              result: 'Presented /ws/report.md', ...kept,
            },
          ],
        },
      ];
      setConversation(messages);
      const open = vi.spyOn(usePreviewStore.getState(), 'openPreview');

      render(<MessageGroup conversationId={CONVERSATION_ID} messages={messages} isLastGroup />);

      await waitFor(() => expect(cardButtons()).toHaveLength(1));
      expect(exists.mock.calls).toEqual([['/ws/report.md']]);
      expect(screen.getByText('The report')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Preview notes.md' }));
      expect(open).toHaveBeenCalledWith('/ws/notes.md', { line: undefined });
    });

    it('shows an image produced by generate_image as an image card', async () => {
      const generate: ToolCall = {
        id: 'generate',
        name: TOOL_NAMES.GENERATE_IMAGE,
        input: { prompt: 'a chart' },
        result: '图片已保存到: /ws/chart.png',
      };
      const messages = turn([generate]);
      setConversation(messages);

      render(<MessageGroup conversationId={CONVERSATION_ID} messages={messages} isLastGroup />);

      expect(await screen.findByRole('img', { name: 'chart.png' })).toBeInTheDocument();
    });

    it('takes a card away when its file leaves the disk and brings it back when the file returns', async () => {
      let present = true;
      onDisk = () => present;
      const messages = turn([presentCall(numberedFiles(1))]);
      setConversation(messages);

      render(<MessageGroup conversationId={CONVERSATION_ID} messages={messages} isLastGroup />);
      await waitFor(() => expect(cardButtons()).toHaveLength(1));

      present = false;
      act(() => { window.dispatchEvent(new Event('focus')); });
      await waitFor(() => expect(cardButtons()).toHaveLength(0));

      present = true;
      act(() => { window.dispatchEvent(new Event('focus')); });
      await waitFor(() => expect(cardButtons()).toHaveLength(1));
    });

    it('keeps the cards off while the run is still going', async () => {
      const messages = turn([presentCall(numberedFiles(1))]);
      setConversation(messages, 'running');

      render(<MessageGroup conversationId={CONVERSATION_ID} messages={messages} isLastGroup />);

      await act(async () => {});
      expect(cardButtons()).toHaveLength(0);
      expect(exists).not.toHaveBeenCalled();
    });
  });

  describe('turn without the declared marker', () => {
    beforeEach(() => {
      vi.mocked(fileExists).mockClear().mockImplementation(async (path) => /\.(docx|md)$/.test(String(path)));
      vi.mocked(loadLocalImage).mockClear();
    });

    afterEach(() => { vi.mocked(fileExists).mockReset().mockResolvedValue(false); });

    it.each([
      ['//host/share/报告.docx', 'text'],
      ['//host/share/图.png', 'text'],
      ['//host/share/output.docx', 'tool'],
    ])('shows no card for a network share named in an earlier reply (%s, %s)', async (path, source) => {
      const messages = source === 'tool'
        ? turn([writeCall(path)], { declared: false })
        : turn([], { declared: false, answer: '已保存到 ' + path });
      setConversation(messages);

      render(<MessageGroup conversationId={CONVERSATION_ID} messages={messages} isLastGroup />);
      await act(async () => {});

      expect(fileExists).not.toHaveBeenCalledWith(path);
      expect(exists).not.toHaveBeenCalledWith(path);
      expect(loadLocalImage).not.toHaveBeenCalledWith(path);
      expect(cardButtons()).toHaveLength(0);
      expect(screen.queryByRole('img', { name: '图.png' })).toBeNull();
    });

    it('keeps the card of a local file named in an earlier reply', async () => {
      const messages = turn([], { declared: false, answer: '已保存到 /workspace/报告.docx' });
      setConversation(messages);

      render(<MessageGroup conversationId={CONVERSATION_ID} messages={messages} isLastGroup />);
      await act(async () => {});

      expect(fileExists).toHaveBeenCalledWith('/workspace/报告.docx');
      expect(screen.getByTitle('报告.docx')).toBeInTheDocument();
      expect(cardButtons()).toHaveLength(1);
    });

    it('still infers a card from a written file', async () => {
      const messages = turn([writeCall('/ws/report.md')], { declared: false });
      setConversation(messages);

      render(<MessageGroup conversationId={CONVERSATION_ID} messages={messages} isLastGroup />);

      expect(await screen.findByTitle('report.md')).toBeInTheDocument();
      expect(screen.getByText('Document · MD')).toBeInTheDocument();
      expect(exists).not.toHaveBeenCalled();
    });

    it('does not read present_files as its card list', async () => {
      const messages = turn([presentCall([{ path: '/ws/slides.pptx', description: 'Deck' }])], { declared: false });
      setConversation(messages);

      render(<MessageGroup conversationId={CONVERSATION_ID} messages={messages} isLastGroup />);

      await act(async () => {});
      expect(screen.queryByText('Deck')).toBeNull();
      expect(exists).not.toHaveBeenCalled();
    });
  });

  describe('file names in the reply text', () => {
    it('opens a file the declared turn wrote but did not present, at the line the text names', async () => {
      const messages = turn([writeCall('/ws/src/app.ts')], {
        declared: true,
        answer: 'I changed `app.ts`, see `/ws/src/app.ts:24`. `other.ts` is untouched.',
      });
      setConversation(messages);
      const open = vi.spyOn(usePreviewStore.getState(), 'openPreview');

      render(<MessageGroup conversationId={CONVERSATION_ID} messages={messages} isLastGroup />);

      const mentions = screen.getAllByRole('button', { name: 'Preview app.ts' });
      expect(mentions.map((button) => button.textContent)).toEqual(['app.ts', '/ws/src/app.ts:24']);
      expect(screen.getByText('other.ts').closest('button')).toBeNull();

      fireEvent.click(mentions[1]);
      expect(open).toHaveBeenCalledWith('/ws/src/app.ts', { line: 24 });
      await act(async () => {});
      expect(cardButtons()).toHaveLength(0);
    });

    it('keeps a file presented by a relative path where its call found it after the workspace changes', async () => {
      const presented: ToolCall = {
        id: 'present',
        name: TOOL_NAMES.PRESENT_FILES,
        input: { files: [{ path: 'out/report.md', description: 'The report' }] },
        result: 'Presented /first/out/report.md',
      };
      const messages = turn([presented], {
        declared: true,
        answer: 'The report is at `/first/out/report.md`.',
      });
      useChatStore.setState({
        activeConversationId: CONVERSATION_ID,
        conversations: {
          [CONVERSATION_ID]: {
            id: CONVERSATION_ID, title: 'Files', messages, createdAt: 1_000, updatedAt: 3_000, status: 'idle', workspacePath: '/second',
          },
        },
        agentStates: new Map(),
      });
      const open = vi.spyOn(usePreviewStore.getState(), 'openPreview');

      render(<MessageGroup conversationId={CONVERSATION_ID} messages={messages} isLastGroup />);

      await waitFor(() => expect(cardButtons()).toHaveLength(1));
      expect(exists.mock.calls).toEqual([['/first/out/report.md']]);
      expect(screen.getByText('The report')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Preview report.md' }));
      expect(open).toHaveBeenCalledWith('/first/out/report.md', { line: undefined });
    });

    it('leaves the text of a turn without the declared marker as plain code', () => {
      const messages = turn([writeCall('/ws/src/app.ts')], { declared: false, answer: 'I changed `app.ts`.' });
      setConversation(messages);

      render(<MessageGroup conversationId={CONVERSATION_ID} messages={messages} isLastGroup />);

      expect(screen.queryByRole('button', { name: 'Preview app.ts' })).toBeNull();
      expect(screen.getByText('app.ts').tagName).toBe('CODE');
    });
  });

  describe('automatic preview of a declared turn', () => {
    async function finishRun(conversation: Conversation) {
      await act(async () => {
        useChatStore.setState({ conversations: { [conversation.id]: { ...conversation, status: 'idle' } } });
      });
    }

    it('opens the last presented file that is not an image, once', async () => {
      const messages = turn([presentCall([
        { path: '/ws/report.docx' },
        { path: '/ws/summary.md' },
        { path: '/ws/chart.png' },
      ])]);
      const conversation = setConversation(messages, 'running');
      const open = vi.spyOn(usePreviewStore.getState(), 'openPreview');

      render(<MessageGroup conversationId={CONVERSATION_ID} messages={messages} isLastGroup />);
      expect(open).not.toHaveBeenCalled();

      await finishRun(conversation);
      await waitFor(() => expect(open).toHaveBeenCalledWith('/ws/summary.md'));

      act(() => { window.dispatchEvent(new Event('focus')); });
      await waitFor(() => expect(exists.mock.calls.length).toBeGreaterThanOrEqual(6));
      await act(async () => {});
      expect(open).toHaveBeenCalledTimes(1);
    });

    it('opens the last image when every presented file is an image', async () => {
      const messages = turn([presentCall([{ path: '/ws/a.png' }, { path: '/ws/b.png' }])]);
      const conversation = setConversation(messages, 'running');
      const open = vi.spyOn(usePreviewStore.getState(), 'openPreview');

      render(<MessageGroup conversationId={CONVERSATION_ID} messages={messages} isLastGroup />);
      await finishRun(conversation);

      await waitFor(() => expect(open).toHaveBeenCalledWith('/ws/b.png'));
    });

    it('skips a presented file that is not on disk', async () => {
      onDisk = (path) => path !== '/ws/summary.md';
      const messages = turn([presentCall([{ path: '/ws/report.docx' }, { path: '/ws/summary.md' }])]);
      const conversation = setConversation(messages, 'running');
      const open = vi.spyOn(usePreviewStore.getState(), 'openPreview');

      render(<MessageGroup conversationId={CONVERSATION_ID} messages={messages} isLastGroup />);
      await finishRun(conversation);

      await waitFor(() => expect(open).toHaveBeenCalledWith('/ws/report.docx'));
    });

    it('opens nothing for a file that reaches the disk after the first check of the finished run', async () => {
      let present = false;
      onDisk = () => present;
      const messages = turn([presentCall(numberedFiles(1))]);
      const conversation = setConversation(messages, 'running');
      const open = vi.spyOn(usePreviewStore.getState(), 'openPreview');

      render(<MessageGroup conversationId={CONVERSATION_ID} messages={messages} isLastGroup />);
      await finishRun(conversation);
      await waitFor(() => expect(exists).toHaveBeenCalledTimes(1));
      await act(async () => {});
      expect(cardButtons()).toHaveLength(0);

      present = true;
      act(() => { window.dispatchEvent(new Event('focus')); });
      await waitFor(() => expect(cardButtons()).toHaveLength(1));

      expect(open).not.toHaveBeenCalled();
    });

    it('opens nothing when the turn presented no file', async () => {
      const messages = turn([writeCall('/ws/draft.md')]);
      const conversation = setConversation(messages, 'running');
      const open = vi.spyOn(usePreviewStore.getState(), 'openPreview');

      render(<MessageGroup conversationId={CONVERSATION_ID} messages={messages} isLastGroup />);
      await finishRun(conversation);
      await act(async () => {});

      expect(open).not.toHaveBeenCalled();
    });

    it('opens nothing for a turn that was already finished when it was shown', async () => {
      const messages = turn([presentCall(numberedFiles(1))]);
      setConversation(messages);
      const open = vi.spyOn(usePreviewStore.getState(), 'openPreview');

      render(<MessageGroup conversationId={CONVERSATION_ID} messages={messages} isLastGroup />);
      await waitFor(() => expect(cardButtons()).toHaveLength(1));

      expect(open).not.toHaveBeenCalled();
    });

    it('opens nothing for a group that is not the last one', async () => {
      const messages = turn([presentCall(numberedFiles(1))]);
      const conversation = setConversation(messages, 'running');
      const open = vi.spyOn(usePreviewStore.getState(), 'openPreview');

      render(<MessageGroup conversationId={CONVERSATION_ID} messages={messages} />);
      await finishRun(conversation);
      await waitFor(() => expect(cardButtons()).toHaveLength(1));

      expect(open).not.toHaveBeenCalled();
    });

    it('opens nothing once another conversation is in view', async () => {
      const messages = turn([presentCall(numberedFiles(1))]);
      const conversation = setConversation(messages, 'running');
      const open = vi.spyOn(usePreviewStore.getState(), 'openPreview');

      render(<MessageGroup conversationId={CONVERSATION_ID} messages={messages} isLastGroup />);
      await act(async () => {
        useChatStore.setState({
          activeConversationId: 'other',
          conversations: {
            [conversation.id]: { ...conversation, status: 'idle' },
            other: { ...conversation, id: 'other', status: 'idle' },
          },
        });
        usePreviewStore.getState().closeTabsForConversationSwitch('other');
      });
      await waitFor(() => expect(exists).toHaveBeenCalled());
      await act(async () => {});

      expect(open).not.toHaveBeenCalled();
    });
  });
});
