import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useI18n } from '@/i18n';
import { Button } from '@/components/ds/button';
import { useConfirm } from '@/components/ds/confirm-context';
import { InlineMessage } from '@/components/ds/inline-message';
import { SettingGroup, SettingRow } from '@/components/ds/setting-row';
import { Spinner } from '@/components/ds/spinner';
import { Switch } from '@/components/ds/switch';
import { useRemoteControlStore } from '@/core/cloud/remoteControl';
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
function BrowserLoginsSection({ connection, revision }: { connection: CloudConnection; revision: number }) {
  const { t } = useI18n();
  const confirm = useConfirm();
  const [logins, setLogins] = useState<BrowserLoginItem[] | null>(null);
  const [clearing, setClearing] = useState<string | null>(null);
  const tableRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);

  // The newest reading of the list is the one shown: an older reading that is answered after it is dropped.
  const reading = useRef(0);
  /** The site whose 「重新登录」 had the focus when the list that takes the button away arrived. */
  const rowToFocus = useRef<string | null>(null);
  const reload = useCallback(async () => {
    const mine = ++reading.current;
    const items = await connection.listBrowserLogins();
    if (reading.current !== mine) return;
    const focused = document.activeElement;
    rowToFocus.current = focused instanceof HTMLElement ? focused.dataset.cloudBrowserLoginRelogin ?? null : null;
    setLogins(items);
  }, [connection]);

  useEffect(() => {
    void reload();
  }, [reload, revision]);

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
    else if (ended !== undefined) void reload();
  }, [reloginSite, reload]);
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
    <section aria-labelledby="cloud-browser-logins-title" className="space-y-3" data-testid="cloud-browser-logins">
      <h4 ref={headingRef} id="cloud-browser-logins-title" tabIndex={-1} className="text-ui font-medium text-label outline-none">{t.cloud.browserLogins}</h4>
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
                    <span className="min-w-0 truncate">{item.site}</span>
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
                        onClick={() => openCloudRelogin(item.site)}
                      >
                        {t.cloud.browserLoginRelogin}
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="secondary"
                      data-cloud-browser-login-clear={item.site}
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
  const folderDeps = useMemo(
    () => (status === 'connected' && server ? createCloudTaskDeps(connection) : null),
    [connection, status, server],
  );

  return (
    <div className="space-y-6" data-testid="cloud-settings">
      <SettingsSectionHeader title={t.cloud.title} />

      {status === 'loading' && <Spinner size="sm" label={t.common.loading} />}

      {status === 'unpaired' && (
        <SettingGroup>
          <SettingRow title={t.cloud.notConnected}>
            <Button variant="primary" onClick={() => setConnectOpen(true)}>{t.cloud.connectServer}</Button>
          </SettingRow>
        </SettingGroup>
      )}

      {server && status !== 'loading' && status !== 'unpaired' && (
        <SettingGroup>
          <SettingRow title={t.cloud.server} description={server.serverName}>
            {status === 'connected' && <Tag tone="success">{t.cloud.statusConnected}</Tag>}
            {status === 'connecting' && <Spinner size="sm" label={t.cloud.statusConnecting} />}
            {(status === 'offline' || status === 'failed') && (
              <Button ref={restoreFocus} size="sm" variant="secondary" onClick={() => void connection.connect()}>{t.cloud.reconnect}</Button>
            )}
          </SettingRow>
        </SettingGroup>
      )}

      {status === 'failed' && <InlineMessage tone="danger">{snapshot.reason}</InlineMessage>}
      {status === 'offline' && (
        <InlineMessage tone="danger">
          <div>{t.cloud.serverOffline}</div>
          <div className="mt-1 text-ui-sm text-label">{t.cloud.serverOfflineHint}</div>
        </InlineMessage>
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
          <SettingRow title={t.cloud.allowRemoteControl} htmlFor="cloud-allow-remote-control">
            <Switch id="cloud-allow-remote-control" checked={allowRemoteControl} onCheckedChange={setAllowRemoteControl} />
          </SettingRow>
        </SettingGroup>
      )}

      {status === 'connected' && server && (
        <>
          {folderDeps && <CloudFoldersPanel deps={folderDeps} revision={snapshot.revision} />}
          <DevicesPanel connection={connection} thisDeviceId={server.deviceId} revision={snapshot.revision} />
          <BrowserLoginsSection connection={connection} revision={snapshot.revision} />
        </>
      )}
      {server && (
        <CloudManagement key={JSON.stringify([server.serverId, server.deviceId])} connection={connection}
          server={server} revision={snapshot.revision} connected={status === 'connected'} restoreFocus={restoreFocus} />
      )}
      {server && status !== 'connected' && status !== 'loading' && (
        <p className="text-ui-sm text-label-secondary">{t.cloud.devicesUnavailable}</p>
      )}

      <ConnectServerPage open={connectOpen} onOpenChange={setConnectOpen}
        onFocusUnplaced={() => document.getElementById('cloud-allow-remote-control')?.focus()} />
    </div>
  );
}
