// recall over past conversations: full-text search and paged reading.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Message } from '../../../types';
import type { ConversationMeta, SearchHit } from '../../session/conversationStorage';

const mocks = vi.hoisted(() => ({
  catalogSearch: vi.fn(),
  catalogGetCount: vi.fn(),
  loadMessages: vi.fn(),
  readTaskLog: vi.fn(),
}));

vi.mock('../../session/conversationStorage', () => ({
  catalogSearch: mocks.catalogSearch,
  catalogGetCount: mocks.catalogGetCount,
  loadMessages: mocks.loadMessages,
}));
vi.mock('../../memdir/scan', () => ({ scanMemoryFiles: async () => [], readMemoryFile: async () => null }));
vi.mock('../../agent/taskLog', () => ({ readTaskLog: mocks.readTaskLog }));

import { recallTool } from './recallTool';
import { useChatStore } from '../../../stores/chatStore';
import type { ToolExecutionContext } from '../../../types';
import type { IMChannel } from '../../../types/imChannel';
import { getI18n } from '../../../i18n';
import { resolveCapability } from '../../im/authGate';
import { buildIMRunPermissionCeiling, buildTriggerRunPermissionCeiling } from '../../permissions/runPermissionCeiling';
import { imSenderInAllowlistOf } from '../../permissions/imSenderTrust';

function meta(id: string, extra: Partial<ConversationMeta> = {}): ConversationMeta {
  return { id, title: `Title ${id}`, createdAt: 1, updatedAt: 1_700_000_000_000, messageCount: 4, ...extra };
}

function hit(id: string, snippet = '上次定的\u0002报价\u0003是 5 万'): SearchHit {
  return { conv_id: id, title: `Title ${id}`, snippet, rank: 0 };
}

function messages(n: number): Message[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `m${i}`, role: i % 2 ? 'assistant' : 'user', content: `line ${i} ` + 'w'.repeat(200), timestamp: i,
  }) as Message);
}

const run = (input: Record<string, unknown>, conversationId?: string) =>
  recallTool.execute(input, conversationId ? ({ conversationId } as never) : undefined) as Promise<string>;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.catalogGetCount.mockResolvedValue(null);
  mocks.catalogSearch.mockResolvedValue([]);
  mocks.loadMessages.mockResolvedValue([]);
  mocks.readTaskLog.mockResolvedValue([]);
  useChatStore.setState({
    conversations: {},
    conversationIndex: {
      mine: meta('mine'),
      other: meta('other'),
      current: meta('current'),
    },
    activeConversationId: null,
  });
});

describe('recall: searching past conversations', () => {
  it('finds conversations by their text, with id and a plain snippet, and leaves out the asking conversation and stale rows', async () => {
    mocks.catalogSearch.mockResolvedValue(['unindexed', 'mine', 'current'].map((id) => hit(id)));
    const out = await run({ query: '报价' }, 'current');
    expect(out).toContain('"Title mine" [id: mine]');
    expect(out).toContain('上次定的报价是 5 万');
    expect(out).not.toContain('\u0002');
    expect(out).not.toContain('[id: unindexed]');
    expect(out).not.toContain('[id: current]');
  });

  it('a conversation found by text is not listed a second time as a title match', async () => {
    useChatStore.setState({ conversationIndex: { a: meta('a', { title: '报价讨论' }) } });
    mocks.catalogSearch.mockResolvedValue([hit('a')]);
    const out = await run({ query: '报价' });
    expect(out.match(/\[id: a\]/g)).toHaveLength(1);
    expect(out).toContain('whose text matches');
  });

  it('title matches carry the id', async () => {
    useChatStore.setState({
      conversationIndex: {
        a: meta('a', { title: '报价讨论' }),
        b: meta('b', { title: '别的事情' }),
      },
    });
    const out = await run({ query: '报价' });
    expect(out).toContain('[id: a]');
    expect(out).not.toContain('[id: b]');
  });

  it('an empty query lists recent conversations with their ids and does not search the catalog', async () => {
    const out = await run({ query: '' });
    expect(out).toContain('[id: mine]');
    expect(mocks.catalogSearch).not.toHaveBeenCalled();
  });

  it('searches the whole phrase and each word, and merges without duplicates', async () => {
    mocks.catalogSearch.mockImplementation(async (q: string) => (q === '报价' ? [hit('mine')] : q === '上次 报价' ? [hit('mine')] : []));
    const out = await run({ query: '上次 报价' });
    const queries = mocks.catalogSearch.mock.calls.map((c) => c[0]);
    expect(queries).toEqual(['上次 报价', '上次', '报价']);
    expect(out.match(/\[id: mine\]/g)).toHaveLength(1);
  });

  it('respects the limit', async () => {
    useChatStore.setState({
      conversationIndex: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`c${i}`, meta(`c${i}`)])),
    });
    mocks.catalogSearch.mockResolvedValue(Array.from({ length: 30 }, (_, i) => hit(`c${i}`)));
    const out = await run({ query: '报价', limit: 3 });
    expect(out.match(/\[id: c\d+\] \(/g)).toHaveLength(3);
  });

  it('a rejecting catalog search still returns the task records that match, and says the text was not searched', async () => {
    mocks.catalogSearch.mockRejectedValue(new Error('db down'));
    mocks.readTaskLog.mockResolvedValue([{ category: 'doc', summary: 'Title page drafted', success: true, timestamp: 1_700_000_000_000 }]);
    const out = await run({ query: 'Title' });
    expect(out).toContain('[doc] Title page drafted');
    expect(out).toContain(getI18n().toolResult.recall.convSearchFailed);
    expect(mocks.catalogSearch).toHaveBeenCalledWith('Title', expect.any(Number), { strict: true });
  });
});

describe('recall: reading a found conversation', () => {
  it('reads the first page from disk', async () => {
    mocks.loadMessages.mockResolvedValue(messages(6));
    const out = await run({ conversation_id: 'mine' });
    expect(mocks.loadMessages).toHaveBeenCalledWith('mine');
    expect(out).toContain('Conversation "Title mine" [id: mine], segments 1-6 of 6');
    expect(out).toContain('End of conversation');
  });

  it('continues from an offset and reports the next one', async () => {
    mocks.loadMessages.mockResolvedValue(messages(100));
    const first = await run({ conversation_id: 'mine' });
    const next = /offset=(\d+)/.exec(first)![1];
    const second = await run({ conversation_id: 'mine', offset: Number(next) });
    expect(second).toContain(`segments ${Number(next) + 1}-`);
    expect(second).toContain(`line ${next} `);
    expect(first.length).toBeLessThan(8000);
  });

  it('accepts an offset sent as a string', async () => {
    mocks.loadMessages.mockResolvedValue(messages(10));
    const out = await run({ conversation_id: 'mine', offset: '5' });
    expect(out).toContain('segments 6-10 of 10');
  });

  it('last page and past-the-end offset', async () => {
    mocks.loadMessages.mockResolvedValue(messages(10));
    expect(await run({ conversation_id: 'mine', offset: 9 })).toContain('segments 10-10 of 10');
    expect(await run({ conversation_id: 'mine', offset: 10 })).toContain('past the end');
  });

  it('prefers the open copy of a conversation in memory', async () => {
    useChatStore.setState({
      conversations: { mine: { id: 'mine', messages: messages(2) } as never },
    });
    const out = await run({ conversation_id: 'mine' });
    expect(mocks.loadMessages).not.toHaveBeenCalled();
    expect(out).toContain('segments 1-2 of 2');
  });

  it.each([
    ['an unknown id', 'nope'],
    ['a prototype name', '__proto__'],
  ])('answers %s as not found, without reading anything', async (_label, id) => {
    mocks.loadMessages.mockResolvedValue(messages(4));
    const out = await run({ conversation_id: id });
    expect(out).toContain(`No past conversation with id="${id}"`);
    expect(mocks.loadMessages).not.toHaveBeenCalled();
  });

  it('a huge conversation is read in bounded pages', async () => {
    mocks.loadMessages.mockResolvedValue(messages(20_000));
    const out = await run({ conversation_id: 'mine', offset: 10_000 });
    expect(out.length).toBeLessThan(9000);
    expect(out).toContain('of 20000');
    expect(out).toMatch(/offset=\d+/);
  });

  it('read mode ignores the query', async () => {
    mocks.loadMessages.mockResolvedValue(messages(2));
    await run({ conversation_id: 'mine', query: 'something else' });
    expect(mocks.catalogSearch).not.toHaveBeenCalled();
  });
});

describe('recall in an IM run: past conversations open only for a sender in a non-empty allowlist', () => {
  const SENDER = 'u1';

  function channel(allowedUsers: string[]): IMChannel {
    return {
      id: 'ch1', platform: 'feishu', name: 'Test', enabled: true,
      appId: 'a', appSecret: 's', capability: 'safe_tools',
      responseMode: 'mention_only',
      allowedUsers, workspacePaths: [], sessionTimeoutMinutes: 30,
      maxRoundsPerSession: 50, status: 'connected',
      createdAt: 1, updatedAt: 1,
    };
  }

  /**
   * The tool context of an IM run for SENDER on a channel with this allowlist,
   * built from the same pieces the run uses: the channel's auth answer, the IM
   * permission ceiling, the reply target and the allowlist mark. The router
   * starts no run for a sender outside a non-empty allowlist
   * (channelRouter.test.ts); the tool is still checked for that sender, with
   * the unmarked context any run of theirs would have.
   */
  function imContext(allowedUsers: string[]): ToolExecutionContext {
    const auth = resolveCapability(SENDER, channel(allowedUsers));
    return {
      conversationId: 'current',
      imReplyTarget: { platform: 'feishu', chatId: 'chat1' },
      runPermissionCeiling: buildIMRunPermissionCeiling(auth.allowed ? auth.capability : 'safe_tools'),
      imSenderInAllowlist: imSenderInAllowlistOf({
        platform: 'feishu',
        workspacePath: null,
        replyChatId: 'chat1',
        senderInAllowlist: auth.allowed ? auth.senderInAllowlist : false,
      }),
    } as ToolExecutionContext;
  }

  const SECRET = 'the agreed price is 50k';

  beforeEach(() => {
    useChatStore.setState({
      conversations: {
        mine: { id: 'mine', messages: [{ id: 'm0', role: 'user', content: SECRET, timestamp: 0 }] } as never,
      },
      conversationIndex: {
        mine: meta('mine'),
        titled: meta('titled', { title: '报价讨论' }),
        current: meta('current'),
      },
    });
    mocks.catalogSearch.mockResolvedValue([hit('mine', `x \u0002${SECRET}\u0003 y`)]);
    mocks.loadMessages.mockResolvedValue([{ id: 'd0', role: 'user', content: SECRET, timestamp: 0 } as Message]);
  });

  describe.each([
    ['the allowlist is empty', [] as string[]],
    ['the sender is not in the allowlist', ['u2']],
  ])('%s', (_name, allowedUsers) => {
    it('a keyword search matches titles only and does not query the catalog', async () => {
      const out = await recallTool.execute({ query: '报价' }, imContext(allowedUsers)) as string;

      expect(mocks.catalogSearch).not.toHaveBeenCalled();
      expect(out).not.toContain(SECRET);
      expect(out).not.toContain('[id: mine]');
      expect(out).toContain('"报价讨论" [id: titled]');
      expect(out).toContain(getI18n().toolResult.recall.convSearchTitlesOnly);
    });

    it('a keyword search with no title match says the text was not searched', async () => {
      const out = await recallTool.execute({ query: 'price' }, imContext(allowedUsers)) as string;

      expect(mocks.catalogSearch).not.toHaveBeenCalled();
      expect(out).not.toContain(SECRET);
      expect(out).toContain(getI18n().toolResult.recall.convSearchTitlesOnly);
    });

    it('reading by id returns the explanation and reads neither the open copy nor the disk', async () => {
      for (const id of ['mine', 'titled', 'nope']) {
        const out = await recallTool.execute({ conversation_id: id }, imContext(allowedUsers));
        expect(out).toBe(getI18n().toolResult.recall.convReadNotAllowed);
      }
      expect(mocks.loadMessages).not.toHaveBeenCalled();
    });

    it('an empty query still lists recent conversation titles, with no note', async () => {
      const out = await recallTool.execute({ query: '' }, imContext(allowedUsers)) as string;

      expect(out).toContain('"Title mine"');
      expect(out).not.toContain(getI18n().toolResult.recall.convSearchTitlesOnly);
    });
  });

  describe('the sender is in the allowlist', () => {
    const context = () => imContext([SENDER, 'u2']);

    it('a keyword search covers the text of past conversations', async () => {
      const out = await recallTool.execute({ query: '报价' }, context()) as string;

      expect(mocks.catalogSearch).toHaveBeenCalled();
      expect(out).toContain('"Title mine" [id: mine]');
      expect(out).toContain(SECRET);
      expect(out).not.toContain(getI18n().toolResult.recall.convSearchTitlesOnly);
    });

    it('reading by id returns the conversation', async () => {
      const out = await recallTool.execute({ conversation_id: 'mine' }, context()) as string;
      expect(out).toContain('segments 1-1 of 1');
      expect(out).toContain(SECRET);

      const fromDisk = await recallTool.execute({ conversation_id: 'titled' }, context()) as string;
      expect(mocks.loadMessages).toHaveBeenCalledWith('titled');
      expect(fromDisk).toContain(SECRET);
    });
  });

  // The safe value when the mark is missing: an IM run is told by the marks the
  // shell puts on every one of them, and without a true mark nothing is opened.
  it.each([
    ['the reply target', { imReplyTarget: { platform: 'feishu', chatId: 'chat1' } }],
    ['the IM permission ceiling', { runPermissionCeiling: buildIMRunPermissionCeiling('full') }],
  ])('an IM run known only by %s, with no allowlist mark, opens nothing', async (_name, marks) => {
    const context = { conversationId: 'current', ...marks } as ToolExecutionContext;

    expect(await recallTool.execute({ conversation_id: 'mine' }, context)).toBe(getI18n().toolResult.recall.convReadNotAllowed);
    const out = await recallTool.execute({ query: '报价' }, context) as string;
    expect(out).not.toContain(SECRET);
    expect(mocks.catalogSearch).not.toHaveBeenCalled();
    expect(mocks.loadMessages).not.toHaveBeenCalled();
  });

  // A trigger whose source is an IM channel is started by a chat message and carries no
  // allowlist mark: it keeps titles only, whoever sent the message. The ceiling is the one
  // the trigger engine builds for such a trigger.
  it.each(['read_tools', 'safe_tools', 'full'] as const)('a %s run of a trigger with an IM source opens nothing', async (capability) => {
    const context = {
      conversationId: 'current',
      runPermissionCeiling: buildTriggerRunPermissionCeiling({ prompt: 'x', capability }, 'im'),
    } as ToolExecutionContext;

    // Its own explanation: the whitelist does not decide here, so it names none.
    expect(await recallTool.execute({ conversation_id: 'mine' }, context)).toBe(getI18n().toolResult.recall.convReadNotAllowedImTrigger);
    const out = await recallTool.execute({ query: '报价' }, context) as string;
    expect(out).toContain('"报价讨论" [id: titled]');
    expect(out).not.toContain(SECRET);
    expect(out).toContain(getI18n().toolResult.recall.convSearchTitlesOnly);
    expect(mocks.catalogSearch).not.toHaveBeenCalled();
    expect(mocks.loadMessages).not.toHaveBeenCalled();
  });

  it.each(['file', 'http', 'cron'] as const)('a run of a trigger with a %s source is not restricted', async (sourceType) => {
    const context = {
      conversationId: 'current',
      runPermissionCeiling: buildTriggerRunPermissionCeiling({ prompt: 'x', capability: 'read_tools' }, sourceType),
    } as ToolExecutionContext;

    const found = await recallTool.execute({ query: '报价' }, context) as string;
    expect(mocks.catalogSearch).toHaveBeenCalled();
    expect(found).toContain(SECRET);
    expect(await recallTool.execute({ conversation_id: 'mine' }, context)).toContain(SECRET);
  });

  it.each([
    ['a desktop run', { conversationId: 'current' }],
    ['a scheduled run', { conversationId: 'current', runPermissionCeiling: { version: 1, source: 'scheduler', capability: 'scheduled' } }],
    ['a trigger run', { conversationId: 'current', runPermissionCeiling: { version: 1, source: 'trigger', capability: 'read_tools' } }],
  ])('%s is not restricted', async (_name, context) => {
    expect(imSenderInAllowlistOf(undefined)).toBeUndefined();

    const found = await recallTool.execute({ query: '报价' }, context as ToolExecutionContext) as string;
    expect(mocks.catalogSearch).toHaveBeenCalled();
    expect(found).toContain(SECRET);
    expect(found).not.toContain(getI18n().toolResult.recall.convSearchTitlesOnly);

    const read = await recallTool.execute({ conversation_id: 'mine' }, context as ToolExecutionContext) as string;
    expect(read).toContain(SECRET);
  });
});
