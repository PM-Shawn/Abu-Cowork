'use strict';

const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function category(relative) {
  if (typeof relative !== 'string') return undefined;
  const parts = relative.split('/');
  if (parts.some(part => !part || /[\\:\0]|[. ]$/u.test(part)
    || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part))) return undefined;
  const project = parts[0] === 'projects';
  if (parts.length < (project ? 4 : 2)) return undefined;
  const scope = parts[project ? 2 : 0];
  if (scope === 'memory' && parts.at(-1).toUpperCase() !== 'MEMORY.MD') return scope;
  if (scope === 'skills' || (!project && scope === 'agents')) return scope;
}

function createLibraryWatcher(root) {
  const realRoot = path.resolve(root);

  function withinLibrary(relative) {
    let current = realRoot;
    if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error('Library root cannot be a symbolic link');
    }
    for (const part of relative.split('/')) {
      current = path.join(current, part);
      if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error('Library paths cannot traverse symbolic links');
      }
    }
    return current;
  }

  function fileForUpload(relative) {
    if (!category(relative)) throw new Error('Path is outside the synced library');
    const file = withinLibrary(relative);
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error('Library file does not exist');
    return file;
  }

  async function openForUpload(relative) {
    const file = fileForUpload(relative);
    const source = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    let verified = false;
    try {
      const parent = fs.realpathSync(realRoot);
      const actual = fs.realpathSync(fileForUpload(relative));
      const offset = path.relative(parent, actual);
      const named = fs.statSync(actual);
      const opened = await source.stat();
      verified = offset !== '' && !path.isAbsolute(offset) && offset.split(path.sep)[0] !== '..'
        && opened.isFile() && opened.dev === named.dev && opened.ino === named.ino;
      if (!verified) throw new Error('Library file changed while opening the upload');
      return source;
    } finally {
      if (!verified) await source.close();
    }
  }

  function snapshot() {
    const result = [];
    function walk(prefix) {
      const folder = withinLibrary(prefix);
      if (!fs.lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) return;
      for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        if (entry.name.startsWith('.abu-sync-')) continue;
        const relative = `${prefix}/${entry.name}`;
        if (entry.isDirectory()) walk(relative);
        if (entry.isFile() && category(relative)) {
          const bytes = fs.readFileSync(fileForUpload(relative), { flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW });
          result.push({ path: relative, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
        }
      }
    }
    for (const scope of ['memory', 'skills', 'agents']) walk(scope);
    const projects = withinLibrary('projects');
    if (fs.lstatSync(projects, { throwIfNoEntry: false })?.isDirectory()) {
      for (const project of fs.readdirSync(projects, { withFileTypes: true })) {
        if (!project.isDirectory()) continue;
        for (const scope of ['memory', 'skills']) walk(`projects/${project.name}/${scope}`);
      }
    }
    return result;
  }

  function apply(relative, bytes, downloadSha256, expectedSha256) {
    if (!category(relative)) throw new Error('Path is outside the synced library');
    const destination = withinLibrary(relative);
    const current = fs.lstatSync(destination, { throwIfNoEntry: false });
    if (current && !current.isFile()) throw new Error('Library path is not a file');
    const sha256 = current ? createHash('sha256').update(fs.readFileSync(destination, { flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW })).digest('hex') : null;
    if (sha256 !== expectedSha256) return false;
    if (bytes === null) {
      fs.rmSync(destination, { force: true });
      return true;
    }
    if (!(bytes instanceof Uint8Array) || createHash('sha256').update(bytes).digest('hex') !== downloadSha256) {
      throw new Error('Library download digest does not match');
    }
    const directory = path.dirname(destination);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = path.join(directory, `.abu-sync-${randomUUID()}`);
    try {
      fs.writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, destination);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
    return true;
  }

  return { snapshot, fileForUpload, openForUpload, apply };
}

module.exports = { createLibraryWatcher };
