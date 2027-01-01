/**
 * The finished files of a cloud task, as its replies show them. A task that works in a folder of
 * this computer has them in that folder after the write-back (`writtenBackPath`). A task without
 * one keeps them on the server: a reply shows them from the server's list, a preview reads a copy
 * kept with the conversation (`keepResultFile`), and 「保存到电脑」 puts one where the person picks.
 */
import type { PresentedFile } from '@/utils/presentedFiles';
import { CLOUD_WORKSPACE, isCloudAttachmentPath } from './attachments';
import { saveCloudFolderFile } from './cloudFolders';
import type { CloudTaskDeps } from './uploadPlan';
import type { FileChange } from './uploadRecords';
import { saveResultFile } from './writeBack';

/** A file the server holds for a task, by its path in the task's folder. */
export interface CloudResultFile {
  path: string;
  size: number;
  sha256: string;
  executable: boolean;
  /** The cloud folder that holds it; absent for a file of the task's own folder. */
  folderId?: string;
}

/** A result file as a reply shows it. */
export interface CloudReplyFile extends CloudResultFile {
  description?: string;
}

/** The files a list of results offers to save: what the task created or changed. */
export function resultFilesOf(changes: readonly FileChange[]): CloudResultFile[] {
  return changes.flatMap((change) => (change.kind === 'deleted' || change.linkTarget !== undefined || isCloudAttachmentPath(change.path)
    ? [] : [{ path: change.path, size: change.size, sha256: change.newSha256, executable: change.executable }]));
}

/** The path inside the task's folder that a path of the task's environment names; null for one outside it. */
export function workspaceRelativePath(path: string): string | null {
  return path.startsWith(`${CLOUD_WORKSPACE}/`) ? path.slice(CLOUD_WORKSPACE.length + 1) : null;
}

/**
 * Where a presented file is on this computer once the task's results are written back into
 * `root`: under its own path, or under the name of the cloud version when that was saved aside.
 * A file outside the task's folder has no place here.
 */
export function writtenBackPath(path: string, root: string, asideNames: Readonly<Record<string, string>>): string | null {
  const relative = workspaceRelativePath(path);
  return relative === null ? null : `${root.replace(/[/\\]+$/u, '')}/${asideNames[relative] ?? relative}`;
}

/**
 * The result files a reply shows, in the order it presented them. The task's last reply also
 * shows the files of the task's own folder that no reply presented, so every result can be saved.
 * `presentedAnywhere` is what all replies presented; null for a reply that is not the last one.
 */
export function replyFiles(
  presented: readonly PresentedFile[], files: readonly CloudResultFile[], presentedAnywhere: readonly PresentedFile[] | null,
): CloudReplyFile[] {
  const byPath = new Map(files.map((file) => [file.path, file]));
  const shown = presented.flatMap(({ path, description }) => {
    const file = byPath.get(workspaceRelativePath(path) ?? '');
    return file ? [description === undefined ? file : { ...file, description }] : [];
  });
  if (!presentedAnywhere) return shown;
  const named = new Set(presentedAnywhere.map((file) => workspaceRelativePath(file.path)));
  return [...shown, ...files.filter((file) => file.folderId === undefined && !named.has(file.path))];
}

const nameOf = (file: CloudResultFile) => file.path.split('/').pop()!;

/**
 * A copy of a result file kept with the conversation `localId` on this computer, for its
 * preview; downloaded the first time, and read from this computer afterwards, also while the
 * server cannot be reached. Returns the copy's path, or null for one to download while `online`
 * says that the server cannot be reached.
 */
export async function keepResultFile(
  deps: CloudTaskDeps, cloudId: string, localId: string, file: CloudResultFile, online: () => boolean,
): Promise<string | null> {
  const copy = { serverId: deps.serverId, localConversationId: localId, name: nameOf(file) };
  const kept = await deps.host<string | null>('file.keep', { ...copy, sha256: file.sha256 });
  if (kept !== null) return kept;
  if (!online()) return null;
  if (file.folderId !== undefined) {
    const header = await deps.call('cloudFolders.files.get', { folderId: file.folderId, path: file.path });
    return deps.host<string>('file.keep', { ...copy, sha256: file.sha256, header });
  }
  // A later run may have written the file since it was listed: the copy is the version offered now.
  const { revision: _revision, size: _size, sha256, ...header } = await deps.call('results.get', { conversationId: cloudId, path: file.path });
  return deps.host<string>('file.keep', { ...copy, sha256, header });
}

/** Saves a result file into a folder the person picked (`chooseSaveFolder`); returns the name it got. */
export function saveCloudFile(deps: CloudTaskDeps, cloudId: string, file: CloudResultFile, folder: string): Promise<string> {
  const { path, size, sha256, executable, folderId } = file;
  return folderId !== undefined
    ? saveCloudFolderFile(deps, { folderId, path, sha256, executable, folder })
    : saveResultFile(deps, { conversationId: cloudId, change: { kind: 'created', path, size, newSha256: sha256, executable }, folder });
}
