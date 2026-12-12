/**
 * The desktop side of cloud tasks (S3, S4, S6): sends a task from the composer and keeps its
 * conversation of this computer joined to the server's, follows `run.state`, writes results
 * back as a turn of that conversation, and resumes unfinished work whenever the connection
 * comes up (`watchCloudTasks`).
 */
import { listen } from '@tauri-apps/api/event';
import { format, getI18n, type TranslationDict } from '@/i18n';
import { joinPath } from '@/utils/pathUtils';
import { useMCPStore } from '@/stores/mcpStore';
import { useToastStore } from '@/stores/toastStore';
import {
  localIdForCloud,
  useCloudTaskStore,
  type CloudGoal,
  type CloudRunState,
  type CloudSendFailure,
  type CloudSendRequest,
  type CloudWaitingFor,
} from '@/stores/cloudTaskStore';
import { CloudHostError, invokeCloud, type CloudAction } from './bridge';
import { cloudConnection, type CloudConnection } from './connection';
import { RpcErrorCode } from '@abu/protocol';
import { CloudDisconnectedError, CloudRpcError, type CloudEvent, type PairedServer } from './client';
import { isCloudAttachmentPath, messageWithAttachments, planCloudAttachments } from './attachments';
import { addAttachmentsToCloudFolder, listCloudFolders } from './cloudFolders';
import { localOnlyConnectorIds } from './migrationManifest';
import {
  forgetUpload,
  prepareCloudTask,
  sendCloudTask,
  startCloudTask,
  unfinishedUploads,
  type CloudTaskDeps,
} from './uploadPlan';
import { uploadBytes, type FileChange, type UploadRecord } from './uploadRecords';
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

/** Enabled connectors that stay on this computer: left out when moving to the cloud, or unable to start there. */
export function readLocalOnlyConnectors(server: PairedServer): LocalOnlyConnector[] {
  const servers = useMCPStore.getState().servers;
  return localOnlyConnectorIds(server).flatMap((id) => {
    const entry = servers[id];
    return entry && entry.config.enabled !== false ? [{ id, name: entry.config.name }] : [];
  });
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
function localTurnRecorder(recorder: WriteBackRecorder): WriteBackRecorder {
  return {
    ...recorder,
    conversationOf: (cloudId) => localIdForCloud(useCloudTaskStore.getState().links, cloudId) ?? recorder.conversationOf(cloudId),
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
    recorder: localTurnRecorder(recorder),
    join: (folder, relative) => joinPath(folder, relative),
  };
  const result = await writeBack(deps, cloudId, root);
  showWriteBackResult(result);
  return result;
}

function showWriteBackResult(result: WriteBackResult): void {
  const store = useCloudTaskStore.getState();
  const localId = localIdForCloud(store.links, result.conversationId);
  if (!localId) return;
  if (result.status === 'needsFolder') {
    store.setNeedsFolder(localId, true);
    return;
  }
  store.setNeedsFolder(localId, false);
  const keptFiles = result.applied.filter((entry) => entry.outcome === 'skipped').map((entry) => entry.path);
  if (result.loopId !== null || keptFiles.length > 0 || Object.keys(result.asideNames).length > 0) {
    store.addWriteBackTurn(localId, { loopId: result.loopId, asideNames: result.asideNames, keptFiles });
  }
}

function sendFailure(error: unknown): CloudSendFailure {
  if (error instanceof CloudDisconnectedError) return { kind: 'offline' };
  if (error instanceof CloudHostError && error.code === 'excluded') return { kind: 'excluded' };
  // The cloud folder refused an attachment: its name is taken there in another spelling.
  if (error instanceof CloudRpcError && error.code === RpcErrorCode.invalidParams) return { kind: 'nameConflict' };
  // A folder in the cloud folder holds the attachment's name.
  if (error instanceof CloudRpcError && error.code === RpcErrorCode.nameTakenByFolder) return { kind: 'nameTakenByFolder' };
  return { kind: 'other', message: error instanceof Error ? error.message : String(error) };
}

const abandoning = new Set<string>();

function sendInProgress(localId: string): boolean {
  const { links, sends } = useCloudTaskStore.getState();
  const phase = sends[localId]?.phase;
  return Boolean(links[localId]) || abandoning.has(localId) || phase === 'preparing' || phase === 'uploading';
}

/**
 * Sends a cloud task for the local conversation `localId`: uploads the folder of this computer
 * when there is one, then creates the task and joins the conversation to it. A failed attempt
 * stays in the conversation with what it needs to be sent again (「重新上传」).
 */
export async function sendCloudTaskFromConversation(connection: CloudConnection, localId: string, request: CloudSendRequest): Promise<void> {
  if (sendInProgress(localId)) return;
  const deps = createCloudTaskDeps(connection);
  if (!deps) throw new Error('No cloud server is paired');
  await runSend(deps, localId, request, useCloudTaskStore.getState().sends[localId]?.record);
}

/** Sends the task; the server's id of its conversation once the task exists. */
async function runSend(deps: CloudTaskDeps, localId: string, request: CloudSendRequest, prepared: UploadRecord | undefined): Promise<string | undefined> {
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
      const created = await startCloudTask(deps, { task, cloudFolderId: request.cloudFolderId });
      joinConversation(localId, created.conversationId, created.queuePosition, created.goal);
      return created.conversationId;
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
      return undefined;
    }
    joinConversation(localId, result.conversationId, result.queuePosition, result.goal);
    return result.conversationId;
  } catch (error) {
    // The send stops here and its conversation says why, with 「重新上传」 and 「改用这台电脑」 (S3).
    const current = useCloudTaskStore.getState().sends[localId];
    const failure = sendFailure(error);
    useCloudTaskStore.getState().setSend(localId, {
      phase: 'failed', sentBytes: current?.sentBytes ?? 0, totalBytes: current?.totalBytes ?? 0, request, record, failure,
    });
    if (failure.kind === 'other') console.error('[cloud] sending the task failed', error);
    return undefined;
  }
}

function joinConversation(localId: string, cloudId: string, queuePosition?: number, goal?: CloudGoal): void {
  const store = useCloudTaskStore.getState();
  store.link(localId, cloudId);
  store.applyRunState(queuePosition !== undefined
    ? { conversationId: cloudId, state: 'queued', queuePosition }
    : { conversationId: cloudId, state: 'running' });
  if (goal) {
    store.applyGoal(cloudId, goal);
    useToastStore.getState().addToast({
      type: 'success',
      title: format(getI18n().chat.goal.created, { objective: goal.state.objective }),
    });
  }
  store.setSend(localId, null);
  store.setUploadRequest(localId, null);
}

/** Gives up a cloud send that did not go through, so the task can run on this computer (「改用这台电脑」). */
export async function abandonCloudSend(connection: CloudConnection, localId: string): Promise<void> {
  const store = useCloudTaskStore.getState();
  const record = store.sends[localId]?.record;
  const deps = createCloudTaskDeps(connection);
  abandoning.add(localId);
  try {
    if (record && deps) await forgetUpload(deps, record);
    store.setSend(localId, null);
    store.setUploadRequest(localId, null);
  } finally {
    abandoning.delete(localId);
  }
}

/**
 * 「选择存放位置」: writes back a conversation whose original folder is gone into a folder the
 * person picks in the main process's dialog titled `title`, which keeps it as the task's folder.
 */
export async function pickAndWriteBackMissingFolder(connection: CloudConnection, localId: string, title: string): Promise<void> {
  const cloudId = useCloudTaskStore.getState().links[localId];
  if (!cloudId) throw new Error('This conversation has no cloud task');
  const deps = createCloudTaskDeps(connection);
  if (!deps) throw new Error('No cloud server is paired');
  const picked = await chooseWriteBackFolder(deps, cloudId, title);
  if (picked === null) return;
  await writeBackToConversation(connection, cloudId, picked);
}

/** 「保存到电脑」: saves one result file of a task without a folder into a folder the person picks in a dialog titled `title`. */
export async function pickAndSaveResultFile(connection: CloudConnection, localId: string, change: FileChange, title: string): Promise<string | null> {
  const cloudId = useCloudTaskStore.getState().links[localId];
  if (!cloudId) throw new Error('This conversation has no cloud task');
  const deps = createCloudTaskDeps(connection);
  if (!deps) throw new Error('No cloud server is paired');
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
  if (useCloudTaskStore.getState().links[localId] !== cloudId) return;
  const { changes } = await deps.call('results.changes', { conversationId: cloudId });
  const current = useCloudTaskStore.getState();
  if (current.links[localId] !== cloudId) return;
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
  const refresh = async () => {
    const deps = createCloudTaskDeps(connection);
    if (!deps) return;
    const [{ items }, folders] = await Promise.all([deps.call('conversations.list', {}), listCloudFolders(deps)]);
    const store = useCloudTaskStore.getState();
    store.setConversations(items);
    store.setCloudFolders(folders);
    for (const [localId, cloudId] of Object.entries(store.links)) {
      const item = items.find((entry) => entry.id === cloudId);
      if (item && offersResultFiles(item) && item.status === 'finished') await loadResultFiles(deps, localId, cloudId);
    }

    const writeDeps: WriteBackDeps = {
      ...deps,
      recorder: localTurnRecorder(recorder),
      join: (folder, relative) => joinPath(folder, relative),
    };
    // Uploads that stopped (the computer slept, the app quit, the connection dropped) go on from
    // the main process's records, each in its conversation.
    await resumeUploads(deps);
    for (const result of await writeBackPending(writeDeps)) showWriteBackResult(result);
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
      if (record.handoffConversationId || retired.has(record.clientRequestId)) continue;
      const current = useCloudTaskStore.getState();
      const [localId, upload] = Object.entries(current.uploadRequests).find(([, entry]) => entry.clientRequestId === record.clientRequestId) ?? [];
      if (localId && sendInProgress(localId)) continue;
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
    if (event.type === 'goal.changed') {
      const { conversationId, goal } = event.payload as { conversationId: string; goal: CloudGoal | null };
      useCloudTaskStore.getState().applyGoal(conversationId, goal);
      return;
    }
    if (event.type !== 'run.state') return;
    const payload = event.payload as {
      conversationId: string;
      state: CloudRunState;
      queuePosition?: number;
      waitingFor?: CloudWaitingFor;
      pending?: { detail?: Record<string, unknown> };
    };
    const store = useCloudTaskStore.getState();
    store.applyRunState({
      conversationId: payload.conversationId,
      state: payload.state,
      queuePosition: payload.queuePosition,
      waitingFor: payload.waitingFor,
      pendingDetail: payload.pending?.detail,
    });
    if (payload.state !== 'finished') return;
    const localId = localIdForCloud(store.links, payload.conversationId);
    const deps = createCloudTaskDeps(connection);
    if (!localId || !deps) return;
    void deps.call('conversations.list', {}).then(async ({ items }) => {
      const item = items.find((entry) => entry.id === payload.conversationId);
      if (!item) return;
      if (offersResultFiles(item)) await loadResultFiles(deps, localId, item.id);
      else if (item.origin?.deviceId === deps.deviceId && item.origin.path) {
        // A folder the person chose for the task (「选择存放位置」) takes the place of the one it was sent from.
        const chosen = await deps.host<string | null>('writeBack.folder', { serverId: deps.serverId, conversationId: item.id });
        await writeBackToConversation(connection, item.id, chosen ?? item.origin.path, recorder);
      }
    });
  };

  const stopEvents = connection.onEvent(handleEvent);
  const stopWatch = watchCloudTasks({ connection, onPowerResume: subscribePowerResume, resume: refresh });
  void connection.start();
  return () => {
    stopWatch();
    stopEvents();
  };
}
