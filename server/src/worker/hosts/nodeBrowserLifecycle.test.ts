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

it('settles what one CDP message starts before it delivers the next message of the same read', async () => {
  // Playwright attaches its event listeners in the continuation of a reply, as its own transports allow.
  const pipe = new Duplex({ read() {}, write(_data, _encoding, done) { done(); } });
  const transport = cdpTransport(pipe);
  const delivered: string[] = [];
  const closed = Promise.withResolvers<void>();
  transport.onmessage = message => {
    const { id } = message as { id: number };
    delivered.push(`message ${id}`);
    void Promise.resolve().then(() => delivered.push(`continued ${id}`));
  };
  transport.onclose = () => closed.resolve();
  transport.open();
  pipe.push(Buffer.from('{"id":1,"result":{}}\0{"id":2,"result":{}}\0'));
  pipe.push(null);
  await closed.promise;
  expect(delivered).toEqual(['message 1', 'continued 1', 'message 2', 'continued 2']);
});
