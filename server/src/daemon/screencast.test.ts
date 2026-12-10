import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { Screencast } from './screencast';

it('waits for the desktop acknowledgement before delivering the next JPEG', async () => {
  const session = Object.assign(new EventEmitter(), { send: vi.fn(async () => {}) });
  const cast = new Screencast(session);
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
  session.emit('Page.screencastFrame', packet);
  await first.promise;
  expect(frames).toHaveLength(1);
  expect(frames[0]).toEqual(Buffer.concat([Buffer.from('{"frameId":1,"size":2,"width":640,"height":480}\n'), Buffer.from([1, 2])]));
  await expect(cast.input({ kind: 'text', text: 'example' })).rejects.toThrow();
  expect(() => cast.acknowledge(2)).toThrow();
  await cast.input({ kind: 'frameAck', frameId: 1 });
  await cast.input({ kind: 'mouse', type: 'mousePressed', x: 120, y: 100, button: 'left' });
  await cast.input({ kind: 'key', type: 'keyDown', key: 'Tab' });
  await cast.input({ kind: 'text', text: '中文输入' });
  expect(session.send).toHaveBeenCalledWith('Input.dispatchMouseEvent', { type: 'mousePressed', x: 120, y: 100, button: 'left' });
  expect(session.send).toHaveBeenCalledWith('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab' });
  expect(session.send).toHaveBeenCalledWith('Input.insertText', { text: '中文输入' });
  await second.promise;
  expect(session.send).toHaveBeenCalledWith('Page.screencastFrameAck', { sessionId: 3 });
  abort.abort();
  await transfer;
  await expect(cast.input({ kind: 'text', text: 'example' })).rejects.toThrow();
  expect(session.listenerCount('Page.screencastFrame')).toBe(0);
  expect(session.send).toHaveBeenCalledWith('Page.stopScreencast');
});
