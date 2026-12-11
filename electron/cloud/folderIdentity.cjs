'use strict';

const fs = require('node:fs');

function folderIdentity(root) {
  const stat = fs.lstatSync(root, { bigint: true, throwIfNoEntry: false });
  return stat?.isDirectory() ? { device: String(stat.dev), inode: String(stat.ino) } : null;
}

function sameFolderIdentity(actual, expected) {
  return actual != null && expected != null && actual.device === expected.device && actual.inode === expected.inode;
}

module.exports = { folderIdentity, sameFolderIdentity };
