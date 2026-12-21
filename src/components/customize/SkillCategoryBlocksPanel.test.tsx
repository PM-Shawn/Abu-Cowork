// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Button } from '@/components/ds/button';
import SkillCategoryBlocksPanel from './SkillCategoryBlocksPanel';
import type { MemoryConfirmation, MemoryHeader } from '@/core/memdir/types';

const mockScanMemoryFiles = vi.fn<(ws: string | null) => Promise<MemoryHeader[]>>();
const mockConfirmMemory = vi.fn<(filename: string, ws: string | null) => Promise<MemoryConfirmation>>();
const mockDeleteMemory = vi.fn<typeof import('@/core/memdir/write').deleteMemory>();
const mockAddToast = vi.fn();

vi.mock('@/core/memdir/scan', () => ({
  scanMemoryFiles: (ws: string | null) => mockScanMemoryFiles(ws),
}));

vi.mock('@/core/memdir/write', () => ({
  confirmMemory: (fn: string, ws: string | null) => mockConfirmMemory(fn, ws),
  deleteMemory: (...args: Parameters<typeof mockDeleteMemory>) => mockDeleteMemory(...args),
}));

vi.mock('@/stores/workspaceStore', () => ({
  useWorkspaceStore: (selector: (s: { currentPath: string | null }) => unknown) =>
    selector({ currentPath: '/ws' }),
}));

vi.mock('@/stores/toastStore', () => ({
  useToastStore: (selector: (s: { addToast: typeof mockAddToast }) => unknown) =>
    selector({ addToast: mockAddToast }),
}));

function makeHeader(name: string, filename: string, overrides: Partial<MemoryHeader> = {}): MemoryHeader {
  return {
    filename,
    filePath: `/ws/memory/${filename}`,
    name,
    description: 'user rejected',
    type: 'feedback',
    source: 'agent_explicit',
    created: 1_700_000_000_000,
    updated: 1_700_000_000_000,
    accessCount: 0,
    private: false,
    ...overrides,
  };
}

beforeEach(() => {
  mockScanMemoryFiles.mockReset();
  mockConfirmMemory.mockReset().mockImplementation(async filename => ({ filename, identity: 'file', digest: 'initial' }));
  mockDeleteMemory.mockReset().mockResolvedValue(undefined);
  mockAddToast.mockReset();
});

afterEach(() => {
  cleanup();
});

describe('SkillCategoryBlocksPanel', () => {
  it('renders nothing when there are no category blocks', async () => {
    mockScanMemoryFiles.mockResolvedValueOnce([]);
    const { container } = render(<SkillCategoryBlocksPanel />);
    // Panel hides until effect resolves; wait for the async branch to settle.
    await waitFor(() => {
      expect(mockScanMemoryFiles).toHaveBeenCalledWith('/ws');
    });
    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing when workspace memdir has only unrelated memories', async () => {
    // Regression guard: an unrelated feedback memory must NOT show up
    // in the blocks list (would let users delete memories they didn't
    // intend to touch via this panel).
    mockScanMemoryFiles.mockResolvedValueOnce([
      makeHeader('不要直接使用 production 数据库', 'feedback_prod_db.md'),
      makeHeader('api-key 必须从 env 读取', 'feedback_envs.md'),
    ]);
    const { container } = render(<SkillCategoryBlocksPanel />);
    await waitFor(() => {
      expect(mockScanMemoryFiles).toHaveBeenCalled();
    });
    expect(container).toBeEmptyDOMElement();
  });

  it('lists each blocked skill with an Unblock button', async () => {
    mockScanMemoryFiles.mockResolvedValueOnce([
      makeHeader('不要主动为类似 "weekly-digest" 的任务建议 skill', 'feedback_wd.md'),
      makeHeader('不要主动为类似 "daily-report" 的任务建议 skill', 'feedback_dr.md'),
      makeHeader('无关记忆', 'feedback_other.md'),
    ]);

    render(<SkillCategoryBlocksPanel />);

    expect(await screen.findByText('weekly-digest')).toBeInTheDocument();
    expect(screen.getByText('daily-report')).toBeInTheDocument();
    expect(screen.queryByText('无关记忆')).not.toBeInTheDocument();
    // Two unblock buttons — one per entry.
    expect(screen.getAllByRole('button', { name: /Unblock/ })).toHaveLength(2);
  });

  it('clicking Unblock calls deleteMemory and removes the row optimistically', async () => {
    mockScanMemoryFiles.mockResolvedValueOnce([
      makeHeader('不要主动为类似 "weekly-digest" 的任务建议 skill', 'feedback_wd.md'),
      makeHeader('不要主动为类似 "daily-report" 的任务建议 skill', 'feedback_dr.md'),
    ]);

    const user = userEvent.setup();
    render(<SkillCategoryBlocksPanel />);

    const wdRow = await screen.findByText('weekly-digest');
    expect(wdRow).toBeInTheDocument();

    const unblockButtons = screen.getAllByRole('button', { name: /Unblock/ });
    await user.click(unblockButtons[0]);

    await waitFor(() => {
      expect(mockConfirmMemory).toHaveBeenCalledExactlyOnceWith('feedback_wd.md', '/ws');
      expect(mockDeleteMemory).toHaveBeenCalledWith('feedback_wd.md', '/ws', false, {
        filename: 'feedback_wd.md', identity: 'file', digest: 'initial',
      });
    });
    // Optimistic removal — row vanishes without re-scanning.
    await waitFor(() => {
      expect(screen.queryByText('weekly-digest')).not.toBeInTheDocument();
    });
    // Sibling row stays.
    expect(screen.getByText('daily-report')).toBeInTheDocument();
  });

  it('does not unblock a file changed since the list was displayed', async () => {
    mockScanMemoryFiles.mockResolvedValueOnce([
      makeHeader('不要主动为类似 "weekly-digest" 的任务建议 skill', 'feedback_wd.md', { digest: 'previous' }),
    ]);
    const user = userEvent.setup();
    render(<SkillCategoryBlocksPanel />);
    await user.click(await screen.findByRole('button', { name: /Unblock/ }));
    expect(mockDeleteMemory).not.toHaveBeenCalled();
    expect(mockAddToast).toHaveBeenCalledExactlyOnceWith({ type: 'error', title: 'Unblock failed' });
    expect(screen.getByText('weekly-digest')).toBeInTheDocument();
  });

  it('surfaces a toast and keeps the row when deleteMemory throws', async () => {
    mockScanMemoryFiles.mockResolvedValueOnce([
      makeHeader('不要主动为类似 "weekly-digest" 的任务建议 skill', 'feedback_wd.md'),
    ]);
    mockDeleteMemory.mockRejectedValueOnce(new Error('disk full'));

    const user = userEvent.setup();
    render(<SkillCategoryBlocksPanel />);

    await user.click(await screen.findByRole('button', { name: /Unblock/ }));

    await waitFor(() => {
      expect(mockAddToast).toHaveBeenCalledExactlyOnceWith({ type: 'error', title: 'Unblock failed' });
    });
    // Failed delete → row still visible so user can retry.
    expect(screen.getByText('weekly-digest')).toBeInTheDocument();
  });
});

describe('SkillCategoryBlocksPanel · where the focus goes when a row leaves', () => {
  const three = () => [
    makeHeader('不要主动为类似 "alpha" 的任务建议 skill', 'feedback_a.md', { created: 3 }),
    makeHeader('不要主动为类似 "beta" 的任务建议 skill', 'feedback_b.md', { created: 2 }),
    makeHeader('不要主动为类似 "gamma" 的任务建议 skill', 'feedback_c.md', { created: 1 }),
  ];
  // The button of the row that names this skill.
  const unblock = (skillName: string) => {
    const button = screen.getByText(skillName).parentElement?.parentElement?.querySelector('button');
    if (!button) throw new Error(`No button for ${skillName}`);
    return button;
  };

  it('moves to the row that took its place', async () => {
    mockScanMemoryFiles.mockResolvedValueOnce(three());
    const user = userEvent.setup();
    render(<SkillCategoryBlocksPanel />);
    await screen.findByText('alpha');

    await user.click(unblock('beta'));

    await waitFor(() => expect(screen.queryByText('beta')).not.toBeInTheDocument());
    expect(unblock('gamma')).toHaveFocus();
  });

  it('moves to the row before it when it was the last one', async () => {
    mockScanMemoryFiles.mockResolvedValueOnce(three());
    const user = userEvent.setup();
    render(<SkillCategoryBlocksPanel />);
    await screen.findByText('alpha');

    await user.click(unblock('gamma'));

    await waitFor(() => expect(screen.queryByText('gamma')).not.toBeInTheDocument());
    expect(unblock('beta')).toHaveFocus();
  });

  it('moves to the page\'s add button when the panel leaves with its last row', async () => {
    mockScanMemoryFiles.mockResolvedValueOnce([three()[0]]);
    const user = userEvent.setup();
    render(
      <>
        <Button data-testid="skill-create-trigger">add</Button>
        <SkillCategoryBlocksPanel />
      </>,
    );
    await screen.findByText('alpha');

    await user.click(unblock('alpha'));

    await waitFor(() => expect(screen.queryByText('alpha')).not.toBeInTheDocument());
    expect(screen.getByTestId('skill-create-trigger')).toHaveFocus();
  });

  it('leaves the focus where it is when the unblock fails', async () => {
    mockScanMemoryFiles.mockResolvedValueOnce(three());
    mockDeleteMemory.mockRejectedValueOnce(new Error('disk full'));
    const user = userEvent.setup();
    render(<SkillCategoryBlocksPanel />);
    await screen.findByText('alpha');

    await user.click(unblock('beta'));

    await waitFor(() => expect(mockAddToast).toHaveBeenCalled());
    expect(unblock('beta')).toHaveFocus();
  });
});
