import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { readDir, readTextFile } from '@tauri-apps/plugin-fs';
import { createRecallTool } from './recallSpecs';
import { getI18n } from '@/i18n';
import { MAX_MEMORY_FILES } from '@/core/memdir/types';
import { touchMemory } from '@/core/memdir/write';
import { readMemoryTool, recallTool } from './recallTool';
import { useChatStore } from '../../../stores/chatStore';
import type { ConversationMeta } from '../../session/conversationStorage';

vi.mock('@/core/memdir/write', () => ({ touchMemory: vi.fn().mockResolvedValue(undefined) }));

describe('memory reads', () => {
  const workspacePath = '/work/notes';
  const filename = 'note.md';
  const entry = { name: filename, isDirectory: false, isFile: true, isSymlink: false };
  const global = '---\nname: Global\nprivate: false\n---\nGlobal body';
  const project = '---\nname: Project\nprivate: false\n---\nProject body';
  const read = () => readMemoryTool.execute({ filename }, { workspacePath });
  const search = () => recallTool.execute({}, { workspacePath });
  const projectPath = (path: string | URL) => String(path).includes('/projects/');

  beforeEach(() => {
    vi.useFakeTimers({ now: 1_700_000_000_000 });
    vi.clearAllMocks();
    vi.mocked(readDir).mockResolvedValue([entry]);
    vi.mocked(readTextFile).mockImplementation(async path => projectPath(path) ? project : global);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(readDir).mockResolvedValue([]);
    vi.mocked(readTextFile).mockResolvedValue('');
  });

  it.each(['invalid', 'unreadable', 'directory denied', 'too many', 'link'])(
    'stops both read and search on a project error (%s)', async problem => {
      vi.mocked(readDir).mockImplementation(async path => {
        if (!projectPath(path)) return [entry];
        if (problem === 'directory denied') throw new Error('EACCES');
        if (problem === 'link') return [{ ...entry, isFile: false, isSymlink: true }];
        if (problem === 'too many') return [
          ...Array.from({ length: MAX_MEMORY_FILES }, (_, i) => ({ ...entry, name: i + '.md' })), entry,
        ];
        return [entry];
      });
      vi.mocked(readTextFile).mockImplementation(async path => {
        if (!projectPath(path)) return global;
        if (problem === 'unreadable') throw new Error('EACCES');
        return problem === 'invalid' ? '---\nname: Invalid' : project;
      });
      const failure = getI18n().toolResult.recall.memoryReadFailed;
      expect.soft(await read()).toBe(failure);
      expect.soft(await search()).toBe(failure);
      expect(vi.mocked(readDir).mock.calls.every(([path]) => projectPath(path))).toBe(true);
      expect(touchMemory).not.toHaveBeenCalled();
    },
  );

  it('checks the body header for a privacy change before previewing or touching it', async () => {
    vi.mocked(readDir).mockImplementation(async path => projectPath(path) ? [entry] : []);
    vi.mocked(readTextFile).mockResolvedValueOnce(project)
      .mockResolvedValueOnce('---\nname: Protected\nprivate: yes\n---\nPrivate content');
    const result = await search();
    expect(result).not.toMatch(/Private content|Project/);
    expect(result).not.toMatch(/🔒|Protected/);
    expect(touchMemory).not.toHaveBeenCalled();
  });

  it.each(['private', 'changed suffix', 'deleted', 'touched'])(
    'checks the full memory again after searching history (%s)', async change => {
      const original = vi.mocked(invoke).getMockImplementation()!;
      const body = project + 'p'.repeat(200);
      vi.mocked(readTextFile).mockResolvedValue(body);
      let searchedAfterTouch = false;
      vi.mocked(invoke).mockImplementation(async (cmd, args) => {
        if (cmd !== 'catalog_search') return original(cmd, args);
        searchedAfterTouch = vi.mocked(touchMemory).mock.calls.length === 1;
        if (change === 'private') vi.mocked(readTextFile).mockResolvedValue(body.replace('false', 'true'));
        if (change === 'changed suffix') vi.mocked(readTextFile).mockResolvedValue(body + '!');
        if (change === 'deleted') vi.mocked(readTextFile).mockRejectedValue(new Error('ENOENT'));
        if (change === 'touched') vi.mocked(readTextFile).mockResolvedValue(body.replace('private:', 'updated: 2\nprivate:'));
        return [];
      });
      try {
        const result = await recallTool.execute({ query: 'project' }, { workspacePath });
        expect(searchedAfterTouch).toBe(true);
        expect(String(result).includes('Project body')).toBe(change === 'touched');
        if (change !== 'touched') expect(result).not.toContain('Project');
      } finally {
        vi.mocked(invoke).mockImplementation(original);
      }
    },
  );

  it('retains explicit private reads and their restraint reminder', async () => {
    vi.mocked(readTextFile).mockResolvedValueOnce(project.replace('false', 'true'));
    const result = await read();
    expect(result).toContain('Project body');
    expect(result).toContain(getI18n().toolResult.recall.privateMemoryNote);
  });

  it('fails if a listed file vanishes during a direct read', async () => {
    vi.mocked(readTextFile).mockRejectedValueOnce(new Error('ENOENT'));
    expect(await read()).toBe(getI18n().toolResult.recall.memoryReadFailed);
    expect(readDir).toHaveBeenCalledOnce();
    expect(touchMemory).not.toHaveBeenCalled();
  });

  it('fails if the preview can no longer establish privacy', async () => {
    vi.mocked(readTextFile).mockResolvedValueOnce(project)
      .mockResolvedValueOnce(project.replace('false', 'unknown'));
    expect(await search()).toBe(getI18n().toolResult.recall.memoryReadFailed);
    expect(touchMemory).not.toHaveBeenCalled();
  });

  it('keeps project precedence and uses its scope to record both reads', async () => {
    expect(await read()).toContain('Project body');
    expect(vi.mocked(readDir).mock.calls.every(([path]) => projectPath(path))).toBe(true);
    const result = await search();
    expect(result).toContain('Project body');
    expect(result).not.toContain('Global body');
    expect(touchMemory).toHaveBeenCalledTimes(2);
    expect(touchMemory).toHaveBeenNthCalledWith(1, expect.stringContaining('/projects/'), workspacePath);
    expect(touchMemory).toHaveBeenNthCalledWith(2, expect.stringContaining('/projects/'), workspacePath);
  });

  it('uses global only for a missing current-project file and respects a specified workspace', async () => {
    vi.mocked(readDir).mockImplementation(async path => projectPath(path) ? [] : [entry]);
    expect(await readMemoryTool.execute({ filename, workspace: workspacePath })).toBe(getI18n().toolResult.recall.notFound);
    expect(vi.mocked(readDir).mock.calls.every(([path]) => projectPath(path))).toBe(true);
    expect(await read()).toContain('Global body');
    expect(touchMemory).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('/.abu/memory/'), null);
  });
});

// message-storage P1 step 3: the recall tool's conversation listing is the
// real display consumer of ConversationMeta.messageCount (there is no sidebar
// message-count display). For conversations NOT currently loaded in memory it
// PREFERS the catalog's authoritative count, falling back to the optimistic
// index count only when the catalog is unavailable. For conversations that
// ARE loaded in memory it prefers the in-memory index count instead —
// code-review fix #6: after an edit/retry truncates conv.messages in memory,
// the append-only JSONL is not rewritten, so the catalog's reindexed count
// re-inflates to include the removed messages; preferring the catalog for a
// loaded conversation would then report a stale, too-high count for the very
// conversation being displayed.

function meta(overrides: Partial<ConversationMeta> & { id: string }): ConversationMeta {
  return {
    title: 'Untitled',
    createdAt: 1,
    updatedAt: 1,
    messageCount: 0,
    ...overrides,
  };
}

describe('independent recall sources', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1700000000000);
    vi.mocked(readDir).mockResolvedValue([{ name: 'note.md', isFile: true, isDirectory: false, isSymlink: false }]);
    vi.mocked(readTextFile).mockImplementation(async path => String(path).endsWith('task-log.json')
      ? JSON.stringify([{ category: 'writing', summary: 'task marker', timestamp: 1, success: true }])
      : '---\nname: note\ntype: user\ncreated: 1\nupdated: 1\n---\nmemory marker');
    return () => {
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.mocked(readDir).mockReset();
      vi.mocked(readTextFile).mockReset();
    };
  });

  it('retains both memory results when the access count cannot be written', async () => {
    const touch = vi.mocked(touchMemory).mockClear().mockRejectedValueOnce(new Error('write failed'))
      .mockRejectedValueOnce(new Error('write failed'));
    expect(await recallTool.execute({}, { workspacePath: '' })).toContain('memory marker');
    expect(await readMemoryTool.execute({ filename: 'note.md' }, { workspacePath: '' })).toContain('memory marker');
    expect(touch).toHaveBeenCalledTimes(2);
  });

  it('keeps memories and task records when the conversation directory is unavailable', async () => {
    const tool = createRecallTool(async () => { throw new Error('list failed'); }, {
      mayOpen: () => true, read: async () => '', search: async () => { throw new Error('search failed'); },
    });
    const result = await tool.execute({}, { workspacePath: '' });
    expect(result).toContain('memory marker');
    expect(result).toContain('task marker');
    expect(result).not.toContain(getI18n().toolResult.recall.convSearchFailed);
    expect(await tool.execute({ query: 'marker' }, { workspacePath: '' })).toContain(getI18n().toolResult.recall.convSearchFailed);
  });
});

describe('recallTool — conversation count display (P1 step 3)', () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset();
    vi.mocked(readDir).mockResolvedValue([]);
    useChatStore.setState({
      conversations: {},
      conversationIndex: {},
      activeConversationId: null,
    });
  });

  it('prefers the catalog authoritative count over the optimistic index count', async () => {
    // Index (optimistic, possibly a windowed understatement) says 5; the
    // catalog (authoritative) says 500. Display must show 500.
    useChatStore.setState({
      conversationIndex: {
        'conv-win': meta({ id: 'conv-win', title: 'Windowed chat', messageCount: 5, updatedAt: 100 }),
      },
    });
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === 'catalog_get_conversation') {
        const a = args as { convId: string };
        if (a.convId === 'conv-win') return { conv_id: 'conv-win', message_count: 500 };
      }
      return undefined;
    });

    const out = (await recallTool.execute({ query: '' }, undefined)) as string;
    expect(out).toContain('Windowed chat');
    expect(out).toContain('500');
    expect(out).not.toContain('(5 '); // the optimistic count must not be rendered
  });

  it('falls back to the optimistic index count when the catalog returns null', async () => {
    useChatStore.setState({
      conversationIndex: {
        'conv-fb': meta({ id: 'conv-fb', title: 'Fallback chat', messageCount: 7, updatedAt: 200 }),
      },
    });
    // Catalog has no row for this conversation.
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === 'catalog_get_conversation') return null;
      return undefined;
    });

    const out = (await recallTool.execute({ query: '' }, undefined)) as string;
    expect(out).toContain('Fallback chat');
    expect(out).toContain('7');
  });

  it('applies the >= 2 gate on the optimistic index count (write timing unchanged)', async () => {
    useChatStore.setState({
      conversationIndex: {
        'conv-tiny': meta({ id: 'conv-tiny', title: 'One-message chat', messageCount: 1, updatedAt: 300 }),
      },
    });
    // Even if the catalog would report a larger count, the coarse pre-load gate
    // filters on the optimistic index value, so this conversation is excluded.
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === 'catalog_get_conversation') return { conv_id: 'conv-tiny', message_count: 99 };
      return undefined;
    });

    const out = (await recallTool.execute({ query: '' }, undefined)) as string;
    expect(out).not.toContain('One-message chat');
  });

  it('prefers the accurate in-memory count over an inflated catalog count when the conversation is loaded (code-review fix #6)', async () => {
    // Simulate: user edited/retried mid-conversation. chatStore truncated
    // conv.messages in memory to 30 (and re-derived conversationIndex to
    // match — see addMessage's messageCount re-derivation), but the
    // append-only JSONL was never rewritten. At the next turn-end reindex,
    // catalogReindexConversation re-derives message_count from the JSONL
    // line count, re-inflating it back up to 50. The catalog is stale/wrong
    // here — the loaded in-memory count (30) is the truth.
    useChatStore.setState({
      conversationIndex: {
        'conv-loaded': meta({ id: 'conv-loaded', title: 'Edited chat', messageCount: 30, updatedAt: 400 }),
      },
      conversations: {
        'conv-loaded': {
          id: 'conv-loaded',
          title: 'Edited chat',
          messages: Array.from({ length: 30 }, (_, i) => ({
            id: `m${i}`,
            role: 'user' as const,
            content: 'x',
            timestamp: i,
          })),
          createdAt: 1,
          updatedAt: 400,
        } as unknown as ReturnType<typeof useChatStore.getState>['conversations'][string],
      },
    });
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === 'catalog_get_conversation') {
        const a = args as { convId: string };
        if (a.convId === 'conv-loaded') return { conv_id: 'conv-loaded', message_count: 50 };
      }
      return undefined;
    });

    const out = (await recallTool.execute({ query: '' }, undefined)) as string;
    expect(out).toContain('Edited chat');
    expect(out).toContain('30');
    expect(out).not.toContain('50'); // must NOT relay the inflated catalog count
  });
});
