'use strict';

/**
 * Reads a folder before it goes to the cloud, in a worker thread so the main process stays
 * responsive: the manifest of `uploads.begin` (each file's sha256 and the sha256 of each 4 MiB
 * chunk, executable bits, links that stay inside) and the files left out (tech plan §11.1).
 * Names go out in NFC; each file keeps the name the disk spells (`localPath`).
 */

const { createHash } = require('node:crypto');
const { lstatSync } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { isMainThread, parentPort, Worker, workerData } = require('node:worker_threads');
const { folderIdentity, sameFolderIdentity } = require('./folderIdentity.cjs');
const { isTemporaryName } = require('./temporaryNames.cjs');

const CHUNK_BYTES = 4 * 1024 * 1024;
const PROGRESS_EVERY_MS = 200;
/**
 * How a source file is opened for content checks: never through a final symbolic link and
 * without blocking on a FIFO. Windows provides neither flag.
 */
const OPEN_SOURCE = process.platform === 'win32'
  ? fs.constants.O_RDONLY
  : fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

function sourceChangedError(message) {
  const error = new Error(message);
  error.code = 'sourceChanged';
  return error;
}

/** A parent link may have disappeared by the time realpath runs. Check the name against the open file. */
function assertSourcePath(absolute, opened) {
  const current = lstatSync(absolute, { bigint: true, throwIfNoEntry: false });
  if (!current?.isFile() || current.dev !== opened.dev || current.ino !== opened.ino || current.nlink !== 1n) {
    throw sourceChangedError('The file changed while it was read');
  }
}

async function verifyOpenedSource(absolute, handle, expected) {
  const opened = await handle.stat({ bigint: true });
  if (!opened.isFile() || opened.nlink !== 1n) throw sourceChangedError('The file changed while it was read');
  const parent = path.dirname(absolute);
  if (await fs.realpath(parent) !== parent) throw sourceChangedError('The file changed while it was read');
  assertSourcePath(absolute, opened);
  if (opened.dev !== BigInt(expected.dev) || opened.ino !== BigInt(expected.ino) || opened.size !== BigInt(expected.size)) {
    throw sourceChangedError('The file changed while it was read');
  }
  return opened;
}

/** Following the link from `linkPath` never climbs above the folder. */
function linkStaysInFolder(linkPath, target) {
  if (target.startsWith('/') || /^[a-z]:/iu.test(target) || target.includes('\u0000')) return false;
  let depth = linkPath.split('/').length - 1;
  for (const part of target.split('/')) {
    if (part === '..') depth -= 1;
    else if (part !== '' && part !== '.') depth += 1;
    if (depth < 0) return false;
  }
  return true;
}

/**
 * Whether the way from `directory`, the real folder a link sits in, to the link's `target` passes
 * through a link on this disk. A target reached through a link does not lead where
 * `linkStaysInFolder` counts it (`q -> p/..` beside `p -> .`). The way ends at a name the disk
 * does not hold.
 */
async function linkPassesThroughLink(directory, target) {
  let current = directory;
  for (const part of target.split('/').filter((step) => step !== '' && step !== '.').slice(0, -1)) {
    if (part === '..') {
      current = path.dirname(current);
      continue;
    }
    current = path.join(current, part);
    const stat = await fs.lstat(current).catch((error) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
      throw error;
    });
    if (stat === null) return false;
    if (stat.isSymbolicLink()) return true;
  }
  return false;
}

/**
 * Opens a regular file once with `OPEN_SOURCE`, verifies its identity and reads every byte once
 * to decide exclusions (including `.key` header checks and hard links) and compute whole-file
 * and 4 MiB chunk digests from the same read bytes.
 */
async function scanRegularFile(absolute, stat, relative, localPath, platform) {
  const { KEY_HEAD_BYTES, isExcludedFromUpload, needsKeyHead } = require('../../src/core/cloud/uploadExclusions.ts');
  const keyFile = needsKeyHead(relative);
  if (!keyFile && isExcludedFromUpload(relative, { kind: 'file' })) return { excluded: 'sensitive' };
  if (stat.nlink > 1n) return { excluded: 'hardLink' };

  const handle = await fs.open(absolute, OPEN_SOURCE);
  try {
    const openedStat = await verifyOpenedSource(absolute, handle, stat);

    const size = Number(openedStat.size);
    const whole = createHash('sha256');
    const chunks = [];
    const head = Buffer.alloc(KEY_HEAD_BYTES);
    let headLength = 0;
    let headChecked = !keyFile;
    const buffer = Buffer.alloc(Math.min(CHUNK_BYTES, Math.max(size, 1)));
    let offset = 0;
    while (offset < size) {
      const length = Math.min(CHUNK_BYTES, size - offset);
      let filled = 0;
      while (filled < length) {
        const { bytesRead } = await handle.read(buffer, filled, length - filled, offset + filled);
        if (bytesRead === 0) throw sourceChangedError('The file changed while it was read');
        filled += bytesRead;
      }
      const chunk = buffer.subarray(0, length);
      if (!headChecked) {
        const take = Math.min(KEY_HEAD_BYTES - headLength, length);
        chunk.copy(head, headLength, 0, take);
        headLength += take;
        if (headLength === KEY_HEAD_BYTES || offset + length === size) {
          if (isExcludedFromUpload(relative, { kind: 'file', head: head.subarray(0, headLength) })) {
            assertSourcePath(absolute, openedStat);
            return { excluded: 'sensitive' };
          }
          headChecked = true;
        }
      }
      whole.update(chunk);
      chunks.push(createHash('sha256').update(chunk).digest('hex'));
      offset += length;
    }
    const sha256 = whole.digest('hex');
    const afterStat = await handle.stat({ bigint: true });
    if (!afterStat.isFile() || afterStat.dev !== openedStat.dev || afterStat.ino !== openedStat.ino
      || afterStat.size !== openedStat.size || afterStat.nlink !== 1n) {
      throw sourceChangedError('The file changed while it was read');
    }
    assertSourcePath(absolute, openedStat);
    if (!headChecked && isExcludedFromUpload(relative, { kind: 'file', head: head.subarray(0, headLength) })) {
      return { excluded: 'sensitive' };
    }
    return {
      file: {
        path: relative,
        localPath,
        kind: 'file',
        size,
        sha256,
        mtime: Number(openedStat.mtimeMs),
        executable: platform !== 'win32' && (openedStat.mode & 0o111n) !== 0n,
        chunks,
        dev: String(openedStat.dev),
        ino: String(openedStat.ino),
      },
    };
  } finally {
    await handle.close();
  }
}

/**
 * What `isExcludedFromUpload` needs to know of the entry at `absolute`: its kind and, for a
 * `.key` file, its first bytes (a Keynote deck is a zip file), read from `opened` when the
 * caller holds the file open, else from the file at `absolute`.
 */
async function uploadEntry(absolute, stat, relative, opened) {
  const { KEY_HEAD_BYTES, needsKeyHead } = require('../../src/core/cloud/uploadExclusions.ts');
  if (stat.isDirectory()) return { kind: 'directory' };
  if (!stat.isFile()) return { kind: 'other' };
  if (!needsKeyHead(relative)) return { kind: 'file' };
  const handle = opened ?? await fs.open(absolute, OPEN_SOURCE);
  try {
    const bigint = typeof stat.dev === 'bigint';
    const openedStat = await handle.stat({ bigint });
    if (!openedStat.isFile() || openedStat.dev !== stat.dev || openedStat.ino !== stat.ino || openedStat.size !== stat.size) {
      throw sourceChangedError('The file changed while it was read');
    }
    const head = Buffer.alloc(KEY_HEAD_BYTES);
    let headLength = 0;
    while (headLength < KEY_HEAD_BYTES) {
      const { bytesRead } = await handle.read(head, headLength, KEY_HEAD_BYTES - headLength, headLength);
      if (bytesRead === 0) break;
      headLength += bytesRead;
    }
    return { kind: 'file', head: head.subarray(0, headLength) };
  } finally {
    if (!opened) await handle.close();
  }
}

/**
 * Why the entry at `absolute` is never sent (§11.1), for a folder scan and a single picked file
 * alike: `sensitive` (its name or content), `hardLink` (another name of the same file may sit
 * anywhere); null when nothing keeps it back. A picked file is judged by the content of the
 * handle its caller holds (`opened`).
 */
async function uploadExclusion(absolute, stat, relative, opened) {
  const { isExcludedFromUpload } = require('../../src/core/cloud/uploadExclusions.ts');
  if (isExcludedFromUpload(relative, await uploadEntry(absolute, stat, relative, opened))) return 'sensitive';
  if (stat.isFile() && stat.nlink > 1) return 'hardLink';
  return null;
}

async function scan(root, platform, onProgress) {
  const { isExcludedFromUpload } = require('../../src/core/cloud/uploadExclusions.ts');
  if (!path.isAbsolute(root)) throw new Error('The folder path must be absolute');
  const realRoot = await fs.realpath(root);
  const identity = folderIdentity(realRoot);
  if (identity === null) throw new Error('The selected path is not a folder');
  // A selected folder that is itself sensitive (`~/.ssh`), or sits inside one, is left out whole.
  const rootParts = realRoot.split(path.sep).filter((part) => part !== '');
  if (isExcludedFromUpload(rootParts.join('/'), { kind: 'directory' })) {
    return { root, identity, files: [], excluded: [{ path: path.basename(realRoot).normalize('NFC'), reason: 'sensitive' }], totalBytes: 0 };
  }
  const { portablePathKey } = require('../../protocol/src/libraryFiles.mjs');
  const files = [];
  const excluded = [];
  let totalBytes = 0;
  let lastProgress = 0;

  async function assertDirectoryUnchanged(directory, expectedPath, expectedStat) {
    const current = await fs.lstat(directory, { bigint: true });
    if (!current.isDirectory() || current.dev !== expectedStat.dev || current.ino !== expectedStat.ino) {
      throw sourceChangedError('The selected folder changed during the scan');
    }
    if (await fs.realpath(directory) !== expectedPath) {
      throw sourceChangedError('The selected folder changed during the scan');
    }
  }

  async function walk(directory, localPrefix, expectedStat) {
    const expectedPath = localPrefix ? path.join(realRoot, localPrefix) : realRoot;
    const beforeStat = await fs.lstat(directory, { bigint: true });
    if (!beforeStat.isDirectory()
      || (expectedStat && (beforeStat.dev !== expectedStat.dev || beforeStat.ino !== expectedStat.ino))
      || await fs.realpath(directory) !== expectedPath) {
      throw sourceChangedError('The selected folder changed during the scan');
    }
    // The names the app writes for a moment are its own, never the person's: neither sent nor listed.
    const entries = (await fs.readdir(directory)).filter((name) => !isTemporaryName(name)).sort();
    await assertDirectoryUnchanged(directory, expectedPath, beforeStat);
    // Names some computer holds as one file (`portablePathKey`, as the results compare them) are
    // all left out, with what is inside them: the task could change them and none would come back.
    const spellings = new Map();
    for (const name of entries) {
      const key = portablePathKey(name.normalize('NFC'));
      spellings.set(key, (spellings.get(key) ?? 0) + 1);
    }
    for (const name of entries) {
      const localPath = localPrefix ? `${localPrefix}/${name}` : name;
      const relative = localPath.normalize('NFC');
      if (spellings.get(portablePathKey(name.normalize('NFC'))) > 1) {
        if (!excluded.some((entry) => entry.path === relative)) excluded.push({ path: relative, reason: 'nameConflict' });
        continue;
      }
      const absolute = path.join(directory, name);
      const stat = await fs.lstat(absolute, { bigint: true });
      if (stat.isDirectory()) {
        if (isExcludedFromUpload(relative, { kind: 'directory' })) {
          excluded.push({ path: relative, reason: 'sensitive' });
          continue;
        }
        await walk(absolute, localPath, stat);
      } else if (stat.isSymbolicLink()) {
        if (isExcludedFromUpload(relative, { kind: 'other' })) {
          excluded.push({ path: relative, reason: 'sensitive' });
          continue;
        }
        const target = (await fs.readlink(absolute)).split(path.sep).join('/').normalize('NFC');
        const real = await fs.realpath(absolute).catch((error) => {
          if (error.code === 'ENOENT') return null;
          throw error;
        });
        const inside = linkStaysInFolder(relative, target)
          && (real === null || real === realRoot || real.startsWith(realRoot + path.sep))
          && !(await linkPassesThroughLink(expectedPath, target));
        if (!inside) {
          excluded.push({ path: relative, reason: 'linkOutside' });
          continue;
        }
        files.push({ path: relative, localPath, kind: 'symlink', size: Buffer.byteLength(target),
          sha256: createHash('sha256').update(target).digest('hex'), mtime: Number(stat.mtimeMs),
          executable: false, chunks: [], linkTarget: target });
      } else if (stat.isFile()) {
        const outcome = await scanRegularFile(absolute, stat, relative, localPath, platform);
        if (outcome.excluded) {
          excluded.push({ path: relative, reason: outcome.excluded });
          continue;
        }
        files.push(outcome.file);
        totalBytes += outcome.file.size;
      } else {
        excluded.push({ path: relative, reason: isExcludedFromUpload(relative, { kind: 'other' }) ? 'sensitive' : 'special' });
      }
      const now = performance.now();
      if (now - lastProgress >= PROGRESS_EVERY_MS) {
        lastProgress = now;
        onProgress({ files: files.length, bytes: totalBytes });
      }
    }
    await assertDirectoryUnchanged(directory, expectedPath, beforeStat);
  }

  await walk(realRoot, '', { dev: BigInt(identity.device), ino: BigInt(identity.inode) });
  if (!sameFolderIdentity(folderIdentity(realRoot), identity)) throw sourceChangedError('The selected folder changed during the scan');
  return { root, identity, files, excluded, totalBytes };
}

/** Scans `root` in a worker thread; `onProgress` hears the files and bytes read so far. */
function scanFolder(root, { platform = process.platform, onProgress = () => {} } = {}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: { root, platform } });
    let settled = false;
    worker.on('message', (message) => {
      if (message.type === 'progress') onProgress(message.progress);
      else if (message.type === 'done') {
        settled = true;
        resolve(message.scan);
      }
    });
    worker.on('error', (error) => {
      settled = true;
      reject(error);
    });
    worker.on('exit', (code) => {
      if (!settled) reject(new Error(`The folder scan stopped with code ${code}`));
    });
  });
}

if (!isMainThread && workerData?.root) {
  // A failure ends the worker with the error, which `scanFolder` rejects with.
  void scan(workerData.root, workerData.platform, (progress) => parentPort.postMessage({ type: 'progress', progress }))
    .then((result) => parentPort.postMessage({ type: 'done', scan: result }));
}

module.exports = { scan, scanFolder, linkStaysInFolder, linkPassesThroughLink, uploadExclusion, verifyOpenedSource, assertSourcePath, CHUNK_BYTES, OPEN_SOURCE };
