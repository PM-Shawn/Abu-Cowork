import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export type HandoffState = 'waitingForCloudBoundary' | 'uploading' | 'checkingLocation' | 'cloud' | 'waitingForDeviceBoundary' | 'writingBack' | 'needsFolder' | 'device';
export interface OutgoingMove extends IncomingMove { armed?: string; queuedInputs: { id: string; text: string; timestamp: number }[] }
export interface IncomingMove { serverId: string; deviceId: string; requestId: string }
export interface InstalledMove extends IncomingMove {
  completeId: string;
  completed?: boolean;
  filesInstalled?: boolean;
  dispatchingIndex?: number;
  remainingFrom?: number;
}
interface HandoffStore {
  conversations: Record<string, HandoffState>;
  outgoing: Record<string, OutgoingMove>;
  incoming: Record<string, IncomingMove>;
  installed: Record<string, InstalledMove>;
  /** Per server, the `dataEpoch` whose conversations this computer last checked for ones it took back. */
  epochs: Record<string, string>;
}
type PersistedHandoffs = Pick<HandoffStore, 'outgoing' | 'incoming' | 'installed' | 'epochs'>;
export const useHandoffStore = create<HandoffStore>()(persist(() => ({ conversations: {}, outgoing: {}, incoming: {}, installed: {}, epochs: {} }), {
  name: 'abu-cloud-handoff', version: 4,
  partialize: ({ outgoing, incoming, installed, epochs }): PersistedHandoffs => ({ outgoing, incoming, installed, epochs }),
  migrate: (persisted, version) => {
    let state = persisted as PersistedHandoffs;
    // Versions before 3 kept nothing that is still read.
    if (version < 3) state = { outgoing: {}, incoming: {}, installed: {}, epochs: {} };
    if (version < 4) state = { ...state, epochs: {} };
    return state;
  },
}));

export function stopHandoffContinuation(id: string, remainingFrom?: number): void {
  const move = useHandoffStore.getState().installed[id];
  if (!move?.completed) return;
  useHandoffStore.setState(s => ({ installed: { ...s.installed, [id]: { ...move, remainingFrom: remainingFrom ?? (move.dispatchingIndex ?? -1) + 1 } } }));
}
