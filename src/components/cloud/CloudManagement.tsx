import { useEffect, useRef, useState, useSyncExternalStore, useTransition, type ReactNode, type RefObject } from 'react';
import { events, methods } from '@abu/protocol';
import type { z } from 'zod';
import { ErrorBoundary } from '@/components/common/ErrorBoundary';
import { Button, IconButton } from '@/components/ds/button';
import { useConfirm } from '@/components/ds/confirm-context';
import { Dialog } from '@/components/ds/dialog';
import { AppIcons } from '@/components/ds/icons';
import { InlineMessage } from '@/components/ds/inline-message';
import { SettingGroup, SettingRow } from '@/components/ds/setting-row';
import { Switch } from '@/components/ds/switch';
import { TextField } from '@/components/ds/text-field';
import type { CloudConnection } from '@/core/cloud/connection';
import { backupCopyDate, configureAutomaticBackup, onBackupCopyChange, restoreSelectedBackup, saveBackupToComputer } from '@/core/cloud/backupCopy';
import type { PairedServer } from '@/core/cloud/client';
import { format, useI18n } from '@/i18n';

type Settings = z.output<typeof methods['settings.get']['result']>;
type Usage = z.output<typeof methods['storage.usage']['result']>;
type Update = z.output<typeof methods['update.status']['result']>;

function shownUpdate(update: Update): update is Update & { state: 'available' | 'waitingForTasks' | 'rolledBack' } {
  return update.state === 'available' || update.state === 'waitingForTasks' || update.state === 'rolledBack';
}

function displayBytes(bytes: number, locale: string) {
  const units = ['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte'];
  let amount = bytes;
  let unit = 0;
  while (amount >= 1000 && unit < units.length - 1) { amount /= 1000; unit++; }
  return new Intl.NumberFormat(locale, { style: 'unit', unit: units[unit], maximumFractionDigits: 1 }).format(amount);
}

interface ManagementProps {
  connection: CloudConnection; server: Pick<PairedServer, 'serverId' | 'deviceId'>; revision: number;
  restoreFocus?: RefObject<HTMLButtonElement | null>;
}

export default function CloudManagement({ connected = true, ...props }: ManagementProps & { connected?: boolean }) {
  const { t } = useI18n();
  const [restore, setRestore] = useState<{ message: string }>();
  // The file may finish closing after a reconnect and the start of another restore.
  const beginRestore = () => {
    const attempt = { message: '' };
    setRestore(attempt);
    return (message: string) => setRestore(current => current === attempt ? { message } : current);
  };
  const notice = restore?.message ? (
    <InlineMessage tone="danger" action={
      <IconButton size="sm" icon={AppIcons.close} label={t.common.close} onClick={() => {
        props.restoreFocus?.current?.focus();
        setRestore(undefined);
      }} />
    }>
      {restore.message}
    </InlineMessage>
  ) : null;
  // Connected, the notice sits in the backup group beside 「从备份恢复」; offline, that group is gone and it stands alone.
  return connected
    ? <ErrorBoundary><ConnectedManagement {...props} beginRestore={beginRestore} restoreNotice={notice} /></ErrorBoundary>
    : notice;
}

function ConnectedManagement({ connection, server, revision, restoreFocus, beginRestore, restoreNotice }: ManagementProps & {
  beginRestore: () => (message: string) => void; restoreNotice: ReactNode;
}) {
  const { t, locale } = useI18n();
  const m = t.cloud.management;
  const confirm = useConfirm();
  const [settings, setSettings] = useState<Settings>();
  const [usage, setUsage] = useState<Usage>();
  const [update, setUpdate] = useState<Update>();
  const [capacity, setCapacity] = useState('');
  const [low, setLow] = useState(false);
  const [password, setPassword] = useState('');
  const [prompt, setPrompt] = useState<'create' | 'current' | 'restore'>();
  const [answer, setAnswer] = useState('');
  const [failure, setFailure] = useState('');
  const resolvePrompt = useRef<(value: string | null) => void>(undefined);
  const [working, setWorking] = useState(false);
  const localBackup = useSyncExternalStore(onBackupCopyChange, () => backupCopyDate(server));
  const [loading, startTransition] = useTransition();
  const busy = working || loading;
  const request = async (action: (onIdentityCheck: (active: boolean) => void) => Promise<void>, kind?: 'restore') => {
    if (busy) return;
    const reportFailure = kind === 'restore' ? beginRestore() : setFailure;
    setWorking(true);
    setFailure('');
    let checkingIdentity = false;
    try {
      await action(active => { checkingIdentity = active; }).then(undefined, (error: Error) => {
        // age and its stream reader can include fragments of identity.age in their diagnostics.
        const wrongPassword = "no identity matched any of the file's recipients";
        const reason = checkingIdentity && error.message !== wrongPassword ? 'Backup decryption failed' : error.message;
        const reasons = new Map([
          [wrongPassword, m.wrongPassword],
          ['Invalid backup archive', m.invalidBackup],
          ['Backup archive SHA-256 mismatch', m.backupChecksumFailed],
          ['digestMismatch', m.backupChecksumFailed],
          ['Unsupported database schema version', m.backupDatabaseTooNew],
          ['Database integrity_check failed', m.backupDatabaseInvalid],
          ['Backup decryption failed', m.backupDecryptionFailed],
          ['服务器剩余空间不足', m.backupSpaceInsufficient],
          ['备份或恢复正在进行', m.backupBusy],
        ]);
        reportFailure(reasons.get(reason) ?? reason);
      });
    } finally { setWorking(false); }
  };
  useEffect(() => () => resolvePrompt.current?.(null), [connection, server.serverId]);
  const askPassword = (kind: NonNullable<typeof prompt>) => new Promise<string | null>(resolve => {
    resolvePrompt.current = resolve;
    setAnswer('');
    setPrompt(kind);
  });
  const finishPrompt = (value: string | null) => {
    resolvePrompt.current?.(value);
    resolvePrompt.current = undefined;
    setPrompt(undefined);
    setAnswer('');
  };

  useEffect(() => {
    let active = true;
    let eventUpdate = false;
    const unsubscribe = connection.onEvent(event => {
      if (event.type === 'update.status') {
        eventUpdate = true;
        setUpdate(events['update.status'].parse(event.payload));
      }
      if (event.type === 'storage.low') setLow(true);
    });
    startTransition(async () => {
      const [serverSettings, disk, status] = await Promise.all([
        connection.call('settings.get', {}), connection.call('storage.usage', {}),
        connection.call('update.status', {}),
      ]);
      if (!active) return;
      setSettings(serverSettings);
      setCapacity(String(serverSettings.concurrency));
      setUsage(disk);
      if (!eventUpdate) setUpdate(status);
    });
    return () => { active = false; unsubscribe(); };
  }, [connection, revision]);

  const saveSettings = async (changes: Partial<Settings>) => {
    const value = await connection.call('settings.patch', { ...changes, clientRequestId: crypto.randomUUID() });
    setSettings(value);
    setCapacity(String(value.concurrency));
  };
  const startUpdate = async (mode: 'now' | 'whenIdle') => {
    setUpdate(await connection.call('update.start', { mode, clientRequestId: crypto.randomUUID() }));
  };
  const savePassword = async (value: string) => {
    const { setComputerBackupPassword } = await import('@/core/cloud/backupKey');
    const saved = await setComputerBackupPassword(connection, value, () => askPassword('current'));
    if (saved) {
      setPassword('');
      setSettings(previous => previous && { ...previous, backupKeySet: true });
    }
    return saved;
  };
  const ensureKey = async () => {
    if (settings?.backupKeySet) return true;
    const value = await askPassword('create');
    return value !== null && savePassword(value);
  };
  const validCount = Number.isSafeInteger(Number(capacity)) && Number(capacity) >= 1;
  return (
    <>
      {low && <InlineMessage tone="warning">{m.low}</InlineMessage>}
      {usage && <SettingGroup title={m.storage}>
        {usage.conversations.map(item => {
          const title = item.title || item.conversationId;
          return <SettingRow key={item.conversationId} title={title}>{displayBytes(item.bytes, locale)}</SettingRow>;
        })}
        <SettingRow title={m.folders}>{displayBytes(usage.cloudFolders, locale)}</SettingRow>
        <SettingRow title={m.backups}>{displayBytes(usage.backups, locale)}</SettingRow>
        <SettingRow title={m.available}>{displayBytes(usage.freeBytes, locale)}</SettingRow>
      </SettingGroup>}
      {settings && <SettingGroup>
        <SettingRow title={m.concurrency} htmlFor="cloud-concurrency">
          <form className="flex items-center gap-2" onSubmit={event => {
            event.preventDefault();
            if (validCount) void request(() => saveSettings({ concurrency: Number(capacity) }));
          }}>
            <TextField id="cloud-concurrency" type="number" min={1} step={1} value={capacity} className="w-20" onChange={event => setCapacity(event.target.value)} />
            <Button type="submit" size="sm" disabled={busy || !validCount || Number(capacity) === settings.concurrency}>{t.common.save}</Button>
          </form>
        </SettingRow>
      </SettingGroup>}
      <SettingGroup>
        {update && (shownUpdate(update) || update.stale) && <SettingRow title={shownUpdate(update) ? m.status[update.state] : m.stale} description={[
          update.state === 'rolledBack' ? update.toVersion : update.error ? m.updateErrors[update.error] : update.toVersion,
          shownUpdate(update) && update.stale ? m.stale : undefined,
        ].filter(Boolean).join(' ')}>
          {update.state === 'available' && <Button disabled={busy} onClick={() => void request(() => startUpdate('whenIdle'))}>{m.startUpdate}</Button>}
          {update.state === 'waitingForTasks' && <Button disabled={busy} onClick={() => void request(() => startUpdate('now'))}>{m.now}</Button>}
        </SettingRow>}
        {settings && <SettingRow title={m.autoUpdate} htmlFor="cloud-auto-update">
          <Switch id="cloud-auto-update" checked={settings.autoUpdate} disabled={busy} onCheckedChange={autoUpdate => void request(() => saveSettings({ autoUpdate }))} />
        </SettingRow>}
      </SettingGroup>
      <SettingGroup title={m.backups}>
        <SettingRow title={m.password} description={m.passwordHelp} htmlFor="cloud-backup-password">
          <form className="flex items-center gap-2" onSubmit={event => { event.preventDefault(); void request(async () => { await savePassword(password); }); }}>
            <TextField id="cloud-backup-password" type="password" autoComplete="new-password" value={password} onChange={event => setPassword(event.target.value)} />
            <Button type="submit" size="sm" disabled={busy || Array.from(password).length < 12}>{t.common.save}</Button>
          </form>
        </SettingRow>
        {failure && <InlineMessage tone="danger">{failure}</InlineMessage>}
        {restoreNotice}
        <div className="py-3"><Button size="sm" disabled={busy || !settings} onClick={() => request(async () => {
          if (await ensureKey()) await saveBackupToComputer(connection, server.serverId, m.createBackup);
        })}>{m.createBackup}</Button></div>
        {settings && <SettingRow title={m.autoBackup} htmlFor="cloud-auto-backup">
          <Switch id="cloud-auto-backup" checked={settings.autoBackup} disabled={busy} onCheckedChange={enabled => request(async () => {
            if (enabled && !await ensureKey()) return;
            if (await configureAutomaticBackup(connection, server, enabled, m.autoBackup)) {
              setSettings(previous => previous && { ...previous, autoBackup: enabled });
            }
          })} />
        </SettingRow>}
        {localBackup !== undefined && <p className="py-3 text-ui text-label">{format(m.localBackup, {
          date: new Intl.DateTimeFormat(locale, { month: 'long', day: 'numeric' }).format(localBackup),
        })}</p>}
        <div className="flex gap-2 py-3"><Button ref={restoreFocus} size="sm" disabled={busy} onClick={() => request(async onIdentityCheck => {
          await restoreSelectedBackup(connection, server.serverId, () => askPassword('restore'), onIdentityCheck);
        }, 'restore')}>{m.restore}</Button>{settings?.undoRestoreAt !== undefined && <Button size="sm" disabled={busy} onClick={() => request(async () => {
          const date = new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeStyle: 'short' }).format(settings.undoRestoreAt);
          if (!await confirm({ title: m.undoRestoreTitle, message: format(m.undoRestoreMessage, { date }), confirmLabel: m.undoRestore })) return;
          await connection.call('backup.undoRestore', { clientRequestId: crypto.randomUUID() });
        })}>{m.undoRestore}</Button>}</div>
      </SettingGroup>
      <Dialog title={prompt === 'current' ? m.currentPassword : m.password} open={prompt !== undefined}
        description={prompt === 'create' ? m.passwordHelp : undefined} onOpenChange={value => { if (!value) finishPrompt(null); }}>
        <form className="flex items-center gap-2" onSubmit={event => { event.preventDefault(); finishPrompt(answer); }}>
          <TextField type="password" aria-label={m.password} autoComplete={prompt === 'create' ? 'new-password' : 'current-password'}
            value={answer} onChange={event => setAnswer(event.target.value)} />
          <Button type="submit" disabled={Array.from(answer).length < (prompt === 'create' ? 12 : 1)}>{prompt === 'restore' ? m.restore : t.common.save}</Button>
        </form>
      </Dialog>
    </>
  );
}
