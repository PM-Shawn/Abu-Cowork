// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render as renderBare, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { DesignSystemProvider } from '@/components/ds/provider';
import { initLanguage } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { __testing as turnChangesCache } from '@/hooks/useTurnChanges';
import type { TurnChangedFile, TurnChanges, TurnIndex } from '@/core/session/turnChanges';
import type { TurnUndoEntry, TurnUndoRecord } from '@/core/session/turnUndoRecord';
import { passSettleInterval } from '@/test/dsWindows';
import ChangedFilesCard from './ChangedFilesCard';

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
    useCloudTaskStore.setState({ writeBackTurns: {} });
    useChatStore.setState({ conversations: {}, conversationIndex: {}, activeConversationId: null });
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    useCloudTaskStore.setState({ writeBackTurns: {} });
    initLanguage('en-US');
  });

  it('labels synced cloud edits, creations and deletions and supports undo', async () => {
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

    useCloudTaskStore.getState().addWriteBackTurn(CONV_ID, { loopId: LOOP_ID, asideNames: {}, keptFiles: [] });

    render(<ChangedFilesCard conversationId={CONV_ID} loopId={LOOP_ID} />);

    const card = await screen.findByTestId('changed-files-card');
    expect(within(card).getByText('云端修改 · 已同步到电脑')).toBeInTheDocument();
    expect(within(card).getByText('云端新建 · 已同步到电脑')).toBeInTheDocument();
    expect(within(card).getByText('云端删除 · 已同步到电脑')).toBeInTheDocument();

    // Undo button works through the existing turn undo flow.
    fireEvent.click(within(card).getByRole('button', { name: '撤销' }));
    const dialog = await screen.findByRole('alertdialog');
    passSettleInterval();
    fireEvent.click(within(dialog).getByRole('button', { name: '撤销' }));
    await waitFor(() => expect(mocks.undoTurn).toHaveBeenCalledWith(CONV_ID, LOOP_ID, expect.anything()));
  });
});
