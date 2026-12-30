import type { DangerLevel } from '@/core/tools/commandSafety';

// The level shows as a status icon (color with its shape) and in the title's words.
export const COMMAND_LEVEL = {
  warn: { tone: 'warning', titleKey: 'title', descKey: 'description' },
  danger: { tone: 'danger', titleKey: 'titleDanger', descKey: 'descriptionDanger' },
  block: { tone: 'danger', titleKey: 'titleBlock', descKey: 'descriptionBlock' },
  safe: { tone: 'success', titleKey: 'title', descKey: 'description' },
} as const satisfies Record<DangerLevel, unknown>;

export function isDangerLevel(value: unknown): value is DangerLevel {
  return typeof value === 'string' && Object.hasOwn(COMMAND_LEVEL, value);
}
