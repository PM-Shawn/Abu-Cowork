import { useMemo, useRef, useState } from 'react';
import { format, useI18n } from '@/i18n';
import { AppIcons } from '@/components/ds/icons';
import { Select, type SelectOption } from '@/components/ds/select';
import { useCloudConnection } from '@/hooks/useCloudConnection';
import { useRunLocationStore, type RunLocation } from '@/stores/runLocationStore';
import ConnectServerPage from './ConnectServerPage';
import { connectionStatusText } from './connectionStatusText';

/**
 * 「这台电脑」「云端」 under the composer (PRD S1, S3).
 * Defaults to 「这台电脑」 on the first new conversation and remembers the last choice afterwards.
 * When no server is paired yet, picking 「云端」 opens 「连接服务器」 and returns to 「这台电脑」 if closed unpaired.
 */
export default function RunLocationSelect({ onLocationChange }: { onLocationChange?: (location: RunLocation) => void }) {
  const { t } = useI18n();
  const { connection, snapshot } = useCloudConnection();
  const lastRunLocation = useRunLocationStore((s) => s.lastRunLocation);
  const setLastRunLocation = useRunLocationStore((s) => s.setLastRunLocation);
  const [connectOpen, setConnectOpen] = useState(false);
  const [pendingConnect, setPendingConnect] = useState(false);
  const openAfterClose = useRef(false);

  const isPaired = snapshot.server !== null;
  const effectiveLocation: RunLocation = pendingConnect
    ? 'cloud'
    : isPaired
      ? lastRunLocation
      : 'local';

  const options = useMemo<SelectOption[]>(() => [
    { value: 'local', label: t.cloud.thisComputer, icon: AppIcons.monitor },
    !snapshot.server
      ? { value: 'cloud', label: t.cloud.title, icon: AppIcons.cloud, description: t.cloud.connectHint }
      : snapshot.status === 'connected'
        ? { value: 'cloud', label: t.cloud.title, tone: 'success', description: snapshot.server.serverName }
        : { value: 'cloud', label: t.cloud.offlineLocation, tone: 'warning',
          description: format(t.cloud.serverStatus, {
            name: snapshot.server.serverName, status: connectionStatusText(snapshot.status, t.cloud),
          }) },
  ], [t, snapshot.server, snapshot.status]);

  return (
    <>
      <Select
        size="sm"
        value={effectiveLocation}
        options={options}
        label={t.cloud.runLocation}
        onValueChange={(value) => {
          const next = value as RunLocation;
          if (next === 'cloud' && !isPaired) {
            setPendingConnect(true);
            openAfterClose.current = true;
            return;
          }
          setPendingConnect(false);
          setLastRunLocation(next);
          onLocationChange?.(next);
        }}
        onReselect={(value) => {
          if (value === 'cloud' && !isPaired) {
            setPendingConnect(true);
            openAfterClose.current = true;
          }
        }}
        onCloseAutoFocus={() => {
          if (!openAfterClose.current) return;
          openAfterClose.current = false;
          setConnectOpen(true);
        }}
      />
      <ConnectServerPage
        open={connectOpen}
        onOpenChange={(open) => {
          setConnectOpen(open);
          if (!open) {
            setPendingConnect(false);
            if (connection.getSnapshot().server !== null) {
              setLastRunLocation('cloud');
              onLocationChange?.('cloud');
            } else {
              setLastRunLocation('local');
              onLocationChange?.('local');
            }
          }
        }}
      />
    </>
  );
}
