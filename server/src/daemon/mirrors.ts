import { appendFileSync, closeSync, openSync, readSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { methods, RpcErrorCode } from '@abu/protocol';
import { z } from 'zod';
import { isConversationId } from '@/core/session/conversationPaths';
import type { EventLog } from '../link/events';
import { RetryableRpcFailure, RpcFailure } from '../link/rpcFailure';
import type { MethodRouter, MethodContext } from '../link/session';
import { DATA_EPOCH_SQL } from '../store/settings';
import type { Store } from '../store/store';
import type { CommandTarget } from './deviceCommands';
import { isDeleted } from './conversationNow';
import { requireFinishedFileOps } from './fileOps';
import { conversationDirectory, makeDirectory } from './runState';
import { entryTeamId } from './teams';
import { rejectReservedConversationId } from './workspaces';

const indexSchema = z.object({ version: z.literal(1), entries: z.record(z.string(), z.object({
  id: z.string(), title: z.string(), createdAt: z.int().nonnegative(), updatedAt: z.int().nonnegative(),
}).passthrough()) });

const MIRROR_LIMIT_BYTES = 2 * 1024 ** 3;
const ledgerName = 'messages.jsonl';
const mirrorFiles = [ledgerName, 'index.json', 'checkpoint.json', 'stream-snapshot.json', 'handoff-plan.json'];
export const PENDING_MIRROR_PREFIX = 'handoff:mirror-reservation:';

export function conversationFileSize(directory: string, name: string): number {
  return statSync(join(directory, name), { throwIfNoEntry: false })?.size ?? 0;
}

export function mirrorStorageSize(directory: string): number {
  return mirrorFiles.reduce((total, name) => total + conversationFileSize(directory, name), 0);
}

export function mirrorFitsQuota(store: Store, deviceId: string, id: string, bytes: number): boolean {
  const others = store.db.prepare('SELECT conversation_id FROM conversation_mirrors WHERE device_id=? AND conversation_id<>?');
  for (const row of others.iterate(deviceId, id)) {
    bytes += mirrorStorageSize(conversationDirectory(store.dataDir, String(row.conversation_id)));
    if (bytes > MIRROR_LIMIT_BYTES) return false;
  }
  const reserved = store.db.prepare('SELECT sum(CAST(value AS INTEGER)) AS bytes FROM settings WHERE key LIKE ? AND key<>? AND updated_by_device_id=?')
    .get(PENDING_MIRROR_PREFIX + '%', PENDING_MIRROR_PREFIX + id, deviceId);
  const staging = store.db.prepare('SELECT sum(length(data)) AS bytes FROM mirror_chunks WHERE device_id=?').get(deviceId);
  return bytes + Number(reserved?.bytes ?? 0) + Number(staging?.bytes ?? 0) <= MIRROR_LIMIT_BYTES;
}

export function checkMirrorQuota(store: Store, deviceId: string, id: string, bytes: number): void {
  if (!mirrorFitsQuota(store, deviceId, id, bytes)) {
    throw new RpcFailure(RpcErrorCode.diskFull, 'This computer has reached its conversation mirror storage limit');
  }
}

function scanLedger(file: string, bytes: number, count: number, check?: (read: (start: number, end: number) => unknown, line: number, start: number, end: number) => void) {
  if (bytes === 0 || count === 0) return { lines: 0, offset: 0 };
  const fd = openSync(file, 'r');
  const chunk = Buffer.alloc(64 * 1024);
  let lines = 0;
  let lineStart = 0;
  let offset = 0;
  const read = (start: number, end: number) => {
    const data = Buffer.alloc(end - start);
    if (readSync(fd, data, 0, data.length, start) !== data.length) throw new Error('The mirror ledger changed during validation');
    return JSON.parse(data.toString('utf8')) as unknown;
  };
  try {
    while (offset < bytes && lines < count) {
      const length = readSync(fd, chunk, 0, Math.min(chunk.length, bytes - offset), offset);
      if (!length) throw new Error('The mirror ledger is shorter than its recorded cursor');
      const data = chunk.subarray(0, length);
      for (let newline = data.indexOf(10); newline >= 0 && lines < count; newline = data.indexOf(10, newline + 1)) {
        const lineEnd = offset + newline;
        if (lineEnd > lineStart) {
          check?.(read, lines, lineStart, lineEnd);
          lines++;
        }
        lineStart = lineEnd + 1;
      }
      offset += length;
    }
    if (lines < count && lineStart < bytes) {
      check?.(read, lines, lineStart, bytes);
      return { lines: lines + 1, offset: bytes };
    }
    return { lines, offset: lineStart };
  } finally {
    closeSync(fd);
  }
}

export function recordMirrorCursor(store: Store, id: string, deviceId: string, name = ledgerName): void {
  const directory = conversationDirectory(store.dataDir, id);
  const bytes = conversationFileSize(directory, name);
  const { lines } = scanLedger(join(directory, name), bytes, Infinity);
  saveCursor(store, id, deviceId, lines, bytes);
}

function saveCursor(store: Store, id: string, deviceId: string, lines: number, bytes: number): void {
  store.db.prepare(`INSERT INTO conversation_mirrors (conversation_id,device_id,received_lines,updated_at,ledger_bytes)
    VALUES (?,?,?,?,?) ON CONFLICT(conversation_id,device_id) DO UPDATE SET received_lines=excluded.received_lines,
    updated_at=excluded.updated_at,ledger_bytes=excluded.ledger_bytes`).run(id, deviceId, lines, store.now(), bytes);
}

export function conversationEntry(id: string, index: unknown) {
  rejectReservedConversationId(id);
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

/**
 * Refuses the mirror of a conversation whose cloud run a reclaim stopped and whose worker has not
 * stopped yet: the worker can still write the ledger. The computer sends the mirror again later.
 */
function requireStoppedRun(store: Store, conversationId: string): void {
  if (store.db.prepare("SELECT 1 FROM runs WHERE conversation_id=? AND state='running' LIMIT 1").get(conversationId)) {
    throw new RetryableRpcFailure(RpcErrorCode.requestConflict, 'The cloud run of the conversation did not finish stopping; send the mirror again later');
  }
}

export function registerMirrorMethods(router: MethodRouter, store: Store, events: EventLog): void {
  router.guard('conversations.mirror', ({ id }) => { requireFinishedFileOps(store, id); requireStoppedRun(store, id); });
  router.guard('conversations.mirror.chunk', ({ conversationId }) => { requireFinishedFileOps(store, conversationId); requireStoppedRun(store, conversationId); });
  function append({ id, index, ledgerFromLine, lines, checkpoint }: z.output<typeof methods['conversations.mirror']['params']>, { device }: MethodContext) {
    const meta = conversationEntry(id, index);
    const current = store.db.prepare('SELECT id, location, device_id, deleted_at, updated_at FROM conversations WHERE id = ? COLLATE NOCASE').get(id);
    // A server restored after the computer paired cannot tell which of the computer's older
    // conversations it held before: the computer's mirror of one it takes back makes it again.
    // So a computer paired before the restore can mirror any id the server does not hold, of any
    // age, for as long as it stays paired: each such conversation is placed on that computer only,
    // and all of them count against its 2 GiB mirror quota.
    const restoredSincePairing = Number(store.db.prepare("SELECT updated_at FROM settings WHERE key='dataEpoch'").get()?.updated_at ?? 0) > device.pairedAt;
    if (device.type !== 'desktop' || isDeleted(store, id) || (!current && meta.createdAt <= device.pairedAt && !restoredSincePairing) ||
        (current && (current.id !== id || current.location !== 'device' || current.device_id !== device.deviceId))) {
      throw new RpcFailure(RpcErrorCode.invalidParams, 'This computer cannot mirror that conversation');
    }
    const cursor = store.db.prepare('SELECT received_lines,ledger_bytes FROM conversation_mirrors WHERE conversation_id=? AND device_id=?').get(id, device.deviceId);
    const received = Number(cursor?.received_lines ?? 0);
    if (ledgerFromLine > received) throw new RpcFailure(RpcErrorCode.invalidParams, 'Missing conversation lines');
    const directory = conversationDirectory(store.dataDir, id);
    const ledger = join(directory, ledgerName);
    const fileBytes = conversationFileSize(directory, ledgerName);
    const overlap = Math.min(received - ledgerFromLine, lines.length);
    const offset = Number(cursor?.ledger_bytes ?? 0);
    if (overlap) {
      const count = ledgerFromLine + overlap;
      const scanned = scanLedger(ledger, offset, count,
        (read, line, start, end) => {
          if (line >= ledgerFromLine && line < ledgerFromLine + overlap && !isDeepStrictEqual(lines[line - ledgerFromLine], read(start, end))) {
            throw new RpcFailure(RpcErrorCode.invalidParams, 'Conversation lines disagree with the saved mirror');
          }
        });
      if (scanned.lines !== count) throw new Error('The mirror ledger is shorter than its recorded cursor');
    }
    if (ledgerFromLine + lines.length < received) return { ok: true as const };
    if (fileBytes < offset) throw new Error('The mirror ledger is shorter than its recorded cursor');
    const added = lines.slice(overlap).map(line => JSON.stringify(line) + '\n').join('');
    const nextBytes = offset + Buffer.byteLength(added);
    // The first mirror without a cursor (a new conversation, one the computer took back) carries
    // the computer's own title, index and checkpoint, older than the server's ones as well.
    const updateMeta = !current || !cursor || meta.updatedAt >= Number(current.updated_at);
    const indexText = JSON.stringify(index);
    const checkpointText = checkpoint === null ? null : JSON.stringify(checkpoint);
    const bytes = updateMeta
      ? nextBytes + Buffer.byteLength(indexText) + Buffer.byteLength(checkpointText ?? '') + conversationFileSize(directory, 'stream-snapshot.json') + conversationFileSize(directory, 'handoff-plan.json')
      : mirrorStorageSize(directory) - fileBytes + nextBytes;
    checkMirrorQuota(store, device.deviceId, id, bytes);
    makeDirectory(directory, 0o700);
    // A crash before the SQLite commit can leave an uncommitted suffix in the file.
    if (fileBytes > offset) truncateSync(ledger, offset);
    if (added) appendFileSync(ledger, added, { mode: 0o600, flush: true });
    if (updateMeta) {
      writeConversationFile(directory, 'index.json', indexText);
      writeConversationFile(directory, 'checkpoint.json', checkpointText);
      store.db.prepare(`INSERT INTO conversations (id,title,location,location_epoch,device_id,team_id,status,created_at,updated_at)
        VALUES (?,?,'device',${DATA_EPOCH_SQL},?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,team_id=excluded.team_id,
        status=excluded.status,updated_at=excluded.updated_at`)
        .run(id, meta.title, device.deviceId, entryTeamId(meta), meta.status === 'running' ? 'running' : 'finished', meta.createdAt, meta.updatedAt);
    }
    const receivedLines = received + lines.length - overlap;
    saveCursor(store, id, device.deviceId, receivedLines, nextBytes);
    if (added) events.publishEvent('conversation.mirrorChanged', id, { conversationId: id, receivedLines });
    return { ok: true as const };
  }
  // The first mirror puts the conversation on the computer. Later ones only add its lines, and
  // sending those again changes nothing, so they keep an ordinary receipt.
  const first = (id: string, { device }: MethodContext): CommandTarget | undefined =>
    store.db.prepare('SELECT 1 FROM conversation_mirrors WHERE conversation_id=? AND device_id=?').get(id, device.deviceId)
      ? undefined : { conversationId: id, kind: 'mirror.first' };
  router.registerCommand('conversations.mirror', ({ id }, context) => first(id, context), (params, context) => {
    rejectReservedConversationId(params.id);
    store.db.prepare('DELETE FROM mirror_chunks WHERE device_id=? AND conversation_id=?').run(context.device.deviceId, params.id);
    return append(params, context);
  });
  const lastChunk = ({ conversationId, last }: { conversationId: string; last: boolean }, context: MethodContext) => last ? first(conversationId, context) : undefined;
  router.registerCommand('conversations.mirror.chunk', lastChunk, ({ conversationId, offset, transferId, last, data }, context) => {
    rejectReservedConversationId(conversationId);
    const { deviceId } = context.device;
    const clear = store.db.prepare('DELETE FROM mirror_chunks WHERE device_id=? AND conversation_id=?');
    if (!offset) clear.run(deviceId, conversationId);
    const staged = store.db.prepare('SELECT max(offset+length(data)) AS end FROM mirror_chunks WHERE device_id=? AND conversation_id=? AND transfer_id=?')
      .get(deviceId, conversationId, transferId);
    if (Number(staged?.end ?? 0) !== offset) throw new RpcFailure(RpcErrorCode.invalidParams, 'Missing mirror chunk');
    const chunk = Buffer.from(data, 'base64');
    checkMirrorQuota(store, deviceId, '', chunk.length);
    store.db.prepare('INSERT INTO mirror_chunks VALUES(?,?,?,?,?)').run(deviceId, conversationId, transferId, offset, chunk);
    if (!last) return { ok: true };
    const rows = store.db.prepare('SELECT data FROM mirror_chunks WHERE device_id=? AND conversation_id=? ORDER BY offset').all(deviceId, conversationId);
    const params = methods['conversations.mirror'].params.parse(JSON.parse(Buffer.concat(rows.map(row => row.data as Uint8Array)).toString('utf8')));
    if (params.id !== conversationId) throw new RpcFailure(RpcErrorCode.invalidParams, 'Mirror chunks belong to another conversation');
    clear.run(deviceId, conversationId);
    return append(params, context);
  });
}
