'use strict';

const { bulkHeaderSchema } = require('../../protocol/src/index.ts');
const { ScreencastFrameHeaderSchema } = require('../../protocol/src/screencast.ts');
const { wireRendererResourceCleanup } = require('../rendererLifecycle.cjs');

function hostError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** A bulk stream carries a header line and exactly size JPEG bytes per frame. */
async function* readScreenFrames(stream, chunkSize, maxLineBytes) {
  let pending = Buffer.alloc(0);
  for (;;) {
    const parts = [];
    let length = 0;
    for (;;) {
      if (!pending.length) {
        const bytes = await stream.read(chunkSize);
        if (bytes === null && !length) return;
        if (!bytes?.length) throw new Error('Incomplete screen frame header');
        pending = Buffer.from(bytes);
      }
      const end = pending.indexOf(10);
      const part = end < 0 ? pending : pending.subarray(0, end);
      length += part.length;
      if (length > maxLineBytes) throw new Error('Screen frame header exceeds the line limit');
      parts.push(part);
      pending = pending.subarray(end < 0 ? pending.length : end + 1);
      if (end >= 0) break;
    }
    const header = ScreencastFrameHeaderSchema.parse(JSON.parse(Buffer.concat(parts, length).toString('utf8')));
    const jpeg = Buffer.alloc(header.size);
    let offset = pending.copy(jpeg);
    pending = pending.subarray(offset);
    while (offset < jpeg.length) {
      const bytes = await stream.read(Math.min(chunkSize, jpeg.length - offset));
      if (!bytes?.length || bytes.length > jpeg.length - offset) throw new Error('Incomplete or invalid screen frame body');
      jpeg.set(bytes, offset);
      offset += bytes.length;
    }
    yield { header, jpeg };
  }
}

/** Main-to-renderer events of a takeover's screen stream: a frame, its end, or its failure. */
const CLOUD_TAKEOVER_EVENT_CHANNEL = 'abu:cloud-takeover-event';

/**
 * Calls `gone` once the renderer document that owns a stream can no longer show it: the page
 * is replaced (a reload), its process ends, or its WebContents is destroyed.
 * @returns {() => void} removes the listeners
 */
function watchOwner(owner, gone) {
  const unwire = wireRendererResourceCleanup(owner, gone);
  owner.on('render-process-gone', gone);
  owner.on('destroyed', gone);
  return () => {
    unwire();
    owner.removeListener('render-process-gone', gone);
    owner.removeListener('destroyed', gone);
  };
}

/**
 * The screen streams of browser takeovers. Each frame is checked and sent to the renderer that
 * opened the stream; its frameId is kept, so input over `abu/1` can name only a frame that
 * renderer was sent. A stream ends when that renderer closes it or goes away, when the server
 * ends it, or when every stream is closed (the server is forgotten, the app quits).
 *
 * @param {{
 *   screencast: (server: unknown, header: { transferId: string, kind: 'screencast', offset: number }, signal: AbortSignal) => AsyncIterable<{ header: unknown, jpeg: Uint8Array }>,
 * }} options
 */
function createTakeoverHost(options) {
  /** @type {Map<string, { controller: AbortController, receivedFrameIds: Set<number>, lastFrameId: number, notifyOnAbort: boolean, loop: Promise<void> }>} */
  const sessions = new Map();

  /** Ends a stream; `notify` tells its renderer, which did not ask for the end, that it ended. */
  async function end(transferId, notify) {
    const session = sessions.get(transferId);
    if (!session) return;
    sessions.delete(transferId);
    session.notifyOnAbort = notify;
    session.controller.abort();
    await session.loop;
  }

  /**
   * @param {import('electron').WebContents} owner the renderer that opened the stream
   */
  function open(server, header, owner) {
    const offer = bulkHeaderSchema.parse(header);
    if (offer.kind !== 'screencast' || offer.offset !== 0) {
      throw hostError('invalid', 'Invalid screen transfer');
    }
    if (sessions.has(offer.transferId)) {
      throw hostError('invalid', 'Browser takeover transfer is already open');
    }
    if (!owner || owner.isDestroyed()) throw hostError('invalid', 'The takeover has no window to show it');
    const { transferId } = offer;
    const send = (event) => {
      if (!owner.isDestroyed()) owner.send(CLOUD_TAKEOVER_EVENT_CHANNEL, { transferId, ...event });
    };
    const controller = new AbortController();
    const session = { controller, receivedFrameIds: new Set(), lastFrameId: -1, notifyOnAbort: false, loop: Promise.resolve() };
    sessions.set(transferId, session);
    const unwatch = watchOwner(owner, () => { void end(transferId, false); });
    session.loop = (async () => {
      try {
        for await (const frame of options.screencast(server, offer, controller.signal)) {
          if (controller.signal.aborted) break;
          const parsedHeader = ScreencastFrameHeaderSchema.parse(frame?.header);
          if (!(frame?.jpeg instanceof Uint8Array) || frame.jpeg.byteLength !== parsedHeader.size) {
            throw hostError('invalid', 'Invalid screen frame body');
          }
          if (parsedHeader.frameId <= session.lastFrameId) {
            throw hostError('invalid', 'Out-of-order screen frameId');
          }
          session.lastFrameId = parsedHeader.frameId;
          session.receivedFrameIds.add(parsedHeader.frameId);
          send({ type: 'frame', header: parsedHeader, jpeg: frame.jpeg });
        }
        if (!controller.signal.aborted || session.notifyOnAbort) send({ type: 'closed' });
      } catch (error) {
        if (!controller.signal.aborted) send({ type: 'error', message: error instanceof Error ? error.message : String(error) });
        else if (session.notifyOnAbort) send({ type: 'closed' });
      } finally {
        unwatch();
        if (sessions.get(transferId) === session) sessions.delete(transferId);
      }
    })();
    return { transferId };
  }

  function assertInput(transferId, input) {
    if (typeof transferId !== 'string' || !sessions.has(transferId)) {
      throw hostError('invalid', 'Unknown browser takeover transfer');
    }
    const session = sessions.get(transferId);
    if (!input || typeof input !== 'object' || !Number.isSafeInteger(input.frameId) || !session.receivedFrameIds.has(input.frameId)) {
      throw hostError('invalid', 'Unknown browser takeover frameId');
    }
  }

  /** The renderer closes its own stream; a stream that already ended is no error. */
  async function close(transferId) {
    if (typeof transferId !== 'string' || transferId.length === 0) {
      throw hostError('invalid', 'Invalid transfer id');
    }
    await end(transferId, false);
    return null;
  }

  async function closeAll() {
    await Promise.all([...sessions.keys()].map((id) => end(id, true)));
  }

  return { open, assertInput, close, closeAll };
}

module.exports = { CLOUD_TAKEOVER_EVENT_CHANNEL, createTakeoverHost, readScreenFrames };
