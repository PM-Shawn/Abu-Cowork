// recall over past conversations when the full-text catalog itself fails: the real
// conversationStorage module, with only the catalog_search IPC command throwing.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import type { ConversationMeta, SearchHit } from '../../session/conversationStorage';

vi.mock('../../memdir/scan', () => ({ scanMemoryFiles: async () => [], readMemoryFile: async () => null }));
vi.mock('../../agent/taskLog', () => ({ readTaskLog: async () => [] }));

import { recallTool } from './recallTool';
import { catalogSearch } from '../../session/conversationStorage';
import { useChatStore } from '../../../stores/chatStore';
import { getI18n } from '../../../i18n';

const invokeMock = invoke as ReturnType<typeof vi.fn>;

function meta(id: string, title: string): ConversationMeta {
  return { id, title, createdAt: 1, updatedAt: 1_700_000_000_000, messageCount: 4 };
}

const hit: SearchHit = { conv_id: 'mine', title: '周会', snippet: '上次定的\u0002报价\u0003是 5 万', rank: 0 };

/** The catalog answers every command; `catalog_search` throws when `searchFails`. */
function catalog(searchFails: boolean): void {
  invokeMock.mockImplementation(async (cmd: string) => {
    if (cmd === 'catalog_search') {
      if (searchFails) throw new Error('catalog unavailable');
      return [hit];
    }
    return null;
  });
}

const run = (query: string) => recallTool.execute({ query }, undefined) as Promise<string>;

beforeEach(() => {
  invokeMock.mockReset();
  useChatStore.setState({
    conversations: {},
    conversationIndex: { mine: meta('mine', '周会'), other: meta('other', '报价单模板') },
    activeConversationId: null,
  });
});

describe('recall when the conversation catalog cannot be searched', () => {
  it('finds the text through the catalog when the catalog works', async () => {
    catalog(false);
    const out = await run('报价');
    expect(out).toContain('"周会" [id: mine]');
    expect(out).toContain('上次定的报价是 5 万');
    expect(out).not.toContain(getI18n().toolResult.recall.convSearchFailed);
  });

  it('says the full-text search failed instead of reporting that nothing was found', async () => {
    catalog(true);
    useChatStore.setState({ conversationIndex: { mine: meta('mine', '周会') } });
    const out = await run('报价');
    const t = getI18n().toolResult.recall;
    expect(out.startsWith('No memories, task records, or past conversations found related to "报价".')).toBe(true);
    expect(out).toContain(t.convSearchFailed);
  });

  it('keeps the title matches and adds the same note', async () => {
    catalog(true);
    const out = await run('报价');
    expect(out).toContain('[id: other]');
    expect(out).not.toContain('[id: mine]');
    expect(out.endsWith(getI18n().toolResult.recall.convSearchFailed)).toBe(true);
  });

  it('the sidebar search still gets an empty list from the same failure', async () => {
    catalog(true);
    await expect(catalogSearch('报价')).resolves.toEqual([]);
  });
});
