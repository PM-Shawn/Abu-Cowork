/** What redoing a turn needs of a conversation in the cloud, where the server cuts the conversation and runs it again. */
import type { RerunPlan } from '@abu/protocol';
import { invokeCloud } from '@/core/cloud/bridge';
import { cloudSendFailureReason, sendFailure, writeWaitingResults } from '@/core/cloud/cloudTaskRuntime';
import { cloudConnection } from '@/core/cloud/connection';
import { cloudConversationOf } from '@/core/cloud/conversationPlace';
import { lineOf, sameLine, type DataLine } from '@/core/cloud/dataLine';
import { folderSideOf, planInFolder } from '@/core/cloud/folderRestore';
import { refreshCloudCopy } from '@/core/cloud/handoff';
import { useHandoffStore } from '@/core/cloud/handoffStore';
import { isCloudSendUnfinished, isConversationHandoffActive, subscribeToHandoffs } from '@/core/cloud/localDispatchHandoff';
import type { OwnFiles } from '@/core/cloud/operations';
import { runAgain, type RunAgain } from '@/core/cloud/runAgain';
import type { PlannedFile, TurnUndoPlan } from '@/core/session/turnUndo';
import { serverConversation } from '@/hooks/useConversationMove';
import { readOnConnection } from '@/hooks/useCloudRun';
import { mayWrite } from '@/hooks/useTurnChanges';
import { getI18n } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore, type CloudCopy, type CloudRunState } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';
import type { Message } from '@/types';

export interface CloudRedoPlace {
  cloudId: string;
  line: DataLine;
  /** The version of the conversation the person sees. */
  version: CloudCopy['version'];
  /** The task came from this computer: with the folder it was sent from, when it had one. */
  sentFrom?: { path?: string };
}

const ENDED: ReadonlySet<CloudRunState> = new Set(['finished', 'failed', 'stopped']);

/** The conversation `id` in the cloud when a turn of it can be redone now: at rest, read on this connection, with nothing of it on its way. */
export function cloudRedoPlace(id: string): CloudRedoPlace | undefined {
  const snapshot = cloudConnection.getSnapshot();
  const line = lineOf(snapshot);
  if (!line || !cloudConnection.connectionClock()?.hello.capabilities?.includes('rerun')) return undefined;
  const cloudTasks = useCloudTaskStore.getState();
  const handoff = useHandoffStore.getState();
  const chat = useChatStore.getState();
  const entry = chat.conversationIndex[id];
  const phase = handoff.conversations[id];
  const startedThere = !handoff.sent[id] && serverConversation(cloudTasks.conversations[id], snapshot, phase, !!entry && !entry.readOnly);
  const cloudId = cloudConversationOf(id, { snapshot, handoff, cloudTasks }) ?? (startedThere ? id : undefined);
  const listed = cloudId === undefined ? undefined : cloudTasks.conversations[cloudId];
  const copy = cloudId === undefined ? undefined : cloudTasks.copies[cloudId];
  if (!cloudId || listed?.location !== 'cloud' || listed.locationCurrent === false || !readOnConnection(listed, snapshot)) return undefined;
  if (!copy || !sameLine(copy.line, line)) return undefined;

  const moving = (phase !== undefined && phase !== 'cloud') || handoff.moveBacks[id] || isConversationHandoffActive(id);
  const works = !ENDED.has(listed.status) || listed.compaction?.state === 'running' || listed.queuedInputs?.length || listed.handedInputs?.length
    || cloudTasks.goals[cloudId]?.state.phase === 'active';
  const asked = isCloudSendUnfinished(id, cloudTasks) || cloudTasks.deletions[cloudId] || cloudTasks.asking[cloudId]?.length
    || cloudTasks.messages[id]?.some(({ state }) => state !== 'offered');
  if (moving || works || asked) return undefined;
  const { workspaceKind, origin } = listed;
  return {
    cloudId, line, version: copy.version, ...(workspaceKind === 'upload' && origin?.deviceId === line.deviceId && { sentFrom: { path: origin.path } }),
  };
}

/** Calls `listener` when something `cloudRedoPlace` reads may have changed. */
export function subscribeToCloudRedo(listener: () => void): () => void {
  const ends = [
    cloudConnection.subscribe(listener), useCloudTaskStore.subscribe(listener), useHandoffStore.subscribe(listener), subscribeToHandoffs(listener),
  ];
  return () => { for (const end of ends) end(); };
}

/** An image edit goes to its service as it was asked for, so its turn does not run again from its words. */
export function editsImage(messages: readonly Message[], message: Message): boolean {
  const request = message.role === 'user' ? message : messages.find(({ role, loopId, steered }) => role === 'user' && loopId === message.loopId && !steered);
  return request?.imageEditRequest !== undefined;
}

/** The plan of the server as the question shows it. */
function shownPlan({ willRestore, wontRestore }: RerunPlan): TurnUndoPlan {
  return {
    willRestore: willRestore.map(({ path, exists, target }): PlannedFile => ({
      path, display: path, action: target.kind === 'absent' ? 'delete' : exists ? 'write-before' : 'put-back',
    })),
    wontRestore: wontRestore.map(({ path, reason }) => ({ path, display: path, reason })),
  };
}

/**
 * What running the conversation `id` again without the turns `runs` can do to files: as the question
 * shows it, and what of it is this computer's.
 */
export async function filesOfRerun(id: string, { cloudId, line, sentFrom }: CloudRedoPlace, plan: RerunPlan, runs: string[]):
Promise<{ shown: TurnUndoPlan; ownFiles: OwnFiles }> {
  const own = { conversationId: id, runs, files: [] };
  if (!sentFrom) return { shown: shownPlan(plan), ownFiles: own };
  const root = await invokeCloud<string | null>('writeBack.folder', { serverId: line.serverId, conversationId: cloudId }) ?? sentFrom.path;
  if (root === undefined) {
    const files = plan.willRestore.map(({ path, target }) => ({ path, now: folderSideOf(target), target: folderSideOf(target) }));
    return { shown: shownPlan(plan), ownFiles: { ...own, files } };
  }
  const { shown, files } = await planInFolder(plan, id, root, runs, { authorize: (path) => mayWrite(id, path) });
  return { shown, ownFiles: { ...own, root, files } };
}

/**
 * Before a turn of the conversation `id`, whose task came from this computer, is redone: the results
 * still to come are written into its folder, as they would be there already had it run here, and the
 * copy is read again, since the server counts a write-back as a change of the conversation. The
 * place as it is after that; undefined, with a notice, when it cannot be redone.
 */
export async function placeWithResults(id: string, cloudId: string): Promise<CloudRedoPlace | undefined> {
  const t = getI18n();
  const { addToast } = useToastStore.getState();
  const shown = () => (useChatStore.getState().conversations[id]?.messages ?? []).map((message) => message.id).join();
  const before = shown();
  try {
    if (await writeWaitingResults(cloudId)) {
      await refreshCloudCopy(id);
      const place = cloudRedoPlace(id);
      if (place?.cloudId === cloudId) {
        if (shown() === before) return place;
        addToast({ type: 'info', title: t.cloud.rerunChanged });
        return undefined;
      }
    }
    addToast({ type: 'info', title: t.cloud.sendUnavailable });
  } catch (error) {
    addToast({ type: 'error', title: t.cloud.messageNotSent, message: cloudSendFailureReason(t, sendFailure(error)) });
  }
  return undefined;
}

/** `runAgain` for the page: a notice says why the request could not be saved, and nothing has happened then. */
export async function startAgain(request: RunAgain): ReturnType<typeof runAgain> {
  const t = getI18n();
  const { addToast } = useToastStore.getState();
  try {
    const started = await runAgain(request);
    if (!started) addToast({ type: 'info', title: t.cloud.sendUnavailable });
    return started;
  } catch (error) {
    addToast({ type: 'error', title: t.cloud.messageNotSent, message: cloudSendFailureReason(t, sendFailure(error)) });
    return undefined;
  }
}
