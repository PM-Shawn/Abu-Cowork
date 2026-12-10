import { useEffect, useState, useSyncExternalStore, useTransition } from 'react';
import { events, methods } from '@abu/protocol';
import type { z } from 'zod';
import { Button } from '@/components/ds/button';
import { InlineMessage } from '@/components/ds/inline-message';
import { SettingGroup, SettingRow } from '@/components/ds/setting-row';
import { Switch } from '@/components/ds/switch';
import { TextField } from '@/components/ds/text-field';
import type { CloudConnection } from '@/core/cloud/connection';
import { backupCopyDate, configureAutomaticBackup, onBackupCopyChange, saveBackupToComputer } from '@/core/cloud/backupCopy';
import type { PairedServer } from '@/core/cloud/client';
import { format, useI18n } from '@/i18n';

type Settings = z.output<typeof methods['settings.get']['result']>;
type Usage = z.output<typeof methods['storage.usage']['result']>;
type Update = z.output<typeof methods['update.status']['result']>;

function displayBytes(bytes: number, locale: string) {
  const units = ['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte'];
  let amount = bytes;
  let unit = 0;
  while (amount >= 1000 && unit < units.length - 1) { amount /= 1000; unit++; }
  return new Intl.NumberFormat(locale, { style: 'unit', unit: units[unit], maximumFractionDigits: 1 }).format(amount);
}

export default function CloudManagement({ connection, server, revision }: {
  connection: CloudConnection; server: Pick<PairedServer, 'serverId' | 'deviceId'>; revision: number;
}) {
  const { t, locale } = useI18n();
  const m = t.cloud.management;
  const [settings, setSettings] = useState<Settings>();
  const [usage, setUsage] = useState<Usage>();
  const [titles, setTitles] = useState(new Map<string, string>());
  const [update, setUpdate] = useState<Update>();
  const [capacity, setCapacity] = useState('');
  const [low, setLow] = useState(false);
  const [password, setPassword] = useState('');
  const localBackup = useSyncExternalStore(onBackupCopyChange, () => backupCopyDate(server));
  const [busy, startTransition] = useTransition();
  const request = (action: () => Promise<void>) => {
    if (busy) return;
    startTransition(action);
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
      const [serverSettings, disk, conversations, status] = await Promise.all([
        connection.call('settings.get', {}), connection.call('storage.usage', {}),
        connection.call('conversations.list', {}), connection.call('update.status', {}),
      ]);
      if (!active) return;
      setSettings(serverSettings);
      setCapacity(String(serverSettings.concurrency));
      setUsage(disk);
      setTitles(new Map(conversations.items.map(item => [item.id, item.title])));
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
  const savePassword = async () => {
    const { createBackupKey } = await import('@/core/cloud/backupKey');
    const key = await createBackupKey(password);
    await connection.call('backup.setKey', { ...key, clientRequestId: crypto.randomUUID() });
    setPassword('');
  };
  const validCount = Number.isSafeInteger(Number(capacity)) && Number(capacity) >= 1;
  return (
    <>
      {low && <InlineMessage tone="warning">{m.low}</InlineMessage>}
      {usage && <SettingGroup title={m.storage}>
        {usage.conversations.map(item => {
          const title = titles.get(item.conversationId) ?? item.conversationId;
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
        {update && (update.state === 'available' || update.state === 'waitingForTasks' || update.state === 'rolledBack') && <SettingRow title={m.status[update.state]} description={update.error || update.toVersion}>
          {update.state === 'available' && <Button disabled={busy} onClick={() => void request(() => startUpdate('whenIdle'))}>{m.startUpdate}</Button>}
          {update.state === 'waitingForTasks' && <Button disabled={busy} onClick={() => void request(() => startUpdate('now'))}>{m.now}</Button>}
        </SettingRow>}
        {settings && <SettingRow title={m.autoUpdate} htmlFor="cloud-auto-update">
          <Switch id="cloud-auto-update" checked={settings.autoUpdate} disabled={busy} onCheckedChange={autoUpdate => void request(() => saveSettings({ autoUpdate }))} />
        </SettingRow>}
      </SettingGroup>
      <SettingGroup title={m.backups}>
        <SettingRow title={m.password} description={m.passwordHelp} htmlFor="cloud-backup-password">
          <form className="flex items-center gap-2" onSubmit={event => { event.preventDefault(); if (password) void request(savePassword); }}>
            <TextField id="cloud-backup-password" type="password" autoComplete="new-password" value={password} onChange={event => setPassword(event.target.value)} />
            <Button type="submit" size="sm" disabled={busy || !password}>{t.common.save}</Button>
          </form>
        </SettingRow>
        <div className="py-3"><Button size="sm" disabled={busy} onClick={() => request(() => saveBackupToComputer(connection, server.serverId, m.createBackup))}>{m.createBackup}</Button></div>
        {settings && <SettingRow title={m.autoBackup} htmlFor="cloud-auto-backup">
          <Switch id="cloud-auto-backup" checked={settings.autoBackup} disabled={busy} onCheckedChange={enabled => request(async () => {
            if (await configureAutomaticBackup(connection, server, enabled, m.autoBackup)) {
              setSettings(previous => previous && { ...previous, autoBackup: enabled });
            }
          })} />
        </SettingRow>}
        {localBackup !== undefined && <p className="py-3 text-ui text-label">{format(m.localBackup, {
          date: new Intl.DateTimeFormat(locale, { month: 'long', day: 'numeric' }).format(localBackup),
        })}</p>}
        <div className="py-3"><Button size="sm" disabled={busy} onClick={() => request(async () => {
          await connection.call('backup.undoRestore', { clientRequestId: crypto.randomUUID() });
        })}>{m.undoRestore}</Button></div>
      </SettingGroup>
    </>
  );
}
