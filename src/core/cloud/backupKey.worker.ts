import { handleBackupKeyTask, type BackupKeyTask } from './backupKeyTask';

self.onmessage = ({ data }: MessageEvent<BackupKeyTask>) => {
  void handleBackupKeyTask(data).then(reply => self.postMessage(reply));
};
