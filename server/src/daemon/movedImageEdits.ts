import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import type { InputAttachment, InputRecord } from '@abu/protocol';
import { projectLedger } from '@/core/session/ledgerReader';
import type { Store } from '../store/store';
import { movedImageEdit } from './broughtInputs';
import { inFolder } from './heldFolder';
import { imageEditOf, recordImageEdit } from './imageEdits';
import { inputAttachments } from './inputRecords';
import { findInput } from './inputs';
import { messageFilesFolder } from './messageFiles';

// The image edits a conversation takes along when it moves, in both directions. An edit that a
// service was sent stays with the side that sent it.

interface Records { 'messages.jsonl': string; 'stream-snapshot.json': unknown }

/** The messages the records hold whose edit no service has been sent, with the pictures the server still has as they were sent. */
export function movedImageEdits(store: Store, conversationId: string, records: Records): { messageId: string; attachments: InputAttachment[] }[] {
  const snapshot = records['stream-snapshot.json'];
  const { messages } = projectLedger({ ledgerText: records['messages.jsonl'], snapshotText: snapshot ? JSON.stringify(snapshot) : undefined });
  const shown = new Set(messages.map(({ id }) => id));
  const rows = store.db.prepare("SELECT request_id FROM image_edits WHERE conversation_id = ? AND state = 'submitted'").all(conversationId);
  return rows.flatMap(({ request_id: messageId }) => {
    const row = shown.has(String(messageId)) ? findInput(store, conversationId, String(messageId)) : undefined;
    const place = row && messageFilesFolder(store, row);
    if (!place) return [];
    const digests = new Set(imageEditOf(store, conversationId, row.message_id)!.attachmentRefs.map(({ fileRef }) => fileRef.contentDigest));
    const attachments = inputAttachments(row).filter(({ sha256 }) => digests.has(sha256.toLowerCase()));
    const unchanged = attachments.length > 0 && inFolder(place.root, place.folders, () => attachments.every(({ name, size, sha256 }) => {
      const file = lstatSync(name, { throwIfNoEntry: false });
      return file?.isFile() === true && file.size === size && createHash('sha256').update(readFileSync(name)).digest('hex') === sha256.toLowerCase();
    }), { unavailable: () => false });
    return unchanged ? [{ messageId: row.message_id, attachments }] : [];
  });
}

/**
 * A computer gives the conversation back with the messages `brought`, which still wait. Their edits
 * are the ones the server can carry out; the computer may have carried out any other it was given.
 */
export function takeMovedImageEdits(store: Store, conversationId: string, brought: readonly { record: InputRecord }[]): void {
  store.db.prepare("DELETE FROM image_edits WHERE conversation_id = ? AND state = 'submitted'").run(conversationId);
  for (const { record } of brought) {
    const edit = movedImageEdit(record);
    if (edit && record.fact !== 'finished' && !imageEditOf(store, conversationId, record.messageId)) recordImageEdit(store, edit.request);
  }
}
