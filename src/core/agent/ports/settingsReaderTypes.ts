import type { SettingsState } from '@/stores/settingsStore';

export interface SettingsReader {
  getSnapshot(): Readonly<SettingsState>;
}
