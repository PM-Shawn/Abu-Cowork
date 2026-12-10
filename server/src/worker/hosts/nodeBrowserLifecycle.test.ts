import { Duplex } from 'node:stream';
import { expect, it } from 'vitest';
import { cdpTransport } from './nodeBrowserLifecycle';

it('passes complete CDP messages over a fragmented UTF-8 pipe and observes closure', async () => {
  const writes: Buffer[] = [];
  const pipe = new Duplex({ read() {}, write(data, _encoding, done) { writes.push(data); done(); } });
  const transport = cdpTransport(pipe);
  const received = Promise.withResolvers<object>();
  const closed = Promise.withResolvers<void>();
  transport.onmessage = received.resolve;
  transport.onclose = () => closed.resolve();
  transport.send({ id: 2, method: 'Browser.getVersion' });
  const message = { id: 1, result: { title: '中文' } };
  const encoded = Buffer.from(JSON.stringify(message) + '\0');
  const boundary = encoded.indexOf(Buffer.from('中')) + 1;
  pipe.push(encoded.subarray(0, boundary));
  pipe.push(encoded.subarray(boundary));
  expect(await received.promise).toEqual(message);
  expect(Buffer.concat(writes).toString()).toBe('{"id":2,"method":"Browser.getVersion"}\0');
  pipe.destroy();
  await closed.promise;
});
