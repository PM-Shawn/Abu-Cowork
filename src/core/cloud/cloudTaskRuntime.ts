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
import { confirmDeletionUnderWay, deleteCopyOfDeleted } from './conversationDeletion';
import { RpcErrorCode, type events } from '@abu/protocol';
import type { z } from 'zod';
import { CloudDisconnectedError, CloudRpcError, type CloudEvent, type PairedServer } from './client';
import { isCloudAttachmentPath, messageWithAttachments, planCloudAttachments } from './attachments';
import { addAttachmentsToCloudFolder, listCloudFolders } from './cloudFolders';
import { deviceOnlyConnectors } from './migrationManifest';
import { finishMoveBack, keepCloudTaskConversation } from './handoff';
import { serverConversationId, useHandoffStore } from './handoffStore';
import {
  abortUpload,
  forgetUpload,
  prepareCloudTask,
  sendCloudFollowUpMessage,
  sendCloudTask,
  sendingFollowUp,
  startCloudTask,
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
function localTurnRecorder(recorder: WriteBackRecorder, serverId: string): WriteBackRecorder {
  return {
    ...recorder,
    conversationOf: (cloudId) => localIdForCloud(useCloudTaskStore.getState().links, cloudId, serverId) ?? recorder.conversationOf(cloudId),
  };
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
    recorder: localTurnRecorder(recorder, base.serverId),
    join: (folder, relative) => joinPath(folder, relative),
  };
  const result = await writeBack(deps, cloudId, root);
  showWriteBackResult(result, base.serverId);
  return result;
}

function showWriteBackResult(result: WriteBackResult, serverId: string): void {
  const localId = localIdForCloud(useCloudTaskStore.getState().links, result.conversationId, serverId);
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
    case 'other': return failure.message;
    case undefined: return '';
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
  return { kind: 'other', message: error instanceof Error ? error.message : String(error) };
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
  await runSend(deps, localId, request, useCloudTaskStore.getState().sends[localId]?.record);
}

async function runSend(deps: CloudTaskDeps, localId: string, request: CloudSendRequest, prepared: UploadRecord | undefined): Promise<void> {
  activeSends.add(localId);
  try {
    const created = await createTask(deps, localId, request, prepared);
    if (!created) return;
    joinConversation(localId, created.conversationId, deps.serverId, created.queuePosition, created.goal, prepared !== undefined);
    await keepCloudTaskConversation(localId, created.conversationId, deps);
  } finally {
    activeSends.delete(localId);
  }
}

/** Uploads what the task needs and creates it; a send that stops says why in its conversation. */
async function createTask(deps: CloudTaskDeps, localId: string, request: CloudSendRequest, prepared: UploadRecord | undefined) {
  const store = useCloudTaskStore.getState();
  let record = prepared;
  store.setSend(localId, { phase: 'preparing', sentBytes: 0, totalBytes: record ? uploadBytes(record) : 0, request, record });
  try {
    // In a cloud folder the attachments of this send keep a folder of their own, named by its message.
    const plan = planCloudAttachments(request.attachments, request.localFolderPath, request.cloudFolderId ? request.messageId : undefined);
    const goalObjective = request.task.goal?.objective ?? request.goalObjective;
    const task = {
      ...request.task,
      message: messageWithAttachments(request.task.message, plan.paths),
      ...(goalObjective ? { goal: { objective: goalObjective } } : {}),
    };
    // Without an upload: a cloud folder (the attachments go into it), or a new empty folder.
    if (!record && !request.localFolderPath && (request.cloudFolderId || plan.staged.length === 0)) {
      if (request.cloudFolderId) await addAttachmentsToCloudFolder(deps, request.cloudFolderId, plan.staged, request.messageId);
      return await startCloudTask(deps, { task, cloudFolderId: request.cloudFolderId });
    }
    const sending = record ?? await prepareCloudTask(deps, { root: request.localFolderPath, task, attachments: plan.staged });
    record = sending;
    useCloudTaskStore.getState().setUploadRequest(localId, {
      clientRequestId: sending.clientRequestId, messageId: request.messageId, ...(goalObjective ? { goalObjective } : {}),
    });
    const result = await sendCloudTask(deps, sending, (progress) => {
      useCloudTaskStore.getState().setSend(localId, {
        phase: 'uploading', sentBytes: progress.sentBytes, totalBytes: progress.totalBytes, request, record: sending,
      });
    });
    if (result.status === 'noSpace') {
      useCloudTaskStore.getState().setSend(localId, {
        phase: 'noSpace', sentBytes: 0, totalBytes: uploadBytes(sending), request, record: sending,
        neededBytes: result.neededBytes, freeBytes: result.freeBytes,
      });
      return null;
    }
    return result;
  } catch (error) {
    // The send stops here and its conversation says why, with 「重新上传」 and 「改用这台电脑」 (S3).
    const current = useCloudTaskStore.getState().sends[localId];
    const failure = sendFailure(error);
    useCloudTaskStore.getState().setSend(localId, {
      phase: 'failed', sentBytes: current?.sentBytes ?? 0, totalBytes: current?.totalBytes ?? 0, request, record, failure,
    });
    if (failure.kind === 'other') console.error('[cloud] sending the task failed', error);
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
 * (「改用这台电脑」). While connected the server gives up what it kept of the upload
 * (`abortUpload`); without a connection the record here is forgotten, and the server removes the
 * upload once no one has touched it for `UPLOAD_IDLE_MS`.
 */
export async function abandonCloudSend(connection: CloudConnection, localId: string): Promise<void> {
  const store = useCloudTaskStore.getState();
  const record = store.sends[localId]?.record;
  const deps = createCloudTaskDeps(connection);
  activeSends.add(localId);
  try {
    if (record && deps) {
      if (connection.getSnapshot().status === 'connected') await abortUpload(deps, record);
      else await forgetUpload(deps, record);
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
  const cloudId = linkedCloudId(useCloudTaskStore.getState().links, localId, deps.serverId);
  if (!cloudId) throw new Error('This conversation has no cloud task');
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
    for (const [localId, link] of Object.entries(store.links)) {
      if (link.serverId !== deps.serverId) continue;
      const item = store.conversations[link.cloudId];
      if (item && offersResultFiles(item) && item.status === 'finished') await loadResultFiles(deps, localId, link.cloudId);
    }

    const writeDeps: WriteBackDeps = {
      ...deps,
      recorder: localTurnRecorder(recorder, deps.serverId),
      join: (folder, relative) => joinPath(folder, relative),
    };
    // Uploads that stopped (the computer slept, the app quit, the connection dropped) go on from
    // the main process's records, each in its conversation.
    await resumeUploads(deps);
    for (const result of await writeBackPending(writeDeps)) showWriteBackResult(result, deps.serverId);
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
      await resumeListedUploads(deps, retired);
    } finally {
      unsubscribe();
    }
  };

  const resumeListedUploads = async (deps: CloudTaskDeps, retired: Set<string>) => {
    for (const record of await unfinishedUploads(deps)) {
      // The folder of a conversation moving to the cloud belongs to that move (`handoffToCloud`).
      if (record.handoffConversationId || retired.has(record.clientRequestId)) continue;
      if (record.attachmentConversationId !== undefined) {
        // The attachments of a message are sent with it; a window that stopped sending them left
        // this record, and the server gives up what it kept of them.
        if (!sendingFollowUp(record.attachmentConversationId)) await abortUpload(deps, record);
        continue;
      }
      const current = useCloudTaskStore.getState();
      const [localId, upload] = Object.entries(current.uploadRequests).find(([, entry]) => entry.clientRequestId === record.clientRequestId) ?? [];
      if (localId && sendInProgress(localId, deps.serverId)) continue;
      const goalObjective = record.task.goal?.objective ?? upload?.goalObjective;
      const task = goalObjective && !record.task.goal
        ? { ...record.task, goal: { objective: goalObjective } }
        : record.task;
      const recordWithGoal = task === record.task ? record : { ...record, task };
      // The record already holds the attachments and the message that names them.
      const request = upload ? {
        task, localFolderPath: record.scan?.root ?? null, attachments: [], messageId: upload.messageId,
        ...(goalObjective ? { goalObjective } : {}),
      } : undefined;
      if (record.state === 'noSpace') {
        // A folder that did not fit waits for the person in its conversation (「改用这台电脑」).
        if (localId && request && record.space && !current.sends[localId]) {
          current.setSend(localId, {
            phase: 'noSpace', sentBytes: 0, totalBytes: uploadBytes(record), request, record: recordWithGoal, ...record.space,
          });
        }
        continue;
      }
      if (record.state !== 'uploading') continue;
      if (!localId || !request) {
        // Its conversation was deleted on this computer: the task is still sent, as started.
        await sendCloudTask(deps, recordWithGoal);
        continue;
      }
      await runSend(deps, localId, request, recordWithGoal);
    }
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
    const localId = localIdForCloud(store.links, payload.conversationId, serverId);
    const deps = createCloudTaskDeps(connection);
    if (!localId || !deps) return;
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
