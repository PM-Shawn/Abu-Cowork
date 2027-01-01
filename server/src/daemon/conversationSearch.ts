import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { likePattern, likeSnippet, matchPhrase, searchableText, TRIGRAM_MIN_CHARS } from '@/core/session/conversationSearchText';
import { projectLedger } from '@/core/session/ledgerReader';
import type { Store } from '../store/store';
import { conversationDirectory } from './runState';

/**
 * The full-text index of the conversations on this server, in a file of its own: everything in it
 * comes from the ledgers, so backups leave it out and a missing file is built again. A search first
 * brings in the conversations whose ledger or title changed since they were indexed.
 */
const INDEX_FILENAME = 'conversation-search.db';
/** Raised when the tables or the indexed text change; an index of another version is built again. */
const INDEX_VERSION = 1;

export interface ConversationHit { id: string; title: string; updatedAt: number; snippet: string }

interface LiveConversation { title: string | null; updated_at: number }

function openIndex(dataDir: string): DatabaseSync {
  const db = new DatabaseSync(join(dataDir, INDEX_FILENAME));
  db.exec('PRAGMA busy_timeout=5000; PRAGMA secure_delete=ON');
  if (db.prepare('PRAGMA user_version').get()!.user_version !== INDEX_VERSION) {
    db.exec(`BEGIN IMMEDIATE;
      DROP TABLE IF EXISTS indexed;
      DROP TABLE IF EXISTS conversation_fts;
      CREATE TABLE indexed (id TEXT PRIMARY KEY, stamp TEXT NOT NULL);
      CREATE VIRTUAL TABLE conversation_fts USING fts5(id UNINDEXED, title, body, tokenize = 'trigram');
      INSERT INTO conversation_fts (conversation_fts, rank) VALUES ('secure-delete', 1);
      PRAGMA user_version = ${INDEX_VERSION};
      COMMIT`);
  }
  return db;
}

function removeRows(db: DatabaseSync, id: string): void {
  db.exec('BEGIN IMMEDIATE');
  db.prepare('DELETE FROM conversation_fts WHERE id = ?').run(id);
  db.prepare('DELETE FROM indexed WHERE id = ?').run(id);
  db.exec('COMMIT');
}

function liveConversation(store: Store, id: string): LiveConversation | undefined {
  return store.db.prepare('SELECT title, updated_at FROM conversations WHERE id = ? AND deleted_at IS NULL').get(id) as LiveConversation | undefined;
}

/** Indexes one conversation when its ledger or its title changed; all of it runs without a pause. */
function indexConversation(store: Store, db: DatabaseSync, id: string): void {
  const row = liveConversation(store, id);
  const ledger = join(conversationDirectory(store.dataDir, id), 'messages.jsonl');
  const file = row && statSync(ledger, { throwIfNoEntry: false });
  if (!row || !file) return removeRows(db, id);
  const title = row.title ?? '';
  const stamp = JSON.stringify([file.ino, file.size, file.mtimeMs, title]);
  if (db.prepare('SELECT stamp FROM indexed WHERE id = ?').get(id)?.stamp === stamp) return;
  const { messages } = projectLedger({ ledgerText: readFileSync(ledger, 'utf8') });
  const body = searchableText(messages);
  db.exec('BEGIN IMMEDIATE');
  db.prepare('DELETE FROM conversation_fts WHERE id = ?').run(id);
  db.prepare('INSERT INTO conversation_fts (id, title, body) VALUES (?, ?, ?)').run(id, title, body);
  db.prepare('INSERT INTO indexed (id, stamp) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET stamp = excluded.stamp').run(id, stamp);
  db.exec('COMMIT');
}

/** The conversations whose text or title holds `phrase`, best match first. A snippet is read when it is asked for. */
function matches(db: DatabaseSync, phrase: string): Array<{ id: string; snippet(): string }> {
  const trimmed = phrase.trim();
  const length = Array.from(trimmed).length;
  if (length === 0) return [];
  if (length < TRIGRAM_MIN_CHARS) {
    // A short phrase is in most conversations: only the text of the ones that are shown is loaded.
    const body = db.prepare('SELECT body FROM conversation_fts WHERE rowid = ?');
    const rows = db.prepare("SELECT rowid, id FROM conversation_fts WHERE body LIKE ? ESCAPE '\\'").all(likePattern(trimmed)) as Array<{ rowid: number; id: string }>;
    return rows.map(({ rowid, id }) => ({ id, snippet: () => likeSnippet(String(body.get(rowid)!.body), trimmed) }));
  }
  const rows = db.prepare(`SELECT id, snippet(conversation_fts, 2, '', '', '…', 32) AS snippet FROM conversation_fts
    WHERE conversation_fts MATCH ? ORDER BY bm25(conversation_fts, 0.0, 5.0, 1.0)`).all(matchPhrase(trimmed)) as Array<{ id: string; snippet: string }>;
  return rows.map(({ id, snippet }) => ({ id, snippet: () => snippet }));
}

/**
 * The first `limit` conversations that hold one of `phrases`, in the order of the phrases, without
 * `exclude`: the conversation that asks always holds its own question.
 */
export async function searchConversations(store: Store, phrases: readonly string[], limit: number, exclude: string): Promise<ConversationHit[]> {
  const db = openIndex(store.dataDir);
  try {
    const live = store.db.prepare('SELECT id FROM conversations WHERE deleted_at IS NULL').all() as Array<{ id: string }>;
    const known = db.prepare('SELECT id FROM indexed').all() as Array<{ id: string }>;
    for (const id of new Set([...live, ...known].map((row) => row.id))) {
      indexConversation(store, db, id);
      // The server answers its other requests between two conversations.
      await nextTurn();
    }
    const hits = new Map<string, ConversationHit>();
    for (const phrase of phrases) {
      const found = matches(db, phrase).flatMap(({ id, snippet }) => {
        const row = id === exclude || hits.has(id) ? undefined : liveConversation(store, id);
        return row ? [{ id, title: row.title ?? '', updatedAt: row.updated_at, snippet }] : [];
      });
      // Short phrases carry no rank: the latest conversations come first.
      if (Array.from(phrase.trim()).length < TRIGRAM_MIN_CHARS) found.sort((left, right) => right.updatedAt - left.updatedAt);
      for (const hit of found) {
        if (hits.size === limit) return [...hits.values()];
        hits.set(hit.id, { ...hit, snippet: hit.snippet() });
      }
    }
    return [...hits.values()];
  } finally {
    db.close();
  }
}

/** Takes a deleted conversation's text out of the index. */
export function removeFromSearch(dataDir: string, id: string): void {
  if (!existsSync(join(dataDir, INDEX_FILENAME))) return;
  const db = openIndex(dataDir);
  try {
    removeRows(db, id);
  } finally {
    db.close();
  }
}
