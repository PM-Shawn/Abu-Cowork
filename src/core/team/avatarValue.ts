/** The icon names stored in an avatar value (`icon:<name>/<tint>`), in the order the picker shows them. */
export const AVATAR_ICONS = [
  'chart-bar', 'code', 'flask', 'pen', 'shield', 'users', 'search', 'database', 'palette', 'compass',
  'wrench', 'book', 'megaphone', 'scale', 'sparkles', 'cpu', 'globe', 'camera', 'calculator', 'bot',
] as const;

/** The single categorical palette for avatar data, shared by picker and renderers. */
export const AVATAR_TINT_MAP: Record<string, { bg: string; fg: string }> = {
  blue: { bg: '#E6F1FB', fg: '#0C447C' },
  purple: { bg: '#EEEDFE', fg: '#3C3489' },
  teal: { bg: '#E1F5EE', fg: '#085041' },
  coral: { bg: '#FAECE7', fg: '#712B13' },
  amber: { bg: '#FAEEDA', fg: '#633806' },
  pink: { bg: '#FBEAF0', fg: '#72243E' },
};

export const AVATAR_TINTS = Object.keys(AVATAR_TINT_MAP);

export type ParsedAvatar =
  | { kind: 'icon'; icon: string; tint: string }
  | { kind: 'emoji'; emoji: string }
  | { kind: 'default' };

const ICON_PREFIX = 'icon:';
const iconNames: ReadonlySet<string> = new Set(AVATAR_ICONS);

export function buildAvatarValue(icon: string, tint: string): string {
  return `${ICON_PREFIX}${icon}/${tint}`;
}

/** Malformed stored references fall back to the default; legacy emoji stays readable. */
export function parseAvatarValue(value?: string): ParsedAvatar {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return { kind: 'default' };
  if (raw.startsWith(ICON_PREFIX)) {
    const parts = raw.slice(ICON_PREFIX.length).split('/');
    const [icon, tint] = parts;
    if (parts.length === 2 && iconNames.has(icon) && Object.hasOwn(AVATAR_TINT_MAP, tint)) {
      return { kind: 'icon', icon, tint };
    }
    return { kind: 'default' };
  }
  return { kind: 'emoji', emoji: raw };
}
