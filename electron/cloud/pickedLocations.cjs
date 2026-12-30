'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { z } = require('zod');

/** The most picks kept; the oldest give way first. */
const MAX_PICKED = 2000;

/**
 * The files and folders the person picked in the system's open dialogs, kept in `directory`,
 * a folder private to the main process. What the cloud reads and writes for the renderer may
 * lie under them as well as within the app's own file access (`fsHost.assertAllowed`'s
 * `picked`). Every call reads the file, so all holders of the same folder see the same picks.
 * @param {string} directory
 */
function createPickedLocations(directory) {
  const file = path.join(directory, 'picked-locations.json');
  const list = () => fs.existsSync(file) ? z.array(z.string().min(1)).parse(JSON.parse(fs.readFileSync(file, 'utf8'))) : [];
  /** @param {string[]} paths absolute paths the open dialog gave */
  function remember(paths) {
    const added = [...new Set(paths.map((item) => path.resolve(item)))];
    const kept = [...list().filter((item) => !added.includes(item)), ...added].slice(-MAX_PICKED);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file + '.new', JSON.stringify(kept), { mode: 0o600, flush: true });
    fs.renameSync(file + '.new', file);
  }
  return { list, remember };
}

module.exports = { createPickedLocations };
