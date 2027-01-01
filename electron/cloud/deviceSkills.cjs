'use strict';

/**
 * Reads the skills this computer sends to its server: those of `~/.agents/skills` and those of
 * installed plugins. The page names a folder and what it holds; the folder is checked here
 * against the two places such a skill can be, so no other folder is read for it.
 */

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { validRecord } = require('../pluginRegistryHost.cjs');

/** The plugins of an organization stay on the computers it manages. */
const ENTERPRISE_MARKETPLACE = 'enterprise';
/** As `PLUGIN_COPY_DENYLIST` of `src/core/plugin/fsOps.ts`. */
const SKIPPED_NAMES = new Set(['.git', '.DS_Store', 'node_modules']);
const READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

function protocol() {
  return require('../../protocol/src/methods/deviceSkills.ts');
}

/** The parts of `directory` below `base`; undefined when it is not below it. */
function partsBelow(base, directory) {
  const relative = path.relative(base, directory);
  if (!relative || path.isAbsolute(relative)) return undefined;
  const parts = relative.split(path.sep);
  return parts.includes('..') ? undefined : parts;
}

/**
 * `home` is the person's home folder; `readInstalled()` resolves to the text of the plugins'
 * install record, or null when there is none.
 */
function createDeviceSkills({ home, readInstalled }) {
  /** Digests of files that have not changed since they were read. */
  const digests = new Map();
  /** Where each content of the last list is. */
  let contents = new Map();

  function installedPackages(raw) {
    const records = raw === null ? [] : JSON.parse(raw);
    if (!Array.isArray(records)) throw new Error('Invalid plugin install record');
    return records.filter(record => validRecord(record) && record.marketplace !== ENTERPRISE_MARKETPLACE);
  }

  /** Whether an installed plugin brings the skill in the folder `parts` of `plugin-packages`. */
  function isPluginSkill(parts, packages) {
    const [marketplace, name, version, ...rest] = parts;
    const record = packages.find(item => item.marketplace === marketplace && item.name === name && item.version === version);
    if (!record) return false;
    if (record.skillPaths === undefined) return rest.length === 2 && rest[0] === 'skills';
    return Array.isArray(record.skillPaths) && record.skillPaths.includes(rest.join('/') || '.');
  }

  /** The folder of a skill, reached without a link; throws for any other folder. */
  function skillFolder({ source, directory }, packages) {
    if (typeof directory !== 'string' || !path.isAbsolute(directory)) throw new Error('Invalid skill folder');
    const base = source === 'standard' ? ['.agents', 'skills'] : ['.abu', 'plugin-packages'];
    const parts = partsBelow(path.join(home, ...base), path.resolve(directory));
    const known = parts && (source === 'standard' ? parts.length === 1 : source === 'plugin' && isPluginSkill(parts, packages));
    if (!known) throw new Error('The folder is no skill of this computer');
    let folder = home;
    for (const part of [...base, ...parts]) {
      folder = path.join(folder, part);
      if (!fs.lstatSync(folder).isDirectory()) throw new Error('A skill folder cannot be a link');
    }
    return folder;
  }

  async function digestOf(file, info) {
    const version = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
    const known = digests.get(file);
    if (known?.version === version) return known.sha256;
    const handle = await fs.promises.open(file, READ_FLAGS);
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino) throw new Error('A skill file changed while it was read');
      const hash = createHash('sha256');
      let size = 0;
      for await (const chunk of handle.createReadStream({ autoClose: false })) {
        size += chunk.length;
        hash.update(chunk);
      }
      if (BigInt(size) !== info.size) throw new Error('A skill file changed while it was read');
      const sha256 = hash.digest('hex');
      digests.set(file, { version, sha256 });
      return sha256;
    } finally {
      await handle.close();
    }
  }

  async function readSkill({ source, name, directory }, packages) {
    const { MAX_DEVICE_SKILL_BYTES, MAX_DEVICE_SKILL_FILE_BYTES, MAX_DEVICE_SKILL_FILES, deviceSkillPathsFit,
      isDeviceSkillName, isDeviceSkillPath } = protocol();
    if (typeof name !== 'string' || !isDeviceSkillName(name)) throw new Error('Another computer cannot hold the skill name');
    const root = skillFolder({ source, directory }, packages);
    const files = [];
    let size = 0;
    async function walk(folder, prefix) {
      const entries = await fs.promises.readdir(folder, { withFileTypes: true });
      for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
        if (SKIPPED_NAMES.has(entry.name)) continue;
        const relative = prefix + entry.name;
        const file = path.join(folder, entry.name);
        if (entry.isDirectory()) {
          await walk(file, relative + '/');
          continue;
        }
        const info = fs.lstatSync(file, { bigint: true });
        if (!info.isFile()) throw new Error('A skill cannot hold a link or a special file');
        if (!isDeviceSkillPath(relative)) throw new Error('Another computer cannot hold a file name of the skill');
        size += Number(info.size);
        if (files.length === MAX_DEVICE_SKILL_FILES || info.size > BigInt(MAX_DEVICE_SKILL_FILE_BYTES) || size > MAX_DEVICE_SKILL_BYTES) {
          throw new Error('The skill is too large');
        }
        files.push({ path: relative, sha256: await digestOf(file, info), size: Number(info.size),
          executable: (info.mode & 0o111n) !== 0n, file });
      }
    }
    await walk(root, '');
    if (!files.length || !deviceSkillPathsFit(files.map(file => file.path))) throw new Error('Another computer cannot hold the files of the skill');
    return { source, name, files };
  }

  return {
    /**
     * What the server is sent for `skills` (`{source, name, directory}`, in the order this computer
     * prefers them). A skill that cannot be read or sent is left out; the others go on.
     */
    async list(skills) {
      const { MAX_DEVICE_SKILLS, MAX_DEVICE_SKILLS_BYTES, MAX_DEVICE_SKILLS_FILES } = protocol();
      const { portablePathKey } = require('../../protocol/src/libraryFiles.mjs');
      if (!Array.isArray(skills)) throw new Error('Invalid skill list');
      const packages = installedPackages(await readInstalled());
      const names = new Set();
      const found = new Map();
      const result = [];
      let count = 0;
      let size = 0;
      for (const skill of skills) {
        try {
          const { source, name, files } = await readSkill(skill, packages);
          const key = portablePathKey(name);
          const bytes = files.reduce((sum, file) => sum + file.size, 0);
          if (names.has(key) || result.length === MAX_DEVICE_SKILLS || count + files.length > MAX_DEVICE_SKILLS_FILES
            || size + bytes > MAX_DEVICE_SKILLS_BYTES) throw new Error('No room for the skill in the list');
          names.add(key);
          count += files.length;
          size += bytes;
          for (const { sha256, file } of files) found.set(sha256, file);
          result.push({ source, name, files: files.map(({ file: _file, ...entry }) => entry) });
        } catch (error) {
          console.warn(`[cloud] the skill ${JSON.stringify(skill?.name)} stays on this computer: ${error.message}`);
        }
      }
      const listed = new Set(found.values());
      for (const file of digests.keys()) if (!listed.has(file)) digests.delete(file);
      contents = found;
      return result;
    },

    /** Opens a file of the last list by its content; the server checks the digest of what it receives. */
    async openForUpload(sha256) {
      const file = contents.get(sha256);
      if (!file) throw new Error('No skill of this computer has this content');
      for (let folder = path.dirname(file); folder !== home; folder = path.dirname(folder)) {
        if (!fs.lstatSync(folder).isDirectory()) throw new Error('A skill folder cannot be a link');
      }
      const handle = await fs.promises.open(file, READ_FLAGS);
      if ((await handle.stat()).isFile()) return handle;
      await handle.close();
      throw new Error('A skill file changed while it was opened');
    },
  };
}

module.exports = { createDeviceSkills, SKIPPED_NAMES };
