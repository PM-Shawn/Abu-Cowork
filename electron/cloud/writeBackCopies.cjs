'use strict';

/**
 * What a write-back keeps so every file it overwrites, deletes or creates can be undone, at any
 * size (tech plan §11.2). Before each change the main process copies the file as it is into the
 * turn's own folder, `{appData}/conversations/{conversation}/changes/{loopId}/write-back/`:
 * `entries.json` names each path with what it held before and what the write-back gives it,
 * `before/{hash}` holds the content before, `after/{hash}` the content an undo replaced. The
 * folder is part of the turn's record of changes, so it lives and goes with that record.
 * Undo and put-back run here too, streaming the files, so no size is read into a window.
 */

const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { assertAllowed } = require('../fsHost.cjs');
const { folderIdentity, sameFolderIdentity } = require('./folderIdentity.cjs');

const FORMAT_VERSION = 1;
const ENTRIES_FILENAME = 'entries.json';

function copiesError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function paths() {
  return require('../../src/core/session/conversationPaths.ts');
}

function conversationOf(value) {
  if (!paths().isConversationId(value)) throw copiesError('invalid', 'Invalid conversation');
  return value;
}

function loopOf(value) {
  if (!paths().isConversationId(value) || value.toLowerCase() === 'index') throw copiesError('invalid', 'Invalid turn');
  return value;
}

/** A path as the turn records it: absolute with '/' separators. */
function recordedPath(absolute) {
  return absolute.split(path.sep).join('/');
}

/** The name the copies of a path are kept under: the first 16 hex digits of the SHA-256 of the recorded path. */
function pathHash(recorded) {
  return createHash('sha256').update(recorded).digest('hex').slice(0, 16);
}

async function digestFile(file) {
  const hash = createHash('sha256');
  const handle = await fs.open(file, 'r');
  try {
    for await (const chunk of handle.createReadStream()) hash.update(chunk);
  } finally {
    await handle.close();
  }
  return hash.digest('hex');
}

async function lstatOrNull(file) {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/** What is at `absolute`, the final link not followed: a side of an entry. */
async function sideAt(absolute) {
  const stat = await lstatOrNull(absolute);
  if (stat === null) return { kind: 'absent' };
  if (stat.isSymbolicLink()) {
    const linkTarget = (await fs.readlink(absolute)).split(path.sep).join('/');
    return { kind: 'symlink', linkTarget, sha256: createHash('sha256').update(linkTarget).digest('hex') };
  }
  if (stat.isFile()) return { kind: 'file', sha256: await digestFile(absolute), mode: stat.mode & 0o777 };
  return { kind: 'other' };
}

function holds(current, side) {
  if (side.kind === 'absent') return current.kind === 'absent';
  return current.kind === side.kind && current.sha256 === side.sha256;
}

const RESTORE_PREFIX = '.abu-cloud-restore.';
const ABSENT = { kind: 'absent' };

/**
 * Gives `absolute` the `content` in one step while the name still holds `current` (absent: the
 * name is free), so no half-written file is ever under that name and nothing saved there
 * meanwhile is replaced. A file (`{ kind: 'file', source, sha256, mode? }`) is published by
 * `publisher`: the native helper copies every byte of `source` under a staging name and renames
 * it to the name, which it refuses once the name changed after the selection. A link
 * (`{ kind: 'symlink', linkTarget, sha256 }`) is made at a free name; one that replaces a link
 * is made under a temporary name `names` records, and renamed over it while it still holds
 * `current`. 'placed'; 'taken' when the name no longer holds `current`; 'differs' when `content`
 * is not what its source holds.
 * @param {{ publisher: ReturnType<typeof import('./temporaryNames.cjs').recordStaging>, current?: { kind: string, sha256?: string }, names?: ReturnType<typeof import('./temporaryNames.cjs').createTemporaryNames> }} options
 */
async function placeCopy(absolute, content, { publisher, current = ABSENT, names }) {
  if (content.kind === 'symlink') return placeLink(absolute, content, current, names);
  const replace = current.kind !== 'absent';
  const selection = await publisher.select(path.dirname(absolute), path.basename(absolute), content.source);
  try {
    // Read after the selection: the helper publishes only while the name is as selected.
    if (!holds(await sideAt(content.source), content)) return 'differs';
    if (selection.exists !== replace || !holds(await sideAt(absolute), current)) return 'taken';
    const { size } = await fs.lstat(content.source);
    try {
      await selection.write({ size, replace, mode: process.platform === 'win32' ? undefined : content.mode });
    } catch (error) {
      if (!holds(await sideAt(absolute), current)) return 'taken';
      throw error;
    }
    return 'placed';
  } finally {
    await selection.release();
  }
}

async function placeLink(absolute, content, current, names) {
  const linkTarget = content.linkTarget.split(path.sep).join('/');
  if (createHash('sha256').update(linkTarget).digest('hex') !== content.sha256) return 'differs';
  if (current.kind === 'absent') {
    return fs.symlink(content.linkTarget, absolute).then(() => 'placed', (error) => {
      if (error.code === 'EEXIST') return 'taken';
      throw error;
    });
  }
  const temporary = path.join(path.dirname(absolute), `${RESTORE_PREFIX}${randomUUID()}`);
  names.remember(temporary);
  try {
    await fs.symlink(content.linkTarget, temporary);
    const outcome = holds(await sideAt(absolute), current) ? 'placed' : 'taken';
    if (outcome === 'placed') await fs.rename(temporary, absolute);
    else await fs.unlink(temporary);
    names.forget(temporary);
    return outcome;
  } finally {
    names.release(temporary);
  }
}

/** Copies `source` to `target` and checks the copy holds `sha256`. */
async function copyChecked(source, target, sha256) {
  await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await fs.copyFile(source, target);
  if ((await digestFile(target)) !== sha256) {
    await fs.rm(target);
    return false;
  }
  return true;
}

/**
 * `trash` moves a file to the system trash, as undoing the file tools does; `publisher` writes a
 * kept file back into the person's folder and `temporaryNames` keeps each temporary name an undo
 * writes there until it is gone. `picked` holds the files and folders the person picked in an
 * open dialog.
 * @param {{ appDataDir: string, publisher: ReturnType<typeof import('./temporaryNames.cjs').recordStaging>, temporaryNames: ReturnType<typeof import('./temporaryNames.cjs').createTemporaryNames>, trash: (absolute: string) => Promise<void>, picked: ReturnType<typeof import('./pickedLocations.cjs').createPickedLocations>, chooseFolder?: (title?: string) => Promise<string | null> }} options
 */
function createWriteBackCopies(options) {
  const { publisher, temporaryNames, picked: pickedLocations } = options;
  const conversationPaths = paths().createConversationPaths(options.appDataDir);
  /** Per turn, the tail of its entry writes: one write-back writes one file at a time. */
  const tails = new Map();
  const selectedFolders = new Map();

  /** Deletes the temporary names a publication or an undo left in folders when the app stopped. */
  function recover() {
    return temporaryNames.recover();
  }

  /** `placeCopy` for an undo: 'folderGone' when the file's folder is gone. */
  async function place(absolute, content, current) {
    if (folderIdentity(path.dirname(absolute)) === null) return 'folderGone';
    return placeCopy(absolute, content, { publisher, current, names: temporaryNames });
  }

  function turnDir(conversationId, loopId) {
    return path.join(conversationPaths.changesDir(conversationOf(conversationId)), loopOf(loopId), 'write-back');
  }

  async function readEntries(dir) {
    const text = await fs.readFile(path.join(dir, ENTRIES_FILENAME), 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (text === null) return null;
    const value = JSON.parse(text);
    if (value?.version !== FORMAT_VERSION || !Array.isArray(value.entries)) throw copiesError('invalid', 'Unreadable write-back copies');
    return value;
  }

  async function writeEntries(dir, value) {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const temporary = path.join(dir, `${ENTRIES_FILENAME}.${randomUUID()}.tmp`);
    await fs.writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
    await fs.rename(temporary, path.join(dir, ENTRIES_FILENAME));
  }

  function serialized(dir, work) {
    const run = (tails.get(dir) ?? Promise.resolve()).then(work);
    const tail = run.then(() => {}, () => {});
    tails.set(dir, tail);
    void tail.then(() => {
      if (tails.get(dir) === tail) tails.delete(dir);
    });
    return run;
  }

  async function prepareEntry(dir, { root, absolute, after, source = absolute, expected }) {
    const recorded = recordedPath(absolute);
    const identity = folderIdentity(root);
    if (identity === null) return null;
    const value = (await readEntries(dir)) ?? { version: FORMAT_VERSION, root: recordedPath(root), identity, entries: [] };
    if (!sameFolderIdentity(value.identity, identity)) return null;
    if (value.entries.some((entry) => entry.path === recorded)) return { value, entry: null };
    const before = await sideAt(source);
    if (before.kind === 'other' || (expected !== undefined && !holds(before, expected))) return null;
    const hash = pathHash(recorded);
    if (before.kind === 'file' && !(await copyChecked(source, path.join(dir, 'before', hash), before.sha256))) return null;
    return { value, entry: { path: recorded, hash, before, after } };
  }

  function registerEntry(dir, value, entry) {
    if (entry === null) return Promise.resolve();
    return writeEntries(dir, { ...value, entries: [...value.entries, entry] });
  }

  function rootOf(dir, value) {
    const original = path.resolve(value.root);
    const picked = selectedFolders.get(dir);
    const root = picked !== undefined && sameFolderIdentity(folderIdentity(picked), value.identity) ? picked
      : sameFolderIdentity(folderIdentity(original), value.identity) ? original : null;
    // `entries.json` sits in a folder the renderer writes: the folder it names stays within the
    // renderer's own file access or what the person picked in an open dialog, which both keep
    // out the main process's private folders.
    if (root !== null) assertAllowed(root, { picked: pickedLocations.list() });
    return root;
  }

  async function targetOf(value, root, recorded) {
    if (root === null) return null;
    const relative = path.relative(path.resolve(value.root), path.resolve(recorded));
    const parts = relative.split(path.sep);
    if (relative === '' || path.isAbsolute(relative) || parts[0] === '..') throw copiesError('invalid', 'The file is outside the write-back folder');
    let parent = root;
    for (const part of parts.slice(0, -1)) {
      parent = path.join(parent, part);
      if (!(await lstatOrNull(parent))?.isDirectory()) return null;
    }
    return path.join(root, relative);
  }

  return {
    /**
     * Keeps what `absolute` holds before a write-back changes it, and registers what the change
     * gives it (`after`). `source` is where the content is now (a delete has already moved it
     * aside); a path the turn already kept keeps its first content. False when the content at
     * `source` is no longer `expected` (the person changed it meanwhile): nothing is kept.
     */
    keep({ conversationId, loopId, root, absolute, after, source = absolute, expected }) {
      const dir = turnDir(conversationId, loopId);
      return serialized(dir, async () => {
        const prepared = await prepareEntry(dir, { root, absolute, after, source, expected });
        if (prepared === null) return false;
        await registerEntry(dir, prepared.value, prepared.entry);
        return true;
      });
    },

    /** Keeps the deletion backup before the move and returns the operation that registers the deletion. */
    prepareRemoval({ conversationId, loopId, root, absolute, expected }) {
      const dir = turnDir(conversationId, loopId);
      return serialized(dir, async () => {
        const prepared = await prepareEntry(dir, { root, absolute, expected, after: { kind: 'absent' } });
        if (prepared === null) return null;
        return () => serialized(dir, async () => {
          const value = (await readEntries(dir)) ?? prepared.value;
          if (value.entries.some((entry) => entry.path === recordedPath(absolute))) return;
          await registerEntry(dir, value, prepared.entry);
        });
      });
    },

    /** The change registered for `absolute` did not happen: its entry and copy go. */
    drop({ conversationId, loopId, absolute }) {
      const dir = turnDir(conversationId, loopId);
      return serialized(dir, async () => {
        const recorded = recordedPath(absolute);
        const value = await readEntries(dir);
        const entry = value?.entries.find((item) => item.path === recorded);
        if (entry) await writeEntries(dir, { ...value, entries: value.entries.filter((item) => item !== entry) });
        await fs.rm(path.join(dir, 'before', pathHash(recorded)), { force: true });
      });
    },

    async chooseFolder({ conversationId, loopId }) {
      const dir = turnDir(conversationId, loopId);
      const value = await readEntries(dir);
      if (value === null) throw copiesError('invalid', 'No write-back copies for this turn');
      if (rootOf(dir, value) !== null) return true;
      if (!options.chooseFolder) throw copiesError('invalid', 'The folder picker is unavailable');
      const picked = await options.chooseFolder();
      if (picked === null || !sameFolderIdentity(folderIdentity(picked), value.identity)) return false;
      selectedFolders.set(dir, path.resolve(picked));
      return true;
    },

    /**
     * Where each of `paths` stands for undoing ('undo') or putting back ('reapply'): 'inPlace'
     * when it already holds what the direction gives it, 'ready' when it holds what the
     * direction starts from and the content to write is kept, 'changed' otherwise, and
     * 'folderGone' when its folder is gone.
     */
    async assess({ conversationId, loopId, direction, paths: wanted }) {
      const dir = turnDir(conversationId, loopId);
      await recover();
      const value = await readEntries(dir);
      if (!value) throw copiesError('invalid', 'No write-back copies for this turn');
      const root = rootOf(dir, value);
      const statuses = {};
      for (const recorded of wanted) {
        const entry = value.entries.find((item) => item.path === recorded);
        if (!entry) throw copiesError('invalid', 'The turn did not write this file');
        const [from, to] = direction === 'undo' ? [entry.after, entry.before] : [entry.before, entry.after];
        const absolute = await targetOf(value, root, entry.path);
        if (absolute === null) {
          statuses[recorded] = { status: 'folderGone' };
          continue;
        }
        const current = await sideAt(absolute);
        const copy = path.join(dir, direction === 'undo' ? 'before' : 'after', entry.hash);
        const target = { path: recordedPath(absolute), relocated: root !== path.resolve(value.root) };
        if (holds(current, to)) statuses[recorded] = { ...target, status: 'inPlace' };
        else if (holds(current, from) && (to.kind !== 'file' || (await lstatOrNull(copy)) !== null)) statuses[recorded] = { ...target, status: 'ready' };
        else statuses[recorded] = { status: 'changed' };
      }
      return statuses;
    },

    recover,

    /**
     * Gives one file what the direction gives it, while it still holds what the direction starts
     * from. Undoing first keeps the content it replaces under `after/`, which putting back
     * writes. A file or link is published whole in one step (`placeCopy`), while the name still
     * holds what the direction starts from: a file saved there meanwhile is never replaced.
     */
    async restore({ conversationId, loopId, direction, path: recorded, targetPath = recorded }) {
      const dir = turnDir(conversationId, loopId);
      await recover();
      const value = await readEntries(dir);
      const entry = value?.entries.find((item) => item.path === recorded);
      if (!entry) throw copiesError('invalid', 'The turn did not write this file');
      const [from, to] = direction === 'undo' ? [entry.after, entry.before] : [entry.before, entry.after];
      const root = rootOf(dir, value);
      const absolute = await targetOf(value, root, entry.path);
      if (absolute === null || recordedPath(absolute) !== targetPath) return 'folderGone';
      const current = await sideAt(absolute);
      if (holds(current, to)) return 'done';
      if (!holds(current, from)) return 'changed';
      if (direction === 'undo' && current.kind === 'file') {
        if (!(await copyChecked(absolute, path.join(dir, 'after', entry.hash), current.sha256))) return 'changed';
      }
      if (to.kind === 'absent') {
        await options.trash(absolute);
        return 'done';
      }
      const content = to.kind === 'symlink' ? to : { ...to, source: path.join(dir, direction === 'undo' ? 'before' : 'after', entry.hash) };
      const outcome = await place(absolute, content, from);
      if (outcome === 'differs') throw copiesError('invalid', 'The kept copy does not hold the recorded content');
      if (outcome === 'taken') return 'changed';
      return outcome === 'placed' ? 'done' : outcome;
    },
  };
}

/**
 * The `abu:cloud` actions of undoing a write-back's turn and putting it back. The paths are the
 * ones the turn's copies name, so the window only names the turn and which of its files.
 */
function dispatchTurnCopies(copies, action, request) {
  const { conversationId, loopId, direction } = request;
  if (action === 'turnCopies.chooseFolder') return copies.chooseFolder({ conversationId, loopId });
  if (direction !== 'undo' && direction !== 'reapply') throw copiesError('invalid', 'Invalid direction');
  if (action === 'turnCopies.restore') {
    if (typeof request.path !== 'string' || typeof request.targetPath !== 'string') throw copiesError('invalid', 'Invalid path');
    return copies.restore({ conversationId, loopId, direction, path: request.path, targetPath: request.targetPath });
  }
  if (action !== 'turnCopies.assess') throw copiesError('invalid', 'Cloud: unsupported action');
  if (!Array.isArray(request.paths) || !request.paths.every((item) => typeof item === 'string')) throw copiesError('invalid', 'Invalid paths');
  return copies.assess({ conversationId, loopId, direction, paths: request.paths });
}

module.exports = { createWriteBackCopies, dispatchTurnCopies, pathHash, placeCopy, recordedPath };
