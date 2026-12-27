'use strict';

/**
 * Main-process side of the cloud connection (tech plan §6, §8.1): the iroh endpoint that
 * carries this computer's device key, the `abu/1` control stream the renderer's CloudClient
 * speaks JSON-RPC over, bulk downloads on `abu-bulk/1`, and the IPC actions the renderer uses
 * for pairing and for the paired server's record.
 */

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const os = require('node:os');
const { z } = require('zod');
const { createDeviceKeyStore } = require('./deviceKey.cjs');
const { createPairingHost } = require('./pairing.cjs');
const { createLibraryWatcher } = require('./libraryWatcher.cjs');

const CLOUD_CHANNEL = 'abu:cloud';
const SESSION_ALPN = 'abu/1';
const BULK_ALPN = 'abu-bulk/1';
const DEFAULT_PORT = 7810;
const READ_CHUNK = 64 * 1024;
const MAX_LINE_BYTES = 16 * 1024 * 1024;
const { MAX_LIBRARY_FILE_BYTES } = require('../../protocol/src/libraryFiles.mjs');
const migrationRecord = z.strictObject({
  migrationId: z.uuidv4(), revision: z.int().positive(), epoch: z.string(), items: z.array(z.strictObject({
    category: z.enum(['memory', 'skills', 'agents', 'soul', 'providers', 'connectors', 'sitePermissions', 'preferences']),
    id: z.string(), status: z.enum(['pending', 'excluded', 'applied', 'unchanged', 'ready', 'localOnly', 'failed']),
    sha256: z.hash('sha256').optional(),
    hlc: z.strictObject({ time: z.int().nonnegative(), counter: z.int().nonnegative(), deviceId: z.string() }).optional(),
  })),
});

function hostError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function readUploadAck(stream) {
  let reply = Buffer.alloc(0);
  for (let chunk = await stream.read(4096); chunk !== null; chunk = await stream.read(4096)) {
    reply = Buffer.concat([reply, chunk]);
    if (reply.length > 4096) throw hostError('invalid', 'Invalid upload acknowledgement');
  }
  const line = reply.toString('utf8');
  if (!line.endsWith('\n') || line.indexOf('\n') !== line.length - 1) {
    throw hostError('invalid', 'Invalid upload acknowledgement');
  }
  const result = JSON.parse(line);
  if (result?.ok !== true && (result?.ok !== false || typeof result.reason !== 'string')) {
    throw hostError('invalid', 'Invalid upload acknowledgement');
  }
  return result;
}

function controlMessage(line) {
  if (typeof line !== 'string' || Buffer.byteLength(line) > MAX_LINE_BYTES) throw hostError('invalid', 'Invalid control line');
  return require('../../protocol/src/index.ts').decodeLine(line);
}

/** `host`, `host:port`, `[v6]` or `[v6]:port`, as `src/core/cloud/pairing.ts` reads it. */
function splitAddress(input) {
  const text = String(input).trim();
  const bracketed = /^\[([0-9a-fA-F:.]+)\](?::(\d{1,5}))?$/.exec(text);
  const plain = /^([^\s:/[\]]+)(?::(\d{1,5}))?$/.exec(text);
  const match = bracketed || plain;
  if (!match) throw hostError('invalid', 'Invalid server address');
  const port = match[2] === undefined ? DEFAULT_PORT : Number(match[2]);
  if (port < 1 || port > 65535) throw hostError('invalid', 'Invalid server port');
  return { host: match[1], port };
}

/** The native module resolves a host name itself; an IPv6 literal keeps its brackets. */
function directAddress(ownAddress) {
  const { host, port } = splitAddress(ownAddress);
  return net.isIPv6(host) ? `[${host}]:${port}` : `${host}:${port}`;
}

function validateServer(server) {
  if (!server || typeof server !== 'object') throw hostError('invalid', 'Missing server record');
  for (const key of ['deviceId', 'serverId', 'serverName', 'serverEndpointId']) {
    if (typeof server[key] !== 'string' || server[key].length === 0) throw hostError('invalid', `Server record lacks ${key}`);
  }
  if (server.primaryRelay !== undefined && !/^https:\/\//.test(server.primaryRelay)) throw hostError('invalid', 'Invalid relay address');
  if (server.ownAddress !== undefined) splitAddress(server.ownAddress);
  return {
    deviceId: server.deviceId,
    serverId: server.serverId,
    serverName: server.serverName,
    serverEndpointId: server.serverEndpointId,
    ...(server.primaryRelay === undefined ? {} : { primaryRelay: server.primaryRelay }),
    ...(server.ownAddress === undefined ? {} : { ownAddress: server.ownAddress }),
  };
}

/**
 * @param {typeof import('@abu/link-native')} native
 * @param {{ deviceSeed(): Uint8Array }} options
 */
function createLinkHost(native, options) {
  /** @type {Map<number, { server: { serverId: string, deviceId: string }, endpoint: import('@abu/link-native').LinkEndpoint, connection: import('@abu/link-native').LinkConnection, stream: import('@abu/link-native').LinkStream | null, buffer: Buffer, closed: boolean }>} */
  const links = new Map();
  let nextId = 1;

  async function dial(server, alpn) {
    const checked = validateServer(server);
    const relayUrls = checked.primaryRelay ? [checked.primaryRelay] : [];
    const endpoint = await native.LinkEndpoint.bind({
      secretKey: options.deviceSeed(),
      relayUrls,
      alpns: [],
      disableRelay: relayUrls.length === 0,
    });
    const directAddrs = checked.ownAddress ? [directAddress(checked.ownAddress)] : [];
    let connection;
    try {
      connection = await endpoint.connect(checked.serverEndpointId, alpn, {
        directAddrs,
        ...(checked.primaryRelay ? { relayUrl: checked.primaryRelay } : {}),
      });
    } catch (error) {
      await endpoint.close();
      throw hostError('unreachable', error instanceof Error ? error.message : String(error));
    }
    return { endpoint, connection };
  }

  async function finish(entry) {
    if (entry.closed) return;
    entry.closed = true;
    entry.connection.close(0, 'closed');
    await entry.endpoint.close();
  }

  return {
    /** Opens an `abu/1` connection and its control stream. */
    async open(server) {
      const { endpoint, connection } = await dial(server, SESSION_ALPN);
      // Opening a stream fails only on a connection that has ended, as one the server closes at
      // once does (a computer it no longer knows): the link stays listed without a stream, and
      // its first read reports the code the server closed with.
      const stream = await connection.openBi().then((opened) => opened, () => null);
      const id = nextId++;
      links.set(id, { server, endpoint, connection, stream, buffer: Buffer.alloc(0), closed: false });
      return id;
    },

    /** `beforeWrite` runs at once before the line is written, on an open connection; `false` keeps the line back. */
    async send(linkId, line, beforeWrite) {
      const entry = links.get(linkId);
      if (!entry || entry.closed || !entry.stream) throw hostError('closed', 'Cloud connection is closed');
      if (typeof line !== 'string' || !line.endsWith('\n') || line.indexOf('\n') !== line.length - 1) {
        throw hostError('invalid', 'Expected one NDJSON line');
      }
      if (beforeWrite?.(entry.server) === false) return;
      try {
        await entry.stream.write(Buffer.from(line, 'utf8'));
      } catch (error) {
        // A write fails only when the connection is gone; `read` reports how it ended.
        throw hostError('closed', error instanceof Error ? error.message : String(error));
      }
    },

    /**
     * Complete lines received so far, waiting for at least one. Once the connection ended:
     * `{ closeCode }`, the code the server closed with (`removed`, `notPaired`...), or null when
     * it ended any other way.
     */
    async read(linkId) {
      const entry = links.get(linkId);
      if (!entry || entry.closed) return { closeCode: null };
      for (;;) {
        const lines = [];
        let newline;
        while ((newline = entry.buffer.indexOf(0x0a)) >= 0) {
          lines.push(entry.buffer.subarray(0, newline + 1).toString('utf8'));
          entry.buffer = entry.buffer.subarray(newline + 1);
        }
        if (lines.length > 0) return lines;
        if (entry.buffer.length > MAX_LINE_BYTES) throw hostError('invalid', 'Server line exceeds the size limit');
        let chunk = null;
        let closeCode = null;
        if (entry.stream) {
          try {
            chunk = await entry.stream.read(READ_CHUNK);
          } catch (error) {
            if (error.message !== 'ConnectionLost') throw error;
          }
        }
        if (chunk === null) {
          const peerClose = await entry.connection.closed();
          closeCode = peerClose ? peerClose.code : null;
          links.delete(linkId);
          await finish(entry);
          return { closeCode };
        }
        entry.buffer = Buffer.concat([entry.buffer, chunk]);
      }
    },

    async close(linkId) {
      const entry = links.get(linkId);
      if (!entry) return;
      links.delete(linkId);
      await finish(entry);
    },

    /** Downloads a transfer the server offered over `abu/1`. */
    async download(server, header, writeChunk) {
      if (header?.kind === 'screencast') throw hostError('invalid', 'Screen transfers require a frame reader');
      if (!header || typeof header.transferId !== 'string' || typeof header.kind !== 'string'
        || !Number.isInteger(header.offset) || header.offset < 0) {
        throw hostError('invalid', 'Invalid transfer header');
      }
      const { endpoint, connection } = await dial(server, BULK_ALPN);
      const entry = { endpoint, connection, closed: false };
      try {
        const stream = await connection.openBi();
        await stream.write(Buffer.from(`${JSON.stringify({ transferId: header.transferId, kind: header.kind, offset: header.offset })}\n`));
        const chunks = [];
        let size = 0;
        for (;;) {
          const chunk = await stream.read(READ_CHUNK);
          if (chunk === null) break;
          if (writeChunk) {
            await writeChunk(chunk);
            continue;
          }
          size += chunk.length;
          if (size > MAX_LIBRARY_FILE_BYTES) throw hostError('invalid', 'Transfer is larger than allowed');
          chunks.push(chunk);
        }
        return new Uint8Array(Buffer.concat(chunks));
      } finally {
        await finish(entry);
      }
    },

    /** An `abu-bulk/1` connection whose streams carry one transfer each. `onEnded` hears of its end, by either side. */
    async bulk(server, onEnded) {
      const { endpoint, connection } = await dial(server, BULK_ALPN);
      const entry = { endpoint, connection, closed: false };
      const closed = connection.closed();
      void closed.then(onEnded);
      return {
        openStream: () => connection.openBi(),
        /** The server's code and reason once it closed the connection; null when this side closed it. */
        closed: () => closed,
        close: () => finish(entry),
      };
    },

    async *screencast(server, header, signal) {
      const { bulkHeaderSchema } = require('../../protocol/src/index.ts');
      const offer = bulkHeaderSchema.parse(header);
      if (offer.kind !== 'screencast' || offer.offset !== 0) throw hostError('invalid', 'Invalid screen transfer');
      if (signal?.aborted) return;
      const entry = { ...await dial(server, BULK_ALPN), closed: false };
      const onAbort = () => { void finish(entry); };
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        if (signal?.aborted) return;
        const stream = await entry.connection.openBi();
        if (signal?.aborted) return;
        await stream.write(Buffer.from(JSON.stringify(offer) + '\n'));
        if (signal?.aborted) return;
        for await (const frame of require('./takeover.cjs').readScreenFrames(stream, READ_CHUNK, MAX_LINE_BYTES)) {
          if (signal?.aborted) return;
          yield frame;
        }
      } catch (error) {
        if (signal?.aborted) return;
        throw error;
      } finally {
        signal?.removeEventListener('abort', onAbort);
        await finish(entry);
      }
    },

    async upload(server, header, openFile, expectedDigest) {
      if (!header || typeof header.transferId !== 'string' || !['upload', 'restore'].includes(header.kind)
        || !Number.isSafeInteger(header.offset) || header.offset < 0) {
        throw hostError('invalid', 'Invalid upload header');
      }
      const source = await openFile();
      try {
        const stat = await source.stat();
        if (!stat.isFile() || header.offset > stat.size) throw hostError('invalid', 'Invalid library upload offset');
        const buffer = Buffer.alloc(READ_CHUNK);
        const hash = header.kind === 'restore' ? require('node:crypto').createHash('sha256') : undefined;
        let position = hash ? 0 : header.offset;
        const read = async length => {
          const { bytesRead } = await source.read(buffer, 0, length, position);
          const chunk = buffer.subarray(0, bytesRead);
          hash?.update(chunk);
          position += bytesRead;
          return chunk;
        };
        const verify = () => {
          if (hash.digest('hex') !== expectedDigest) throw hostError('invalid', 'Backup archive SHA-256 mismatch');
        };
        // Hash the saved prefix before opening a stream. A confirmed upload expects just the header and EOF.
        while (position < header.offset) {
          const chunk = await read(Math.min(READ_CHUNK, header.offset - position));
          if (!chunk.length) throw hostError('invalid', 'Backup archive SHA-256 mismatch');
        }
        const confirmed = hash && header.offset === stat.size;
        if (confirmed) verify();
        const { endpoint, connection } = await dial(server, BULK_ALPN);
        const entry = { endpoint, connection, closed: false };
        try {
          const stream = await connection.openBi();
          await stream.write(Buffer.from(JSON.stringify({
            transferId: header.transferId, kind: header.kind, offset: header.offset,
          }) + '\n'));
          let refused = false;
          const send = async () => {
            while (!confirmed && !refused) {
              const chunk = await read(READ_CHUNK);
              if (refused || !chunk.length) break;
              await stream.write(chunk);
            }
            if (hash && !confirmed && !refused) verify();
            await stream.finish();
          };
          // Stop a multi-chunk restore as soon as the server reports a refusal.
          if (hash && stat.size - position > READ_CHUNK) {
            const receive = readUploadAck(stream).then(result => { refused = !result.ok; return result; });
            const [result] = await Promise.all([receive, send()]);
            return result;
          }
          await send();
          return await readUploadAck(stream);
        } finally {
          await finish(entry);
        }
      } finally {
        if (header.kind === 'upload') await source.close();
      }
    },

    async closeAll() {
      const entries = [...links.values()];
      links.clear();
      await Promise.all(entries.map(finish));
    },
  };
}

/**
 * The `abu:cloud` IPC actions.
 * `publisher` writes results and undone files into the computer's folders (default: the native
 * helper's no-overwrite publication), each staging name it writes there recorded until it is
 * gone; `chooseFolder` shows the system folder dialog of 「选择存放位置」 under the title it is given;
 * `picked` keeps what the person picks in the open dialogs, this host's own included;
 * `onScanProgress` hears how far a folder scan got; `appDataDir` holds the conversations, whose
 * turns keep what a write-back changed; `trash` moves a file to the system trash when such a
 * turn is undone; `deviceSkills` reads the skills of plugins and of `~/.agents/skills`.
 * @param {{ native: typeof import('@abu/link-native'), appVersion: string, dataDir: string, appDataDir: string, trash: (absolute: string) => Promise<void>, libraryRoot?: string, deviceSkills: ReturnType<typeof import('./deviceSkills.cjs').createDeviceSkills>, secrets: { get(key: string): string | null, set(key: string, value: string): void }, publisher?: ReturnType<typeof import('./transfer.cjs').createNativePublisher>, chooseFolder: (title?: string) => Promise<string | null>, picked: ReturnType<typeof import('./pickedLocations.cjs').createPickedLocations>, platform?: string, onScanProgress?: (progress: { root: string, files: number, bytes: number }) => void }} options
 */
function createCloudHost(options) {
  const { dataDir, secrets, libraryRoot = path.join(os.homedir(), '.abu') } = options;
  let linkHost;
  let pairing;
  let registering = false;
  let transfers;
  let transferRecords;
  let copies;
  let attachmentCopies;
  let names;
  let publisher;
  let recovered = false;
  let mirrorWatcher;
  let stepRecords;
  const reads = require('./connectionReads.cjs').createConnectionReads();
  function uploadRecords() {
    return transferRecords ??= require('./uploadRecords.cjs').createUploadRecords(dataDir);
  }
  function temporaryNames() {
    return names ??= require('./temporaryNames.cjs').createTemporaryNames(uploadRecords());
  }
  function copiesOfAttachments() {
    return attachmentCopies ??= require('./attachmentCopies.cjs').createAttachmentCopies(dataDir, () => uploadRecords().attachmentFolders());
  }
  function publication() {
    if (!publisher) {
      const { createNativePublisher } = require('./transfer.cjs');
      const inner = options.publisher ?? createNativePublisher(require('../nativeHelperManager.cjs').createNativeFileSession);
      publisher = require('./temporaryNames.cjs').recordStaging(inner, temporaryNames());
    }
    return publisher;
  }
  /** The folder the person picks in a dialog of this host, kept with the other picks. */
  async function chooseFolder(title) {
    const folder = await options.chooseFolder(title);
    if (folder !== null) options.picked.remember([folder]);
    return folder;
  }
  function writeBackCopies() {
    return copies ??= require('./writeBackCopies.cjs').createWriteBackCopies({
      appDataDir: options.appDataDir, publisher: publication(), temporaryNames: temporaryNames(), trash: options.trash,
      picked: options.picked, chooseFolder,
    });
  }
  function transferHost() {
    if (!transfers) {
      const { createTransferHost } = require('./transfer.cjs');
      transfers = createTransferHost({
        dataDir,
        appDataDir: options.appDataDir,
        records: uploadRecords(),
        publisher: publication(),
        openBulk: (server, onEnded) => links().bulk(server, onEnded),
        pairedServerId: () => readServer()?.serverId ?? null,
        chooseFolder,
        copies: writeBackCopies(),
        copiesOfAttachments: copiesOfAttachments(),
        picked: options.picked,
        platform: options.platform,
        onScanProgress: options.onScanProgress,
      });
    }
    return transfers;
  }
  function deviceSeed() {
    return createDeviceKeyStore(secrets, options.native).load();
  }
  function links() {
    return linkHost ??= createLinkHost(options.native, { deviceSeed });
  }
  const serverFile = path.join(dataDir, 'server.json');
  const migrationFile = path.join(dataDir, 'migration.json');
  const library = createLibraryWatcher(libraryRoot);
  const backups = require('./backup.cjs').createBackupHost(dataDir, links, options.dialog, () => uploadRecords().operations);
  let takeoverHost;
  function takeovers() {
    return takeoverHost ??= require('./takeover.cjs').createTakeoverHost({
      screencast: (server, header, signal) => links().screencast(server, header, signal),
    });
  }

  function readServer() {
    if (!fs.existsSync(serverFile)) return null;
    return validateServer(JSON.parse(fs.readFileSync(serverFile, 'utf8')));
  }

  /**
   * Once a run, after the first connection: what the app left in the person's folders when it
   * stopped is put back (an interrupted delete) or deleted (a temporary name), before a scan
   * could send it. A failure leaves it for the next connection.
   */
  async function recoverOnce() {
    if (recovered) return;
    const records = uploadRecords();
    if (records.removals().length > 0 || records.temporaryNames().length > 0) await transferHost().recoverLeftovers();
    await copiesOfAttachments().dropUnused();
    recovered = true;
  }

  /** This computer as the server lists it: its device key and the name the system gives it. */
  async function describeDevice() {
    const endpoint = await options.native.LinkEndpoint.bind({ secretKey: deviceSeed(), relayUrls: [], alpns: [], disableRelay: true });
    const publicKey = endpoint.endpointId;
    await endpoint.close();
    return { publicKey, name: os.hostname().replace(/\.local$/i, '') };
  }

  function pairedTarget(request, extraKeys = []) {
    const record = readServer();
    if (!record || record.serverId !== request.serverId ||
        Object.keys(request).some(key => key !== 'serverId' && !extraKeys.includes(key))) {
      throw hostError('invalid', 'Unknown paired server');
    }
    return record;
  }

  async function register(request) {
    const { parsePairingCode, pairTargetFor, pairWithServer, OFFICIAL_ZONES } = require('../../src/core/cloud/pairing.ts');
    if (typeof request.code !== 'string' || request.code.length > 64) throw hostError('invalid', 'Invalid pairing code');
    const code = parsePairingCode(request.code);
    if (!code) throw hostError('invalid', 'Invalid pairing code');
    const address = request.ownAddress;
    if (address !== null && (typeof address !== 'string' || address.length > 255)) throw hostError('invalid', 'Invalid pairing address');
    if (Object.keys(request).some(key => key !== 'code' && key !== 'ownAddress')) throw hostError('invalid', 'Invalid pairing request');
    const target = pairTargetFor(code.channel, address, OFFICIAL_ZONES);
    if (registering) throw hostError('invalid', 'Pairing already in progress');
    registering = true;
    try {
      const device = await describeDevice();
      pairing ??= createPairingHost(options.native);
      const result = await pairWithServer(pairing, { code, target, device: {
        devicePublicKey: device.publicKey, name: device.name, appVersion: options.appVersion,
        clientRequestId: require('node:crypto').randomUUID(),
      } });
      if (result.kind !== 'paired') return result;
      const server = validateServer({ ...result.registration, ...(address === null ? {} : { ownAddress: address.trim() }) });
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(serverFile + '.tmp', JSON.stringify(server), { mode: 0o600, flush: true });
      fs.renameSync(serverFile + '.tmp', serverFile);
      // Transfers go to the server just paired from now on.
      await transfers?.closeBulk();
      return { kind: 'paired', server, compatibility: result.compatibility };
    } finally {
      registering = false;
    }
  }

  const operationsOf = (action, request, sender) => uploadRecords().operations.dispatch(action, request, { sender, server: readServer(), reads });

  /** `sender` is the WebContents that asked; a takeover's screen stream belongs to it. */
  async function dispatch(action, request = {}, sender = null, privatePaths) {
    if (action.startsWith('backup.')) {
      const server = readServer();
      if (!server || request.serverId !== server.serverId) throw hostError('invalid', 'Unknown paired server');
      return backups.dispatch(action, request, server, privatePaths);
    }
    switch (action) {
      case 'localStep.lookup':
      case 'localStep.begin':
      case 'localStep.complete': {
        const server = readServer();
        if (!server || server.serverId !== request.serverId || server.deviceId !== request.deviceId) throw hostError('invalid', 'Unknown paired computer');
        stepRecords ??= require('./localStepRecords.cjs').openLocalStepRecords(path.join(dataDir, 'local-steps.sqlite'));
        return stepRecords.dispatch(action, request);
      }
      case 'device.describe': return describeDevice();
      case 'server.get': return readServer();
      case 'server.forget':
        if (registering) throw hostError('invalid', 'Pairing in progress');
        await takeoverHost?.closeAll();
        await transfers?.closeBulk();
        await linkHost?.closeAll();
        await backups.forget();
        fs.rmSync(serverFile, { force: true });
        fs.rmSync(migrationFile, { force: true });
        return null;
      case 'pair.register': return register(request);
      case 'link.open': {
        const server = pairedTarget(request);
        const linkId = await links().open(server);
        await recoverOnce().catch(async (error) => {
          await links().close(linkId);
          throw error;
        });
        reads.opened(linkId, server);
        return linkId;
      }
      case 'operations.send': {
        const step = require('../../src/core/cloud/operations.ts').operationRequests[action].parse(request);
        const message = controlMessage(step.line);
        // Under null the server also answers what it could not read.
        if (!('method' in message) || !('id' in message) || message.id === null) throw hostError('invalid', 'Expected a request');
        if (reads.waits(step.linkId, message.id)) throw hostError('invalid', 'Another request waits under this id');
        let result;
        await links().send(step.linkId, step.line, server => {
          result = uploadRecords().operations.markSent(step, message, { sender, server, reads });
          if (result.sent) reads.asked(step.linkId, message, result.record);
          return result.sent;
        });
        return result;
      }
      case 'operations.finish': {
        const result = operationsOf(action, request, sender);
        if (result.done) await copiesOfAttachments().dropUnused();
        return result;
      }
      case 'operations.shown': {
        const result = operationsOf(action, request, sender);
        if (result.over.length > 0) await copiesOfAttachments().dropUnused();
        return result;
      }
      case 'operations.forget': {
        operationsOf(action, request, sender);
        await copiesOfAttachments().dropUnused();
        return null;
      }
      case 'link.send': {
        const message = controlMessage(request.line);
        // Requests kept in a record go out through `operations.send` alone.
        if ('method' in message && require('../../src/core/cloud/operations.ts').GOVERNED_METHODS.has(message.method)
          && !uploadRecords().operations.endsUnknownMove(message)) {
          throw hostError('invalid', 'Only a record sends this request');
        }
        const allowed = 'method' in message
          ? message.method !== 'event' && !message.method.startsWith('pair.') && message.id !== null
          : typeof message.id === 'string' && /^device-[1-9][0-9]*$/.test(message.id);
        if (!allowed) {
          throw hostError('invalid', 'Expected a desktop control request');
        }
        if ('method' in message && 'id' in message && reads.waits(request.linkId, message.id)) throw hostError('invalid', 'Another request waits under this id');
        if (message.method === 'browser.takeover.input' || message.method === 'browserLogins.relogin.input') {
          takeovers().assertInput(message.params.transferId, message.params.input);
        }
        return links().send(request.linkId, request.line, (server) => {
          if (message.method === 'backup.restore' && message.params.stage === 'prepare') {
            backups.markRestoreSent(server, message.params.clientRequestId, privatePaths);
          }
          reads.asked(request.linkId, message);
        });
      }
      case 'link.read': {
        const received = await links().read(request.linkId);
        if (Array.isArray(received)) reads.received(request.linkId, received);
        else reads.ended(request.linkId);
        return received;
      }
      case 'link.close':
        reads.ended(request.linkId);
        return linkHost?.close(request.linkId);
      case 'takeover.open': {
        const server = pairedTarget(request, ['header']);
        const header = require('../../protocol/src/index.ts').bulkHeaderSchema.parse(request.header);
        if (header.kind !== 'screencast' || header.offset !== 0 || Buffer.byteLength(header.transferId) > 1024) {
          throw hostError('invalid', 'Invalid screen transfer');
        }
        return takeovers().open(server, header, sender);
      }
      case 'takeover.close': {
        if (Object.keys(request).some(key => key !== 'transferId')
          || typeof request.transferId !== 'string'
          || request.transferId.length === 0
          || Buffer.byteLength(request.transferId) > 1024) {
          throw hostError('invalid', 'Invalid transfer id');
        }
        return takeovers().close(request.transferId);
      }
      case 'bulk.download': {
        const server = pairedTarget(request, ['header']);
        const header = require('../../protocol/src/index.ts').bulkHeaderSchema.parse(request.header);
        if (Buffer.byteLength(header.transferId) > 1024) throw hostError('invalid', 'Invalid transfer id');
        return links().download(server, header);
      }
      case 'bulk.upload': {
        const server = pairedTarget(request, ['header', 'path']);
        const header = require('../../protocol/src/index.ts').bulkHeaderSchema.parse(request.header);
        if (Buffer.byteLength(header.transferId) > 1024) throw hostError('invalid', 'Invalid transfer id');
        if (header.kind !== 'upload') throw hostError('invalid', 'Expected library upload');
        return links().upload(server, header, () => library.openForUpload(request.path));
      }
      case 'deviceSkills.list': {
        pairedTarget(request, ['skills']);
        return options.deviceSkills.list(request.skills);
      }
      case 'deviceSkills.upload': {
        const server = pairedTarget(request, ['header', 'sha256']);
        const header = require('../../protocol/src/index.ts').bulkHeaderSchema.parse(request.header);
        if (header.kind !== 'upload' || Buffer.byteLength(header.transferId) > 1024) throw hostError('invalid', 'Invalid skill upload');
        return transferHost().sendOpened(server, header, () => options.deviceSkills.openForUpload(request.sha256));
      }
      case 'turnCopies.chooseFolder':
      case 'turnCopies.assess':
      case 'turnCopies.inspect':
      case 'turnCopies.restoreTurns':
      case 'turnCopies.restoreFile':
      case 'turnCopies.settle':
      case 'turnCopies.restore': return require('./writeBackCopies.cjs').dispatchTurnCopies(writeBackCopies(), action, request);
      case 'library.snapshot': {
        const migration = options.libraryMigration;
        if (!migration) return library.snapshot();
        return migration.projectHost.withLibrary(async projectAssignments => {
          const files = library.snapshot();
          const projects = await projectAssignments();
          return request.offset === undefined ? { files: migration.transfers.initial(files), projects }
            : { files, projects, transfers: migration.transfers.since(request.offset) };
        });
      }
      case 'mirror.watch': {
        if (readServer()?.serverId !== request.serverId) throw hostError('invalid', 'Unknown paired server');
        if (!mirrorWatcher) {
          const root = path.join(path.dirname(dataDir), 'conversations');
          fs.mkdirSync(root, { recursive: true });
          mirrorWatcher = fs.watch(root, { recursive: true }, (_event, file) => {
            if (!file || ['index.json', 'checkpoint.json', 'messages.jsonl'].includes(path.basename(file))) options.onConversationChanged();
          });
        }
        return null;
      }
      case 'library.apply': {
        if (request.versions !== undefined) {
          const server = readServer();
          if (server?.deviceId !== request.deviceId || server?.serverId !== request.serverId) throw hostError('invalid', 'Unknown paired server');
          const migration = options.libraryMigration;
          return migration.projectHost.withLibrary(() => migration.transfers.remember(request.versions));
        }
        if (request.projects !== undefined) {
          const server = pairedTarget(request, ['deviceId', 'projects', 'folders']);
          if (server.deviceId !== request.deviceId) throw hostError('invalid', 'Unknown paired device');
          return options.libraryMigration.projectHost.acceptAssignments(request.projects, request.folders, server.serverId);
        }
        const apply = () => library.apply(request.path, request.bytes, request.sha256, request.expectedSha256);
        return options.libraryMigration ? options.libraryMigration.projectHost.withLibrary(apply, request.path) : apply();
      }
      case 'interruptions.list': return options.interruptions.list();
      case 'interruptions.dismiss': options.interruptions.dismiss(request.conversationId); return null;
      case 'migration.read':
      case 'migration.save': {
        const server = readServer();
        if (!server || server.serverId !== request.serverId || server.deviceId !== request.deviceId) {
          throw hostError('invalid', 'Migration belongs to another pairing');
        }
        const saved = fs.existsSync(migrationFile) ? JSON.parse(fs.readFileSync(migrationFile, 'utf8')) : null;
        const previous = saved?.serverId === server.serverId && saved.deviceId === server.deviceId ? migrationRecord.parse(saved.record) : null;
        if (action === 'migration.read') return previous;
        const record = migrationRecord.parse(request.record);
        if (previous && (previous.migrationId !== record.migrationId || previous.revision > record.revision)) {
          throw hostError('invalid', 'Migration selection was superseded');
        }
        fs.writeFileSync(migrationFile + '.tmp', JSON.stringify({ serverId: server.serverId, deviceId: server.deviceId, record }), { mode: 0o600 });
        fs.renameSync(migrationFile + '.tmp', migrationFile);
        return null;
      }
      // A copy of a conversation is made here, also without a server.
      case 'file.copyConversation': return transferHost().dispatch(action, request, readServer());
      default: {
        if (action.startsWith('operations.')) return operationsOf(action, request, sender);
        if (action.startsWith('ops.') || action.startsWith('inputs.')) return uploadRecords().pending(action, request);
        if (!['upload.', 'writeBack.', 'file.'].some((prefix) => action.startsWith(prefix))) throw hostError('invalid', 'Cloud: unsupported action');
        const server = readServer();
        if (!server || server.serverId !== request.serverId) throw hostError('invalid', 'Unknown paired server');
        return transferHost().dispatch(action, request, server);
      }
    }
  }

  async function dispose() {
    await takeoverHost?.closeAll();
    await backups.close();
    stepRecords?.close();
    mirrorWatcher?.close();
    pairing?.disposeAll();
    await transfers?.dispose();
    transferRecords?.close();
    await linkHost?.closeAll();
  }

  return { dispatch, dispose };
}

function fileFailureText(error, privatePaths) {
  const { redactFailureText } = require('../generated/mediaRuntime.cjs');
  let message = error instanceof Error ? error.message : String(error);
  const paths = [error?.path, error?.dest, ...privatePaths]
    .filter(value => typeof value === 'string' && value.length).sort((a, b) => b.length - a.length);
  // Remove even short paths before the diagnostic length limit can cut a path in two.
  for (const value of paths) message = message.replaceAll(value, '[REDACTED]');
  return redactFailureText(message, paths);
}

/**
 * Runs one `abu:cloud` request. Failures cross IPC as data: Electron drops the custom fields
 * (the code) of a rejected invoke, and the renderer tells an offline server from a fault by it.
 */
async function cloudReply(cloudHost, payload, sender = null) {
  if (!payload || typeof payload.action !== 'string') throw new Error('Invalid cloud request');
  const privatePaths = [];
  try {
    return { ok: true, value: await cloudHost.dispatch(payload.action, payload.request || {}, sender, privatePaths) };
  } catch (error) {
    if (payload.action === 'backup.open' && (error instanceof SyntaxError || error?.code?.startsWith('TAR_'))) {
      return { ok: false, error: { code: 'invalid', message: 'Invalid backup archive' } };
    }
    if (['library.snapshot', 'library.apply', 'bulk.upload'].includes(payload.action)) {
      console.error('[cloud]', payload.action, fileFailureText(error, privatePaths));
      return { ok: false, error: { code: 'libraryFileError', message: 'libraryFileError' } };
    }
    return {
      ok: false,
      error: {
        code: error && typeof error.code === 'string' ? error.code : 'unknown',
        message: payload.action.startsWith('backup.') || privatePaths.length ? fileFailureText(error, privatePaths)
          : error instanceof Error ? error.message : String(error),
      },
    };
  }
}

module.exports = { CLOUD_CHANNEL, cloudReply, createCloudHost, createLinkHost, splitAddress };
