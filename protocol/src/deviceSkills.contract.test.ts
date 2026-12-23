import { describe, expect, it } from 'vitest';
import {
  deviceSkillList, deviceSkillMethods, deviceSkillPathsFit, isDeviceSkillName, isDeviceSkillPath, MAX_DEVICE_SKILL_BYTES,
  MAX_DEVICE_SKILL_FILE_BYTES, MAX_DEVICE_SKILL_FILES, MAX_DEVICE_SKILLS, MAX_DEVICE_SKILLS_BYTES, MAX_DEVICE_SKILLS_FILES,
} from './methods/deviceSkills.ts';

const sha256 = 'a'.repeat(64);
const clientRequestId = '00000000-0000-4000-8000-000000000001';
const file = (path = 'SKILL.md', size = 1) => ({ path, sha256, size, executable: false });
const skill = (name = 'notes', files = [file()]) => ({ source: 'standard' as const, name, files });
const accepts = (skills: unknown) => deviceSkillList.safeParse(skills).success;

describe('the skills a computer sends', () => {
  it('names a skill and its files as every computer can hold them', () => {
    for (const name of ['notes', '周报', 'Weekly report']) expect(isDeviceSkillName(name)).toBe(true);
    for (const name of ['', '.', '..', '.hidden', 'a/b', 'a\\b', 'CON', 'notes.', 'a'.repeat(256)]) expect(isDeviceSkillName(name)).toBe(false);
    for (const path of ['SKILL.md', 'scripts/run.sh', 'a/.config']) expect(isDeviceSkillPath(path)).toBe(true);
    for (const path of ['', '/etc/passwd', '../SKILL.md', 'a/../b', 'a//b', 'a/', 'a\\b', 'C:/x', '.abu-sync-source', 'a/.abu-sync-run', 'a/'.repeat(512) + 'b']) {
      expect(isDeviceSkillPath(path)).toBe(false);
      expect(accepts([skill('notes', [file(path)])])).toBe(false);
    }
  });

  it('refuses files that cannot stand side by side', () => {
    expect(deviceSkillPathsFit(['a', 'a.md', 'b/a'])).toBe(true);
    expect(deviceSkillPathsFit(['Readme.md', 'README.md'])).toBe(false);
    expect(deviceSkillPathsFit(['a', 'a/b/c'])).toBe(false);
    expect(deviceSkillPathsFit(['a/b/c', 'A/B'])).toBe(false);
    expect(accepts([skill('notes', [file('a'), file('a/b')])])).toBe(false);
    expect(deviceSkillPathsFit(['/a', 'b'])).toBe(true);
  });

  it('refuses a path that fills a whole request at once', () => {
    expect(accepts([skill('notes', [file('a/'.repeat(4_000_000) + 'b')])])).toBe(false);
  });

  it('refuses two skills of one name, and a skill without files or from another source', () => {
    expect(accepts([])).toBe(true);
    expect(accepts([skill('notes'), skill('Notes')])).toBe(false);
    expect(accepts([skill('notes', [])])).toBe(false);
    expect(accepts([{ ...skill(), source: 'user' }])).toBe(false);
  });

  it('holds the limits of one skill and of one computer', () => {
    const files = (count: number, size = 0) => Array.from({ length: count }, (_, i) => file(String(i), size));
    expect(accepts([skill('notes', files(MAX_DEVICE_SKILL_FILES))])).toBe(true);
    expect(accepts([skill('notes', files(MAX_DEVICE_SKILL_FILES + 1))])).toBe(false);
    expect(accepts([skill('notes', files(1, MAX_DEVICE_SKILL_FILE_BYTES + 1))])).toBe(false);
    const full = files(MAX_DEVICE_SKILL_BYTES / MAX_DEVICE_SKILL_FILE_BYTES, MAX_DEVICE_SKILL_FILE_BYTES);
    expect(accepts([skill('notes', full)])).toBe(true);
    expect(accepts([skill('notes', [...full, file('more')])])).toBe(false);

    const skills = (count: number, of: ReturnType<typeof files>) => Array.from({ length: count }, (_, i) => skill('s' + i, of));
    expect(accepts(skills(MAX_DEVICE_SKILLS, files(1)))).toBe(true);
    expect(accepts(skills(MAX_DEVICE_SKILLS + 1, files(1)))).toBe(false);
    expect(accepts(skills(Math.floor(MAX_DEVICE_SKILLS_BYTES / MAX_DEVICE_SKILL_BYTES) + 1, full))).toBe(false);
    expect(accepts(skills(MAX_DEVICE_SKILLS_FILES / MAX_DEVICE_SKILL_FILES + 1, files(MAX_DEVICE_SKILL_FILES)))).toBe(false);
  });

  it('answers with what is missing or that the list is in place', () => {
    const { params, result } = deviceSkillMethods['deviceSkills.sync'];
    expect(params.safeParse({ clientRequestId, skills: [skill()] }).success).toBe(true);
    expect(params.safeParse({ skills: [skill()] }).success).toBe(false);
    expect(result.parse({ missing: [sha256] })).toEqual({ missing: [sha256] });
    expect(result.parse({ ok: true })).toEqual({ ok: true });
    expect(result.safeParse({ missing: [] }).success).toBe(false);
  });
});
