import { TASK_PREFERENCE_KEYS, taskPreferences } from '@abu/protocol';
import type { PermissionMode } from '@/core/permissions/permissionMode';

/**
 * The part of `worker.settings` a worker takes: the model services and the preference keys
 * the server accepts from a desktop (`taskPreferences`). Every other key is left out.
 */
export function takeTaskSettings(settings: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(['providers', ...TASK_PREFERENCE_KEYS].filter((key) => key in settings).map((key) => [key, settings[key]]));
}

/** The permission mode `worker.settings` names, if it names one; any other value is refused. */
export function takePermissionMode(settings: Record<string, unknown>): PermissionMode | undefined {
  return taskPreferences.shape.permissionMode.parse(settings.permissionMode);
}
