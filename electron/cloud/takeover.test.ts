import { EventEmitter } from 'node:events';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLOUD_TAKEOVER_EVENT_CHANNEL, createTakeoverHost, readScreenFrames } from './takeover.cjs';
import { cloudReply, createCloudHost, createLinkHost } from './linkHost.cjs';

const SERVER = {
  deviceId: 'desktop-1',
  serverId: 'office',
  serverName: 'Office',
  serverEndpointId: 'endpoint-1',
};

const HEADER = { transferId: 'screen-1', kind: 'screencast' as const, offset: 0 };

/** The renderer that opened a stream: what it was sent, and the lifecycle events Electron gives it. */
class FakeOwner extends EventEmitter {
  sent: unknown[] = [];
  destroyed = false;
  isDestroyed() { return this.destroyed; }
  send(channel: string, event: unknown) {
    expect(channel).toBe(CLOUD_TAKEOVER_EVENT_CHANNEL);
    this.sent.push(event);
  }
  lifecycleListeners() {
    return ['did-start-navigation', 'render-process-gone', 'destroyed'].map((name) => this.listenerCount(name));
  }
}

function makeFrameBytes(
  header: { frameId: number; width: number; height: number; url: string; focusOrigin: string | null },
  jpeg: number[],
): Buffer {
  const body = Buffer.from(jpeg);
  const full = { ...header, size: body.length };
  return Buffer.concat([Buffer.from(JSON.stringify(full) + '\n'), body]);
}

/** A bulk connection whose stream waits for its next frame until the connection is closed. */
function waitingBulkNative() {
  const state = { connectionClosed: false, endpointClosed: false };
  const readPending = Promise.withResolvers<Uint8Array | null>();
  const stream = {
    write: vi.fn(async () => {}),
    read: vi.fn(() => readPending.promise),
  };
  const native = {
    LinkEndpoint: {
      bind: async () => ({
        connect: async () => ({
          openBi: async () => stream,
          close: () => {
            state.connectionClosed = true;
            readPending.resolve(null);
          },
        }),
        close: async () => {
          state.endpointClosed = true;
        },
      }),
    },
  };
  return { native, stream, state };
}

describe('electron/cloud/takeover', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('sends each checked frame to the renderer that opened the stream and accepts input only for frames it was sent', async () => {
    const owner = new FakeOwner();
    const secondReady = Promise.withResolvers<void>();
    const releaseSecond = Promise.withResolvers<void>();
    const frame1 = {
      header: { frameId: 1, size: 3, width: 800, height: 600, url: 'https://shop.example/login', focusOrigin: 'https://shop.example' },
      jpeg: new Uint8Array([0xff, 0xd8, 0xff]),
    };
    const frame2 = {
      header: { frameId: 2, size: 2, width: 800, height: 600, url: 'https://shop.example/home', focusOrigin: null },
      jpeg: new Uint8Array([0x01, 0x02]),
    };

    const takeover = createTakeoverHost({
      async *screencast(_server, _header, signal) {
        yield frame1;
        secondReady.resolve();
        await Promise.race([
          releaseSecond.promise,
          new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true })),
        ]);
        if (signal.aborted) return;
        yield frame2;
      },
    });

    takeover.open(SERVER, HEADER, owner);
    await secondReady.promise;

    expect(owner.sent).toEqual([
      { transferId: 'screen-1', type: 'frame', header: frame1.header, jpeg: frame1.jpeg },
    ]);

    expect(() => takeover.assertInput('screen-1', { kind: 'frameAck', frameId: 1 })).not.toThrow();
    expect(() => takeover.assertInput('screen-1', { kind: 'frameAck', frameId: 2 })).toThrow(/frameId/i);
    expect(() => takeover.assertInput('unknown-transfer', { kind: 'frameAck', frameId: 1 })).toThrow(/transfer/i);

    releaseSecond.resolve();
    await takeover.close('screen-1');
    expect(() => takeover.assertInput('screen-1', { kind: 'frameAck', frameId: 1 })).toThrow(/transfer/i);
    expect(owner.sent.filter((event) => (event as { type: string }).type !== 'frame')).toEqual([]);
    expect(owner.lifecycleListeners()).toEqual([0, 0, 0]);
  });

  it('refuses to open a stream with no live window to show it', () => {
    const takeover = createTakeoverHost({ async *screencast() {} });
    const gone = new FakeOwner();
    gone.destroyed = true;
    expect(() => takeover.open(SERVER, HEADER, gone)).toThrow(/window/);
    expect(() => takeover.open(SERVER, HEADER, null)).toThrow(/window/);
  });

  it('rejects duplicate or out-of-order frameId headers and tells the renderer', async () => {
    const owner = new FakeOwner();
    const takeover = createTakeoverHost({
      async *screencast() {
        yield {
          header: { frameId: 2, size: 2, width: 800, height: 600, url: 'https://shop.example/', focusOrigin: null },
          jpeg: new Uint8Array([1, 2]),
        };
        yield {
          header: { frameId: 2, size: 2, width: 800, height: 600, url: 'https://shop.example/', focusOrigin: null },
          jpeg: new Uint8Array([3, 4]),
        };
      },
    });

    takeover.open(SERVER, HEADER, owner);
    await vi.waitFor(() => expect(owner.sent).toHaveLength(2));
    expect(owner.sent[1]).toMatchObject({ type: 'error', transferId: 'screen-1' });
    expect(owner.lifecycleListeners()).toEqual([0, 0, 0]);
  });

  it('tells the renderer when the server ends the stream', async () => {
    const owner = new FakeOwner();
    const takeover = createTakeoverHost({ async *screencast() {} });
    takeover.open(SERVER, HEADER, owner);
    await vi.waitFor(() => expect(owner.sent).toEqual([{ transferId: 'screen-1', type: 'closed' }]));
    expect(owner.lifecycleListeners()).toEqual([0, 0, 0]);
  });

  it('releases the bulk stream and closes the connection immediately when the renderer closes it', async () => {
    const { native, stream, state } = waitingBulkNative();
    const linkHost = createLinkHost(native as never, { deviceSeed: () => Buffer.alloc(32, 1) });
    const owner = new FakeOwner();
    const takeover = createTakeoverHost({
      screencast: (server, header, signal) => linkHost.screencast(server, header, signal),
    });

    takeover.open(SERVER, HEADER, owner);
    await vi.waitFor(() => expect(stream.read).toHaveBeenCalledTimes(1));

    await takeover.close('screen-1');
    expect(state).toEqual({ connectionClosed: true, endpointClosed: true });
    expect(owner.sent).toEqual([]);
    expect(owner.lifecycleListeners()).toEqual([0, 0, 0]);
  });

  it.each([
    ['its page reloads', (owner: FakeOwner) => owner.emit('did-start-navigation', {}, 'app://abu/index.html', false, true)],
    ['its renderer process ends', (owner: FakeOwner) => owner.emit('render-process-gone', {}, { reason: 'crashed' })],
    ['its window is destroyed', (owner: FakeOwner) => { owner.destroyed = true; owner.emit('destroyed'); }],
  ])('releases the bulk stream when %s', async (_name, leave) => {
    const { native, stream, state } = waitingBulkNative();
    const linkHost = createLinkHost(native as never, { deviceSeed: () => Buffer.alloc(32, 1) });
    const owner = new FakeOwner();
    const takeover = createTakeoverHost({
      screencast: (server, header, signal) => linkHost.screencast(server, header, signal),
    });

    takeover.open(SERVER, HEADER, owner);
    await vi.waitFor(() => expect(stream.read).toHaveBeenCalledTimes(1));
    leave(owner);

    await vi.waitFor(() => expect(state).toEqual({ connectionClosed: true, endpointClosed: true }));
    await vi.waitFor(() => expect(owner.lifecycleListeners()).toEqual([0, 0, 0]));
    expect(() => takeover.assertInput('screen-1', { kind: 'frameAck', frameId: 0 })).toThrow(/transfer/i);
    expect(owner.sent).toEqual([]);
  });

  it('keeps the stream when only a frame inside the page navigates', async () => {
    const { native, stream, state } = waitingBulkNative();
    const linkHost = createLinkHost(native as never, { deviceSeed: () => Buffer.alloc(32, 1) });
    const owner = new FakeOwner();
    const takeover = createTakeoverHost({
      screencast: (server, header, signal) => linkHost.screencast(server, header, signal),
    });

    takeover.open(SERVER, HEADER, owner);
    await vi.waitFor(() => expect(stream.read).toHaveBeenCalledTimes(1));
    owner.emit('did-start-navigation', {}, 'about:srcdoc', false, false);
    owner.emit('did-start-navigation', {}, 'app://abu/index.html#settings', true, true);
    expect(state.connectionClosed).toBe(false);

    await takeover.close('screen-1');
    expect(state.connectionClosed).toBe(true);
  });

  describe('through the abu:cloud actions', () => {
    function pairedDir(name: string) {
      const dir = join(process.cwd(), '.agent', name);
      tempDirs.push(dir);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'server.json'), JSON.stringify(SERVER));
      return dir;
    }

    it('enforces received frameId on browser.takeover.input sent over link.send', async () => {
      const dir = pairedDir('takeover-host-test');
      const sentLines: string[] = [];
      const waitClose = Promise.withResolvers<Uint8Array | null>();
      const framePacket = makeFrameBytes(
        { frameId: 5, width: 800, height: 600, url: 'https://bank.example/pay', focusOrigin: 'https://bank.example' },
        [0xff, 0xd8, 0xd9],
      );
      let bulkReads = 0;

      const native = {
        generateSecretKey: () => Buffer.alloc(32, 2),
        LinkEndpoint: {
          bind: async () => ({
            endpointId: 'desktop-pub',
            connect: async (_id: string, alpn: string) => {
              if (alpn === 'abu/1') {
                return {
                  openBi: async () => ({
                    write: async (bytes: Uint8Array) => {
                      sentLines.push(Buffer.from(bytes).toString('utf8'));
                    },
                    read: async () => null,
                  }),
                  closed: async () => ({ code: 0, reason: 'closed' }),
                  close: () => {},
                };
              }
              return {
                openBi: async () => ({
                  write: async () => {},
                  read: async () => {
                    bulkReads += 1;
                    if (bulkReads === 1) return framePacket;
                    return waitClose.promise;
                  },
                }),
                close: () => {
                  waitClose.resolve(null);
                },
              };
            },
            close: async () => {},
          }),
        },
      };

      const owner = new FakeOwner();
      const cloudHost = createCloudHost({
        native: native as never,
        appVersion: '0.62.0',
        dataDir: dir,
        secrets: { get: () => Buffer.alloc(32, 2).toString('base64'), set: () => {} },
      });

      try {
        const linkId = await cloudHost.dispatch('link.open', { serverId: 'office' });
        const inputLine = (id: number, frameId: number) => JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'browser.takeover.input',
          params: {
            conversationId: 'conv-1',
            transferId: 'screen-1',
            clientRequestId: `00000000-0000-4000-8000-00000000000${id}`,
            input: { kind: 'frameAck', frameId },
          },
        }) + '\n';
        await expect(cloudHost.dispatch('link.send', { linkId, line: inputLine(1, 5) })).rejects.toThrow(/transfer/i);

        await cloudHost.dispatch('takeover.open', { serverId: 'office', header: HEADER }, owner);
        await vi.waitFor(() => expect(owner.sent).toHaveLength(1));

        await expect(cloudHost.dispatch('link.send', { linkId, line: inputLine(2, 99) })).rejects.toThrow(/frameId/i);

        await cloudHost.dispatch('link.send', { linkId, line: inputLine(3, 5) });
        expect(sentLines).toEqual([inputLine(3, 5)]);

        // Input to a 「重新登录」 browser is held to the frames this window received, like a task's takeover.
        const reloginLine = (id: number, transferId: string, frameId: number) => JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'browserLogins.relogin.input',
          params: { transferId, clientRequestId: `00000000-0000-4000-8000-00000000000${id}`, input: { kind: 'frameAck', frameId } },
        }) + '\n';
        await expect(cloudHost.dispatch('link.send', { linkId, line: reloginLine(5, 'screen-1', 99) })).rejects.toThrow(/frameId/i);
        await expect(cloudHost.dispatch('link.send', { linkId, line: reloginLine(6, 'screen-9', 5) })).rejects.toThrow(/transfer/i);
        await cloudHost.dispatch('link.send', { linkId, line: reloginLine(7, 'screen-1', 5) });
        expect(sentLines).toEqual([inputLine(3, 5), reloginLine(7, 'screen-1', 5)]);

        await cloudHost.dispatch('takeover.close', { transferId: 'screen-1' });
        await expect(cloudHost.dispatch('link.send', { linkId, line: inputLine(4, 5) })).rejects.toThrow(/transfer/i);
        await expect(cloudHost.dispatch('link.send', { linkId, line: reloginLine(8, 'screen-1', 5) })).rejects.toThrow(/transfer/i);
        expect(owner.sent).toHaveLength(1);
      } finally {
        await cloudHost.dispose();
      }
    });

    it('closes the stream and tells the renderer when the server is forgotten', async () => {
      const dir = pairedDir('takeover-forget-test');
      const { native, stream, state } = waitingBulkNative();
      const owner = new FakeOwner();
      const cloudHost = createCloudHost({
        native: native as never,
        appVersion: '0.62.0',
        dataDir: dir,
        secrets: { get: () => Buffer.alloc(32, 2).toString('base64'), set: () => {} },
      });

      // The IPC handler passes the asking WebContents through cloudReply; it owns the stream.
      await expect(cloudReply(cloudHost, { action: 'takeover.open', request: { serverId: 'office', header: HEADER } }, owner))
        .resolves.toEqual({ ok: true, value: { transferId: 'screen-1' } });
      await vi.waitFor(() => expect(stream.read).toHaveBeenCalledTimes(1));
      expect(owner.lifecycleListeners()).toEqual([1, 1, 1]);
      await cloudHost.dispatch('server.forget');

      expect(state).toEqual({ connectionClosed: true, endpointClosed: true });
      expect(owner.sent).toEqual([{ transferId: 'screen-1', type: 'closed' }]);
      expect(owner.lifecycleListeners()).toEqual([0, 0, 0]);
      await cloudHost.dispose();
    });
  });

  it('rejects malformed screencast frame headers in readScreenFrames', async () => {
    const chunks = [Buffer.from(JSON.stringify({ frameId: -1, size: 1, width: 10, height: 10, url: 'https://a.example', focusOrigin: null }) + '\n')];
    const stream = { read: async () => chunks.shift() ?? null };
    await expect(readScreenFrames(stream, 1024, 4096).next()).rejects.toThrow();
  });
});
