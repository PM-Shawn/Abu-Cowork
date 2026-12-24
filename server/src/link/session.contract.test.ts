import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RpcErrorCode } from '@abu/protocol';
import { fileTransport, openFileSession, type FileSession } from '../daemon/testing/fileServer';
import { getSetting, setSetting } from '../store/settings';
import { testStore } from '../testing/fixtures';
import { newRequestId } from '../testing/linkFixture';
import { MethodRouter, SessionRegistry } from './session';

// Every request after `session.hello` names the server data it is about, in both directions. One
// that names other data, or none, is carried out by neither side and leaves no receipt.

let fixture: ReturnType<typeof testStore>;
const receipts = () => fixture.store.db.prepare('SELECT count(*) AS n FROM request_results').get()!.n;
const epoch = () => getSetting(fixture.store, 'dataEpoch')!;

beforeEach(() => { fixture = testStore(); });
afterEach(() => {
  vi.restoreAllMocks();
  fixture.dispose();
});

describe('a request of a device', () => {
  /** A greeted device that writes its own lines; `ask` answers with the server's reply. */
  async function greeted(router: MethodRouter) {
    const { transport, device, serving } = fileTransport(fixture.store, { router });
    const link = await transport.open({} as never);
    let id = 0;
    const ask = async (method: string, params: object, envelope: { dataEpoch?: string } = {}) => {
      await link.send(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, ...envelope, params }) + '\n');
      const read = await link.read();
      if (!Array.isArray(read)) throw new Error('The session ended');
      return JSON.parse(read[0]) as { id: number; result?: unknown; error?: { code: number; message: string } };
    };
    const hello = await ask('session.hello', { deviceId: device.deviceId, appVersion: '1', platform: 'darwin',
      protocolVersion: 2, minServerProtocol: 2, capabilities: [] });
    expect(hello.result).toMatchObject({ dataEpoch: epoch() });
    return { ask, close: async () => { link.close(); await Promise.all(serving); } };
  }

  it.each([
    ['none', {}, RpcErrorCode.invalidRequest],
    ['other data', { dataEpoch: 'before-the-restore' }, RpcErrorCode.dataEpochChanged],
  ])('is not carried out when it names %s, and its id stays free for a request about the data held now', async (_, envelope, code) => {
    const router = new MethodRouter();
    const remove = vi.fn(() => ({ ok: true as const }));
    router.register('conversations.delete', remove);
    const device = await greeted(router);
    const params = { id: 'notes', clientRequestId: newRequestId() };
    try {
      expect((await device.ask('conversations.delete', params, envelope)).error?.code).toBe(code);
      expect(remove).not.toHaveBeenCalled();
      expect(receipts()).toBe(0);

      expect((await device.ask('conversations.delete', params, { dataEpoch: epoch() })).result).toEqual({ ok: true });
      expect((await device.ask('conversations.delete', params, { dataEpoch: epoch() })).result).toEqual({ ok: true });
      expect(remove).toHaveBeenCalledTimes(1);
      expect(receipts()).toBe(1);
    } finally { await device.close(); }
  });

  it('about a conversation is recorded as its command alone, once it names the data held now', async () => {
    const router = new MethodRouter();
    const remove = vi.fn(() => ({ ok: true as const }));
    router.registerCommand('conversations.delete', ({ id }) => ({ conversationId: id, kind: 'delete' }), remove);
    const device = await greeted(router);
    const params = { id: 'notes', clientRequestId: newRequestId() };
    const commands = () => fixture.store.db.prepare('SELECT conversation_id,seq,kind FROM commands').all();
    try {
      expect((await device.ask('conversations.delete', params, { dataEpoch: 'before-the-restore' })).error?.code).toBe(RpcErrorCode.dataEpochChanged);
      expect(commands()).toEqual([]);

      expect((await device.ask('conversations.delete', params, { dataEpoch: epoch() })).result).toEqual({ ok: true });
      expect((await device.ask('conversations.delete', params, { dataEpoch: epoch() })).result).toEqual({ ok: true });
      expect((await device.ask('conversations.delete', { ...params, id: 'other' }, { dataEpoch: epoch() })).error?.code).toBe(RpcErrorCode.requestConflict);
      expect(remove).toHaveBeenCalledTimes(1);
      expect(commands()).toEqual([{ conversation_id: 'notes', seq: 1, kind: 'delete' }]);
      expect(receipts()).toBe(0);
    } finally { await device.close(); }
  });

  it('is refused for its data before anything else about it is looked at, reads and event subscriptions included', async () => {
    const router = new MethodRouter();
    const list = vi.fn(() => ({ items: [], deletedIds: [], deletedCursor: 0 }));
    router.register('conversations.list', list);
    const device = await greeted(router);
    const other = { dataEpoch: 'before-the-restore' };
    try {
      // This server has no `conversations.delete`.
      expect((await device.ask('conversations.delete', { id: 'notes', clientRequestId: newRequestId() }, other)).error?.code).toBe(RpcErrorCode.dataEpochChanged);
      expect((await device.ask('conversations.list', {}, other)).error?.code).toBe(RpcErrorCode.dataEpochChanged);
      expect((await device.ask('events.subscribe', { since: 0 }, other)).error?.code).toBe(RpcErrorCode.dataEpochChanged);
      expect(list).not.toHaveBeenCalled();
    } finally { await device.close(); }
  });

  it('is not answered from the receipt of the same request when the server holds other data', async () => {
    const router = new MethodRouter();
    router.register('conversations.delete', () => ({ ok: true }));
    const device = await greeted(router);
    const asked = { dataEpoch: epoch() };
    const params = { id: 'notes', clientRequestId: newRequestId() };
    try {
      expect((await device.ask('conversations.delete', params, asked)).result).toEqual({ ok: true });
      // The restored backup kept the receipt.
      setSetting(fixture.store, 'dataEpoch', 'restored');
      expect((await device.ask('conversations.delete', params, asked)).error?.code).toBe(RpcErrorCode.dataEpochChanged);
    } finally { await device.close(); }
  });

  it('commits nothing when the data changed while it was being prepared', async () => {
    const router = new MethodRouter();
    const commit = vi.fn(() => ({ ok: true as const }));
    const change = vi.fn(async () => { setSetting(fixture.store, 'dataEpoch', 'restored'); });
    router.registerPrepared('conversations.delete', change, commit);
    const device = await greeted(router);
    const params = { id: 'notes', clientRequestId: newRequestId() };
    try {
      expect((await device.ask('conversations.delete', params, { dataEpoch: epoch() })).error?.code).toBe(RpcErrorCode.dataEpochChanged);
      expect(commit).not.toHaveBeenCalled();
      expect(receipts()).toBe(0);

      expect((await device.ask('conversations.delete', params, { dataEpoch: 'restored' })).result).toEqual({ ok: true });
      expect(commit).toHaveBeenCalledTimes(1);
    } finally { await device.close(); }
  });

  it('records no result of a lasting operation when the data changed under it', async () => {
    const router = new MethodRouter();
    router.registerDurable('conversations.delete', async (_params, _context, record) => {
      setSetting(fixture.store, 'dataEpoch', 'restored');
      record(fixture.store, { ok: true });
    });
    const device = await greeted(router);
    try {
      expect((await device.ask('conversations.delete', { id: 'notes', clientRequestId: newRequestId() }, { dataEpoch: epoch() })).error?.code)
        .toBe(RpcErrorCode.dataEpochChanged);
      expect(receipts()).toBe(0);
    } finally { await device.close(); }
  });
});

describe('a request of the server to a computer', () => {
  let registry: SessionRegistry;
  let office: FileSession;
  const send = () => registry.remoteSession(office.device.deviceId)!
    .requestDevice('remote.task.send', { conversationId: 'notes', message: 'Continue', clientRequestId: newRequestId() });

  beforeEach(async () => {
    registry = new SessionRegistry();
    office = await openFileSession(fixture.store, { registry });
    await office.client.sendPresence(true);
    await vi.waitFor(() => expect(registry.remoteSession(office.device.deviceId)).toBeDefined());
  });
  afterEach(() => office.close());

  it('names the data the server holds, and the computer greeted with that data carries it out', async () => {
    const carriedOut = vi.fn(async () => ({ ok: true as const }));
    office.client.onDeviceRequest('remote.task.send', carriedOut);

    await expect(send()).resolves.toEqual({ ok: true });
    expect(carriedOut).toHaveBeenCalledTimes(1);
  });

  it('is not carried out by a computer that was greeted with other data', async () => {
    const carriedOut = vi.fn(async () => ({ ok: true as const }));
    office.client.onDeviceRequest('remote.task.send', carriedOut);
    setSetting(fixture.store, 'dataEpoch', 'restored');

    await expect(send()).rejects.toThrow('The request belongs to other server data');
    expect(carriedOut).not.toHaveBeenCalled();

    await office.reconnect();
    await office.client.sendPresence(true);
    await vi.waitFor(() => expect(registry.remoteSession(office.device.deviceId)).toBeDefined());
    await expect(send()).resolves.toEqual({ ok: true });
  });
});
