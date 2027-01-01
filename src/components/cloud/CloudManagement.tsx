import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, useTransition, type ReactNode, type RefObject } from 'react';
import { events, methods, RpcErrorCode } from '@abu/protocol';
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
import { CloudHostError } from '@/core/cloud/bridge';
import { isCurrentCloudConnection } from '@/core/cloud/currentConnection';
import { backupCopyDate, backupCopyFailure, configureAutomaticBackup, onBackupCopyChange, restoreSelectedBackup, saveBackupToComputer } from '@/core/cloud/backupCopy';
import { CloudDisconnectedError, CloudRpcError, type PairedServer } from '@/core/cloud/client';
import { lineOf, type DataLine } from '@/core/cloud/dataLine';
import { redactFailureText } from '@/core/diagnostic/scrub';
import { useRowFocus } from '@/components/common/useRowFocus';
import { NO_CONVERSATION_ROW_FOCUS } from '@/components/sidebar/conversationRowFocus';
import { useDeleteConversation } from '@/components/sidebar/useDeleteConversation';
import { serverConversationInCloud } from '@/core/cloud/conversationDeletion';
import { useHandoffStore } from '@/core/cloud/handoffStore';
import { format, getI18n, useI18n } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useSettingsStore } from '@/stores/settingsStore';

/** The attribute of a conversation's row in 占用空间, with the server's id of the conversation. */
const STORAGE_ROW = 'data-storage-conversation';

type Settings = z.output<typeof methods['settings.get']['result']>;
type Usage = z.output<typeof methods['storage.usage']['result']>;
type Update = z.output<typeof methods['update.status']['result']>;
type BackupAction = 'password' | 'manual' | 'automatic' | 'restore' | 'undo';
type ManagementAction = BackupAction | 'settings' | 'update';
type RequestProgress = { check(allowClosed?: boolean): void; paired(): boolean; password?: 'setup' | 'change'; checkingIdentity: boolean };
class BackupWindowClosed extends Error {}
type BackupServer = Pick<PairedServer, 'serverId' | 'deviceId' | 'serverName'>;

// One operation across window and connection lifetimes. Only its pairing receives the result.
type BackupOperation = { kind: BackupAction; serverId: string; deviceId: string };
let backupOperation: BackupOperation | undefined;
const backupListeners = new Set<() => void>();
function subscribeBackup(listener: () => void) {
  backupListeners.add(listener);
  return () => backupListeners.delete(listener);
}
function setBackupOperation(operation?: BackupOperation) {
  backupOperation = operation;
  for (const listener of backupListeners) listener();
}
type BackupResult = { failure: string; restore: boolean } | { settings: Partial<Settings> };
const backupResults = new Set<(server: BackupServer, result: BackupResult) => boolean>();
function publishBackupResult(server: BackupServer, result: BackupResult) {
  let delivered = false;
  for (const receive of backupResults) {
    if (receive(server, result)) delivered = true;
  }
  if ('failure' in result) {
    if (!delivered) useToastStore.getState().addToast({ type: 'error', title: result.failure, message: server.serverName });
  } else if (result.settings.backupKeySet) {
    useToastStore.getState().addToast({
      type: 'success', title: getI18n().cloud.management.passwordSaved, ...(!delivered && { message: server.serverName }),
    });
  }
}

function failureMessage(kind: ManagementAction, progress: RequestProgress, error: unknown) {
  const t = getI18n();
  const m = t.cloud.management;
  const reason = error instanceof Error ? error.message : String(error);
  if ((kind === 'restore' || progress.password) && (error instanceof DOMException || reason === 'Backup key worker failed')) {
    return t.errorBoundary.appError;
  }
  // age and its stream reader can include fragments of identity.age in their diagnostics.
  if (progress.checkingIdentity) {
    return reason === "no identity matched any of the file's recipients" ? m.wrongPassword : m.backupDecryptionFailed;
  }
  if (progress.password && error instanceof CloudRpcError) {
    if (error.code === RpcErrorCode.requestConflict) return m.passwordChangedDuringVerification;
    if (error.code === RpcErrorCode.invalidParams) return m.passwordVerificationExpired;
  }
  if (error instanceof CloudHostError) {
    if (error.code === 'ENOSPC') return t.diagnostic.errMap.permDiskFull;
    if (error.code === 'EACCES' || error.code === 'EPERM') return t.diagnostic.errMap.permOSDenied;
  }
  const reasons = new Map([
    ['Invalid backup archive', m.invalidBackup],
    ['Backup archive SHA-256 mismatch', m.backupChecksumFailed],
    ['digestMismatch', m.backupChecksumFailed],
    ['Unsupported database schema version', m.backupDatabaseTooNew],
    ['Database integrity_check failed', m.backupDatabaseInvalid],
    ['Backup decryption failed', m.backupDecryptionFailed],
    ['服务器剩余空间不足', m.backupSpaceInsufficient],
    ['备份或恢复正在进行', m.backupBusy],
    ['任务正在修改文件夹，请稍后重试', m.backupFolderBusy],
    [m.restoreReconnect, m.restoreReconnect],
    [m.restoreUnconfirmed, m.restoreUnconfirmed],
  ]);
  const known = reasons.get(reason);
  if (known) return known;
  console.warn(`[cloud] ${kind} failed:`, redactFailureText(error instanceof CloudHostError ? `${error.code}: ${reason}` : reason));
  if (progress.password === 'change') return m.passwordChangeFailed;
  if (progress.password === 'setup') return m.passwordSaveFailed;
  return {
    password: m.passwordSaveFailed, manual: m.backupFailed, automatic: m.autoBackupSettingFailed,
    restore: m.restoreFailed, undo: m.restoreFailed, settings: m.settingsFailed, update: m.updateFailed,
  }[kind];
}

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
  connection: CloudConnection; server: BackupServer; revision: number;
  restoreFocus?: RefObject<HTMLButtonElement | null>;
}

export default function CloudManagement({ connected = true, ...props }: ManagementProps & { connected?: boolean }) {
  const { t } = useI18n();
  const [failure, setFailure] = useState('');
  const [restore, setRestore] = useState('');
  const notice = restore ? (
    <InlineMessage tone="danger" action={
      <IconButton size="sm" icon={AppIcons.close} label={t.common.close} onClick={() => {
        props.restoreFocus?.current?.focus();
        setRestore('');
      }} />
    }>
      {restore}
    </InlineMessage>
  ) : null;
  return <ErrorBoundary key={String(connected)}>
    <ManagementSections {...props} connected={connected} setRestore={setRestore} restoreNotice={notice}
      failure={failure} setFailure={setFailure} />
  </ErrorBoundary>;
}

function ManagementSections({ connection, server, connected, revision, restoreFocus, setRestore, restoreNotice, failure, setFailure }: ManagementProps & {
  connected: boolean;
  failure: string; setFailure: (message: string) => void;
  setRestore: (message: string) => void; restoreNotice: ReactNode;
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
  const [passwordRevision, setPasswordRevision] = useState(0);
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
  const resolvePrompt = useRef<(value: string | null) => void>(undefined);
  const requesting = useRef(false);
  const [otherWork, setOtherWork] = useState(false);
  const operation = useSyncExternalStore(subscribeBackup, () => backupOperation);
  const working = operation?.serverId === server.serverId && operation.deviceId === server.deviceId ? operation.kind : undefined;
  const localBackup = useSyncExternalStore(onBackupCopyChange, () => backupCopyDate(server));
  const copyFailure = useSyncExternalStore(onBackupCopyChange, () => backupCopyFailure(connection, server));
  const [loading, startTransition] = useTransition();
  const busy = !connected || !!operation || otherWork || loading;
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
  const settingsWindow = useRef<AbortController>(undefined);
  const settingsDuringRead = useRef<Partial<Settings>>({});
  useEffect(() => { usageRef.current = usage; });
  useEffect(() => {
    shown.current = true;
    return () => { shown.current = false; };
  }, []);
  useLayoutEffect(() => {
    const receive = (owner: BackupServer, result: BackupResult) => {
      if (owner.serverId !== server.serverId || owner.deviceId !== server.deviceId) return false;
      if ('failure' in result) {
        if (result.restore) setRestore(result.failure);
        else setFailure(result.failure);
      } else {
        if (result.settings.backupKeySet) {
          setPassword('');
          setPasswordRevision(value => value + 1);
        }
        Object.assign(settingsDuringRead.current, result.settings);
        setSettings(previous => previous && { ...previous, ...result.settings });
      }
      return true;
    };
    // A window can reopen before its fade ends, with the same components still mounted.
    const enter = () => {
      settingsWindow.current = new AbortController();
      backupResults.add(receive);
    };
    const leave = () => {
      settingsWindow.current?.abort();
      settingsWindow.current = undefined;
      backupResults.delete(receive);
      resolvePrompt.current?.(null);
      resolvePrompt.current = undefined;
    };
    enter();
    const unsubscribe = useSettingsStore.subscribe((state, previous) => {
      if (state.systemSettingsOpen === previous.systemSettingsOpen) return;
      if (state.systemSettingsOpen) enter();
      else {
        leave();
        setPrompt(undefined);
        setAnswer('');
        setPassword('');
      }
    });
    return () => { unsubscribe(); leave(); };
  }, [connection, server.serverId, server.deviceId, setFailure, setRestore]);
  // `line` is the server data the page shows when the action is chosen; all its requests go to that data only.
  const request = async (kind: ManagementAction, action: (progress: RequestProgress, line: DataLine) => Promise<void>) => {
    if (busy || requesting.current || backupOperation || !settingsWindow.current) return;
    const line = lineOf(connection.getSnapshot());
    const window = settingsWindow.current.signal;
    const progress: RequestProgress = {
      checkingIdentity: false,
      paired() {
        const now = connection.getSnapshot().server;
        return now?.serverId === server.serverId && now.deviceId === server.deviceId;
      },
      check(allowClosed = false) {
        if (!isCurrentCloudConnection(connection.getSnapshot(), server, revision)) throw new CloudDisconnectedError();
        if (window.aborted && !allowClosed) throw new BackupWindowClosed();
      },
    };
    requesting.current = true;
    const other = kind === 'settings' || kind === 'update';
    try {
      if (kind === 'restore') setRestore('');
      if (other) setOtherWork(true);
      else setBackupOperation({ kind, serverId: server.serverId, deviceId: server.deviceId });
      setFailure('');
      await (line ? action(progress, line) : Promise.reject(new CloudDisconnectedError())).then(undefined, (error: unknown) => {
        if (error instanceof BackupWindowClosed) {
          if (progress.password) useToastStore.getState().addToast({
            type: 'info', title: progress.password === 'change' ? m.passwordChangeCancelled : m.passwordSetupCancelled,
            message: server.serverName,
          });
          return;
        }
        const failure = failureMessage(kind, progress, error);
        if (other) setFailure(failure);
        else publishBackupResult(server, { failure, restore: kind === 'restore' });
      });
    } finally {
      requesting.current = false;
      if (other) setOtherWork(false);
      else setBackupOperation(undefined);
    }
  };
  const askPassword = (kind: NonNullable<typeof prompt>, progress: RequestProgress) => new Promise<string | null>(resolve => {
    progress.check();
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
      const disk = await connection.on(connection.currentLine()).call('storage.usage', {});
      if (shown.current && usageRead.current === read) setUsage(disk);
    });
  }, [connection]);
  useEffect(() => {
    if (!connected) return;
    let active = true;
    let eventUpdate = false;
    settingsDuringRead.current = {};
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
      const { call } = connection.on(connection.currentLine());
      const [serverSettings, disk, status] = await Promise.all([
        call('settings.get', {}), call('storage.usage', {}), call('update.status', {}),
      ]);
      if (!active) return;
      setSettings({ ...serverSettings, ...settingsDuringRead.current });
      setCapacity(String(serverSettings.concurrency));
      useCloudTaskStore.setState({ concurrency: { serverId: server.serverId, revision, limit: serverSettings.concurrency } });
      if (usageRead.current === firstRead) setUsage(disk);
      if (!eventUpdate) setUpdate(status);
    });
    return () => { active = false; unsubscribe(); };
  }, [connected, connection, revision, readUsage, server.serverId]);

  const saveSettings = async (line: DataLine, changes: Partial<Settings>) => {
    const value = await connection.on(line).call('settings.patch', { ...changes, clientRequestId: crypto.randomUUID() });
    setSettings(value);
    setCapacity(String(value.concurrency));
    if (changes.concurrency !== undefined) setSaved(true);
    useCloudTaskStore.setState({ concurrency: { serverId: server.serverId, revision, limit: value.concurrency } });
  };
  const startUpdate = async (line: DataLine, mode: 'now' | 'whenIdle') => {
    setUpdate(await connection.on(line).call('update.start', { mode, clientRequestId: crypto.randomUUID() }));
  };
  const savePassword = async (value: string, progress: RequestProgress, line: DataLine, direct: boolean) => {
    progress.password = settings?.backupKeySet ? 'change' : 'setup';
    if (direct) setPassword('');
    const { setComputerBackupPassword } = await import('@/core/cloud/backupKey');
    const saved = await setComputerBackupPassword(connection.on(line), value, async () => {
      progress.password = 'change';
      const old = await askPassword('current', progress);
      progress.check(direct && old !== null);
      return old;
    }, {
      beforeRequest(stage) {
        progress.check(direct && (stage === 'proof' || progress.password === 'setup'));
        return true;
      },
      onIdentityCheck(active) { progress.checkingIdentity = active; },
    });
    if (!saved) return false;
    progress.password = undefined;
    publishBackupResult(server, { settings: { backupKeySet: true } });
    return true;
  };
  const startBackup = async (progress: RequestProgress, line: DataLine, mode: 'manual' | 'enable' | 'disable') => {
    let passwordToSet: string | undefined;
    if (mode !== 'disable' && !settings?.backupKeySet) {
      progress.password = 'setup';
      const value = await askPassword('create', progress);
      progress.check();
      if (value === null) return;
      passwordToSet = value;
    }
    const steps = {
      check: progress.check,
      paired: progress.paired,
      prepare: async () => passwordToSet === undefined || savePassword(passwordToSet, progress, line, false),
    };
    const enabled = mode === 'enable';
    const completed = mode === 'manual'
      ? await saveBackupToComputer(connection.on(line), line, m.createBackup, steps)
      : await configureAutomaticBackup(connection, line, enabled, m.autoBackup, steps);
    if (!completed && progress.password === 'setup') {
      useToastStore.getState().addToast({ type: 'info', title: m.passwordSetupCancelled });
    }
    if (completed && mode !== 'manual') publishBackupResult(server, { settings: { autoBackup: enabled } });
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
                  aria-label={format(m.deleteConversation, { name: title })} busy={deleting === item.conversationId || cloudTasks.deletions[item.conversationId] !== undefined}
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
            if (validCount) void request('settings', (_progress, line) => saveSettings(line, { concurrency: Number(capacity) }));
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
          {update.state === 'available' && <Button size="sm" variant="secondary" disabled={busy} onClick={() => void request('update', (_progress, line) => startUpdate(line, 'whenIdle'))}>{m.startUpdate}</Button>}
          {update.state === 'waitingForTasks' && <Button size="sm" variant="secondary" disabled={busy} onClick={() => void request('update', (_progress, line) => startUpdate(line, 'now'))}>{m.now}</Button>}
        </SettingRow>}
        {settings && <SettingRow title={m.autoUpdate} htmlFor="cloud-auto-update">
          <Switch id="cloud-auto-update" checked={settings.autoUpdate} disabled={busy} onCheckedChange={autoUpdate => void request('settings', (_progress, line) => saveSettings(line, { autoUpdate }))} />
        </SettingRow>}
      </SettingGroup>}
      {(connected || settings || localBackup !== undefined || copyFailure || restoreNotice || failure) && <SettingGroup title={m.backups}>
        <SettingRow title={<span className="inline-flex items-center gap-2">
          <label htmlFor="cloud-backup-password">{m.password}</label>
          {settings?.backupKeySet && <Tag tone="success">{m.passwordSet}</Tag>}
        </span>} description={m.passwordHelp}>
          <form onSubmit={event => {
            event.preventDefault();
            if (settings && passwordLength >= 12) void request('password', async (progress, line) => { await savePassword(password, progress, line, true); });
          }}>
            <div className="flex items-center gap-2">
              <SecretField key={`${passwordRevision}-${working === 'password'}`} id="cloud-backup-password" autoComplete="new-password"
                labels={passwordLabels} value={password} onChange={setPassword} disabled={busy} />
              <Button type="submit" size="sm" variant="secondary" {...backupControl('password', !settings || passwordLength < 12)}>
                {settings?.backupKeySet ? m.changePassword : t.common.save}
              </Button>
            </div>
            {remaining(passwordLength)}
          </form>
        </SettingRow>
        {failure && <InlineMessage tone="danger">{failure}</InlineMessage>}
        {restoreNotice}
        <div className="py-3"><Button size="sm" {...backupControl('manual', !settings)}
          onClick={() => request('manual', (progress, line) => startBackup(progress, line, 'manual'))}>{m.createBackup}</Button></div>
        {settings && <SettingRow title={m.autoBackup} htmlFor="cloud-auto-backup">
          <Switch id="cloud-auto-backup" checked={settings.autoBackup} {...backupControl('automatic')}
            onCheckedChange={enabled => request('automatic', (progress, line) => startBackup(progress, line, enabled ? 'enable' : 'disable'))} />
        </SettingRow>}
        {localBackup !== undefined && <p className="py-3 text-ui text-label">{format(m.localBackup, {
          date: new Intl.DateTimeFormat(locale, { month: 'long', day: 'numeric' }).format(localBackup),
        })}</p>}
        {copyFailure && <InlineMessage tone="warning">{m.copyRetry[copyFailure]}</InlineMessage>}
        <div className="flex gap-2 py-3"><Button ref={connected ? restoreFocus : undefined} size="sm" {...backupControl('restore')} onClick={() => request('restore', async (progress, line) => {
          await restoreSelectedBackup({ call: connection.on(line).call, connectionClock: () => connection.connectionClock() }, server.serverId, () => askPassword('restore', progress),
            active => { progress.checkingIdentity = active; }, progress.check);
        })}>{m.restore}</Button>{settings?.undoRestoreAt !== undefined && <Button size="sm" disabled={busy} onClick={() => request('undo', async (progress, line) => {
          const date = new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeStyle: 'short' }).format(settings.undoRestoreAt);
          if (!await confirm({ title: m.undoRestoreTitle, message: format(m.undoRestoreMessage, { date }), confirmLabel: m.undoRestore })) return;
          progress.check();
          await connection.on(line).call('backup.undoRestore', { clientRequestId: crypto.randomUUID() });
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
