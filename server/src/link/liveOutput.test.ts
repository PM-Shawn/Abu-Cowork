import { expect, it, onTestFinished, vi } from 'vitest';
import { RpcErrorCode } from '@abu/protocol';
import { registerStorageMethods } from '../daemon/storage';
import type { RunService } from '../daemon/runs';
import { LiveViewers, OutputWriter } from './liveOutput';
import { registerDevice } from '../store/devices';
import { createServerIdentity } from '../store/identity';
import { getSetting } from '../store/settings';
import { testStore } from '../testing/fixtures';
import { createEventLog } from './events';
import { IdempotencyCache } from './idempotency';
import { registerCoreMethods } from './coreMethods';
import { MethodRouter, Session, SessionRegistry } from './session';
import { TransferRegistry } from './transfers';

function fixture() {
  vi.useFakeTimers();
  const { store, clock, dispose } = testStore();
  onTestFinished(() => { dispose(); vi.useRealTimers(); });
  const events = createEventLog(store);
  const identity = createServerIdentity(store, 'Office');
  const registry = new SessionRegistry();
  const router = new MethodRouter();
  const versions = { protocolVersion: 2, minClientProtocol: 2, serverVersion: '1', capabilities: ['liveOutput'] };
  registerCoreMethods(router, { store, registry, transfers: new TransferRegistry(clock), gate: () => undefined });
  registerStorageMethods(router, store, { deleteConversation: vi.fn() } as unknown as RunService,
    undefined as never, undefined as never, undefined, events.viewers);
  store.db.exec("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES ('c','Report','cloud','running',1,1)");
  store.db.exec("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES ('other','Notes','cloud','running',1,1)");
  const devices = new Map<string, ReturnType<typeof registerDevice>>();
  async function connect(key = 'key', protocolVersion = 2, minServerProtocol = 2) {
    if (!devices.has(key)) devices.set(key, registerDevice(store, { publicKey: key, type: 'desktop', name: 'Computer', appVersion: '1', protocolVersion }));
    const device = devices.get(key)!;
    const lines: string[] = [];
    let blocked: PromiseWithResolvers<void> | undefined;
    let input = Promise.withResolvers<Uint8Array | null>();
    const stream = {
      read: () => input.promise,
      write: async (bytes: Uint8Array) => { lines.push(new TextDecoder().decode(bytes)); await blocked?.promise; },
    };
    const session = new Session({ acceptBi: async () => stream, close: () => input.resolve(null) } as never, device,
      { store, identity, registry, events, router, versions, idempotency: new IdempotencyCache(store) });
    void session.run();
    await vi.advanceTimersByTimeAsync(0);
    const call = async (method: string, params: object) => {
      const previous = input;
      input = Promise.withResolvers<Uint8Array | null>();
      previous.resolve(new TextEncoder().encode(JSON.stringify({ jsonrpc: '2.0', method, params, id: 1,
        ...(method === 'session.hello' ? {} : { dataEpoch: getSetting(store, 'dataEpoch') }) }) + '\n'));
      await vi.advanceTimersByTimeAsync(0);
      return JSON.parse(lines.at(-1)!);
    };
    const hello = await call('session.hello', { deviceId: device.deviceId, platform: 'darwin', protocolVersion,
      minServerProtocol, appVersion: '1', capabilities: [] });
    const subscription = await call('events.subscribe', { since: 0 });
    onTestFinished(() => session.close(0, 'done'));
    return { hello, subscription, session, lines, call, block: () => (blocked = Promise.withResolvers<void>()),
      outputs: () => lines.filter(line => line.includes('conversation.output')) };
  }
  const output = { conversationId: 'c', runId: 'r', attemptId: 'a', number: 0, frames: [] };
  const send = async () => {
    events.publishEvent('conversation.output', 'c', output);
    await vi.advanceTimersByTimeAsync(0);
  };
  const remove = () => store.transaction(() => {
    router.get('conversations.delete')!({ id: 'c', clientRequestId: 'ee76320d-5171-4820-9ca5-8943cc048349' }, { device: { deviceId: 'desk' } } as never);
  });
  return { connect, events, send, remove, output, store };
}

it.each([1, 3])('reports the required update and refuses events to an incompatible protocol %i', async protocol => {
  const { connect } = fixture();
  const viewer = await connect('old', protocol, protocol);
  expect(viewer.hello.result).toMatchObject({ protocolVersion: 2, minClientProtocol: 2 });
  expect(viewer.subscription.error).toMatchObject({ code: RpcErrorCode.helloRequired });
});

it('sends nothing more of a conversation once it is deleted', async () => {
  const { connect, send, remove } = fixture();
  const viewers = [await connect(), await connect('second')];
  for (const viewer of viewers) await viewer.call('conversations.watch', { id: 'c' });
  await send();
  remove();
  await send();
  for (const viewer of viewers) {
    expect(viewer.outputs()).toHaveLength(1);
    expect(await viewer.call('conversations.watch', { id: 'c' })).toHaveProperty('error');
  }
});

it('drops output that waits behind a slow write when the conversation is deleted', async () => {
  const { connect, send, remove } = fixture();
  const viewer = await connect();
  await viewer.call('conversations.watch', { id: 'c' });
  const blocked = viewer.block();
  await send();
  await send();
  remove();
  blocked.resolve();
  expect(await viewer.call('conversations.unwatch', {})).toMatchObject({ result: { ok: true } });
  expect(viewer.outputs()).toHaveLength(1);
});

it('answers a pending watch with no output when the conversation is deleted meanwhile', async () => {
  const { connect, events, remove, output } = fixture();
  const viewer = await connect();
  const pending = Promise.withResolvers<typeof output>();
  events.viewers.attach('c', async watching => watching ? pending.promise : null);
  const reply = viewer.session.watch('c');
  remove();
  pending.resolve(output);
  expect(await reply).toEqual({ output: null });
});

it('clears a watch reply waiting behind a slow write on deletion', async () => {
  const { connect, events, send, remove, output } = fixture();
  const viewer = await connect();
  events.viewers.attach('c', async watching => watching ? output : null);
  await viewer.session.watch('c');
  const blocked = viewer.block();
  await send();
  await viewer.call('conversations.watch', { id: 'c' });
  remove();
  blocked.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(JSON.parse(viewer.lines.at(-1)!)).toMatchObject({ result: { output: null } });
});

it('stops queued output of the previous conversation when the viewer switches', async () => {
  const { connect, send } = fixture();
  const viewer = await connect();
  await viewer.session.watch('c');
  const blocked = viewer.block();
  await send();
  await send();
  await viewer.session.watch('other');
  blocked.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(viewer.outputs()).toHaveLength(1);
});

it('keeps viewers when the delete is rolled back', async () => {
  const { connect, send, store, remove } = fixture();
  const viewer = await connect();
  await viewer.session.watch('c');
  expect(() => store.transaction(() => { remove(); throw new Error('cancel'); })).toThrow('cancel');
  await send();
  expect(viewer.outputs()).toHaveLength(1);
});

it('leaves the count of another conversation unchanged after an ended viewer leaves', async () => {
  const { events: { viewers }, remove } = fixture();
  const watch = vi.fn(async () => null);
  const other = vi.fn(async () => null);
  viewers.attach('c', watch);
  viewers.attach('other', other);
  const one = viewers.join('c');
  const two = viewers.join('other');
  remove();
  expect(watch).toHaveBeenLastCalledWith(false);
  one.leave();
  expect(watch).toHaveBeenCalledTimes(2);
  expect(other).not.toHaveBeenCalledWith(false);
  two.leave();
  expect(other).toHaveBeenLastCalledWith(false);
});

it('isolates output from old sessions, event history and other conversations', async () => {
  const { connect, events, output } = fixture();
  const old = await connect();
  const viewer = await connect();
  const before = events.currentSeq();
  expect(await viewer.call('conversations.watch', { id: 'missing' })).toHaveProperty('error');
  expect(await viewer.call('conversations.watch', { id: 'c' })).toMatchObject({ result: { output: null } });
  const watch = vi.fn(async (watching: boolean) => watching ? output : null);
  events.viewers.attach('c', watch, value => events.publishEvent('conversation.output', 'c', value));
  events.publishEvent('conversation.output', 'other', { ...output, conversationId: 'other' });
  await vi.advanceTimersByTimeAsync(0);
  expect(old.outputs()).toHaveLength(0);
  expect(viewer.outputs()).toHaveLength(1);
  expect(events.currentSeq()).toBe(before);
  expect(events.since(before)).toEqual([]);
  viewer.session.close(0, 'done');
  old.session.close(0, 'done');
  expect(watch).toHaveBeenLastCalledWith(false);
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
