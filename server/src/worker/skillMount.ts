export const SKILL_MANIFESTS = ['SKILL.md', 'skill.md'] as const;

/** Match the desktop file reader, including removal of an initial UTF-8 BOM. */
export function decodeSkillFile(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

// Only the copier writes .abu-sync-* files. Older mounts marked builtins alone.
export const SKILL_SOURCE_MARKER = '.abu-sync-source';
export const LEGACY_BUILTIN_MARKER = '.abu-sync-builtin';
export type MountedSkillSource = 'workspace-auto' | 'draft' | 'user' | 'standard' | 'plugin' | 'builtin';
