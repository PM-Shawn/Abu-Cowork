import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { methods, RpcErrorCode } from '@abu/protocol';
import { ZodError } from 'zod';
import { restorePrepareReceipt } from '../link/idempotency';
import { RpcFailure } from '../link/rpcFailure';
import { requireDesktop, type MethodContext, type MethodRouter } from '../link/session';
import type { TransferRegistry } from '../link/transfers';
import { getDevice } from '../store/devices';
import type { Store } from '../store/store';
import { autoCopyDevice } from './auto';
import { createBackup, getBackup, markManualBackupSaved, type BackupRecord } from './create';
import { checkRestoreSpace, restoreBackup, undoRestore, type RestoreLifecycle } from './restore';
import { BackupVerificationError } from './verify';
import { grantTaskFolders } from '../env/taskFolders';

/** Only fixed reasons may cross RPC. Archive entries and parser diagnostics can include private paths. */
function verificationReason(error: Error): string | undefined {
  if (error instanceof BackupVerificationError) return error.reason;
  const { message } = error;
  if (message === "no identity matched any of the file's recipients" || message === 'invalid tag' || message === 'invalid header HMAC'
    || /^(invalid (stanza|header|version)|ciphertext |final chunk )/u.test(message)) {
    return 'Backup decryption failed';
  }
  if (error instanceof SyntaxError || error instanceof ZodError || /^(TAR_|Z_)/u.test(String((error as NodeJS.ErrnoException).code))
    || message.startsWith('Unsupported backup ')) {
    return 'Invalid backup archive';
  }
}

/**
 * Streams the archive from disk, checked against its recorded digest. A manual backup lives in
 * staging until the computer reports it saved (`backup.saved`) or a day after it was finished
 * (`pruneManualBackups`); until then the computer may download it again.
 */
function offerDownload(store: Store, transfers: TransferRegistry, deviceId: string, backup: BackupRecord) {
  const transferId = transfers.offerStoredDownload(deviceId, 'backup', backup.id, async () => {
    if (backup.kind === 'auto' && autoCopyDevice(store) !== deviceId) throw new RpcFailure(RpcErrorCode.notFound, 'Unknown backup');
    const handle = await open(backup.path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== backup.size) {
      await handle.close();
      throw new Error('Backup file size mismatch');
    }
    return { handle, size: backup.size, sha256: backup.sha256 };
  });
  return { id: backup.id, createdAt: backup.createdAt, sequence: backup.sequence, size: backup.size, sha256: backup.sha256,
    fileName: 'Abu-' + backup.id + '.abubackup', transferId, kind: 'backup' as const, offset: 0 };
}

/** Whether `device` was given the manual backup `id` by its `backup.create` answer, still kept. */
function receivedManual(store: Store, device: string, id: string): boolean {
  return !!store.db.prepare(`SELECT 1 FROM request_results WHERE device_id=?
    AND json_extract(result,'$.result.kind')='backup' AND json_extract(result,'$.result.id')=?`).get(device, id);
}

export function registerBackupOperations(router: MethodRouter, store: Store, transfers: TransferRegistry,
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
      receivedManual(store, device, id) && !store.db.prepare('SELECT 1 FROM backups WHERE id=? AND saved_at IS NOT NULL').get(id);
    if (!allowed) throw new RpcFailure(RpcErrorCode.notFound, 'Unknown backup');
    return offerDownload(store, transfers, device, backup);
  });

  // The computer wrote the manual backup where its user chose. A backup already removed, by an
  // earlier report or by its expiry, needs nothing more.
  router.register('backup.saved', ({ id }, context) => {
    const device = requireDesktop(context);
    const row = store.db.prepare('SELECT kind FROM backups WHERE id=?').get(id);
    if (!row) return { ok: true as const };
    if (row.kind !== 'manual' || !receivedManual(store, device, id)) throw new RpcFailure(RpcErrorCode.notFound, 'Unknown backup');
    markManualBackupSaved(store, transfers, id);
    return { ok: true as const };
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

  router.onFailure('backup.restore', (params, device, error) => {
    if (params?.stage !== 'commit' || !(error instanceof Error) || error instanceof RpcFailure) return error;
    if (error instanceof ZodError && !methods['backup.restore'].params.safeParse(params).success) return error;
    const reason = verificationReason(error);
    if (!reason) return error;
    if (transfers.confirmedRestoreUpload(device.deviceId, params.transferId)) {
      transfers.cancelUpload(device.deviceId, params.transferId);
    }
    return new RpcFailure(RpcErrorCode.invalidParams, reason);
  });

  router.registerDurable('backup.restore', async (params, context, record) => {
    const device = requireDesktop(context);
    if (params.stage === 'prepare') {
      await grantTaskFolders(store.dataDir);
      const directory = join(store.dataDir, 'staging', 'restore');
      const offer = transfers.offerRestoreUpload(device, directory, params.size, params.clientRequestId, {
        originalSize: params.originalSize,
        check: credit => checkRestoreSpace(store, params.size, params.originalSize, dir => transfers.unreservedBytes(dir) + credit),
      });
      record(store, { stage: 'prepare', kind: 'restore', ...offer });
      return;
    }
    await transfers.withRestoreUpload(device, params.transferId, async (path, handle, prepare) => {
      const recordPrepare = restorePrepareReceipt(store, device, params.clientRequestId, prepare);
      await restoreBackup(store, path, params.identity, {
        ...stopping(context),
        onPrepared: (target, dataEpoch) => {
          const receipt = { stage: 'commit', verified: true, restored: true, dataEpoch } as const;
          record(target, receipt);
          recordPrepare(target, receipt);
        },
      }, handle);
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
