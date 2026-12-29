import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { Screencast, type FieldInput, type ScreenContext, type ScreenSource } from './screencast';

/** The page of a test records no input of the person. */
const unrecorded: ScreenSource['received'] = () => () => {};
import { RpcErrorCode, ScreencastFrameHeaderSchema } from '@abu/protocol';

it('limits a JPEG to 12 MiB before reading its body', () => {
  const header = { frameId: 1, width: 1, height: 1, url: 'https://shop.example/', focusOrigin: null };
  expect(ScreencastFrameHeaderSchema.safeParse({ ...header, size: 12 * 2 ** 20 }).success).toBe(true);
  expect(ScreencastFrameHeaderSchema.safeParse({ ...header, size: 12 * 2 ** 20 + 1 }).success).toBe(false);
});

/** A field of the page under the frame; `takes` says whether it is still on the page and takes text. */
function field() {
  const written: FieldInput[] = [];
  const state = { takes: true };
  return { written, state, field: { text: true, write: async (input: FieldInput) => { if (state.takes) written.push(input); return state.takes; },
    holdsFocus: async () => false } };
}

it('waits for the desktop acknowledgement before delivering the next JPEG and types only into the confirmed field', async () => {
  const session = Object.assign(new EventEmitter(), { send: vi.fn(async () => {}) });
  const url = 'https://shop.example/';
  const signIn = field();
  const host = field();
  let context: ScreenContext = { url, focusOrigin: 'https://identity.example', field: signIn.field };
  const cast = new Screencast(session, async () => context, () => 1, () => false, () => false, unrecorded);
  const frames: Buffer[] = [];
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const abort = new AbortController();
  const transfer = cast.serve(async data => {
    frames.push(Buffer.from(data));
    (frames.length === 1 ? first : second).resolve();
  }, abort.signal);
  const packet = { sessionId: 3, data: 'AQI=', metadata: { deviceWidth: 640, deviceHeight: 480 } };
  session.emit('Page.screencastFrame', packet);
  await first.promise;
  // The page moves the focus to its own field after the first frame was taken.
  context = { url, focusOrigin: 'https://shop.example', field: host.field };
  session.emit('Page.screencastFrame', packet);
  await Promise.resolve();
  expect(frames).toHaveLength(1);
  const newline = frames[0].indexOf(10);
  expect(JSON.parse(frames[0].subarray(0, newline).toString())).toEqual({ frameId: 1, size: 2, width: 640, height: 480, url,
    focusOrigin: 'https://identity.example' });
  expect(frames[0].subarray(newline + 1)).toEqual(Buffer.from([1, 2]));
  await expect(cast.input({ kind: 'text', frameId: 1, text: 'example' })).rejects.toThrow();
  expect(() => cast.acknowledge(2)).toThrow();
  await cast.input({ kind: 'frameAck', frameId: 1 });
  await second.promise;
  expect(JSON.parse(frames[1].subarray(0, frames[1].indexOf(10)).toString()).focusOrigin).toBe('https://shop.example');
  await cast.input({ kind: 'mouse', frameId: 1, type: 'mousePressed', x: 120, y: 100, button: 'left' });
  await cast.input({ kind: 'key', frameId: 1, type: 'keyDown', key: 'Tab' });
  await cast.input({ kind: 'key', frameId: 1, type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 2 });
  await cast.input({ kind: 'key', frameId: 1, type: 'keyUp', key: 'Shift' });
  await cast.input({ kind: 'text', frameId: 1, text: '中文输入' });
  await cast.input({ kind: 'key', frameId: 1, type: 'keyDown', key: 'a', code: 'KeyA', text: 'a' });
  await cast.input({ kind: 'key', frameId: 1, type: 'keyUp', key: 'a', code: 'KeyA' });
  await cast.input({ kind: 'key', frameId: 1, type: 'char', key: 'b', text: 'b' });
  await cast.input({ kind: 'key', frameId: 1, type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r' });
  await expect(cast.input({ kind: 'mouse', frameId: 0, type: 'mouseMoved', x: 1, y: 1 })).rejects.toThrow('focusChanged');
  expect(signIn.written).toEqual([
    { type: 'text', text: '中文输入' },
    { type: 'keyDown', text: 'a', key: 'a', code: 'KeyA' },
    { type: 'keyUp', text: '', key: 'a', code: 'KeyA' },
    { type: 'char', text: 'b', key: 'b' },
    { type: 'keyDown', text: '\r', key: 'Enter', code: 'Enter' },
  ]);
  expect(host.written).toEqual([]);
  expect(session.send).toHaveBeenCalledWith('Input.dispatchMouseEvent', { type: 'mousePressed', x: 120, y: 100, button: 'left' });
  expect(session.send).toHaveBeenCalledWith('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab' });
  expect(session.send).toHaveBeenCalledWith('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 2 });
  expect(session.send).toHaveBeenCalledWith('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Shift' });
  expect(session.send).not.toHaveBeenCalledWith('Input.dispatchKeyEvent', expect.objectContaining({ text: expect.anything() }));
  expect(session.send).not.toHaveBeenCalledWith('Input.insertText', expect.anything());
  // The confirmed field left the page: nothing is typed anywhere.
  signIn.state.takes = false;
  await expect(cast.input({ kind: 'text', frameId: 1, text: 'changed' })).rejects.toThrow('focusChanged');
  await expect(cast.input({ kind: 'key', frameId: 1, type: 'keyDown', key: 'c', text: 'c' })).rejects.toThrow('focusChanged');
  expect(signIn.written).toHaveLength(5);
  expect(host.written).toEqual([]);
  await second.promise;
  expect(session.send).toHaveBeenCalledWith('Page.screencastFrameAck', { sessionId: 3 });
  abort.abort();
  await transfer;
  await expect(cast.input({ kind: 'text', frameId: 1, text: 'example' })).rejects.toThrow();
  expect(session.listenerCount('Page.screencastFrame')).toBe(0);
  expect(session.send).toHaveBeenCalledWith('Page.stopScreencast');
});

class PageChanged extends Error {}

/** Chromium sends the next frame once the previous one is acknowledged, as a screencast does. */
function castingSession() {
  const packet = { sessionId: 7, data: 'AQI=', metadata: { deviceWidth: 1, deviceHeight: 1 } };
  const emitter = new EventEmitter();
  const send = vi.fn(async (method: string) => {
    if (method === 'Page.startScreencast' || method === 'Page.screencastFrameAck') queueMicrotask(() => emitter.emit('Page.screencastFrame', packet));
  });
  return Object.assign(emitter, { send });
}

it.each([[49, 'shows the next frame'], [50, 'ends']] as const)('after %i frames whose page changed while it was read, the screen %s', async (changes, outcome) => {
  const session = castingSession();
  let reads = 0;
  const cast = new Screencast(session, async () => {
    if (++reads <= changes) throw new PageChanged('Browser events changed during observation');
    return { url: 'https://shop.example/', focusOrigin: null, field: null };
  }, () => 1, error => error instanceof PageChanged, () => false, unrecorded);
  const shown = Promise.withResolvers<string>();
  const abort = new AbortController();
  const serving = cast.serve(async bytes => {
    shown.resolve(JSON.parse(Buffer.from(bytes).subarray(0, Buffer.from(bytes).indexOf(10)).toString()).url);
  }, abort.signal);
  const result = await Promise.race([shown.promise, serving.then(() => 'ended', (error: Error) => 'ended: ' + error.message)]);
  if (outcome === 'ends') expect(result).toBe('ended: Browser events changed during observation');
  else expect(result).toBe('https://shop.example/');
  expect(reads).toBe(50);
  abort.abort();
  await Promise.allSettled([serving]);
});

/** Chromium paints a new picture every `every` ms and sends it once the one before is acknowledged. */
function paintingSession(every: number) {
  const packet = { sessionId: 7, data: 'AQI=', metadata: { deviceWidth: 1, deviceHeight: 1 } };
  const emitter = new EventEmitter();
  const send = vi.fn(async (method: string) => {
    if (method === 'Page.startScreencast' || method === 'Page.screencastFrameAck') setTimeout(() => emitter.emit('Page.screencastFrame', packet), every);
  });
  return Object.assign(emitter, { send });
}

/** Serves `cast`, the desktop confirming every frame it is shown; `shown` counts them. */
function display(cast: Screencast) {
  const state = { shown: 0, outcome: 'serving' };
  const abort = new AbortController();
  const serving = cast.serve(async bytes => {
    state.shown++;
    const frameId = (JSON.parse(Buffer.from(bytes).subarray(0, Buffer.from(bytes).indexOf(10)).toString()) as { frameId: number }).frameId;
    queueMicrotask(() => { void cast.input({ kind: 'frameAck', frameId }); });
  }, abort.signal).then(() => { state.outcome = 'ended'; }, (error: Error) => { state.outcome = 'ended: ' + error.message; });
  return { state, async close() { abort.abort(); await serving; } };
}

/** Reads of the page: the first answers at once, every later one when `release` is called. */
function heldReads() {
  let reads = 0;
  const held = Promise.withResolvers<void>();
  const read = async () => {
    if (++reads > 1) await held.promise;
    return { url: 'https://shop.example/', focusOrigin: null, field: null };
  };
  return { read, release: () => held.resolve() };
}

it('ends the screen when Chromium has held a newer picture than the one shown for 10 s', async () => {
  vi.useFakeTimers();
  try {
    // Every picture after the first waits for a read of the page that does not answer.
    const { read } = heldReads();
    const screen = display(new Screencast(paintingSession(16), read, () => 0, () => false, () => false, unrecorded));
    await vi.advanceTimersByTimeAsync(16);
    expect(screen.state.shown).toBe(1);
    await vi.advanceTimersByTimeAsync(16 + 9_999);
    expect(screen.state).toEqual({ shown: 1, outcome: 'serving' });
    await vi.advanceTimersByTimeAsync(1);
    expect(screen.state).toEqual({ shown: 1, outcome: 'ended: The browser screen showed no new frame for 10000 ms' });
  } finally { vi.useRealTimers(); }
});

it('counts no time toward the stall while the page navigates or loads', async () => {
  vi.useFakeTimers();
  try {
    const { read, release } = heldReads();
    let navigating = false;
    const screen = display(new Screencast(paintingSession(16), read, () => 0, () => false, () => navigating, unrecorded));
    await vi.advanceTimersByTimeAsync(16);
    expect(screen.state.shown).toBe(1);
    // The page starts navigating before the stall would end the screen, and loads for 30 s.
    await vi.advanceTimersByTimeAsync(16 + 9_000);
    navigating = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(screen.state).toEqual({ shown: 1, outcome: 'serving' });
    navigating = false;
    release();
    await vi.advanceTimersByTimeAsync(16);
    expect(screen.state).toEqual({ shown: 3, outcome: 'serving' });
    await screen.close();
  } finally { vi.useRealTimers(); }
});

it('passes over pictures read while the documents changed without counting them, and asks a still page for a new picture', async () => {
  vi.useFakeTimers();
  try {
    // A page that holds still: Chromium sends one picture when the screencast starts and no other.
    const still = castingSession();
    still.send.mockImplementation(async (method: string) => {
      if (method === 'Page.startScreencast') queueMicrotask(() => still.emit('Page.screencastFrame', { sessionId: 7, data: 'AQI=', metadata: { deviceWidth: 1, deviceHeight: 1 } }));
    });
    let version = 0;
    let looks = 0;
    // The documents change while each of the first four pictures is read, then hold still.
    const documentVersion = () => ++looks <= 8 ? (looks % 2 ? version : ++version) : version;
    const screen = display(new Screencast(still, async () => ({ url: 'https://shop.example/', focusOrigin: null, field: null }),
      documentVersion, () => false, () => false, unrecorded));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(screen.state).toEqual({ shown: 1, outcome: 'serving' });
    expect(still.send.mock.calls.filter(([method]) => method === 'Page.startScreencast')).toHaveLength(5);
    expect(still.send.mock.calls.filter(([method]) => method === 'Page.stopScreencast')).toHaveLength(4);
    await screen.close();
  } finally { vi.useRealTimers(); }
});

it('keeps the screen of a page that changes, and of one Chromium sends no new picture for', async () => {
  vi.useFakeTimers();
  try {
    const read = async () => ({ url: 'https://shop.example/', focusOrigin: null, field: null });
    const changing = display(new Screencast(paintingSession(500), read, () => 0, () => false, () => false, unrecorded));
    const still = castingSession();
    still.send.mockImplementation(async (method: string) => {
      if (method === 'Page.startScreencast') queueMicrotask(() => still.emit('Page.screencastFrame', { sessionId: 7, data: 'AQI=', metadata: { deviceWidth: 1, deviceHeight: 1 } }));
    });
    const quiet = display(new Screencast(still, read, () => 0, () => false, () => false, unrecorded));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(changing.state).toEqual({ shown: 120, outcome: 'serving' });
    expect(quiet.state).toEqual({ shown: 1, outcome: 'serving' });
    await changing.close();
    await quiet.close();
  } finally { vi.useRealTimers(); }
});

it('ends the screen at once when reading the page fails for another reason', async () => {
  const session = castingSession();
  const cast = new Screencast(session, async () => { throw new Error('Browser page is closed'); }, () => 1, error => error instanceof PageChanged,
    () => false, unrecorded);
  await expect(cast.serve(async () => {}, new AbortController().signal)).rejects.toThrow('Browser page is closed');
});

it('moves the screen to a window opened from it and back when that window closes', async () => {
  const page = castingSession();
  const window = castingSession();
  let windowClosed = false;
  const read = (url: string) => async () => ({ url, focusOrigin: null, field: null });
  const cast = new Screencast(page, read('https://shop.example/'), () => 1, () => false, () => false, unrecorded);
  const urls: string[] = [];
  let arrived = Promise.withResolvers<void>();
  const abort = new AbortController();
  const serving = cast.serve(async bytes => {
    urls.push(JSON.parse(Buffer.from(bytes).subarray(0, Buffer.from(bytes).indexOf(10)).toString()).url);
    arrived.resolve();
  }, abort.signal);
  const next = async () => {
    await arrived.promise;
    arrived = Promise.withResolvers<void>();
    return urls.length;
  };
  const left = await next();
  // The desktop still confirms the frame it was shown while the screen moves; that frame takes no input.
  cast.show({ session: window, context: read('https://identity.example/'), documentVersion: () => 1, navigating: () => false,
    opened: true, closed: () => windowClosed, closedBefore: () => false, received: unrecorded });
  await expect(cast.input({ kind: 'mouse', frameId: left, type: 'mousePressed', x: 1, y: 1 })).rejects.toThrow('focusChanged');
  await cast.input({ kind: 'frameAck', frameId: left });
  await expect(cast.input({ kind: 'mouse', frameId: left, type: 'mousePressed', x: 1, y: 1 })).rejects.toThrow('focusChanged');
  const shown = await next();
  expect(urls.at(-1)).toBe('https://identity.example/');
  expect(page.send).toHaveBeenCalledWith('Page.stopScreencast');
  await cast.input({ kind: 'frameAck', frameId: shown });
  await cast.input({ kind: 'mouse', frameId: shown, type: 'mousePressed', x: 2, y: 2 });
  expect(window.send).toHaveBeenCalledWith('Input.dispatchMouseEvent', { type: 'mousePressed', x: 2, y: 2 });
  expect(page.send).not.toHaveBeenCalledWith('Input.dispatchMouseEvent', expect.anything());
  // The window closes: its session takes nothing more, and the screen goes on with the page.
  windowClosed = true;
  window.emit('close');
  const calls = window.send.mock.calls.length;
  cast.show({ session: page, context: read('https://shop.example/'), documentVersion: () => 1, navigating: () => false,
    opened: false, closed: () => false, closedBefore: () => false, received: unrecorded });
  while (urls.at(-1) !== 'https://shop.example/') await next();
  expect(window.send.mock.calls.length).toBe(calls);
  abort.abort();
  await serving;
});

/** A page and a window opened from it whose session answers `closing` as a window does that closes first. */
function windowScreen(closing: string, read?: () => Promise<ScreenContext>) {
  const page = castingSession();
  const window = castingSession();
  const answer = window.send.getMockImplementation()!;
  window.send.mockImplementation(async (method: string, ...rest: unknown[]) => {
    if (method === closing) throw new WindowClosed();
    return (answer as (...args: unknown[]) => Promise<void>)(method, ...rest);
  });
  const context = (url: string) => async () => ({ url, focusOrigin: null, field: null });
  const cast = new Screencast(page, context('https://shop.example/'), () => 1, () => false, () => false, unrecorded);
  const frames: { frameId: number; url: string }[] = [];
  let arrived = Promise.withResolvers<void>();
  const abort = new AbortController();
  const serving = cast.serve(async bytes => {
    frames.push(JSON.parse(Buffer.from(bytes).subarray(0, Buffer.from(bytes).indexOf(10)).toString()));
    arrived.resolve();
  }, abort.signal);
  return {
    cast, serving, abort,
    async next() {
      await arrived.promise;
      arrived = Promise.withResolvers<void>();
      return frames.at(-1)!;
    },
    open: () => cast.show({ session: window, context: read ?? context('https://identity.example/'), documentVersion: () => 1,
      navigating: () => false, opened: true, closed: () => false, closedBefore: error => error instanceof WindowClosed, received: unrecorded }),
    /** Returns to the page and waits until the screen shows it. */
    async back() {
      cast.show({ session: page, context: context('https://shop.example/'), documentVersion: () => 1, navigating: () => false,
        opened: false, closed: () => false, closedBefore: () => false, received: unrecorded });
      while ((await this.next()).url !== 'https://shop.example/') { /* a frame of the window that was on its way */ }
    },
  };
}
class WindowClosed extends Error {}

it.each([
  ['Input.dispatchMouseEvent', { kind: 'mouse', type: 'mouseReleased', x: 1, y: 1 }],
  ['Input.dispatchKeyEvent', { kind: 'key', type: 'keyDown', key: 'Enter' }],
] as const)('takes an input as applied when the window it closed answers no more: %s', async (method, input) => {
  const screen = windowScreen(method);
  await screen.cast.input({ kind: 'frameAck', frameId: (await screen.next()).frameId });
  screen.open();
  const { frameId } = await screen.next();
  await screen.cast.input({ kind: 'frameAck', frameId });
  await expect(screen.cast.input({ ...input, frameId })).resolves.toBeUndefined();
  await screen.back();
  screen.abort.abort();
  await screen.serving;
});

it.each(['Page.startScreencast', 'Page.screencastFrameAck', 'Page.stopScreencast'])(
  'goes on with the page when an opened window closes before it answers %s', async method => {
    const screen = windowScreen(method);
    await screen.cast.input({ kind: 'frameAck', frameId: (await screen.next()).frameId });
    screen.open();
    if (method !== 'Page.startScreencast') await screen.cast.input({ kind: 'frameAck', frameId: (await screen.next()).frameId });
    await new Promise(resolve => setImmediate(resolve));
    await screen.back();
    screen.abort.abort();
    await screen.serving;
  });

it('goes on with the page when an opened window closes while it is read', async () => {
  const screen = windowScreen('none', async () => { throw new WindowClosed(); });
  await screen.cast.input({ kind: 'frameAck', frameId: (await screen.next()).frameId });
  screen.open();
  await new Promise(resolve => setImmediate(resolve));
  await screen.back();
  screen.abort.abort();
  await screen.serving;
});

it('refuses text when the confirmed frame showed no focused field', async () => {
  const session = Object.assign(new EventEmitter(), { send: vi.fn(async () => {}) });
  const cast = new Screencast(session, async () => ({ url: 'https://shop.example/', focusOrigin: null, field: null }), () => 1, () => false,
    () => false, unrecorded);
  const delivered = Promise.withResolvers<void>();
  const abort = new AbortController();
  const transfer = cast.serve(async () => delivered.resolve(), abort.signal);
  session.emit('Page.screencastFrame', { sessionId: 1, data: 'AQI=', metadata: { deviceWidth: 1, deviceHeight: 1 } });
  await delivered.promise;
  await cast.input({ kind: 'frameAck', frameId: 1 });
  await expect(cast.input({ kind: 'text', frameId: 1, text: 'a' })).rejects.toThrow('focusChanged');
  await cast.input({ kind: 'key', frameId: 1, type: 'keyDown', key: 'Backspace' });
  expect(session.send).toHaveBeenCalledWith('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace' });
  abort.abort();
  await transfer;
});

it('tells the page of each input of the person as it reaches the page, and of a press of a button or a key, or text', async () => {
  const order: string[] = [];
  const session = Object.assign(new EventEmitter(), { send: vi.fn(async (method: string, params?: object) => {
    if (method.startsWith('Input.')) order.push('send ' + (params as { type: string }).type);
  }) });
  const writing = { text: true, holdsFocus: async () => true, write: vi.fn(async () => { order.push('write'); return true; }) };
  const received: ScreenSource['received'] = pressed => {
    order.push('received ' + pressed);
    return () => { order.push('applied'); };
  };
  const cast = new Screencast(session, async () => ({ url: 'https://shop.example/', focusOrigin: 'https://shop.example', field: writing }),
    () => 1, () => false, () => false, received);
  const delivered = Promise.withResolvers<void>();
  const abort = new AbortController();
  const transfer = cast.serve(async () => delivered.resolve(), abort.signal);
  session.emit('Page.screencastFrame', { sessionId: 1, data: 'AQI=', metadata: { deviceWidth: 1, deviceHeight: 1 } });
  await delivered.promise;
  await cast.input({ kind: 'frameAck', frameId: 1 });
  order.length = 0;
  await cast.input({ kind: 'mouse', frameId: 1, type: 'mouseMoved', x: 1, y: 1 });
  await cast.input({ kind: 'mouse', frameId: 1, type: 'mousePressed', x: 1, y: 1, button: 'left' });
  await cast.input({ kind: 'mouse', frameId: 1, type: 'mouseReleased', x: 1, y: 1, button: 'left' });
  await cast.input({ kind: 'text', frameId: 1, text: 'a' });
  await cast.input({ kind: 'key', frameId: 1, type: 'rawKeyDown', key: 'Tab' });
  await cast.input({ kind: 'key', frameId: 1, type: 'keyUp', key: 'Tab' });
  expect(order).toEqual([
    'received false', 'send mouseMoved', 'applied',
    'received true', 'send mousePressed', 'applied',
    'received false', 'send mouseReleased', 'applied',
    'received true', 'write', 'applied',
    'received true', 'send rawKeyDown', 'applied',
    'received false', 'send keyUp', 'applied',
  ]);
  abort.abort();
  await transfer;
});

it('applies the person\'s inputs in the order they arrive while a write into the field still runs', async () => {
  const order: string[] = [];
  const session = Object.assign(new EventEmitter(), { send: vi.fn(async (method: string, params?: object) => {
    if (method === 'Input.dispatchMouseEvent') order.push('mouse ' + (params as { type: string }).type);
  }) });
  const held = Promise.withResolvers<void>();
  const writing = { text: true, holdsFocus: async () => true, write: vi.fn(async (input: FieldInput) => {
    order.push('start ' + input.text);
    if (input.text === 'a') await held.promise;
    order.push('end ' + input.text);
    return true;
  }) };
  const cast = new Screencast(session, async () => ({ url: 'https://shop.example/', focusOrigin: 'https://shop.example', field: writing }),
    () => 1, () => false, () => false, unrecorded);
  const delivered = Promise.withResolvers<void>();
  const abort = new AbortController();
  const transfer = cast.serve(async () => delivered.resolve(), abort.signal);
  session.emit('Page.screencastFrame', { sessionId: 1, data: 'AQI=', metadata: { deviceWidth: 1, deviceHeight: 1 } });
  await delivered.promise;
  await cast.input({ kind: 'frameAck', frameId: 1 });
  const inputs = [
    cast.input({ kind: 'text', frameId: 1, text: 'a' }),
    cast.input({ kind: 'text', frameId: 1, text: 'b' }),
    cast.input({ kind: 'mouse', frameId: 1, type: 'mousePressed', x: 1, y: 1, button: 'left' }),
  ];
  await vi.waitFor(() => expect(order).toEqual(['start a']));
  held.resolve();
  await Promise.all(inputs);
  expect(order).toEqual(['start a', 'end a', 'start b', 'end b', 'mouse mousePressed']);
  abort.abort();
  await transfer;
});

it('presses a character key on a control the confirmed frame showed focused while it keeps the focus', async () => {
  const session = Object.assign(new EventEmitter(), { send: vi.fn(async () => {}) });
  const state = { holds: true };
  const control = { text: false, write: vi.fn(async () => true), holdsFocus: async () => state.holds };
  const cast = new Screencast(session, async () => ({ url: 'https://shop.example/', focusOrigin: 'https://shop.example', field: control }),
    () => 1, () => false, () => false, unrecorded);
  const delivered = Promise.withResolvers<void>();
  const abort = new AbortController();
  const transfer = cast.serve(async () => delivered.resolve(), abort.signal);
  session.emit('Page.screencastFrame', { sessionId: 1, data: 'AQI=', metadata: { deviceWidth: 1, deviceHeight: 1 } });
  await delivered.promise;
  await cast.input({ kind: 'frameAck', frameId: 1 });
  await cast.input({ kind: 'key', frameId: 1, type: 'keyDown', key: ' ', code: 'Space', text: ' ' });
  expect(session.send).toHaveBeenCalledWith('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', text: ' ' });
  await expect(cast.input({ kind: 'text', frameId: 1, text: 'abc' })).rejects.toThrow('focusChanged');
  // The page moved the focus after the frame was confirmed: the key reaches nothing.
  state.holds = false;
  session.send.mockClear();
  await expect(cast.input({ kind: 'key', frameId: 1, type: 'keyUp', key: ' ', code: 'Space' })).rejects.toThrow('focusChanged');
  expect(session.send).not.toHaveBeenCalledWith('Input.dispatchKeyEvent', expect.anything());
  expect(control.write).not.toHaveBeenCalled();
  abort.abort();
  await transfer;
});

it('refuses key events once the displayed document version advances before a new frame is confirmed', async () => {
  const session = Object.assign(new EventEmitter(), { send: vi.fn(async () => {}) });
  let version = 1;
  const cast = new Screencast(session, async () => ({ url: 'https://shop.example/', focusOrigin: 'https://shop.example', field: null }),
    () => version, () => false, () => false, unrecorded);
  const delivered = Promise.withResolvers<void>();
  const abort = new AbortController();
  const transfer = cast.serve(async () => delivered.resolve(), abort.signal);
  session.emit('Page.screencastFrame', { sessionId: 1, data: 'AQI=', metadata: { deviceWidth: 1, deviceHeight: 1 } });
  await delivered.promise;
  await cast.input({ kind: 'frameAck', frameId: 1 });
  version = 2;
  session.send.mockClear();
  await expect(cast.input({ kind: 'key', frameId: 1, type: 'rawKeyDown', key: 'Escape', code: 'Escape' })).rejects.toMatchObject({
    code: RpcErrorCode.focusChanged,
  });
  expect(session.send).not.toHaveBeenCalledWith('Input.dispatchKeyEvent', expect.anything());
  abort.abort();
  await transfer;
});
