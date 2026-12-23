import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { sameCloudOrigin, setQueueOriginReader, type CloudInputOrigin } from '@/core/agent/queuedInputOrigin';
import { cloudConnection } from './connection';

export type HandoffState = 'waitingForCloudBoundary' | 'uploading' | 'checkingLocation' | 'cloud' | 'waitingForDeviceBoundary' | 'writingBack' | 'needsFolder' | 'device';
export interface OutgoingMove extends IncomingMove {
  armed?: string;
  queuedInputs: { id: string; text: string; timestamp: number; cloudOrigin?: CloudInputOrigin }[];
  /** The conversation's location revision the transfer was sent from. */
  locationRevision: number;
  /** The upload of the conversation's folder the transfer names (the record's `clientRequestId`). */
  uploadRequestId?: string;
}
export interface IncomingMove { serverId: string; deviceId: string; requestId: string; conversationId?: string; dataEpoch?: string }
export interface InstalledMove extends IncomingMove {
  completeId: string;
  completed?: boolean;
  filesInstalled?: boolean;
  dispatchingIndex?: number;
  remainingFrom?: number;
}
/**
 * A transfer to the cloud the server accepted: if a restored server shows the conversation on
 * this computer again, the computer takes it back with the queued inputs the cloud never received.
 */
export interface SentMove extends IncomingMove {
  queuedInputs: OutgoingMove['queuedInputs'];
  /** The conversation's message count when it left. */
  messageCount: number;
}
/** The id a server gave a conversation of this computer: a cloud task sent from it is named by the server. */
export interface ServerConversation { serverId: string; conversationId: string }
export interface CheckedServer {
  dataEpoch: string;
  deletedCursor: number;
}
interface HandoffStore {
  writableOn: Record<string, CloudInputOrigin>;
  conversations: Record<string, HandoffState>;
  outgoing: Record<string, OutgoingMove>;
  incoming: Record<string, IncomingMove>;
  installed: Record<string, InstalledMove>;
  /**
   * Per server, the `dataEpoch` whose conversations this computer last checked for ones it took
   * back, and the `deletedCursor` of the deletions it read under that number.
   */
  epochs: Record<string, CheckedServer>;
  sent: Record<string, SentMove>;
  /**
   * Local conversation id → the server's id of it, for a conversation the server named (a cloud
   * task sent from this computer). Every other conversation has the same id on both sides.
   */
  serverConversations: Record<string, ServerConversation>;
  /**
   * Local conversation id → the earlier pairing of this computer with the server that the server
   * still shows the conversation on: its move back was done under that pairing and installed
   * under a later one (`settleEarlierInstalls`). The conversation is this computer's and stays
   * writable here.
   */
  earlierPairings: Record<string, { serverId: string; deviceId: string }>;
}
type PersistedHandoffs = Pick<HandoffStore, 'outgoing' | 'incoming' | 'installed' | 'epochs' | 'sent' | 'serverConversations' | 'earlierPairings' | 'writableOn'>;
export const useHandoffStore = create<HandoffStore>()(persist(() => ({
  conversations: {}, outgoing: {}, incoming: {}, installed: {}, epochs: {}, sent: {}, serverConversations: {}, earlierPairings: {}, writableOn: {},
}), {
  name: 'abu-cloud-handoff', version: 10,
  partialize: ({ outgoing, incoming, installed, epochs, sent, serverConversations, earlierPairings, writableOn }): PersistedHandoffs =>
    ({ outgoing, incoming, installed, epochs, sent, serverConversations, earlierPairings, writableOn }),
  migrate: (persisted, version) => {
    let state = persisted as PersistedHandoffs;
    // Versions before 3 kept nothing that is still read.
    if (version < 3) state = { outgoing: {}, incoming: {}, installed: {}, epochs: {}, sent: {}, serverConversations: {}, earlierPairings: {}, writableOn: {} };
    if (version < 4) state = { ...state, epochs: {} };
    // Versions 3 and 4 kept no location revision with a move: settled from 0, a move whose receipt
    // is gone counts as accepted while the conversation is in the cloud.
    if (version < 5) {
      state = { ...state, sent: {},
        outgoing: Object.fromEntries(Object.entries(state.outgoing).map(([id, move]) => [id, { ...move, locationRevision: 0 }])) };
    }
    // A version 6 store kept the server names or the deletion cursor, never both.
    if (version < 7) {
      // Versions before 7 kept no deletion cursor with a checked number: the next connection checks each server again and reads all its deletions.
      state = { ...state, epochs: {}, serverConversations: version < 6 ? {} : state.serverConversations ?? {} };
    }
    if (version < 8) state = { ...state, earlierPairings: {} };
    // A previous grant did not name its conversation. A fresh installation or reclaim must establish it.
    if (version < 10) state = { ...state, writableOn: {} };
    return state;
  },
}));

export function setWritableOn(localId: string, origin?: CloudInputOrigin) {
  const writableOn = { ...useHandoffStore.getState().writableOn };
  if (origin) writableOn[localId] = { ...origin };
  else delete writableOn[localId];
  useHandoffStore.setState({ writableOn });
}

export function currentInputOrigin(id: string): CloudInputOrigin | undefined {
  const { server, dataEpoch, status } = cloudConnection.getSnapshot();
  if (!server || status === 'unpaired' || status === 'loading') return;
  const epoch = cloudConnection.connectionClock()?.hello.dataEpoch ?? dataEpoch;
  if (!epoch) return;
  return { serverId: server.serverId, deviceId: server.deviceId, dataEpoch: epoch, conversationId: serverConversationId(id, server.serverId) };
}

setQueueOriginReader(id => {
  const line = useHandoffStore.getState().writableOn[id];
  return line && sameCloudOrigin(line, currentInputOrigin(id)) ? line : undefined;
});

/** The id `serverId` knows the conversation `localId` of this computer by. */
export function serverConversationId(localId: string, serverId: string): string {
  const named = useHandoffStore.getState().serverConversations[localId];
  return named?.serverId === serverId ? named.conversationId : localId;
}

/** The conversation of this computer that `serverId` knows as `conversationId`. */
export function localConversationId(conversationId: string, serverId: string): string {
  for (const [localId, named] of Object.entries(useHandoffStore.getState().serverConversations)) {
    if (named.serverId === serverId && named.conversationId === conversationId) return localId;
  }
  return conversationId;
}

/**
 * The `conversations.list` params that ask a server only for the deletions after the ones this
 * computer read under its current `dataEpoch`; a server it has not checked under that number lists them all.
 */
export function listParams(serverId: string, dataEpoch: string | undefined): { deletedSince?: number } {
  const checked = useHandoffStore.getState().epochs[serverId];
  return checked && dataEpoch !== undefined && checked.dataEpoch === dataEpoch ? { deletedSince: checked.deletedCursor } : {};
}

/**
 * This computer holds a copy of the conversation it can write, imported conversations included:
 * the mirror sends it to the paired server, and the computer keeps it when that server is restored.
 */
export function holdsWritableCopy(meta: { readOnly?: boolean }): boolean {
  return !meta.readOnly;
}

/** Forgets the accepted transfer of a conversation deleted on this computer, and the server's name for it. */
export function forgetSent(id: string): void {
  const { sent, serverConversations, earlierPairings, writableOn } = useHandoffStore.getState();
  if (!sent[id] && !serverConversations[id] && !earlierPairings[id] && !writableOn[id]) return;
  const without = <T>(record: Record<string, T>) => Object.fromEntries(Object.entries(record).filter(([key]) => key !== id));
  useHandoffStore.setState({ sent: without(sent), serverConversations: without(serverConversations), earlierPairings: without(earlierPairings), writableOn: without(writableOn) });
}

/** Whether `deviceId` is an earlier pairing of this computer that `serverId` shows the conversation `id` on. */
export function shownUnderEarlierPairing(id: string, serverId: string, deviceId: string | undefined): boolean {
  const earlier = useHandoffStore.getState().earlierPairings[id];
  return earlier !== undefined && earlier.serverId === serverId && earlier.deviceId === deviceId;
}

/** Notes, or with `deviceId` undefined forgets, the earlier pairing `serverId` shows the conversation `id` on. */
export function setEarlierPairing(id: string, serverId: string, deviceId?: string): void {
  useHandoffStore.setState(({ earlierPairings }) => {
    const next = { ...earlierPairings };
    if (deviceId === undefined) delete next[id];
    else next[id] = { serverId, deviceId };
    return { earlierPairings: next };
  });
}

/** Forgets the accepted transfers recorded with a server this computer is no longer paired with. */
export function forgetSentToServer(serverId: string): void {
  useHandoffStore.setState(({ sent }) => ({ sent: Object.fromEntries(Object.entries(sent).filter(([, move]) => move.serverId !== serverId)) }));
}

export function stopHandoffContinuation(id: string, remainingFrom?: number): void {
  const move = useHandoffStore.getState().installed[id];
  if (!move?.completed) return;
  useHandoffStore.setState(s => ({ installed: { ...s.installed, [id]: { ...move, remainingFrom: remainingFrom ?? (move.dispatchingIndex ?? -1) + 1 } } }));
}
