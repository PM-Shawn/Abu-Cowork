import { useEffect, useState } from 'react';
import { format, useI18n } from '@/i18n';
import { Button } from '@/components/ds/button';
import { InlineMessage } from '@/components/ds/inline-message';
import { checkSpace, scanFolder } from '@/core/cloud/uploadPlan';
import type { FolderScan } from '@/core/cloud/uploadRecords';
import {
  createCloudTaskDeps, folderScanFailure, folderScanFailureReason, formatCloudBytes, type FolderScanFailure,
} from '@/core/cloud/cloudTaskRuntime';
import { useCloudConnection } from '@/hooks/useCloudConnection';

export interface CloudPreSendBarProps {
  scan: FolderScan | null;
  scanFailure?: { reason: string; onRescan: () => void } | null;
  freeBytes: number | null;
}

export default function CloudPreSendBar({ scan, scanFailure, freeBytes }: CloudPreSendBarProps) {
  const { t } = useI18n();
  const space = scan && freeBytes !== null ? checkSpace(scan.files, new Set(), freeBytes) : null;
  if (!scanFailure && (!space || space.fits)) return null;
  return (
    <div className="mb-2" data-testid="cloud-pre-send-bar">
      {scanFailure ? (
        <div data-testid="cloud-scan-failure">
          <InlineMessage tone="danger" action={
            <Button size="sm" variant="secondary" onClick={scanFailure.onRescan}>{t.cloud.rescanFolder}</Button>
          }>
            {format(t.cloud.scanFailed, { reason: scanFailure.reason })}
          </InlineMessage>
        </div>
      ) : space && !space.fits && (
        <div data-testid="cloud-no-space-notice">
          <InlineMessage tone="danger">
            {format(t.cloud.notEnoughSpace, { needed: formatCloudBytes(space.neededBytes), free: formatCloudBytes(space.freeBytes) })}
          </InlineMessage>
        </div>
      )}
    </div>
  );
}

export function ConnectedCloudPreSend({ localFolderPath, hasCloudFolder, onBlockChange }: {
  localFolderPath: string | null;
  hasCloudFolder: boolean;
  onBlockChange: (blocked: 'scanning' | 'space' | 'unreadable' | null) => void;
}) {
  const { connection, snapshot } = useCloudConnection();
  const [scan, setScan] = useState<FolderScan | null>(null);
  const [freeBytes, setFreeBytes] = useState<number | null>(null);
  const [failure, setFailure] = useState<FolderScanFailure | null>(null);
  const [attempt, setAttempt] = useState(0);
  const { t } = useI18n();
  useEffect(() => {
    setFailure(null);
    setScan(null);
    if (!localFolderPath || hasCloudFolder || snapshot.status !== 'connected' || !snapshot.server) {
      onBlockChange(null);
      return;
    }
    onBlockChange('scanning');
    let cancelled = false;
    const deps = createCloudTaskDeps(connection);
    if (!deps) throw new Error('No cloud server is paired');
    void Promise.all([scanFolder(deps, localFolderPath), deps.call('uploads.estimate', { speedTest: false })]).then(([folder, upload]) => {
      if (cancelled) return;
      setScan(folder);
      setFreeBytes(upload.freeBytes);
      onBlockChange(checkSpace(folder.files, new Set(), upload.freeBytes).fits ? null : 'space');
    }, (error: unknown) => {
      if (cancelled) return;
      onBlockChange('unreadable');
      setFailure(folderScanFailure(error));
    });
    return () => { cancelled = true; };
  }, [localFolderPath, hasCloudFolder, snapshot, connection, onBlockChange, attempt]);
  return <CloudPreSendBar scan={scan} freeBytes={freeBytes} scanFailure={failure && {
    reason: folderScanFailureReason(t, failure), onRescan: () => setAttempt(value => value + 1),
  }} />;
}
