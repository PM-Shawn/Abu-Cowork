import { expect, it, vi } from 'vitest';
import { LiveViewers, OutputWriter } from './liveOutput';
import { registerDevice } from '../store/devices';
import { createServerIdentity } from '../store/identity';
import { testStore } from '../testing/fixtures';
import { createEventLog } from './events';
import { IdempotencyCache } from './idempotency';
import { registerCoreMethods } from './coreMethods';
import { MethodRouter, Session, SessionRegistry } from './session';
import { TransferRegistry } from './transfers';

it('isolates output from old sessions, event history and other conversations', async () => {
  vi.useFakeTimers();
  const { store, clock, dispose } = testStore();
  const events = createEventLog(store);
  const identity = createServerIdentity(store, 'Office');
  const registry = new SessionRegistry();
  const router = new MethodRouter();
  const versions = { protocolVersion: 1, minClientProtocol: 1, serverVersion: '1', capabilities: ['liveOutput'] };
  registerCoreMethods(router, { store, registry, transfers: new TransferRegistry(clock), gate: () => undefined });
  store.db.exec("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES ('c','Report','cloud','running',1,1)");
  const device = registerDevice(store, { publicKey: 'key', type: 'desktop', name: 'Computer', appVersion: '1', protocolVersion: 1 });
  async function connect() {
    const lines: string[] = [];
    let input = Promise.withResolvers<Uint8Array | null>();
    const stream = {
      read: () => input.promise,
      write: async (bytes: Uint8Array) => { lines.push(new TextDecoder().decode(bytes)); },
    };
    const session = new Session({ acceptBi: async () => stream, close: () => input.resolve(null) } as never, device,
      { store, identity, registry, events, router, versions, idempotency: new IdempotencyCache(store) });
    void session.run();
    await vi.advanceTimersByTimeAsync(0);
    const call = async (method: string, params: object) => {
      const previous = input;
      input = Promise.withResolvers<Uint8Array | null>();
      previous.resolve(new TextEncoder().encode(JSON.stringify({ jsonrpc: '2.0', method, params, id: 1 }) + '\n'));
      await vi.advanceTimersByTimeAsync(0);
      return JSON.parse(lines.at(-1)!);
    };
    await call('session.hello', { deviceId: device.deviceId, platform: 'darwin', protocolVersion: 1,
      minServerProtocol: 1, appVersion: '1', capabilities: [] });
    await call('events.subscribe', { since: 0 });
    return { session, lines, call };
  }
  try {
    const old = await connect();
    const viewer = await connect();
    const before = events.currentSeq();
    expect(await viewer.call('conversations.watch', { id: 'missing' })).toHaveProperty('error');
    expect(await viewer.call('conversations.watch', { id: 'c' })).toMatchObject({ result: { output: null } });
    const output = { conversationId: 'c', runId: 'r', attemptId: 'a', number: 0, frames: [] };
    const watch = vi.fn(async (watching: boolean) => watching ? output : null);
    events.viewers.attach('c', watch, value => events.publishEvent('conversation.output', 'c', value));
    events.publishEvent('conversation.output', 'other', { ...output, conversationId: 'other' });
    await vi.advanceTimersByTimeAsync(0);
    expect(old.lines.join('')).not.toContain('conversation.output');
    expect(viewer.lines.filter(line => line.includes('conversation.output'))).toHaveLength(1);
    expect(events.currentSeq()).toBe(before);
    expect(events.since(before)).toEqual([]);
    viewer.session.close(0, 'done');
    old.session.close(0, 'done');
    expect(watch).toHaveBeenLastCalledWith(false);
  } finally {
    dispose();
    vi.useRealTimers();
  }
});

it('starts only watched attempts and stops after the last viewer leaves', async () => {
  const viewers = new LiveViewers();
  const watch = vi.fn(async (watching: boolean) => watching ? { conversationId: 'c', runId: 'r', attemptId: 'a', number: 0, frames: [] } : null);
  const end = viewers.attach('c', watch);
  expect(watch).not.toHaveBeenCalled();
  const one = viewers.join('c');
  const two = viewers.join('c');
  expect((await one.snapshot)?.attemptId).toBe('a');
  one.leave();
  expect(watch).not.toHaveBeenCalledWith(false);
  two.leave();
  expect(watch).toHaveBeenCalledWith(false);
  end();
  expect(await viewers.join('c').snapshot).toBeNull();
});

it('isolates rejected watch and unwatch requests without logging their contents', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const viewers = new LiveViewers();
    const one = viewers.join('one');
    const two = viewers.join('two');
    const started = vi.fn();
    const other = { conversationId: 'two', runId: 'r', attemptId: 'a', number: 0, frames: [] };
    viewers.attach('one', async () => { throw new Error('private text'); }, started);
    viewers.attach('two', async watching => watching ? other : null, started);
    await Promise.resolve();
    one.leave();
    await Promise.resolve();
    expect(started).toHaveBeenCalledExactlyOnceWith(other);
    expect(log).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(log.mock.calls)).not.toContain('private text');
    two.leave();
  } finally {
    log.mockRestore();
  }
});

it('bounds pending bytes for a slow viewer and preserves the gap', async () => {
  const blocked = Promise.withResolvers<void>();
  const write = vi.fn(() => blocked.promise);
  const writer = new OutputWriter(write);
  for (let index = 0; index < 1000; index++) writer.send('a'.repeat(65536));
  expect(write).toHaveBeenCalledTimes(4);
  blocked.resolve();
  await blocked.promise;
  writer.send('next');
  expect(write).toHaveBeenLastCalledWith('next');
});
