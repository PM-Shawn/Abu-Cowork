/**
 * Cloud folders (S11): folders that stay on the server for tasks that use the same material
 * again, and for scheduled tasks that run while the computer is off. The person creates one,
 * adds files from this computer, looks at them, saves them back and deletes them.
 */
import type { BulkUploadAck } from '@abu/protocol';
import { attachmentFolder, type CloudAttachment } from './attachments';
import { requireUploaded, type CloudTaskDeps } from './uploadPlan';

export interface PickedFile {
  token: string;
  name: string;
  size: number;
  sha256: string;
  mtime: number;
  executable: boolean;
}

export const listCloudFolders = async (deps: CloudTaskDeps) => (await deps.call('cloudFolders.list', {})).items;

export async function createCloudFolder(deps: CloudTaskDeps, name: string): Promise<string> {
  const { folderId } = await deps.call('cloudFolders.create', { name, clientRequestId: deps.newRequestId() });
  return folderId;
}

/** Refused (`invalidParams`) while a task that uses the folder is queued, running or waiting. */
export async function deleteCloudFolder(deps: CloudTaskDeps, folderId: string): Promise<void> {
  await deps.call('cloudFolders.delete', { folderId, clientRequestId: deps.newRequestId() });
}

export const listCloudFolderFiles = async (deps: CloudTaskDeps, folderId: string) =>
  (await deps.call('cloudFolders.files.list', { folderId })).items;

/**
 * Adds files of this computer to a cloud folder, at the top of it under their own names; a
 * file of the same name is replaced. Sensitive files (tech plan §11.1) are refused by the main
 * process with the code `excluded`. A file the server refuses once its bytes arrived (the folder
 * holds another spelling of its name) is the `CloudRpcError` of that refusal, and is not sent again.
 */
export async function addFilesToCloudFolder(deps: CloudTaskDeps, folderId: string, paths: string[],
  onFile: (file: PickedFile) => void = () => {}, check?: () => void): Promise<PickedFile[]> {
  const added: PickedFile[] = [];
  for (const path of paths) {
    check?.();
    const file = await putFile(deps, folderId, path, (name) => name, check);
    added.push(file);
    onFile(file);
  }
  return added;
}

/** Sends one file of this computer to `target(its name)` in a cloud folder. */
async function putFile(deps: CloudTaskDeps, folderId: string, source: string, target: (name: string) => string, check?: () => void): Promise<PickedFile> {
  const file = await deps.host<PickedFile>('file.describe', { serverId: deps.serverId, path: source });
  check?.();
  const offer = await deps.call('cloudFolders.files.put', {
    folderId, path: target(file.name), size: file.size, sha256: file.sha256, mtime: file.mtime, executable: file.executable,
    clientRequestId: deps.newRequestId(),
  });
  check?.();
  requireUploaded(await deps.host<BulkUploadAck>('file.send', { serverId: deps.serverId, token: file.token, header: offer }));
  return file;
}

/** The attachments of a task that works in a cloud folder, into the task's own `.abu-attachments/<group>/`. */
export async function addAttachmentsToCloudFolder(deps: CloudTaskDeps, folderId: string, attachments: CloudAttachment[], group: string): Promise<PickedFile[]> {
  const put: PickedFile[] = [];
  for (const attachment of attachments) {
    put.push(await putFile(deps, folderId, attachment.source, () => `${attachmentFolder(group)}/${attachment.name}`));
  }
  return put;
}

/** Saves a file of a cloud folder into a folder the person picked (`chooseSaveFolder`); returns the name it got. */
export async function saveCloudFolderFile(deps: CloudTaskDeps, input: { folderId: string; path: string; sha256: string; executable: boolean; folder: string }, check?: () => void) {
  const offer = await deps.call('cloudFolders.files.get', { folderId: input.folderId, path: input.path });
  check?.();
  const placed = await deps.host<{ placed: true; path: string }>('file.save', {
    serverId: deps.serverId, group: input.folderId, sha256: input.sha256, header: offer,
    folder: input.folder, name: input.path.split('/').pop()!, executable: input.executable,
  });
  return placed.path;
}

export async function deleteCloudFolderFile(deps: CloudTaskDeps, folderId: string, path: string): Promise<void> {
  await deps.call('cloudFolders.files.delete', { folderId, path, clientRequestId: deps.newRequestId() });
}
