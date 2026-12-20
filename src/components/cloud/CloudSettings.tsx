import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, useTransition } from 'react';
import { useI18n } from '@/i18n';
import { Button } from '@/components/ds/button';
import { useConfirm } from '@/components/ds/confirm-context';
import { InlineMessage } from '@/components/ds/inline-message';
import { SettingGroup, SettingRow } from '@/components/ds/setting-row';
import { Spinner } from '@/components/ds/spinner';
import { Switch } from '@/components/ds/switch';
import { useRemoteControlStore } from '@/core/cloud/remoteControl';
import { checkComputerUsePermissions } from '@/core/agent/computerUsePermission';
import type { PairedServer } from '@/core/cloud/client';
import { isMacOS } from '@/utils/platform';
import { lastReadings, rememberReadings } from './cloudSettingsReadings';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ds/table';
import { Tag } from '@/components/ds/tag';
import SettingsSectionHeader from '@/components/settings/SettingsSectionHeader';
import { focusIsOnWindow } from '@/components/toolbox/cardFocus';
import type { BrowserLoginItem, CloudConnection } from '@/core/cloud/connection';
import { useCloudConnection } from '@/hooks/useCloudConnection';
import { useSettingsStore } from '@/stores/settingsStore';
import { createCloudTaskDeps } from '@/core/cloud/cloudTaskRuntime';
import { closeCloudTakeover, getCloudTakeoverState, openCloudRelogin, subscribeCloudTakeover } from '@/core/cloud/takeover';
import { formatRelativeTime } from '@/utils/messageTime';
import ConnectServerPage from './ConnectServerPage';
import CloudFoldersPanel from './CloudFoldersPanel';
import DevicesPanel from './DevicesPanel';
import CloudManagement from './CloudManagement';
import TakeoverWindow from './TakeoverWindow';

/** 「设置 → 云端 → 云端浏览器保存的登录」 (PRD S19): the sites the cloud browser keeps a sign-in for, each cleared on its own. */
function BrowserLoginsSection({ connection, revision, server, connected }: {
  connection: CloudConnection; revision: number; server: PairedServer; connected: boolean;
}) {
  const { t, format } = useI18n();
  const confirm = useConfirm();
  const [logins, setLogins] = useState<BrowserLoginItem[] | null>(() => connected ? null : lastReadings(server)?.logins ?? null);
  const [failure, setFailure] = useState<'failed' | 'retrying' | null>(null);
  const readOnly = !connected || failure !== null;
  const [clearing, setClearing] = useState<string | null>(null);
  const tableRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);

  // The newest reading of the list is the one shown: an older reading that is answered after it is dropped.
  const reading = useRef<Promise<BrowserLoginItem[]> | null>(null);
  /** The site whose 「重新登录」 had the focus when the list that takes the button away arrived. */
  const rowToFocus = useRef<string | null>(null);
  const reload = useCallback(async () => {
    const mine = connection.listBrowserLogins();
    reading.current = mine;
    setFailure(previous => previous && 'retrying');
    const [result] = await Promise.allSettled([mine]);
    if (reading.current !== mine) return;
    if (result.status === 'rejected') {
      console.error('[cloud] reading the saved browser logins failed:', result.reason);
      setFailure('failed');
      return;
    }
    const focused = document.activeElement;
    rowToFocus.current = focused instanceof HTMLElement ? focused.dataset.cloudBrowserLoginRelogin ?? null : null;
    rememberReadings(server, { logins: result.value });
    setFailure(null);
    setLogins(result.value);
  }, [connection, server]);

  useEffect(() => {
    if (connected) void reload();
    return () => { reading.current = null; };
  }, [reload, revision, connected]);

  /** The focus goes to the row of `site`: its 「清除」, which every row has; else to the section's heading. */
  const focusRow = useCallback((site: string) => {
    const buttons = tableRef.current?.querySelectorAll<HTMLButtonElement>('[data-cloud-browser-login-clear]') ?? [];
    ([...buttons].find(button => button.dataset.cloudBrowserLoginClear === site) ?? headingRef.current)?.focus();
  }, []);
  // 「重新登录」 left the row under the focus, as it does once the sign-in was saved: the focus stays on the row.
  useLayoutEffect(() => {
    const site = rowToFocus.current;
    rowToFocus.current = null;
    if (site !== null && focusIsOnWindow()) focusRow(site);
  }, [logins, focusRow]);

  // 「重新登录」 ended, with 「完成了」 or without: the list is read again.
  const reloginSite = useSyncExternalStore(subscribeCloudTakeover, () => getCloudTakeoverState().site);
  const shownRelogin = useRef<string | undefined>(undefined);
  /** The site of the window that is open or was open last; its row takes the focus the closed window cannot place. */
  const lastRelogin = useRef<string | null>(null);
  useEffect(() => {
    const ended = shownRelogin.current;
    shownRelogin.current = reloginSite;
    if (reloginSite !== undefined) lastRelogin.current = reloginSite;
    else if (connected && ended !== undefined) void reload();
  }, [reloginSite, reload, connected]);
  const focusLastReloginRow = useCallback(() => {
    if (lastRelogin.current !== null) focusRow(lastRelogin.current);
  }, [focusRow]);
  // The window belongs to this section: when the section leaves, the browser it shows is closed.
  useEffect(() => () => {
    if (getCloudTakeoverState().site !== undefined) closeCloudTakeover();
  }, []);

  /** After a row leaves, the focus goes to the row now at its place, else the last row, else the section's heading. */
  const focusAfterRemoval = (index: number) => {
    requestAnimationFrame(() => {
      if (!focusIsOnWindow()) return;
      const buttons = tableRef.current?.querySelectorAll<HTMLButtonElement>('[data-cloud-browser-login-clear]') ?? [];
      const target = buttons[Math.min(index, buttons.length - 1)] ?? headingRef.current;
      target?.focus();
    });
  };

  const clearSite = async (item: BrowserLoginItem, index: number) => {
    if (clearing) return;
    const yes = await confirm({
      title: t.cloud.browserLoginClearConfirmTitle,
      message: item.site,
      confirmLabel: t.cloud.browserLoginClear,
      tone: 'danger',
    });
    if (!yes) return;
    setClearing(item.site);
    try {
      await connection.deleteBrowserLogin(item.site);
    } finally {
      setClearing(null);
    }
    await reload();
    focusAfterRemoval(index);
  };

  const now = Date.now();

  return (
    <section aria-labelledby="cloud-browser-logins-title" className="space-y-2" data-testid="cloud-browser-logins">
      <h4 ref={headingRef} id="cloud-browser-logins-title" tabIndex={-1} className="text-ui font-medium text-label outline-none">{t.cloud.browserLogins}</h4>
      {failure === 'failed' || (failure && logins) ? <InlineMessage tone="danger" action={
        <Button size="sm" variant="secondary" busy={failure === 'retrying'} onClick={() => void reload()}>{t.common.retry}</Button>
      }>{logins ? format(t.cloud.staleList, { reason: t.cloud.browserLoginsReadFailed }) : t.cloud.browserLoginsReadFailed}</InlineMessage>
        : !logins && <Spinner bounded size="sm" label={t.common.loading} />}
      {logins?.length === 0 && <SettingGroup>
        <p className="py-3 text-ui-sm text-label-secondary">{t.cloud.browserLoginsEmpty}</p>
      </SettingGroup>}
      {logins && logins.length > 0 && (
        <div ref={tableRef}>
          <Table label={t.cloud.browserLogins}>
            <TableHeader>
              <TableRow>
                <TableHead>{t.cloud.browserLoginSite}</TableHead>
                <TableHead>{t.cloud.browserLoginSavedAt}</TableHead>
                <TableHead align="right">{null}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {logins.map((item, index) => (
                <TableRow key={item.site}>
                  <TableCell>
                    <span className="inline-block max-w-64 truncate align-bottom" title={item.site}>{item.site}</span>
                    {item.invalidAt !== undefined && (
                      <span className="ml-2 inline-flex items-center gap-2" data-cloud-browser-login-invalid={item.site}>
                        <Tag tone="warning">{t.cloud.browserLoginInvalid}</Tag>
                        <span className="text-ui-sm text-label-secondary">{formatRelativeTime(item.invalidAt, now)}</span>
                      </span>
                    )}
                  </TableCell>
                  <TableCell>{formatRelativeTime(item.updatedAt, now)}</TableCell>
                  <TableCell align="right">
                    {item.invalidAt !== undefined && (
                      <Button
                        size="sm"
                        variant="secondary"
                        className="mr-2"
                        data-cloud-browser-login-relogin={item.site}
                        disabled={readOnly}
                        onClick={() => openCloudRelogin(item.site)}
                      >
                        {t.cloud.browserLoginRelogin}
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="secondary"
                      data-cloud-browser-login-clear={item.site}
                      disabled={readOnly}
                      busy={clearing === item.site}
                      onClick={() => void clearSite(item, index)}
                    >
                      {t.cloud.browserLoginClear}
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {/* The list can lose 「重新登录」 before the window has gone: the window then has no button to return the focus to. */}
      <TakeoverWindow relogin onFocusUnplaced={focusLastReloginRow} />
    </section>
  );
}

function AccessibilityNotice() {
  const { t } = useI18n();
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    let active = true;
    const check = async () => {
      const permissions = await checkComputerUsePermissions();
      if (active) setMissing(permissions?.uiControl === false);
    };
    void check();
    window.addEventListener('focus', check);
    return () => { active = false; window.removeEventListener('focus', check); };
  }, []);
  return missing ? <InlineMessage tone="warning">{t.cloud.accessibilityRequired}</InlineMessage> : null;
}

/** 「设置 → 云端」: the server this computer is connected to, its devices, and saved cloud browser logins. */
export default function CloudSettings() {
  const { t } = useI18n();
  const { connection, snapshot } = useCloudConnection();
  const openSystemSettings = useSettingsStore((state) => state.openSystemSettings);
  // Every remote request reads this choice; off, this computer refuses them all.
  const allowRemoteControl = useRemoteControlStore((state) => state.allowRemoteControl);
  const setAllowRemoteControl = useRemoteControlStore((state) => state.setAllowRemoteControl);
  const [connectOpen, setConnectOpen] = useState(false);
  const restoreFocus = useRef<HTMLButtonElement>(null);
  const { status, server } = snapshot;
  const connected = status === 'connected';
  const [reconnecting, startReconnect] = useTransition();
  const reconnect = () => startReconnect(async () => {
    // A second connect during a greeting does nothing. Retry immediately if that greeting fails.
    if (status === 'connecting') await connection.whenAttemptEnds();
    const current = connection.getSnapshot();
    if (current.server === server && (current.status === 'offline' || current.status === 'failed')) await connection.connect();
  });
  const [slow, setSlow] = useState<PairedServer | null>(null);
  useEffect(() => {
    if (status !== 'connecting' || !server) return;
    const timer = setTimeout(() => setSlow(server), 3000);
    return () => { clearTimeout(timer); setSlow(null); };
  }, [status, server]);
  const cached = server && lastReadings(server);
  const unavailable = status === 'offline' || status === 'failed' ||
    (status === 'connecting' && (connection.retrying || slow === server || !!cached));
  const folderDeps = useMemo(
    () => (server ? createCloudTaskDeps(connection) : null),
    [connection, server],
  );

  return (
    <div className="space-y-6" data-testid="cloud-settings">
      <SettingsSectionHeader title={t.cloud.title} />

      {status === 'loading' && <Spinner bounded size="sm" label={t.common.loading} />}

      {status === 'unpaired' && (
        <SettingGroup>
          <SettingRow title={t.cloud.notConnected} description={t.cloud.notConnectedHint}>
            <Button variant="primary" onClick={() => setConnectOpen(true)}>{t.cloud.connectServer}</Button>
          </SettingRow>
        </SettingGroup>
      )}

      {server && status !== 'loading' && status !== 'unpaired' && (
        <SettingGroup>
          <SettingRow title={t.cloud.server} description={server.serverName}>
            {status === 'connected' && <Tag tone="success">{t.cloud.statusConnected}</Tag>}
            {status === 'connecting' && !unavailable && <Spinner bounded size="sm" label={t.cloud.statusConnecting} />}
            {unavailable && <div className="flex items-center gap-2">
              <Tag tone="warning">{t.cloud.statusDisconnected}</Tag>
              {connection.retrying && <span className="text-caption text-label-secondary">{t.cloud.autoRetrying}</span>}
              <Button ref={restoreFocus} size="sm" variant="secondary" busy={reconnecting} onClick={reconnect}>{t.cloud.reconnect}</Button>
            </div>}
          </SettingRow>
        </SettingGroup>
      )}

      {unavailable && (
        <InlineMessage tone="warning">{cached ? t.cloud.offlineSettings : t.cloud.unreachable}</InlineMessage>
      )}
      {status === 'serverTooOld' && (
        <InlineMessage tone="warning">
          <div>{t.cloud.serverTooOld}</div>
          <div className="mt-1 text-ui-sm text-label">{t.cloud.serverTooOldHint}</div>
        </InlineMessage>
      )}
      {status === 'clientTooOld' && (
        <InlineMessage
          tone="warning"
          action={<Button size="sm" variant="secondary" onClick={() => openSystemSettings('about')}>{t.cloud.checkForUpdates}</Button>}
        >
          {t.cloud.clientTooOld}
        </InlineMessage>
      )}

      {/* Offered only for a paired server: a choice made before pairing would hold for whatever server is paired later. */}
      {server && status !== 'loading' && status !== 'unpaired' && (
        <SettingGroup>
          <SettingRow title={t.cloud.allowRemoteControl} description={t.cloud.allowRemoteControlHelp} htmlFor="cloud-allow-remote-control">
            <Switch id="cloud-allow-remote-control" checked={allowRemoteControl} onCheckedChange={setAllowRemoteControl} />
          </SettingRow>
          {allowRemoteControl && isMacOS() && <AccessibilityNotice />}
        </SettingGroup>
      )}

      {server && folderDeps && (connected || cached?.folders) &&
        <CloudFoldersPanel key={`folders-${server.deviceId}-${connected}`} deps={folderDeps} revision={snapshot.revision} server={server} connected={connected} />}
      {server && (connected || cached?.devices) &&
        <DevicesPanel key={`devices-${server.deviceId}-${connected}`} connection={connection} thisDeviceId={server.deviceId} revision={snapshot.revision} server={server} connected={connected} />}
      {server && (connected || cached?.logins) &&
        <BrowserLoginsSection key={`logins-${server.deviceId}-${connected}`} connection={connection} revision={snapshot.revision} server={server} connected={connected} />}
      {server && (
        <CloudManagement key={JSON.stringify([server.serverId, server.deviceId])} connection={connection}
          server={server} revision={snapshot.revision} connected={status === 'connected'} restoreFocus={restoreFocus} />
      )}

      <ConnectServerPage open={connectOpen} onOpenChange={setConnectOpen}
        onFocusUnplaced={() => document.getElementById('cloud-allow-remote-control')?.focus()} />
    </div>
  );
}
