import type { Trigger } from '@/types/trigger';

export function matchGlob(str: string, pattern: string): boolean {
  const regex = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp('^' + regex + '$', 'i').test(str);
}

export function matchesEventFilter(trigger: Trigger, data: unknown): boolean {
  const { filter } = trigger;
  if (filter.type === 'always') return true;
  const value = filter.field?.split('.').reduce<unknown>((current, key) =>
    current && typeof current === 'object' ? (current as Record<string, unknown>)[key] : undefined, data);
  const text = value !== undefined ? String(value) : JSON.stringify(data);
  if (filter.type === 'keyword') return (filter.keywords ?? []).some(keyword => text.includes(keyword));
  try {
    return new RegExp(filter.pattern ?? '').test(text);
  } catch {
    console.warn(`[Trigger] Invalid regex: ${filter.pattern}`);
    return false;
  }
}

export function withinQuietHours(config: Trigger['quietHours'], hhmm: number): boolean {
  if (!config?.enabled) return false;
  const [sh, sm] = config.start.split(':').map(Number);
  const [eh, em] = config.end.split(':').map(Number);
  const start = sh * 100 + sm;
  const end = eh * 100 + em;
  return start > end ? hhmm >= start || hhmm < end : hhmm >= start && hhmm < end;
}
