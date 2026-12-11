import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { RpcErrorCode } from '@abu/protocol';
import { RpcFailure } from '../link/rpcFailure';
import { requireDesktop, type MethodContext, type MethodRouter } from '../link/session';
import type { TransferRegistry } from '../link/transfers';
import { getDevice } from '../store/devices';
import type { Store } from '../store/store';
import { autoCopyDevice } from './auto';
import { createBackup, getBackup, type BackupRecord } from './create';
import { checkRestoreSpace, restoreBackup, undoRestore, type RestoreLifecycle } from './restore';
import { grantTaskFolders } from '../env/taskFolders';

/** The byte-array transport reads the complete offer into memory. */
const MAX_BUFFERED_BACKUP = 16 * 1024 * 1024;

interface BackupTransfers extends TransferRegistry {
  offerRestoreUpload?(deviceId: string, directory: string, size: number, requestId: string): { transferId: string; offset: number };
  confirmedRestoreUpload?(deviceId: string, transferId: string): string | undefined;
}

function requireRestoreUploads(transfers: BackupTransfers) {
  if (!transfers.offerRestoreUpload || !transfers.confirmedRestoreUpload) {
    throw new RpcFailure(RpcErrorCode.methodNotFound, 'Restore uploads are unavailable on this server');
  }
  return { offer: transfers.offerRestoreUpload.bind(transfers), confirmed: transfers.confirmedRestoreUpload.bind(transfers) };
}

function offerDownload(store: Store, transfers: TransferRegistry, deviceId: string, backup: BackupRecord) {
  if (backup.size > MAX_BUFFERED_BACKUP) {
    throw new RpcFailure(RpcErrorCode.invalidParams, 'Backups larger than 16 MiB require a streaming backup transfer');
  }
  const transferId = transfers.offerDownload(deviceId, 'backup', async () => {
    if (backup.kind === 'auto' && autoCopyDevice(store) !== deviceId) throw new RpcFailure(RpcErrorCode.notFound, 'Unknown backup');
    const file = await open(backup.path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size !== backup.size) throw new Error('Backup file size mismatch');
      const bytes = Buffer.alloc(backup.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) throw new Error('Incomplete backup file');
        offset += bytesRead;
      }
      return bytes;
    } finally { await file.close(); }
  });
  return { id: backup.id, createdAt: backup.createdAt, size: backup.size, sha256: backup.sha256,
    fileName: 'Abu-' + backup.id + '.abubackup', transferId, kind: 'backup' as const, offset: 0 };
}

export function registerBackupOperations(router: MethodRouter, store: Store, transfers: BackupTransfers,
  lifecycle: (context: MethodContext) => RestoreLifecycle): void {
  router.registerDurable('backup.create', async (_params, context, record) => {
    const device = requireDesktop(context);
    await createBackup(store, 'manual', {
      onRecorded: backup => record(store, offerDownload(store, transfers, device, backup)),
    });
  });

  router.register('backup.download', ({ id }, context) => {
    const device = requireDesktop(context);
    const backup = getBackup(store, id);
    const allowed = backup.kind === 'auto' ? autoCopyDevice(store) === device :
      store.db.prepare(`SELECT 1 FROM request_results WHERE device_id=?
        AND json_extract(result,'$.result.kind')='backup' AND json_extract(result,'$.result.id')=?`).get(device, id);
    if (!allowed) throw new RpcFailure(RpcErrorCode.notFound, 'Unknown backup');
    return offerDownload(store, transfers, device, backup);
  });

  const stopping = (context: MethodContext): RestoreLifecycle => {
    const service = lifecycle(context);
    return {
      stopRuns: async () => {
        if (!getDevice(store, context.device.deviceId)) throw new RpcFailure(RpcErrorCode.invalidRequest, 'This device was removed');
        await service.stopRuns();
      },
      restart: () => service.restart(),
    };
  };

  router.registerDurable('backup.restore', async (params, context, record) => {
    const device = requireDesktop(context);
    if (params.stage === 'prepare') {
      await grantTaskFolders(store.dataDir);
      checkRestoreSpace(store, params.size, params.originalSize);
      const uploads = requireRestoreUploads(transfers);
      const offer = uploads.offer(device, join(store.dataDir, 'restore-staging'), params.size, params.clientRequestId);
      record(store, { stage: 'prepare', kind: 'restore', ...offer });
      return;
    }
    const path = requireRestoreUploads(transfers).confirmed(device, params.transferId);
    if (!path) throw new RpcFailure(RpcErrorCode.invalidParams, 'Restore upload is incomplete or unknown');
    await restoreBackup(store, path, params.identity, {
      ...stopping(context),
      onPrepared: (target, dataEpoch) => record(target, { stage: 'commit', verified: true, restored: true, dataEpoch }),
    });
  });

  router.registerDurable('backup.undoRestore', async (_params, context, record) => {
    requireDesktop(context);
    await undoRestore(store, {
      ...stopping(context),
      onPrepared: (target, dataEpoch) => record(target, { restored: true, dataEpoch }),
    });
  });
}
