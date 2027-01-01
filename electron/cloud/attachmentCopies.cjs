'use strict';

/**
 * The copies of attachments on their way to the server, one folder per upload, or per record of
 * `operations.cjs` whose files they are. A folder no record names any more is deleted.
 */
const fs = require('node:fs/promises');
const path = require('node:path');

/**
 * @param {string} dataDir
 * @param {() => Set<string>} named the folders the records name
 */
function createAttachmentCopies(dataDir, named) {
  const home = path.join(dataDir, 'cloud-attachments');
  /** Folders being filled or renamed, whose record is not written yet. */
  const held = new Set();

  return {
    home,
    root: name => path.join(home, name),
    /** Keeps the folder `name` while `work` runs, which ends with the record that names it. */
    async holding(name, work) {
      held.add(name);
      try {
        return await work();
      } finally {
        held.delete(name);
      }
    },
    async dropUnused() {
      await fs.mkdir(home, { recursive: true, mode: 0o700 });
      for (const name of await fs.readdir(home)) {
        // Read for each folder: a record may have been written since the last one.
        if (!held.has(name) && !named().has(name)) await fs.rm(path.join(home, name), { recursive: true, force: true, maxRetries: 3 });
      }
    },
  };
}

module.exports = { createAttachmentCopies };
