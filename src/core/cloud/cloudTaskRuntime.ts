/**
 * The desktop side of cloud tasks (S3, S4, S6): sends a task from the composer and keeps its
 * conversation of this computer joined to the server's, follows `run.state`, writes results
 * back as a turn of that conversation, and resumes unfinished work whenever the connection
 * comes up (`watchCloudTasks`).
 */
import { listen } from '@tauri-apps/api/event';
import { format, getI18n, type TranslationDict } from '@/i18n';
import { joinPath } from '@/utils/pathUtils';
import { useChatStore } from '@/stores/chatStore';
import { useMCPStore } from '@/stores/mcpStore';
import { useToastStore } from '@/stores/toastStore';
import {
  linkedCloudId,
  localIdForCloud,
  showWriteBackInConversation,
  useCloudTaskStore,
  type CloudListEvent,
  type CloudRunEvent,
  type CloudGoal,
  type CloudRunState,
  type CloudSendFailure,
  type CloudSendRequest,
  type CloudWaitingFor,
} from '@/stores/cloudTaskStore';
import { CloudHostError, invokeCloud, type CloudAction } from './bridge';
import { cloudConnection, type CloudConnection, type CloudSnapshot } from './connection';
import { confirmDeletionUnderWay, deleteCloudConversation, deleteCopyOfDeleted } from './conversationDeletion';
import { RpcErrorCode, type events } from '@abu/protocol';
import type { z } from 'zod';
import { CloudDisconnectedError, CloudRpcError, type CloudEvent, type PairedServer } from './client';
import { isCloudAttachmentPath, messageWithAttachments, planCloudAttachments } from './attachments';
import { addAttachmentsToCloudFolder, listCloudFolders } from './cloudFolders';
import { deviceOnlyConnectors } from './migrationManifest';
import { finishMoveBack, keepCloudTaskConversation, moveUsesUpload } from './handoff';
import { localConversationId, serverConversationId, useHandoffStore } from './handoffStore';
import { cloudConversationOf } from './conversationPlace';
import {
  abortUpload,
  createCloudTask,
  forgetUpload,
  markAbandoning,
  prepareCloudTask,
  recordTaskCreated,
  renewUpload,
  sendCloudFollowUpMessage,
  sendingFollowUp,
  unfinishedUploads,
  type CloudTaskDeps,
} from './uploadPlan';
import { uploadBytes, type CloudTaskRequest, type FileChange, type UploadRecord } from './uploadRecords';
import {
  chooseSaveFolder,
  chooseWriteBackFolder,
  saveResultFile,
  turnRecorder,
  watchCloudTasks,
  writeBack,
  writeBackPending,
  type WriteBackDeps,
  type WriteBackRecorder,
  type WriteBackResult,
} from './writeBack';

export interface LocalOnlyConnector {
  id: string;
  name: string;
}

/** A byte count as the upload size, the free space and the size of a file are shown. */
export function formatCloudBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kib = bytes / 1024;
  if (kib < 1024) return `${kib.toFixed(1)} KB`;
  const mib = kib / 1024;
  if (mib < 1024) return `${mib.toFixed(1)} MB`;
  return `${(mib / 1024).toFixed(2)} GB`;
}

/** The estimated upload time, in seconds below a minute and in minutes above. */
export function formatCloudDuration(seconds: number, cloudText: TranslationDict['cloud']): string {
  const whole = Math.max(1, Math.ceil(seconds));
  if (whole < 60) return format(cloudText.estimatedSeconds, { count: whole });
  return format(cloudText.estimatedMinutes, { count: Math.ceil(whole / 60) });
}

/** The words a waiting or queued cloud conversation shows, in the sidebar and in the conversation alike. */
export function cloudRunStatusLabel(
  cloudText: TranslationDict['cloud'],
  status: CloudRunState,
  waitingFor?: CloudWaitingFor,
  pendingDetail?: Record<string, unknown>,
): string | null {
  if (status === 'queued') return cloudText.queuedShort;
  if (status !== 'waiting' || !waitingFor) return null;
  const site = typeof pendingDetail?.site === 'string' && pendingDetail.site.trim() !== ''
    ? pendingDetail.site.trim()
    : null;
  switch (waitingFor) {
    case 'approval':
    case 'question':
      return cloudText.waitingApproval;
    case 'localStep':
      return cloudText.waitingLocalStep;
    case 'login':
      return site ? format(cloudText.waitingLoginSite, { site }) : cloudText.waitingLogin;
    case 'verification':
      return site ? format(cloudText.waitingVerificationSite, { site }) : cloudText.waitingVerification;
    case 'payment':
      return cloudText.waitingPayment;
    case 'outcome':
      return cloudText.waitingOutcome;
  }
}

/** Enabled connectors that run on this computer only (「只能在这台电脑上用」, `deviceOnlyConnectors`). */
export function readLocalOnlyConnectors(server: PairedServer): LocalOnlyConnector[] {
  const servers = useMCPStore.getState().servers;
  return deviceOnlyConnectors(server).filter(({ id }) => servers[id].config.enabled !== false);
}

export function createCloudTaskDeps(connection: CloudConnection): CloudTaskDeps | null {
  const { server } = connection.getSnapshot();
  if (!server) return null;
  return {
    call: connection.call,
    host: <T>(action: CloudAction, request: Record<string, unknown>) => invokeCloud<T>(action, request),
    serverId: server.serverId,
    deviceId: server.deviceId,
    newRequestId: () => crypto.randomUUID(),
  };
}

/**
 * Records a write-back as a turn of the conversation of this computer that shows the task, so
 * the changed-files card and its undo belong to that conversation: the server names the task by
 * its own conversation id. A task with no conversation here (its record was cleared) keeps the
 * turn under the server's id.
 */
function localTurnRecorder(recorder: WriteBackRecorder, server: { serverId: string; deviceId: string }): WriteBackRecorder {
  return {
    ...recorder,
    conversationOf: (cloudId) => conversationShowing(cloudId, server) ?? recorder.conversationOf(cloudId),
  };
}

/**
 * The conversation of this computer that shows the paired server's conversation `cloudId`: the
 * one that sent it as a cloud task, or the one this computer moved there.
 */
function conversationShowing(cloudId: string, server: { serverId: string; deviceId: string }): string | undefined {
  const cloudTasks = useCloudTaskStore.getState();
  const handoff = useHandoffStore.getState();
  const localId = localIdForCloud(cloudTasks.links, cloudId, server.serverId) ?? localConversationId(cloudId, server.serverId);
  return cloudConversationOf(localId, { snapshot: { server }, handoff, cloudTasks }) === cloudId ? localId : undefined;
}

/** Writes the results of a cloud conversation into `root` and shows the outcome in its conversation. */
export async function writeBackToConversation(
  connection: CloudConnection,
  cloudId: string,
  root: string,
  recorder: WriteBackRecorder = turnRecorder,
): Promise<WriteBackResult | null> {
  const base = createCloudTaskDeps(connection);
  if (!base) return null;
  const deps: WriteBackDeps = {
    ...base,
    recorder: localTurnRecorder(recorder, base),
    join: (folder, relative) => joinPath(folder, relative),
  };
  const result = await writeBack(deps, cloudId, root);
  showWriteBackResult(result, base);
  return result;
}

function showWriteBackResult(result: WriteBackResult, server: { serverId: string; deviceId: string }): void {
  const localId = conversationShowing(result.conversationId, server);
  if (localId) showWriteBackInConversation(localId, result);
}

/** Why a send failed, in the words the conversation shows. */
export function cloudSendFailureReason(t: TranslationDict, failure: CloudSendFailure | undefined): string {
  switch (failure?.kind) {
    case 'offline': return t.cloud.serverOffline;
    case 'excluded': return t.cloud.cloudFileExcluded;
    case 'nameConflict': return t.cloud.excludedNameConflict;
    case 'nameTakenByFolder': return t.cloud.nameTakenByFolder;
    case 'nameTakenByFile': return t.cloud.nameTakenByFile;
    case 'sourceChanged': return t.cloud.uploadSourceChanged;
    case 'described': return failure.message;
    case 'other': return t.cloud.failedUnexpected;
    case undefined: return '';
  }
}

/** Codes of the main process whose message `bridge.ts` words for the person. */
const DESCRIBED_HOST_CODES: ReadonlySet<string> = new Set(['ENOSPC', 'hardLink', 'libraryFileError']);
/** Codes of the server whose message `client.ts` words for the person. */
const DESCRIBED_RPC_CODES: ReadonlySet<number> = new Set([RpcErrorCode.diskFull, RpcErrorCode.noModelConfigured]);

/** The message of a failure the app words for the person itself; undefined for any other failure. */
export function describedFailure(error: unknown): string | undefined {
  if ((error instanceof CloudHostError && DESCRIBED_HOST_CODES.has(error.code))
    || (error instanceof CloudRpcError && DESCRIBED_RPC_CODES.has(error.code))) return error.message;
  return undefined;
}

/** Why the scan of the folder before sending did not finish. */
export type FolderScanFailure =
  | { kind: 'offline' }
  | { kind: 'notPicked' }
  | { kind: 'noAccess' }
  | { kind: 'changed' }
  | { kind: 'described'; message: string }
  | { kind: 'other' };

export function folderScanFailure(error: unknown): FolderScanFailure {
  if (error instanceof CloudDisconnectedError) return { kind: 'offline' };
  // The folder lies outside the app's own file access and was not picked in an open dialog.
  if (error instanceof CloudHostError && error.code === 'outsideScope') return { kind: 'notPicked' };
  if (error instanceof CloudHostError && (error.code === 'EACCES' || error.code === 'EPERM')) return { kind: 'noAccess' };
  if (error instanceof CloudHostError && error.code === 'sourceChanged') return { kind: 'changed' };
  const described = describedFailure(error);
  if (described !== undefined) return { kind: 'described', message: described };
  console.error('[cloud] scanning the folder before sending failed', error);
  return { kind: 'other' };
}

export function folderScanFailureReason(t: TranslationDict, failure: FolderScanFailure): string {
  switch (failure.kind) {
    case 'offline': return t.cloud.serverOffline;
    case 'notPicked': return t.cloud.scanFolderNotPicked;
    case 'noAccess': return t.cloud.scanFolderNoAccess;
    case 'changed': return t.cloud.scanFolderChanged;
    case 'described': return failure.message;
    case 'other': return t.cloud.failedUnexpected;
  }
}

function sendFailure(error: unknown): CloudSendFailure {
  if (error instanceof CloudDisconnectedError) return { kind: 'offline' };
  if (error instanceof CloudHostError && error.code === 'excluded') return { kind: 'excluded' };
  // The cloud folder refused an attachment: its name is taken there in another spelling.
  if (error instanceof CloudRpcError && error.code === RpcErrorCode.invalidParams) return { kind: 'nameConflict' };
  // A folder in the cloud folder holds the attachment's name.
  if (error instanceof CloudRpcError && error.code === RpcErrorCode.nameTakenByFolder) return { kind: 'nameTakenByFolder' };
  // A file in the cloud folder holds the name of a folder on the attachment's way.
  if (error instanceof CloudRpcError && error.code === RpcErrorCode.nameTakenByFile) return { kind: 'nameTakenByFile' };
  // A file of the folder changed after the scan read it: 「重新上传」 reads the folder again.
  if (error instanceof CloudHostError && error.code === 'sourceChanged') return { kind: 'sourceChanged' };
  const described = describedFailure(error);
  return described === undefined ? { kind: 'other' } : { kind: 'described', message: described };
}

export type CloudFollowUpOutcome =
  | { status: 'sent' }
  | { status: 'noSpace'; neededBytes: number; freeBytes: number }
  | { status: 'failed'; failure: CloudSendFailure };

/** The cloud folder a cloud conversation works in, read from the server when this computer has not listed it yet. */
async function conversationCloudFolder(deps: CloudTaskDeps, cloudId: string): Promise<string | undefined> {
  const known = useCloudTaskStore.getState().conversations[cloudId];
  const item = known?.workspaceKind !== undefined
    ? known
    : (await deps.call('conversations.list', {})).items.find((entry) => entry.id === cloudId);
  return item?.cloudFolderId;
}

/**
 * Sends a later message of the cloud conversation `cloudId` with the files it attaches
 * (`sendCloudFollowUpMessage`); the conversation `localId` shows the upload while it lasts. A
 * failure is answered with what the person is told, as a failed new task is (`sendFailure`).
 */
export async function sendCloudFollowUpFromConversation(
  connection: CloudConnection,
  localId: string,
  cloudId: string,
  input: {
    message: string;
    messageId: string;
    attachments: string[];
    task: CloudTaskRequest;
  },
): Promise<CloudFollowUpOutcome> {
  const deps = createCloudTaskDeps(connection);
  if (!deps) throw new Error('No cloud server is paired');
  const request: CloudSendRequest = { task: input.task, localFolderPath: null, attachments: input.attachments, messageId: input.messageId };
  const store = useCloudTaskStore.getState();
  store.setSend(localId, { phase: 'preparing', sentBytes: 0, totalBytes: 0, request });
  try {
    const cloudFolderId = await conversationCloudFolder(deps, cloudId);
    return await sendCloudFollowUpMessage(deps, {
      conversationId: cloudId,
      message: input.message,
      messageId: input.messageId,
      attachments: input.attachments,
      ...(cloudFolderId ? { cloudFolderId } : {}),
      task: input.task,
    }, (progress) => {
      store.setSend(localId, { phase: 'uploading', sentBytes: progress.sentBytes, totalBytes: progress.totalBytes, request });
    });
  } catch (error) {
    const failure = sendFailure(error);
    if (failure.kind === 'other') console.error('[cloud] sending a message with attachments failed', error);
    return { status: 'failed', failure };
  } finally {
    store.setSend(localId, null);
  }
}

const activeSends = new Set<string>();

/** The conversation already shows a cloud task of the server `serverId`, or a send of it is under way. */
function sendInProgress(localId: string, serverId: string): boolean {
  return linkedCloudId(useCloudTaskStore.getState().links, localId, serverId) !== undefined || activeSends.has(localId);
}

/**
 * Sends a cloud task for the local conversation `localId`: uploads the folder of this computer
 * when there is one, then creates the task and joins the conversation to it. A failed attempt
 * stays in the conversation with what it needs to be sent again (「重新上传」).
 */
export async function sendCloudTaskFromConversation(connection: CloudConnection, localId: string, request: CloudSendRequest): Promise<void> {
  const deps = createCloudTaskDeps(connection);
  if (!deps) throw new Error('No cloud server is paired');
  if (sendInProgress(localId, deps.serverId)) return;
  const kept = useCloudTaskStore.getState().sends[localId];
  await runSend(connection, deps, localId, request, kept?.record, kept?.failure?.kind === 'sourceChanged');
}

/** Upload records this window is sending, from their preparation until their task is joined or given up. */
const sendingRecords = new Set<string>();

/**
 * The send of `request` is still the one its conversation shows. A conversation deleted here drops
 * its send (`forgetLocal`), and the send then writes nothing of it again.
 */
function stillShown(localId: string, request: CloudSendRequest): boolean {
  return useCloudTaskStore.getState().sends[localId]?.request === request;
}

/**
 * The task `cloudId` was created for a conversation deleted here meanwhile: it is deleted on the
 * server as a cloud conversation is (`deleteCloudConversation`), so no task is left without its
 * conversation. Its upload record is forgotten once the server has deleted it; while the server
 * cannot be reached the record stays, and the next resume asks for the task again and deletes it.
 */
async function deleteTaskOfDeleted(connection: CloudConnection, deps: CloudTaskDeps, cloudId: string, record: UploadRecord | undefined): Promise<void> {
  const outcome = await deleteCloudConversation(cloudId, connection);
  if (outcome === 'deleted') {
    if (record) await forgetUpload(deps, record);
    return;
  }
  // A task with no upload record has nothing that asks for it again.
  if (!record) console.error('[cloud] the task of a deleted conversation could not be deleted', cloudId, outcome);
}

/**
 * The task of `record` was asked for (`creating`) and no conversation here waits for it: asked for
 * again, the server's answer names the task, which is then deleted (`deleteTaskOfDeleted`).
 */
async function deleteAskedTask(connection: CloudConnection, deps: CloudTaskDeps, record: UploadRecord): Promise<void> {
  const result = await createCloudTask(deps, record);
  if (result.status !== 'created') return;
  await deleteTaskOfDeleted(connection, deps, result.conversationId, record);
}

/** `readAgain`: a file of the folder of `prepared` changed after the scan, which is read again first. */
async function runSend(
  connection: CloudConnection, deps: CloudTaskDeps, localId: string, request: CloudSendRequest, prepared: UploadRecord | undefined, readAgain = false,
): Promise<void> {
  activeSends.add(localId);
  const records = new Set<string>();
  try {
    const sent = await createTask(deps, localId, request, prepared, readAgain, records);
    if (!sent) return;
    const { created, record } = sent;
    // A conversation deleted while its task was asked for gives the task up with it.
    if (!stillShown(localId, request)) {
      await deleteTaskOfDeleted(connection, deps, created.conversationId, record);
      return;
    }
    joinConversation(localId, created.conversationId, deps.serverId, created.queuePosition, created.goal, prepared !== undefined);
    await keepCloudTaskConversation(localId, created.conversationId, deps);
    // The upload record goes once the conversation is joined, so an app that quits before finds the task again.
    if (record) await recordTaskCreated(deps, record, created.conversationId);
  } finally {
    for (const id of records) sendingRecords.delete(id);
    activeSends.delete(localId);
  }
}

/**
 * Uploads what the task needs and creates it; a send that stops says why in its conversation. A
 * conversation deleted here before its task is asked for gives the upload up and gets no task.
 * `records` collects the upload records this send works on (`sendingRecords`).
 */
async function createTask(
  deps: CloudTaskDeps, localId: string, request: CloudSendRequest, prepared: UploadRecord | undefined, readAgain: boolean, records: Set<string>,
) {
  const store = useCloudTaskStore.getState();
  let record = prepared;
  const sendsRecord = (next: UploadRecord) => {
    records.add(next.clientRequestId);
    sendingRecords.add(next.clientRequestId);
  };
  if (record) sendsRecord(record);
  store.setSend(localId, { phase: 'preparing', sentBytes: 0, totalBytes: record ? uploadBytes(record) : 0, request, record });
  try {
    if (record && readAgain) {
      record = await renewUpload(deps, record);
      sendsRecord(record);
    }
    // In a cloud folder the attachments of this send keep a folder of their own, named by its message.
    const plan = planCloudAttachments(request.attachments, request.localFolderPath, request.cloudFolderId ? request.messageId : undefined);
    const goalObjective = request.task.goal?.objective ?? request.goalObjective;
    const task = {
      ...request.task,
      message: messageWithAttachments(request.task.message, plan.paths),
      ...(goalObjective ? { goal: { objective: goalObjective } } : {}),
    };
    const sender = { localConversationId: localId, messageId: request.messageId };
    // Without an upload: a cloud folder (the attachments go into it), or a new empty folder. The
    // main process keeps the request that creates the task all the same, so 「重新上传」 and a
    // restart ask for the same task.
    if (!record && !request.localFolderPath && (request.cloudFolderId || plan.staged.length === 0)) {
      if (request.cloudFolderId) await addAttachmentsToCloudFolder(deps, request.cloudFolderId, plan.staged, request.messageId);
      if (!stillShown(localId, request)) return null;
      const workspace = request.cloudFolderId ? { kind: 'cloudFolder' as const, cloudFolderId: request.cloudFolderId } : { kind: 'empty' as const };
      record = await prepareCloudTask(deps, { root: null, task, workspace, ...sender });
    }
    const sending = record ?? await prepareCloudTask(deps, { root: request.localFolderPath, task, attachments: plan.staged, ...sender });
    record = sending;
    sendsRecord(sending);
    if (stillShown(localId, request)) {
      useCloudTaskStore.getState().setUploadRequest(localId, {
        clientRequestId: sending.clientRequestId, messageId: request.messageId, ...(goalObjective ? { goalObjective } : {}),
      });
    }
    const result = await createCloudTask(deps, sending, (progress) => {
      if (!stillShown(localId, request)) return;
      useCloudTaskStore.getState().setSend(localId, {
        phase: 'uploading', sentBytes: progress.sentBytes, totalBytes: progress.totalBytes, request, record: sending,
      });
    }, () => stillShown(localId, request));
    if (result.status === 'abandoned') return null;
    if (result.status === 'noSpace') {
      if (!stillShown(localId, request)) {
        await abortUpload(deps, sending);
        return null;
      }
      useCloudTaskStore.getState().setSend(localId, {
        phase: 'noSpace', sentBytes: 0, totalBytes: uploadBytes(sending), request, record: sending,
        neededBytes: result.neededBytes, freeBytes: result.freeBytes,
      });
      return null;
    }
    return { created: result, record: sending };
  } catch (error) {
    // The send stops here and its conversation says why, with 「重新上传」 and 「改用这台电脑」 (S3).
    const failure = sendFailure(error);
    if (failure.kind === 'other') console.error('[cloud] sending the task failed', error);
    if (!stillShown(localId, request)) return null;
    const current = useCloudTaskStore.getState().sends[localId];
    useCloudTaskStore.getState().setSend(localId, {
      phase: 'failed', sentBytes: current?.sentBytes ?? 0, totalBytes: current?.totalBytes ?? 0, request, record, failure,
    });
    return null;
  }
}

/** Conversations whose goal a `goal.changed` of the current connection has set or removed. */
const goalChanges = new Set<string>();

/**
 * `queuePosition` is there while the task waits in the queue, 0 at its head. `resumed`: the send
 * continues an upload begun earlier, so the reply can be the one of a creation that happened long ago.
 */
function joinConversation(
  localId: string, cloudId: string, serverId: string, queuePosition: number | undefined, goal: CloudGoal | undefined, resumed: boolean,
): void {
  const store = useCloudTaskStore.getState();
  store.link(localId, cloudId, serverId);
  // The reply describes the task as it was created. The server's list or a `run.state` already
  // read for it is newer: a resumed upload gets the reply of a creation that happened long ago.
  const known = Boolean(store.conversations[cloudId]);
  if (!known) {
    store.applyRunState(queuePosition !== undefined
      ? { conversationId: cloudId, state: 'queued', queuePosition }
      : { conversationId: cloudId, state: 'running' });
  }
  // A resumed send whose conversation is already read keeps the goal the server reported for it since
  // (paused, or none once cleared), and its creation is not announced again.
  if (goal && !(resumed && known)) {
    // A `goal.changed` already read for the conversation is newer than the reply: the goal stays as that
    // event left it, and a goal the event removed is not announced as created.
    const changed = goalChanges.has(cloudId);
    if (!changed) store.applyGoal(cloudId, goal);
    if (!changed || useCloudTaskStore.getState().goals[cloudId]) {
      useToastStore.getState().addToast({
        type: 'success',
        title: format(getI18n().chat.goal.created, { objective: goal.state.objective }),
      });
    }
  }
  store.setSend(localId, null);
  store.setUploadRequest(localId, null);
}

/**
 * Gives up a cloud send that did not go through, so the task can run on this computer
 * (「改用这台电脑」). The intent is kept before the server is asked: the upload record notes
 * `abandoning` (`markAbandoning`) and the conversation no longer waits for it, so the record is
 * only given up from then on. While connected the server gives up what it kept of the upload
 * (`abortUpload`); a send whose task was asked for (`creating`) may have started it, and that task
 * is deleted on the server (`deleteAskedTask`). What the server does not carry out now (no
 * connection, an answer that asks to try later) is done at the next list read
 * (`resumeListedUploads`), and the send ends here all the same.
 */
export async function abandonCloudSend(connection: CloudConnection, localId: string): Promise<void> {
  const store = useCloudTaskStore.getState();
  const record = store.sends[localId]?.record;
  const deps = createCloudTaskDeps(connection);
  activeSends.add(localId);
  try {
    if (record && deps) {
      const current = (await unfinishedUploads(deps)).find((entry) => entry.clientRequestId === record.clientRequestId);
      if (current && !current.creating) await markAbandoning(deps, current);
      store.setUploadRequest(localId, null);
      if (current && connection.getSnapshot().status === 'connected') {
        const giveUp = current.creating ? deleteAskedTask(connection, deps, current) : abortUpload(deps, current);
        await giveUp.then(undefined, (error: unknown) => {
          console.error('[cloud] giving up a cloud send waits for the next list read', error);
        });
      }
    }
    store.setSend(localId, null);
    store.setUploadRequest(localId, null);
  } finally {
    activeSends.delete(localId);
  }
}

/**
 * 「选择存放位置」: writes back a conversation whose original folder is gone into a folder the
 * person picks in the main process's dialog titled `title`, which keeps it as the task's folder.
 * A conversation moving back to this computer goes on moving back with that folder; a cancelled
 * choice leaves it waiting for one.
 */
export async function pickAndWriteBackMissingFolder(connection: CloudConnection, localId: string, title: string): Promise<void> {
  const deps = createCloudTaskDeps(connection);
  if (!deps) throw new Error('No cloud server is paired');
  if (useHandoffStore.getState().conversations[localId] === 'needsFolder') {
    const chosen = await chooseWriteBackFolder(deps, serverConversationId(localId, deps.serverId), title);
    if (chosen !== null) await finishMoveBack(localId, chosen);
    return;
  }
  const cloudId = cloudConversationOf(localId, {
    snapshot: { server: deps }, handoff: useHandoffStore.getState(), cloudTasks: useCloudTaskStore.getState(),
  });
  if (!cloudId) throw new Error('This conversation is not in the cloud');
  const picked = await chooseWriteBackFolder(deps, cloudId, title);
  if (picked === null) return;
  await writeBackToConversation(connection, cloudId, picked);
}

/** 「保存到电脑」: saves one result file of a task without a folder into a folder the person picks in a dialog titled `title`. */
export async function pickAndSaveResultFile(connection: CloudConnection, localId: string, change: FileChange, title: string): Promise<string | null> {
  const deps = createCloudTaskDeps(connection);
  if (!deps) throw new Error('No cloud server is paired');
  const cloudId = linkedCloudId(useCloudTaskStore.getState().links, localId, deps.serverId);
  if (!cloudId) throw new Error('This conversation has no cloud task');
  const picked = await chooseSaveFolder(deps, title);
  if (picked === null) return null;
  return saveResultFile(deps, { conversationId: cloudId, change, folder: picked });
}

/**
 * A task without a folder of this computer — a new empty folder, or one that holds only the
 * attachments — offers its results to save one by one (「保存到电脑」).
 */
function offersResultFiles(item: { workspaceKind?: 'upload' | 'cloudFolder' | 'empty'; origin?: { path?: string } }): boolean {
  return item.workspaceKind === 'empty' || (item.workspaceKind === 'upload' && !item.origin?.path);
}

async function loadResultFiles(deps: CloudTaskDeps, localId: string, cloudId: string): Promise<void> {
  if (linkedCloudId(useCloudTaskStore.getState().links, localId, deps.serverId) !== cloudId) return;
  const { changes } = await deps.call('results.changes', { conversationId: cloudId });
  const current = useCloudTaskStore.getState();
  if (linkedCloudId(current.links, localId, deps.serverId) !== cloudId) return;
  current.setResultFiles(localId, changes.filter((change) =>
    change.kind !== 'deleted' && change.linkTarget === undefined && !isCloudAttachmentPath(change.path)));
}

function subscribePowerResume(listener: () => void): () => void {
  let disposed = false;
  let unlisten: (() => void) | undefined;
  void listen('cloud-power-resume', () => {
    if (!disposed) listener();
  }).then((stop) => {
    if (disposed) stop();
    else unlisten = stop;
  });
  return () => {
    disposed = true;
    unlisten?.();
  };
}

/**
 * Started with the app: each time the connection comes up it reads the server's conversations
 * and cloud folders, goes on with uploads that stopped and writes back results not yet written;
 * between connections it follows `run.state`, writing back or listing the results of a task as
 * soon as it finishes. The computer waking up connects at once (`cloud-power-resume`).
 */
export function startCloudTaskWatch(
  connection: CloudConnection = cloudConnection,
  recorder: WriteBackRecorder = turnRecorder,
): () => void {
  let stopped = false;
  let received: CloudListEvent[] | undefined;
  let retryList: CloudSnapshot | undefined;
  const reading = new Map<string, symbol>();
  const current = (snapshot: CloudSnapshot) => {
    const now = connection.getSnapshot();
    return !stopped && now.status === 'connected' && now.revision === snapshot.revision
      && now.server?.serverId === snapshot.server?.serverId;
  };

  const listFailed = (snapshot: CloudSnapshot) => {
    if (!current(snapshot) || retryList === snapshot) return;
    retryList = snapshot;
    useToastStore.getState().addToast({ type: 'error', title: getI18n().cloud.taskListFailed });
  };

  // A run can start on another computer's mirrored conversation. Only the list names its new location.
  const readMetadata = async (id: string, snapshot: CloudSnapshot) => {
    if (reading.has(id)) return;
    const request = Symbol();
    reading.set(id, request);
    const result = await connection.call('conversations.list', {}).catch(() => {
      if (reading.get(id) === request) listFailed(snapshot);
    });
    if (reading.get(id) !== request) return;
    reading.delete(id);
    if (!result || !current(snapshot)) return;
    const item = result.items.find((entry) => entry.id === id);
    const { conversations } = useCloudTaskStore.getState();
    const entry = conversations[id];
    if (!item || !entry || entry.serverId !== snapshot.server?.serverId) return;
    useCloudTaskStore.setState({ conversations: {
      ...conversations, [id]: {
        ...entry, title: item.title, updatedAt: item.updatedAt, location: item.location, deviceId: item.deviceId,
        deviceName: item.deviceName, remoteControl: item.remoteControl,
        listRevision: snapshot.revision,
        pendingResponse: entry.listRevision === undefined || entry.listRevision === snapshot.revision ? entry.pendingResponse : undefined,
      },
    } });
  };

  const checkMetadata = (id: string, snapshot: CloudSnapshot) => {
    const item = useCloudTaskStore.getState().conversations[id];
    if (!item || item.serverId !== snapshot.server?.serverId) return;
    if (item.location !== 'cloud' || (item.status === 'waiting' && (!item.title || item.listRevision !== snapshot.revision))) {
      void readMetadata(id, snapshot);
    }
  };

  const refresh = async () => {
    const snapshot = connection.getSnapshot();
    const deps = createCloudTaskDeps(connection);
    if (!deps || !current(snapshot)) return;
    retryList = undefined;
    reading.clear();
    const changes: CloudListEvent[] = [];
    received = changes;
    void listCloudFolders(deps).then((folders) => {
      if (current(snapshot)) useCloudTaskStore.getState().setCloudFolders(folders);
    });
    const result = await deps.call('conversations.list', {}).catch(() => listFailed(snapshot));
    if (received !== changes) return;
    received = undefined;
    if (!current(snapshot)) return;
    const dataEpoch = connection.connectionClock()?.hello.dataEpoch;
    if (result) {
      const deleted = new Set(result.deletedIds);
      useCloudTaskStore.getState().setConversations(result.items, snapshot, changes.filter((event) => !deleted.has(event.conversationId)),
        connection.connectionClock()?.hello.dataEpoch);
      // A cloud task the server deleted (in a session of this computer that ended before the
      // answer came, or from another device) takes the read-only copy that shows it with it. A
      // conversation this computer writes stays and shows no cloud task any more.
      for (const cloudId of deleted) {
        // A delete of this computer that is under way does what is left here itself: it stops the
        // background commands of the conversation before it deletes it.
        if (confirmDeletionUnderWay(cloudId, deps.serverId)) continue;
        const localId = localIdForCloud(useCloudTaskStore.getState().links, cloudId, deps.serverId);
        if (localId === undefined) continue;
        // `deleteCopyOfDeleted` reads the copy's entry, in the sidebar or on disk, and keeps one this
        // computer writes; a copy that stays keeps its link for the next list.
        const copy = { localId, cloudId, serverId: deps.serverId, deviceId: deps.deviceId, dataEpoch };
        if (!await deleteCopyOfDeleted(copy, connection)) continue;
        if (useChatStore.getState().conversationIndex[localId]) useCloudTaskStore.getState().unlink(localId);
        else useCloudTaskStore.getState().forgetLocal(localId);
      }
    }
    const store = useCloudTaskStore.getState();
    const changed = new Set(changes.map((event) => event.conversationId));
    for (const item of Object.values(store.conversations)) {
      if (item.status === 'waiting' || changed.has(item.id)) checkMetadata(item.id, snapshot);
    }
    if (!result) return;
    // The results of each conversation are read by themselves: a list that cannot be read leaves
    // the others, the uploads and the write-backs to run, and is reported with their failures.
    const failures: unknown[] = [];
    for (const [localId, link] of Object.entries(store.links)) {
      if (link.serverId !== deps.serverId) continue;
      const item = store.conversations[link.cloudId];
      if (item && offersResultFiles(item) && item.status === 'finished') {
        await loadResultFiles(deps, localId, link.cloudId).then(undefined, (error: unknown) => { failures.push(error); });
      }
    }

    const writeDeps: WriteBackDeps = {
      ...deps,
      recorder: localTurnRecorder(recorder, deps),
      join: (folder, relative) => joinPath(folder, relative),
    };
    // Uploads that stopped (the computer slept, the app quit, the connection dropped) go on from
    // the main process's records, each in its conversation. An upload whose step failed leaves the
    // write-backs to run; every failure is reported once both have run.
    failures.push(...await resumeUploads(deps));
    const [writeBacks] = await Promise.allSettled([writeBackPending(writeDeps, (result) => showWriteBackResult(result, deps))]);
    if (writeBacks.status === 'rejected') failures.push(writeBacks.reason);
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, 'Resuming cloud uploads and write-backs failed');
  };

  // One read of the lists at a time, so no two write-backs run together: the reasons to read them
  // that come while one is under way (a new connection, a conversation another computer syncs, a
  // list that failed) take one more read after it, together.
  let listsRead: Promise<void> | null = null;
  let readListsAgain = false;
  const readLists = (): Promise<void> => {
    if (listsRead) {
      readListsAgain = true;
      return listsRead;
    }
    listsRead = refresh().finally(() => {
      listsRead = null;
      if (readListsAgain) {
        readListsAgain = false;
        void readLists();
      }
    });
    return listsRead;
  };

  const resumeUploads = async (deps: CloudTaskDeps) => {
    // A list in flight may still contain an upload just completed or forgotten. Only
    // uploads that never had a local request during this refresh can be sent unlinked.
    const retired = new Set<string>();
    const unsubscribe = useCloudTaskStore.subscribe(({ uploadRequests }, previous) => {
      if (uploadRequests === previous.uploadRequests) return;
      for (const [id, request] of Object.entries(previous.uploadRequests)) {
        if (uploadRequests[id]?.clientRequestId !== request.clientRequestId) retired.add(request.clientRequestId);
      }
    });
    try {
      return await resumeListedUploads(deps, retired);
    } finally {
      unsubscribe();
    }
  };

  /**
   * Holds the sends this computer keeps (`uploadRequests`, which outlive the app) to the upload
   * records of the main process. A send whose record is gone or being given up (the app quit after
   * the main process noted it, before the window let the send go) is let go, so its conversation no
   * longer shows a send. A record that names the send's conversation and message takes its place:
   * one a new scan made (`renewUpload`) whose id the window had not kept when the app quit. Called
   * as the list arrives, with no step between, so every send this window started before the main
   * process read the list is in it; a send under way in this window is left alone.
   */
  const rejoinUploadRequests = (listed: UploadRecord[]) => {
    const records = listed.filter((record) => record.state !== 'abandoning');
    const store = useCloudTaskStore.getState();
    for (const [localId, entry] of Object.entries(store.uploadRequests)) {
      if (activeSends.has(localId) || records.some((record) => record.clientRequestId === entry.clientRequestId)) continue;
      const successor = records.find((record) => record.localConversationId === localId && record.messageId === entry.messageId);
      store.setUploadRequest(localId, successor ? { ...entry, clientRequestId: successor.clientRequestId } : null);
    }
  };

  /**
   * Each unfinished upload of the main process, one at a time. A record whose step fails (the
   * server asks to try later, the connection drops) stays for the next list read and the others
   * go on: resolves the failures, for the caller to report once the rest of its pass has run.
   */
  const resumeListedUploads = async (deps: CloudTaskDeps, retired: Set<string>): Promise<unknown[]> => {
    const failures: unknown[] = [];
    const records = await unfinishedUploads(deps);
    rejoinUploadRequests(records);
    for (const record of records) {
      await resumeListedUpload(deps, retired, record).then(undefined, (error: unknown) => { failures.push(error); });
    }
    return failures;
  };

  const resumeListedUpload = async (deps: CloudTaskDeps, retired: Set<string>, record: UploadRecord) => {
    // An upload being given up is only given up: one a new scan replaced (`renewUpload`) too.
    if (record.state === 'abandoning') {
      await abortUpload(deps, record);
      return;
    }
    // The folder of a conversation moving to the cloud belongs to that move (`handoffToCloud`) until
    // the move is settled; a move that did not happen leaves it to be given up. A task this window
    // created is being joined to its conversation (`runSend`).
    if (record.handoffConversationId !== undefined) {
      if (!moveUsesUpload(record)) await abortUpload(deps, record);
      return;
    }
    if (retired.has(record.clientRequestId) || sendingRecords.has(record.clientRequestId)) return;
    if (record.attachmentConversationId !== undefined) {
      // The attachments of a message are sent with it; a window that stopped sending them left
      // this record, and the server gives up what it kept of them.
      if (!sendingFollowUp(record.attachmentConversationId)) await abortUpload(deps, record);
      return;
    }
    const current = useCloudTaskStore.getState();
    const [localId, upload] = Object.entries(current.uploadRequests).find(([, entry]) => entry.clientRequestId === record.clientRequestId) ?? [];
    if (localId && sendInProgress(localId, deps.serverId)) return;
    const goalObjective = record.task.goal?.objective ?? upload?.goalObjective;
    const task = goalObjective && !record.task.goal
      ? { ...record.task, goal: { objective: goalObjective } }
      : record.task;
    const recordWithGoal = task === record.task ? record : { ...record, task };
    // The record already holds the attachments and the message that names them.
    const request = upload ? {
      task, localFolderPath: record.scan?.root ?? null, attachments: [], messageId: upload.messageId,
      ...(record.workspace?.kind === 'cloudFolder' ? { cloudFolderId: record.workspace.cloudFolderId } : {}),
      ...(goalObjective ? { goalObjective } : {}),
    } : undefined;
    if (record.state === 'noSpace') {
      // A folder that did not fit waits for the person in its conversation (「改用这台电脑」);
      // one whose conversation was deleted here is given up with it.
      if (!localId || !request) await abortUpload(deps, record);
      else if (record.space && !current.sends[localId]) {
        current.setSend(localId, {
          phase: 'noSpace', sentBytes: 0, totalBytes: uploadBytes(record), request, record: recordWithGoal, ...record.space,
        });
      }
      return;
    }
    if (record.state !== 'uploading') return;
    if (!localId || !request) {
      // No conversation here waits for the upload: its conversation was deleted, or its task was
      // created and joined before the app quit. An upload whose task was never asked for is given up.
      if (!record.creating) {
        await abortUpload(deps, record);
        return;
      }
      // The task may exist: the server answers a created task with its first replies. One that
      // no conversation here joins is deleted on the server (`deleteTaskOfDeleted`).
      const result = await createCloudTask(deps, recordWithGoal);
      if (result.status !== 'created') return;
      const joined = localIdForCloud(useCloudTaskStore.getState().links, result.conversationId, deps.serverId);
      if (joined === undefined) {
        await deleteTaskOfDeleted(connection, deps, result.conversationId, recordWithGoal);
        return;
      }
      await keepCloudTaskConversation(joined, result.conversationId, deps);
      await recordTaskCreated(deps, recordWithGoal, result.conversationId);
      return;
    }
    await runSend(connection, deps, localId, request, recordWithGoal);
  };

  const handleEvent = (event: CloudEvent) => {
    const snapshot = connection.getSnapshot();
    if (retryList && current(retryList) && !received) void readLists();
    if (event.type === 'goal.changed') {
      const { conversationId, goal } = event.payload as { conversationId: string; goal: CloudGoal | null };
      received?.push({ conversationId, goal });
      goalChanges.add(conversationId);
      useCloudTaskStore.getState().applyGoal(conversationId, goal);
      return;
    }
    if (event.type === 'device.remoteControlChanged') {
      // Another computer started or stopped taking remote control, or went offline. A list read
      // before the change would bring back the earlier state, so one under way is read again.
      const { deviceId, remoteControl } = event.payload as z.output<typeof events['device.remoteControlChanged']>;
      useCloudTaskStore.getState().applyRemoteControl(deviceId, remoteControl, snapshot.server?.serverId);
      if (received && current(snapshot)) void readLists();
      return;
    }
    if (event.type === 'conversation.mirrorChanged') {
      // Another computer synced lines of a conversation: one it started syncing after the list was
      // read, or one whose title, last change or place moved. The event names neither; the list does.
      if (current(snapshot)) void readLists();
      return;
    }
    if (event.type !== 'run.state') return;
    const payload = event.payload as z.output<typeof events['run.state']>;
    const store = useCloudTaskStore.getState();
    // The run of a conversation this computer had the server delete stops after the delete: it is gone here.
    if (store.deletedHere[payload.conversationId]) return;
    const serverId = snapshot.server?.serverId;
    const change: CloudRunEvent = {
      conversationId: payload.conversationId,
      runId: payload.runId,
      state: payload.state,
      queuePosition: payload.queuePosition,
      waitingFor: payload.waitingFor,
      pendingId: payload.pending?.id,
      pendingRevision: payload.pending?.revision,
      pendingDetail: payload.pending?.detail,
      reason: payload.reason,
    };
    received?.push(change);
    store.applyRunState(change, serverId);
    if (!received && current(snapshot)) checkMetadata(payload.conversationId, snapshot);
    if (payload.state !== 'finished') return;
    const deps = createCloudTaskDeps(connection);
    const localId = deps && conversationShowing(payload.conversationId, deps);
    if (!localId || !deps) return;
    // A move back to this computer writes the results back itself.
    const phase = useHandoffStore.getState().conversations[localId];
    if (phase !== undefined && phase !== 'cloud') return;
    void deps.call('conversations.list', {}).then(async ({ items }) => {
      if (!current(snapshot)) return;
      const item = items.find((entry) => entry.id === payload.conversationId);
      if (!item) return;
      if (offersResultFiles(item)) await loadResultFiles(deps, localId, item.id);
      else if (item.origin?.deviceId === deps.deviceId && item.origin.path) {
        // A folder the person chose for the task (「选择存放位置」) takes the place of the one it was sent from.
        const chosen = await deps.host<string | null>('writeBack.folder', { serverId: deps.serverId, conversationId: item.id });
        await writeBackToConversation(connection, item.id, chosen ?? item.origin.path, recorder);
      }
    }, () => listFailed(snapshot));
  };

  const stopEvents = connection.onEvent(handleEvent);
  const stopWatch = watchCloudTasks({ connection, onPowerResume: subscribePowerResume, resume: readLists });
  void connection.start();
  return () => {
    stopped = true;
    goalChanges.clear();
    stopWatch();
    stopEvents();
  };
}
