/**
 * Management notices told on this computer once per occurrence, when the computer connects to
 * the server: an update that failed and went back to the previous version (also as the event
 * arrives), and a backup password or automatic backup computer changed on another computer. Each
 * counts as told once its notice is on screen.
 */
import { events, type methods } from '@abu/protocol';
import { z } from 'zod';
import { format, getI18n, getLocale } from '@/i18n';
import { useToastStore } from '@/stores/toastStore';
import { isConnectionLoss } from './bridge';
import type { PairedServer } from './client';
import type { CloudConnection } from './connection';
import { lineOf, sameLine, type DataLine } from './dataLine';

type UpdateStatus = z.output<typeof methods['update.status']['result']>;
type BackupChange = z.output<typeof methods['backup.changes.list']['result']>['items'][number];
type Computer = Pick<PairedServer, 'serverId' | 'deviceId'>;

/**
 * The latest rollback this computer told the person of, or that came before it paired, by its
 * `seq`: a rollback numbered no higher is not told, whatever the server's clock said.
 */
const rollbackKey = ({ serverId, deviceId }: Computer) => 'abu-cloud-rollback-told:' + JSON.stringify([serverId, deviceId]);
const toldThrough = (key: string) => Number(localStorage.getItem(key) ?? -1);
const tellRollbackThrough = (key: string, seq: number) => localStorage.setItem(key, String(Math.max(toldThrough(key), seq)));

/** The backup setting changes shown on screen whose mark as told may not have reached the server. */
const changesKey = ({ serverId, deviceId }: Computer) => 'abu-cloud-backup-changes-shown:' + JSON.stringify([serverId, deviceId]);
const shownIds = z.array(z.int().nonnegative());
const readShown = (key: string) => new Set(shownIds.parse(JSON.parse(localStorage.getItem(key) ?? '[]')));
const saveShown = (key: string, shown: Set<number>) => localStorage.setItem(key, JSON.stringify([...shown]));

/** A lost connection leaves the notice to the next connection. */
function unlessConnectionLost(error: unknown): void {
  if (!isConnectionLoss(error)) throw error;
}

/** The connection still reaches the server data of `line` as this computer. */
function connectedTo(connection: CloudConnection, line: DataLine): boolean {
  const current = lineOf(connection.getSnapshot());
  return connection.getSnapshot().status === 'connected' && current !== null && sameLine(current, line);
}

const tellingRollback = new Set<string>();

/** The latest rollback comes with every status, so one found after a newer release is still told. */
async function tellRollback(connection: CloudConnection, line: DataLine, { lastRollback }: UpdateStatus): Promise<void> {
  if (!lastRollback) return;
  const key = rollbackKey(line);
  if (lastRollback.seq <= toldThrough(key) || tellingRollback.has(key)) return;
  tellingRollback.add(key);
  try {
    const self = (await connection.listDevices(line)).find(device => device.deviceId === line.deviceId);
    if (!self) return;
    // A computer paired after the rollback did not live through it.
    tellRollbackThrough(key, self.rollbackAtPairing);
    if (lastRollback.seq <= self.rollbackAtPairing) return;
    // The server goes back only when the new version did not report itself started. Told once
    // its notice is on screen, so it stays until the person closes it; each rollback its own notice.
    useToastStore.getState().addToast({
      type: 'warning', title: getI18n().cloud.management.updateErrors.healthCheckFailed, duration: 0,
      dedupeKey: 'update-rollback:' + lastRollback.seq, onShown: () => tellRollbackThrough(key, lastRollback.seq),
    });
  } finally {
    tellingRollback.delete(key);
  }
}

function backupChangeText(change: BackupChange): { title: string; message: string } {
  const m = getI18n().cloud.management;
  return {
    title: format(change.kind === 'passphrase' ? m.passwordChangedElsewhere : m.autoBackupMovedElsewhere, { device: change.deviceName }),
    message: format(m.changedAt, {
      time: new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(change.changedAt),
    }),
  };
}

/**
 * Marks as told on the server the changes of `items` up to the first one not shown on screen
 * yet. Without the connection to the data of `line` the next connection marks them.
 */
async function markShownChanges(connection: CloudConnection, line: DataLine, items: readonly BackupChange[]): Promise<void> {
  const shown = readShown(changesKey(line));
  let through: number | undefined;
  for (const change of items) {
    if (!shown.has(change.id)) break;
    through = change.id;
  }
  if (through === undefined || !connectedTo(connection, line)) return;
  await connection.on(line).call('backup.changes.seen', { through, clientRequestId: crypto.randomUUID() });
}

const tellingChanges = new Set<CloudConnection>();

/**
 * Tells each backup setting change made on another computer once: its notice stays until the
 * person closes it, and the change is marked as told on the server once its notice and those of
 * the earlier changes were on screen. A change shown before whose mark did not reach the server
 * is marked again, not shown again.
 */
async function tellBackupChanges(connection: CloudConnection, line: DataLine): Promise<void> {
  if (tellingChanges.has(connection)) return;
  tellingChanges.add(connection);
  try {
    const { items } = await connection.on(line).call('backup.changes.list', {});
    const key = changesKey(line);
    // A change the server no longer lists was marked as told there.
    const listed = new Set(items.map(change => change.id));
    const shown = new Set([...readShown(key)].filter(id => listed.has(id)));
    saveShown(key, shown);
    // The newest notice is on top and the list holds a few: the earliest changes are added last,
    // so they are the ones on screen first.
    for (const change of items.filter(item => !shown.has(item.id)).reverse()) {
      // Each change its own notice, also when two say the same words.
      useToastStore.getState().addToast({
        type: 'info', ...backupChangeText(change), duration: 0, dedupeKey: 'backup-change:' + change.id,
        onShown: () => {
          saveShown(key, readShown(key).add(change.id));
          void markShownChanges(connection, line, items).then(undefined, unlessConnectionLost);
        },
      });
    }
    // The changes shown on an earlier connection are marked now.
    await markShownChanges(connection, line, items);
  } finally {
    tellingChanges.delete(connection);
  }
}

const observed = new WeakSet<CloudConnection>();

export function observeManagementNotices(connection: CloudConnection): void {
  if (observed.has(connection)) return;
  observed.add(connection);
  let connectedKey: string | undefined;
  const connected = () => {
    const snapshot = connection.getSnapshot();
    const line = lineOf(snapshot);
    if (!line || snapshot.status !== 'connected') { connectedKey = undefined; return; }
    const key = JSON.stringify([line.serverId, line.deviceId, line.dataEpoch]);
    if (connectedKey === key) return;
    connectedKey = key;
    void connection.on(line).call('update.status', {}).then(status => tellRollback(connection, line, status)).then(undefined, unlessConnectionLost);
    void tellBackupChanges(connection, line).then(undefined, unlessConnectionLost);
  };
  connection.subscribe(connected);
  connection.onEvent(event => {
    const line = lineOf(connection.getSnapshot());
    if (event.type !== 'update.status' || !line) return;
    void tellRollback(connection, line,events['update.status'].parse(event.payload)).then(undefined, unlessConnectionLost);
  });
  connected();
}
