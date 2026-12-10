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
 * `trash` moves a file to the system trash, as undoing the file tools does.
 * @param {{ appDataDir: string, trash: (absolute: string) => Promise<void> }} options
 */
function createWriteBackCopies(options) {
  const conversationPaths = paths().createConversationPaths(options.appDataDir);
  /** Per turn, the tail of its entry writes: one write-back writes one file at a time. */
  const tails = new Map();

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
        const recorded = recordedPath(absolute);
        const value = (await readEntries(dir)) ?? { version: FORMAT_VERSION, root: recordedPath(root), entries: [] };
        if (value.entries.some((entry) => entry.path === recorded)) return true;
        const before = await sideAt(source);
        if (before.kind === 'other') return false;
        if (expected !== undefined && !holds(before, expected)) return false;
        const hash = pathHash(recorded);
        if (before.kind === 'file' && !(await copyChecked(source, path.join(dir, 'before', hash), before.sha256))) return false;
        value.entries.push({ path: recorded, hash, before, after });
        await writeEntries(dir, value);
        return true;
      });
    },

    /** The change registered for `absolute` did not happen: its entry and copy go. */
    drop({ conversationId, loopId, absolute }) {
      const dir = turnDir(conversationId, loopId);
      return serialized(dir, async () => {
        const recorded = recordedPath(absolute);
        const value = await readEntries(dir);
        if (!value) return;
        const entry = value.entries.find((item) => item.path === recorded);
        if (!entry) return;
        await fs.rm(path.join(dir, 'before', entry.hash), { force: true });
        await writeEntries(dir, { ...value, entries: value.entries.filter((item) => item !== entry) });
      });
    },

    /**
     * Where each of `paths` stands for undoing ('undo') or putting back ('reapply'): 'inPlace'
     * when it already holds what the direction gives it, 'ready' when it holds what the
     * direction starts from and the content to write is kept, 'changed' otherwise, and
     * 'folderGone' when its folder is gone.
     */
    async assess({ conversationId, loopId, direction, paths: wanted }) {
      const dir = turnDir(conversationId, loopId);
      const value = await readEntries(dir);
      if (!value) throw copiesError('invalid', 'No write-back copies for this turn');
      const statuses = {};
      for (const recorded of wanted) {
        const entry = value.entries.find((item) => item.path === recorded);
        if (!entry) throw copiesError('invalid', 'The turn did not write this file');
        const [from, to] = direction === 'undo' ? [entry.after, entry.before] : [entry.before, entry.after];
        const absolute = path.resolve(entry.path);
        if (!(await lstatOrNull(path.dirname(absolute)))?.isDirectory()) {
          statuses[recorded] = 'folderGone';
          continue;
        }
        const current = await sideAt(absolute);
        const copy = path.join(dir, direction === 'undo' ? 'before' : 'after', entry.hash);
        if (holds(current, to)) statuses[recorded] = 'inPlace';
        else if (holds(current, from) && (to.kind !== 'file' || (await lstatOrNull(copy)) !== null)) statuses[recorded] = 'ready';
        else statuses[recorded] = 'changed';
      }
      return statuses;
    },

    /**
     * Gives one file what the direction gives it, while it still holds what the direction starts
     * from. Undoing first keeps the content it replaces under `after/`, which putting back
     * writes. A file is published whole in one step; a name that appeared meanwhile is never
     * replaced.
     */
    async restore({ conversationId, loopId, direction, path: recorded }) {
      const dir = turnDir(conversationId, loopId);
      const value = await readEntries(dir);
      const entry = value?.entries.find((item) => item.path === recorded);
      if (!entry) throw copiesError('invalid', 'The turn did not write this file');
      const [from, to] = direction === 'undo' ? [entry.after, entry.before] : [entry.before, entry.after];
      const absolute = path.resolve(entry.path);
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
      // A name that was free is only ever created, so a file that appeared meanwhile stays.
      const created = (work) => work.then(() => 'done', (error) => {
        if (error.code === 'EEXIST') return 'changed';
        throw error;
      });
      if (to.kind === 'symlink' && from.kind === 'absent') return created(fs.symlink(to.linkTarget, absolute));
      const temporary = path.join(path.dirname(absolute), `.abu-cloud-undo.${randomUUID()}`);
      if (to.kind === 'symlink') {
        await fs.symlink(to.linkTarget, temporary);
      } else {
        const copy = path.join(dir, direction === 'undo' ? 'before' : 'after', entry.hash);
        if (!(await copyChecked(copy, temporary, to.sha256))) throw copiesError('invalid', 'The kept copy does not hold the recorded content');
        await fs.chmod(temporary, to.mode);
      }
      if (from.kind === 'absent') {
        const outcome = await created(fs.link(temporary, absolute));
        await fs.unlink(temporary);
        return outcome;
      }
      await fs.rename(temporary, absolute);
      return 'done';
    },
  };
}

/**
 * The `abu:cloud` actions of undoing a write-back's turn and putting it back. The paths are the
 * ones the turn's copies name, so the window only names the turn and which of its files.
 */
function dispatchTurnCopies(copies, action, request) {
  const { conversationId, loopId, direction } = request;
  if (direction !== 'undo' && direction !== 'reapply') throw copiesError('invalid', 'Invalid direction');
  if (action === 'turnCopies.restore') {
    if (typeof request.path !== 'string') throw copiesError('invalid', 'Invalid path');
    return copies.restore({ conversationId, loopId, direction, path: request.path });
  }
  if (action !== 'turnCopies.assess') throw copiesError('invalid', 'Cloud: unsupported action');
  if (!Array.isArray(request.paths) || !request.paths.every((item) => typeof item === 'string')) throw copiesError('invalid', 'Invalid paths');
  return copies.assess({ conversationId, loopId, direction, paths: request.paths });
}

module.exports = { createWriteBackCopies, dispatchTurnCopies, pathHash, recordedPath };
