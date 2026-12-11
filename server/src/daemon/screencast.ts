import { MAX_SCREEN_FRAME_BYTES, RpcErrorCode, ScreencastFrameHeaderSchema, type methods } from '@abu/protocol';
import type { z } from 'zod';

type BrowserInput = z.output<(typeof methods)['browser.takeover.input']['params']>['input'];
export type ScreenContext = { url: string; focusOrigin: string | null };

/** The input was aimed at a frame other than the one now shown; nothing reached the page. */
class FocusChanged extends Error {
  readonly code = RpcErrorCode.focusChanged;

  constructor() {
    super('focusChanged');
    this.name = 'FocusChanged';
  }
}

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
  private pending?: { id: number; focusOrigin: string | null; acknowledged(): void };
  private started = false;
  private displayed?: { id: number; focusOrigin: string | null };
  private readonly context: () => Promise<ScreenContext>;
  private readonly documentVersion: () => number;

  constructor(session: CastSession, context: () => Promise<ScreenContext>, documentVersion: () => number) {
    this.session = session;
    this.context = context;
    this.documentVersion = documentVersion;
  }

  acknowledge(id: number) {
    if (!this.pending || id !== this.pending.id) throw new Error('Unexpected browser frame acknowledgement');
    this.displayed = this.pending;
    this.pending.acknowledged();
    this.pending = undefined;
  }

  async input(input: BrowserInput) {
    if (input.kind === 'frameAck') return this.acknowledge(input.frameId);
    const { kind, frameId, ...params } = input;
    const displayed = this.displayed;
    if (!displayed) throw new Error('The browser is not being displayed');
    if (frameId !== displayed.id) throw new FocusChanged();
    // Characters go only to the website the confirmed frame named as focused.
    const typesText = input.kind === 'text' || (input.kind === 'key' && (input.text !== undefined || input.type === 'char'));
    if (typesText && (!displayed.focusOrigin || (await this.observe()).value?.focusOrigin !== displayed.focusOrigin ||
      this.displayed !== displayed)) {
      throw new FocusChanged();
    }
    const methods = { mouse: 'Input.dispatchMouseEvent', key: 'Input.dispatchKeyEvent', text: 'Input.insertText' } as const;
    await this.session.send(methods[kind], params);
  }

  private async observe() {
    const version = this.documentVersion();
    const [result] = await Promise.allSettled([this.context()]);
    if (version !== this.documentVersion()) return { version };
    if (result.status === 'rejected') throw result.reason;
    return { version, value: result.value };
  }

  async serve(write: (bytes: Uint8Array) => Promise<void>, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.started) throw new Error('The screencast has already started');
    this.started = true;
    const frames: { frame: Frame; context: Promise<[PromiseSettledResult<Awaited<ReturnType<Screencast['observe']>>>]> }[] = [];
    let wake = Promise.withResolvers<void>();
    let closed = false;
    let disconnected = false;
    let overflow = false;
    const stop = () => {
      closed = true;
      this.displayed = undefined;
      wake.resolve();
      this.pending?.acknowledged();
      this.pending = undefined;
    };
    const receive = (frame: Frame) => {
      if (frames.length >= 3 || frame.data.length > 4 * Math.ceil(MAX_SCREEN_FRAME_BYTES / 3)) {
        overflow = true;
        stop();
        return;
      }
      if (closed) return;
      frames.push({ frame, context: Promise.allSettled([this.observe()]) });
      wake.resolve();
    };
    const disconnect = () => { disconnected = true; stop(); };
    this.session.on('Page.screencastFrame', receive);
    this.session.on('close', disconnect);
    signal.addEventListener('abort', stop, { once: true });
    try {
      await this.session.send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: 800 });
      while (!closed) {
        const queued = frames.shift();
        if (!queued) {
          wake = Promise.withResolvers<void>();
          await wake.promise;
          continue;
        }
        const { frame } = queued;
        const [observed] = await queued.context;
        if (closed) break;
        if (observed.status === 'rejected') throw observed.reason;
        if (!observed.value.value || observed.value.version !== this.documentVersion()) {
          await this.session.send('Page.screencastFrameAck', { sessionId: frame.sessionId });
          continue;
        }
        const bytes = Buffer.from(frame.data, 'base64');
        const header = ScreencastFrameHeaderSchema.parse({ frameId: ++this.frameId, size: bytes.length,
          width: frame.metadata.deviceWidth, height: frame.metadata.deviceHeight, ...observed.value.value });
        const ack = Promise.withResolvers<void>();
        this.pending = { id: header.frameId, focusOrigin: header.focusOrigin, acknowledged: ack.resolve };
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
      await Promise.all(frames.map(queued => queued.context));
      if (!disconnected) await this.session.send('Page.stopScreencast');
    }
  }
}
