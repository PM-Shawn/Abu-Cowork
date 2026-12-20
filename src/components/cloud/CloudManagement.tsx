import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, useTransition, type ReactNode, type RefObject } from 'react';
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
import { Tag } from '@/components/ds/tag';
import SecretField from '@/components/settings/SecretField';
import { useToastStore } from '@/stores/toastStore';
import { lastReadings, rememberReadings } from './cloudSettingsReadings';
import { TextField } from '@/components/ds/text-field';
import type { CloudConnection } from '@/core/cloud/connection';
import { backupCopyDate, configureAutomaticBackup, onBackupCopyChange, restoreSelectedBackup, saveBackupToComputer } from '@/core/cloud/backupCopy';
import type { PairedServer } from '@/core/cloud/client';
import { useRowFocus } from '@/components/common/useRowFocus';
import { NO_CONVERSATION_ROW_FOCUS } from '@/components/sidebar/conversationRowFocus';
import { useDeleteConversation } from '@/components/sidebar/useDeleteConversation';
import { serverConversationInCloud } from '@/core/cloud/conversationDeletion';
import { useHandoffStore } from '@/core/cloud/handoffStore';
import { format, useI18n } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';

/** The attribute of a conversation's row in 占用空间, with the server's id of the conversation. */
const STORAGE_ROW = 'data-storage-conversation';

type Settings = z.output<typeof methods['settings.get']['result']>;
type Usage = z.output<typeof methods['storage.usage']['result']>;
type Update = z.output<typeof methods['update.status']['result']>;
type BackupAction = 'password' | 'manual' | 'automatic' | 'restore';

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
  return <ErrorBoundary key={String(connected)}>
    <ManagementSections {...props} connected={connected} beginRestore={beginRestore} restoreNotice={notice} />
  </ErrorBoundary>;
}

function ManagementSections({ connection, server, connected, revision, restoreFocus, beginRestore, restoreNotice }: ManagementProps & {
  connected: boolean;
  beginRestore: () => (message: string) => void; restoreNotice: ReactNode;
}) {
  const { t, locale } = useI18n();
  const m = t.cloud.management;
  const confirm = useConfirm();
  const cached = connected ? undefined : lastReadings(server);
  const [settings, setSettings] = useState<Settings | undefined>(cached?.settings);
  const [usage, setUsage] = useState<Usage | undefined>(cached?.usage);
  const [update, setUpdate] = useState<Update | undefined>(cached?.update);
  const [capacity, setCapacity] = useState(settings ? String(settings.concurrency) : '');
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(false), 2000);
    return () => clearTimeout(timer);
  }, [saved]);
  useEffect(() => {
    if (!connected) return;
    if (settings) rememberReadings(server, { settings });
    if (usage) rememberReadings(server, { usage });
    if (update) rememberReadings(server, { update });
  }, [connected, server, settings, usage, update]);
  const [low, setLow] = useState(false);
  const [password, setPassword] = useState('');
  const [prompt, setPrompt] = useState<'create' | 'current' | 'restore'>();
  const [answer, setAnswer] = useState('');
  const promptFormId = useId();
  const promptFieldId = useId();
  const passwordLabels = { show: m.showPassword, hide: m.hidePassword };
  const passwordLength = Array.from(password).length;
  const answerLength = Array.from(answer).length;
  const validAnswer = answerLength >= (prompt === 'create' ? 12 : 1);
  const remaining = (length: number) => length > 0 && length < 12 && (
    <p role="status" className="mt-1 text-caption text-label-secondary">{format(m.passwordRemaining, { count: 12 - length })}</p>
  );
  const [failure, setFailure] = useState('');
  const resolvePrompt = useRef<(value: string | null) => void>(undefined);
  const requesting = useRef(false);
  const [working, setWorking] = useState<BackupAction | 'other'>();
  const localBackup = useSyncExternalStore(onBackupCopyChange, () => backupCopyDate(server));
  const [loading, startTransition] = useTransition();
  const busy = !connected || working !== undefined || loading;
  const backupControl = (kind: BackupAction, unavailable = false) => ({
    busy: working === kind,
    disabled: working !== kind && (busy || unavailable),
  });
  // Where each conversation is now: the server's list, and what this computer has done since it was read.
  const cloudTasks = useCloudTaskStore();
  const updatedAt = (id: string) => {
    const conversation = cloudTasks.conversations[id];
    return conversation?.serverId === server.serverId ? conversation.updatedAt : 0;
  };
  const handoff = useHandoffStore();
  const index = useChatStore(state => state.conversationIndex);
  const inCloud = (conversationId: string) => serverConversationInCloud(conversationId, {
    snapshot: { status: 'connected', server }, index, handoff, cloudTasks,
  });
  const inCloudNow = useRef(inCloud);
  useEffect(() => { inCloudNow.current = inCloud; });
  const deletion = useDeleteConversation(NO_CONVERSATION_ROW_FOCUS, false);
  const { root: storageRoot, note: noteStorageRow } = useRowFocus(STORAGE_ROW);
  const [deleting, setDeleting] = useState<string>();
  const deletingRef = useRef(false);
  const usageRef = useRef(usage);
  const shown = useRef(true);
  useEffect(() => { usageRef.current = usage; });
  useEffect(() => {
    shown.current = true;
    return () => { shown.current = false; };
  }, []);
  const request = async (action: (onIdentityCheck: (active: boolean) => void) => Promise<void>, kind: BackupAction | 'other' = 'other') => {
    if (busy || requesting.current) return;
    requesting.current = true;
    try {
      const reportFailure = kind === 'restore' ? beginRestore() : setFailure;
      setWorking(kind);
      setFailure('');
      let checkingIdentity = false;
      await action(active => { checkingIdentity = active; }).then(undefined, (error: Error) => {
        if (kind !== 'other' && (error instanceof DOMException || error.message === 'Backup key worker failed')) {
          reportFailure(t.errorBoundary.appError);
          return;
        }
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
    } finally {
      requesting.current = false;
      setWorking(undefined);
    }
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

  // Reads the space again. Reads can overlap (a delete, a `storage.changed` event): only the
  // answer to the newest one is shown.
  const usageRead = useRef(0);
  const readUsage = useCallback(() => {
    const read = ++usageRead.current;
    startTransition(async () => {
      const disk = await connection.call('storage.usage', {});
      if (shown.current && usageRead.current === read) setUsage(disk);
    });
  }, [connection]);
  useEffect(() => {
    if (!connected) return;
    let active = true;
    let eventUpdate = false;
    const firstRead = ++usageRead.current;
    const unsubscribe = connection.onEvent(event => {
      if (event.type === 'update.status') {
        eventUpdate = true;
        setUpdate(events['update.status'].parse(event.payload));
      }
      if (event.type === 'storage.low') setLow(true);
      // The server removed the files of a deleted conversation: the list and the free space changed.
      if (event.type === 'storage.changed') readUsage();
    });
    startTransition(async () => {
      const [serverSettings, disk, status] = await Promise.all([
        connection.call('settings.get', {}), connection.call('storage.usage', {}),
        connection.call('update.status', {}),
      ]);
      if (!active) return;
      setSettings(serverSettings);
      setCapacity(String(serverSettings.concurrency));
      useCloudTaskStore.setState({ concurrency: { serverId: server.serverId, revision, limit: serverSettings.concurrency } });
      if (usageRead.current === firstRead) setUsage(disk);
      if (!eventUpdate) setUpdate(status);
    });
    return () => { active = false; unsubscribe(); };
  }, [connected, connection, revision, readUsage, server.serverId]);

  const saveSettings = async (changes: Partial<Settings>) => {
    const value = await connection.call('settings.patch', { ...changes, clientRequestId: crypto.randomUUID() });
    setSettings(value);
    setCapacity(String(value.concurrency));
    if (changes.concurrency !== undefined) setSaved(true);
    useCloudTaskStore.setState({ concurrency: { serverId: server.serverId, revision, limit: value.concurrency } });
  };
  const startUpdate = async (mode: 'now' | 'whenIdle') => {
    setUpdate(await connection.call('update.start', { mode, clientRequestId: crypto.randomUUID() }));
  };
  const savePassword = async (value: string) => {
    const { setComputerBackupPassword } = await import('@/core/cloud/backupKey');
    const saved = await setComputerBackupPassword(connection, value, () => askPassword('current'));
    if (saved) {
      setPassword('');
      useToastStore.getState().addToast({ type: 'success', title: m.passwordSaved });
      setSettings(previous => previous && { ...previous, backupKeySet: true });
    }
    return saved;
  };
  const ensureKey = async () => {
    if (settings?.backupKeySet) return true;
    const value = await askPassword('create');
    return value !== null && savePassword(value);
  };
  // One delete at a time. The hook asks, by the conversation's name, and the answer acts only on a
  // conversation the list still shows and that is still in the cloud. The list and the free space
  // are read again afterwards: the server answers once it has tried to remove the files, and lists
  // a conversation whose files it still holds.
  const deleteConversation = async (conversationId: string, name: string) => {
    if (deletingRef.current) return;
    deletingRef.current = true;
    setDeleting(conversationId);
    try {
      const stillShown = () => shown.current && usageRef.current?.conversations.some(item => item.conversationId === conversationId) === true
        && inCloudNow.current(conversationId);
      if (!await deletion.ofCloud(conversationId, name, stillShown) || !shown.current) return;
      noteStorageRow(conversationId);
      setUsage(previous => previous && { ...previous, conversations: previous.conversations.filter(item => item.conversationId !== conversationId) });
      readUsage();
    } finally {
      deletingRef.current = false;
      setDeleting(undefined);
    }
  };
  const validCount = Number.isSafeInteger(Number(capacity)) && Number(capacity) >= 1;
  return (
    <>
      {low && <InlineMessage tone="warning">{m.low}</InlineMessage>}
      {/* One box for the row focus: once the last delete button has gone, the focus goes on to the field below. */}
      {(usage || settings) && <div ref={storageRoot} className="space-y-6">
      {usage && <SettingGroup title={m.storage}>
        {usage.conversations.slice().sort((a, b) => updatedAt(b.conversationId) - updatedAt(a.conversationId)).map(item => {
          const title = item.title || item.conversationId;
          return <div key={item.conversationId} {...{ [STORAGE_ROW]: item.conversationId }}>
            <SettingRow title={title}>
              <span className="flex items-center gap-3">
                {displayBytes(item.bytes, locale)}
                {/* Only a conversation that is in the cloud now is deleted from here: one on a computer is that computer's. */}
                {connected && inCloud(item.conversationId) && <Button size="sm" variant="secondary"
                  aria-label={format(m.deleteConversation, { name: title })} busy={deleting === item.conversationId}
                  onClick={() => void deleteConversation(item.conversationId, title)}>{t.common.delete}</Button>}
              </span>
            </SettingRow>
          </div>;
        })}
        <SettingRow title={m.folders}>{displayBytes(usage.cloudFolders, locale)}</SettingRow>
        <SettingRow title={m.backups}>{displayBytes(usage.backups, locale)}</SettingRow>
        <SettingRow title={m.available}>{displayBytes(usage.freeBytes, locale)}</SettingRow>
      </SettingGroup>}
      {settings && <SettingGroup>
        <SettingRow title={m.concurrency} description={m.concurrencyHelp} htmlFor="cloud-concurrency">
          <form className="flex items-center gap-2" onSubmit={event => {
            event.preventDefault();
            if (validCount) void request(() => saveSettings({ concurrency: Number(capacity) }));
          }}>
            <TextField id="cloud-concurrency" type="number" min={1} step={1} value={capacity} disabled={busy}
              className="w-20" onChange={event => { setCapacity(event.target.value); setSaved(false); }} />
            <Button type="submit" size="sm" variant="secondary" icon={saved ? AppIcons.done : undefined}
              disabled={busy || !validCount || Number(capacity) === settings.concurrency}>{saved ? m.concurrencySaved : t.common.save}</Button>
          </form>
        </SettingRow>
      </SettingGroup>}
      </div>}
      {(settings || update && (shownUpdate(update) || update.stale)) && <SettingGroup>
        {update && (shownUpdate(update) || update.stale) && <SettingRow title={shownUpdate(update) ? m.status[update.state] : m.stale} description={[
          update.state === 'rolledBack' ? update.toVersion : update.error ? m.updateErrors[update.error] : update.toVersion,
          shownUpdate(update) && update.stale ? m.stale : undefined,
        ].filter(Boolean).join(' ')}>
          {update.state === 'available' && <Button size="sm" variant="secondary" disabled={busy} onClick={() => void request(() => startUpdate('whenIdle'))}>{m.startUpdate}</Button>}
          {update.state === 'waitingForTasks' && <Button size="sm" variant="secondary" disabled={busy} onClick={() => void request(() => startUpdate('now'))}>{m.now}</Button>}
        </SettingRow>}
        {settings && <SettingRow title={m.autoUpdate} htmlFor="cloud-auto-update">
          <Switch id="cloud-auto-update" checked={settings.autoUpdate} disabled={busy} onCheckedChange={autoUpdate => void request(() => saveSettings({ autoUpdate }))} />
        </SettingRow>}
      </SettingGroup>}
      {(connected || settings || localBackup !== undefined || restoreNotice) && <SettingGroup title={m.backups}>
        <SettingRow title={<span className="inline-flex items-center gap-2">
          <label htmlFor="cloud-backup-password">{m.password}</label>
          {settings?.backupKeySet && <Tag tone="success">{m.passwordSet}</Tag>}
        </span>} description={m.passwordHelp}>
          <form onSubmit={event => {
            event.preventDefault();
            if (passwordLength >= 12) void request(async () => { await savePassword(password); }, 'password');
          }}>
            <div className="flex items-center gap-2">
              <SecretField key={String(password.length > 0 && working !== undefined)} id="cloud-backup-password" autoComplete="new-password"
                labels={passwordLabels} value={password} onChange={setPassword} disabled={busy} />
              <Button type="submit" size="sm" variant="secondary" {...backupControl('password', passwordLength < 12)}>
                {settings?.backupKeySet ? m.changePassword : t.common.save}
              </Button>
            </div>
            {remaining(passwordLength)}
          </form>
        </SettingRow>
        {failure && <InlineMessage tone="danger">{failure}</InlineMessage>}
        {restoreNotice}
        <div className="py-3"><Button size="sm" {...backupControl('manual', !settings)} onClick={() => request(async () => {
          if (await ensureKey()) await saveBackupToComputer(connection, server, m.createBackup);
        }, 'manual')}>{m.createBackup}</Button></div>
        {settings && <SettingRow title={m.autoBackup} htmlFor="cloud-auto-backup">
          <Switch id="cloud-auto-backup" checked={settings.autoBackup} {...backupControl('automatic')} onCheckedChange={enabled => request(async () => {
            if (enabled && !await ensureKey()) return;
            if (await configureAutomaticBackup(connection, server, enabled, m.autoBackup)) {
              setSettings(previous => previous && { ...previous, autoBackup: enabled });
            }
          }, 'automatic')} />
        </SettingRow>}
        {localBackup !== undefined && <p className="py-3 text-ui text-label">{format(m.localBackup, {
          date: new Intl.DateTimeFormat(locale, { month: 'long', day: 'numeric' }).format(localBackup),
        })}</p>}
        <div className="flex gap-2 py-3"><Button ref={connected ? restoreFocus : undefined} size="sm" {...backupControl('restore')} onClick={() => request(async onIdentityCheck => {
          await restoreSelectedBackup(connection, server.serverId, () => askPassword('restore'), onIdentityCheck);
        }, 'restore')}>{m.restore}</Button>{settings?.undoRestoreAt !== undefined && <Button size="sm" disabled={busy} onClick={() => request(async () => {
          const date = new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeStyle: 'short' }).format(settings.undoRestoreAt);
          if (!await confirm({ title: m.undoRestoreTitle, message: format(m.undoRestoreMessage, { date }), confirmLabel: m.undoRestore })) return;
          await connection.call('backup.undoRestore', { clientRequestId: crypto.randomUUID() });
        })}>{m.undoRestore}</Button>}</div>
      </SettingGroup>}
      <Dialog title={prompt === 'current' ? m.currentPassword : m.password} open={prompt !== undefined} size="sm" dirty={answer.length > 0}
        description={prompt === 'create' ? m.passwordHelp : undefined} onOpenChange={value => { if (!value) finishPrompt(null); }}
        footer={<>
          <Button variant="secondary" onClick={() => finishPrompt(null)}>{t.common.cancel}</Button>
          <Button variant="primary" type="submit" form={promptFormId} disabled={!validAnswer}>
            {prompt === 'restore' ? m.restore : t.common.save}
          </Button>
        </>}>
        <form id={promptFormId} onSubmit={event => { event.preventDefault(); if (prompt && validAnswer) finishPrompt(answer); }}>
          <label className="sr-only" htmlFor={promptFieldId}>{m.password}</label>
          <SecretField id={promptFieldId} autoComplete={prompt === 'create' ? 'new-password' : 'current-password'}
            labels={passwordLabels} value={answer} onChange={setAnswer} />
          {prompt === 'create' && remaining(answerLength)}
        </form>
      </Dialog>
    </>
  );
}
