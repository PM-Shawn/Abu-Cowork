/**
 * Where a new conversation runs (「这台电脑」 or 「云端」): 「这台电脑」 the first time, and
 * then the choice the person made last (PRD S3).
 */

import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export type RunLocation = 'local' | 'cloud';

interface RunLocationState {
  lastRunLocation: RunLocation;
}

interface RunLocationActions {
  setLastRunLocation: (location: RunLocation) => void;
}

type RunLocationStore = RunLocationState & RunLocationActions;

export const DEFAULT_RUN_LOCATION: RunLocation = 'local';

export const useRunLocationStore = create<RunLocationStore>()(
  persist(
    (set) => ({
      lastRunLocation: DEFAULT_RUN_LOCATION,
      setLastRunLocation: (lastRunLocation) => set({ lastRunLocation }),
    }),
    {
      name: 'abu-run-location',
      version: 1,
      partialize: (state) => ({ lastRunLocation: state.lastRunLocation }),
    },
  ),
);
