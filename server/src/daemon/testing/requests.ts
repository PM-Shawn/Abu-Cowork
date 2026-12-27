import { createHash } from 'node:crypto';
import { attachmentsDigestSource, type InputAttachment, type InputRecord } from '@abu/protocol';
import type { Store } from '../../store/store';
import { newRequestId } from '../../testing/linkFixture';
import { digestOfInput } from '../inputs';
import type { RunService } from '../runs';

/** A new message of the person as a computer keeps it. */
export function newRecord(conversationId: string, messageId: string, content: string, files: InputAttachment[] = []): InputRecord {
  return {
    conversationId, messageId, origin: [], source: 'user', hidden: false, digest: digestOfInput(content, files),
    body: { content, timestamp: 1 }, attachments: files, fact: 'never',
  };
}

/** `tasks.send` of a new message, whose `files` are in its folder. Each call is another message. */
export function sendParams(conversationId: string, message: string,
  { messageId = newRequestId(), files = [], clientRequestId = newRequestId() }: { messageId?: string; files?: InputAttachment[]; clientRequestId?: string } = {}) {
  return {
    conversationId, message, record: newRecord(conversationId, messageId, message, files), clientRequestId,
    ...(files.length > 0 && { attachments: files.map(({ name }) => `.abu-attachments/${messageId}/${name}`) }),
  };
}

/** `goals.set` with the message that names the goal. Each call sets another goal. */
export function goalParams(conversationId: string, objective: string,
  { goalId = newRequestId(), messageId = newRequestId(), clientRequestId = newRequestId(), ...more }:
  { goalId?: string; messageId?: string; clientRequestId?: string; replacesGoalId?: string; maxRounds?: number } = {}) {
  return { conversationId, objective, ...more, record: { ...newRecord(conversationId, messageId, objective), goalId }, clientRequestId };
}

/** `tasks.stop` of what the conversation works on now. */
export function stopParams(service: Pick<RunService, 'currentRun'>, conversationId: string) {
  return { conversationId, seen: service.currentRun(conversationId)?.input_id ?? null, clientRequestId: newRequestId() };
}

/** The folder of an upload as `tasks.create` names it. */
export function uploadedFolder(store: Pick<Store, 'db'>, uploadId: string) {
  const { manifest_digest } = store.db.prepare('SELECT manifest_digest FROM uploads WHERE id = ?').get(uploadId) as { manifest_digest: string };
  return { kind: 'upload' as const, uploadId, manifestDigest: manifest_digest };
}

/** The ids of a new task in `tasks.create`, with the digest of the files of its first message. */
export function newTaskIds(files: InputAttachment[] = []) {
  return {
    conversationId: newRequestId(), messageId: newRequestId(), clientRequestId: newRequestId(),
    attachmentsDigest: createHash('sha256').update(attachmentsDigestSource(files)).digest('hex'),
  };
}
