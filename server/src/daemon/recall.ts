import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { projectLedger } from '@/core/session/ledgerReader';
import { segmentsFrom, type ConversationSegments } from '@/core/tools/definitions/recallConversations';
import { matchesQuery, type RecallRow } from '@/core/tools/definitions/recallRows';
import type { Message } from '@/types';
import type { Store } from '../store/store';
import { conversationDirectory } from './runState';

/** The saved messages with the revision being written, or undefined where no message was saved. */
function savedMessages(store: Store, id: string): Message[] | undefined {
  const dir = conversationDirectory(store.dataDir, id);
  const ledger = join(dir, 'messages.jsonl');
  if (!existsSync(ledger)) return undefined;
  const snapshot = join(dir, 'stream-snapshot.json');
  return projectLedger({
    ledgerText: readFileSync(ledger, 'utf8'),
    snapshotText: existsSync(snapshot) ? readFileSync(snapshot, 'utf8') : null,
  }).messages;
}

export function recallConversations(store: Store, tokens: string[], limit: number): RecallRow[] {
  const rows: RecallRow[] = [];
  const conversations = store.db.prepare(`SELECT id,title,updated_at FROM conversations
    WHERE deleted_at IS NULL ORDER BY updated_at DESC, id`);
  for (const row of conversations.iterate()) {
    const id = String(row.id);
    const title = String(row.title ?? '');
    if (tokens.length && !matchesQuery(title, tokens)) continue;
    const messages = savedMessages(store, id);
    if (!messages || messages.length < 2) continue;
    rows.push({ id, title, updatedAt: Number(row.updated_at), messageCount: messages.length });
    if (rows.length === limit) break;
  }
  return rows;
}

/** The segments of one page of a conversation, or null when the server has no such conversation. */
export function readConversation(store: Store, id: string, offset: number): ConversationSegments & { title: string } | null {
  // The id comes from the model: only one the database lists becomes a path.
  const row = store.db.prepare('SELECT title FROM conversations WHERE id=? AND deleted_at IS NULL').get(id);
  if (!row) return null;
  return { title: String(row.title ?? ''), ...segmentsFrom(savedMessages(store, id) ?? [], offset) };
}
