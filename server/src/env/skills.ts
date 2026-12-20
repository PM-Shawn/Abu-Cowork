import { constants, lstatSync, readFileSync, type BigIntStats } from 'node:fs';
import { mkdir, open, readdir, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { parseSkillFile } from '@/core/skill/loader';
import { resolveProjectKey } from '@/core/memdir/projectKey';
import { SKILL_SOURCE_MARKER, decodeSkillFile, SKILL_MANIFESTS, type MountedSkillSource } from '../worker/skillMount';

export interface SkillSources {
  projectKey?: string;
  dataDir: string;
  resourceDir: string;
  runId?: string;
}

const runMarker = '.abu-sync-run';

function skillsOwner(runId: string, directory: BigIntStats, ownerPath?: string) {
  const identity = [runId, String(directory.dev), String(directory.ino)];
  if (ownerPath) {
    // Only envctl can read its root-owned record. Detect replacement or modification by metadata.
    const owner = lstatSync(ownerPath, { bigint: true, throwIfNoEntry: false });
    if (!owner?.isFile() || owner.nlink !== 1n) throw new Error('Skills ownership changed');
    identity.push(String(owner.ino), String(owner.ctimeNs));
  }
  return JSON.stringify(identity);
}

/** Check the completed copy before a driver can recreate an empty mount. */
export function verifySkills(target: string, runId: string, ownerPath?: string) {
  const directory = lstatSync(target, { bigint: true, throwIfNoEntry: false });
  if (!directory?.isDirectory()) throw new Error('Saved skills directory is missing');
  const expected = skillsOwner(runId, directory, ownerPath);
  const marker = join(target, runMarker);
  const info = lstatSync(marker, { throwIfNoEntry: false });
  if (!info?.isFile() || info.nlink !== 1 || info.size !== Buffer.byteLength(expected)
    || readFileSync(marker, 'utf8') !== expected) throw new Error('Saved skills ownership changed');
}

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fileFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

// Keep every lookup below its opened parent on Linux, including while a sync
// replaces a user skill. The macOS test host has no procfs.
function directoryPath(directory: FileHandle, path: string) {
  return process.platform === 'linux' ? '/proc/self/fd/' + directory.fd : path;
}

async function skillFileMode(file: FileHandle) {
  const info = await file.stat();
  if (!info.isFile() || info.nlink !== 1) throw new Error('Expected a regular skill file without links');
  return info.mode & 0o111 ? 0o555 : 0o444;
}

async function skillName(directory: string) {
  for (const filename of SKILL_MANIFESTS) {
    const manifest = join(directory, filename);
    if (!lstatSync(manifest, { throwIfNoEntry: false })?.isFile()) continue;
    await using file = await open(manifest, fileFlags);
    await skillFileMode(file);
    const skill = parseSkillFile(decodeSkillFile(await file.readFile()), manifest);
    if (skill) return skill.name;
  }
}

async function copyDirectory(source: string, target: string, skill?: { name: string; origin: MountedSkillSource }) {
  await mkdir(target);
  await using output = await open(target, directoryFlags);
  await output.chmod(0o755);
  const destination = directoryPath(output, target);
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (entry.name.startsWith('.abu-sync-')) continue;
    const from = join(source, entry.name);
    const to = join(destination, entry.name);
    if (entry.isDirectory()) {
      await using child = await open(from, directoryFlags);
      await copyDirectory(directoryPath(child, from), to);
    } else {
      if (!entry.isFile()) throw new Error('Unexpected link or special file in skill');
      await using input = await open(from, fileFlags);
      const mode = await skillFileMode(input);
      await using file = await open(to, 'wx');
      await writeFile(file, input.createReadStream({ autoClose: false }));
      await file.chmod(mode);
    }
  }
  // A sync can replace either spelling of the manifest while we copy the tree.
  if (!skill) return;
  if (await skillName(destination) !== skill.name) {
    throw new Error(`Skill name changed while copying ${skill.name}`);
  }
  await writeFile(join(destination, SKILL_SOURCE_MARKER), skill.origin, { flag: 'wx', mode: 0o444 });
}

/** The mount stays in place across pauses. A failed refresh starts over on the next attempt. */
export async function refreshSkills(target: string, sources: SkillSources, ownerPath?: string) {
  const projectKey = resolveProjectKey(null, sources.projectKey);
  const expected = lstatSync(target, { bigint: true });
  await using mount = await open(target, directoryFlags);
  const actual = await mount.stat({ bigint: true });
  if (actual.dev !== expected.dev || actual.ino !== expected.ino) throw new Error('Skills directory changed');
  const owner = sources.runId === undefined ? undefined : skillsOwner(sources.runId, actual, ownerPath);
  const root = directoryPath(mount, target);
  for (const name of await readdir(root)) await rm(join(root, name), { recursive: true });

  // Match SkillLoader's first claim on a manifest name, even when the folder has another name.
  const claimed = new Set<string>();
  async function install(base: string, parts: string[], origin: MountedSkillSource) {
    const [part, ...rest] = parts;
    const path = join(base, part);
    if (!lstatSync(path, { throwIfNoEntry: false })) return;
    await using directory = await open(path, directoryFlags);
    const parent = directoryPath(directory, path);
    if (rest.length) return await install(parent, rest, origin);
    for (const entry of await readdir(parent, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.abu-sync-')) continue;
      const folder = join(parent, entry.name);
      await using child = await open(folder, directoryFlags);
      const source = directoryPath(child, folder);
      const name = await skillName(source);
      if (!name || claimed.has(name)) continue;
      await copyDirectory(source, join(root, name), { name, origin });
      claimed.add(name);
    }
  }
  if (projectKey) {
    const project = ['home', '.abu', 'projects', projectKey, 'skills'];
    await install(sources.dataDir, project, 'workspace-auto');
    await install(sources.dataDir, [...project, 'drafts'], 'draft');
  }
  await install(sources.dataDir, ['home', '.abu', 'skills'], 'user');
  await install(sources.resourceDir, ['builtin-skills'], 'builtin');
  if (owner !== undefined) {
    await writeFile(join(root, runMarker), owner, { flag: 'wx', mode: 0o600 });
  }
}
