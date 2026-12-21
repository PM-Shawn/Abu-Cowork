import { recallLimits } from '@abu/protocol/tool-limits';
import type { ToolDefinition, ToolExecutionContext } from '../../../types';
import { getWorkspaceReader } from '../../agent/ports/workspaceReader';
import { findMemory } from '@/core/memdir/findMemory';
import { readMemoryFile, scanScopedMemories } from '@/core/memdir/scan';
import { memoryHash } from '@/core/memdir/privateMemory';
import { recheckRelevantMemories } from '@/core/memdir/relevance';
import { matchesQuery, type RecallRow } from './recallRows';
import { TOOL_NAMES } from '../toolNames';
import { getI18n, format } from '../../../i18n';
import { touchMemory } from '@/core/memdir/write';

async function recordAccess(path: string, workspacePath: string | null, stage?: (filePath: string) => void) {
  if (stage) stage(path);
  else await touchMemory(path, workspacePath).catch(() => {});
}

/**
 * Light TTL cache for the catalog's authoritative message_count, keyed by
 * conversation id. The recall tool displays a message count per listed
 * conversation and prefers the catalog (authoritative) over the in-memory
 * conversationIndex.messageCount ONLY for conversations that are not
 * currently loaded in memory — see `resolveDisplayCount` for why. Caching
 * keeps a burst of recall calls from issuing one IPC per conversation per
 * call. Misses (null) are NOT cached — we fall back to the optimistic index
 * count and retry next time.
 */
const catalogCountCache = new Map<string, { count: number; at: number }>();
const CATALOG_COUNT_CACHE_TTL_MS = 5000;

/**
 * Resolve the message count to display for a conversation in recall's list.
 *
 * - **Loaded in memory** (`useChatStore.getState().conversations[convId]`
 *   exists): `fallback` (the in-memory `conversationIndex.messageCount`) is
 *   authoritative here — chatStore re-derives it from `conv.messages.length`
 *   on every `addMessage` (see chatStore.ts), so it already reflects any
 *   edit/retry truncation of the in-memory transcript. The catalog's
 *   `message_count`, by contrast, is re-derived by the Rust side from the
 *   append-only JSONL line count (`reindex_one_core`, catalog_db.rs), which
 *   is NOT rewritten on truncation — at the next turn-end reindex it would
 *   re-inflate back up to include messages the user has since edited/retried
 *   away. Preferring the catalog here would make recall report a stale,
 *   too-high count for the conversation the user is actively looking at.
 * - **Not loaded in memory**: fall back to the catalog's authoritative count
 *   (message-storage P1 step 3) — the in-memory index for an unloaded
 *   conversation can understate it (e.g. a windowed/partial index entry),
 *   and there is no truncation risk since nothing is currently mutating it.
 */
export async function resolveDisplayCount(convId: string, fallback: number, isLoadedInMemory: boolean,
  catalogGetCount: (id: string) => Promise<number | null>): Promise<number> {
  if (isLoadedInMemory) return fallback;

  const now = Date.now();
  const cached = catalogCountCache.get(convId);
  if (cached && now - cached.at < CATALOG_COUNT_CACHE_TTL_MS) return cached.count;
  const authoritative = await catalogGetCount(convId);
  if (authoritative == null) return fallback; // catalog unavailable → optimistic fallback
  catalogCountCache.set(convId, { count: authoritative, at: now });
  // Bound the cache: entries are only useful within the TTL, so sweep expired
  // ones once the map grows past a small threshold. Without this the map keeps
  // one entry per distinct conversation recalled for the whole session.
  if (catalogCountCache.size > 64) {
    for (const [id, entry] of catalogCountCache) {
      if (now - entry.at >= CATALOG_COUNT_CACHE_TTL_MS) catalogCountCache.delete(id);
    }
  }
  return authoritative;
}

/**
 * Format a memory file's content for return. Strips frontmatter (already
 * parsed into header) and prepends a one-line type/name banner so the
 * agent immediately sees what kind of memory this is without parsing
 * frontmatter itself.
 *
 * For private memories, appends a restraint reminder asking the agent
 * to quote only the minimum needed and not to splash the content into
 * conversation history.
 */
function formatMemoryContent(
  type: string,
  name: string,
  content: string,
  isPrivate = false,
): string {
  const banner = `# [${type}]${isPrivate ? ' 🔒' : ''} ${name}\n\n`;
  const body = content.trim();
  if (!isPrivate) return banner + body;
  return banner + body + '\n\n' + getI18n().toolResult.recall.privateMemoryNote;
}

/**
 * Format a timestamp as a short date string (MM-DD HH:mm).
 */
function formatTime(ts: number): string {
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${min}`;
}

export function recallTokens(query: string) {
  return query.toLowerCase().split(/\s+/).filter(t => t.length > 0);
}

/** Search and reading of the text of past conversations, where the host holds that text for the model. */
export interface ConversationText {
  /** Whether this run may search and read the text. */
  mayOpen(context: ToolExecutionContext | undefined): boolean;
  /** One page of a conversation, starting at segment `offset`. */
  read(id: string, offset: number): Promise<string>;
  search(query: string, tokens: string[], limit: number, askingConversationId: string | undefined): Promise<{
    hits: Array<{ id: string; title: string; updatedAt: number; snippet: string }>;
    /** The text could not be searched. */
    failed: boolean;
  }>;
}

const TITLE_GUIDE = `Recall past memories, task records, and conversation history. Use when the user asks questions that require looking back at history, such as "previously", "last time", "what have we done recently", "do you remember", or "what have we talked about".

## Priority (in order)
1. **Check <relevant-memories> first** (at the end of the system prompt): relevant non-private memories are auto-injected in full each turn — answer from there directly without calling any tool if possible.
2. **recall (keyword search)**: use when <relevant-memories> does not cover the topic, or when you are unsure whether a relevant memory exists.
3. **read_memory (precise pull by filename)**: when you see a specific filename in <memory-index> and its description looks relevant (including 🔒 private memories the user explicitly asks about), call read_memory(filename) directly — more accurate than recall and uses fewer tokens.`;

const TEXT_GUIDE = `Recall past memories, task records, and past conversations. Use when the user refers to something from before, such as "previously", "last time", "the quote we agreed on", "do you remember", "what did we decide", or "what have we talked about", and the answer is not already in the current conversation.

## Priority (in order)
1. **Check <relevant-memories> first** (at the end of the system prompt): relevant non-private memories are auto-injected in full each turn — answer from there directly without calling any tool if possible.
2. **recall with query (keyword search)**: searches memories, task records, and the full text of past conversations (not only their titles). Use it when <relevant-memories> does not cover the topic, or when you are unsure whether a relevant memory exists. Use short, distinctive keywords (a name, a product, an amount), not a whole sentence; search again with another word if nothing matches.
3. **recall with conversation_id (read a found conversation)**: every conversation in the results shows an [id: ...]. Pass it as conversation_id to read what the user and you said in that conversation, page by page. Start at offset 0; when the result says more follows, call again with the offset it gives. Read only as far as needed. Tool output and attachments are not included.
4. **read_memory (precise pull by filename)**: when you see a specific filename in <memory-index> and its description looks relevant (including 🔒 private memories the user explicitly asks about), call read_memory(filename) directly — more accurate than recall and uses fewer tokens.

When you rely on a past conversation, tell the user which conversation it came from (its title).`;

/**
 * `list` gives the conversations whose titles match, without the ids already listed.
 * `text` adds full-text search and `conversation_id` reading; a host that passes none
 * offers titles only, and the model is told of nothing else.
 */
export function createRecallTool(
  list: (tokens: string[], limit: number, listed: ReadonlySet<string>) => Promise<RecallRow[]>,
  text?: ConversationText,
): ToolDefinition {
return {
  name: TOOL_NAMES.RECALL,
  description: `${text ? TEXT_GUIDE : TITLE_GUIDE}

## Sanity-check when using memories
Memories are snapshots from a point in the past and may be outdated. Before giving advice based on memory:
- Mentions a specific file path → confirm the file still exists first
- Mentions a specific function/tool name → grep to confirm first
- User is about to act on it → verify the current state before commenting

"Memory says X exists" ≠ "X still exists now". When memory conflicts with the current state, trust the current state and update or delete the outdated memory.`,
  inputSchema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: text
          ? 'Search keywords (matched against memories, task summaries, and the titles and full text of past conversations)'
          : 'Search keywords (matched against memory content, task summaries, and conversation titles)',
      },
      ...(text && {
        conversation_id: {
          type: 'string',
          description: 'Id of a past conversation from the search results ([id: ...]). When set, the conversation is read instead of searching (query is ignored).',
        },
        offset: {
          type: 'number',
          description: 'Only with conversation_id: number of segments to skip, default 0 (a long message is split into several segments). Use the offset the previous page gave to continue.',
        },
      }),
      limit: {
        type: 'number',
        description: `Maximum number of results to return per data source, default ${recallLimits.defaultResults}`,
      },
    },
    required: [],
  },
  execute: async (input, context) => {
    const t = getI18n().toolResult.recall;
    if (!text && Object.hasOwn(input, 'conversation_id')) return t.convReadUnsupported;
    const query = ((input.query as string) || '').trim();
    const limit = (input.limit as number) || recallLimits.defaultResults;
    const queryTokens = recallTokens(query);

    const workspacePath = context?.workspacePath ?? getWorkspaceReader().getCurrentPath();
    const sections: string[] = [];
    const openConversations = text?.mayOpen(context) === true;

    // --- Read mode: one past conversation, a page at a time ---
    const requestedId = text && typeof input.conversation_id === 'string' ? input.conversation_id.trim() : '';
    if (text && requestedId) {
      if (!openConversations) {
        // A trigger run with an IM source is refused whoever sent the message, so
        // its explanation does not send the sender to the whitelist.
        return context?.runPermissionCeiling?.eventSource === 'im' ? t.convReadNotAllowedImTrigger : t.convReadNotAllowed;
      }
      const result = await text.read(requestedId, typeof input.offset === 'number' ? input.offset : Number(input.offset ?? 0));
      context?.reportMetadata?.({ readConversationText: true });
      return result;
    }

    // --- 1. Memdir memories (global + workspace) ---
    const previews: { filePath: string; bodyHash: string; line: string }[] = [];
    try {
      let allHeaders = (await scanScopedMemories(workspacePath || null)).filter(header => !header.private);

      // Filter by query if provided
      if (queryTokens.length > 0) {
        allHeaders = allHeaders.filter(h =>
          matchesQuery(h.name, queryTokens) ||
          matchesQuery(h.description, queryTokens) ||
          matchesQuery(h.filename, queryTokens)
        );
      }

      // Recency-first; accessCount as tiebreaker. accessCount now only
      // counts real recall-tool hits (passive system-prompt injection no
      // longer touches it), so high counts are a meaningful signal of
      // utility rather than a self-reinforcing positive feedback loop.
      allHeaders.sort((a, b) => b.updated - a.updated || b.accessCount - a.accessCount);
      const top = allHeaders.slice(0, limit);

      for (const h of top) {
        const file = await readMemoryFile(h.filePath);
        if (!file) return t.memoryReadFailed;
        const { header, content } = file;
        if (header.private !== false) continue;
        const preview = content.slice(0, 150);
        previews.push({
          filePath: h.filePath, bodyHash: memoryHash(content),
          line: `- [${header.type}] ${header.name}${preview ? ': ' + preview : ''} (${formatTime(header.updated)})`,
        });
        await recordAccess(h.filePath, h.workspacePath, context?.stageMemoryTouch);
      }
    } catch {
      return t.memoryReadFailed;
    }

    // --- 2. Task log ---
    try {
      const { readTaskLog } = await import('../../agent/taskLog');
      const allTasks = await readTaskLog();

      let tasks = allTasks;
      if (queryTokens.length > 0) {
        tasks = allTasks.filter(t => matchesQuery(t.summary, queryTokens) || matchesQuery(t.category, queryTokens));
      }
      tasks = tasks.slice(-limit); // most recent N

      if (tasks.length > 0) {
        const lines = tasks.map(t =>
          `- [${t.category}] ${t.summary} ${t.success ? '✓' : '✗'} (${formatTime(t.timestamp)})`
        );
        sections.push(`${format(t.sectionTasks, { count: tasks.length })}\n${lines.join('\n')}`);
      }
    } catch {
      // Non-critical
    }

    // --- 3. Past conversations: full text where the host offers it, then titles ---
    let textSearchFailed = false;
    try {
      const listed = new Set<string>();
      if (text && openConversations && queryTokens.length > 0) {
        const found = await text.search(query, queryTokens, limit, context?.conversationId);
        textSearchFailed = found.failed;
        if (found.hits.length > 0) {
          const lines = found.hits.map(hit => format(t.convHitLine, {
            title: hit.title || t.untitled, id: hit.id, time: formatTime(hit.updatedAt), snippet: hit.snippet,
          }));
          sections.push(`${format(t.sectionConversationHits, { count: found.hits.length })}\n${lines.join('\n')}`);
        }
        for (const hit of found.hits) listed.add(hit.id);
      }
      const matched = await list(queryTokens, limit, listed);
      if (matched.length > 0) {
        const lines = matched.map(c => {
          const row = { title: c.title || t.untitled, count: c.messageCount, time: formatTime(c.updatedAt) };
          return c.id === undefined ? format(t.convTitleLine, row) : format(t.convLine, { ...row, id: c.id });
        });
        sections.push(`${format(t.sectionConversations, { count: matched.length })}\n${lines.join('\n')}`);
      }
    } catch { /* Memories and tasks remain available without the conversation index. */ }

    const current = await recheckRelevantMemories(previews);
    if (current.length) {
      sections.unshift(`${format(t.sectionMemories, { count: current.length })}\n${current.map(item => item.line).join('\n')}`);
    }

    // A search that left the text of past conversations out, or could not search it, says so,
    // so the answer is not taken for "nothing was ever said about this".
    const textNote = text && queryTokens.length > 0 && !openConversations
      ? `\n\n${t.convSearchTitlesOnly}`
      : textSearchFailed ? `\n\n${t.convSearchFailed}` : '';

    if (sections.length === 0) {
      return (query
        ? format(t.noResultsQuery, { query })
        : t.noResultsEmpty) + textNote;
    }

    return sections.join('\n\n') + textNote;
  },
  isConcurrencySafe: true,
};
}

/**
 * read_memory — pull the full content of a single memory file by filename.
 *
 * Designed to pair with the MEMORY.md index injected in the system prompt:
 * each index line has the form `- [filename](filename) — description`. When
 * the description is not enough for the agent to act, it can call
 * `read_memory(filename)` to load the full body. This is the pull half of
 * the pull-based recall model; it replaces the previous push-of-top-5
 * behavior in orchestrator.
 *
 * An explicit workspace limits the search to that directory. accessCount
 * is bumped on a successful read because this represents a real recall (the
 * agent decided this file was worth loading), in contrast to passive
 * system-prompt injection which no longer touches accessCount at all.
 */
export const readMemoryTool: ToolDefinition = {
  name: TOOL_NAMES.READ_MEMORY,
  description: 'Read the full content of a single memory file by exact filename. Use when the description in a <memory-index> index line is not enough to make a decision. Index line format: `- [filename](filename) — description` — just pass the filename. Searches the current workspace first, then falls back to global.',
  inputSchema: {
    type: 'object',
    properties: {
      filename: {
        type: 'string',
        description: 'Memory filename (e.g. user_data_team.md), as found in a <memory-index> index line',
      },
      workspace: {
        type: 'string',
        description: 'Optional workspace path. When omitted, searches in order: current workspace → global',
      },
    },
    required: ['filename'],
  },
  execute: async (input, context) => {
    const t = getI18n().toolResult.recall;
    const filename = input.filename;
    if (typeof filename !== 'string' || !filename.trim()) return t.errFilenameEmpty;

    const currentWs = context?.workspacePath ?? getWorkspaceReader().getCurrentPath();

    try {
      const found = await findMemory(filename, currentWs, input.workspace as string | undefined);
      if (found.status === 'missing') return t.notFound;
      if (found.status !== 'found') return context?.stageMemoryTouch ? getI18n().toolResult.memory[found.status] : t.memoryReadFailed;
      await recordAccess(found.header.filePath, found.workspacePath, context?.stageMemoryTouch);
      return formatMemoryContent(found.header.type, found.header.name, found.content, found.header.private);
    } catch {
      return t.memoryReadFailed;
    }
  },
  isConcurrencySafe: true,
};
