import { MAX_SCREEN_FRAME_BYTES, RpcErrorCode, ScreencastFrameHeaderSchema, type methods } from '@abu/protocol';
import type { z } from 'zod';
import { RpcError } from '../../../sidecar/src/protocol';

type BrowserInput = z.output<(typeof methods)['browser.takeover.input']['params']>['input'];

/** Text, or a key event that types a character, as it is written into one field. */
export interface FieldInput {
  type: 'text' | 'keyDown' | 'rawKeyDown' | 'keyUp' | 'char';
  text: string;
  key?: string;
  code?: string;
  modifiers?: number;
  autoRepeat?: boolean;
}

/** The element that had the focus in a shown frame; the body when the document focused no element. */
export interface FocusedField {
  /** The element takes typed text: characters reach it through `write`. */
  readonly text: boolean;
  /** Writes into the element while it holds the focus; false once it is gone, takes no text or lost the focus. */
  write(input: FieldInput): Promise<boolean>;
  /** The element still holds the focus and still takes no typed text. */
  holdsFocus(): Promise<boolean>;
}

export type ScreenContext = { url: string; focusOrigin: string | null; field: FocusedField | null };

const screenDocuments = new WeakMap<ScreenContext, () => boolean>();

/** Associates a screen observation with a synchronous check that the observed document is still on the page. */
export function bindScreenDocument(context: ScreenContext, sameDocument: () => boolean): ScreenContext {
  screenDocuments.set(context, sameDocument);
  return context;
}

/** Text and the key events of a character without Alt, Control or Meta; the field receives them instead of the page. */
function fieldInput(input: Exclude<BrowserInput, { kind: 'frameAck' | 'mouse' }>): FieldInput | undefined {
  if (input.kind === 'text') return { type: 'text', text: input.text };
  const text = input.text ?? '';
  const character = ((input.modifiers ?? 0) & 7) === 0 && Array.from(input.key).length === 1;
  if (!text && input.type !== 'char' && !character) return undefined;
  return { type: input.type, text, key: input.key, code: input.code, modifiers: input.modifiers, autoRepeat: input.autoRepeat };
}

/** The input was aimed at a frame other than the one now shown; nothing reached the page. */
class FocusChanged extends RpcError {
  constructor() {
    super(RpcErrorCode.focusChanged, 'focusChanged');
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
  send(method: 'Input.dispatchMouseEvent' | 'Input.dispatchKeyEvent', params: Record<string, unknown>): Promise<unknown>;
}

/** Consecutive frames whose page changed while it was read, after which the screen ends with that error. */
const MAX_CHANGED_READS = 50;
/**
 * How long Chromium may hold a picture newer than the one shown before the screen ends. A page that does not change
 * gets no new picture from Chromium and keeps its screen; a page that navigates or loads counts no time meanwhile,
 * and a picture passed over because its documents changed while it was read starts no count.
 */
export const SCREEN_STALL_MS = 10_000;
/**
 * After a picture was passed over, how long the screen waits for Chromium's next one before it asks for a new one: a
 * page that holds still sends none by itself.
 */
export const SCREEN_REFRESH_MS = 200;

/** A page the screen shows: its CDP session, what the screen reads from it and its document version. */
export interface ScreenSource {
  session: CastSession;
  context: () => Promise<ScreenContext>;
  documentVersion: () => number;
  /** The page's top document is navigating or loading. */
  navigating: () => boolean;
  /**
   * A window opened while the screen was shown. Its session closing leaves the screen waiting for the page it
   * returns to; the session of any other page closing ends the screen.
   */
  opened: boolean;
  /** The page closed; its session takes no more requests, even before it reports that it closed. */
  closed(): boolean;
  /** `error` says that this opened window closed before it answered. */
  closedBefore(error: unknown): boolean;
  /**
   * An input of the person is reaching the page; `pressed` tells a press of a mouse button or a key, or text. The
   * returned function is called once the input was applied.
   */
  received: (pressed: boolean) => () => void;
}

interface Shown {
  id: number;
  field: FocusedField | null;
  session: CastSession;
  source: ScreenSource;
  version: number;
  sameDocument?: () => boolean;
  received: ScreenSource['received'];
}

const SCREENCAST = { format: 'jpeg', quality: 60, maxWidth: 800 } as const;

/** Waits for a page's answer. A window that closes first, as one closed by the person's own click, has none to give. */
async function answered(source: ScreenSource, answer: Promise<unknown>): Promise<void> {
  const [result] = await Promise.allSettled([answer]);
  if (result.status === 'rejected' && !source.closedBefore(result.reason)) throw result.reason;
}

/** The desktop acknowledges wire frame IDs. Chromium acknowledges CDP session IDs. */
export class Screencast {
  private source: ScreenSource;
  private frameId = 0;
  private pending?: Shown & { acknowledged(): void };
  private started = false;
  private serving = false;
  private moved = false;
  /** The frame the desktop was confirming when the screen moved to another page. */
  private left?: number;
  private wake?: () => void;
  private displayed?: Shown;
  /** Settles when the inputs that arrived so far have been applied. */
  private applied: Promise<unknown> = Promise.resolve();
  private readonly pageChanged: (error: unknown) => boolean;

  /** `pageChanged` tells a read that failed because the page changed under it; that frame is skipped. */
  constructor(session: CastSession, context: () => Promise<ScreenContext>, documentVersion: () => number,
    pageChanged: (error: unknown) => boolean, navigating: () => boolean, received: ScreenSource['received']) {
    this.source = { session, context, documentVersion, navigating, opened: false, closed: () => false,
      closedBefore: () => false, received };
    this.pageChanged = pageChanged;
  }

  /** Moves the screen to another page. Frames of the page it leaves are no longer shown, and input aimed at them is refused. */
  show(source: ScreenSource) {
    this.source = source;
    this.moved = true;
    this.displayed = undefined;
    this.left = this.pending?.id;
    this.pending?.acknowledged();
    this.pending = undefined;
    this.wake?.();
  }

  acknowledge(id: number) {
    // The desktop may still confirm the frame it was shown when the screen moved; that frame takes no input.
    if (id === this.left) {
      this.left = undefined;
      return;
    }
    if (!this.pending || id !== this.pending.id) throw new RpcError(RpcErrorCode.invalidRequest, 'Unexpected browser frame acknowledgement');
    this.displayed = this.pending;
    this.pending.acknowledged();
    this.pending = undefined;
  }

  async input(input: BrowserInput) {
    if (input.kind === 'frameAck') return this.acknowledge(input.frameId);
    // Writing text into a field takes several browser commands: each input waits for the ones before it, so keys,
    // characters and clicks reach the page in the order the person made them.
    const turn = this.applied.then(() => this.apply(input));
    this.applied = Promise.allSettled([turn]);
    return turn;
  }

  private sameDisplayedDocument(displayed: Shown): boolean {
    if (displayed.source !== this.source || displayed.source.closed()) return false;
    if (displayed.sameDocument) return displayed.sameDocument();
    return displayed.source.documentVersion() === displayed.version;
  }

  private async apply(input: Exclude<BrowserInput, { kind: 'frameAck' }>) {
    const displayed = this.displayed;
    if (!displayed) throw this.moved && this.serving ? new FocusChanged() : new RpcError(RpcErrorCode.invalidRequest, 'The browser is not being displayed');
    if (input.frameId !== displayed.id) throw new FocusChanged();
    await answered(displayed.source, this.deliver(displayed, input));
  }

  private async deliver(displayed: Shown, input: Exclude<BrowserInput, { kind: 'frameAck' }>) {
    if (input.kind !== 'mouse' && !this.sameDisplayedDocument(displayed)) throw new FocusChanged();
    // Characters go to the element the confirmed frame showed focused, and only while it holds the focus.
    const typed = input.kind === 'mouse' ? undefined : fieldInput(input);
    const pressed = input.kind === 'text' || input.type === 'mousePressed' || input.type === 'keyDown' || input.type === 'rawKeyDown';
    if (typed) {
      const field = displayed.field;
      if (!field) throw new FocusChanged();
      if (field.text) {
        const applied = displayed.received(pressed);
        try {
          if (!await field.write(typed)) throw new FocusChanged();
        } finally { applied(); }
        return;
      }
      // A control, or the page with no element focused, takes the key itself. Known limit: the check and the key are
      // two browser commands, so a page that moves its focus to a text field in between receives that key there. Such
      // a page reads every key of its own document anyway, and characters are rarely typed on a control.
      if (input.kind === 'text' || !await field.holdsFocus()) throw new FocusChanged();
    }
    if (input.kind === 'text') throw new Error('Text input reaches the page only through its field');
    const { kind, frameId: _frameId, ...params } = input;
    if (kind === 'key' && !this.sameDisplayedDocument(displayed)) throw new FocusChanged();
    const applied = displayed.received(pressed);
    try {
      await displayed.session.send(kind === 'mouse' ? 'Input.dispatchMouseEvent' : 'Input.dispatchKeyEvent', params);
    } finally { applied(); }
  }

  private async observe(source: ScreenSource) {
    const version = source.documentVersion();
    const [result] = await Promise.allSettled([source.context()]);
    if (version !== source.documentVersion()) return { version };
    if (result.status === 'rejected') throw result.reason;
    return { version, value: result.value };
  }

  async serve(write: (bytes: Uint8Array) => Promise<void>, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.started) throw new Error('The screencast has already started');
    this.started = true;
    this.serving = true;
    const frames: { frame: Frame; source: ScreenSource;
      context: Promise<[PromiseSettledResult<Awaited<ReturnType<Screencast['observe']>>>]> }[] = [];
    let wake = Promise.withResolvers<void>();
    const halted = Promise.withResolvers<'halted'>();
    let closed = false;
    let overflow = false;
    let stalled = false;
    let stall: ReturnType<typeof setTimeout> | undefined;
    let changedReads = 0;
    // A picture was passed over and none shown since; a still page needs Chromium asked for a new one.
    let refresh = false;
    // Sources whose session closed; nothing more is sent to them.
    const gone = new Set<ScreenSource>();
    const open = (source: ScreenSource) => !gone.has(source) && !source.closed();
    const stop = () => {
      closed = true;
      this.serving = false;
      this.displayed = undefined;
      wake.resolve();
      halted.resolve('halted');
      this.pending?.acknowledged();
      this.pending = undefined;
    };
    // The screen falls behind from the first picture it has not shown; time the page spends navigating is not counted.
    const expire = () => {
      if (this.source.navigating()) {
        stall = setTimeout(expire, SCREEN_STALL_MS);
        return;
      }
      stalled = true;
      stop();
    };
    const listen = (source: ScreenSource) => {
      const receive = (frame: Frame) => {
        if (frames.length >= 3 || frame.data.length > 4 * Math.ceil(MAX_SCREEN_FRAME_BYTES / 3)) {
          overflow = true;
          stop();
          return;
        }
        if (closed) return;
        if (!source.navigating()) stall ??= setTimeout(expire, SCREEN_STALL_MS);
        frames.push({ frame, source, context: Promise.allSettled([this.observe(source)]) });
        wake.resolve();
      };
      const disconnect = () => {
        gone.add(source);
        if (!source.opened) stop();
      };
      source.session.on('Page.screencastFrame', receive);
      source.session.on('close', disconnect);
      return () => {
        source.session.off('Page.screencastFrame', receive);
        source.session.off('close', disconnect);
      };
    };
    let shown = this.source;
    let unlisten = listen(shown);
    this.wake = () => wake.resolve();
    signal.addEventListener('abort', stop, { once: true });
    try {
      await answered(shown, shown.session.send('Page.startScreencast', SCREENCAST));
      while (!closed) {
        if (this.source !== shown) {
          unlisten();
          const left = shown;
          const dropped = frames.splice(0);
          await Promise.all(dropped.map(queued => queued.context));
          if (open(left)) await answered(left, left.session.send('Page.stopScreencast'));
          shown = this.source;
          unlisten = listen(shown);
          await answered(shown, shown.session.send('Page.startScreencast', SCREENCAST));
          continue;
        }
        const queued = frames.shift();
        if (!queued) {
          wake = Promise.withResolvers<void>();
          if (!refresh) {
            await wake.promise;
            continue;
          }
          const timer = setTimeout(() => wake.resolve(), SCREEN_REFRESH_MS);
          await wake.promise;
          clearTimeout(timer);
          if (!closed && refresh && !frames.length && this.source === shown && open(shown)) {
            // A new screencast starts with the picture the page shows now.
            refresh = false;
            await answered(shown, shown.session.send('Page.stopScreencast'));
            await answered(shown, shown.session.send('Page.startScreencast', SCREENCAST));
          }
          continue;
        }
        const { frame, source } = queued;
        const [observed] = await Promise.race([queued.context, halted.promise.then(() => [undefined] as const)]);
        if (closed || !observed) break;
        if (source !== this.source) continue;
        if (observed.status === 'rejected' && source.opened && (source.closed() || source.closedBefore(observed.reason))) {
          clearTimeout(stall);
          stall = undefined;
          continue;
        }
        if (observed.status === 'rejected' && (!this.pageChanged(observed.reason) || ++changedReads >= MAX_CHANGED_READS)) {
          throw observed.reason;
        }
        if (observed.status === 'rejected' || !observed.value.value || observed.value.version !== source.documentVersion()) {
          // The picture was taken while the page's documents changed; the screen has not fallen behind by it.
          clearTimeout(stall);
          stall = frames.length && !source.navigating() ? setTimeout(expire, SCREEN_STALL_MS) : undefined;
          refresh = true;
          if (open(source)) await answered(source, source.session.send('Page.screencastFrameAck', { sessionId: frame.sessionId }));
          continue;
        }
        changedReads = 0;
        refresh = false;
        clearTimeout(stall);
        stall = undefined;
        const bytes = Buffer.from(frame.data, 'base64');
        const contextValue = observed.value.value;
        const { url, focusOrigin, field } = contextValue;
        const header = ScreencastFrameHeaderSchema.parse({ frameId: ++this.frameId, size: bytes.length,
          width: frame.metadata.deviceWidth, height: frame.metadata.deviceHeight, url, focusOrigin });
        const ack = Promise.withResolvers<void>();
        this.pending = {
          id: header.frameId,
          field,
          session: source.session,
          source,
          version: observed.value.version,
          sameDocument: screenDocuments.get(contextValue),
          received: source.received,
          acknowledged: ack.resolve,
        };
        await write(Buffer.concat([Buffer.from(JSON.stringify(header) + '\n'), bytes]));
        await ack.promise;
        if (!closed && source === this.source && open(source)) {
          await answered(source, source.session.send('Page.screencastFrameAck', { sessionId: frame.sessionId }));
        }
      }
      if (overflow) throw new Error('Chromium exceeded the screencast frame limit');
      if (stalled) throw new Error(`The browser screen showed no new frame for ${SCREEN_STALL_MS} ms`);
    } finally {
      clearTimeout(stall);
      stop();
      this.wake = undefined;
      unlisten();
      signal.removeEventListener('abort', stop);
      await Promise.all(frames.map(queued => queued.context));
      if (open(shown)) await answered(shown, shown.session.send('Page.stopScreencast'));
    }
  }
}
