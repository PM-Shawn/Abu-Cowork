import { lstatSync, readdirSync, rmSync } from 'node:fs';
import { CLOUD_ATTACHMENT_DIR } from '@/core/cloud/attachments';
import { backupBusy } from '../backup/operation';
import type { Workspace } from '../env/driver';
import type { Store } from '../store/store';
import { inFolder, requireEntryName } from './heldFolder';
import { inputOrigin, type InputRow } from './inputs';
import { cloudConversationWorkspace, workspaceDirectory } from './workspaces';

// The files a message brought after the task began are in `.abu-attachments/<messageId>/` of the
// folder the conversation works in. `attachment_messages` holds one row per such folder: `sent_at`
// says that a message names it, and a folder whose `committed_at` is 0 is on its way out.

/** The files are there for the message; it may still be sent, or never. */
export function recordMessageFiles(store: Store, conversationId: string, messageId: string, uploadId: string | null): void {
  requireEntryName(messageId);
  store.db.prepare('INSERT OR IGNORE INTO attachment_messages (conversation_id, message_id, committed_at, upload_id) VALUES (?, ?, ?, ?)')
    .run(conversationId, messageId, store.now(), uploadId);
}

/** A message names the files: they stay with the conversation. */
export function keepMessageFiles(store: Store, conversationId: string, messageId: string): void {
  store.db.prepare('UPDATE attachment_messages SET sent_at = ? WHERE conversation_id = ? AND message_id = ?')
    .run(store.now(), conversationId, messageId);
}

/** The files of a message are on their way out; the same message gets others once they have gone. */
export function leavingMessageFiles(store: Store, conversationId: string, messageId: string): boolean {
  return store.db.prepare('SELECT 1 FROM attachment_messages WHERE conversation_id = ? AND message_id = ? AND committed_at = 0')
    .get(conversationId, messageId) !== undefined;
}

/**
 * Where the files of the message are, below the folder the conversation works in, on a computer by
 * now or not. A message sent again reads those of the one it was made from, and the first message of
 * a task those that came with the uploaded folder. Undefined when the conversation is gone; a
 * deleted one keeps those a computer still has to fetch.
 */
export function messageFilesFolder(store: Store, row: InputRow): { root: string; folders: string[] } | undefined {
  const place = store.db.prepare('SELECT workspace_kind, workspace_id FROM conversations WHERE id = ? AND (deleted_at IS NULL OR ?)')
    .get(row.conversation_id, Number(row.state === 'handed' && row.received_at === null)) as
    { workspace_kind: Workspace['kind'] | null; workspace_id: string | null } | undefined;
  if (!place) return undefined;
  const root = workspaceDirectory(store.dataDir, place.workspace_kind ?? 'empty', place.workspace_id ?? row.conversation_id);
  const earlier = inputOrigin(row).filter(({ conversationId }) => conversationId === row.conversation_id).map(({ messageId }) => messageId);
  const groups = [row.message_id, ...earlier.reverse()];
  const group = inFolder(root, [CLOUD_ATTACHMENT_DIR], () => groups.find(name => lstatSync(name, { throwIfNoEntry: false })?.isDirectory()),
    { unavailable: () => undefined });
  return { root, folders: group === undefined ? [CLOUD_ATTACHMENT_DIR] : [CLOUD_ATTACHMENT_DIR, group] };
}

/** Removes everything in the folder of a deleted conversation but the files of the messages `rows`, which a computer still has to fetch. */
export function keepOnlyMessageFiles(store: Store, root: string, rows: readonly InputRow[]): void {
  const kept = new Set(rows.flatMap(row => {
    const [, group] = messageFilesFolder(store, row)?.folders ?? [];
    return group === undefined ? (JSON.parse(row.attachments) as { name: string }[]).map(({ name }) => name) : [group];
  }));
  const clear = (stays: (name: string) => boolean) => {
    for (const name of readdirSync('.')) if (!stays(name)) rmSync(name, { recursive: true, force: true });
  };
  inFolder(root, [], () => clear(name => name === CLOUD_ATTACHMENT_DIR), { unavailable: () => undefined });
  inFolder(root, [CLOUD_ATTACHMENT_DIR], () => clear(name => kept.has(name)), { unavailable: () => undefined });
}

/**
 * Removes the files of a message no run will read, with what records them. The conversation of a
 * task that was never created is found by the cloud folder its files were put into; a folder that
 * went with its conversation leaves only the records.
 */
export function removeMessageFiles(store: Store, conversationId: string, messageId: string): void {
  requireEntryName(messageId);
  const workspace = cloudConversationWorkspace(store, conversationId);
  const put = store.db.prepare(`SELECT p.folder_id FROM cloud_folder_puts p JOIN cloud_folders f ON f.id = p.folder_id
    WHERE p.conversation_id = ? AND p.message_id = ? AND f.deleted_at IS NULL LIMIT 1`).get(conversationId, messageId);
  const root = workspace?.root ?? (put && workspaceDirectory(store.dataDir, 'cloudFolder', String(put.folder_id)));
  if (root) inFolder(root, [CLOUD_ATTACHMENT_DIR], () => rmSync(messageId, { recursive: true, force: true }), { unavailable: () => undefined });
  const prefix = `${CLOUD_ATTACHMENT_DIR}/${messageId}/`;
  store.transaction(() => {
    if (workspace) {
      store.db.prepare('DELETE FROM file_manifests WHERE workspace_id = ? AND substr(path, 1, ?) = ?').run(workspace.id, prefix.length, prefix);
    }
    store.db.prepare("DELETE FROM cloud_folder_puts WHERE conversation_id = ? AND message_id = ? AND state = 'published'").run(conversationId, messageId);
    store.db.prepare('DELETE FROM attachment_messages WHERE conversation_id = ? AND message_id = ?').run(conversationId, messageId);
  });
}

/**
 * The files of a message that will not run go once the transaction of the caller has committed. A
 * backup in progress may still read them: the sweep of the uploads after it removes them.
 */
export function releaseMessageFiles(store: Store, conversationId: string, messageId: string): void {
  if (!store.db.prepare('UPDATE attachment_messages SET sent_at = NULL, committed_at = 0 WHERE conversation_id = ? AND message_id = ?')
    .run(conversationId, messageId).changes) return;
  store.afterCommit(failed => {
    if (!failed && !backupBusy(store)) removeMessageFiles(store, conversationId, messageId);
  }, 'storage');
}
