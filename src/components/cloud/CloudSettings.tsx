import { useEffect, useMemo, useState } from 'react';
import { useI18n } from '@/i18n';
import { Button } from '@/components/ds/button';
import { InlineMessage } from '@/components/ds/inline-message';
import { SettingGroup, SettingRow } from '@/components/ds/setting-row';
import { Spinner } from '@/components/ds/spinner';
import { Switch } from '@/components/ds/switch';
import { useRemoteControlStore } from '@/core/cloud/remoteControl';
import { Tag } from '@/components/ds/tag';
import SettingsSectionHeader from '@/components/settings/SettingsSectionHeader';
import { ErrorBoundary } from '@/components/common/ErrorBoundary';
import { useCloudConnection } from '@/hooks/useCloudConnection';
import { useSettingsStore } from '@/stores/settingsStore';
import { createCloudTaskDeps } from '@/core/cloud/cloudTaskRuntime';
import ConnectServerPage from './ConnectServerPage';
import CloudFoldersPanel from './CloudFoldersPanel';
import DevicesPanel from './DevicesPanel';
import CloudManagement from './CloudManagement';
import { observeBackupConnection } from '@/core/cloud/backupCopy';

/** 「设置 → 云端」: the server this computer is connected to, and its devices. */
export default function CloudSettings() {
  const { t } = useI18n();
  const { connection, snapshot } = useCloudConnection();
  const openSystemSettings = useSettingsStore((state) => state.openSystemSettings);
  // Every remote request reads this choice; off, this computer refuses them all.
  const allowRemoteControl = useRemoteControlStore((state) => state.allowRemoteControl);
  const setAllowRemoteControl = useRemoteControlStore((state) => state.setAllowRemoteControl);
  const [connectOpen, setConnectOpen] = useState(false);
  const { status, server } = snapshot;
  useEffect(() => { observeBackupConnection(connection); }, [connection]);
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
              <Button size="sm" variant="secondary" onClick={() => void connection.connect()}>{t.cloud.reconnect}</Button>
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
          <ErrorBoundary key={server.serverId}><CloudManagement connection={connection} server={server} revision={snapshot.revision} /></ErrorBoundary>
        </>
      )}
      {server && status !== 'connected' && status !== 'loading' && (
        <p className="text-ui-sm text-label-secondary">{t.cloud.devicesUnavailable}</p>
      )}

      <ConnectServerPage open={connectOpen} onOpenChange={setConnectOpen} />
    </div>
  );
}
