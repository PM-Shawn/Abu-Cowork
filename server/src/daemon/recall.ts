import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { projectLedger } from '@/core/session/ledgerReader';
import { matchesQuery, type RecallRow } from '@/core/tools/definitions/recallRows';
import type { Store } from '../store/store';
import { conversationDirectory } from './runState';

export function recallConversations(store: Store, tokens: string[], limit: number): RecallRow[] {
  const rows: RecallRow[] = [];
  const conversations = store.db.prepare(`SELECT id,title,updated_at FROM conversations
    WHERE deleted_at IS NULL ORDER BY updated_at DESC, id`);
  for (const row of conversations.iterate()) {
    const title = String(row.title ?? '');
    if (tokens.length && !matchesQuery(title, tokens)) continue;
    const dir = conversationDirectory(store.dataDir, String(row.id));
    const ledger = join(dir, 'messages.jsonl');
    if (!existsSync(ledger)) continue;
    const snapshot = join(dir, 'stream-snapshot.json');
    const { messages } = projectLedger({
      ledgerText: readFileSync(ledger, 'utf8'),
      snapshotText: existsSync(snapshot) ? readFileSync(snapshot, 'utf8') : null,
    });
    if (messages.length < 2) continue;
    rows.push({ title, updatedAt: Number(row.updated_at), messageCount: messages.length });
    if (rows.length === limit) break;
  }
  return rows;
}
