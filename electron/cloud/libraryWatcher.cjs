'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { isUtf8 } = require('node:buffer');
const fs = require('node:fs');
const path = require('node:path');
const { libraryCategory, validMemoryFilename } = require('../../protocol/src/libraryFiles.mjs');
const { checked, stat, writeAtomic } = require('../projectFiles.cjs');
const { memorySyncHash, parseMemoryEntry } = require('../generated/projectRuntime.cjs');

function noteHash(bytes) {
  if (!isUtf8(bytes)) return;
  const entry = parseMemoryEntry(bytes.toString('utf8'));
  if (entry.status === 'present') return memorySyncHash(entry);
}

function category(relative) {
  if (typeof relative !== 'string') return undefined;
  return libraryCategory(relative);
}

/** Each pairing consumes the verified transfers once, in publication order. */
function createLibraryTransfers(root) {
  let entries;
  const latest = new Map();
  const originals = new Map();
  const origins = new Map();
  const detached = new Set();
  function index(item) {
    if (item.detached === true) {
      if (typeof item.key !== 'string' || !/^p2_[a-zA-Z0-9-]{0,32}_[a-f0-9]{64}$/.test(item.key)) {
        throw new Error('Invalid detached project');
      }
      detached.add(item.key);
      for (const name of latest.keys()) {
        if (!name.startsWith('projects/' + item.key + '/')) continue;
        latest.delete(name);
        origins.delete(name);
      }
      return;
    }
    if (item.deleted) {
      latest.delete(item.path);
      originals.delete(item.path);
      origins.delete(item.path);
      return;
    }
    if (item.rename) {
      if (origins.has(item.from)) origins.set(item.path, origins.get(item.from));
    } else {
      detached.delete(item.path.split('/')[1]);
      originals.set(item.from, item);
      const source = /^projects\/([A-Za-z0-9-]+)\/memory\/([^/]+)$/.exec(item.from);
      if (source && validMemoryFilename(source[2]) && validMemoryFilename(path.basename(item.path))
        && /^projects\/p2_[a-zA-Z0-9-]{0,32}_[a-f0-9]{64}\/memory\/[^/]+$/.test(item.path)) {
        origins.set(item.path, { folder: source[1],
          filenameHash: createHash('sha256').update(source[2]).digest('hex'), sha256: item.sha256 });
      }
    }
    latest.set(item.path, item);
  }
  const file = () => checked(root, '.abu-library-transfers.json');
  const versionFile = () => checked(root, '.abu-library-versions.json');
  function versions() {
    const name = versionFile();
    return new Map(stat(name) ? JSON.parse(fs.readFileSync(name, 'utf8')) : []);
  }
  function load() {
    if (entries) return;
    const stored = stat(file()) ? JSON.parse(fs.readFileSync(file(), 'utf8')) : [];
    if (!Array.isArray(stored)) throw new Error('Invalid library transfer list');
    for (const item of stored) {
      if (item.detached === true) {
        index(item);
        continue;
      }
      if (!category(item.path) || (item.deleted === true
        ? !Number.isSafeInteger(item.at) || item.at < 0
        : category(item.from) !== category(item.path) || item.path === item.from ||
          !/^[a-f0-9]{64}$/.test(item.sha256) || typeof item.rename !== 'boolean')) throw new Error('Invalid library transfer');
      index(item);
    }
    entries = stored;
  }
  return {
    async remember(values) {
      if (!Array.isArray(values)) throw new Error('Invalid library versions');
      for (const [name, value] of values) {
        if (!category(name) || !/^[a-f0-9]{64}$/.test(value.sha256) || !Number.isSafeInteger(value.hlc.time)
          || !Number.isSafeInteger(value.hlc.counter) || typeof value.hlc.deviceId !== 'string') throw new Error('Invalid library version');
      }
      const data = JSON.stringify(values);
      if (JSON.stringify([...versions()]) !== data) await writeAtomic(versionFile(), data);
    },
    async record(changes) {
      if (!changes.length) return;
      load();
      const additions = changes.flatMap(item => {
        if (item.detached === true) return detached.has(item.key) ? [] : [item];
        // The rename retires the old version once. A later delete only concerns the current name.
        if (item.deleted) return category(item.path) ? [item] : [];
        const prior = latest.get(item.path);
        return category(item.path) && category(item.from) === category(item.path) &&
          (item.edit || prior?.sha256 !== item.sha256 || prior.from !== item.from || prior.rename !== item.rename) ? [item] : [];
      });
      if (!additions.length) return;
      const saved = versions();
      for (const item of additions) {
        if (item.deleted || item.rename) {
          const name = item.deleted ? item.path : item.from;
          const version = saved.get(name);
          const digest = item.deleted ? item.sha256 : item.fromSha256;
          if (version && digest) {
            const target = checked(root, name);
            if (version.sha256 !== digest && version.syncHash && stat(target)?.isFile()) {
              const bytes = fs.readFileSync(target, { flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW });
              if (createHash('sha256').update(bytes).digest('hex') === digest) item.observedSyncHash = noteHash(bytes);
            }
            if (version.sha256 === digest || (version.syncHash && version.syncHash === item.observedSyncHash)) {
              item.expected = { sha256: version.sha256, hlc: version.hlc };
            }
          }
        }
        if (item.deleted || category(item.path) !== 'memory' || !validMemoryFilename(path.basename(item.path))) continue;
        const target = checked(root, item.path);
        if (!stat(target)?.isFile()) continue;
        const bytes = fs.readFileSync(target, { flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW });
        if (createHash('sha256').update(bytes).digest('hex') === item.sha256) item.syncHash = noteHash(bytes);
      }
      const updated = entries.concat(additions);
      await writeAtomic(file(), JSON.stringify(updated));
      entries = updated;
      for (const item of additions) index(item);
    },
    since(offset) {
      load();
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > entries.length) throw new Error('Invalid migration cursor');
      return entries.slice(offset).map(item => origins.has(item.path) && !item.deleted
        ? { ...item, origin: origins.get(item.path) } : item);
    },
    initial(files) {
      load();
      return files.map(file => {
        const transfer = latest.get(file.path);
        const original = originals.get(file.path);
        const unchanged = [transfer, original].some(item => item && (item.sha256 === file.sha256 ||
          (item.syncHash && item.syncHash === file.syncHash)));
        return {
          ...file,
          ...(unchanged && !transfer?.edit ? { migrated: true } : {}),
          ...(unchanged && transfer?.edit ? { editedAt: transfer.editedAt } : {}),
          ...(!unchanged && (original || transfer) ? { edited: true } : {}),
          ...(origins.has(file.path) ? { origin: origins.get(file.path) } : {}),
        };
      });
    },
  };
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
      if (category(relative) === 'memory' && validMemoryFilename(path.basename(relative))) {
        const bytes = fs.readFileSync(fd);
        const syncHash = noteHash(bytes);
        return { path: relative, size: bytes.length, sha256: hash.update(bytes).digest('hex'), ...(syncHash && { syncHash }) };
      }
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
    const soul = 'SOUL.md';
    if (fs.lstatSync(withinLibrary(soul), { throwIfNoEntry: false })?.isFile()) result.push(digest(soul, guardParents(soul)));
    const projects = withinLibrary('projects');
    if (fs.lstatSync(projects, { throwIfNoEntry: false })?.isDirectory()) {
      for (const project of fs.readdirSync(projects, { withFileTypes: true })) {
        if (!project.isDirectory() || project.name.startsWith('.migrating-')) continue;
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
      if (createHash('sha256').update(fs.readFileSync(temporary)).digest('hex') !== downloadSha256) {
        throw new Error('Library write verification failed');
      }
      fs.renameSync(temporary, destination);
    } finally {
      check();
      fs.rmSync(temporary, { force: true });
    }
    return true;
  }

  return { snapshot, fileForUpload, openForUpload, apply };
}

module.exports = { createLibraryWatcher, createLibraryTransfers };
