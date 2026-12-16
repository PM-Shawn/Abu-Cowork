import { useEffect, useMemo, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { format, useI18n } from '@/i18n';
import { Button } from '@/components/ds/button';
import { Disclosure } from '@/components/ds/disclosure';
import { InlineMessage } from '@/components/ds/inline-message';
import { Spinner } from '@/components/ds/spinner';
import type { PermissionMode } from '@/core/permissions/permissionMode';
import {
  checkSpace,
  describeScan,
  estimateUpload,
  estimateUploadSeconds,
  scanFolder,
  type UploadEstimate,
} from '@/core/cloud/uploadPlan';
import type { FolderScan } from '@/core/cloud/uploadRecords';
import {
  createCloudTaskDeps,
  folderScanFailure,
  folderScanFailureReason,
  formatCloudBytes,
  formatCloudDuration,
  readLocalOnlyConnectors,
  type FolderScanFailure,
  type LocalOnlyConnector,
} from '@/core/cloud/cloudTaskRuntime';
import { useCloudConnection } from '@/hooks/useCloudConnection';

export interface ScanProgressInfo {
  root: string;
  files: number;
  bytes: number;
}

export interface CloudPreSendBarProps {
  scan: FolderScan | null;
  scanning: ScanProgressInfo | null;
  /** Why the scan of the folder did not finish, with 「重新扫描」 as the way on. */
  scanFailure?: { reason: string; onRescan: () => void } | null;
  freeBytes: number | null;
  bytesPerSecond: number | null;
  permissionMode: PermissionMode;
  localOnlyConnectors: LocalOnlyConnector[];
  canSend: boolean;
  onContinueSend: () => void;
  onUseThisComputer: () => void;
}

/**
 * Pre-send cloud information above the composer (PRD S3, Flow 2.2):
 * - Upload size, estimated time, and non-selectable 「不上传的文件」 list when a local folder is selected
 * - Blocking space error stating both folder size and server free space when it does not fit
 * - Waiting notice when permission mode is 「请求批准」
 * - Local-only connectors warning with 「继续发送」 and 「改用这台电脑」
 */
export default function CloudPreSendBar({
  scan,
  scanning,
  scanFailure = null,
  freeBytes,
  bytesPerSecond,
  permissionMode,
  localOnlyConnectors,
  canSend,
  onContinueSend,
  onUseThisComputer,
}: CloudPreSendBarProps) {
  const { t } = useI18n();
  const summary = scan ? describeScan(scan) : null;
  // Nothing is on the server before sending.
  const space = scan && freeBytes !== null ? checkSpace(scan.files, new Set(), freeBytes) : { fits: true as const };
  const estimatedSeconds = summary && bytesPerSecond !== null
    ? estimateUploadSeconds(summary.totalBytes, bytesPerSecond)
    : null;

  const hasContent = Boolean(
    scanning
    || scanFailure
    || summary
    || permissionMode === 'standard'
    || localOnlyConnectors.length > 0,
  );
  if (!hasContent) return null;

  return (
    <div className="mb-2 space-y-2" data-testid="cloud-pre-send-bar">
      {scanning && (
        <div className="flex items-center gap-2 rounded-panel border border-separator bg-surface px-3 py-2 text-ui-sm text-label-secondary">
          <Spinner
            size="sm"
            label={format(t.cloud.scanningFolder, {
              files: scanning.files,
              size: formatCloudBytes(scanning.bytes),
            })}
          />
        </div>
      )}

      {scanFailure && (
        <div data-testid="cloud-scan-failure">
          <InlineMessage
            tone="danger"
            action={(
              <Button size="sm" variant="secondary" onClick={scanFailure.onRescan}>
                {t.cloud.rescanFolder}
              </Button>
            )}
          >
            {format(t.cloud.scanFailed, { reason: scanFailure.reason })}
          </InlineMessage>
        </div>
      )}

      {summary && !space.fits && (
        <div data-testid="cloud-no-space-notice">
          <InlineMessage tone="danger">
            {format(t.cloud.notEnoughSpace, {
              needed: formatCloudBytes(space.neededBytes),
              free: formatCloudBytes(space.freeBytes),
            })}
          </InlineMessage>
        </div>
      )}

      {summary && (
        <div className="rounded-panel border border-separator bg-surface px-3 py-2 text-ui-sm text-label">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <span>{format(t.cloud.uploadSize, { size: formatCloudBytes(summary.totalBytes) })}</span>
            {estimatedSeconds !== null && (
              <span>{format(t.cloud.estimatedTime, { time: formatCloudDuration(estimatedSeconds, t.cloud) })}</span>
            )}
          </div>
          {summary.excluded.length > 0 && (
            <div className="mt-1">
              <Disclosure title={format(t.cloud.excludedFilesCount, { count: summary.excluded.length })}>
                <ul className="space-y-1 text-ui-sm text-label-secondary">
                  {summary.excluded.map((item) => (
                    <li key={item.path}>
                      <div className="truncate font-code text-mono">{item.path}</div>
                      {item.reason === 'nameConflict' && <div>{t.cloud.excludedNameConflict}</div>}
                    </li>
                  ))}
                </ul>
              </Disclosure>
            </div>
          )}
        </div>
      )}

      {permissionMode === 'standard' && (
        <InlineMessage tone="info">
          {t.cloud.standardModeWaitHint}
        </InlineMessage>
      )}

      {localOnlyConnectors.length > 0 && (
        <InlineMessage
          tone="warning"
          action={
            <div className="flex items-center gap-2">
              <Button size="sm" variant="secondary" disabled={!canSend || !space.fits} onClick={onContinueSend}>
                {t.cloud.continueSend}
              </Button>
              <Button size="sm" variant="plain" onClick={onUseThisComputer}>
                {t.cloud.useThisComputer}
              </Button>
            </div>
          }
        >
          {format(t.cloud.localOnlyConnectorsNotice, {
            names: localOnlyConnectors.map((item) => item.name).join('、'),
          })}
        </InlineMessage>
      )}
    </div>
  );
}

/** Connected wrapper mounted inside ChatInput only while cloud mode is active. */
export function ConnectedCloudPreSend({
  localFolderPath,
  hasCloudFolder,
  permissionMode,
  canSend,
  onSpaceBlockedChange,
  onLocalOnlyChange,
  onContinueSend,
  onUseThisComputer,
}: {
  localFolderPath: string | null;
  hasCloudFolder: boolean;
  permissionMode: PermissionMode;
  canSend: boolean;
  onSpaceBlockedChange: (blocked: boolean) => void;
  onLocalOnlyChange: (hasLocalOnly: boolean) => void;
  onContinueSend: () => void;
  onUseThisComputer: () => void;
}) {
  const { connection, snapshot } = useCloudConnection();
  const [scan, setScan] = useState<FolderScan | null>(null);
  const [estimate, setEstimate] = useState<UploadEstimate | null>(null);
  const [scanning, setScanning] = useState<ScanProgressInfo | null>(null);
  const [scanFailure, setScanFailure] = useState<FolderScanFailure | null>(null);
  /** Counts 「重新扫描」 presses: each one scans the folder again. */
  const [scanAttempt, setScanAttempt] = useState(0);
  const { t } = useI18n();

  const localOnlyConnectors = useMemo(
    () => (snapshot.server ? readLocalOnlyConnectors(snapshot.server) : []),
    [snapshot.server],
  );

  useEffect(() => {
    onLocalOnlyChange(localOnlyConnectors.length > 0);
  }, [localOnlyConnectors.length, onLocalOnlyChange]);

  const shouldScan = Boolean(localFolderPath && !hasCloudFolder && snapshot.status === 'connected' && snapshot.server);

  useEffect(() => {
    setScanFailure(null);
    if (!shouldScan || !localFolderPath) {
      setScan(null);
      setEstimate(null);
      setScanning(null);
      onSpaceBlockedChange(false);
      return;
    }

    let cancelled = false;
    let unlisten: (() => void) | undefined;
    setScanning({ root: localFolderPath, files: 0, bytes: 0 });
    void listen<ScanProgressInfo>('cloud-scan-progress', (event) => {
      if (!cancelled && event.payload?.root === localFolderPath) {
        setScanning(event.payload);
      }
    }).then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    });

    const deps = createCloudTaskDeps(connection);
    if (!deps) throw new Error('No cloud server is paired');
    // The scan and the server's free space and speed (a 2 second test the first time) run
    // together; the scanning line stays until both are known.
    void Promise.all([scanFolder(deps, localFolderPath), estimateUpload(deps)]).then(([folder, upload]) => {
      if (cancelled) return;
      setScanning(null);
      setScan(folder);
      setEstimate(upload);
      onSpaceBlockedChange(!checkSpace(folder.files, new Set(), upload.freeBytes).fits);
    }, (error: unknown) => {
      if (cancelled) return;
      setScanning(null);
      setScan(null);
      setEstimate(null);
      onSpaceBlockedChange(false);
      setScanFailure(folderScanFailure(error));
    });

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [shouldScan, localFolderPath, connection, onSpaceBlockedChange, scanAttempt]);

  if (snapshot.status !== 'connected' || !snapshot.server) return null;

  return (
    <CloudPreSendBar
      scan={scan}
      scanning={scanning}
      scanFailure={scanFailure && {
        reason: folderScanFailureReason(t, scanFailure),
        onRescan: () => setScanAttempt((attempt) => attempt + 1),
      }}
      freeBytes={estimate?.freeBytes ?? null}
      bytesPerSecond={estimate?.bytesPerSecond ?? null}
      permissionMode={permissionMode}
      localOnlyConnectors={localOnlyConnectors}
      canSend={canSend}
      onContinueSend={onContinueSend}
      onUseThisComputer={onUseThisComputer}
    />
  );
}
