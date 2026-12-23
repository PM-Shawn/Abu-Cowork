// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render as renderBare, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { DesignSystemProvider } from '@/components/ds/provider';
import { initLanguage } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { __testing as turnChangesCache } from '@/hooks/useTurnChanges';
import type { TurnChangedFile, TurnChanges, TurnIndex } from '@/core/session/turnChanges';
import type { TurnUndoEntry, TurnUndoRecord } from '@/core/session/turnUndoRecord';
import { passSettleInterval } from '@/test/dsWindows';
import CloudWriteBacks from '@/components/cloud/CloudWriteBacks';

const mocks = vi.hoisted(() => ({
  readTurnIndex: vi.fn(),
  readTurnChanges: vi.fn(),
  readTurnUndoRecord: vi.fn(),
  planTurnUndo: vi.fn(),
  undoTurn: vi.fn(),
  reapplyTurn: vi.fn(),
}));

vi.mock('@/core/session/turnChanges', () => ({
  readTurnIndex: (...args: unknown[]) => mocks.readTurnIndex(...args),
  readTurnChanges: (...args: unknown[]) => mocks.readTurnChanges(...args),
  readTurnUndoRecord: (...args: unknown[]) => mocks.readTurnUndoRecord(...args),
  onTurnChangesSaved: () => () => {},
}));

vi.mock('@/core/session/turnUndo', async (importOriginal) => ({
  TurnUndoRefusedError: (await importOriginal<typeof import('@/core/session/turnUndo')>()).TurnUndoRefusedError,
  planTurnUndo: (...args: unknown[]) => mocks.planTurnUndo(...args),
  undoTurn: (...args: unknown[]) => mocks.undoTurn(...args),
  reapplyTurn: (...args: unknown[]) => mocks.reapplyTurn(...args),
}));

const render = (ui: ReactElement) => renderBare(ui, { wrapper: DesignSystemProvider });

const CONV_ID = 'conv-cloud-1';
const LOOP_ID = 'loop-wb-1';

describe('ChangedFilesCard cloud write-back', () => {
  beforeEach(() => {
    initLanguage('zh-CN');
    turnChangesCache.reset();
    useChatStore.setState({ conversations: {}, conversationIndex: {}, activeConversationId: null });
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    initLanguage('en-US');
  });

  it('shows the card of a local turn, with its undo and the files saved aside', async () => {
    const files: TurnChangedFile[] = [
      { path: '/ws/a.txt', display: 'a.txt', status: 'modified', added: 2, deleted: 1, hunks: [] },
      { path: '/ws/b.txt', display: 'b.txt', status: 'created', added: 5, deleted: 0, hunks: [] },
      { path: '/ws/c.txt', display: 'c.txt', status: 'deleted', added: 0, deleted: 3, hunks: [] },
    ];
    const entries: TurnUndoEntry[] = [
      { path: '/ws/a.txt', hash: '1'.repeat(16), before: 'file', after: 'file', beforeSha256: 'a'.repeat(64), afterSha256: 'b'.repeat(64) },
    ];
    const turn: TurnChanges = { loopId: LOOP_ID, files, total: 3, added: 7, deleted: 4 };
    mocks.readTurnIndex.mockResolvedValue({
      [LOOP_ID]: {
        total: 3,
        added: 7,
        deleted: 4,
        firstFile: 'a.txt',
        files: files.map(({ path, display, status, added, deleted }) => ({ path, display, status, added, deleted })),
        restorable: 1,
      },
    } satisfies TurnIndex);
    mocks.readTurnChanges.mockResolvedValue(turn);
    mocks.readTurnUndoRecord.mockResolvedValue({ version: 1, loopId: LOOP_ID, state: 'applied', entries } satisfies TurnUndoRecord);
    mocks.planTurnUndo.mockResolvedValue({
      willRestore: [{ path: '/ws/a.txt', display: 'a.txt', kind: 'restore' }],
      wontRestore: [],
    });
    mocks.undoTurn.mockResolvedValue({ done: 1, notDone: [] });

    render(<CloudWriteBacks conversationId={CONV_ID} turns={[{ loopId: LOOP_ID, asideNames: { 'd.txt': 'd（云端）.txt' }, keptFiles: [] }]} />);

    const card = await screen.findByTestId('changed-files-card');
    expect(within(card).getByRole('button', { name: /^已编辑 3 个文件/ })).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: /^a\.txt/ })).not.toHaveTextContent('云端');

    expect(within(card).getByText('d.txt 在电脑上也改过，云端版本另存为 d（云端）.txt')).toBeInTheDocument();
    expect(screen.queryByTestId('write-back-notes')).toBeNull();

    // Undo button works through the existing turn undo flow.
    fireEvent.click(within(card).getByRole('button', { name: '撤销' }));
    const dialog = await screen.findByRole('alertdialog');
    passSettleInterval();
    fireEvent.click(within(dialog).getByRole('button', { name: '撤销' }));
    await waitFor(() => expect(mocks.undoTurn).toHaveBeenCalledWith(CONV_ID, LOOP_ID, expect.anything()));
  });

  it('tells what a write-back that changed no file kept or left in the cloud in a card of its own', () => {
    render(<CloudWriteBacks conversationId={CONV_ID} turns={[{
      loopId: null, asideNames: {}, keptFiles: ['notes.txt'],
      excluded: [{ name: 'Report.md', reason: 'nameConflict' }, { name: 'pipe', reason: 'special' }],
    }]} />);
    const notes = screen.getByTestId('write-back-notes');
    expect(within(notes).getByText('云端删除了 notes.txt，它在电脑上改过，已保留')).toBeInTheDocument();
    fireEvent.click(within(notes).getByRole('button', { name: '没有写回的文件（2）' }));
    expect(within(notes).getByText('Report.md')).toHaveAttribute('title', 'Report.md');
    expect(within(notes).getByText('pipe')).toBeInTheDocument();
    expect(within(notes).getAllByText('和另一个文件只差大小写或写法，在有些电脑上会被当成同一个文件')).toHaveLength(1);
    expect(screen.queryByTestId('changed-files-card')).toBeNull();
  });
});
