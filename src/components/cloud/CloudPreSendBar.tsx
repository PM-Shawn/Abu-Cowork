import { useEffect, useMemo, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { format, useI18n } from '@/i18n';
import { Button } from '@/components/ds/button';
import { Disclosure } from '@/components/ds/disclosure';
import { InlineMessage } from '@/components/ds/inline-message';
import { Spinner } from '@/components/ds/spinner';
import type { PermissionMode } from '@/core/permissions/permissionMode';
import { checkSpace, describeScan, estimateUploadSeconds } from '@/core/cloud/uploadPlan';
import type { FolderScan } from '@/core/cloud/uploadRecords';
import {
  createCloudTaskDeps,
  DEFAULT_UPLOAD_BYTES_PER_SECOND,
  formatCloudBytes,
  formatCloudDuration,
  previewCloudFolderUpload,
  readLocalOnlyConnectors,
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
  freeBytes: number | null;
  bytesPerSecond: number;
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
  const space = summary && freeBytes !== null ? checkSpace(summary.totalBytes, freeBytes) : { fits: true as const };
  const estimatedSeconds = summary && summary.totalBytes > 0
    ? estimateUploadSeconds(summary.totalBytes, bytesPerSecond)
    : summary
      ? 1
      : null;

  const hasContent = Boolean(
    scanning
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
                    <li key={item.path} className="truncate font-code text-mono">
                      {item.path}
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
  model,
  canSend,
  onSpaceBlockedChange,
  onLocalOnlyChange,
  onContinueSend,
  onUseThisComputer,
}: {
  localFolderPath: string | null;
  hasCloudFolder: boolean;
  permissionMode: PermissionMode;
  model: { providerId: string; modelId: string };
  canSend: boolean;
  onSpaceBlockedChange: (blocked: boolean) => void;
  onLocalOnlyChange: (hasLocalOnly: boolean) => void;
  onContinueSend: () => void;
  onUseThisComputer: () => void;
}) {
  const { connection, snapshot } = useCloudConnection();
  const [scan, setScan] = useState<FolderScan | null>(null);
  const [freeBytes, setFreeBytes] = useState<number | null>(null);
  const [scanning, setScanning] = useState<ScanProgressInfo | null>(null);

  const localOnlyConnectors = useMemo(
    () => (snapshot.server ? readLocalOnlyConnectors(snapshot.server) : []),
    [snapshot.server],
  );

  useEffect(() => {
    onLocalOnlyChange(localOnlyConnectors.length > 0);
  }, [localOnlyConnectors.length, onLocalOnlyChange]);

  const shouldScan = Boolean(localFolderPath && !hasCloudFolder && snapshot.status === 'connected' && snapshot.server);

  useEffect(() => {
    if (!shouldScan || !localFolderPath) {
      setScan(null);
      setFreeBytes(null);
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
    void previewCloudFolderUpload(deps, localFolderPath, {
      message: 'preview',
      permissionMode,
      model: { providerId: model.providerId, modelId: model.modelId },
    }).then((preview) => {
      if (cancelled) return;
      setScanning(null);
      setScan(preview.scan);
      setFreeBytes(preview.freeBytes);
      onSpaceBlockedChange(!checkSpace(preview.totalBytes, preview.freeBytes).fits);
    });

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [shouldScan, localFolderPath, connection, permissionMode, model.providerId, model.modelId, onSpaceBlockedChange]);

  if (snapshot.status !== 'connected' || !snapshot.server) return null;

  return (
    <CloudPreSendBar
      scan={scan}
      scanning={scanning}
      freeBytes={freeBytes}
      bytesPerSecond={DEFAULT_UPLOAD_BYTES_PER_SECOND}
      permissionMode={permissionMode}
      localOnlyConnectors={localOnlyConnectors}
      canSend={canSend}
      onContinueSend={onContinueSend}
      onUseThisComputer={onUseThisComputer}
    />
  );
}
