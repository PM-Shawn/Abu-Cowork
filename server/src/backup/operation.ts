import { RpcErrorCode } from '@abu/protocol';
import { RetryableRpcFailure } from '../link/rpcFailure';
import type { Store } from '../store/store';

const activeOperations = new Set<string>();

/**
 * A backup or a restore of this data directory is running. A backup's database copy is taken
 * before its files are read, so files the copy still lists stay in place until it ends.
 */
export function backupBusy(store: Store): boolean { return activeOperations.has(store.dataDir); }

/** Runs a backup or a restore; while another one runs the request is refused for now (`maintenance`). */
export async function withBackupOperation<T>(store: Store, work: () => Promise<T>): Promise<T> {
  if (backupBusy(store)) throw new RetryableRpcFailure(RpcErrorCode.maintenance, '备份或恢复正在进行');
  activeOperations.add(store.dataDir);
  try { return await work(); }
  finally { activeOperations.delete(store.dataDir); }
}
