import { Duplex } from 'node:stream';
import { expect, it } from 'vitest';
import { BrowserPipe } from './browserPipe';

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
