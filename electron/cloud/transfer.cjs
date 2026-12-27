'use strict';

/**
 * The bytes and files of cloud tasks, in the main process (tech plan §11): a folder's chunks go
 * up over `abu-bulk/1`, results come down into staging and are put in place in the computer's
 * folder without overwriting a file the person changed. The renderer drives the steps over
 * `abu:cloud`; each request is checked here against the records this process keeps, so a page
 * can only send the files of a folder it scanned and only write inside the task's folder.
 */

const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { constants } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const {
  CHUNK_BYTES, OPEN_SOURCE, assertSourcePath, linkPassesThroughLink, linkStaysInFolder, scanFolder, verifyOpenedSource,
} = require('./scanWorker.cjs');
const { assertAllowed } = require('../fsHost.cjs');
const { folderIdentity, sameFolderIdentity } = require('./folderIdentity.cjs');
const { placeCopy } = require('./writeBackCopies.cjs');
const { createAttachmentCopies } = require('./attachmentCopies.cjs');

const READ_CHUNK = 256 * 1024;
const CHANGED = Symbol('changed');
const MAX_ACK_BYTES = 4096;
/** How long a speed test sends test data (tech plan §11.1). */
const SPEED_TEST_MS = 2000;
/** An upload's speed is kept once it has sent this much; a few small files say little. */
const MIN_MEASURED_BYTES = 1024 * 1024;
const MAX_ASIDE_NAMES = 1000;
/** The longest title the window may give a folder dialog. */
const MAX_DIALOG_TITLE = 200;
const SHA256 = /^[0-9a-f]{64}$/u;

function hostError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function assertUploadLinkCount(stat) {
  if (stat.nlink > 1) throw hostError('hardLink', 'A file with another hard link cannot be sent to the cloud');
}

function schemas() {
  return require('../../src/core/cloud/uploadRecords.ts');
}

function protocol() {
  return require('../../protocol/src/index.ts');
}

/** A canonical relative path: slash separated, no empty, `.` or `..` parts. */
function relativePath(value) {
  if (typeof value !== 'string' || value === '' || value.startsWith('/') || value.includes('\\') || value.includes('\u0000')
    || /^[a-z]:/iu.test(value) || value.split('/').some((part) => part === '' || part === '.' || part === '..')) {
    throw hostError('invalid', 'Invalid relative path');
  }
  return value;
}

function absoluteFolder(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\u0000')) throw hostError('invalid', 'Invalid folder');
  return path.resolve(value);
}

function sha256Of(value) {
  if (typeof value !== 'string' || !SHA256.test(value)) throw hostError('invalid', 'Invalid sha256');
  return value;
}

function conversationFolder(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9-]{1,128}$/u.test(value)) throw hostError('invalid', 'Invalid conversation');
  return value;
}

/**
 * The turn of changes a write-back request belongs to: its loop, and the conversation of this
 * computer that holds it (`turnConversationId`), which may differ from the server's conversation
 * the results come from (`conversationId`).
 */
function turnOf(request) {
  return { conversationId: conversationFolder(request.turnConversationId), loopId: conversationFolder(request.loopId) };
}

function exclusions() {
  return require('../../src/core/cloud/uploadExclusions.ts');
}

/** Rejects a source file when its path, sent name, hard-link count or leading bytes are excluded. */
function assertSourceAllowed(relative, sentAs, stat, head) {
  const { isExcludedFromUpload } = exclusions();
  if (stat.nlink > 1) throw hostError('excluded', 'This file is never sent to the cloud');
  const entry = { kind: 'file', head };
  if (isExcludedFromUpload(relative, entry) || isExcludedFromUpload(sentAs, entry)) {
    throw hostError('excluded', 'This file is never sent to the cloud');
  }
}

/** The sha256, byte count, 4 MiB chunk sha256 digests and leading key-check bytes of an open file, read in one pass. */
async function digestHandle(handle) {
  const { KEY_HEAD_BYTES } = exclusions();
  const hash = createHash('sha256');
  const chunks = [];
  let chunkHash = null;
  let chunkBytes = 0;
  const buffer = Buffer.alloc(READ_CHUNK);
  const head = Buffer.alloc(KEY_HEAD_BYTES);
  let headLength = 0;
  let size = 0;
  for (;;) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, size);
    if (bytesRead === 0) {
      if (chunkHash !== null) chunks.push(chunkHash.digest('hex'));
      return { sha256: hash.digest('hex'), size, head: head.subarray(0, headLength), chunks };
    }
    if (headLength < KEY_HEAD_BYTES) {
      const take = Math.min(KEY_HEAD_BYTES - headLength, bytesRead);
      buffer.copy(head, headLength, 0, take);
      headLength += take;
    }
    const slice = buffer.subarray(0, bytesRead);
    hash.update(slice);
    let pos = 0;
    while (pos < bytesRead) {
      if (chunkHash === null) {
        chunkHash = createHash('sha256');
        chunkBytes = 0;
      }
      const take = Math.min(CHUNK_BYTES - chunkBytes, bytesRead - pos);
      chunkHash.update(slice.subarray(pos, pos + take));
      chunkBytes += take;
      pos += take;
      if (chunkBytes === CHUNK_BYTES) {
        chunks.push(chunkHash.digest('hex'));
        chunkHash = null;
        chunkBytes = 0;
      }
    }
    size += bytesRead;
  }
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

const linkDigest = (target) => createHash('sha256').update(target).digest('hex');

const bytesPerSecond = (bytes, milliseconds) => Math.max(1, Math.round((bytes * 1000) / Math.max(1, milliseconds)));

async function lstatOrNull(file) {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/** The server's one-line answer to an upload stream (`bulkUploadAckSchema`). */
async function readAck(channel) {
  let reply = Buffer.alloc(0);
  for (let chunk = await channel.read(MAX_ACK_BYTES); chunk !== null; chunk = await channel.read(MAX_ACK_BYTES)) {
    reply = Buffer.concat([reply, chunk]);
    if (reply.length > MAX_ACK_BYTES) throw hostError('invalid', 'Invalid upload acknowledgement');
  }
  const line = reply.toString('utf8');
  if (!line.endsWith('\n') || line.indexOf('\n') !== line.length - 1) throw hostError('invalid', 'Invalid upload acknowledgement');
  const result = protocol().bulkUploadAckSchema.safeParse(JSON.parse(line));
  if (!result.success) throw hostError('invalid', 'Invalid upload acknowledgement');
  return result.data;
}

/** 「名（云端）.ext」, then 「名（云端 2）.ext」, 「名（云端 3）.ext」... (tech plan §11.2 step 3). */
function asideName(name, attempt) {
  const extension = path.extname(name);
  const stem = extension ? name.slice(0, -extension.length) : name;
  return `${stem}（云端${attempt === 1 ? '' : ` ${attempt}`}）${extension}`;
}

/** The aside name of `relative`, in the same folder. */
function asideRelative(relative, attempt) {
  const parent = path.posix.dirname(relative);
  const name = asideName(path.posix.basename(relative), attempt);
  return parent === '.' ? name : `${parent}/${name}`;
}

/**
 * The entry of `directory` that is `name`, as the disk spells it: names compare in NFC, the way
 * the server lists them (macOS may keep a name in NFD; Windows and Linux compare byte for
 * byte). Null when there is none; two entries that are one name in NFC are refused.
 */
async function diskName(directory, name) {
  const wanted = name.normalize('NFC');
  const names = (await fs.readdir(directory)).filter((entry) => entry.normalize('NFC') === wanted);
  if (names.length > 1) throw hostError('blocked', 'Two files of the folder have this name');
  return names[0] ?? null;
}

/**
 * The folder that holds `relative` below `root`, where each folder on the way is a real
 * folder; missing ones are made when `create` is set. Null when one is missing otherwise.
 */
async function parentInside(root, relative, create) {
  let current = root;
  for (const part of relative.split('/').slice(0, -1)) {
    const spelled = await diskName(current, part);
    current = path.join(current, spelled ?? part);
    if (spelled === null) {
      if (!create) return null;
      await fs.mkdir(current);
    } else if (!(await fs.lstat(current)).isDirectory()) {
      throw hostError('blocked', 'A file or link stands where a folder is expected');
    }
  }
  return current;
}

/** The absolute path of `relative` as the disk spells it, or null when nothing is there. */
async function existingPath(root, relative) {
  const parent = await parentInside(root, relative, false);
  if (parent === null) return null;
  const name = await diskName(parent, path.basename(relative));
  return name === null ? null : path.join(parent, name);
}

/** What the computer's folder holds at a path. */
async function inspectFile(root, relative) {
  const absolute = await existingPath(root, relative);
  return absolute === null ? { kind: 'absent' } : inspectEntry(absolute);
}

/** What is at an absolute path, the final link not followed. */
async function inspectEntry(absolute) {
  const stat = await lstatOrNull(absolute);
  if (stat === null) return { kind: 'absent' };
  if (stat.isSymbolicLink()) {
    const linkTarget = (await fs.readlink(absolute)).split(path.sep).join('/');
    return { kind: 'symlink', linkTarget, sha256: linkDigest(linkTarget) };
  }
  if (stat.isFile()) return { kind: 'file', sha256: await digestFile(absolute), size: stat.size, mode: stat.mode & 0o777 };
  return { kind: 'other' };
}

/**
 * No-overwrite publication through the native helper (`file_publication.rs`): `write` copies
 * every byte of the source under `stagingName` beside the name and renames it there. The app
 * uses it through `recordStaging` (`temporaryNames.cjs`), which names and records the staging file.
 */
function createNativePublisher(createNativeFileSession) {
  return {
    async select(directory, name, sourcePath) {
      const folder = { path: directory, purpose: 'traverse', followFinalSymlink: false };
      const source = { path: sourcePath, purpose: 'read', followFinalSymlink: false };
      const session = createNativeFileSession([folder, source]);
      try {
        const parent = await session.request('observe', folder);
        const input = await session.request('observe', source);
        const target = await session.request('publication-target', { reference: parent.reference, name });
        if (typeof target?.exists !== 'boolean') throw new Error('Invalid native publication target');
        return {
          exists: target.exists,
          async write({ size, replace, mode, stagingName }) {
            const result = await session.request('publication-write', {
              reference: parent.reference, sourceReference: input.reference, size, replace, stagingName,
              ...(mode === undefined ? {} : { mode }),
            });
            if (result?.published !== true) throw new Error('Invalid native publication result');
          },
          release: () => session.release(),
        };
      } catch (error) {
        await session.release();
        throw error;
      }
    },
  };
}

/**
 * @param {{
 *   dataDir: string,
 *   appDataDir: string,
 *   records: ReturnType<typeof import('./uploadRecords.cjs').createUploadRecords>,
 *   publisher: ReturnType<typeof import('./temporaryNames.cjs').recordStaging>,
 *   openBulk: (server: object, onEnded: () => void) => Promise<{ openStream(): Promise<{ write(b: Uint8Array): Promise<void>, finish(): Promise<void>, read(n: number): Promise<Uint8Array | null> }>, closed(): Promise<{ code: number, reason: string } | null>, close(): Promise<void> }>,
 *   pairedServerId: () => string | null,
 *   chooseFolder: (title?: string) => Promise<string | null>,
 *   copies: ReturnType<typeof import('./writeBackCopies.cjs').createWriteBackCopies>,
 *   picked: ReturnType<typeof import('./pickedLocations.cjs').createPickedLocations>,
 *   platform?: string,
 *   scan?: typeof scanFolder,
 *   onScanProgress?: (progress: { root: string, files: number, bytes: number }) => void,
 *   clock?: () => number,
 * }} options
 */
function createTransferHost(options) {
  const {
    dataDir, appDataDir, records, publisher, openBulk, pairedServerId, chooseFolder, copies, picked, platform = process.platform, scan = scanFolder,
    onScanProgress = () => {}, clock = () => performance.now(),
    copiesOfAttachments = createAttachmentCopies(dataDir, () => records.attachmentFolders()),
  } = options;
  const ABSENT = { kind: 'absent' };
  const stagingRoot = path.join(dataDir, 'writeback');
  /** Folders picked for saving single files while the app runs. */
  const saveFolders = new Set();
  /** The `abu-bulk/1` connection, with the server it goes to: `{ serverId, connection }`. */
  let bulk = null;
  /** Set as the app quits: a transfer that still waits for its turn dials no more. */
  let disposed = false;

  function requirePaired(server) {
    if (disposed || pairedServerId() !== server.serverId) throw hostError('invalid', 'This computer is no longer paired with the server of the transfer');
  }

  /**
   * A stream for one transfer to `server`. A connection to another server is closed first, and
   * the stream is given out only while `server` is still the paired one and its connection
   * still the current one, so a transfer header never goes to another server.
   */
  async function stream(server) {
    return (await streamOn(server)).channel;
  }

  /** `stream`, with the connection it is on. */
  async function streamOn(server) {
    requirePaired(server);
    if (bulk && bulk.serverId !== server.serverId) await closeBulk();
    if (!bulk) {
      // The server ends the connection when it restarts, often while nothing is being sent.
      const opened = { serverId: server.serverId, connection: openBulk(server, () => { if (bulk === opened) void closeBulk(); }) };
      bulk = opened;
    }
    const entry = bulk;
    const connection = await entry.connection;
    const channel = await connection.openStream();
    if (bulk !== entry) throw hostError('invalid', 'The connection to the server was closed');
    requirePaired(server);
    return { channel, connection };
  }

  /** Closes the connection; the next transfer dials again. */
  async function closeBulk() {
    const ended = bulk;
    bulk = null;
    if (ended) await (await ended.connection).close();
  }

  /** Settles once the last transfer asked for has ended. */
  let transfersEnded = Promise.resolve();

  /**
   * Runs a transfer after the ones asked for before it: the server serves one connection in
   * order, and a transfer that fails takes the connection with it. It may have lost it (the
   * computer slept), or the server closed it because the file changed. The next transfer dials
   * again. The failure itself reaches the renderer, which resumes from its records.
   */
  function overBulk(work) {
    const result = transfersEnded.then(async () => {
      try {
        return await work();
      } catch (error) {
        await closeBulk();
        throw error;
      }
    });
    const ended = () => {};
    transfersEnded = result.then(ended, ended);
    return result;
  }

  /** Uploads the file `openFile` opens, which the main process chose by itself. */
  function sendOpened(server, header, openFile) {
    return overBulk(async () => {
      const source = await openFile();
      try {
        const channel = await stream(server);
        await channel.write(Buffer.from(JSON.stringify({ transferId: header.transferId, kind: 'upload', offset: header.offset }) + '\n'));
        const buffer = Buffer.alloc(READ_CHUNK);
        for (let position = header.offset; ;) {
          const { bytesRead } = await source.read(buffer, 0, buffer.length, position);
          if (bytesRead === 0) break;
          await channel.write(buffer.subarray(0, bytesRead));
          position += bytesRead;
        }
        await channel.finish();
        return await readAck(channel);
      } finally {
        await source.close();
      }
    });
  }

  function uploadRecord(server, clientRequestId) {
    const record = records.get('upload', clientRequestId);
    if (!record || record.serverId !== server.serverId) throw hostError('invalid', 'Unknown cloud upload');
    return record;
  }

  /** An upload record that may still be sent or changed: one being given up (`abandoning`) is only forgotten. */
  function sendableUpload(server, clientRequestId) {
    const record = uploadRecord(server, clientRequestId);
    if (record.state === 'abandoning') throw hostError('invalid', 'The upload is being given up');
    return record;
  }

  function writeBackRecord(server, clientRequestId) {
    const record = records.get('writeBack', clientRequestId);
    if (!record || record.serverId !== server.serverId) throw hostError('invalid', 'Unknown cloud write-back');
    return record;
  }

  /** The bytes of one chunk of the scanned folder or attachments, checked against the digest it had. */
  /**
   * Runs a step on a scanned file of `file`'s folder. A file that is gone, was renamed or became
   * another kind of entry since the scan (`ENOENT`, `ENOTDIR`, `ELOOP` of a link opened without
   * following it) asks for a new scan (`sourceChanged`); any other failure, a denied access
   * included, stays as it is.
   */
  async function scannedSource(file, step) {
    try {
      return await step();
    } catch (error) {
      if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error?.code)) throw hostError('sourceChanged', `${file.path} changed after it was read`);
      throw error;
    }
  }

  async function readChunk(record, digest) {
    const { KEY_HEAD_BYTES, needsKeyHead } = exclusions();
    const located = schemas().uploadScans(record).flatMap((scan) => scan.files.map((file) => ({ scan, file })));
    for (const { scan, file } of located) {
      const index = file.chunks.indexOf(digest);
      if (index < 0) continue;
      if (file.kind !== 'file' || file.dev === undefined || file.ino === undefined) {
        throw hostError('sourceChanged', `${file.path} changed after it was read`);
      }
      const realRoot = await scannedSource(file, () => fs.realpath(scan.root));
      if (!sameFolderIdentity(folderIdentity(realRoot), scan.identity)) {
        throw hostError('sourceChanged', `${file.path} changed after it was read`);
      }
      const target = path.join(realRoot, file.localPath);
      const relative = target.split(path.sep).filter(Boolean).join('/');
      const keyFile = needsKeyHead(relative) || needsKeyHead(file.path);
      const offset = index * CHUNK_BYTES;
      const length = Math.min(CHUNK_BYTES, file.size - offset);
      const bytes = Buffer.alloc(length);
      assertUploadLinkCount(await scannedSource(file, () => fs.lstat(target)));
      const handle = await scannedSource(file, () => fs.open(target, OPEN_SOURCE));
      try {
        const stat = await scannedSource(file, () => verifyOpenedSource(target, handle, file));
        if (!keyFile) {
          assertSourceAllowed(relative, file.path, stat);
        } else if (index > 0) {
          const headNeed = Math.min(KEY_HEAD_BYTES, file.size);
          const keyHead = Buffer.alloc(headNeed);
          let headFilled = 0;
          while (headFilled < headNeed) {
            const { bytesRead } = await handle.read(keyHead, headFilled, headNeed - headFilled, headFilled);
            if (bytesRead === 0) break;
            headFilled += bytesRead;
          }
          if (headFilled !== headNeed) throw hostError('sourceChanged', `${file.path} changed after it was read`);
          assertSourceAllowed(relative, file.path, stat, keyHead);
        }
        let filled = 0;
        while (filled < length) {
          const { bytesRead } = await handle.read(bytes, filled, length - filled, offset + filled);
          if (bytesRead === 0) break;
          filled += bytesRead;
        }
        if (filled !== length) throw hostError('sourceChanged', `${file.path} changed after it was read`);
        assertSourcePath(target, stat);
        if (keyFile && index === 0) {
          assertSourceAllowed(relative, file.path, stat, bytes.subarray(0, Math.min(KEY_HEAD_BYTES, bytes.length)));
        }
      } finally {
        await handle.close();
      }
      if (createHash('sha256').update(bytes).digest('hex') !== digest) throw hostError('sourceChanged', `${file.path} changed after it was read`);
      return bytes;
    }
    throw hostError('invalid', 'The chunk is not part of the upload');
  }

  async function sendChunk(server, request) {
    const record = sendableUpload(server, request.clientRequestId);
    const digest = sha256Of(request.chunkSha256);
    const header = protocol().bulkHeaderSchema.parse(request.header);
    if (header.kind !== 'upload') throw hostError('invalid', 'Invalid upload header');
    const bytes = await readChunk(record, digest);
    if (header.offset > bytes.length) throw hostError('invalid', 'Invalid upload offset');
    const started = clock();
    const channel = await stream(server);
    await channel.write(Buffer.from(JSON.stringify({ transferId: header.transferId, kind: 'upload', offset: header.offset }) + '\n'));
    for (let offset = header.offset; offset < bytes.length; offset += READ_CHUNK) {
      await channel.write(bytes.subarray(offset, Math.min(offset + READ_CHUNK, bytes.length)));
    }
    await channel.finish();
    const ack = await readAck(channel);
    if (ack.ok) measureUpload(server, record.clientRequestId, bytes.length - header.offset, clock() - started);
    return ack;
  }

  /** Bytes sent and time taken by each upload while the app runs. */
  const meters = new Map();

  /**
   * Keeps the speed of the upload so far as the server's last measured speed, once it has sent
   * enough to tell (tech plan §11.1: the next estimate divides by it).
   */
  function measureUpload(server, clientRequestId, bytes, milliseconds) {
    const meter = meters.get(clientRequestId) ?? { bytes: 0, milliseconds: 0 };
    meter.bytes += bytes;
    meter.milliseconds += milliseconds;
    meters.set(clientRequestId, meter);
    if (meter.bytes >= MIN_MEASURED_BYTES) records.saveSpeed(server.serverId, bytesPerSecond(meter.bytes, meter.milliseconds));
  }

  /**
   * Sends test data to the server's speed test offer for 2 seconds and keeps the speed: the
   * bytes sent over the time until the server answered that it read them all.
   */
  async function speedTest(server, request) {
    const header = protocol().bulkHeaderSchema.parse(request.header);
    if (header.kind !== 'upload' || header.offset !== 0) throw hostError('invalid', 'Invalid speed test header');
    const data = randomBytes(READ_CHUNK);
    const started = clock();
    const channel = await stream(server);
    await channel.write(Buffer.from(JSON.stringify({ transferId: header.transferId, kind: 'upload', offset: 0 }) + '\n'));
    let sent = 0;
    do {
      await channel.write(data);
      sent += data.length;
    } while (clock() - started < SPEED_TEST_MS && sent + data.length <= protocol().MAX_SPEED_TEST_BYTES);
    await channel.finish();
    const ack = await readAck(channel);
    if (!ack.ok) throw hostError('invalid', `The server did not take the speed test: ${ack.reason}`);
    const speed = bytesPerSecond(sent, clock() - started);
    records.saveSpeed(server.serverId, speed);
    return { bytesPerSecond: speed };
  }

  function stagedPath(group, digest) {
    return path.join(stagingRoot, conversationFolder(group), sha256Of(digest));
  }

  async function checkedCopy(file, sha256) {
    if (!(await lstatOrNull(file))?.isFile()) return false;
    if (await digestFile(file) === sha256) return true;
    await fs.unlink(file);
    return false;
  }

  async function readDownloadChunk(channel, connection) {
    try {
      return await channel.read(READ_CHUNK);
    } catch (error) {
      if ((await connection.closed())?.reason !== protocol().BULK_CLOSE_CHANGED.reason) throw error;
      return CHANGED;
    }
  }

  /**
   * Downloads a file into `final`, resuming a partial download, and checks its digest. A file
   * already there was checked when it arrived.
   */
  async function download(server, headerValue, final, sha256) {
    if (await checkedCopy(final, sha256)) return null;
    const header = protocol().bulkHeaderSchema.parse(headerValue);
    if (header.kind !== 'download') throw hostError('invalid', 'Invalid download header');
    await fs.mkdir(path.dirname(final), { recursive: true, mode: 0o700 });
    const partial = `${final}.part`;
    const offset = (await lstatOrNull(partial))?.size ?? 0;
    const { channel, connection } = await streamOn(server);
    await channel.write(Buffer.from(JSON.stringify({ transferId: header.transferId, kind: 'download', offset }) + '\n'));
    const handle = await fs.open(partial, offset === 0 ? 'w' : 'a', 0o600);
    let changed = false;
    try {
      for (;;) {
        const chunk = await readDownloadChunk(channel, connection);
        if (chunk === CHANGED) {
          changed = true;
          break;
        }
        if (chunk === null) break;
        await handle.writeFile(chunk);
      }
      if (!changed) await handle.sync();
    } finally {
      await handle.close();
    }
    if (changed) {
      // What arrived belongs to no version of the file: none of it is resumed from.
      await fs.rm(partial);
      throw hostError('changed', 'The file changed on the server after it was offered');
    }
    if (await digestFile(partial) !== sha256) {
      await fs.rm(partial);
      throw hostError('digestMismatch', 'The downloaded file does not match its digest');
    }
    await fs.rename(partial, final);
    return null;
  }

  /** Copies on their way into a conversation's folder, by their path. */
  const keeping = new Map();

  /** Where a conversation of this computer keeps the file of a request, and its digest. */
  function keptCopy({ localConversationId, name, sha256 }) {
    const digest = sha256Of(sha256);
    if (typeof name !== 'string' || name.includes('/')) throw hostError('invalid', 'Invalid file name');
    return { digest, kept: path.join(appDataDir, 'conversations', conversationFolder(localConversationId), 'outputs', 'cloud', digest, relativePath(name)) };
  }

  /**
   * The path of a result file's copy in the folder of the conversation `localConversationId` of
   * this computer, which goes when the conversation is deleted. Without a `header` only a copy
   * already there is answered, else null; with one it is downloaded. Two requests for one copy
   * share one download.
   */
  async function keepFile(server, request) {
    const { kept, digest } = keptCopy(request);
    const underWay = keeping.get(kept);
    if (underWay) await underWay;
    else if (request.header === undefined) return (await checkedCopy(kept, digest)) ? kept : null;
    else {
      const work = overBulk(() => download(server, request.header, kept, digest));
      keeping.set(kept, work);
      try {
        await work;
      } finally {
        keeping.delete(kept);
      }
    }
    return kept;
  }

  /**
   * Adds one part of a message's file to its copy, kept where `keepFile` keeps a result. The parts
   * come in order from offset 0. Answers the path once all of the file is there and has its digest.
   */
  async function keepPart(request) {
    const { kept, digest } = keptCopy(request);
    return addPart(kept, digest, request);
  }

  /**
   * Adds one part of a saved result of a conversation that moves to this computer, as `keepPart`
   * does, in the `results` folder of the conversation. Without `data` it answers the path of a
   * file that is there already with that digest, else null.
   */
  async function keepResult(request) {
    const { isSavedResultName } = require('../../src/core/cloud/attachments.ts');
    const { localConversationId, name, sha256 } = request;
    const digest = sha256Of(sha256);
    if (typeof name !== 'string' || !isSavedResultName(name)) throw hostError('invalid', 'Invalid saved result');
    const kept = path.join(appDataDir, 'conversations', conversationFolder(localConversationId), 'results', name);
    if (request.data !== undefined) return addPart(kept, digest, request);
    return (await checkedCopy(kept, digest)) ? kept : null;
  }

  /**
   * Gives the conversation `to` of this computer the saved results and the output files of `from`,
   * and answers both folders. With `keep`, a file `to` has already stays as it is.
   */
  async function copyConversationFiles(request) {
    const [from, to] = [request.from, request.to].map(id => path.join(appDataDir, 'conversations', conversationFolder(id)));
    if (from === to) throw hostError('invalid', 'A conversation is no copy of itself');
    for (const name of ['results', 'outputs']) {
      const source = path.join(from, name);
      if (await lstatOrNull(source)) {
        await fs.cp(source, path.join(to, name), {
          recursive: true, verbatimSymlinks: true, force: request.keep !== true, mode: constants.COPYFILE_FICLONE,
        });
      }
    }
    return { from, to };
  }

  async function addPart(kept, digest, request) {
    const { offset, size } = request;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(size) || typeof request.data !== 'string') throw hostError('invalid', 'Invalid file part');
    const data = Buffer.from(request.data, 'base64');
    const end = offset + data.length;
    if (end > size) throw hostError('invalid', 'The file part goes past the end of the file');
    const partial = `${kept}.parts`;
    await fs.mkdir(path.dirname(kept), { recursive: true, mode: 0o700 });
    if (offset > 0 && (await lstatOrNull(partial))?.size !== offset) throw hostError('invalid', 'The file part does not follow the one before it');
    await fs.writeFile(partial, data, { flag: offset === 0 ? 'w' : 'a', mode: 0o600, flush: end === size });
    if (end < size) return null;
    if (await digestFile(partial) !== digest) {
      await fs.rm(partial);
      throw hostError('digestMismatch', 'The downloaded file does not match its digest');
    }
    await fs.rename(partial, kept);
    return kept;
  }

  /** Files the person picked to add to a cloud folder, by the token `cloudFolder.describe` gave. */
  const pickedFiles = new Map();

  /** Reads one file the person picked; what a folder scan leaves out (§11.1) is refused. */
  async function describeFile(request) {
    const name = path.basename(absoluteFolder(request.path)).normalize('NFC');
    const { handle, stat, real, relative } = await openSource(request.path, name);
    try {
      const { sha256, size, head, chunks } = await digestHandle(handle);
      assertSourcePath(real, stat);
      assertSourceAllowed(relative, name, stat, head);
      if (BigInt(size) !== stat.size) throw hostError('sourceChanged', `${name} changed while it was read`);
      const file = {
        name, size, sha256,
        mtime: Number(stat.mtimeMs), executable: platform !== 'win32' && (stat.mode & 0o111n) !== 0n,
      };
      const token = randomUUID();
      pickedFiles.set(token, { ...file, chunks, real, dev: stat.dev, ino: stat.ino });
      return { token, ...file };
    } finally {
      await handle.close();
    }
  }

  /** Sends a picked file whole to the offer `cloudFolders.files.put` made; the file is the one it was when picked. */
  async function sendFile(server, request) {
    const picked = pickedFiles.get(request.token);
    if (!picked) throw hostError('invalid', 'Unknown picked file');
    const header = protocol().bulkHeaderSchema.parse(request.header);
    if (header.kind !== 'upload') throw hostError('invalid', 'Invalid upload header');
    const checked = await fs.lstat(picked.real, { bigint: true });
    if (!checked.isFile() || checked.dev !== picked.dev || checked.ino !== picked.ino) throw hostError('sourceChanged', `${picked.name} changed after it was read`);
    assertUploadLinkCount(checked);
    const handle = await fs.open(picked.real, OPEN_SOURCE);
    try {
      const stat = await verifyOpenedSource(picked.real, handle, picked);
      if (header.offset > picked.size) throw hostError('sourceChanged', `${picked.name} changed after it was read`);
      const relative = picked.real.split(path.sep).filter(Boolean).join('/');
      const { KEY_HEAD_BYTES, needsKeyHead } = exclusions();
      const keyFile = needsKeyHead(relative) || needsKeyHead(picked.name);
      if (!keyFile) {
        assertSourceAllowed(relative, picked.name, stat);
      } else if (picked.size === 0) {
        assertSourceAllowed(relative, picked.name, stat, Buffer.alloc(0));
      }

      async function readVerifiedChunk(chunkIndex) {
        const chunkStart = chunkIndex * CHUNK_BYTES;
        const length = Math.min(CHUNK_BYTES, picked.size - chunkStart);
        const bytes = Buffer.alloc(length);
        let filled = 0;
        while (filled < length) {
          const { bytesRead } = await handle.read(bytes, filled, length - filled, chunkStart + filled);
          if (bytesRead === 0) throw hostError('sourceChanged', `${picked.name} changed after it was read`);
          filled += bytesRead;
        }
        if (chunkIndex === 0 && keyFile) {
          assertSourceAllowed(relative, picked.name, stat, bytes.subarray(0, Math.min(KEY_HEAD_BYTES, bytes.length)));
        }
        if (createHash('sha256').update(bytes).digest('hex') !== picked.chunks[chunkIndex]) {
          throw hostError('sourceChanged', `${picked.name} changed after it was read`);
        }
        return bytes;
      }

      let startChunk = 0;
      let firstToSend = null;
      if (picked.size > 0) {
        const chunk0 = await readVerifiedChunk(0);
        if (header.offset < picked.size) {
          startChunk = Math.floor(header.offset / CHUNK_BYTES);
          firstToSend = startChunk === 0 ? chunk0 : await readVerifiedChunk(startChunk);
        }
      }
      assertSourcePath(picked.real, stat);
      const channel = await stream(server);
      await channel.write(Buffer.from(JSON.stringify({ transferId: header.transferId, kind: 'upload', offset: header.offset }) + '\n'));
      async function writeSlice(bytes, start) {
        assertSourcePath(picked.real, stat);
        for (let pos = start; pos < bytes.length; pos += READ_CHUNK) {
          await channel.write(bytes.subarray(pos, Math.min(pos + READ_CHUNK, bytes.length)));
        }
      }
      if (firstToSend !== null) {
        await writeSlice(firstToSend, header.offset - startChunk * CHUNK_BYTES);
        for (let chunkIndex = startChunk + 1; chunkIndex < picked.chunks.length; chunkIndex++) {
          const bytes = await readVerifiedChunk(chunkIndex);
          await writeSlice(bytes, 0);
        }
      }
      await channel.finish();
      return readAck(channel);
    } finally {
      await handle.close();
    }
  }

  /** The permissions a new file gets; Windows keeps the folder's own rules. */
  function newFileMode(executable) {
    if (platform === 'win32') return undefined;
    return executable ? 0o755 : 0o644;
  }

  async function asideNameFree(directory, name) {
    const wanted = name.normalize('NFC');
    return !(await fs.readdir(directory)).some((entry) => entry.normalize('NFC') === wanted);
  }

  /**
   * The folder a write-back of `request.conversationId` may change: the one this computer sent
   * the task from (`upload.created`) or the one the person picked (`writeBack.chooseFolder`).
   * The renderer's `root` only has to name it. Null when it is not that folder, or when the
   * folder is gone, has become a link or is another folder under the same name.
   */
  function chosenRoot(server, request) {
    const root = absoluteFolder(request.root);
    const chosen = records.folder(server.serverId, conversationFolder(request.conversationId));
    if (chosen?.root !== root) return null;
    if (request.rootIdentity !== undefined && !sameFolderIdentity(chosen, request.rootIdentity)) return null;
    return sameFolderIdentity(folderIdentity(root), chosen) ? chosen : null;
  }

  function writeBackRoot(server, request) {
    const chosen = chosenRoot(server, request);
    if (chosen === null) throw hostError(request.rootIdentity === undefined ? 'invalid' : 'folderChanged', 'The folder was not chosen on this computer for this task');
    return chosen.root;
  }

  /** A folder the person picked in 「选择存放位置」 for saving single files. */
  async function saveFolder(folder) {
    const root = absoluteFolder(folder);
    if (!saveFolders.has(root) || !(await lstatOrNull(root))?.isDirectory()) throw hostError('invalid', 'The folder was not chosen on this computer');
    return root;
  }

  /**
   * Keeps what `absolute` holds in the write-back's turn before the change that gives it `after`,
   * so the change can be undone at any size (`writeBackCopies.cjs`). False when it no longer
   * holds `expected`. A single file saved outside a task (`turn` null) is no change to undo.
   */
  function keepBefore(turn, root, absolute, after, expected, source) {
    if (turn === null) return Promise.resolve(true);
    return copies.keep({ ...turn, root, absolute, after, expected, ...(source === undefined ? {} : { source }) });
  }

  /** The change registered for `absolute` did not happen. */
  async function dropKept(turn, absolute) {
    if (turn !== null) await copies.drop({ ...turn, absolute });
  }

  /**
   * The folder the person picks in the system dialog titled `title` (the window's words for the
   * action, such as 「选择存放位置」), or null when they cancel.
   */
  async function pickFolder(title) {
    if (typeof title !== 'string' || title.trim() === '' || title.length > MAX_DIALOG_TITLE) throw hostError('invalid', 'Invalid dialog title');
    const picked = await chooseFolder(title);
    return picked === null ? null : absoluteFolder(picked);
  }

  /**
   * Puts a downloaded file in the computer's folder. `create` writes a name that is free,
   * `replace` a file still holding `expectedSha256`, `aside` the first free 「（云端）」 name.
   * `placed: false` tells that the folder changed meanwhile; nothing was written. Within a
   * write-back's `turn`, what the name holds is kept first, so the change can be undone.
   */
  async function place(root, request, staged, turn) {
    const relative = relativePath(request.path);
    const digest = sha256Of(request.sha256);
    const size = (await fs.lstat(staged)).size;
    const directory = await parentInside(root, relative, true);
    const name = (await diskName(directory, path.basename(relative))) ?? path.basename(relative);
    const created = { kind: 'file', sha256: digest, mode: newFileMode(request.executable === true) ?? 0o644 };
    if (request.how === 'create' || request.how === 'replace') {
      const absolute = path.join(directory, name);
      const selection = await publisher.select(directory, name, staged);
      try {
        if (request.how === 'create') {
          if (selection.exists || !(await keepBefore(turn, root, absolute, created, ABSENT))) return { placed: false };
          await selection.write({ size, replace: false, mode: newFileMode(request.executable === true) });
          return { placed: true, path: relative };
        }
        if (!selection.exists) return { placed: false };
        // Read after the selection: the helper refuses the rename if the file changes from here on.
        const current = await inspectFile(root, relative);
        const expected = sha256Of(request.expectedSha256);
        if (current.kind !== 'file' || current.sha256 !== expected) return { placed: false };
        const replaced = { kind: 'file', sha256: digest, mode: current.mode };
        if (!(await keepBefore(turn, root, absolute, replaced, { kind: 'file', sha256: expected }))) return { placed: false };
        await selection.write({ size, replace: true, mode: platform === 'win32' ? undefined : current.mode });
        return { placed: true, path: relative };
      } finally {
        await selection.release();
      }
    }
    if (request.how !== 'aside') throw hostError('invalid', 'Invalid placement');
    for (let attempt = 1; attempt <= MAX_ASIDE_NAMES; attempt++) {
      const candidate = asideRelative(relative, attempt);
      if (!(await asideNameFree(directory, path.basename(candidate)))) {
        // A copy of this very version is already beside it (an earlier write-back).
        const existing = await inspectFile(root, candidate);
        if (existing.kind === 'file' && existing.sha256 === digest) return { placed: true, path: candidate };
        continue;
      }
      const selection = await publisher.select(directory, path.basename(candidate), staged);
      try {
        // A copy beside the file is registered before it is written, so undoing deletes it.
        if (selection.exists || !(await keepBefore(turn, root, path.join(directory, path.basename(candidate)), created, ABSENT))) continue;
        await selection.write({ size, replace: false, mode: newFileMode(request.executable === true) });
        return { placed: true, path: candidate };
      } finally {
        await selection.release();
      }
    }
    throw hostError('blocked', 'No free name for the cloud copy');
  }

  /**
   * The link counterpart of `place`; a link never overwrites a name either. A link that would
   * lead through a link of this folder (one made here since the upload) is left in the cloud:
   * `{ placed: false, left: 'linkThroughLink' }`, and the other results are still written.
   */
  async function placeLink(root, request, turn) {
    const relative = relativePath(request.path);
    const target = request.linkTarget;
    if (typeof target !== 'string' || !linkStaysInFolder(relative, target)) throw hostError('invalid', 'The link leaves the folder');
    const directory = await parentInside(root, relative, true);
    if (await linkPassesThroughLink(directory, target)) return { placed: false, left: 'linkThroughLink' };
    const name = (await diskName(directory, path.basename(relative))) ?? path.basename(relative);
    const link = { kind: 'symlink', linkTarget: target, sha256: linkDigest(target) };
    const create = async (candidate) => {
      const absolute = path.join(directory, candidate);
      if (!(await keepBefore(turn, root, absolute, link, ABSENT))) return false;
      const made = await fs.symlink(target, absolute).then(() => true, (error) => {
        if (error.code === 'EEXIST') return false;
        throw error;
      });
      if (!made) await dropKept(turn, absolute);
      return made;
    };
    if (request.how === 'create') return (await create(name)) ? { placed: true, path: relative } : { placed: false };
    if (request.how === 'replace') {
      const current = await inspectFile(root, relative);
      const expected = sha256Of(request.expectedSha256);
      if (current.kind !== 'symlink' || current.sha256 !== expected) return { placed: false };
      if (!(await keepBefore(turn, root, path.join(directory, name), link, { kind: 'symlink', sha256: expected }))) return { placed: false };
      const temporary = `.abu-cloud-link.${randomUUID()}`;
      await fs.symlink(target, path.join(directory, temporary));
      await fs.rename(path.join(directory, temporary), path.join(directory, name));
      return { placed: true, path: relative };
    }
    if (request.how !== 'aside') throw hostError('invalid', 'Invalid placement');
    for (let attempt = 1; attempt <= MAX_ASIDE_NAMES; attempt++) {
      const candidate = asideRelative(relative, attempt);
      if (!(await asideNameFree(directory, path.basename(candidate)))) {
        const existing = await inspectFile(root, candidate);
        if (existing.kind === 'symlink' && existing.linkTarget === target) return { placed: true, path: candidate };
        continue;
      }
      if (await create(path.basename(candidate))) return { placed: true, path: candidate };
    }
    throw hostError('blocked', 'No free name for the cloud copy');
  }

  /**
   * Deletes a file or link the cloud task deleted, while it still holds `expectedSha256`. What
   * it holds is first kept in the write-back's turn, so the delete can be undone; when that
   * fails the failure is the answer and the entry stays where it is. The entry is then moved to
   * a hidden name beside it, recorded before the move (`addRemoval`), and checked there, so a
   * version the person saves meanwhile lands under the free name and is never the one deleted;
   * an entry that differs goes back where it was and its kept copy is dropped.
   */
  async function remove(root, request, turn) {
    const expected = sha256Of(request.expectedSha256);
    const rootIdentity = request.rootIdentity ?? folderIdentity(root);
    if (rootIdentity === null) throw hostError('folderChanged', 'The write-back folder changed');
    const absolute = await existingPath(root, relativePath(request.path));
    if (absolute === null) return { removed: true };
    const current = await inspectEntry(absolute);
    if (current.kind !== 'file' && current.kind !== 'symlink') return { removed: current.kind === 'absent' };
    if (current.sha256 !== expected) return { removed: false };
    const parent = path.dirname(absolute);
    const parentIdentity = folderIdentity(parent);
    if (parentIdentity === null) throw hostError('folderChanged', 'The write-back folder changed');
    const register = await copies.prepareRemoval({ ...turn, root, absolute, expected: { kind: current.kind, sha256: expected } });
    if (register === null) return { removed: false };
    if (!sameFolderIdentity(folderIdentity(root), rootIdentity) || !sameFolderIdentity(folderIdentity(parent), parentIdentity)) {
      throw hostError('folderChanged', 'The write-back folder changed');
    }
    const hidden = path.join(parent, `.abu-cloud-remove.${randomUUID()}`);
    const removal = { ...turn, hidden, original: absolute, root, rootIdentity, parentIdentity };
    records.addRemoval(removal);
    const moved = await fs.rename(absolute, hidden).then(() => true, (error) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    });
    if (!moved) {
      await dropKept(turn, absolute);
      records.forgetRemoval(hidden);
      return { removed: true };
    }
    const entry = await inspectEntry(hidden);
    if (entry.kind === current.kind && entry.sha256 === expected) {
      await register();
      await fs.unlink(hidden);
      records.forgetRemoval(hidden);
      return { removed: true };
    }
    await recoverRemoval(removal);
    return { removed: false };
  }

  /**
   * Restores interrupted deletes when the parent is available: the hidden entry is put back under
   * its name, and the hidden name is deleted once the name holds the same content. If the name
   * holds something else, the new entry keeps its name and the hidden entry goes into the turn backup.
   */
  async function recoverRemoval({ hidden, original, root, rootIdentity, parentIdentity, conversationId, loopId }) {
    if (!sameFolderIdentity(folderIdentity(root), rootIdentity) || !sameFolderIdentity(folderIdentity(path.dirname(original)), parentIdentity)) return;
    const entry = await inspectEntry(hidden);
    if (entry.kind === 'absent') {
      records.forgetRemoval(hidden);
      return;
    }
    const turn = { conversationId, loopId };
    let current = await inspectEntry(original);
    if (current.kind === 'absent' && (await putBack(hidden, original, entry)) === 'placed') current = await inspectEntry(original);
    // Restored when the original name holds what the hidden one does, whichever step put it there.
    if (sameContent(current, entry)) await dropKept(turn, original);
    else if (!(await keepBefore(turn, root, original, ABSENT, entry, hidden))) return;
    await fs.unlink(hidden);
    records.forgetRemoval(hidden);
  }

  /** Whether two inspected entries hold the same: a file's digest, a link's target. */
  function sameContent(current, entry) {
    if (current.kind !== entry.kind) return false;
    if (entry.kind === 'symlink') return current.linkTarget === entry.linkTarget;
    return entry.kind === 'file' && current.sha256 === entry.sha256;
  }

  // Recovery and deletion share a queue so recovery only sees interrupted moves.
  let removalTail = Promise.resolve();
  function withRemovals(work) {
    const run = removalTail.then(work);
    removalTail = run.then(() => {}, () => {});
    return run;
  }

  /**
   * Recreates the original name without replacing an entry saved there in the meantime
   * (`placeCopy`): a file is published by the native helper, which copies every byte of the
   * hidden file under a staging name and renames it to a free name only; a link is made again
   * with its target. No hard link is made, which would follow a link on macOS and which some
   * volumes (exFAT) do not have.
   */
  async function putBack(hidden, absolute, entry) {
    if (entry.kind !== 'file' && entry.kind !== 'symlink') return 'differs';
    const content = entry.kind === 'symlink' ? { ...entry, linkTarget: await fs.readlink(hidden) } : { ...entry, source: hidden };
    return placeCopy(absolute, content, { publisher });
  }

  /**
   * Puts back what interrupted deletes left under hidden names and deletes the temporary names
   * the app left in the person's folders when it stopped.
   */
  function recoverLeftovers() {
    return withRemovals(async () => {
      for (const removal of records.removals()) await recoverRemoval(removal);
      await copies.recover();
    });
  }

  const attachmentRoot = copiesOfAttachments.root;

  /**
   * Opens a file of this computer that is sent to the cloud by itself (an attachment, a file added
   * to a cloud folder) and holds it. A link among the folders of the path is followed, and the
   * rules of §11.1 judge the place it leads to (`realpath`) with every folder name on the way, and
   * judge `sentAs`, the name it is sent under, as well: a sensitive file is refused (`excluded`)
   * whatever the window calls it. The file itself may not be a link; it is opened without
   * following one (`O_NOFOLLOW`, which Windows lacks: there the check before opening refuses a
   * link) and must still be the regular file that was checked.
   */
  async function openSource(source, sentAs) {
    const absolute = absoluteFolder(source);
    const named = path.join(await fs.realpath(path.dirname(absolute)), path.basename(absolute));
    const checked = await fs.lstat(named, { bigint: true });
    if (!checked.isFile()) throw hostError('invalid', 'Only a file can be sent to the cloud');
    if (checked.nlink > 1n) throw hostError('excluded', 'This file is never sent to the cloud');
    // The disk may find the file under another spelling of its name (APFS folds ſ to s); the
    // rules judge the name the disk keeps.
    const real = await fs.realpath(named);
    const handle = await fs.open(real, OPEN_SOURCE);
    try {
      const stat = await verifyOpenedSource(real, handle, checked);
      const relative = real.split(path.sep).filter(Boolean).join('/');
      const { isExcludedFromUpload, needsKeyHead } = exclusions();
      if ((!needsKeyHead(relative) && isExcludedFromUpload(relative, { kind: 'file' }))
        || (!needsKeyHead(sentAs) && isExcludedFromUpload(sentAs, { kind: 'file' }))) {
        throw hostError('excluded', 'This file is never sent to the cloud');
      }
      return { handle, stat, real, relative, sentAs };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  /** Copies an opened attachment into `target`, checking the leading bytes and exact length read. */
  async function copyAttachment({ handle, stat, real, relative, sentAs }, target) {
    const { KEY_HEAD_BYTES } = exclusions();
    const copy = await fs.open(target, 'wx', 0o600);
    try {
      // Other attachments may have been opened or copied since this one was selected.
      await verifyOpenedSource(real, handle, stat);
      const buffer = Buffer.alloc(READ_CHUNK);
      const head = Buffer.alloc(KEY_HEAD_BYTES);
      let headLength = 0;
      let headChecked = false;
      let position = 0;
      for (;;) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
        if (bytesRead === 0) break;
        if (headLength < KEY_HEAD_BYTES) {
          const take = Math.min(KEY_HEAD_BYTES - headLength, bytesRead);
          buffer.copy(head, headLength, 0, take);
          headLength += take;
          if (headLength === KEY_HEAD_BYTES) {
            assertSourceAllowed(relative, sentAs, stat, head);
            headChecked = true;
          }
        }
        // A write may take part of the chunk; the rest is written until none is left.
        for (let written = 0; written < bytesRead;) {
          const { bytesWritten } = await copy.write(buffer, written, bytesRead - written);
          if (bytesWritten <= 0) throw hostError('writeFailed', 'Attachment copy made no progress');
          written += bytesWritten;
        }
        position += bytesRead;
      }
      assertSourcePath(real, stat);
      if (!headChecked) assertSourceAllowed(relative, sentAs, stat, head.subarray(0, headLength));
      if (BigInt(position) !== stat.size) throw hostError('sourceChanged', `${sentAs} changed while it was read`);
      await copy.chmod(Number(stat.mode & 0o700n));
      await copy.utimes(stat.atime, stat.mtime);
    } finally {
      await copy.close();
    }
  }

  /**
   * Copies the attachments of an upload under `.abu-attachments/` of a folder of its own and
   * scans that folder, so a file changed after sending does not stop the upload from resuming.
   * Every attachment is opened and checked (`openSource`) before anything is copied. Two
   * names some computer holds as one file (`portablePathKey`) are refused, and so is a name the
   * scan leaves out without listing it (the app's temporary names).
   */
  async function stageAttachments(clientRequestId, groups) {
    const { attachmentFolder, isAttachmentName } = require('../../src/core/cloud/attachments.ts');
    const { portablePathKey } = protocol();
    const root = attachmentRoot(clientRequestId);
    const opened = [];
    try {
      for (const { group, attachments } of groups) {
        if (group !== undefined && !isAttachmentName(group)) throw hostError('invalid', 'Invalid attachment group');
        const folder = path.join(root, attachmentFolder(group));
        await fs.mkdir(folder, { recursive: true, mode: 0o700 });
        const names = new Set();
        for (const attachment of attachments) {
          const name = attachment?.name;
          if (typeof name !== 'string' || !isAttachmentName(name) || names.has(portablePathKey(name))) throw hostError('invalid', 'Invalid attachment name');
          names.add(portablePathKey(name));
          opened.push({ target: path.join(folder, name), file: await openSource(attachment.source, name) });
        }
      }
      for (const { target, file } of opened) await copyAttachment(file, target);
      const scanned = await scanRoot(root);
      if (scanned.excluded.length > 0) throw hostError('excluded', 'This file is never sent to the cloud');
      if (scanned.files.length !== opened.length) throw hostError('invalid', 'Invalid attachment name');
      return scanned;
    } finally {
      for (const { file } of opened) await file.handle.close();
    }
  }

  /**
   * Reads what an upload sends, the folder `root` and copies of the attachments under the name `copies`,
   * and gives it to `save`, which writes the record. The attachments of each of `groups` have a folder
   * of their own. A failure leaves no copy behind.
   */
  function prepareFiles({ copies: name, root, groups }, save) {
    return copiesOfAttachments.holding(name, async () => {
      const scanned = root === null ? null : await scanRoot(root);
      if (groups.every(({ attachments }) => attachments.length === 0)) return save(scanned, undefined);
      await fs.mkdir(copiesOfAttachments.home, { recursive: true, mode: 0o700 });
      // Fails when a request of this id has its copies there: they stay as they are.
      await fs.mkdir(attachmentRoot(name), { mode: 0o700 });
      try {
        const staged = await stageAttachments(name, groups);
        if (scanned) refuseTakenNames(scanned, staged);
        return save(scanned, staged);
      } catch (error) {
        const [cleanup] = await Promise.allSettled([fs.rm(attachmentRoot(name), { recursive: true, force: true })]);
        if (cleanup.status === 'rejected') {
          throw new AggregateError([error, cleanup.reason], 'Upload preparation and attachment cleanup failed');
        }
        throw error;
      }
    });
  }

  /** Another spelling of an attachment's place counts as taken: some computer holds the two as one file. */
  function refuseTakenNames(scanned, staged) {
    const { portablePathKey } = protocol();
    const taken = new Set(scanned.files.map((file) => portablePathKey(file.path)));
    if (staged.files.some((file) => taken.has(portablePathKey(file.path)))) {
      throw hostError('invalid', 'The folder already holds a file where an attachment goes');
    }
  }

  const textDigest = (text) => createHash('sha256').update(text).digest('hex');
  /** The files of one message by their names, in the order both sides take their digest in. */
  const byName = (files) => files.map((file) => ({ ...file, name: file.path.split('/').pop() })).sort((a, b) => (a.name < b.name ? -1 : 1));

  /** What the files say about the record of a new task: where its attachments go, and the rest of its request. */
  function newTask(server, { params }, root, attachments) {
    const { firstMessageFiles } = require('../../src/core/cloud/attachments.ts');
    const { cloudTaskRequestSchema, uploadScans } = schemas();
    const { attachmentsDigestSource, manifestDigestSource } = protocol();
    const place = params.workspace.kind;
    const sends = root !== null || attachments.length > 0;
    if (place === 'upload' ? !sends : root !== null || (place === 'empty' && sends)) {
      throw hostError('invalid', 'The files do not go with the folder of the task');
    }
    const { message, permissionMode, model, goal, teamId, messageId } = params;
    return {
      messageId, sends, upload: place === 'upload' ? { key: randomUUID() } : {},
      group: place === 'cloudFolder' ? messageId : undefined,
      task: () => cloudTaskRequestSchema.parse({ message, permissionMode, model, ...(goal && { goal }), ...(teamId !== undefined && { teamId }) }),
      complete(scan, staged) {
        const files = uploadScans({ scan, attachments: staged }).flatMap((part) => part.files);
        const own = place === 'upload' ? firstMessageFiles(files) : byName(files);
        return {
          ...params, attachmentsDigest: textDigest(attachmentsDigestSource(own)),
          origin: { deviceId: server.deviceId, ...(scan && { path: scan.root }) },
          ...(place === 'upload' && { workspace: { kind: 'upload', manifestDigest: textDigest(manifestDigestSource(files)) } }),
        };
      },
    };
  }

  /** The same for a later message of a conversation, whose files go into a folder of that message. */
  function laterMessage({ kind, method, params }, root, attachments) {
    const { attachmentFolder } = require('../../src/core/cloud/attachments.ts');
    const { inputDigestSource } = protocol();
    if (root !== null || (kind === 'setGoal' && attachments.length > 0)) throw hostError('invalid', 'The message takes no such files');
    const { record } = params;
    const group = record.messageId;
    const again = method === 'tasks.rerun';
    return {
      messageId: group, sends: attachments.length > 0, upload: { key: randomUUID() }, group,
      complete(_scan, staged) {
        const sent = byName(staged?.files ?? []).map(({ name, size, sha256 }) => ({ name, size, sha256 }));
        // Without files of this computer, the message that runs again names those the server has.
        const files = again && sent.length === 0 ? record.attachments ?? [] : sent;
        const place = ({ name }) => `${attachmentFolder(group)}/${name}`;
        return {
          ...params, record: { ...record, attachments: files, digest: textDigest(inputDigestSource(record.body.content, files)) },
          ...(sent.length > 0 && { attachments: sent.map(file => again ? { path: place(file), name: file.name } : place(file)) }),
        };
      },
    };
  }

  /**
   * Opens the record of a message of the person (`operations.cjs`) together with what it sends. The
   * request comes from the window without what only the files tell: their digests and their places.
   * `then` are records opened in the same step, and `replaces` names the offer the message goes out for.
   */
  async function prepareTask(server, request) {
    const { operationRequests } = require('../../src/core/cloud/operations.ts');
    const { uploadRecordSchema } = schemas();
    const { operation, then = [], root: named, attachments, replaces } = request;
    const { opId } = operationRequests['operations.get'].parse({ opId: operation?.opId });
    const { line, kind } = operation;
    if (!['createTask', 'followUp', 'setGoal'].includes(kind)) throw hostError('invalid', 'The record brings no message');
    if (line?.serverId !== server.serverId || line.deviceId !== server.deviceId) {
      throw hostError('invalid', 'The task belongs to another pairing');
    }
    if (!Array.isArray(attachments)) throw hostError('invalid', 'Invalid attachments');
    const root = named === null ? null : absoluteFolder(named);
    const message = kind === 'createTask' ? newTask(server, operation, root, attachments) : laterMessage(operation, root, attachments);
    const { sends, upload, group } = message;
    return prepareFiles({ copies: opId, root, groups: [{ group, attachments }] }, (scan, staged) => {
      const params = message.complete(scan, staged);
      return records.operations.openWithFiles([{ ...operation, params, ...(sends && { upload }) }, ...then], sends ? uploadRecordSchema.parse({
        kind: 'upload', clientRequestId: upload.key ?? opId, opId, serverId: server.serverId, scan,
        ...(staged && { attachments: staged }), ...(message.task && { task: message.task() }),
        messageId: message.messageId, commitRequestId: randomUUID(), createRequestId: params.clientRequestId,
        putRequestIds: {}, uploadId: null, confirmed: [], state: 'uploading',
      }) : undefined, replaces);
    });
  }

  /** The files of the saved results `names` of a conversation of this computer that are still here. */
  async function savedResults(localConversationId, names) {
    const { isSavedResultName } = require('../../src/core/cloud/attachments.ts');
    if (!Array.isArray(names) || !names.every(name => typeof name === 'string' && isSavedResultName(name))) throw hostError('invalid', 'Invalid saved results');
    const id = conversationFolder(localConversationId);
    const found = [];
    for (const name of names) {
      // Conversations of earlier versions keep their results under `sessions`.
      for (const home of ['conversations', 'sessions']) {
        const source = path.join(appDataDir, home, id, 'results', name);
        if (!(await lstatOrNull(source))?.isFile()) continue;
        found.push({ name, source });
        break;
      }
    }
    return found;
  }

  /**
   * Opens the record of a move to the cloud together with what it uploads: the folder `root` of the
   * conversation, the files of the messages `messageIds` that wait in it, each checked against the
   * record of its message, and the saved results `resultNames` its records refer to.
   */
  async function prepareMove(server, request) {
    const { operationRequests } = require('../../src/core/cloud/operations.ts');
    const { attachmentFolder, SAVED_RESULTS_GROUP } = require('../../src/core/cloud/attachments.ts');
    const { uploadRecordSchema } = schemas();
    const { operations: [operation] } = operationRequests['operations.open'].parse({ operations: [request.operation] });
    const { opId, line, kind, params, handOver } = operation;
    if (kind !== 'toCloud') throw hostError('invalid', 'The record moves no conversation to the cloud');
    if (line.serverId !== server.serverId || line.deviceId !== server.deviceId) {
      throw hostError('invalid', 'The move belongs to another pairing');
    }
    if (!Array.isArray(request.messageIds)) throw hostError('invalid', 'Invalid messages');
    const root = request.root === null ? null : absoluteFolder(request.root);
    const messages = records.waitingInputs({ ...operation, subject: conversationFolder(params.conversationId) }, request.messageIds)
      .filter(({ record }) => record.attachments.length > 0);
    const groups = messages.map(({ record, files }) => ({
      group: record.messageId,
      attachments: record.attachments.map(({ name }) => {
        if (!Object.hasOwn(files, name)) throw hostError('notFound', 'A file of a waiting message is not on this computer');
        return { name, source: files[name] };
      }),
    }));
    groups.push({ group: SAVED_RESULTS_GROUP, attachments: await savedResults(handOver.localId, request.resultNames) });
    return prepareFiles({ copies: opId, root, groups }, (scan, staged) => {
      const copied = new Map((staged?.files ?? []).map(file => [file.path, file]));
      for (const { record } of messages) {
        for (const { name, size, sha256 } of record.attachments) {
          const copy = copied.get(`${attachmentFolder(record.messageId)}/${name}`);
          if (copy?.size !== size || copy.sha256 !== sha256.toLowerCase()) throw hostError('sourceChanged', `${name} changed after it was sent`);
        }
      }
      if (scan === null && !staged) return records.operations.openWithFiles([operation]);
      const upload = { key: randomUUID() };
      return records.operations.openWithFiles([{ ...operation, upload }], uploadRecordSchema.parse({
        kind: 'upload', clientRequestId: upload.key, opId, serverId: server.serverId, scan, ...(staged && { attachments: staged }),
        commitRequestId: randomUUID(), createRequestId: params.clientRequestId,
        putRequestIds: {}, uploadId: null, confirmed: [], state: 'uploading',
      }));
    });
  }

  /** Scans a folder in the worker thread, telling the window its progress (`cloud-scan-progress`). */
  function scanRoot(root) {
    return scan(root, { platform, onProgress: (progress) => onScanProgress({ root, ...progress }) });
  }

  /**
   * The folders and files of `action` that come from the renderer: those it names, and the folder
   * an upload it prepared registers for write-back.
   */
  function rendererPaths(action, request, server) {
    switch (action) {
      case 'upload.scan': return [request.root];
      // The files of its messages are the ones the records of this computer name.
      case 'upload.prepareMove': return request.root === null ? [] : [request.root];
      case 'upload.prepareTask':
      case 'upload.prepare': return [
        ...(request.root === null ? [] : [request.root]),
        ...(Array.isArray(request.attachments) ? request.attachments.map((attachment) => attachment?.source) : []),
      ];
      case 'file.describe': return [request.path];
      case 'upload.created':
      case 'upload.renew': {
        const { scan } = uploadRecord(server, request.clientRequestId);
        return scan === null ? [] : [scan.root];
      }
      default: return [];
    }
  }

  async function dispatch(action, request, server) {
    // What the renderer names stays within its own file access or what the person picked in an
    // open dialog, which both keep out the main process's private folders (`fsHost.assertAllowed`).
    const named = rendererPaths(action, request, server);
    const pickedLocations = named.length === 0 ? [] : picked.list();
    for (const item of named) assertAllowed(absoluteFolder(item), { picked: pickedLocations });
    if (action.startsWith('writeBack.')) await recoverLeftovers();
    switch (action) {
      // The preview before sending: what would be sent, with nothing kept to resume.
      case 'upload.scan': return schemas().folderScanSchema.parse(await scanRoot(absoluteFolder(request.root)));
      case 'upload.speed': return records.speed(server.serverId);
      case 'upload.speedTest': return overBulk(() => speedTest(server, request));
      case 'upload.prepare': {
        const { cloudTaskRequestSchema, uploadRecordSchema } = schemas();
        const root = request.root === null ? null : absoluteFolder(request.root);
        const task = cloudTaskRequestSchema.parse(request.task);
        const attachments = request.attachments ?? [];
        if (!Array.isArray(attachments)) throw hostError('invalid', 'Invalid attachments');
        // A task that sends nothing names its workspace, and holds neither a folder nor attachments.
        const workspace = request.workspace === undefined ? undefined : uploadRecordSchema.shape.workspace.parse(request.workspace);
        if (workspace !== undefined && (root !== null || attachments.length > 0 || request.handoffConversationId !== undefined
          || request.attachmentConversationId !== undefined)) throw hostError('invalid', 'A task without an upload sends nothing');
        if (workspace === undefined && root === null && attachments.length === 0) throw hostError('invalid', 'An upload needs a folder or attachments');
        const sender = uploadRecordSchema.pick({ localConversationId: true, messageId: true })
          .parse({ localConversationId: request.localConversationId, messageId: request.messageId });
        const attachmentGroup = request.attachmentGroup;
        const attachmentConversationId = request.attachmentConversationId;
        if (attachmentConversationId !== undefined) conversationFolder(attachmentConversationId);
        const clientRequestId = randomUUID();
        return prepareFiles({ copies: clientRequestId, root, groups: [{ group: attachmentGroup, attachments }] }, (scan, staged) => records.put(uploadRecordSchema.parse({
          kind: 'upload', clientRequestId, serverId: server.serverId, scan, ...(staged ? { attachments: staged } : {}), task,
          ...(workspace !== undefined && { workspace }),
          ...(sender.localConversationId !== undefined && { localConversationId: sender.localConversationId }),
          ...(sender.messageId !== undefined && { messageId: sender.messageId }),
          ...(request.handoffConversationId !== undefined && { handoffConversationId: request.handoffConversationId }),
          ...(attachmentConversationId !== undefined && { attachmentConversationId }),
          commitRequestId: randomUUID(), createRequestId: randomUUID(), putRequestIds: {}, uploadId: null, confirmed: [], state: 'uploading',
        })));
      }
      case 'upload.prepareTask': return prepareTask(server, request);
      case 'upload.prepareMove': return prepareMove(server, request);
      case 'upload.get': return uploadRecord(server, request.clientRequestId);
      case 'upload.attachment': {
        // One copied attachment on its way into a cloud folder; `file.send` sends it.
        const { attachments } = sendableUpload(server, request.clientRequestId);
        const file = attachments?.files.find((entry) => entry.path === request.path);
        if (!file) throw hostError('invalid', 'The file is not an attachment of the upload');
        const described = await describeFile({ path: path.join(attachments.root, file.localPath) });
        if (described.sha256 !== file.sha256) throw hostError('sourceChanged', `${file.path} changed after it was read`);
        return described;
      }
      case 'upload.renew': {
        // A file of the folder changed after the scan: the upload starts over from a new scan under
        // a new request the server has not seen, with the attachments it already copied.
        const { uploadRecordSchema } = schemas();
        const old = sendableUpload(server, request.clientRequestId);
        if (old.scan === null) throw hostError('invalid', 'An upload without a folder has no folder to read again');
        // A task may exist for the committed folder: a new request would start a second one.
        if (old.creating) throw hostError('invalid', 'The task of this upload was asked for already');
        const scanned = await scanRoot(absoluteFolder(old.scan.root));
        if (old.attachments) refuseTakenNames(scanned, old.attachments);
        const clientRequestId = randomUUID();
        return copiesOfAttachments.holding(clientRequestId, async () => {
          if (old.attachments) await fs.rename(attachmentRoot(old.clientRequestId), attachmentRoot(clientRequestId));
          // The old upload stays, only to be given up, until the server has removed what it kept of
          // it (`abortUpload`): it holds one of this computer's places for unfinished uploads there.
          records.put({ ...old, state: 'abandoning' });
          meters.delete(old.clientRequestId);
          return records.put(uploadRecordSchema.parse({
            kind: 'upload', clientRequestId, serverId: server.serverId, scan: scanned,
            ...(old.attachments ? { attachments: { ...old.attachments, root: attachmentRoot(clientRequestId) } } : {}),
            task: old.task,
            ...(old.localConversationId !== undefined && { localConversationId: old.localConversationId }),
            ...(old.messageId !== undefined && { messageId: old.messageId }),
            ...(old.handoffConversationId !== undefined && { handoffConversationId: old.handoffConversationId }),
            ...(old.attachmentConversationId !== undefined && { attachmentConversationId: old.attachmentConversationId }),
            commitRequestId: randomUUID(), createRequestId: randomUUID(), putRequestIds: {}, uploadId: null, confirmed: [], state: 'uploading',
          }));
        });
      }
      // The files of a record of `operations.cjs` go with that record.
      case 'upload.list': return records.list('upload', server.serverId).filter(({ opId }) => opId === undefined);
      case 'upload.update': {
        const record = sendableUpload(server, request.clientRequestId);
        const next = { ...record, ...schemas().uploadPatchSchema.parse(request.patch) };
        // A task asked for and now given up keeps the request that gives it up (`tasks.abandonCreate`).
        if (next.state === 'abandoning' && next.creating) next.abandonRequestId = randomUUID();
        return records.put(next);
      }
      case 'upload.chunk': return overBulk(() => sendChunk(server, request));
      case 'upload.forget': {
        const record = uploadRecord(server, request.clientRequestId);
        records.remove('upload', record.clientRequestId);
        meters.delete(record.clientRequestId);
        await fs.rm(attachmentRoot(record.clientRequestId), { recursive: true, force: true });
        return null;
      }
      case 'upload.created': {
        // The task exists: its results may come back into the folder this computer sent, if it sent one.
        const record = sendableUpload(server, request.clientRequestId);
        const conversationId = conversationFolder(request.conversationId);
        if (record.scan !== null) records.setFolder(server.serverId, conversationId, absoluteFolder(record.scan.root), record.scan.identity);
        records.remove('upload', record.clientRequestId);
        meters.delete(record.clientRequestId);
        await fs.rm(attachmentRoot(record.clientRequestId), { recursive: true, force: true });
        return null;
      }
      case 'writeBack.chooseFolder': {
        const conversationId = conversationFolder(request.conversationId);
        const picked = await pickFolder(request.title);
        if (picked !== null) records.setFolder(server.serverId, conversationId, picked);
        return picked;
      }
      case 'writeBack.folder': return records.folder(server.serverId, conversationFolder(request.conversationId))?.root ?? null;
      case 'writeBack.list': return records.list('writeBack', server.serverId);
      case 'writeBack.save': {
        const record = schemas().writeBackRecordSchema.parse(request.record);
        if (record.serverId !== server.serverId) throw hostError('invalid', 'The write-back belongs to another server');
        absoluteFolder(record.root);
        conversationFolder(record.conversationId);
        return records.put(record);
      }
      case 'writeBack.forget': {
        const record = writeBackRecord(server, request.clientRequestId);
        records.remove('writeBack', record.clientRequestId);
        await fs.rm(path.join(stagingRoot, record.conversationId), { recursive: true, force: true });
        return null;
      }
      case 'writeBack.inspect': {
        if (!Array.isArray(request.paths)) throw hostError('invalid', 'Invalid paths');
        const chosen = chosenRoot(server, request);
        const files = {};
        if (chosen === null) return { rootExists: false, files };
        const { root, device, inode } = chosen;
        for (const relative of request.paths) files[relativePath(relative)] = await inspectFile(root, relative);
        if (!sameFolderIdentity(folderIdentity(root), chosen)) return { rootExists: false, files: {} };
        return { rootExists: true, rootIdentity: { device, inode }, files };
      }
      case 'writeBack.download':
        return overBulk(() => download(server, request.header, stagedPath(request.conversationId, request.sha256), request.sha256));
      case 'writeBack.cached':
        return checkedCopy(stagedPath(request.conversationId, request.sha256), request.sha256);
      case 'writeBack.releaseDownload':
        // Finish an unused registration at its advertised EOF without transferring its contents.
        return overBulk(async () => {
          const header = protocol().bulkHeaderSchema.parse(request.header);
          if (header.kind !== 'download') throw hostError('invalid', 'Invalid download header');
          const { channel, connection } = await streamOn(server);
          await channel.write(Buffer.from(JSON.stringify(header) + '\n'));
          const end = await readDownloadChunk(channel, connection);
          if (end === CHANGED) await closeBulk();
          else if (end !== null) throw hostError('invalid', 'Expected the end of the registered file');
          return null;
        });
      case 'writeBack.place':
        return place(writeBackRoot(server, request), request, stagedPath(request.conversationId, request.sha256), turnOf(request));
      case 'writeBack.link': return placeLink(writeBackRoot(server, request), request, turnOf(request));
      case 'writeBack.remove': return withRemovals(() => remove(writeBackRoot(server, request), request, turnOf(request)));
      case 'file.keep': return keepFile(server, request);
      case 'file.keepPart': return keepPart(request);
      case 'file.keepResult': return keepResult(request);
      case 'file.copyConversation': return copyConversationFiles(request);
      case 'file.describe': return describeFile(request);
      case 'file.send': return overBulk(() => sendFile(server, request));
      case 'file.chooseFolder': {
        const picked = await pickFolder(request.title);
        if (picked !== null) saveFolders.add(picked);
        return picked;
      }
      case 'file.save': {
        // One file into a folder the person picked, beside any file of the same name.
        if (typeof request.name !== 'string' || request.name.includes('/')) throw hostError('invalid', 'Invalid file name');
        const root = await saveFolder(request.folder);
        const staged = stagedPath(request.group, request.sha256);
        await overBulk(() => download(server, request.header, staged, request.sha256));
        const placement = { path: relativePath(request.name), sha256: request.sha256, executable: request.executable };
        const created = await place(root, { ...placement, how: 'create' }, staged, null);
        const placed = created.placed ? created : await place(root, { ...placement, how: 'aside' }, staged, null);
        await fs.rm(staged);
        return placed;
      }
      default: throw hostError('invalid', 'Cloud: unsupported action');
    }
  }

  function dispose() {
    disposed = true;
    return closeBulk();
  }

  return { dispatch, sendOpened, closeBulk, recoverLeftovers, dispose };
}

module.exports = { asideName, createNativePublisher, createTransferHost, hostError };
