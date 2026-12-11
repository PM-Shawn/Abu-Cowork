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
export interface CheckedServer {
  dataEpoch: string;
  deletedCursor: number;
}
interface HandoffStore {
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
}
type PersistedHandoffs = Pick<HandoffStore, 'outgoing' | 'incoming' | 'installed' | 'epochs' | 'sent'>;
export const useHandoffStore = create<HandoffStore>()(persist(() => ({ conversations: {}, outgoing: {}, incoming: {}, installed: {}, epochs: {}, sent: {} }), {
  name: 'abu-cloud-handoff', version: 6,
  partialize: ({ outgoing, incoming, installed, epochs, sent }): PersistedHandoffs => ({ outgoing, incoming, installed, epochs, sent }),
  migrate: (persisted, version) => {
    let state = persisted as PersistedHandoffs;
    // Versions before 3 kept nothing that is still read.
    if (version < 3) state = { outgoing: {}, incoming: {}, installed: {}, epochs: {}, sent: {} };
    if (version < 4) state = { ...state, epochs: {} };
    // Versions 3 and 4 kept no location revision with a move: settled from 0, a move whose receipt
    // is gone counts as accepted while the conversation is in the cloud.
    if (version < 5) {
      state = { ...state, sent: {},
        outgoing: Object.fromEntries(Object.entries(state.outgoing).map(([id, move]) => [id, { ...move, locationRevision: 0 }])) };
    }
    // Versions before 6 kept no deletion cursor: the next connection checks each server again and reads all its deletions.
    if (version < 6) state = { ...state, epochs: {} };
    return state;
  },
}));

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

/** Forgets the accepted transfer of a conversation deleted on this computer. */
export function forgetSent(id: string): void {
  if (!useHandoffStore.getState().sent[id]) return;
  useHandoffStore.setState(({ sent }) => ({ sent: Object.fromEntries(Object.entries(sent).filter(([key]) => key !== id)) }));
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
