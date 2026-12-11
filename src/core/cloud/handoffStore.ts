import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export type HandoffState = 'waitingForCloudBoundary' | 'uploading' | 'checkingLocation' | 'cloud' | 'waitingForDeviceBoundary' | 'writingBack' | 'needsFolder' | 'device';
export interface OutgoingMove extends IncomingMove {
  armed?: string;
  queuedInputs: { id: string; text: string; timestamp: number }[];
  /** The conversation's location revision the transfer was sent from. */
  locationRevision: number;
}
export interface IncomingMove { serverId: string; deviceId: string; requestId: string }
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
interface HandoffStore {
  conversations: Record<string, HandoffState>;
  outgoing: Record<string, OutgoingMove>;
  incoming: Record<string, IncomingMove>;
  installed: Record<string, InstalledMove>;
  /** Per server, the `dataEpoch` whose conversations this computer last checked for ones it took back. */
  epochs: Record<string, string>;
  sent: Record<string, SentMove>;
  /**
   * Local conversation id → the server's id of it, for a conversation the server named (a cloud
   * task sent from this computer). Every other conversation has the same id on both sides.
   */
  serverConversations: Record<string, ServerConversation>;
}
type PersistedHandoffs = Pick<HandoffStore, 'outgoing' | 'incoming' | 'installed' | 'epochs' | 'sent' | 'serverConversations'>;
export const useHandoffStore = create<HandoffStore>()(persist(() => ({
  conversations: {}, outgoing: {}, incoming: {}, installed: {}, epochs: {}, sent: {}, serverConversations: {},
}), {
  name: 'abu-cloud-handoff', version: 6,
  partialize: ({ outgoing, incoming, installed, epochs, sent, serverConversations }): PersistedHandoffs =>
    ({ outgoing, incoming, installed, epochs, sent, serverConversations }),
  migrate: (persisted, version) => {
    let state = persisted as PersistedHandoffs;
    // Versions before 3 kept nothing that is still read.
    if (version < 3) state = { outgoing: {}, incoming: {}, installed: {}, epochs: {}, sent: {}, serverConversations: {} };
    if (version < 4) state = { ...state, epochs: {} };
    // Versions 3 and 4 kept no location revision with a move: settled from 0, a move whose receipt
    // is gone counts as accepted while the conversation is in the cloud.
    if (version < 5) {
      state = { ...state, sent: {},
        outgoing: Object.fromEntries(Object.entries(state.outgoing).map(([id, move]) => [id, { ...move, locationRevision: 0 }])) };
    }
    if (version < 6) state = { ...state, serverConversations: {} };
    return state;
  },
}));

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

export function stopHandoffContinuation(id: string, remainingFrom?: number): void {
  const move = useHandoffStore.getState().installed[id];
  if (!move?.completed) return;
  useHandoffStore.setState(s => ({ installed: { ...s.installed, [id]: { ...move, remainingFrom: remainingFrom ?? (move.dispatchingIndex ?? -1) + 1 } } }));
}
