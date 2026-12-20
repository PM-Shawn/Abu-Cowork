import { afterEach, beforeEach, vi } from 'vitest';
import { handleBackupKeyTask, type BackupKeyReply, type BackupKeyTask } from '@/core/cloud/backupKeyTask';

export class BackupKeyWorker {
  onmessage!: (event: { data: BackupKeyReply }) => void;

  async postMessage(task: BackupKeyTask) {
    const data = await handleBackupKeyTask(structuredClone(task));
    this.onmessage({ data });
  }

  terminate() {}
}

export function installBackupKeyWorker() {
  beforeEach(() => { vi.stubGlobal('Worker', BackupKeyWorker); });
  afterEach(() => { vi.unstubAllGlobals(); });
}
