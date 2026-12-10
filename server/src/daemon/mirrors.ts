import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { RpcErrorCode } from '@abu/protocol';
import { z } from 'zod';
import { isConversationId } from '@/core/session/conversationPaths';
import type { EventLog } from '../link/events';
import { RpcFailure } from '../link/rpcFailure';
import type { MethodRouter } from '../link/session';
import type { Store } from '../store/store';
import { conversationDirectory } from './runState';

const indexSchema = z.object({ version: z.literal(1), entries: z.record(z.string(), z.object({
  id: z.string(), title: z.string(), createdAt: z.int().nonnegative(), updatedAt: z.int().nonnegative(),
}).passthrough()) });

export function conversationEntry(id: string, index: unknown) {
  const parsed = indexSchema.safeParse(index);
  if (!isConversationId(id) || !parsed.success || Object.keys(parsed.data.entries).length !== 1 ||
      !Object.hasOwn(parsed.data.entries, id) || parsed.data.entries[id].id !== id) {
    throw new RpcFailure(RpcErrorCode.invalidParams, 'Expected the index entry of this conversation');
  }
  return parsed.data.entries[id];
}

export function writeConversationFile(directory: string, name: string, contents: string | null): void {
  const file = join(directory, name);
  if (contents === null) {
    rmSync(file, { force: true });
    return;
  }
  writeFileSync(file + '.new', contents, { mode: 0o600, flush: true });
  renameSync(file + '.new', file);
}

export function registerMirrorMethods(router: MethodRouter, store: Store, events: EventLog): void {
  router.register('conversations.mirror', ({ id, index, ledgerFromLine, lines, checkpoint }, { device }) => {
    const meta = conversationEntry(id, index);
    const current = store.db.prepare('SELECT id, location, device_id, deleted_at, updated_at FROM conversations WHERE id = ? COLLATE NOCASE').get(id);
    if (device.type !== 'desktop' || (!current && meta.createdAt <= device.pairedAt) ||
        (current && (current.id !== id || current.location !== 'device' || current.device_id !== device.deviceId || current.deleted_at !== null))) {
      throw new RpcFailure(RpcErrorCode.invalidParams, 'This computer cannot mirror that conversation');
    }
    const cursor = store.db.prepare('SELECT received_lines FROM conversation_mirrors WHERE conversation_id = ? AND device_id = ?').get(id, device.deviceId);
    const received = Number(cursor?.received_lines ?? 0);
    if (ledgerFromLine > received) throw new RpcFailure(RpcErrorCode.invalidParams, 'Missing conversation lines');
    const directory = conversationDirectory(store.dataDir, id);
    const ledger = join(directory, 'messages.jsonl');
    const previous = existsSync(ledger) ? readFileSync(ledger, 'utf8').split('\n').filter(Boolean).slice(0, received) : [];
    if (previous.length !== received) throw new Error('The mirror ledger is shorter than its recorded cursor');
    const overlap = Math.min(received - ledgerFromLine, lines.length);
    if (lines.slice(0, overlap).some((line, i) => !isDeepStrictEqual(line, JSON.parse(previous[ledgerFromLine + i])))) {
      throw new RpcFailure(RpcErrorCode.invalidParams, 'Conversation lines disagree with the saved mirror');
    }
    if (ledgerFromLine + lines.length < received) return { ok: true };
    const added = lines.slice(overlap);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (added.length) writeConversationFile(directory, 'messages.jsonl', [...previous, ...added.map(line => JSON.stringify(line))].join('\n') + '\n');
    if (!current || meta.updatedAt >= Number(current.updated_at)) {
      writeConversationFile(directory, 'index.json', JSON.stringify(index));
      writeConversationFile(directory, 'checkpoint.json', checkpoint && JSON.stringify(checkpoint));
      store.db.prepare(`INSERT INTO conversations (id,title,location,device_id,status,created_at,updated_at)
        VALUES (?,?,'device',?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,status=excluded.status,updated_at=excluded.updated_at`)
        .run(id, meta.title, device.deviceId, meta.status === 'running' ? 'running' : 'finished', meta.createdAt, meta.updatedAt);
    }
    store.db.prepare(`INSERT INTO conversation_mirrors (conversation_id,device_id,received_lines,updated_at)
      VALUES (?,?,?,?) ON CONFLICT(conversation_id,device_id) DO UPDATE SET received_lines=excluded.received_lines,updated_at=excluded.updated_at`)
      .run(id, device.deviceId, received + added.length, store.now());
    if (added.length) events.publishEvent('conversation.lines', id, { conversationId: id, fromLine: received, lines: added });
    return { ok: true };
  });
}
