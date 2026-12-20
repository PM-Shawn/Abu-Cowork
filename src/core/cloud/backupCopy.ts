import { RpcErrorCode, type methods } from '@abu/protocol';
import { z } from 'zod';
import { CloudRpcError, type CloudClient, type HelloResult, type PairedServer } from '@/core/cloud/client';
import type { CloudConnection } from '@/core/cloud/connection';
import { invokeCloud, isConnectionLoss } from '@/core/cloud/bridge';
import { getI18n } from '@/i18n';
import { useToastStore } from '@/stores/toastStore';

type BackupItem = z.output<typeof methods['backup.list']['result']>['items'][number];
type BackupTransfer = z.output<typeof methods['backup.download']['result']>;
export type SavedBackupCopy = BackupItem & { name: string; pendingRemoval?: { name: string; sha256: string } };
type Computer = Pick<PairedServer, 'serverId' | 'deviceId'>;

type Destination = { token: string; path: string };
async function receive(serverId: string, token: string, transfer: BackupTransfer) {
  const saved = await invokeCloud<{ name: string; path: string }>('backup.receive', { serverId, token, transfer });
  localStorage.setItem('abu-backup-id-sha256:' + transfer.id, transfer.sha256);
  localStorage.setItem('abu-backup-sha256:' + saved.path, transfer.sha256);
  return saved;
}

/** The manual backups saved on this computer whose report (`backup.saved`) the server has not answered. */
const pendingSaved = z.array(z.string().min(1));
const pendingSavedKey = ({ serverId, deviceId }: Computer) =>
  `abu-backup-saved-pending:${encodeURIComponent(serverId)}:${encodeURIComponent(deviceId)}`;

function readPendingSaved(computer: Computer): string[] {
  const raw = localStorage.getItem(pendingSavedKey(computer));
  return raw === null ? [] : pendingSaved.parse(JSON.parse(raw));
}

function writePendingSaved(computer: Computer, ids: string[]) {
  if (ids.length) localStorage.setItem(pendingSavedKey(computer), JSON.stringify(ids));
  else localStorage.removeItem(pendingSavedKey(computer));
}

/**
 * Reports the manual backup `id` saved, recorded as waiting for the server's answer until the
 * server gives one. Resolves false when the connection ended first, the request or its answer
 * lost, or when the server was in maintenance: the next connection reports it again
 * (`confirmSavedBackups`), which the server answers the same. Any other failure is the server's
 * last word on it and is thrown.
 */
async function reportSaved(connection: Pick<CloudClient, 'call'>, computer: Computer, id: string): Promise<boolean> {
  const answered = await connection.call('backup.saved', { id }).then(() => true, (error: unknown) => {
    if (isConnectionLoss(error) || (error instanceof CloudRpcError && error.code === RpcErrorCode.maintenance)) return false;
    writePendingSaved(computer, readPendingSaved(computer).filter(pending => pending !== id));
    throw error;
  });
  if (answered) writePendingSaved(computer, readPendingSaved(computer).filter(pending => pending !== id));
  return answered;
}

/** Throws once the connection, or unless `allowClosed` the settings window, the operation began with is gone. */
type StepCheck = (allowClosed?: boolean) => void;

interface BackupSteps {
  check: StepCheck;
  /** Whether this computer is still paired with the server the operation began with. */
  paired(): boolean;
  prepare(): Promise<boolean>;
}

/**
 * Makes a backup and writes it where the user chooses. The server keeps the archive until it
 * hears the file is in place (`backup.saved`), so a save that fails loses nothing on the server.
 */
export async function saveBackupToComputer(connection: Pick<CloudClient, 'call'>, computer: Computer, title: string, steps?: BackupSteps) {
  const destination = await invokeCloud<Destination | null>('backup.choose', { serverId: computer.serverId, title, mode: 'manual' });
  steps?.check();
  if (!destination || (steps && !await steps.prepare())) return false;
  steps?.check();
  const transfer = await connection.call('backup.create', { clientRequestId: crypto.randomUUID() });
  await receive(computer.serverId, destination.token, transfer);
  writePendingSaved(computer, [...readPendingSaved(computer).filter(pending => pending !== transfer.id), transfer.id]);
  // The backup is made once its file is in place. With another server paired by now, the report
  // waits for the next connection to the server that made it.
  if (!steps || steps.paired()) await reportSaved(connection, computer, transfer.id);
  return true;
}

/**
 * Reports again the saved backups whose report the server has not answered, on a new connection
 * to `computer`'s server. A refusal ends the report and is shown as a notice.
 */
export async function confirmSavedBackups(connection: Pick<CloudClient, 'call'>, computer: Computer): Promise<void> {
  for (const id of readPendingSaved(computer)) {
    const answered = await reportSaved(connection, computer, id).then(undefined, (error: unknown) => {
      console.error('[cloud] the server refused the report of a saved backup:', error);
      useToastStore.getState().addToast({ type: 'error', title: getI18n().cloud.management.backupSavedUnconfirmed });
      return true;
    });
    if (!answered) return;
  }
}

type RestoreOffer = Extract<z.output<typeof methods['backup.restore']['result']>, { stage: 'prepare' }>;
type RestoreHeader = Omit<RestoreOffer, 'stage'>;
type RestoreConnection = Pick<CloudClient, 'call'> & (
  { hello: Pick<HelloResult, 'dataEpoch'> | null; state?: CloudClient['state'] } | Pick<CloudConnection, 'connectionClock'>
);

// The Electron host inspects the outer tar and uploads from the same open file.
export interface OpenRestoreArchive {
  clientRequestId: string;
  commitRequestId: string;
  path: string;
  sha256: string;
  size: number;
  format: unknown;
  encryptedIdentity: Uint8Array;
  onIdentityCheck?(active: boolean): void;
  upload(header: RestoreHeader): Promise<void>;
  /** null means the restore stopped locally. The host tracks whether a write began. */
  close(restored: boolean | null): Promise<void>;
}

const restoreFormat = z.strictObject({
  version: z.literal(2), backupId: z.uuid(), createdAt: z.int().nonnegative(), serverId: z.string().min(1),
  originalSize: z.int().nonnegative(), entryCount: z.int().positive(),
}).refine(format => format.entryCount <= Math.floor(format.originalSize / 4096), 'Invalid backup entry count');

function currentRestoreEpoch(connection: RestoreConnection) {
  if ('connectionClock' in connection) return connection.connectionClock()?.hello.dataEpoch;
  // CloudClient retains the last hello after its link closes.
  if (connection.state !== undefined && connection.state !== 'connected') return;
  return connection.hello?.dataEpoch;
}

export async function uploadUnlockedBackup(
  connection: RestoreConnection,
  file: Pick<OpenRestoreArchive, 'clientRequestId' | 'commitRequestId' | 'size' | 'upload'> & { originalSize: number },
  identity: string,
  check?: StepCheck,
) {
  // The password was the last thing asked: closing the settings window no longer ends the restore.
  check?.(true);
  const offer = await connection.call('backup.restore', {
    clientRequestId: file.clientRequestId, stage: 'prepare', size: file.size, originalSize: file.originalSize,
  });
  if (offer.stage === 'commit') {
    // Only a replay answers prepare with a receipt. A fresh commit installs a new epoch.
    const epoch = currentRestoreEpoch(connection);
    if (!epoch) throw new Error(getI18n().cloud.management.restoreReconnect);
    if (offer.dataEpoch !== epoch) throw new Error(getI18n().cloud.management.restoreUnconfirmed);
    return offer;
  }
  if (offer.offset > file.size) throw new Error('Invalid restore transfer offer');
  check?.(true);
  await file.upload({ kind: offer.kind, transferId: offer.transferId, offset: offer.offset });
  check?.(true);
  const result = await connection.call('backup.restore', {
    clientRequestId: file.commitRequestId, stage: 'commit', transferId: offer.transferId, identity,
  });
  if (result.stage !== 'commit') throw new Error('Missing restore confirmation');
  return result;
}

async function unlockOpenedBackup(file: OpenRestoreArchive, requestPassword: () => Promise<string | null>) {
  const format = restoreFormat.safeParse(file.format);
  if (!format.success) throw new Error('Invalid backup archive');
  const { originalSize, backupId } = format.data;
  if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.encryptedIdentity.length > 16_384) {
    throw new Error('Invalid backup archive');
  }
  if (!file.encryptedIdentity.length) throw new Error('Backup decryption failed');
  const byPath = localStorage.getItem('abu-backup-sha256:' + file.path)?.toLowerCase();
  const byId = localStorage.getItem('abu-backup-id-sha256:' + backupId)?.toLowerCase();
  if (byPath !== undefined && byId !== undefined && byPath !== byId) throw new Error('Backup archive SHA-256 mismatch');
  const digest = byPath ?? byId;
  if (digest !== undefined && digest !== file.sha256) throw new Error('Backup archive SHA-256 mismatch');
  const password = await requestPassword();
  if (password === null) return null;
  const { unlockBackupIdentity } = await import('@/core/cloud/backupKey');
  file.onIdentityCheck?.(true);
  const identity = await unlockBackupIdentity(file.encryptedIdentity, password);
  file.onIdentityCheck?.(false);
  return { identity, originalSize };
}

export async function restoreBackupFromComputer(
  connection: RestoreConnection,
  select: () => Promise<OpenRestoreArchive | null>,
  requestPassword: () => Promise<string | null>,
  check?: StepCheck,
) {
  const file = await select();
  if (file === null) return null;
  let restored: boolean | null = null;
  try {
    check?.();
    const unlocked = await unlockOpenedBackup(file, requestPassword);
    if (!unlocked) return null;
    restored = false;
    const result = await uploadUnlockedBackup(connection, {
      clientRequestId: file.clientRequestId, commitRequestId: file.commitRequestId, size: file.size,
      originalSize: unlocked.originalSize, upload: header => file.upload(header),
    }, unlocked.identity, check);
    restored = result.restored;
    return result;
  } finally {
    await file.close(restored);
  }
}

export async function restoreSelectedBackup(connection: RestoreConnection, serverId: string,
  requestPassword: () => Promise<string | null>, onIdentityCheck: (active: boolean) => void, check: StepCheck) {
  return restoreBackupFromComputer(connection, async () => {
    const selected = await invokeCloud<(Omit<OpenRestoreArchive, 'upload' | 'close' | 'onIdentityCheck'> & Destination) | null>(
      'backup.open', { serverId, title: getI18n().cloud.management.restore });
    if (!selected) return null;
    const request = { serverId, token: selected.token };
    return {
      ...selected, onIdentityCheck, upload: header => invokeCloud('backup.upload', { ...request, header }),
      close: restored => invokeCloud('backup.close', { ...request, restored }),
    };
  }, requestPassword, check);
}

/** The newest backup by the server's `sequence`, if it is newer than the copy `previous`. */
export function latestBackup(items: BackupItem[], previous?: Pick<BackupItem, 'sequence'>) {
  let newest: BackupItem | undefined;
  for (const item of items) {
    if (item.sequence > (newest?.sequence ?? previous?.sequence ?? 0)) newest = item;
  }
  return newest;
}

export async function copyLatestBackup(
  connection: Pick<CloudClient, 'call'>,
  save: (transfer: BackupTransfer) => Promise<{ name: string }>,
  removeIfUnchanged: (name: string, sha256: string) => Promise<void>,
  previous: SavedBackupCopy | undefined,
  record: (file: SavedBackupCopy) => void,
): Promise<void> {
  const finishRemoval = async ({ pendingRemoval, ...current }: SavedBackupCopy) => {
    if (!pendingRemoval) return;
    if (pendingRemoval.name !== current.name) {
      await removeIfUnchanged(pendingRemoval.name, pendingRemoval.sha256);
    }
    record(current);
  };
  if (previous?.pendingRemoval) await finishRemoval(previous);
  const { items } = await connection.call('backup.list', {});
  const latest = latestBackup(items, previous);
  if (!latest) return;
  const transfer = await connection.call('backup.download', { id: latest.id });
  if (transfer.id !== latest.id || transfer.size !== latest.size || transfer.sha256 !== latest.sha256 || transfer.createdAt !== latest.createdAt
    || transfer.sequence !== latest.sequence || transfer.offset !== 0) {
    throw new Error('Backup transfer does not match the selected backup');
  }
  const file = await save(transfer);
  const current = { ...latest, name: file.name, ...(previous && {
    pendingRemoval: { name: previous.name, sha256: previous.sha256 },
  }) };
  record(current);
  await finishRemoval(current);
}

const fileName = z.string().regex(/^Abu-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.abubackup$/);
const owned = z.strictObject({ name: fileName, sha256: z.hash('sha256') });
const copySettings = z.strictObject({
  directory: z.string().min(1), token: z.string().min(1), enabled: z.boolean(),
  copy: owned.extend({
    id: z.string().min(1), createdAt: z.int().nonnegative(), sequence: z.int().positive(), size: z.int().nonnegative(), pendingRemoval: owned.optional(),
  }).optional(),
});
const settingsKey = ({ serverId, deviceId }: Computer) => `abu-backup-copy:${encodeURIComponent(serverId)}:${encodeURIComponent(deviceId)}`;
const readLocal = (key: string) => localStorage.getItem(key);
const changed = new EventTarget();

function getCopySettings(computer: Computer, read = readLocal) {
  const raw = read(settingsKey(computer));
  return raw === null ? undefined : copySettings.parse(JSON.parse(raw));
}

export function backupCopyDate(computer: Computer, read = readLocal) {
  return getCopySettings(computer, read)?.copy?.createdAt;
}

export function onBackupCopyChange(listener: () => void) {
  changed.addEventListener('change', listener);
  return () => changed.removeEventListener('change', listener);
}

function recordSettings(computer: Computer, settings: z.output<typeof copySettings>) {
  localStorage.setItem(settingsKey(computer), JSON.stringify(settings));
  changed.dispatchEvent(new Event('change'));
}

async function synchronizeCopy(connection: CloudConnection, server: Computer) {
  await navigator.locks.request(settingsKey(server), async () => {
    const settings = getCopySettings(server);
    const current = connection.getSnapshot().server;
    if (!settings?.enabled || !current || settingsKey(current) !== settingsKey(server)) return;
    await copyLatestBackup(connection, transfer => receive(server.serverId, settings.token, transfer),
      (name, sha256) => invokeCloud('backup.remove', { serverId: server.serverId, token: settings.token, name, sha256 }),
      settings.copy, copy => recordSettings(server, { ...settings, copy }));
  });
}

export async function configureAutomaticBackup(connection: CloudConnection, server: Computer, enabled: boolean, title: string, steps: BackupSteps): Promise<boolean> {
  const destination = enabled ? await invokeCloud<Destination | null>('backup.choose', { serverId: server.serverId, mode: 'auto', title }) : null;
  steps.check();
  if (enabled && !destination) return false;
  const configured = await navigator.locks.request(settingsKey(server), async () => {
    steps.check();
    if (!await steps.prepare()) return false;
    const previous = getCopySettings(server);
    const clientRequestId = crypto.randomUUID();
    steps.check();
    await connection.call('backup.autoSet', enabled
      ? { enabled: true, copyToDeviceId: server.deviceId, clientRequestId }
      : { enabled: false, clientRequestId });
    if (destination) {
      recordSettings(server, { directory: destination.path, token: destination.token, enabled,
        ...(previous?.directory === destination.path && { copy: previous.copy }) });
    } else if (previous) recordSettings(server, { ...previous, enabled });
    return true;
  });
  if (configured && enabled) await synchronizeCopy(connection, server);
  return configured;
}

const observed = new WeakSet<CloudConnection>();

export function observeBackupConnection(connection: CloudConnection) {
  if (observed.has(connection)) return;
  observed.add(connection);
  let lastServer: string | undefined;
  const connected = () => {
    const { server, status } = connection.getSnapshot();
    if (!server || status !== 'connected') { lastServer = undefined; return; }
    const key = settingsKey(server);
    if (lastServer === key) return;
    lastServer = key;
    void confirmSavedBackups(connection, server);
    if (getCopySettings(server)?.enabled) void synchronizeCopy(connection, server);
  };
  connection.subscribe(connected);
  connection.onEvent(event => {
    if (event.type === 'storage.low') useToastStore.getState().addToast({ type: 'warning', title: getI18n().cloud.management.low });
    if (event.type === 'backup.autoFailed') useToastStore.getState().addToast({ type: 'error', title: getI18n().cloud.management.autoBackupFailed });
  });
  connected();
}
