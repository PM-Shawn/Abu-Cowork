export const SKILL_MANIFESTS = ['SKILL.md', 'skill.md'] as const;

/** Match the desktop file reader, including removal of an initial UTF-8 BOM. */
export function decodeSkillFile(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

// The copier excludes .abu-sync-* entries from both sources. Only it can set
// this marker, which preserves SkillLoader's source order on the merged mount.
export const BUILTIN_SKILL_MARKER = '.abu-sync-builtin';
