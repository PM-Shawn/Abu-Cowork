'use strict';

const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { isPlainPathSegment } = require('../../protocol/src/libraryFiles.mjs');

function category(relative) {
  if (typeof relative !== 'string') return undefined;
  const parts = relative.split('/');
  if (!parts.every(isPlainPathSegment)) return undefined;
  const project = parts[0] === 'projects';
  if (parts.length < (project ? 4 : 2)) return undefined;
  const scope = parts[project ? 2 : 0];
  if (scope === 'memory' && parts.at(-1).toUpperCase() !== 'MEMORY.MD') return scope;
  if (scope === 'skills' || (!project && scope === 'agents')) return scope;
}

function createLibraryWatcher(root) {
  const realRoot = path.resolve(root);

  // A local process running as the same user has Electron's filesystem privileges.
  // Check each ancestor immediately before every path operation; Node has no portable renameat.
  function guardParents(relative) {
    const parents = [realRoot];
    for (const part of relative.split('/').slice(0, -1)) parents.push(path.join(parents.at(-1), part));
    const identities = new Map();
    function check(create = false) {
      for (const parent of parents) {
        let stat = fs.lstatSync(parent, { throwIfNoEntry: false });
        const previous = identities.get(parent);
        if (previous && (!stat || previous.dev !== stat.dev || previous.ino !== stat.ino)) {
          throw new Error('Library parent directory changed');
        }
        if (!stat && create) {
          fs.mkdirSync(parent, { mode: 0o700 });
          stat = fs.lstatSync(parent);
        }
        if (stat) {
          if (!stat.isDirectory()) throw new Error('Library parent is not a directory');
          identities.set(parent, stat);
        }
      }
    }
    check();
    return check;
  }

  function digest(relative, check) {
    check();
    const file = fileForUpload(relative);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      check();
      const named = fs.lstatSync(file);
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || named.dev !== opened.dev || named.ino !== opened.ino) {
        throw new Error('Library file changed while opening');
      }
      const hash = createHash('sha256');
      const buffer = Buffer.alloc(64 * 1024);
      let size = 0;
      for (let n = fs.readSync(fd, buffer); n; n = fs.readSync(fd, buffer)) {
        hash.update(buffer.subarray(0, n));
        size += n;
      }
      return { path: relative, size, sha256: hash.digest('hex') };
    } finally {
      fs.closeSync(fd);
    }
  }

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
          result.push(digest(relative, guardParents(relative)));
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
    const check = guardParents(relative);
    const destination = withinLibrary(relative);
    const current = fs.lstatSync(destination, { throwIfNoEntry: false });
    if (current && !current.isFile()) throw new Error('Library path is not a file');
    const sha256 = current ? digest(relative, check).sha256 : null;
    if (sha256 !== expectedSha256) return false;
    if (bytes === null) {
      check();
      fs.rmSync(destination, { force: true });
      return true;
    }
    if (!(bytes instanceof Uint8Array) || createHash('sha256').update(bytes).digest('hex') !== downloadSha256) {
      throw new Error('Library download digest does not match');
    }
    const directory = path.dirname(destination);
    check(true);
    const temporary = path.join(directory, `.abu-sync-${randomUUID()}`);
    try {
      check();
      fs.writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 });
      check();
      fs.renameSync(temporary, destination);
    } finally {
      check();
      fs.rmSync(temporary, { force: true });
    }
    return true;
  }

  return { snapshot, fileForUpload, openForUpload, apply };
}

module.exports = { createLibraryWatcher };
