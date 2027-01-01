import { appendEvent } from '../daemon/conversationLog';
import { deleteRestoredTask, isOnlyCreated } from '../daemon/createRequests';
import { endInput, findInput, inputSender, isSaved, type InputRow } from '../daemon/inputs';
import { releaseMessageFiles } from '../daemon/messageFiles';
import { savedInputIds } from '../daemon/startFile';
import type { Store } from '../store/store';

type RevocationRow = {
  device_id: string; conversation_id: string; message_id: string; source_kind: string; source_request_id: string; mode: string; revoked_at: number;
};

/**
 * In the transaction of a restore: what devices took back stays taken back, whether the restored
 * data or the data it replaces knows of it. Such a message leaves the restored data as
 * `inputs.revoke` would take it away, and an upload that was released goes with the first upload
 * sweep.
 */
export function mergeRevocations(staged: Store, replaced: Store): void {
  const release = staged.db.prepare('INSERT OR IGNORE INTO released_uploads (device_id, begin_request_id, released_at) VALUES (?, ?, ?)');
  for (const row of replaced.db.prepare('SELECT device_id, begin_request_id, released_at FROM released_uploads').iterate()) {
    release.run(row.device_id, row.begin_request_id, row.released_at);
  }
  const revoke = staged.db.prepare(`INSERT OR IGNORE INTO revocations (device_id, conversation_id, message_id, source_kind, source_request_id, mode, revoked_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  for (const row of replaced.db.prepare('SELECT * FROM revocations ORDER BY revoked_at, rowid').all() as RevocationRow[]) {
    if (row.mode === 'ifNotCommitted' && mayHaveRun(staged, row)) continue;
    const { changes } = revoke.run(row.device_id, row.conversation_id, row.message_id, row.source_kind, row.source_request_id, row.mode, row.revoked_at);
    if (changes > 0) takeBack(staged, row);
  }
  // A computer had the message when it was taken back, or was about to get it.
  const open = staged.db.prepare(`SELECT r.* FROM revocations r JOIN inputs i ON i.conversation_id = r.conversation_id AND i.message_id = r.message_id
    WHERE i.state != 'ended' ORDER BY r.revoked_at, r.rowid`).all() as RevocationRow[];
  for (const row of open) takeBack(staged, row);
}

/** The request that is taken back brought this message. */
function broughtBy(row: InputRow, { device_id: deviceId, source_request_id: requestId }: RevocationRow): boolean {
  const sender = inputSender(row);
  return sender?.deviceId === deviceId && sender.requestId === requestId;
}

/** The restored data had given the message to a run: a request to take it back unless it had would leave it, with what it made. */
function mayHaveRun(staged: Store, revocation: RevocationRow): boolean {
  const row = findInput(staged, revocation.conversation_id, revocation.message_id);
  return row !== undefined && row.fact !== 'never' && broughtBy(row, revocation);
}

function takeBack(staged: Store, revocation: RevocationRow): void {
  const { device_id: deviceId, conversation_id: id, message_id: messageId, source_kind: kind, source_request_id: requestId } = revocation;
  const row = findInput(staged, id, messageId);
  // Another request brought this message: what was taken back is not here.
  if (row && !broughtBy(row, revocation)) return;
  if (row && row.state !== 'ended') endInput(staged, row, isSaved(row, savedInputIds(staged, id)));
  if (!row || (row.fact === 'never' && row.state !== 'handed')) releaseMessageFiles(staged, id, messageId);
  appendEvent(staged, id, 'input.revoked', { messageId }, { deviceId, requestId });
  if (row && kind === 'create' && isOnlyCreated(staged, id, deviceId, requestId)) deleteRestoredTask(staged, id);
}
