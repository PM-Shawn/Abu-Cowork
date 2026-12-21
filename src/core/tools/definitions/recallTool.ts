import { useChatStore } from '@/stores/chatStore';
import { getI18n, format } from '@/i18n';
import { catalogGetCount, catalogSearch, loadMessages, type SearchHit } from '../../session/conversationStorage';
import { mayOpenPastConversations } from '../../permissions/imSenderTrust';
import { createRecallTool, resolveDisplayCount, type ConversationText } from './recallSpecs';
import { cleanSnippet, findConversation, keepIndexedHits, renderConversationPage, searchConversationHits } from './recallConversations';
import { matchConversations } from './recallRows';

export { readMemoryTool } from './recallSpecs';

/** The text of the conversations on this computer, from the catalog and the saved messages. */
const conversationText: ConversationText = {
  // In an IM run, the text of past conversations is opened only for a sender in the
  // channel's non-empty allowlist. All other senders keep titles and task records.
  mayOpen: mayOpenPastConversations,

  async read(id, offset) {
    const t = getI18n().toolResult.recall;
    const meta = findConversation(useChatStore.getState().conversationIndex, id);
    if (!meta) return format(t.convReadNotFound, { id });
    const loaded = useChatStore.getState().conversations[id];
    const messages = loaded ? loaded.messages : await loadMessages(id);
    return renderConversationPage({ id, title: meta.title || t.untitled, messages, offset }, t).text;
  },

  async search(query, tokens, limit, askingConversationId) {
    const conversationIndex = useChatStore.getState().conversationIndex;
    const phrases = [query, ...(tokens.length > 1 ? tokens.slice(0, 4) : [])];
    let failed = false;
    const strictSearch = async (q: string, l: number): Promise<SearchHit[]> => {
      try {
        return await catalogSearch(q, l, { strict: true });
      } catch {
        // Keep title matches and tell the caller that the catalog could not be searched.
        failed = true;
        return [];
      }
    };
    const results = await Promise.all(
      phrases.map((p) => searchConversationHits(p, conversationIndex, limit, askingConversationId, strictSearch)),
    );
    const hits = keepIndexedHits(results.flat().map((r) => r.hit), conversationIndex, limit);
    return {
      hits: hits.map(({ meta, hit }) => ({ id: meta.id, title: meta.title, updatedAt: meta.updatedAt, snippet: cleanSnippet(hit.snippet) })),
      failed,
    };
  },
};

export const recallTool = createRecallTool(async (tokens, limit, listed) => {
  const index = Object.values(useChatStore.getState().conversationIndex).filter(c => !listed.has(c.id));
  // Only the displayed count is upgraded to the catalog's authoritative value.
  return Promise.all(matchConversations(index, tokens, limit).map(async row => ({
    ...row, messageCount: await resolveDisplayCount(row.id, row.messageCount,
      Boolean(useChatStore.getState().conversations[row.id]), catalogGetCount),
  })));
}, conversationText);
