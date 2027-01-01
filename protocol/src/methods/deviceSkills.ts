import { z } from 'zod';
import { isPortableName, portablePathKey } from '../libraryFiles.mjs';
import { ack, mutation, transfer, uint } from './common.ts';

/**
 * The skills a computer has from its plugins and from `~/.agents/skills`. They belong to that
 * computer: it sends the whole list, the server replaces the list it had of this computer, and
 * the tasks the computer starts use it. For servers advertising `deviceSkills`.
 */

export const MAX_DEVICE_SKILLS = 500;
/** Of one skill, the limits of an installed skill. */
export const MAX_DEVICE_SKILL_FILES = 2000;
export const MAX_DEVICE_SKILL_FILE_BYTES = 10 * 1024 ** 2;
export const MAX_DEVICE_SKILL_BYTES = 50 * 1024 ** 2;
/** Of one computer: the list stays well below the longest line of the control stream. */
export const MAX_DEVICE_SKILLS_FILES = 40_000;
export const MAX_DEVICE_SKILLS_BYTES = 1024 ** 3;
const MAX_PATH_LENGTH = 1024;

const digest = z.string().regex(/^[0-9a-f]{64}$/);

/** The names an interrupted copy leaves behind, and the server's own markers. */
const reservedPrefix = '.abu-sync-';

/** Whether a skill of this name can be sent: the name is a folder on the server. */
export function isDeviceSkillName(name: string): boolean {
  return isPortableName(name) && !name.startsWith('.');
}

/** Whether every computer can hold the file `path` of a skill. */
export function isDeviceSkillPath(path: string): boolean {
  return path.length <= MAX_PATH_LENGTH && path.split('/').every(part => isPortableName(part) && !part.startsWith(reservedPrefix));
}

/** Whether all `paths` fit in one folder: no two are one name on some computer, and none is a folder of another. */
export function deviceSkillPathsFit(paths: readonly string[]): boolean {
  const files = new Set(paths.map(portablePathKey));
  if (files.size !== paths.length) return false;
  for (const file of files) {
    for (let end = file.indexOf('/'); end !== -1; end = file.indexOf('/', end + 1)) {
      if (files.has(file.slice(0, end))) return false;
    }
  }
  return true;
}

const deviceSkillFile = z.strictObject({
  // `abort`: the checks of the skill compare its paths, whose length is bounded here.
  path: z.string().refine(isDeviceSkillPath, { error: 'Expected a file path every computer can hold', abort: true }),
  sha256: digest, size: uint.max(MAX_DEVICE_SKILL_FILE_BYTES), executable: z.boolean(),
});

const deviceSkill = z.strictObject({
  source: z.enum(['standard', 'plugin']),
  name: z.string().refine(isDeviceSkillName, 'Expected a skill name every computer can hold'),
  files: z.array(deviceSkillFile).min(1).max(MAX_DEVICE_SKILL_FILES),
}).refine(skill => deviceSkillPathsFit(skill.files.map(file => file.path)), 'Two files of a skill share a path')
  .refine(skill => skill.files.reduce((sum, file) => sum + file.size, 0) <= MAX_DEVICE_SKILL_BYTES, 'The skill is too large');

/** In the order the computer prefers them. */
export const deviceSkillList = z.array(deviceSkill).max(MAX_DEVICE_SKILLS)
  .refine(skills => new Set(skills.map(skill => portablePathKey(skill.name))).size === skills.length, 'Two skills share a name')
  .refine(skills => skills.reduce((sum, skill) => sum + skill.files.length, 0) <= MAX_DEVICE_SKILLS_FILES, 'The skills have too many files')
  .refine(skills => skills.reduce((sum, skill) => skill.files.reduce((size, file) => size + file.size, sum), 0) <= MAX_DEVICE_SKILLS_BYTES,
    'The skills are too large');

export type DeviceSkill = z.output<typeof deviceSkill>;

export const deviceSkillMethods = {
  'deviceSkills.sync': {
    params: mutation({ skills: deviceSkillList }),
    // `missing`: the contents the server lacks. The list it had stays until all have arrived.
    result: z.union([ack, z.strictObject({ missing: z.array(digest).min(1) })]),
  },
  'deviceSkills.file.put': {
    params: mutation({ sha256: digest, size: uint.max(MAX_DEVICE_SKILL_FILE_BYTES) }),
    result: transfer.extend({ kind: z.literal('upload'), offset: uint.max(MAX_DEVICE_SKILL_FILE_BYTES) }),
  },
} as const;
