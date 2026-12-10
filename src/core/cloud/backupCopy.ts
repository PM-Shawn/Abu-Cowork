import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex } from '@noble/hashes/utils';
import type { methods } from '@abu/protocol';
import { z } from 'zod';
import type { CloudClient, PairedServer } from '@/core/cloud/client';
import type { CloudConnection } from '@/core/cloud/connection';
import { invokeCloud } from '@/core/cloud/bridge';
import { open, save } from '@tauri-apps/plugin-dialog';
import { exists, lstat, readFile, remove } from '@tauri-apps/plugin-fs';
import { join } from '@tauri-apps/api/path';
import { writeFileAtomic } from '@/utils/atomicFs';
import { getI18n } from '@/i18n';
import { useToastStore } from '@/stores/toastStore';

type BackupItem = z.output<typeof methods['backup.list']['result']>['items'][number];
type BackupTransfer = z.output<typeof methods['backup.download']['result']>;
export type SavedBackupCopy = BackupItem & { name: string; pendingRemoval?: { name: string; sha256: string } };
type Computer = Pick<PairedServer, 'serverId' | 'deviceId'>;

interface BackupDirectory {
  create(file: BackupItem): Promise<{ name: string; destination: WritableStream<Uint8Array> }>;
  read(name: string): Promise<ReadableStream<Uint8Array> | undefined>;
  remove(name: string): Promise<void>;
}

export async function saveManualBackup(connection: Pick<CloudClient, 'call'>, file: {
  download(transfer: BackupTransfer): Promise<Uint8Array>;
  save(bytes: Uint8Array, record: Pick<BackupItem, 'id' | 'sha256'>): Promise<void>;
}): Promise<void> {
  const transfer = await connection.call('backup.create', { clientRequestId: crypto.randomUUID() });
  if (transfer.offset !== 0) throw new Error('Expected a complete backup transfer');
  const bytes = await file.download(transfer);
  if (bytes.length !== transfer.size || bytesToHex(sha256(bytes)) !== transfer.sha256.toLowerCase()) {
    throw new Error('Backup size or SHA-256 does not match');
  }
  await file.save(bytes, { id: transfer.id, sha256: transfer.sha256 });
}

export async function saveBackupToComputer(connection: Pick<CloudClient, 'call'>, serverId: string, title: string): Promise<void> {
  const path = await save({ title, defaultPath: 'Abu.abubackup', filters: [{ name: 'Abu', extensions: ['abubackup'] }] });
  if (!path) return;
  const mode = await exists(path) ? 'replace' : 'create';
  await saveManualBackup(connection, {
    download: ({ kind, transferId, offset }) => invokeCloud('bulk.download', { serverId, header: { kind, transferId, offset } }),
    async save(bytes, record) {
      localStorage.setItem('abu-backup-id-sha256:' + record.id, record.sha256);
      await writeFileAtomic(path, bytes, mode);
      localStorage.setItem('abu-backup-sha256:' + path, record.sha256);
    },
  });
}

type RestoreOffer = Extract<z.output<typeof methods['backup.restore']['result']>, { stage: 'prepare' }>;
type RestoreHeader = Omit<RestoreOffer, 'stage'>;

// The Electron host inspects the outer tar and uploads from the same open file.
export interface OpenRestoreArchive {
  size: number;
  format: unknown;
  encryptedIdentity: Uint8Array;
  read(): ReadableStream<Uint8Array>;
  upload(header: RestoreHeader): Promise<void>;
  close(): Promise<void>;
}

const restoreFormat = z.strictObject({
  version: z.literal(2), backupId: z.uuid(), createdAt: z.int().nonnegative(), serverId: z.string().min(1),
  originalSize: z.int().nonnegative(), entryCount: z.int().positive(),
}).refine(format => format.entryCount <= Math.floor(format.originalSize / 4096), 'Invalid backup entry count');

export async function uploadUnlockedBackup(
  connection: Pick<CloudClient, 'call'>,
  file: { size: number; originalSize: number; upload(header: RestoreHeader): Promise<void> },
  identity: string,
) {
  const offer = await connection.call('backup.restore', {
    clientRequestId: crypto.randomUUID(), stage: 'prepare', size: file.size, originalSize: file.originalSize,
  });
  if (offer.stage !== 'prepare' || offer.offset > file.size) throw new Error('Invalid restore transfer offer');
  await file.upload({ kind: offer.kind, transferId: offer.transferId, offset: offer.offset });
  const result = await connection.call('backup.restore', {
    clientRequestId: crypto.randomUUID(), stage: 'commit', transferId: offer.transferId, identity,
  });
  if (result.stage !== 'commit') throw new Error('Missing restore confirmation');
  return result;
}

async function restoreOpenedBackup(connection: Pick<CloudClient, 'call'>, file: OpenRestoreArchive, path: string, requestPassword: () => Promise<string | null>) {
  const { originalSize, backupId } = restoreFormat.parse(file.format);
  if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.encryptedIdentity.length === 0 || file.encryptedIdentity.length > 16_384) {
    throw new Error('Invalid backup metadata');
  }
  const byPath = localStorage.getItem('abu-backup-sha256:' + path)?.toLowerCase();
  const byId = localStorage.getItem('abu-backup-id-sha256:' + backupId)?.toLowerCase();
  if (byPath !== undefined && byId !== undefined && byPath !== byId) throw new Error('Backup archive SHA-256 mismatch');
  const digest = byPath ?? byId;
  if (digest !== undefined) await writeVerifiedBackup(file.read(), new WritableStream(), { size: file.size, sha256: digest });
  const password = await requestPassword();
  if (password === null) return null;
  const { unlockBackupIdentity } = await import('@/core/cloud/backupKey');
  const identity = await unlockBackupIdentity(file.encryptedIdentity, password);
  return uploadUnlockedBackup(connection, { size: file.size, originalSize, upload: header => file.upload(header) }, identity);
}

export async function restoreBackupFromComputer(
  connection: Pick<CloudClient, 'call'>,
  inspect: (path: string) => Promise<OpenRestoreArchive>,
  requestPassword: () => Promise<string | null>,
) {
  const path = await open({ title: getI18n().cloud.management.restore, multiple: false, filters: [{ name: 'Abu', extensions: ['abubackup'] }] });
  if (path === null) return null;
  const file = await inspect(path);
  try {
    return await restoreOpenedBackup(connection, file, path, requestPassword);
  } finally {
    await file.close();
  }
}

export function latestBackup(items: BackupItem[], previous?: Pick<BackupItem, 'createdAt'>) {
  let newest: BackupItem | undefined;
  for (const item of items) {
    if (item.createdAt > (newest?.createdAt ?? previous?.createdAt ?? -1)) newest = item;
  }
  return newest;
}

export async function writeVerifiedBackup(
  input: ReadableStream<Uint8Array>,
  destination: WritableStream<Uint8Array>,
  file: Pick<BackupItem, 'size' | 'sha256'>,
  progress?: (received: number) => void,
): Promise<void> {
  const hash = sha256.create();
  let received = 0;
  await input.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      received += chunk.byteLength;
      if (received > file.size) throw new Error('Backup exceeds its advertised size');
      hash.update(chunk);
      controller.enqueue(chunk);
      progress?.(received);
    },
    flush() {
      if (received !== file.size || bytesToHex(hash.digest()) !== file.sha256.toLowerCase()) {
        throw new Error('Backup size or SHA-256 does not match');
      }
    },
  })).pipeTo(destination);
}

export async function copyLatestBackup(
  connection: Pick<CloudClient, 'call'>,
  receive: (transfer: BackupTransfer) => Promise<ReadableStream<Uint8Array>>,
  directory: BackupDirectory,
  previous: SavedBackupCopy | undefined,
  record: (file: SavedBackupCopy) => void,
): Promise<void> {
  const finishRemoval = async ({ pendingRemoval, ...current }: SavedBackupCopy) => {
    if (!pendingRemoval) return;
    if (pendingRemoval.name !== current.name) {
      const old = await directory.read(pendingRemoval.name);
      if (old) {
        const hash = sha256.create();
        await old.pipeTo(new WritableStream({ write(chunk) { hash.update(chunk); } }));
        if (bytesToHex(hash.digest()) === pendingRemoval.sha256.toLowerCase()) await directory.remove(pendingRemoval.name);
      }
    }
    record(current);
  };
  if (previous?.pendingRemoval) await finishRemoval(previous);
  const { items } = await connection.call('backup.list', {});
  const latest = latestBackup(items, previous);
  if (!latest) return;
  const transfer = await connection.call('backup.download', { id: latest.id });
  if (transfer.id !== latest.id || transfer.size !== latest.size || transfer.sha256 !== latest.sha256 || transfer.createdAt !== latest.createdAt || transfer.offset !== 0) {
    throw new Error('Backup transfer does not match the selected backup');
  }
  const input = await receive(transfer);
  const file = await directory.create(latest);
  await writeVerifiedBackup(input, file.destination, latest);
  const current = { ...latest, name: file.name, ...(previous && {
    pendingRemoval: { name: previous.name, sha256: previous.sha256 },
  }) };
  record(current);
  await finishRemoval(current);
}

const fileName = z.string().regex(/^Abu-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.abubackup$/);
const owned = z.strictObject({ name: fileName, sha256: z.hash('sha256') });
const copySettings = z.strictObject({
  directory: z.string().min(1), enabled: z.boolean(),
  copy: owned.extend({ id: z.string().min(1), createdAt: z.int().nonnegative(), size: z.int().nonnegative(), pendingRemoval: owned.optional() }).optional(),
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

function computerDirectory(directory: string): BackupDirectory {
  return {
    async create(file) {
      const name = `Abu-${crypto.randomUUID()}.abubackup`;
      const path = await join(directory, name);
      let bytes: Uint8Array = new Uint8Array(0);
      let offset = 0;
      return { name, destination: new WritableStream({
        write(chunk: Uint8Array) {
          if (chunk.length === file.size) bytes = chunk;
          else {
            if (bytes.length === 0) bytes = new Uint8Array(file.size);
            bytes.set(chunk, offset);
          }
          offset += chunk.length;
        },
        async close() {
          localStorage.setItem('abu-backup-id-sha256:' + file.id, file.sha256);
          await writeFileAtomic(path, bytes, 'create');
          localStorage.setItem('abu-backup-sha256:' + path, file.sha256);
        },
      }) };
    },
    async read(name) {
      const path = await join(directory, fileName.parse(name));
      if (!await exists(path) || !(await lstat(path)).isFile) return;
      const bytes = await readFile(path);
      return new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } });
    },
    async remove(name) {
      const path = await join(directory, fileName.parse(name));
      await remove(path);
      localStorage.removeItem('abu-backup-sha256:' + path);
    },
  };
}

async function synchronizeCopy(connection: CloudConnection, server: Computer) {
  await navigator.locks.request(settingsKey(server), async () => {
    const settings = getCopySettings(server);
    const current = connection.getSnapshot().server;
    if (!settings?.enabled || !current || settingsKey(current) !== settingsKey(server)) return;
    await copyLatestBackup(connection, async ({ kind, transferId, offset, size }) => {
      const bytes = await invokeCloud<Uint8Array>('bulk.download', { serverId: server.serverId, header: { kind, transferId, offset } });
      if (bytes.byteLength !== size) throw new Error('Backup size does not match');
      return new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } });
    }, computerDirectory(settings.directory), settings.copy, copy => recordSettings(server, { ...settings, copy }));
  });
}

export async function configureAutomaticBackup(connection: CloudConnection, server: Computer, enabled: boolean, title: string): Promise<boolean> {
  const directory = enabled ? await open({ title, directory: true, multiple: false }) : null;
  if (enabled && !directory) return false;
  await navigator.locks.request(settingsKey(server), async () => {
    const previous = getCopySettings(server);
    const clientRequestId = crypto.randomUUID();
    await connection.call('backup.autoSet', enabled
      ? { enabled: true, copyToDeviceId: server.deviceId, clientRequestId }
      : { enabled: false, clientRequestId });
    if (directory) {
      recordSettings(server, { directory, enabled, ...(previous?.directory === directory && { copy: previous.copy }) });
    } else if (previous) recordSettings(server, { ...previous, enabled });
  });
  if (enabled) await synchronizeCopy(connection, server);
  return true;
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
    if (getCopySettings(server)?.enabled) void synchronizeCopy(connection, server);
  };
  connection.subscribe(connected);
  connection.onEvent(event => {
    if (event.type === 'storage.low') useToastStore.getState().addToast({ type: 'warning', title: getI18n().cloud.management.low });
  });
  connected();
}
