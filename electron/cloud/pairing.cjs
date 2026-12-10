'use strict';

/**
 * Main-process half of pairing (tech plan §6). The renderer's `src/core/cloud/pairing.ts`
 * drives the exchange and validates every frame; this module owns what the renderer cannot
 * hold: the TCP/TLS socket to the pairing entry and the SPAKE2 state and keys, which never
 * leave the main process.
 */

const net = require('node:net');
const tls = require('node:tls');
const { timingSafeEqual } = require('node:crypto');

const CONNECT_TIMEOUT_MS = 15_000;
const READ_TIMEOUT_MS = 60_000;
const MAX_BUFFERED_BYTES = 64 * 1024;

function hostError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * @param {typeof import('@abu/link-native')} native
 */
function createPairingHost(native) {
  /** @type {Map<number, { socket: import('node:net').Socket, chunks: Buffer[], ended: boolean, error: Error | null, waiter: (() => void) | null }>} */
  const sockets = new Map();
  /** @type {Map<number, { state: unknown, channel: string, keys: { sealKey: Uint8Array, confirmation: Uint8Array, expectedPeerConfirmation: Uint8Array } | null }>} */
  const handshakes = new Map();
  let nextId = 1;

  function socketEntry(socketId) {
    const entry = sockets.get(socketId);
    if (!entry) throw hostError('closed', 'Pairing connection is closed');
    return entry;
  }

  function handshake(handshakeId) {
    const entry = handshakes.get(handshakeId);
    if (!entry) throw hostError('invalid', 'Unknown pairing handshake');
    return entry;
  }

  function finishedKeys(handshakeId) {
    const entry = handshake(handshakeId);
    if (!entry.keys) throw hostError('invalid', 'Pairing handshake has not finished SPAKE2');
    return entry.keys;
  }

  return {
    /** Connects to a pairing entry: plain TCP for an address the user entered, TLS for Abu's gate. */
    connect({ host, port, secure }) {
      if (typeof host !== 'string' || !host || !Number.isInteger(port) || port < 1 || port > 65535) {
        return Promise.reject(hostError('invalid', 'Invalid pairing address'));
      }
      return new Promise((resolve, reject) => {
        const socket = secure
          ? tls.connect({ host, port, servername: host })
          : net.connect({ host, port });
        const id = nextId++;
        const entry = { socket, chunks: [], ended: false, error: null, waiter: null };
        const wake = () => { const waiter = entry.waiter; entry.waiter = null; if (waiter) waiter(); };
        const timer = setTimeout(() => socket.destroy(hostError('timeout', 'Pairing entry did not answer')), CONNECT_TIMEOUT_MS);
        socket.once(secure ? 'secureConnect' : 'connect', () => {
          clearTimeout(timer);
          sockets.set(id, entry);
          resolve(id);
        });
        socket.on('data', (chunk) => {
          entry.chunks.push(chunk);
          if (entry.chunks.reduce((sum, item) => sum + item.length, 0) > MAX_BUFFERED_BYTES) {
            socket.destroy(hostError('invalid', 'Pairing entry sent too much data'));
          }
          wake();
        });
        socket.on('end', () => { entry.ended = true; wake(); });
        socket.on('close', () => { entry.ended = true; wake(); });
        socket.on('error', (error) => {
          clearTimeout(timer);
          entry.error = error;
          if (!sockets.has(id)) reject(error);
          wake();
        });
      });
    },

    write(socketId, bytes) {
      const entry = socketEntry(socketId);
      return new Promise((resolve, reject) => {
        entry.socket.write(Buffer.from(bytes), (error) => (error ? reject(error) : resolve()));
      });
    },

    /** Next received chunk, or null once the entry closed the connection. */
    async read(socketId) {
      const entry = socketEntry(socketId);
      const deadline = Date.now() + READ_TIMEOUT_MS;
      while (entry.chunks.length === 0) {
        if (entry.error) throw entry.error;
        if (entry.ended) return null;
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw hostError('timeout', 'Pairing entry stopped answering');
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, remaining);
          entry.waiter = () => { clearTimeout(timer); resolve(); };
        });
      }
      return new Uint8Array(Buffer.concat(entry.chunks.splice(0)));
    },

    close(socketId) {
      const entry = sockets.get(socketId);
      if (!entry) return;
      sockets.delete(socketId);
      entry.socket.destroy();
    },

    /** Starts SPAKE2 as side A with the identities fixed by the channel (task brief §6.3). */
    spake2Start(password, channel) {
      if (typeof password !== 'string' || !/^[0-9A-HJKMNP-TV-Z]{8}$/.test(password)) throw hostError('invalid', 'Invalid pairing password');
      if (typeof channel !== 'string' || !/^[0-9A-HJKMNP-TV-Z]{4}$/.test(channel)) throw hostError('invalid', 'Invalid pairing channel');
      const encoder = new TextEncoder();
      const { state, message } = native.spake2Start(
        'A',
        encoder.encode(password),
        encoder.encode(`abu-pair/1 client ${channel}`),
        encoder.encode(`abu-pair/1 server ${channel}`),
      );
      const id = nextId++;
      handshakes.set(id, { state, channel, keys: null });
      return { handshakeId: id, message };
    },

    spake2Finish(handshakeId, peerMessage) {
      const entry = handshake(handshakeId);
      if (entry.keys) throw hostError('invalid', 'SPAKE2 already finished');
      entry.keys = native.spake2Finish(entry.state, peerMessage);
      return { confirmation: entry.keys.confirmation };
    },

    /** Constant-time comparison of the server's confirmation value. */
    checkConfirmation(handshakeId, peerConfirmation) {
      const expected = Buffer.from(finishedKeys(handshakeId).expectedPeerConfirmation);
      const received = Buffer.from(peerConfirmation);
      return received.length === expected.length && timingSafeEqual(received, expected);
    },

    seal(handshakeId, plaintext) {
      return native.sealPairMessage(finishedKeys(handshakeId).sealKey, 'toServer', plaintext);
    },

    unseal(handshakeId, nonce, ciphertext) {
      return native.openPairMessage(finishedKeys(handshakeId).sealKey, 'toClient', nonce, ciphertext);
    },

    dispose(handshakeId) {
      handshakes.delete(handshakeId);
    },

    disposeAll() {
      for (const id of [...sockets.keys()]) this.close(id);
      handshakes.clear();
    },
  };
}

module.exports = { createPairingHost };
