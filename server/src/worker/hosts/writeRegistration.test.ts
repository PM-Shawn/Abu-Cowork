import { expect, it } from 'vitest';
import type { DaemonChannel } from '../daemonChannel';
import { createWriteRegistration } from './writeRegistration';

function recorded() {
  const order: string[] = [];
  const request = (method: string) => {
    order.push(method);
    return Promise.resolve({ ok: true });
  };
  return { order, write: createWriteRegistration({ request: request as DaemonChannel['request'] }) };
}

it('registers a write before the file changes and reports it once the file is written', async () => {
  const { order, write } = recorded();
  await write(async () => { order.push('file'); });
  await write(async () => { order.push('file'); });
  expect(order).toEqual(['ledger.writing', 'file', 'ledger.written', 'ledger.writing', 'file', 'ledger.written']);
});

it('counts writes that overlap as one', async () => {
  const { order, write } = recorded();
  const first = Promise.withResolvers<void>();
  const long = write(() => first.promise);
  await write(async () => { order.push('second'); });
  expect(order).toEqual(['ledger.writing', 'second']);
  first.resolve();
  await long;
  expect(order).toEqual(['ledger.writing', 'second', 'ledger.written']);
});

it('reports a write that failed as over, and passes the failure on', async () => {
  const { order, write } = recorded();
  await expect(write(() => Promise.reject(new Error('Disk full')))).rejects.toThrow('Disk full');
  expect(order).toEqual(['ledger.writing', 'ledger.written']);
});
