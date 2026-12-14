import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { formatRelativeTime } from '@/utils/messageTime';
import ConnectServerPage from './ConnectServerPage';
import CloudFoldersPanel from './CloudFoldersPanel';
import DevicesPanel from './DevicesPanel';
import CloudManagement from './CloudManagement';

/** 「设置 → 云端 → 云端浏览器保存的登录」 (PRD S19): the sites the cloud browser keeps a sign-in for, each cleared on its own. */
function BrowserLoginsSection({ connection, revision }: { connection: CloudConnection; revision: number }) {
  const { t } = useI18n();
  const confirm = useConfirm();
  const [logins, setLogins] = useState<BrowserLoginItem[] | null>(null);
  const [clearing, setClearing] = useState<string | null>(null);
  const tableRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);

  const reload = useCallback(async () => {
    setLogins(await connection.listBrowserLogins());
  }, [connection]);

  useEffect(() => {
    void reload();
  }, [reload, revision]);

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
                  </TableCell>
                  <TableCell>{formatRelativeTime(item.updatedAt, now)}</TableCell>
                  <TableCell align="right">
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
          <div className="mt-1 text-ui-sm text-label-secondary">{t.cloud.serverOfflineHint}</div>
        </InlineMessage>
      )}
      {status === 'serverTooOld' && (
        <InlineMessage tone="warning">
          <div>{t.cloud.serverTooOld}</div>
          <div className="mt-1 text-ui-sm text-label-secondary">{t.cloud.serverTooOldHint}</div>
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

      <ConnectServerPage open={connectOpen} onOpenChange={setConnectOpen} />
    </div>
  );
}
