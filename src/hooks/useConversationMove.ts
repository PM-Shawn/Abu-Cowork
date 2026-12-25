import { useMemo, useSyncExternalStore } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { RpcErrorCode } from '@abu/protocol';
import { format, useI18n } from '@/i18n';
import type { TranslationDict } from '@/i18n/types';
import { useConfirm } from '@/components/ds/confirm-context';
import { isConnectionLoss } from '@/core/cloud/bridge';
import { CloudRpcError } from '@/core/cloud/client';
import { formatCloudBytes } from '@/core/cloud/cloudTaskRuntime';
import { cloudConnection, type CloudSnapshot } from '@/core/cloud/connection';
import { logMoveFailure, MoveNoSpaceError, MoveRefusedError, type MoveRefusal } from '@/core/cloud/moveFailure';
import { cloudConversationOf, conversationPlace, type ConversationPlace } from '@/core/cloud/conversationPlace';
import { useHandoffStore, type HandoffState } from '@/core/cloud/handoffStore';
import { cloudTeamRefusalText } from '@/core/cloud/teamSync';
import { useChatStore } from '@/stores/chatStore';
import { linkedCloudId, useCloudTaskStore, type CloudConversationState } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';

/** Where the conversation `id` runs and the move its menus offer; null for no conversation. */
export function useConversationPlace(id: string | null): ConversationPlace | null {
  const snapshot = useSyncExternalStore(cloudConnection.subscribe, cloudConnection.getSnapshot);
  const entry = useChatStore((s) => (id ? s.conversationIndex[id] : undefined));
  const handoff = useHandoffStore(useShallow((s) => (id ? {
    phase: s.conversations[id], moveBack: s.moveBacks[id], outgoing: s.outgoing[id], sent: s.sent[id], named: s.serverConversations[id],
  } : null)));
  const cloudTasks = useCloudTaskStore(useShallow((s) => (id ? {
    link: s.links[id], send: s.sends[id], uploadRequest: s.uploadRequests[id], listed: s.conversations,
  } : null)));
  if (!id || !handoff || !cloudTasks) return null;
  const only = <T>(value: T | undefined): Record<string, T> => (value === undefined ? {} : { [id]: value });
  return conversationPlace(id, {
    snapshot,
    entry,
    handoff: {
      conversations: only(handoff.phase), moveBacks: only(handoff.moveBack), outgoing: only(handoff.outgoing),
      sent: only(handoff.sent), serverConversations: only(handoff.named),
    },
    cloudTasks: { links: only(cloudTasks.link), sends: only(cloudTasks.send), uploadRequests: only(cloudTasks.uploadRequest), conversations: cloudTasks.listed },
  });
}

function serverConversation(item: CloudConversationState | undefined, snapshot: CloudSnapshot, phase: HandoffState | undefined, writable: boolean) {
  return !writable && (!phase || phase === 'cloud') && item?.location === 'cloud' && !!snapshot.server
    && (!item.serverId || item.serverId === snapshot.server.serverId);
}

/** A conversation created elsewhere has no local link and uses the server's id directly. */
export function useCloudConversationId(id: string | null | undefined): string | undefined {
  const snapshot = useSyncExternalStore(cloudConnection.subscribe, cloudConnection.getSnapshot);
  const link = useCloudTaskStore((s) => (id ? s.links[id] : undefined));
  const listed = useCloudTaskStore((s) => (id ? s.conversations[id] : undefined));
  const writable = useChatStore((s) => !!id && !!s.conversationIndex[id] && !s.conversationIndex[id].readOnly);
  const handoff = useHandoffStore(useShallow((s) => (id ? { phase: s.conversations[id], sent: s.sent[id], named: s.serverConversations[id] } : null)));
  if (!id || !handoff) return undefined;
  const only = <T>(value: T | undefined): Record<string, T> => (value === undefined ? {} : { [id]: value });
  const linked = linkedCloudId(only(link), id, snapshot.server?.serverId);
  if (!linked && !handoff.sent && serverConversation(listed, snapshot, handoff.phase, writable)) return id;
  return cloudConversationOf(id, {
    snapshot,
    handoff: { conversations: only(handoff.phase), sent: only(handoff.sent), serverConversations: only(handoff.named) },
    cloudTasks: { links: only(link) },
  });
}

/** Whether the conversation `id` is in the cloud: a cloud task sent or being sent, or a move there. */
export function useIsCloudConversation(id: string | null | undefined): boolean {
  const sending = useCloudTaskStore((s) => Boolean(id && (s.sends[id] || s.uploadRequests[id])));
  return useCloudConversationId(id) !== undefined || sending;
}

/**
 * Show each waiting cloud conversation once, using its local id when one exists.
 */
export function useCloudWaitingConversations(): string[] {
  const snapshot = useSyncExternalStore(cloudConnection.subscribe, cloudConnection.getSnapshot);
  const links = useCloudTaskStore((s) => s.links);
  const listed = useCloudTaskStore((s) => s.conversations);
  const goals = useCloudTaskStore((s) => s.goals);
  const needsFolder = useCloudTaskStore((s) => s.needsFolder);
  const index = useChatStore((s) => s.conversationIndex);
  const handoff = useHandoffStore(useShallow((s) => ({ conversations: s.conversations, sent: s.sent, serverConversations: s.serverConversations })));
  return useMemo(() => {
    const localIds = new Map<string, string>();
    for (const id of [...Object.keys(links), ...Object.keys(handoff.sent)]) {
      const cloudId = cloudConversationOf(id, { snapshot, handoff, cloudTasks: { links } });
      if (cloudId) localIds.set(cloudId, id);
    }
    return Object.values(listed)
      .filter((item) => {
        const { id, serverId } = item;
        if (item.location !== 'cloud' || (serverId && serverId !== snapshot.server?.serverId)) return false;
        if (item.status !== 'waiting' && goals[id]?.state.phase !== 'blocked' && !needsFolder[localIds.get(id) ?? id]) return false;
        if (localIds.has(id)) return true;
        return !linkedCloudId(links, id, snapshot.server?.serverId) && !handoff.sent[id]
          && serverConversation(item, snapshot, handoff.conversations[id], !!index[id] && !index[id].readOnly);
      })
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(({ id }) => localIds.get(id) ?? id);
  }, [snapshot, links, listed, handoff, index, goals, needsFolder]);
}

/**
 * The conversations another computer paired with the same server runs and syncs there (S18), most
 * recently changed first: each is listed here under the server's id and opened as that computer's
 * copy. One this computer holds a conversation of its own for (a task it sent, a move it made) is
 * left out. Only a list read under the current pairing (the server and this computer's device there)
 * and under the server's current data epoch is shown: after pairing again, or once the server's data
 * was restored from a backup, none is shown until the list is read again.
 */
export function useOtherComputerConversations(): CloudConversationState[] {
  const snapshot = useSyncExternalStore(cloudConnection.subscribe, cloudConnection.getSnapshot);
  const links = useCloudTaskStore((s) => s.links);
  const listed = useCloudTaskStore((s) => s.conversations);
  const listedUnder = useCloudTaskStore((s) => s.listedUnder);
  const index = useChatStore((s) => s.conversationIndex);
  const handoff = useHandoffStore(useShallow((s) => ({ conversations: s.conversations, sent: s.sent, serverConversations: s.serverConversations })));
  return useMemo(() => {
    const server = snapshot.server;
    if (!server || listedUnder?.serverId !== server.serverId || listedUnder.deviceId !== server.deviceId) return [];
    // Each connection brings a new snapshot; between connections the data epoch last read stands.
    const dataEpoch = cloudConnection.connectionClock()?.hello.dataEpoch;
    if (dataEpoch !== undefined && dataEpoch !== listedUnder.dataEpoch) return [];
    const heldHere = new Set<string>();
    for (const id of [...Object.keys(links), ...Object.keys(handoff.sent)]) {
      const cloudId = cloudConversationOf(id, { snapshot, handoff, cloudTasks: { links } });
      if (cloudId) heldHere.add(cloudId);
    }
    return Object.values(listed)
      .filter((item) => item.location === 'device' && item.serverId === server.serverId
        && !!item.deviceId && item.deviceId !== server.deviceId && !index[item.id] && !heldHere.has(item.id))
      .sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }, [snapshot, links, listed, listedUnder, handoff, index]);
}

/** The server's state of the conversation `id` while it is in the cloud: its run, queue place and wait. */
export function useCloudConversationState(id: string | null | undefined): CloudConversationState | undefined {
  const cloudId = useCloudConversationId(id);
  return useCloudTaskStore((s) => (cloudId ? s.conversations[cloudId] : undefined));
}

function refusalText(t: TranslationDict, reason: MoveRefusal): string {
  switch (reason) {
    case 'unavailable': return t.cloud.moveUnavailable;
    case 'moving': return t.cloud.moveInProgress;
    case 'gone': return t.cloud.moveConversationGone;
    case 'tooLarge': return t.cloudRun.handoffConversationTooLarge;
    case 'queuedDeviceInput': return t.cloudRun.handoffQueuedDeviceInput;
    case 'unsentMessages': return t.cloud.moveUnsentMessages;
    case 'teamLeaderNotHere': return t.cloud.moveTeamLeaderMissing;
    default: return cloudTeamRefusalText(t, reason);
  }
}

function serverText(t: TranslationDict, code: number): string {
  switch (code) {
    case RpcErrorCode.notFound: return t.cloud.moveConversationGone;
    case RpcErrorCode.alreadyHandled: return t.cloud.moveInProgress;
    case RpcErrorCode.diskFull: return t.cloud.moveServerSpaceLow;
    case RpcErrorCode.fileChangesUnfinished: return t.cloud.moveFileChangesUnfinished;
    case RpcErrorCode.outcomeUnknown: return t.cloudRun.deviceOutcomeUnknown;
    default: return t.cloud.moveFailed;
  }
}

/**
 * Why a move of a conversation between this computer and the cloud did not happen, in the
 * interface's words; the cause itself goes to the console only (`logMoveFailure`).
 */
function moveFailureText(t: TranslationDict, error: unknown, connected: boolean): string {
  logMoveFailure(error);
  if (isConnectionLoss(error) || !connected) return t.cloud.serverOffline;
  if (error instanceof MoveRefusedError) return refusalText(t, error.reason);
  if (error instanceof MoveNoSpaceError) {
    return format(t.cloud.moveNotEnoughSpace, { needed: formatCloudBytes(error.neededBytes), free: formatCloudBytes(error.freeBytes) });
  }
  if (error instanceof CloudRpcError) return serverText(t, error.code);
  return t.cloud.moveFailed;
}

/** 「交给云端继续」, 「移回这台电脑」 and the cancel of a move that waits for the step in progress. */
export function useConversationMoves() {
  const { t } = useI18n();
  const confirm = useConfirm();
  const addToast = useToastStore((s) => s.addToast);
  return useMemo(() => {
    const failureText = (error: unknown) => moveFailureText(t, error, cloudConnection.getSnapshot().status === 'connected');
    const titleOf = (move: 'toCloud' | 'toDevice') => (move === 'toCloud' ? t.cloud.moveToCloud : t.cloud.moveToDevice);
    return {
      toCloud: async (id: string) => {
        // The move's code loads with the first move: the views that offer it open with the app.
        const { getHandoffDeviceConnectors, handoffToCloud } = await import('@/core/cloud/handoff');
        try {
          // Connectors only this computer has are listed before the conversation leaves it, in a
          // question named by the conversation; one deleted meanwhile is asked about and moved nowhere.
          const connectors = await getHandoffDeviceConnectors(id);
          if (connectors.length > 0) {
            const title = useChatStore.getState().conversationIndex[id]?.title;
            if (title === undefined) return;
            const confirmed = await confirm({
              title: t.cloud.moveToCloud,
              message: `${title}\n${format(t.cloud.localOnlyConnectorsNotice, { names: connectors.map((connector) => connector.name).join('、') })}`,
              confirmLabel: t.cloud.moveToCloud,
            });
            if (!confirmed || !useChatStore.getState().conversationIndex[id]) return;
          }
          await handoffToCloud(id);
        } catch (error) {
          addToast({ type: 'error', title: t.cloud.moveToCloud, message: failureText(error) });
          return;
        }
      },
      toDevice: async (id: string) => {
        const { moveBackToThisComputer } = await import('@/core/cloud/moveBack');
        try {
          await moveBackToThisComputer(id);
        } catch (error) {
          addToast({ type: 'error', title: t.cloud.moveToDevice, message: failureText(error) });
        }
      },
      cancel: async (id: string, move: 'toCloud' | 'toDevice') => {
        const [{ cancelHandoff }, { cancelMoveBack }] = await Promise.all([import('@/core/cloud/handoff'), import('@/core/cloud/moveBack')]);
        try {
          await (move === 'toCloud' ? cancelHandoff(id) : cancelMoveBack(id));
        } catch (error) {
          addToast({ type: 'error', title: titleOf(move), message: failureText(error) });
        }
      },
    };
  }, [t, confirm, addToast]);
}
