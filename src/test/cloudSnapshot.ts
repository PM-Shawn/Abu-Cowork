import type { ConversationSnapshot } from '@abu/protocol';
import { nowOf } from './cloudOperations';

/** What `conversations.snapshot` answers for a conversation in the cloud with `files`, in one part. */
export function snapshotAnswer(files: object, more: Partial<ConversationSnapshot> = {}) {
  const now = more.now ?? nowOf();
  const snapshot = {
    version: { seq: now.seq, contentRevision: now.contentRevision }, now, preparation: {}, hold: 'none', records: [], positions: [], files, ...more,
  };
  return { snapshotId: 'copy', data: Buffer.from(JSON.stringify(snapshot)).toString('base64'), nextOffset: null, now };
}
