import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { onTestFinished } from 'vitest';
import { serverReads } from './operationDesk';

const { createUploadRecords } = createRequire(import.meta.url)('../../electron/cloud/uploadRecords.cjs');

const window = { isDestroyed: () => false };

/** Keep the actual main-process SQLite file across simulated desktop restarts. */
export function pendingDatabase() {
  mkdirSync(resolve('.agent'), { recursive: true });
  const home = mkdtempSync(resolve('.agent/pending-inputs-'));
  let records = createUploadRecords(home);
  /** These tests keep no record that waits for an answer of a server. */
  const reads = serverReads();
  onTestFinished(() => {
    records.close();
    rmSync(home, { recursive: true });
  });
  return {
    putUpload(record: Record<string, unknown>) {
      records.put(record);
    },
    restart() {
      records.close();
      records = createUploadRecords(home);
    },
    /** The server has every message of the conversation, as a move to the cloud leaves them. */
    taken(localConversationId: string) {
      const db = new DatabaseSync(`${home}/cloud-transfers.sqlite`);
      db.prepare('UPDATE local_inputs SET accepted = 1, server_may_hold = 1 WHERE local_conversation_id = ?').run(localConversationId);
      db.close();
    },
    dispatch(action: string, request: Record<string, unknown>) {
      if (action.startsWith('operations.')) return records.operations.dispatch(action, request, { sender: window, server: null, reads });
      // The conversations of these tests have no files beside their messages.
      if (action === 'file.copyConversation') return { from: `${home}/conversations/${request.from}`, to: `${home}/conversations/${request.to}` };
      return records.pending(action, request);
    },
  };
}
