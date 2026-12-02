'use strict';

/**
 * The Electron readers of `src/core/tools/sensitivePaths.json`: the macOS
 * sandbox profile (commandHost.cjs) and the preview server (previewServer.cjs).
 * The tool path checks (src/core/tools/pathSafety.ts) import the same file.
 * Nothing here keeps a path of its own.
 */

const lists = require('../src/core/tools/sensitivePaths.json');

/** `mac` on macOS, `win` on Windows; Linux has the all-platform entries only. */
function platformKey(platform = process.platform) {
  if (platform === 'darwin') return 'mac';
  if (platform === 'win32') return 'win';
  return null;
}

/** Home-relative credential locations that are the same on every platform (`.ssh`, `.aws`). */
function sharedCredentialPaths() {
  return [...lists.credentials.all];
}

/** Home-relative credential locations closed to reads on `platform`. */
function credentialPaths(platform = process.platform) {
  const key = platformKey(platform);
  return [...lists.credentials.all, ...(key ? lists.credentials[key] : [])];
}

/** `{ within, readable }` folders that stay readable inside a credential location on `platform`. */
function readExceptions(platform = process.platform) {
  const key = platformKey(platform);
  return key ? lists.readExceptions[key] : [];
}

/**
 * The source of a regular expression that matches `<home>/<readable>` and
 * everything below it, and nothing else: anchored at both ends, every
 * character of the path matched literally, and `*` standing for one folder
 * name (`[^/]+`). Only POSIX basic syntax is used, so the same source is valid
 * in a Seatbelt `(regex #"…")` and in a JavaScript `RegExp`.
 *
 * Throws for a home path that holds `"` or a line break: a Seatbelt regex
 * literal ends at the quote and has no escape for it.
 */
function readExceptionRegexSource(homeDir, readable) {
  if (/["\r\n]/.test(homeDir)) throw new Error('The home path cannot be written in a sandbox rule');
  const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const home = homeDir.replace(/\/+$/, '');
  const pattern = readable.split('/').map((part) => (part === '*' ? '[^/]+' : literal(part))).join('/');
  return `^${literal(home)}/${pattern}(/.*)?$`;
}

module.exports = { sharedCredentialPaths, credentialPaths, readExceptions, readExceptionRegexSource };
