import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { RpcErrorCode } from '@abu/protocol';
import { format, useI18n } from '@/i18n';
import { Button } from '@/components/ds/button';
import { useConfirm } from '@/components/ds/confirm-context';
import { Dialog } from '@/components/ds/dialog';
import { EmptyState } from '@/components/ds/empty-state';
import { Icon } from '@/components/ds/icon';
import { AppIcons } from '@/components/ds/icons';
import { InlineMessage } from '@/components/ds/inline-message';
import { Spinner } from '@/components/ds/spinner';
import { TextField } from '@/components/ds/text-field';
import { CloudHostError } from '@/core/cloud/bridge';
import { CloudDisconnectedError, CloudRpcError } from '@/core/cloud/client';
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

/**
 * 「设置 → 云端」 cloud folders management (PRD S11):
 * create a cloud folder, view its files, upload files, download files to this computer, and delete.
 */
export default function CloudFoldersPanel({ deps, revision }: { deps: CloudTaskDeps; revision: number }) {
  const { t } = useI18n();
  const confirm = useConfirm();
  const addToast = useToastStore((s) => s.addToast);
  const setGlobalCloudFolders = useCloudTaskStore((s) => s.setCloudFolders);
  const [folders, setFolders] = useState<CloudFolderSummary[] | null>(null);
  const [selectedFolderId, setSelectedFolderId] = useState<string | null>(null);
  // The latest list read of each folder: a list arriving for a folder no longer in view stays with that folder.
  const [listed, setListed] = useState<Record<string, CloudFolderFileItem[]>>({});
  const reads = useRef({ count: 0, latest: new Map<string, number>() });
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [creating, setCreating] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const nameFieldId = useId();
  const deletingRef = useRef(false);
  const failureText = (error: unknown) => {
    if (error instanceof CloudDisconnectedError) return t.cloud.serverOffline;
    const described = describedFailure(error);
    if (described !== undefined) return described;
    // The words of the server or the main process stay in the console.
    console.error('[cloud] a cloud folder action failed', error);
    return t.cloud.failedUnexpected;
  };

  const reloadFolders = useCallback(async () => {
    const list = await listCloudFolders(deps);
    setFolders(list);
    setGlobalCloudFolders(list);
    return list;
  }, [deps, setGlobalCloudFolders]);

  const reloadFiles = useCallback(async (folderId: string) => {
    const read = ++reads.current.count;
    reads.current.latest.set(folderId, read);
    const items = await listCloudFolderFiles(deps, folderId);
    // An earlier read that ends after a later one leaves the later list.
    if (reads.current.latest.get(folderId) !== read) return;
    setListed((current) => ({ ...current, [folderId]: items }));
  }, [deps]);

  useEffect(() => {
    void reloadFolders();
  }, [reloadFolders, revision]);

  useEffect(() => {
    if (selectedFolderId) void reloadFiles(selectedFolderId);
  }, [selectedFolderId, reloadFiles]);

  const selectedFolder = folders?.find((folder) => folder.id === selectedFolderId) ?? null;
  const files = selectedFolderId ? listed[selectedFolderId] : undefined;

  const handleCreate = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = newName.trim();
    if (creating || !trimmed) return;
    setCreating(true);
    setErrorText(null);
    try {
      const folderId = await createCloudFolder(deps, trimmed);
      await reloadFolders();
      setSelectedFolderId(folderId);
      setNewName('');
      setCreateOpen(false);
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
    if (!yes) return;
    deletingRef.current = true;
    setBusyId(folder.id);
    setErrorText(null);
    try {
      await deleteCloudFolder(deps, folder.id);
      if (selectedFolderId === folder.id) setSelectedFolderId(null);
      await reloadFolders();
    } catch (error) {
      if (error instanceof CloudRpcError && error.code === RpcErrorCode.invalidParams) {
        setErrorText(t.cloud.cloudFolderInUse);
      } else {
        setErrorText(failureText(error));
      }
    } finally {
      deletingRef.current = false;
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
    if (paths.length === 0) return;
    setUploading(true);
    setErrorText(null);
    try {
      await addFilesToCloudFolder(deps, selectedFolderId, paths);
      await reloadFiles(selectedFolderId);
    } catch (error) {
      if (error instanceof CloudHostError && error.code === 'excluded') {
        setErrorText(t.cloud.cloudFileExcluded);
      } else if (error instanceof CloudRpcError && error.code === RpcErrorCode.invalidParams) {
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
      void reloadFiles(folderId);
      return;
    }
    setErrorText(failureText(error));
  };

  // `folderId` is the folder of the list the file was chosen from.
  const handleDownloadFile = async (folderId: string, file: CloudFolderFileItem) => {
    if (busyId) return;
    const folder = await chooseSaveFolder(deps, t.cloud.downloadToComputer);
    if (folder === null) return;
    setBusyId(`download:${file.path}`);
    setErrorText(null);
    try {
      const savedName = await saveCloudFolderFile(deps, {
        folderId,
        path: file.path,
        sha256: file.sha256,
        executable: file.executable,
        folder,
      });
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
    if (!yes) return;
    deletingRef.current = true;
    setBusyId(`delete:${file.path}`);
    setErrorText(null);
    try {
      await deleteCloudFolderFile(deps, folderId, file.path);
      await reloadFiles(folderId);
    } catch (error) {
      fileFailure(folderId, error);
    } finally {
      deletingRef.current = false;
      setBusyId(null);
    }
  };

  return (
    <section aria-labelledby="cloud-folders-title" className="space-y-3" data-testid="cloud-folders-panel">
      <div className="flex items-center justify-between gap-3">
        <h4 id="cloud-folders-title" className="text-ui font-medium text-label">{t.cloud.cloudFolders}</h4>
        <Button
          size="sm"
          variant="primary"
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

      {folders === null ? (
        <Spinner size="sm" label={t.common.loading} />
      ) : folders.length === 0 ? (
        <EmptyState icon={AppIcons.folder} title={t.cloud.noCloudFolders} />
      ) : (
        <ul className="divide-y divide-separator rounded-panel border border-separator bg-surface" data-testid="cloud-folders-list">
          {folders.map((folder) => {
            const active = folder.id === selectedFolderId;
            return (
              <li key={folder.id} className="flex items-center justify-between gap-2 px-3 py-2">
                <Button
                  variant="plain"
                  size="sm"
                  icon={active ? AppIcons.folderOpen : AppIcons.folder}
                  className={active ? 'bg-fill-selected text-label' : 'text-label'}
                  onClick={() => setSelectedFolderId(active ? null : folder.id)}
                >
                  {folder.name}
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  busy={busyId === folder.id}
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
        <div className="space-y-2 rounded-panel border border-separator bg-surface p-3" data-testid="cloud-folder-files-panel">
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
              onClick={() => void handleUploadFiles()}
            >
              {t.cloud.uploadFiles}
            </Button>
          </div>

          {!files ? (
            <Spinner size="sm" label={t.common.loading} />
          ) : files.length === 0 ? (
            <p className="py-3 text-ui-sm text-label-secondary">{t.cloud.cloudFolderEmpty}</p>
          ) : (
            <ul className="divide-y divide-separator" aria-label={selectedFolder.name} data-testid="cloud-folder-files">
              {files.map((file) => (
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
      >
        <form className="space-y-4" onSubmit={(event) => void handleCreate(event)}>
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
          <div className="flex justify-end gap-2">
            <Button variant="plain" onClick={() => setCreateOpen(false)}>
              {t.common.cancel}
            </Button>
            <Button variant="primary" type="submit" busy={creating} disabled={newName.trim().length === 0}>
              {t.cloud.createFolderAction}
            </Button>
          </div>
        </form>
      </Dialog>
    </section>
  );
}
