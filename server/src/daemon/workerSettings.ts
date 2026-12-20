import type { Store } from '../store/store';
import { readMigratedPreferences, readMigratedProviders, settingsCursor } from './migration';
import type { WorkerSettings } from './runs';

// The settings a run starts with, read from what the paired desktops synced at the moment
// the run starts: the preferences of the desktop that changed them last, and the model
// services. The daemon reads search credentials per request. Auxiliary keys stay out of worker settings.

/** Ids `migration.apply` gives the services that are no model providers. */
function isModelProvider(id: string): boolean {
  return !id.startsWith('aux:') && !id.startsWith('imagegen:');
}

/** Undefined while no paired desktop has sent its preferences. */
export function readWorkerSettings(store: Store): WorkerSettings | undefined {
  const preferences = readMigratedPreferences(store);
  if (!preferences) return undefined;
  const providers = readMigratedProviders(store)
    .filter(({ id }) => isModelProvider(id))
    .map(({ id, config, secrets }) => ({ ...config, id, apiKey: secrets.apiKey ?? '' }));
  return { revision: settingsCursor(store), settings: { ...preferences, providers } };
}
