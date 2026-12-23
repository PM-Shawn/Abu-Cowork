import { Duplex, PassThrough, Writable, type Readable } from 'node:stream';
import { expect, it } from 'vitest';
import { BROWSER_READ_BYTES, BrowserPipe } from './browserPipe';

/** Resolves once the stream has closed. It listens to nothing else: an error no one handles fails the test. */
async function closed(stream: Readable) {
  if (!stream.closed) await new Promise<void>(resolve => stream.once('close', resolve));
}

it('returns in one read every byte Chromium wrote while no read was pending, up to the read limit', async () => {
  const stream = new Duplex({ read() {}, write(_data, _encoding, done) { done(); } });
  const pipe = new BrowserPipe(stream);
  stream.push(Buffer.from('{"method":"a"}\0'));
  stream.push(Buffer.from('{"method":"b"}\0'));
  stream.push(Buffer.from('{"id":1}\0'));
  expect(Buffer.from((await pipe.read()).data!, 'base64').toString()).toBe('{"method":"a"}\0{"method":"b"}\0{"id":1}\0');
  const large = Buffer.alloc(BROWSER_READ_BYTES + 1024, 7);
  for (let offset = 0; offset < large.length; offset += 64 * 1024) stream.push(large.subarray(offset, offset + 64 * 1024));
  const first = Buffer.from((await pipe.read()).data!, 'base64');
  const second = Buffer.from((await pipe.read()).data!, 'base64');
  expect([first.length, second.length]).toEqual([BROWSER_READ_BYTES, 1024]);
  expect(Buffer.concat([first, second]).equals(large)).toBe(true);
  stream.push(null);
  expect(await pipe.read()).toEqual({ data: null });
});

it('fails the read when the Chromium pipe fails', async () => {
  const stream = new Duplex({ read() {}, write(_data, _encoding, done) { done(); } });
  const pipe = new BrowserPipe(stream);
  const reading = pipe.read();
  stream.destroy(new Error('pipe broke'));
  await expect(reading).rejects.toThrow('pipe broke');
});

it('fails the write and the next read when the Chromium pipe fails while no read is pending', async () => {
  const stream = new Duplex({ read() {}, write(_data, _encoding, done) { done(new Error('Chromium did not start')); } });
  const pipe = new BrowserPipe(stream);
  await expect(pipe.write(Buffer.from('request').toString('base64'))).rejects.toThrow('Chromium did not start');
  await closed(stream);
  await expect(pipe.read()).rejects.toThrow('Chromium did not start');
});

it('fails the next read when the input of separate Chromium streams fails while no read is pending', async () => {
  const source = new PassThrough();
  const sink = new Writable({ write(_data, _encoding, done) { done(new Error('pipe broke')); } });
  const pipe = new BrowserPipe({ source, sink });
  await expect(pipe.write(Buffer.from('request').toString('base64'))).rejects.toThrow('pipe broke');
  await closed(source);
  await expect(pipe.read()).rejects.toThrow('pipe broke');
});

it('exchanges CDP bytes across read boundaries and finishes an outstanding read on close', async () => {
  const writes: string[] = [];
  const stream = new Duplex({ read() {}, write(data, _encoding, done) { writes.push(data.toString()); done(); } });
  const pipe = new BrowserPipe(stream);
  const reading = pipe.read();
  await pipe.write(Buffer.from('request').toString('base64'));
  stream.push(Buffer.from('response'));
  expect(await reading).toEqual({ data: Buffer.from('response').toString('base64') });
  expect(writes).toEqual(['request']);
  const last = pipe.read();
  pipe.close();
  expect(await last).toEqual({ data: null });
});
