import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { onTestFinished } from 'vitest';

const { createUploadRecords } = createRequire(import.meta.url)('../../electron/cloud/uploadRecords.cjs');

/** Keep the actual main-process SQLite file across simulated desktop restarts. */
export function pendingDatabase() {
  mkdirSync(resolve('.agent'), { recursive: true });
  const home = mkdtempSync(resolve('.agent/pending-inputs-'));
  let records = createUploadRecords(home);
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
    dispatch(action: string, request: Record<string, unknown>) {
      return records.pending(action, request);
    },
  };
}
