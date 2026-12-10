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
const { createDeviceKeyStore } = require('./deviceKey.cjs');
const { createPairingHost } = require('./pairing.cjs');

const CLOUD_CHANNEL = 'abu:cloud';
const SESSION_ALPN = 'abu/1';
const BULK_ALPN = 'abu-bulk/1';
const DEFAULT_PORT = 7810;
const READ_CHUNK = 64 * 1024;
const MAX_LINE_BYTES = 16 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;

function hostError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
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
  /** @type {Map<number, { endpoint: import('@abu/link-native').LinkEndpoint, connection: import('@abu/link-native').LinkConnection, stream: import('@abu/link-native').LinkStream | null, buffer: Buffer, closed: boolean }>} */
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
      links.set(id, { endpoint, connection, stream, buffer: Buffer.alloc(0), closed: false });
      return id;
    },

    async send(linkId, line) {
      const entry = links.get(linkId);
      if (!entry || entry.closed || !entry.stream) throw hostError('closed', 'Cloud connection is closed');
      if (typeof line !== 'string' || !line.endsWith('\n') || line.indexOf('\n') !== line.length - 1) {
        throw hostError('invalid', 'Expected one NDJSON line');
      }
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
    async download(server, header) {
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
          size += chunk.length;
          if (size > MAX_DOWNLOAD_BYTES) throw hostError('invalid', 'Transfer is larger than allowed');
          chunks.push(chunk);
        }
        return new Uint8Array(Buffer.concat(chunks));
      } finally {
        await finish(entry);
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
 * @param {{ native: typeof import('@abu/link-native'), appVersion: string, dataDir: string, secrets: { get(key: string): string | null, set(key: string, value: string): void } }} options
 */
function createCloudHost(options) {
  const { dataDir, secrets } = options;
  let linkHost;
  let pairing;
  let registering = false;
  function deviceSeed() {
    return createDeviceKeyStore(secrets, options.native).load();
  }
  function links() {
    return linkHost ??= createLinkHost(options.native, { deviceSeed });
  }
  const serverFile = path.join(dataDir, 'server.json');

  function readServer() {
    if (!fs.existsSync(serverFile)) return null;
    return validateServer(JSON.parse(fs.readFileSync(serverFile, 'utf8')));
  }

  /** This computer as the server lists it: its device key and the name the system gives it. */
  async function describeDevice() {
    const endpoint = await options.native.LinkEndpoint.bind({ secretKey: deviceSeed(), relayUrls: [], alpns: [], disableRelay: true });
    const publicKey = endpoint.endpointId;
    await endpoint.close();
    return { publicKey, name: os.hostname().replace(/\.local$/i, '') };
  }

  function pairedTarget(request, bulk = false) {
    const record = readServer();
    if (!record || record.serverId !== request.serverId ||
        Object.keys(request).some(key => key !== 'serverId' && !(bulk && key === 'header'))) {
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
      return { kind: 'paired', server, compatibility: result.compatibility };
    } finally {
      registering = false;
    }
  }

  async function dispatch(action, request = {}) {
    switch (action) {
      case 'device.describe': return describeDevice();
      case 'server.get': return readServer();
      case 'server.forget':
        if (registering) throw hostError('invalid', 'Pairing in progress');
        await linkHost?.closeAll();
        fs.rmSync(serverFile, { force: true });
        return null;
      case 'pair.register': return register(request);
      case 'link.open': {
        const server = pairedTarget(request);
        return links().open(server);
      }
      case 'link.send': {
        if (typeof request.line !== 'string' || Buffer.byteLength(request.line) > MAX_LINE_BYTES) throw hostError('invalid', 'Invalid control line');
        const message = require('../../protocol/src/index.ts').decodeLine(request.line);
        if (!('method' in message) || message.method === 'event' || message.method.startsWith('pair.')) {
          throw hostError('invalid', 'Expected a desktop control request');
        }
        return links().send(request.linkId, request.line);
      }
      case 'link.read': return links().read(request.linkId);
      case 'link.close': return linkHost?.close(request.linkId);
      case 'bulk.download': {
        const server = pairedTarget(request, true);
        const header = require('../../protocol/src/index.ts').bulkHeaderSchema.parse(request.header);
        if (Buffer.byteLength(header.transferId) > 1024) throw hostError('invalid', 'Invalid transfer id');
        return links().download(server, header);
      }
      default: throw hostError('invalid', 'Cloud: unsupported action');
    }
  }

  async function dispose() {
    pairing?.disposeAll();
    await linkHost?.closeAll();
  }

  return { dispatch, dispose };
}

/**
 * Runs one `abu:cloud` request. Failures cross IPC as data: Electron drops the custom fields
 * (the code) of a rejected invoke, and the renderer tells an offline server from a fault by it.
 */
async function cloudReply(cloudHost, payload) {
  if (!payload || typeof payload.action !== 'string') throw new Error('Invalid cloud request');
  try {
    return { ok: true, value: await cloudHost.dispatch(payload.action, payload.request || {}) };
  } catch (error) {
    return {
      ok: false,
      error: {
        code: error && typeof error.code === 'string' ? error.code : 'unknown',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

module.exports = { CLOUD_CHANNEL, cloudReply, createCloudHost, createLinkHost, splitAddress };
