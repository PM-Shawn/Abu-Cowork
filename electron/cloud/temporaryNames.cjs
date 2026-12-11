'use strict';

/**
 * The names the app writes in the person's folders for a moment: the staging file of a
 * publication (`.abu-cloud-save.*`), a link an undo renames over another (`.abu-cloud-restore.*`),
 * an entry a delete moved aside (`.abu-cloud-remove.*`) and a link a write-back renames over
 * another (`.abu-cloud-link.*`). The first two are recorded here before they exist, with the
 * identity of their folder, and forgotten once they are gone, so one the app left when it stopped
 * is deleted at the next start (`recover`); a delete keeps its own record (`removals`).
 */

const { randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { folderIdentity, sameFolderIdentity } = require('./folderIdentity.cjs');

const TEMPORARY_PREFIXES = ['.abu-cloud-save.', '.abu-cloud-restore.', '.abu-cloud-remove.', '.abu-cloud-link.'];

/** A name the app writes for a moment: a folder scan neither sends it nor lists it as left out. */
function isTemporaryName(name) {
  return TEMPORARY_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/** @param {ReturnType<typeof import('./uploadRecords.cjs').createUploadRecords>} records */
function createTemporaryNames(records) {
  /** The names this run is writing now, which `recover` leaves alone. */
  const live = new Set();
  return {
    /** Records `temporary`, an absolute path, before it is made. */
    remember(temporary) {
      const parentIdentity = folderIdentity(path.dirname(temporary));
      if (parentIdentity === null) throw new Error('A temporary name is made inside a folder');
      live.add(temporary);
      records.addTemporaryName(temporary, parentIdentity);
    },
    /** `temporary` is gone: renamed to its file's name or deleted. */
    forget(temporary) {
      records.forgetTemporaryName(temporary);
    },
    /** This run stopped writing `temporary`; one still recorded is deleted by the next `recover`. */
    release(temporary) {
      live.delete(temporary);
    },
    /**
     * Deletes each recorded name this run is not writing: none was renamed to its file's name, so
     * none is a file the person has. A name in a folder that is not where it was stays recorded
     * until the folder comes back.
     */
    async recover() {
      for (const { temporary, parentIdentity } of records.temporaryNames()) {
        if (live.has(temporary) || !sameFolderIdentity(folderIdentity(path.dirname(temporary)), parentIdentity)) continue;
        await fs.rm(temporary, { force: true });
        records.forgetTemporaryName(temporary);
      }
    },
  };
}

async function present(file) {
  return fs.lstat(file).then(() => true, (error) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
}

/**
 * `publisher` with the staging name of each write recorded in `names` while a file may be under
 * it: once a write ends the name is forgotten if nothing is there (published, or deleted by the
 * native helper when it could not publish), and a file still there is `recover`'s.
 * @param {ReturnType<typeof import('./transfer.cjs').createNativePublisher>} publisher
 * @param {ReturnType<typeof createTemporaryNames>} names
 */
function recordStaging(publisher, names) {
  return {
    async select(directory, name, sourcePath) {
      const selection = await publisher.select(directory, name, sourcePath);
      return {
        exists: selection.exists,
        async write(request) {
          const stagingName = `.abu-cloud-save.${randomBytes(32).toString('hex')}`;
          const staging = path.join(directory, stagingName);
          names.remember(staging);
          try {
            await selection.write({ ...request, stagingName });
          } finally {
            if (!(await present(staging))) names.forget(staging);
            names.release(staging);
          }
        },
        release: () => selection.release(),
      };
    },
  };
}

module.exports = { createTemporaryNames, isTemporaryName, recordStaging };
