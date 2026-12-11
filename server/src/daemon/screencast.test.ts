import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { Screencast, type FieldInput, type ScreenContext } from './screencast';
import { ScreencastFrameHeaderSchema } from '@abu/protocol';

it('limits a JPEG to 12 MiB before reading its body', () => {
  const header = { frameId: 1, width: 1, height: 1, url: 'https://shop.example/', focusOrigin: null };
  expect(ScreencastFrameHeaderSchema.safeParse({ ...header, size: 12 * 2 ** 20 }).success).toBe(true);
  expect(ScreencastFrameHeaderSchema.safeParse({ ...header, size: 12 * 2 ** 20 + 1 }).success).toBe(false);
});

/** A field of the page under the frame; `takes` says whether it is still on the page and takes text. */
function field() {
  const written: FieldInput[] = [];
  const state = { takes: true };
  return { written, state, field: { write: async (input: FieldInput) => { if (state.takes) written.push(input); return state.takes; } } };
}

it('waits for the desktop acknowledgement before delivering the next JPEG and types only into the confirmed field', async () => {
  const session = Object.assign(new EventEmitter(), { send: vi.fn(async () => {}) });
  const url = 'https://shop.example/';
  const signIn = field();
  const host = field();
  let context: ScreenContext = { url, focusOrigin: 'https://identity.example', field: signIn.field };
  const cast = new Screencast(session, async () => context, () => 1, () => false);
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
  }, () => 1, error => error instanceof PageChanged);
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

it('ends the screen at once when reading the page fails for another reason', async () => {
  const session = castingSession();
  const cast = new Screencast(session, async () => { throw new Error('Browser page is closed'); }, () => 1, error => error instanceof PageChanged);
  await expect(cast.serve(async () => {}, new AbortController().signal)).rejects.toThrow('Browser page is closed');
});

it('moves the screen to a window opened from it and back when that window closes', async () => {
  const page = castingSession();
  const window = castingSession();
  let windowClosed = false;
  const read = (url: string) => async () => ({ url, focusOrigin: null, field: null });
  const cast = new Screencast(page, read('https://shop.example/'), () => 1, () => false);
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
  cast.show({ session: window, context: read('https://identity.example/'), documentVersion: () => 1, opened: true, closed: () => windowClosed });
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
  cast.show({ session: page, context: read('https://shop.example/'), documentVersion: () => 1, opened: false, closed: () => false });
  await next();
  expect(urls.at(-1)).toBe('https://shop.example/');
  expect(window.send.mock.calls.length).toBe(calls);
  abort.abort();
  await serving;
});

it('refuses text when the confirmed frame showed no focused field', async () => {
  const session = Object.assign(new EventEmitter(), { send: vi.fn(async () => {}) });
  const cast = new Screencast(session, async () => ({ url: 'https://shop.example/', focusOrigin: null, field: null }), () => 1, () => false);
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
