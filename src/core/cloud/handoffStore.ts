import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export type HandoffState = 'waitingForCloudBoundary' | 'uploading' | 'checkingLocation' | 'cloud' | 'waitingForDeviceBoundary' | 'writingBack' | 'needsFolder' | 'device';
export interface OutgoingMove { serverId: string; deviceId: string; armed?: string; queuedIds: string[] }
export interface IncomingMove { serverId: string; deviceId: string; requestId: string }
export interface InstalledMove extends IncomingMove {
  completeId: string;
  completed?: boolean;
  dispatchingIndex?: number;
  remainingFrom?: number;
}
interface HandoffStore {
  conversations: Record<string, HandoffState>;
  outgoing: Record<string, OutgoingMove>;
  incoming: Record<string, IncomingMove>;
  installed: Record<string, InstalledMove>;
}
export const useHandoffStore = create<HandoffStore>()(persist(() => ({ conversations: {}, outgoing: {}, incoming: {}, installed: {} }), {
  name: 'abu-cloud-handoff', version: 2,
  partialize: ({ outgoing, incoming, installed }) => ({ outgoing, incoming, installed }),
}));

export function stopHandoffContinuation(id: string, remainingFrom?: number): void {
  const move = useHandoffStore.getState().installed[id];
  if (!move?.completed) return;
  useHandoffStore.setState(s => ({ installed: { ...s.installed, [id]: { ...move, remainingFrom: remainingFrom ?? (move.dispatchingIndex ?? -1) + 1 } } }));
}
