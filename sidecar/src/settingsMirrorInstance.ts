import type { SettingsReader } from '@/core/agent/ports/settingsReaderTypes';
import type { SettingsState } from '@/stores/settingsStore';

export interface SettingsMirror {
  readonly reader: SettingsReader;
  apply(snapshot: SettingsState, revision: number): boolean;
  seedIfEmpty(snapshot: SettingsState): void;
}

/** Each host owns its mirror and its monotonic revision sequence. */
export function createSettingsMirror(): SettingsMirror {
  let current: SettingsState | undefined;
  let appliedRevision: number | undefined;

  return {
    reader: {
      getSnapshot: () => {
        if (current === undefined) {
          throw new Error('[sidecar] settingsMirror read before any settingsSnapshot was seeded/pushed');
        }
        return current;
      },
    },
    apply: (snapshot, revision) => {
      if (!Number.isSafeInteger(revision) || revision < 0) return false;
      if (appliedRevision !== undefined && revision <= appliedRevision) return false;
      current = snapshot;
      appliedRevision = revision;
      return true;
    },
    seedIfEmpty: (snapshot) => {
      if (current === undefined) current = snapshot;
    },
  };
}
