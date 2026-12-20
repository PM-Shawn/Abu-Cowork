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
  // channel's non-empty allowlist; any other sender, and every run of a trigger whose
  // source is an IM channel, keeps memories, task records and conversation titles.
  // Runs that no chat message started are not restricted.
  mayOpen: mayOpenPastConversations,

  async read(id, offset) {
    const t = getI18n().toolResult.recall;
    const meta = findConversation(useChatStore.getState().conversationIndex, id);
    if (!meta) return format(t.convReadNotFound, { id });
    // A conversation open in memory is the freshest copy; otherwise read it from disk.
    const loaded = useChatStore.getState().conversations[id];
    const messages = loaded ? loaded.messages : await loadMessages(id);
    return renderConversationPage({ id, title: meta.title || t.untitled, messages, offset }, t).text;
  },

  // The catalog covers every conversation on disk.
  async search(query, tokens, limit, askingConversationId) {
    const conversationIndex = useChatStore.getState().conversationIndex;
    const phrases = [query, ...(tokens.length > 1 ? tokens.slice(0, 4) : [])];
    let failed = false;
    const strictSearch = async (q: string, l: number): Promise<SearchHit[]> => {
      try {
        return await catalogSearch(q, l, { strict: true });
      } catch {
        // The catalog could not be searched: the titles still match, and the result says
        // the text was not searched rather than that nothing was found.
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
  // The `>= 2` gate and sort stay on the optimistic index count — it is the
  // fast, pre-load value already in memory for every conversation, and the
  // gate is coarse. Only the displayed count is upgraded to the catalog's
  // authoritative value. Bounded to the <= limit matched rows and TTL-cached,
  // so this is at most `limit` IPCs.
  return Promise.all(matchConversations(index, tokens, limit).map(async row => ({
    ...row, messageCount: await resolveDisplayCount(row.id, row.messageCount,
      Boolean(useChatStore.getState().conversations[row.id]), catalogGetCount),
  })));
}, conversationText);
