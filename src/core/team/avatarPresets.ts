import { AvatarGlyphs, type AvatarGlyph } from '@/components/ds/icons';
import type { AVATAR_ICONS } from './avatarValue';

export * from './avatarValue';

/** Built-in avatar references reuse the product's icons. No image files. */
export const AVATAR_ICON_MAP: Record<string, AvatarGlyph> = {
  'chart-bar': AvatarGlyphs.chartBar, code: AvatarGlyphs.code, flask: AvatarGlyphs.flask, pen: AvatarGlyphs.pen,
  shield: AvatarGlyphs.shield, users: AvatarGlyphs.users, search: AvatarGlyphs.search, database: AvatarGlyphs.database,
  palette: AvatarGlyphs.palette, compass: AvatarGlyphs.compass, wrench: AvatarGlyphs.wrench, book: AvatarGlyphs.book,
  megaphone: AvatarGlyphs.megaphone, scale: AvatarGlyphs.scale, sparkles: AvatarGlyphs.sparkles, cpu: AvatarGlyphs.cpu,
  globe: AvatarGlyphs.globe, camera: AvatarGlyphs.camera, calculator: AvatarGlyphs.calculator, bot: AvatarGlyphs.bot,
} satisfies Record<(typeof AVATAR_ICONS)[number], AvatarGlyph>;
