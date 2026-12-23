import type { Trigger } from '@/types/trigger';

/** One character as a regular expression with the flag `i` compares it. */
function foldCase(char: string): string {
  const upper = char.toUpperCase();
  return upper.length === 1 && !(char >= '\u0080' && upper < '\u0080') ? upper : char;
}

/** `*` stands for any characters and `?` for one, in any letter case. The time grows with the two lengths multiplied. */
export function matchGlob(str: string, pattern: string): boolean {
  const text = str.split('').map(foldCase);
  const glob = pattern.split('').map(foldCase);
  let at = 0;
  let next = 0;
  // The last `*` seen and where the text it stands for ends so far.
  let star = -1;
  let covered = 0;
  while (at < text.length) {
    if (glob[next] === '*') {
      star = next++;
      covered = at;
    } else if (next < glob.length && (glob[next] === '?' || glob[next] === text[at])) {
      next++;
      at++;
    } else if (star !== -1) {
      next = star + 1;
      at = ++covered;
    } else return false;
  }
  while (glob[next] === '*') next++;
  return next === glob.length;
}

/** `testPattern` runs the regular expression; the server gives one with a time limit. */
export function matchesEventFilter(
  trigger: Trigger, data: unknown,
  testPattern = (pattern: string, text: string) => new RegExp(pattern).test(text),
): boolean {
  const { filter } = trigger;
  if (filter.type === 'always') return true;
  const value = filter.field?.split('.').reduce<unknown>((current, key) =>
    current && typeof current === 'object' ? (current as Record<string, unknown>)[key] : undefined, data);
  const text = value !== undefined ? String(value) : JSON.stringify(data);
  if (filter.type === 'keyword') return (filter.keywords ?? []).some(keyword => text.includes(keyword));
  try {
    return testPattern(filter.pattern ?? '', text);
  } catch {
    console.warn(`[Trigger] Invalid or too slow regex: ${filter.pattern}`);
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
