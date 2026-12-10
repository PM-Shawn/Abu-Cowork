import { TASK_PREFERENCE_KEYS } from '@abu/protocol';

/**
 * The part of `worker.settings` a worker takes: the model services and the preference keys
 * the server accepts from a desktop (`taskPreferences`). Every other key is left out.
 */
export function takeTaskSettings(settings: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(['providers', ...TASK_PREFERENCE_KEYS].filter((key) => key in settings).map((key) => [key, settings[key]]));
}
