import { useMemo, useSyncExternalStore } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { format, useI18n } from '@/i18n';
import { useConfirm } from '@/components/ds/confirm-context';
import { cloudConnection, type CloudSnapshot } from '@/core/cloud/connection';
import { moveFailureText } from '@/core/cloud/moveFailureText';
import { cloudConversationOf, conversationPlace, serverIdOf, type ConversationPlace } from '@/core/cloud/conversationPlace';
import { useHandoffStore, type HandoffState } from '@/core/cloud/handoffStore';
import { useChatStore } from '@/stores/chatStore';
import { linkedCloudId, useCloudTaskStore, type CloudConversationState } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';

/** Where the conversation `id` runs and the move its menus offer; null for no conversation. */
export function useConversationPlace(id: string | null): ConversationPlace | null {
  const snapshot = useSyncExternalStore(cloudConnection.subscribe, cloudConnection.getSnapshot);
  const entry = useChatStore((s) => (id ? s.conversationIndex[id] : undefined));
  const handoff = useHandoffStore(useShallow((s) => (id ? {
    phase: s.conversations[id], moveBack: s.moveBacks[id], handOver: s.handOvers[id], sent: s.sent[id], named: s.serverConversations[id],
  } : null)));
  const cloudTasks = useCloudTaskStore(useShallow((s) => (id ? {
    link: s.links[id], send: s.sends[id], uploadRequest: s.uploadRequests[id], listed: s.conversations, copies: s.copies, deletions: s.deletions,
  } : null)));
  if (!id || !handoff || !cloudTasks) return null;
  const only = <T>(value: T | undefined): Record<string, T> => (value === undefined ? {} : { [id]: value });
  return conversationPlace(id, {
    snapshot,
    entry,
    handoff: {
      conversations: only(handoff.phase), moveBacks: only(handoff.moveBack), handOvers: only(handoff.handOver),
      sent: only(handoff.sent), serverConversations: only(handoff.named),
    },
    cloudTasks: {
      links: only(cloudTasks.link), sends: only(cloudTasks.send), uploadRequests: only(cloudTasks.uploadRequest),
      conversations: cloudTasks.listed, copies: cloudTasks.copies, deletions: cloudTasks.deletions,
    },
  });
}

export function serverConversation(item: CloudConversationState | undefined, snapshot: CloudSnapshot, phase: HandoffState | undefined, writable: boolean) {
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

/** The id the paired server knows the conversation `id` by, wherever it is. */
function useServerId(id: string): string {
  const { server } = useSyncExternalStore(cloudConnection.subscribe, cloudConnection.getSnapshot);
  const link = useCloudTaskStore((s) => s.links[id]);
  const named = useHandoffStore((s) => s.serverConversations[id]);
  return serverIdOf(id, server?.serverId, { serverConversations: named ? { [id]: named } : {} }, { links: link ? { [id]: link } : {} });
}

/** What the server last said of the conversation `id` with its copy. */
export function useServerCopy(id: string) {
  const cloudId = useServerId(id);
  return useCloudTaskStore((s) => s.copies[cloudId]);
}

/** The delete of the conversation `id` that is on record. */
export function useConversationDeletion(id: string) {
  const cloudId = useServerId(id);
  const deletion = useCloudTaskStore((s) => s.deletions[cloudId]);
  return useMemo(() => deletion && { ...deletion, cloudId }, [deletion, cloudId]);
}

/** The server's state of the conversation `id` while it is in the cloud: its run, queue place and wait. */
export function useCloudConversationState(id: string | null | undefined): CloudConversationState | undefined {
  const cloudId = useCloudConversationId(id);
  return useCloudTaskStore((s) => (cloudId ? s.conversations[cloudId] : undefined));
}

/** 「交给云端继续」, 「移回这台电脑」, 「取回到这台电脑」 and the cancel of a move that waits for the step in progress. */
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
        const [{ getHandoffDeviceConnectors }, { moveToCloud }] = await Promise.all([import('@/core/cloud/handoff'), import('@/core/cloud/moveToCloud')]);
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
          await moveToCloud(id);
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
      takeBack: async (id: string) => {
        const { takeBackToThisComputer } = await import('@/core/cloud/moveBack');
        try {
          await takeBackToThisComputer(id);
        } catch (error) {
          addToast({ type: 'error', title: t.cloud.takeBackToDevice, message: failureText(error) });
        }
      },
      cancel: async (id: string, move: 'toCloud' | 'toDevice') => {
        const [{ cancelMoveToCloud }, { cancelMoveBack }] = await Promise.all([import('@/core/cloud/moveToCloud'), import('@/core/cloud/moveBack')]);
        try {
          await (move === 'toCloud' ? cancelMoveToCloud(id) : cancelMoveBack(id));
        } catch (error) {
          addToast({ type: 'error', title: titleOf(move), message: failureText(error) });
        }
      },
    };
  }, [t, confirm, addToast]);
}
