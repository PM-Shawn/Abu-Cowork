/**
 * Starting a task in the cloud (tech plan §11.1, S3): the folder is scanned in the main
 * process, sent in 4 MiB chunks the server does not have yet, committed, and only then the task
 * is queued. Every step is kept in the main process's records, so an upload that stopped (the
 * computer slept, the app quit) goes on from where it was with `resumeCloudTasks`.
 */
import { methods, RpcErrorCode, uploadChunkSizes, uploadSpaceNeeded, type BulkUploadAck } from '@abu/protocol';
import type { z } from 'zod';
import type { ImageEditRequest } from '@/types/media';
import { CloudDisconnectedError, CloudRpcError, type CloudClient } from './client';
import type { CloudAction } from './bridge';
import { attachmentFolder, messageWithAttachments, planCloudAttachments, type CloudAttachment } from './attachments';
import { addAttachmentsToCloudFolder, type PickedFile } from './cloudFolders';
import { uploadBytes, uploadScans, type CloudTaskRequest, type FolderScan, type UploadPatch, type UploadRecord } from './uploadRecords';

export { UPLOAD_EXCLUDED_NAMES } from './uploadExclusions';

/** What a cloud task needs from the connection and from the main process. */
export interface CloudTaskDeps {
  dataEpoch?: string;
  /** A desktop connection can change while the main process is preparing the upload. */
  checkCreateConnection?: () => void;
  call: CloudClient['call'];
  host: <T>(action: CloudAction, request: Record<string, unknown>) => Promise<T>;
  serverId: string;
  deviceId: string;
  newRequestId: () => string;
}

export interface UploadProgress {
  phase: 'uploading' | 'committing' | 'creating';
  sentBytes: number;
  totalBytes: number;
}

type CreatedGoal = NonNullable<z.output<(typeof methods)['tasks.create']['result']>['goal']>;

export type SendResult =
  | { status: 'created'; conversationId: string; queuePosition?: number; goal?: CreatedGoal }
  /** The folder is larger than the server's free space; both numbers are shown (S3). */
  | { status: 'noSpace'; neededBytes: number; freeBytes: number }
  /** No one waits for the task any more: the upload was given up before its task was asked for. */
  | { status: 'abandoned' };

export type FollowUpSendResult =
  | { status: 'sent' }
  /** The attachments are larger than the server's free space; the message is not sent. */
  | { status: 'noSpace'; neededBytes: number; freeBytes: number };

/** A chunk the server would not take: the folder changed, or the bytes arrived damaged. */
export class UploadChunkError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`The server did not accept a chunk: ${reason}`);
    this.name = 'UploadChunkError';
    this.reason = reason;
  }
}

/**
 * Throws what an upload stream's answer that is not `ok` means: a refusal of the server
 * (`refused`) is the RPC error it carries, handled as that error answering a request; any other
 * reason is an `UploadChunkError`.
 */
export function requireUploaded(ack: BulkUploadAck): void {
  if (ack.ok) return;
  if (ack.reason === 'refused') throw new CloudRpcError(ack.error.code, ack.error.message);
  throw new UploadChunkError(ack.reason);
}

/**
 * Whether a folder fits in what the server has left, `received` being the chunks the server
 * already holds (none before sending). The server checks the same before it puts the folder
 * together (`uploadSpaceNeeded`).
 */
export function checkSpace(files: FolderScan['files'], received: ReadonlySet<string>, freeBytes: number):
  { fits: true } | { fits: false; neededBytes: number; freeBytes: number } {
  const neededBytes = uploadSpaceNeeded(files, received);
  return neededBytes <= freeBytes ? { fits: true } : { fits: false, neededBytes, freeBytes };
}

/** Seconds to send `totalBytes` at the last measured speed to this server. */
export function estimateUploadSeconds(totalBytes: number, bytesPerSecond: number): number {
  if (!(bytesPerSecond > 0)) throw new Error('An upload speed must be positive');
  return Math.ceil(totalBytes / bytesPerSecond);
}

/** The file count, size and left-out files the person sees before sending. */
export function describeScan(scan: FolderScan) {
  return {
    fileCount: scan.files.filter((file) => file.kind === 'file').length,
    totalBytes: scan.totalBytes,
    excluded: scan.excluded,
  };
}

/** Scans the folder for the preview before sending; nothing is kept and nothing is sent. */
export function scanFolder(deps: CloudTaskDeps, root: string): Promise<FolderScan> {
  return deps.host<FolderScan>('upload.scan', { serverId: deps.serverId, root });
}

/** What the person sees before sending: the server's free space and the upload speed to it. */
export interface UploadEstimate {
  freeBytes: number;
  capacityKind: 'disk' | 'plan';
  /** The last speed measured to this server; the first time, the speed of a 2 second test. */
  bytesPerSecond: number;
}

/**
 * The free space and speed for `checkSpace` and `estimateUploadSeconds` (tech plan §11.1).
 * Nothing is recorded on the server; the test data of a speed test is thrown away there.
 */
export async function estimateUpload(deps: CloudTaskDeps): Promise<UploadEstimate> {
  const known = await deps.host<number | null>('upload.speed', { serverId: deps.serverId });
  const answer = await deps.call('uploads.estimate', { speedTest: known === null });
  if (known !== null) return { freeBytes: answer.freeBytes, capacityKind: answer.capacityKind, bytesPerSecond: known };
  if (!answer.speedTest) throw new Error('The server offered no speed test');
  const measured = await deps.host<{ bytesPerSecond: number }>('upload.speedTest', { serverId: deps.serverId, header: answer.speedTest });
  return { freeBytes: answer.freeBytes, capacityKind: answer.capacityKind, bytesPerSecond: measured.bytesPerSecond };
}

/**
 * Scans the folder, copies the attachments in the main process and keeps the task to send with
 * them; nothing goes to the server yet. `root` is null for a task that sends only attachments,
 * and for a task that sends nothing, which names its `workspace` instead. `localConversationId`
 * and `messageId` name the conversation and the message that sent the task.
 */
export function prepareCloudTask(deps: CloudTaskDeps, input: {
  root: string | null; task: CloudTaskRequest; attachments?: CloudAttachment[]; workspace?: UploadRecord['workspace'];
  localConversationId?: string; messageId?: string;
}): Promise<UploadRecord> {
  return deps.host<UploadRecord>('upload.prepare', {
    serverId: deps.serverId, root: input.root, task: input.task, attachments: input.attachments ?? [],
    ...(input.workspace ? { workspace: input.workspace } : {}),
    ...(input.localConversationId !== undefined ? { localConversationId: input.localConversationId } : {}),
    ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
  });
}

/**
 * Sends a prepared folder and its attachments and commits the upload. Called again with the same
 * record (after a failure, a restart or the computer waking up), it asks the server what is still
 * missing and sends only that. It stops before each chunk and before the commit once `wanted`
 * says no one waits for the upload any more.
 */
export async function uploadPreparedFolder(
  deps: CloudTaskDeps, prepared: UploadRecord, onProgress: (progress: UploadProgress) => void, wanted: () => boolean = () => true,
) {
  let record = prepared;
  const update = async (patch: UploadPatch) => {
    record = await deps.host<UploadRecord>('upload.update', { serverId: deps.serverId, clientRequestId: record.clientRequestId, patch });
  };
  // The folder and the attachments go as one upload.
  const files = uploadScans(record).flatMap((part) => part.files);
  const totalBytes = uploadBytes(record);
  const sizes = uploadChunkSizes(files);
  if (!wanted()) return { status: 'abandoned' as const };
  const begun = await deps.call('uploads.begin', {
    files: files.map(({ localPath: _local, dev: _dev, ino: _ino, ...file }) => file) as never,
    ...(record.attachmentConversationId ? { conversationId: record.attachmentConversationId } : {}),
    clientRequestId: record.clientRequestId,
  });
  // The server checks the space with the rule `checkSpace` uses, counting what it already holds.
  if ('noSpace' in begun) {
    await update({ state: 'noSpace', space: { neededBytes: begun.neededBytes, freeBytes: begun.freeBytes } });
    return { status: 'noSpace' as const, neededBytes: begun.neededBytes, freeBytes: begun.freeBytes };
  }
  const missing = new Set(begun.missing);
  // An upload the server no longer holds (it restored a backup taken before the upload began)
  // begins again under another id: its chunks and its commit go as new requests, in the same
  // change of the record, and the task keeps the request that creates it.
  const begunAgain = record.uploadId !== null && record.uploadId !== begun.uploadId;
  await update({
    uploadId: begun.uploadId, state: 'uploading', confirmed: [...sizes.keys()].filter((digest) => !missing.has(digest)),
    ...(begunAgain ? { putRequestIds: {}, commitRequestId: deps.newRequestId() } : {}),
  });
  const sent = () => record.confirmed.reduce((sum, digest) => sum + (sizes.get(digest) ?? 0), 0);
  onProgress({ phase: 'uploading', sentBytes: sent(), totalBytes });

  for (const digest of begun.missing) {
    if (!wanted()) return { status: 'abandoned' as const };
    let putRequestId = record.putRequestIds[digest];
    if (!putRequestId) {
      putRequestId = deps.newRequestId();
      await update({ putRequestIds: { ...record.putRequestIds, [digest]: putRequestId } });
    }
    let offer;
    try {
      offer = await deps.call('uploads.put', { uploadId: begun.uploadId, chunkSha256: digest, clientRequestId: putRequestId });
    } catch (error) {
      // The server saved this chunk after the last record here: nothing more to send for it.
      if (!(error instanceof CloudRpcError) || error.code !== RpcErrorCode.alreadyHandled) throw error;
      offer = null;
    }
    if (offer) {
      requireUploaded(await deps.host<BulkUploadAck>('upload.chunk', {
        serverId: deps.serverId, clientRequestId: record.clientRequestId, chunkSha256: digest, header: offer,
      }));
    }
    await update({ confirmed: [...record.confirmed, digest] });
    onProgress({ phase: 'uploading', sentBytes: sent(), totalBytes });
  }

  if (!wanted()) return { status: 'abandoned' as const };
  onProgress({ phase: 'committing', sentBytes: totalBytes, totalBytes });
  await deps.call('uploads.commit', { uploadId: begun.uploadId, clientRequestId: record.commitRequestId });
  return { status: 'committed' as const, uploadId: begun.uploadId };
}

/**
 * Sends a prepared folder and its attachments (`uploadPreparedFolder`) and starts its task. The
 * upload record stays until `recordTaskCreated`; sending it again gets the server's first replies,
 * also once the server has let go of the answer it kept. Once `wanted` says no one waits for the
 * task, the upload and the task it may have are given up (`abortUpload`). The record notes
 * `creating` before `tasks.create` leaves, so a task whose answer never came is known to be
 * possible, and `wanted` is asked once more after the mark.
 */
export async function createCloudTask(
  deps: CloudTaskDeps, record: UploadRecord, onProgress: (progress: UploadProgress) => void = () => {}, wanted: () => boolean = () => true,
): Promise<SendResult> {
  // A task that may exist already is asked for again: its answer tells where it is.
  const stillWanted = record.creating ? () => true : wanted;
  const create = async (params: z.input<(typeof methods)['tasks.create']['params']>): Promise<SendResult> => {
    // Keep the durable request for Retry, but an offline send has never asked
    // for execution. Once marked, even a lost reply must count as uncertain.
    deps.checkCreateConnection?.();
    if (!record.creating) {
      const marked = await deps.host<UploadRecord>('upload.update', { serverId: deps.serverId, clientRequestId: record.clientRequestId, patch: { creating: true } });
      if (!wanted()) {
        await abortUpload(deps, marked);
        return { status: 'abandoned' };
      }
      deps.checkCreateConnection?.();
    }
    return createdResult(await deps.call('tasks.create', params));
  };
  if (record.workspace) {
    // A task that sends nothing is asked for under the request the record keeps.
    if (!stillWanted()) {
      await abortUpload(deps, record);
      return { status: 'abandoned' };
    }
    return create({
      ...record.task, workspace: record.workspace, origin: { deviceId: deps.deviceId }, clientRequestId: record.createRequestId,
    });
  }
  const begun = await uploadPreparedFolder(deps, record, onProgress, stillWanted);
  if (begun.status === 'noSpace') return begun;
  if (begun.status === 'abandoned' || !stillWanted()) {
    await abortUpload(deps, record);
    return { status: 'abandoned' };
  }
  const { scan } = record;
  const totalBytes = uploadBytes(record);
  onProgress({ phase: 'creating', sentBytes: totalBytes, totalBytes });
  return create({
    ...record.task,
    workspace: { kind: 'upload', uploadId: begun.uploadId },
    // Only a folder of this computer gets the results written back.
    origin: scan ? { deviceId: deps.deviceId, path: scan.root } : { deviceId: deps.deviceId },
    clientRequestId: record.createRequestId,
  });
}

function createdResult(created: z.output<(typeof methods)['tasks.create']['result']>): Extract<SendResult, { status: 'created' }> {
  return {
    status: 'created',
    conversationId: created.conversationId,
    ...(created.queuePosition !== undefined ? { queuePosition: created.queuePosition } : {}),
    ...(created.goal ? { goal: created.goal } : {}),
  };
}

/**
 * The task of the upload `record` exists as the server's conversation `conversationId`: the main
 * process keeps the folder its results come back to and forgets the upload.
 */
export async function recordTaskCreated(deps: CloudTaskDeps, record: UploadRecord, conversationId: string): Promise<void> {
  await deps.host('upload.created', { serverId: deps.serverId, clientRequestId: record.clientRequestId, conversationId });
}

/**
 * A file of the folder of `record` changed after the scan: the main process reads the folder
 * again under a new upload that keeps the attachments, and keeps `record` as `abandoning` until
 * the server has removed what it kept of it: the next list read gives it up (`resumeListedUploads`).
 */
export function renewUpload(deps: CloudTaskDeps, record: UploadRecord): Promise<UploadRecord> {
  return deps.host<UploadRecord>('upload.renew', { serverId: deps.serverId, clientRequestId: record.clientRequestId });
}

/** `createCloudTask` for a task no conversation of this computer waits to show. */
export async function sendCloudTask(deps: CloudTaskDeps, record: UploadRecord, onProgress: (progress: UploadProgress) => void = () => {}): Promise<SendResult> {
  const result = await createCloudTask(deps, record, onProgress);
  if (result.status === 'created') await recordTaskCreated(deps, record, result.conversationId);
  return result;
}

/** Uploads this computer started and has not finished, for the list of tasks being sent. */
export function unfinishedUploads(deps: CloudTaskDeps): Promise<UploadRecord[]> {
  return deps.host<UploadRecord[]>('upload.list', { serverId: deps.serverId });
}

/**
 * Goes on with every upload that stopped. A folder that did not fit stays as it is until the
 * person sends it again or gives it up (`forgetUpload`).
 */
export async function resumeCloudTasks(deps: CloudTaskDeps, onProgress: (record: UploadRecord, progress: UploadProgress) => void = () => {}) {
  const results: Array<{ record: UploadRecord; result: SendResult }> = [];
  for (const record of await unfinishedUploads(deps)) {
    if (record.state !== 'uploading' || record.handoffConversationId || record.attachmentConversationId) continue;
    results.push({ record, result: await sendCloudTask(deps, record, (progress) => onProgress(record, progress)) });
  }
  return results;
}

/** Cloud conversations whose follow-up message this window is sending, with how many at once. */
const followUpsSending = new Map<string, number>();

/**
 * Whether this window is sending a follow-up message of `conversationId`. The upload record of a
 * follow-up's attachments lives only while its message is sent: one found while none is sent was
 * left by a window that closed or reloaded, and its message is not sent again.
 */
export function sendingFollowUp(conversationId: string): boolean {
  return followUpsSending.has(conversationId);
}

/** A follow-up message whose attachments are on the server and whose `tasks.send` got no answer. */
interface CommittedFollowUp {
  messageId: string;
  message: string;
  /** Where `tasks.send` names the attachments, under `.abu-attachments/<messageId>/`. */
  paths: string[];
  /** The digests of the attachments, sorted. */
  sha256: string[];
}

/**
 * Follow-up messages of this window whose attachments the server holds and whose `tasks.send` got
 * no answer, by server, device, conversation and message. A retry with the same bytes
 * names the files already there: the server answers a
 * `tasks.send` it took before with its first answer, and keeps one copy of the files. A message
 * folder no `tasks.send` ever names is removed by the server after `UPLOAD_IDLE_MS`.
 */
const committedFollowUps = new Map<string, CommittedFollowUp>();

const sortedDigests = (digests: readonly string[]) => [...digests].sort();

/** The digests of the files a message attaches, sorted, as the main process reads them. */
async function attachmentDigests(deps: CloudTaskDeps, attachments: readonly CloudAttachment[]): Promise<string[]> {
  const digests: string[] = [];
  for (const attachment of attachments) digests.push((await deps.host<PickedFile>('file.describe', { serverId: deps.serverId, path: attachment.source })).sha256);
  return sortedDigests(digests);
}

/** Whether a message sends again the words and the files of `kept`. */
async function sendsAgain(deps: CloudTaskDeps, kept: CommittedFollowUp | undefined, message: string, attachments: readonly CloudAttachment[]) {
  if (!kept || kept.message !== message || kept.sha256.length !== attachments.length) return false;
  const digests = await attachmentDigests(deps, attachments);
  return digests.every((digest, index) => digest === kept.sha256[index]);
}

/**
 * Puts the attachments of a follow-up message into `.abu-attachments/<messageId>/` of the
 * conversation's folder: into its cloud folder for a task that works in one
 * (`addAttachmentsToCloudFolder`), else as an upload into the conversation (`uploads.begin` with
 * `conversationId`). An upload that does not finish is given up on the server (`abortUpload`).
 * Returns the digests of the files, or `noSpace`.
 */
async function putFollowUpAttachments(
  deps: CloudTaskDeps,
  input: { conversationId: string; message: string; messageId: string; cloudFolderId?: string; task: CloudTaskRequest },
  plan: ReturnType<typeof planCloudAttachments>,
  onProgress: (progress: UploadProgress) => void,
): Promise<{ status: 'committed'; sha256: string[] } | Extract<FollowUpSendResult, { status: 'noSpace' }>> {
  if (input.cloudFolderId) {
    const put = await addAttachmentsToCloudFolder(deps, input.cloudFolderId, plan.staged, input.messageId);
    return { status: 'committed', sha256: sortedDigests(put.map((file) => file.sha256)) };
  }
  followUpsSending.set(input.conversationId, (followUpsSending.get(input.conversationId) ?? 0) + 1);
  try {
    const prepared = await deps.host<UploadRecord>('upload.prepare', {
      serverId: deps.serverId,
      root: null,
      task: { ...input.task, message: messageWithAttachments(input.message, plan.paths) },
      attachments: plan.staged,
      attachmentGroup: input.messageId,
      attachmentConversationId: input.conversationId,
    });
    let settled = false;
    try {
      const uploaded = await uploadPreparedFolder(deps, prepared, onProgress);
      settled = true;
      if (uploaded.status === 'noSpace') return uploaded;
      return { status: 'committed', sha256: sortedDigests(uploadScans(prepared).flatMap((part) => part.files.map((file) => file.sha256))) };
    } finally {
      // The committed files belong to the conversation now, and the server answered `noSpace`
      // keeping nothing; an upload that stopped short is given up.
      if (settled) await forgetUpload(deps, prepared);
      else await abortUpload(deps, prepared);
    }
  } finally {
    const sending = followUpsSending.get(input.conversationId)! - 1;
    if (sending === 0) followUpsSending.delete(input.conversationId);
    else followUpsSending.set(input.conversationId, sending);
  }
}

/**
 * Sends a later message of a cloud conversation with the files of this computer it attaches. The
 * attachments go first into `.abu-attachments/<messageId>/` of the conversation's folder, with
 * the rules of a new task (`planCloudAttachments`, `putFollowUpAttachments`). Then `tasks.send`
 * names them, and the server writes the message the task reads. Nothing is sent when they do not
 * fit on the server (`noSpace`). A message sent again after its `tasks.send` got no answer goes
 * under its first id with the files already there (`committedFollowUps`).
 */
export async function sendCloudFollowUpMessage(
  deps: CloudTaskDeps,
  input: {
    conversationId: string;
    message: string;
    messageId: string;
    attachments: readonly string[];
    cloudFolderId?: string;
    task: CloudTaskRequest;
    /** The image edit of the message, whose pictures are among `attachments`. */
    imageEdit?: ImageEditRequest;
  },
  onProgress: (progress: UploadProgress) => void = () => {},
  beforeSend?: () => Promise<boolean>,
): Promise<FollowUpSendResult> {
  const key = JSON.stringify([deps.serverId, deps.deviceId, deps.dataEpoch, input.conversationId, input.messageId]);
  const kept = committedFollowUps.get(key);
  committedFollowUps.delete(key);
  const plan = planCloudAttachments(input.attachments, null, input.messageId);
  let sending: CommittedFollowUp | null = null;
  if (plan.staged.length > 0 && await sendsAgain(deps, kept, input.message, plan.staged)) {
    sending = kept!;
  } else if (plan.staged.length > 0) {
    const put = await putFollowUpAttachments(deps, input, plan, onProgress);
    if (put.status === 'noSpace') return put;
    sending = {
      messageId: input.messageId, message: input.message, sha256: put.sha256,
      paths: plan.staged.map((item) => `${attachmentFolder(input.messageId)}/${item.name}`),
    };
  }
  if (beforeSend && !await beforeSend()) throw new CloudDisconnectedError();
  try {
    await deps.call('tasks.send', {
      conversationId: input.conversationId,
      message: input.message,
      ...(sending ? { attachments: sending.paths } : {}),
      ...(input.imageEdit && { imageEdit: input.imageEdit }),
      clientRequestId: sending?.messageId ?? input.messageId,
    });
  } catch (error) {
    // The server's answer stands for its message id; without one the message goes again under it.
    if (sending && !(error instanceof CloudRpcError)) committedFollowUps.set(key, sending);
    throw error;
  }
  return { status: 'sent' };
}

/** Forgets an upload on this computer; what the server kept of it stays there. */
export function forgetUpload(deps: CloudTaskDeps, record: UploadRecord): Promise<null> {
  return deps.host<null>('upload.forget', { serverId: deps.serverId, clientRequestId: record.clientRequestId });
}

/**
 * Gives up an upload this computer began: the server removes what it kept and frees its place
 * among this computer's unfinished uploads (`uploads.abort`), then the record here is forgotten.
 * The upload is named by the `uploadId` the record of the main process notes, else by the
 * request that began it, whose answer may have been lost (`beginRequestId`, the record's
 * `clientRequestId`). The record notes `abandoning` before the server is asked (`markAbandoning`),
 * so a record whose upload the server did not take back stays, to be given up at the next attempt
 * and never sent again. A record that stopped at `noSpace` is given up the same way: the server
 * answers `noSpace` also for an upload it began earlier and still keeps, whose `uploadId` may
 * never have reached this computer, and an abort by `beginRequestId` of an upload it never began
 * only notes the request. The task of a record whose `tasks.create` was sent (`creating`) is given
 * up first (`tasks.abandonCreate`, under the request `markAbandoning` keeps): the server deletes a
 * task that request made and creates none from it later, so giving up never starts a task.
 */
export async function abortUpload(deps: CloudTaskDeps, record: UploadRecord): Promise<null> {
  const current = await markAbandoning(deps, record);
  const given = current ?? record;
  if (given.creating) {
    if (!given.abandonRequestId) throw new Error('A task being given up has no request that gives it up');
    await deps.call('tasks.abandonCreate', { createRequestId: given.createRequestId, clientRequestId: given.abandonRequestId });
  }
  // A task that sends nothing began no upload on the server.
  if (record.workspace) return forgetUpload(deps, record);
  await deps.call('uploads.abort', current?.uploadId
    ? { uploadId: current.uploadId, clientRequestId: deps.newRequestId() }
    : { beginRequestId: record.clientRequestId, clientRequestId: deps.newRequestId() });
  return forgetUpload(deps, record);
}

/**
 * Notes in the main process that the upload of `record` is being given up: from then on the main
 * process sends none of it and changes nothing of it, and the upload is only given up. The main
 * process gives a record whose task was asked for (`creating`), in the same change, the request
 * that gives the task up (`abandonRequestId`). Resolves the record as the main process holds it.
 */
export async function markAbandoning(deps: CloudTaskDeps, record: UploadRecord): Promise<UploadRecord | undefined> {
  const current = (await unfinishedUploads(deps)).find((entry) => entry.clientRequestId === record.clientRequestId);
  if (!current || current.state === 'abandoning') return current;
  return deps.host<UploadRecord>('upload.update', { serverId: deps.serverId, clientRequestId: record.clientRequestId, patch: { state: 'abandoning' } });
}

/**
 * A task without a folder from this computer, in a new empty folder or a cloud folder, that no
 * conversation of this computer waits to show: kept in the main process (`prepareCloudTask`)
 * until it is created, as every task is.
 */
export async function startCloudTask(deps: CloudTaskDeps, input: { task: CloudTaskRequest; cloudFolderId?: string }) {
  const workspace = input.cloudFolderId ? { kind: 'cloudFolder' as const, cloudFolderId: input.cloudFolderId } : { kind: 'empty' as const };
  const result = await sendCloudTask(deps, await prepareCloudTask(deps, { root: null, task: input.task, workspace }));
  if (result.status !== 'created') throw new Error('A task that sends nothing was not created');
  return result;
}
