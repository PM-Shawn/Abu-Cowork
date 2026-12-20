import { useCallback, useContext, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { RpcErrorCode } from '@abu/protocol';
import { format, useI18n } from '@/i18n';
import type { TranslationDict } from '@/i18n/types';
import { Button } from '@/components/ds/button';
import { useConfirm } from '@/components/ds/confirm-context';
import { Dialog } from '@/components/ds/dialog';
import { EmptyState } from '@/components/ds/empty-state';
import { Icon } from '@/components/ds/icon';
import { AppIcons } from '@/components/ds/icons';
import { InlineMessage } from '@/components/ds/inline-message';
import { Spinner } from '@/components/ds/spinner';
import { TextField } from '@/components/ds/text-field';
import { CloudHostError, isConnectionLoss } from '@/core/cloud/bridge';
import { CloudDisconnectedError, CloudRpcError, type PairedServer } from '@/core/cloud/client';
import { lastReadings, rememberReadings } from './cloudSettingsReadings';
import { CloudConnectionContext } from '@/hooks/useCloudConnection';
import { useCloudActionGuard } from './useCloudSettingsList';
import {
  addFilesToCloudFolder,
  createCloudFolder,
  deleteCloudFolder,
  deleteCloudFolderFile,
  listCloudFolderFiles,
  listCloudFolders,
  saveCloudFolderFile,
} from '@/core/cloud/cloudFolders';
import type { CloudTaskDeps } from '@/core/cloud/uploadPlan';
import { chooseSaveFolder } from '@/core/cloud/writeBack';
import { describedFailure, formatCloudBytes } from '@/core/cloud/cloudTaskRuntime';
import { useCloudTaskStore, type CloudFolderSummary } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';

interface CloudFolderFileItem {
  path: string;
  size: number;
  sha256: string;
  mtime: number;
  executable: boolean;
}

type FolderRead = { state: 'reading' } | { state: 'read'; files: CloudFolderFileItem[] } | { state: 'failed'; reason: string };

/** What the person reads about a failed cloud folder action; the words of the server or the main process stay in the console. */
function describeFailure(t: TranslationDict, error: unknown): string {
  if (isConnectionLoss(error)) return t.cloud.serverOffline;
  const described = describedFailure(error);
  if (described !== undefined) return described;
  console.error('[cloud] a cloud folder action failed', error);
  return t.cloud.failedUnexpected;
}

/**
 * 「设置 → 云端」 cloud folders management (PRD S11):
 * create a cloud folder, view its files, upload files, download files to this computer, and delete.
 */
export default function CloudFoldersPanel({ deps, revision, server, connected = true }: {
  deps: CloudTaskDeps; revision: number; server?: PairedServer; connected?: boolean;
}) {
  const { t } = useI18n();
  const confirm = useConfirm();
  const currentConnection = useCloudActionGuard(useContext(CloudConnectionContext), deps, revision);
  const addToast = useToastStore((s) => s.addToast);
  const setGlobalCloudFolders = useCloudTaskStore((s) => s.setCloudFolders);
  const [folders, setFolders] = useState<CloudFolderSummary[] | null>(() =>
    !connected && server ? lastReadings(server)?.folders ?? null : null);
  // Why the list of folders could not be read, until a read succeeds.
  const [foldersFailure, setFoldersFailure] = useState<string | null>(null);
  const [selectedFolderId, setSelectedFolderId] = useState<string | null>(null);
  // The latest read of each folder, kept per folder: a read arriving for a folder no longer in view
  // stays with that folder. A folder is being read, read (its files) or could not be read (why).
  const [listed, setListed] = useState<Record<string, FolderRead>>({});
  const reads = useRef({ count: 0, latest: new Map<string, number>() });
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [creating, setCreating] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const nameFieldId = useId();
  const formId = useId();
  const deletingRef = useRef(false);
  const folderRead = useRef<Promise<CloudFolderSummary[]> | null>(null);
  const [deleting, setDeleting] = useState(false);
  const failureText = (error: unknown) => describeFailure(t, error);

  const checkTransfer = () => {
    if (!currentConnection()) throw new CloudDisconnectedError();
  };
  const [retrying, setRetrying] = useState(false);
  const showFolders = useCallback(async () => {
    setRetrying(true);
    const request = listCloudFolders(deps);
    folderRead.current = request;
    const [result] = await Promise.allSettled([request]);
    if (folderRead.current !== request || !currentConnection(false)) return null;
    setRetrying(false);
    if (result.status === 'rejected') {
      setFoldersFailure(describeFailure(t, result.reason));
      return null;
    }
    const list = result.value;
    setFolders(list);
    setGlobalCloudFolders(list);
    setFoldersFailure(null);
    return list;
  }, [deps, setGlobalCloudFolders, currentConnection, t]);

  /**
   * Reads the files of a folder. A folder the server no longer holds (deleted on another device)
   * reads the list of folders again, which no longer shows it; any other failure says why in place
   * of the files, with 重试.
   */
  const reloadFiles = useCallback(async (folderId: string) => {
    const read = ++reads.current.count;
    reads.current.latest.set(folderId, read);
    // A list already shown stays while it is read again; a failure gives way to the loading line.
    setListed((current) => (current[folderId]?.state === 'read' ? current : { ...current, [folderId]: { state: 'reading' } }));
    // An earlier read that ends after a later one leaves the later outcome.
    const latest = () => reads.current.latest.get(folderId) === read;
    const outcome = await listCloudFolderFiles(deps, folderId).then((files) => ({ files }), (error: unknown) => ({ error }));
    if (!latest() || !currentConnection(false)) return;
    if ('files' in outcome) {
      setListed((current) => ({ ...current, [folderId]: { state: 'read', files: outcome.files } }));
      return outcome.files;
    }
    const { error } = outcome;
    if (error instanceof CloudRpcError && error.code === RpcErrorCode.notFound) {
      const list = await showFolders();
      if (!latest()) return;
      if (list && !list.some((folder) => folder.id === folderId)) {
        setListed(({ [folderId]: _gone, ...rest }) => rest);
        setSelectedFolderId((current) => (current === folderId ? null : current));
        setErrorText(t.cloud.cloudFolderGone);
        return;
      }
    }
    setListed((current) => ({ ...current, [folderId]: { state: 'failed', reason: describeFailure(t, error) } }));
  }, [deps, showFolders, t, currentConnection]);

  useEffect(() => {
    if (connected) void showFolders();
  }, [showFolders, revision, connected]);

  useEffect(() => {
    if (connected && server && folders) rememberReadings(server, { folders });
  }, [connected, server, folders]);

  const selectedFolder = folders?.find((folder) => folder.id === selectedFolderId) ?? null;
  const visibleId = selectedFolder?.id;
  useEffect(() => {
    if (connected && visibleId) void reloadFiles(visibleId);
  }, [connected, visibleId, reloadFiles]);
  const selectedRead = selectedFolderId ? listed[selectedFolderId] : undefined;

  const handleCreate = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = newName.trim();
    if (!createOpen || creating || !trimmed || !currentConnection()) return;
    setCreating(true);
    setErrorText(null);
    try {
      const folderId = await createCloudFolder(deps, trimmed);
      setSelectedFolderId(folderId);
      setNewName('');
      setCreateOpen(false);
      if (currentConnection(false)) await showFolders();
    } catch (error) {
      setErrorText(failureText(error));
    } finally {
      setCreating(false);
    }
  };

  const handleDeleteFolder = async (folder: CloudFolderSummary) => {
    if (deletingRef.current) return;
    const yes = await confirm({
      title: t.cloud.deleteCloudFolderTitle,
      message: format(t.cloud.deleteCloudFolderMessage, { name: folder.name }),
      confirmLabel: t.common.delete,
      tone: 'danger',
    });
    if (!yes || deletingRef.current || !currentConnection()) return;
    deletingRef.current = true;
    setDeleting(true);
    setBusyId(folder.id);
    setErrorText(null);
    try {
      const list = await showFolders();
      if (!currentConnection() || !list?.some(row => row.id === folder.id && row.createdAt === folder.createdAt && row.name === folder.name)) return;
      await deleteCloudFolder(deps, folder.id);
      if (selectedFolderId === folder.id) setSelectedFolderId(null);
      if (currentConnection(false)) await showFolders();
    } catch (error) {
      if (error instanceof CloudRpcError && error.code === RpcErrorCode.invalidParams) {
        setErrorText(t.cloud.cloudFolderInUse);
      } else {
        setErrorText(failureText(error));
      }
    } finally {
      deletingRef.current = false;
      setDeleting(false);
      setBusyId(null);
    }
  };

  const handleUploadFiles = async () => {
    if (!selectedFolderId || uploading) return;
    const picked = await openDialog({
      directory: false,
      multiple: true,
      title: t.cloud.uploadFiles,
    });
    if (!picked) return;
    const paths = Array.isArray(picked) ? picked : [picked];
    if (paths.length === 0 || !currentConnection()) return;
    setUploading(true);
    setErrorText(null);
    try {
      await addFilesToCloudFolder(deps, selectedFolderId, paths, undefined, checkTransfer);
      if (currentConnection(false)) await reloadFiles(selectedFolderId);
    } catch (error) {
      if (error instanceof CloudHostError && error.code === 'excluded') {
        setErrorText(t.cloud.cloudFileExcluded);
      } else if (error instanceof CloudRpcError && error.code === RpcErrorCode.nameTakenBySpelling) {
        // The cloud folder holds the name in another spelling.
        setErrorText(format(t.cloud.uploadFailed, { reason: t.cloud.excludedNameConflict }));
      } else if (error instanceof CloudRpcError && error.code === RpcErrorCode.nameTakenByFolder) {
        setErrorText(format(t.cloud.uploadFailed, { reason: t.cloud.nameTakenByFolder }));
      } else if (error instanceof CloudRpcError && error.code === RpcErrorCode.nameTakenByFile) {
        setErrorText(format(t.cloud.uploadFailed, { reason: t.cloud.nameTakenByFile }));
      } else {
        setErrorText(failureText(error));
      }
    } finally {
      setUploading(false);
    }
  };

  /** A file of the list shown is no longer in its folder: the message says so and the folder is read again. */
  const fileFailure = (folderId: string, error: unknown) => {
    if (error instanceof CloudRpcError && error.code === RpcErrorCode.notFound) {
      setErrorText(t.cloud.cloudFileGone);
      if (currentConnection(false)) void reloadFiles(folderId);
      return;
    }
    setErrorText(failureText(error));
  };

  // `folderId` is the folder of the list the file was chosen from.
  const handleDownloadFile = async (folderId: string, file: CloudFolderFileItem) => {
    if (busyId) return;
    const folder = await chooseSaveFolder(deps, t.cloud.downloadToComputer);
    if (folder === null || !currentConnection()) return;
    setBusyId(`download:${file.path}`);
    setErrorText(null);
    try {
      const savedName = await saveCloudFolderFile(deps, {
        folderId,
        path: file.path,
        sha256: file.sha256,
        executable: file.executable,
        folder,
      }, checkTransfer);
      addToast({ type: 'success', title: format(t.cloud.savedFileNotice, { name: savedName }) });
    } catch (error) {
      fileFailure(folderId, error);
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteFile = async (folderId: string, file: CloudFolderFileItem) => {
    if (deletingRef.current) return;
    const yes = await confirm({
      title: t.cloud.deleteCloudFileTitle,
      message: format(t.cloud.deleteCloudFileMessage, { name: file.path }),
      confirmLabel: t.common.delete,
      tone: 'danger',
    });
    if (!yes || deletingRef.current || !currentConnection()) return;
    deletingRef.current = true;
    setDeleting(true);
    setBusyId(`delete:${file.path}`);
    setErrorText(null);
    try {
      const files = await reloadFiles(folderId);
      if (!currentConnection() || !files?.some(row => row.path === file.path && row.sha256 === file.sha256
        && row.mtime === file.mtime && row.size === file.size && row.executable === file.executable)) return;
      await deleteCloudFolderFile(deps, folderId, file.path);
      if (currentConnection(false)) await reloadFiles(folderId);
    } catch (error) {
      fileFailure(folderId, error);
    } finally {
      deletingRef.current = false;
      setDeleting(false);
      setBusyId(null);
    }
  };

  return (
    <section aria-labelledby="cloud-folders-title" className="space-y-2" data-testid="cloud-folders-panel">
      <div className="flex items-center justify-between gap-3">
        <h4 id="cloud-folders-title" className="text-ui font-medium text-label">{t.cloud.cloudFolders}</h4>
        <Button
          size="sm"
          variant="secondary"
          disabled={!connected || deleting}
          icon={AppIcons.newFolder}
          onClick={() => {
            setErrorText(null);
            setNewName('');
            setCreateOpen(true);
          }}
        >
          {t.cloud.newCloudFolder}
        </Button>
      </div>

      {errorText && <InlineMessage tone="danger">{errorText}</InlineMessage>}

      {foldersFailure !== null && (
        <div data-testid="cloud-folders-failure">
          <InlineMessage
            tone="danger"
            action={<Button size="sm" variant="secondary" busy={retrying} onClick={() => void showFolders()}>{t.common.retry}</Button>}
          >
            {folders ? format(t.cloud.staleList, { reason: format(t.cloud.cloudFoldersReadFailed, { reason: foldersFailure }) })
              : format(t.cloud.cloudFoldersReadFailed, { reason: foldersFailure })}
          </InlineMessage>
        </div>
      )}
      {folders === null ? (
        !foldersFailure && <Spinner bounded size="sm" label={t.common.loading} />
      ) : folders.length === 0 ? (
        <EmptyState icon={AppIcons.folder} title={t.cloud.noCloudFolders} />
      ) : (
        <ul className="divide-y divide-separator rounded-panel border border-separator bg-surface" data-testid="cloud-folders-list">
          {folders.map((folder) => {
            const active = folder.id === selectedFolderId;
            return (
              <li key={folder.id} className="flex items-center justify-between gap-2 px-4 py-2">
                <Button
                  variant="plain"
                  size="sm"
                  icon={active ? AppIcons.folderOpen : AppIcons.folder}
                  aria-expanded={active}
                  disabled={!connected}
                  className={active ? 'bg-fill-selected text-label' : 'text-label'}
                  onClick={() => setSelectedFolderId(active ? null : folder.id)}
                >
                  {folder.name}
                  <Icon icon={active ? AppIcons.expand : AppIcons.disclose} size="sm" />
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  busy={busyId === folder.id}
                  disabled={!connected || !!foldersFailure || (deleting && busyId !== folder.id)}
                  onClick={() => void handleDeleteFolder(folder)}
                >
                  {t.common.delete}
                </Button>
              </li>
            );
          })}
        </ul>
      )}

      {selectedFolder && (
        <div className="space-y-2 rounded-panel border border-separator bg-surface px-4 py-3" data-testid="cloud-folder-files-panel">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-ui font-medium text-label">
              <Icon icon={AppIcons.cloud} size="sm" className="text-label-secondary" />
              <span>{selectedFolder.name}</span>
            </div>
            <Button
              size="sm"
              variant="secondary"
              icon={AppIcons.upload}
              busy={uploading}
              disabled={!connected || deleting || !!foldersFailure}
              onClick={() => void handleUploadFiles()}
            >
              {t.cloud.uploadFiles}
            </Button>
          </div>

          {selectedRead?.state === 'failed' ? (
            <div data-testid="cloud-folder-files-failure">
              <InlineMessage
                tone="danger"
                action={<Button size="sm" variant="secondary" onClick={() => void reloadFiles(selectedFolder.id)}>{t.common.retry}</Button>}
              >
                {format(t.cloud.cloudFolderFilesReadFailed, { reason: selectedRead.reason })}
              </InlineMessage>
            </div>
          ) : selectedRead?.state !== 'read' ? (
            <Spinner bounded size="sm" label={t.common.loading} />
          ) : selectedRead.files.length === 0 ? (
            <EmptyState icon={AppIcons.file} title={t.cloud.cloudFolderEmpty} />
          ) : (
            <ul className="divide-y divide-separator" aria-label={selectedFolder.name} data-testid="cloud-folder-files">
              {selectedRead.files.map((file) => (
                <li key={file.path} className="flex items-center gap-3 py-2 text-ui-sm text-label">
                  <span className="min-w-0 flex-1 truncate">{file.path}</span>
                  <span className="shrink-0 text-label-tertiary">{formatCloudBytes(file.size)}</span>
                  <Button
                    size="sm"
                    variant="secondary"
                    busy={busyId === `download:${file.path}`}
                    onClick={() => void handleDownloadFile(selectedFolder.id, file)}
                  >
                    {t.cloud.downloadToComputer}
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    busy={busyId === `delete:${file.path}`}
                    disabled={!connected || !!foldersFailure || (deleting && busyId !== `delete:${file.path}`)}
                    onClick={() => void handleDeleteFile(selectedFolder.id, file)}
                  >
                    {t.common.delete}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <Dialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        title={t.cloud.newCloudFolder}
        size="sm"
        dirty={newName.trim().length > 0}
        busy={creating}
        footer={<>
          <Button variant="secondary" onClick={() => setCreateOpen(false)}>{t.common.cancel}</Button>
          <Button variant="primary" type="submit" form={formId} busy={creating} disabled={newName.trim().length === 0}>
            {t.cloud.createFolderAction}
          </Button>
        </>}
      >
        <form id={formId} onSubmit={(event) => void handleCreate(event)}>
          <div className="space-y-1.5">
            <label htmlFor={nameFieldId} className="block text-ui-sm font-medium text-label">
              {t.cloud.cloudFolderName}
            </label>
            <TextField
              id={nameFieldId}
              value={newName}
              placeholder={t.cloud.cloudFolderNamePlaceholder}
              onChange={(event) => setNewName(event.target.value)}
              autoFocus
            />
          </div>
        </form>
      </Dialog>
    </section>
  );
}
