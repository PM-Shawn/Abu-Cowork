import { ScreencastFrameHeaderSchema, type methods } from '@abu/protocol';
import type { z } from 'zod';

type BrowserInput = z.output<(typeof methods)['browser.takeover.input']['params']>['input'];

interface Frame {
  data: string;
  sessionId: number;
  metadata: { deviceWidth: number; deviceHeight: number };
}

interface CastSession {
  on(event: 'Page.screencastFrame', listener: (frame: Frame) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  off(event: 'Page.screencastFrame', listener: (frame: Frame) => void): unknown;
  off(event: 'close', listener: () => void): unknown;
  send(method: 'Page.startScreencast', params: { format: 'jpeg'; quality: number; maxWidth: number }): Promise<unknown>;
  send(method: 'Page.screencastFrameAck', params: { sessionId: number }): Promise<unknown>;
  send(method: 'Page.stopScreencast'): Promise<unknown>;
  send(method: 'Input.dispatchMouseEvent' | 'Input.dispatchKeyEvent' | 'Input.insertText', params: Record<string, unknown>): Promise<unknown>;
}

/** The desktop acknowledges wire frame IDs. Chromium acknowledges CDP session IDs. */
export class Screencast {
  private readonly session: CastSession;
  private frameId = 0;
  private pending?: { id: number; acknowledged(): void };
  private started = false;
  private acceptingInput = false;

  constructor(session: CastSession) {
    this.session = session;
  }

  acknowledge(id: number) {
    if (!this.pending || id !== this.pending.id) throw new Error('Unexpected browser frame acknowledgement');
    this.acceptingInput = true;
    this.pending.acknowledged();
    this.pending = undefined;
  }

  async input(input: BrowserInput) {
    if (input.kind === 'frameAck') return this.acknowledge(input.frameId);
    if (!this.acceptingInput) throw new Error('The browser is not being displayed');
    const { kind, ...params } = input;
    const methods = { mouse: 'Input.dispatchMouseEvent', key: 'Input.dispatchKeyEvent', text: 'Input.insertText' } as const;
    await this.session.send(methods[kind], params);
  }

  async serve(write: (bytes: Uint8Array) => Promise<void>, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.started) throw new Error('The screencast has already started');
    this.started = true;
    const frames: Frame[] = [];
    let wake = Promise.withResolvers<void>();
    let closed = false;
    let disconnected = false;
    let overflow = false;
    const stop = () => {
      closed = true;
      this.acceptingInput = false;
      wake.resolve();
      this.pending?.acknowledged();
      this.pending = undefined;
    };
    const receive = (frame: Frame) => {
      if (frames.length >= 3 || frame.data.length > 16 * 1024 * 1024) {
        overflow = true;
        stop();
        return;
      }
      frames.push(frame);
      wake.resolve();
    };
    const disconnect = () => { disconnected = true; stop(); };
    this.session.on('Page.screencastFrame', receive);
    this.session.on('close', disconnect);
    signal.addEventListener('abort', stop, { once: true });
    try {
      await this.session.send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: 800 });
      while (!closed) {
        const frame = frames.shift();
        if (!frame) {
          wake = Promise.withResolvers<void>();
          await wake.promise;
          continue;
        }
        const bytes = Buffer.from(frame.data, 'base64');
        const header = ScreencastFrameHeaderSchema.parse({ frameId: ++this.frameId, size: bytes.length,
          width: frame.metadata.deviceWidth, height: frame.metadata.deviceHeight });
        const ack = Promise.withResolvers<void>();
        this.pending = { id: header.frameId, acknowledged: ack.resolve };
        await write(Buffer.concat([Buffer.from(JSON.stringify(header) + '\n'), bytes]));
        await ack.promise;
        if (!closed) await this.session.send('Page.screencastFrameAck', { sessionId: frame.sessionId });
      }
      if (overflow) throw new Error('Chromium exceeded the screencast frame limit');
    } finally {
      stop();
      this.session.off('Page.screencastFrame', receive);
      this.session.off('close', disconnect);
      signal.removeEventListener('abort', stop);
      if (!disconnected) await this.session.send('Page.stopScreencast');
    }
  }
}
