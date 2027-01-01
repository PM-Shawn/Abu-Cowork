import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as native from '@abu/link-native';
import { ALPN, RpcErrorCode } from '@abu/protocol';
import { CLOSE_NOT_PAIRED, CLOSE_REMOVED, CloudClient, CloudRpcError, type CloudEvent } from '@/core/cloud/client';
import { createServerIdentity, type ServerIdentity } from '../store/identity';
import { listDevices, registerDevice } from '../store/devices';
import { setSetting } from '../store/settings';
import type { Store } from '../store/store';
import { testStore, type ManualClock } from '../testing/fixtures';
import { deviceWithKey, memoryCursor, newRequestId, pairTestDevice, type TestDevice } from '../testing/linkFixture';
import { endpointIdOf, generateEd25519 } from './keys';
import { defaultVersions, startLinkServices, type LinkServices } from './services';
import { EVENT_RETENTION_MS } from './events';

let nextPort = 27830;

function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([work, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${what} took longer than ${ms} ms`)), ms))]);
}

describe('server sessions', () => {
  let store: Store;
  let clock: ManualClock;
  let dispose: () => void;
  let identity: ServerIdentity;
  let services: LinkServices;
  let port: number;
  const devices: TestDevice[] = [];
  const clients: CloudClient[] = [];

  beforeEach(async () => {
    ({ store, clock, dispose } = testStore());
    identity = createServerIdentity(store, 'Office server');
    port = nextPort++;
    services = await startLinkServices({ store, identity, versions: defaultVersions('0.63.0'), bindPort: port, gate: () => undefined });
  });

  afterEach(async () => {
    for (const client of clients.splice(0)) client.close();
    for (const device of devices.splice(0)) await device.host.closeAll();
    await services?.stop();
    dispose();
  });

  function pair(name?: string): TestDevice {
    const device = pairTestDevice(store, identity, port, name);
    devices.push(device);
    // Devices are listed in pairing order.
    clock.advance(1);
    return device;
  }

  function client(device: TestDevice, cursor = memoryCursor(), onReset = () => {}): CloudClient {
    const created = new CloudClient({ transport: device.transport, server: device.server, appVersion: '0.63.0', platform: 'darwin', cursor, onReset });
    clients.push(created);
    return created;
  }

  async function connected(device: TestDevice): Promise<CloudClient> {
    const created = client(device);
    expect(await created.connect()).toBe('connected');
    return created;
  }

  it('greets a paired device with the server versions and data epoch', async () => {
    const desktop = pair();
    const session = await connected(desktop);
    expect(session.hello).toMatchObject({
      serverId: identity.serverId, serverVersion: '0.63.0', protocolVersion: 2, minClientProtocol: 2, serverTime: clock(),
    });
    expect(session.hello?.dataEpoch).toMatch(/^[0-9a-f-]{36}$/);
    expect(listDevices(store)[0]).toMatchObject({ platform: 'darwin', lastSeenAt: clock() });
  });

  it('closes a connection whose key was never paired', async () => {
    const stranger = pair();
    store.db.prepare('DELETE FROM devices').run();
    await expect(client(stranger).connect()).rejects.toThrow();
  });

  it('records authenticated activity once per minute and records disconnection', async () => {
    const desktop = pair();
    const session = await connected(desktop);
    const start = clock();
    clock.advance(59_999);
    await session.call('devices.list', {});
    expect(listDevices(store)[0].lastSeenAt).toBe(start);
    clock.advance(1);
    await session.call('devices.list', {});
    expect(listDevices(store)[0].lastSeenAt).toBe(clock());
    clock.advance(1);
    await desktop.host.closeAll();
    await services.stop();
    expect(listDevices(store)[0].lastSeenAt).toBe(clock());
  });

  it('reports not paired when the server closes the connection before the control stream opens', async () => {
    const stranger = pair();
    store.db.prepare('DELETE FROM devices').run();
    // The real native module, with the control stream opened only after the server's close
    // has arrived: the order a busy computer sees when its event loop runs late.
    const lateStream = {
      ...native,
      LinkEndpoint: {
        async bind(options: Parameters<typeof native.LinkEndpoint.bind>[0]) {
          const endpoint = await native.LinkEndpoint.bind(options);
          return {
            close: () => endpoint.close(),
            async connect(...args: Parameters<typeof endpoint.connect>) {
              const connection = await endpoint.connect(...args);
              return {
                close: (code: number, reason: string) => connection.close(code, reason),
                closed: () => connection.closed(),
                async openBi() {
                  await connection.closed();
                  return connection.openBi();
                },
              };
            },
          };
        },
      },
    } as unknown as typeof native;
    const late = deviceWithKey(stranger.device, stranger.seed, identity, port, lateStream);
    devices.push(late);
    const session = client(late);
    await expect(session.connect()).rejects.toThrow();
    expect(session.closeCode).toBe(CLOSE_NOT_PAIRED);
  });

  it('asks for session.hello before any other request', async () => {
    const desktop = pair();
    const linkId = await desktop.host.open(desktop.server);
    await desktop.host.send(linkId, '{"jsonrpc":"2.0","id":1,"method":"devices.list","params":{}}\n');
    const [reply] = (await desktop.host.read(linkId)) as string[];
    expect(JSON.parse(reply)).toMatchObject({ id: 1, error: { code: RpcErrorCode.helloRequired } });
  });

  it('answers a method no work package registered with methodNotFound', async () => {
    const session = await connected(pair());
    await expect(session.call('conversations.list', {})).rejects.toMatchObject({ code: RpcErrorCode.methodNotFound });
  });

  describe('devices', () => {
    it('closes a downloading bulk peer and the requesting session with removed', async () => {
      const office = pair();
      const session = await connected(office);
      const another = await connected(office);
      const endpoint = await native.LinkEndpoint.bind({ secretKey: office.seed, alpns: [], relayUrls: [], disableRelay: true });
      try {
        const bulk = await endpoint.connect(identity.endpointId, ALPN.bulk, { directAddrs: [`127.0.0.1:${port}`] });
        const stream = await bulk.openBi();
        let started!: () => void;
        const reading = new Promise<void>(resolve => { started = resolve; });
        let release!: (bytes: Uint8Array) => void;
        const data = new Promise<Uint8Array>(resolve => { release = resolve; });
        const transferId = services.transfers.offerDownload(office.device.deviceId, 'toolResult', () => { started(); return data; });
        try {
          await stream.write(Buffer.from(JSON.stringify({ transferId, kind: 'toolResult', offset: 0 }) + '\n'));
          await reading;
          const closed = [session, another].map(client => new Promise<void>(resolve =>
            client.onStateChange(state => { if (state === 'disconnected') resolve(); })));
          await within(Promise.all([
            session.call('devices.remove', { deviceId: office.device.deviceId, clientRequestId: newRequestId() }),
            ...closed, bulk.closed().then(reason => expect(reason?.code).toBe(CLOSE_REMOVED)),
          ]), 1000, 'closing authenticated connections');
          expect([session.closeCode, another.closeCode]).toEqual([CLOSE_REMOVED, CLOSE_REMOVED]);
          expect(services.transfers.has(transferId)).toBe(false);
        } finally { release(new Uint8Array()); }
      } finally { await endpoint.close(); }
    });
    it('lists, renames and removes devices; a removed device loses its connection within a second', async () => {
      const office = pair('Office computer');
      const laptop = pair('Laptop');
      const officeSession = await connected(office);
      const laptopSession = await connected(laptop);
      const laptopClosed = new Promise<void>((resolve) => laptopSession.onStateChange((state) => state === 'disconnected' && resolve()));

      expect((await officeSession.call('devices.list', {})).items.map((item) => item.name)).toEqual(['Office computer', 'Laptop']);
      await officeSession.call('devices.rename', { deviceId: laptop.device.deviceId, name: 'Home laptop', clientRequestId: newRequestId() });
      expect((await officeSession.call('devices.list', {})).items[1].name).toBe('Home laptop');

      await officeSession.call('devices.remove', { deviceId: laptop.device.deviceId, clientRequestId: newRequestId() });
      await within(laptopClosed, 1000, 'closing the removed device');
      expect(laptopSession.closeCode).toBe(CLOSE_REMOVED);
      expect(listDevices(store).map((device) => device.deviceId)).toEqual([office.device.deviceId]);
      const again = client(laptop);
      await expect(again.connect()).rejects.toThrow();
      expect(again.closeCode).toBe(CLOSE_NOT_PAIRED);
    });

    it('removes every other device and keeps the one that asked', async () => {
      const office = pair('Office computer');
      const others = [pair('Laptop'), pair('Studio')];
      const officeSession = await connected(office);
      const otherSessions = await Promise.all(others.map(connected));
      const closed = otherSessions.map((session) => new Promise<void>((resolve) => session.onStateChange((state) => state === 'disconnected' && resolve())));

      await officeSession.call('devices.removeOthers', { clientRequestId: newRequestId() });

      await within(Promise.all(closed), 1000, 'closing the other devices');
      expect(officeSession.state).toBe('connected');
      expect((await officeSession.call('devices.list', {})).items.map((item) => item.name)).toEqual(['Office computer']);
    });

    it('signs out the device that asked after answering it', async () => {
      const office = pair();
      const session = await connected(office);
      const closed = new Promise<void>((resolve) => session.onStateChange((state) => state === 'disconnected' && resolve()));
      expect(await session.call('devices.signOut', { clientRequestId: newRequestId() })).toEqual({ ok: true });
      await within(closed, 1000, 'closing the signed out device');
      expect(session.closeCode).toBe(CLOSE_REMOVED);
      expect(listDevices(store)).toEqual([]);
    });
  });

  describe('clientRequestId', () => {
    it('answers a repeated request with the first answer and refuses the same id with other content', async () => {
      const office = pair('Office computer');
      const laptop = pair('Laptop');
      const session = await connected(office);
      const clientRequestId = newRequestId();
      await session.call('devices.rename', { deviceId: laptop.device.deviceId, name: 'First', clientRequestId });
      store.db.prepare('UPDATE devices SET name = ? WHERE id = ?').run('Changed meanwhile', laptop.device.deviceId);

      expect(await session.call('devices.rename', { deviceId: laptop.device.deviceId, name: 'First', clientRequestId })).toEqual({ ok: true });
      expect(listDevices(store).find((device) => device.deviceId === laptop.device.deviceId)?.name).toBe('Changed meanwhile');
      await expect(session.call('devices.rename', { deviceId: laptop.device.deviceId, name: 'Second', clientRequestId }))
        .rejects.toMatchObject({ code: RpcErrorCode.requestConflict });
    });
  });

  describe('events', () => {
    it('replays missed events after since and then sends new ones', async () => {
      const office = pair();
      const first = services.events.publishEvent('pair.mobileRegistered', null, { deviceId: 'm1', name: 'Phone', model: 'iPhone' });
      services.events.publishEvent('pair.mobileRegistered', null, { deviceId: 'm2', name: 'Phone 2', model: 'iPhone' });
      const session = await connected(office);
      const received: CloudEvent[] = [];
      let resolveBoth: () => void;
      const both = new Promise<void>((resolve) => { resolveBoth = resolve; });
      await session.subscribe(first, (event) => {
        received.push(event);
        if (received.length === 2) resolveBoth();
      });
      services.events.publishEvent('pair.mobileRegistered', null, { deviceId: 'm3', name: 'Phone 3', model: 'iPhone' });
      await both;
      expect(received.map((event) => (event.payload as { deviceId: string }).deviceId)).toEqual(['m2', 'm3']);
    });

    it('hands over the events the server does not keep, between kept ones', async () => {
      const received: CloudEvent[] = [];
      const done = Promise.withResolvers<void>();
      const phone = (deviceId: string) => services.events.publishEvent('pair.mobileRegistered', null, { deviceId, name: 'Phone', model: 'iPhone' });
      await (await connected(pair())).subscribe(null, (event) => {
        received.push(event);
        if ((event.payload as { deviceId?: string }).deviceId === 'last') done.resolve();
      });
      phone('first');
      for (const tokensUsed of [10, 20]) {
        services.events.publishEvent('conversation.usage', 'c1', { conversationId: 'c1', usage: {
          percent: 1, tokensUsed, tokensMax: 1000, messageCountAtPublish: 1,
          breakdown: { version: 1, systemPrompt: tokensUsed, tools: 0, mcp: 0, skills: 0, conversation: 0 },
        } });
      }
      services.events.publishEvent('settings.changed', null, { cursor: 4 });
      services.events.publishEvent('device.remoteControlChanged', null, { deviceId: 'd2', remoteControl: 'offline' });
      phone('last');
      await within(done.promise, 10_000, 'the last event');
      expect(received.map(event => event.type)).toEqual([
        'pair.mobileRegistered', 'conversation.usage', 'conversation.usage', 'settings.changed', 'device.remoteControlChanged', 'pair.mobileRegistered',
      ]);
    });

    it('sends update, low storage and failed automatic backup events to desktops only, kept and live', async () => {
      const office = pair();
      const key = generateEd25519();
      const phoneDevice = registerDevice(store, {
        publicKey: endpointIdOf(key.publicKey), name: 'Phone', type: 'mobile', appVersion: '0.63.0', protocolVersion: 1,
      });
      const phone = deviceWithKey(phoneDevice, key.seed, identity, port);
      devices.push(phone);
      const publishAll = (marker: string) => {
        services.events.publishEvent('update.status', null, { state: 'available', fromVersion: '1.0.0', toVersion: '1.1.0' });
        services.events.publishEvent('storage.low', null, { freeBytes: 1024 });
        services.events.publishEvent('storage.changed', null, {});
        services.events.publishEvent('backup.autoFailed', null, { failedAt: clock() });
        services.events.publishEvent('pair.mobileRegistered', null, { deviceId: marker, name: 'Phone', model: 'iPhone' });
      };
      publishAll('kept');
      const seen = async (device: TestDevice) => {
        const received: CloudEvent[] = [];
        const done = Promise.withResolvers<void>();
        await (await connected(device)).subscribe(0, (event) => {
          received.push(event);
          if ((event.payload as { deviceId?: string }).deviceId === 'live') done.resolve();
        });
        return { received, done: done.promise };
      };
      const desktopEvents = await seen(office), phoneEvents = await seen(phone);
      publishAll('live');
      await within(Promise.all([desktopEvents.done, phoneEvents.done]), 10_000, 'the live events');
      const managed = ['update.status', 'storage.low', 'storage.changed', 'backup.autoFailed', 'pair.mobileRegistered'];
      expect(desktopEvents.received.map(event => event.type)).toEqual([...managed, ...managed]);
      expect(phoneEvents.received.map(event => event.type)).toEqual(['pair.mobileRegistered', 'pair.mobileRegistered']);
    });

    it('closes only the session whose device dropped while its events were being sent', async () => {
      const office = pair('Office');
      const laptop = pair('Laptop');
      const dropping = await connected(office);
      const staying = await connected(laptop);
      await dropping.subscribe(null, () => {});
      const received: string[] = [];
      await staying.subscribe(null, (event) => { received.push((event.payload as { deviceId: string }).deviceId); });
      const officeSessions = () => services.registry.sessions().filter((session) => session.device.deviceId === office.device.deviceId);
      const unhandled: unknown[] = [];
      const record = (reason: unknown) => { unhandled.push(reason); };
      process.on('unhandledRejection', record);
      try {
        dropping.close();
        // Events keep coming while the server learns that the office desktop is gone.
        let sent = 0;
        while (officeSessions().length > 0) {
          services.events.publishEvent('pair.mobileRegistered', null, { deviceId: `m${sent++}`, name: 'Phone', model: 'iPhone' });
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        services.events.publishEvent('pair.mobileRegistered', null, { deviceId: 'last', name: 'Phone', model: 'iPhone' });
        await within(new Promise<void>((resolve) => {
          const check = () => (received.includes('last') ? resolve() : setTimeout(check, 5));
          check();
        }), 5000, 'the last event');
        // A rejection is reported on the turn after the promise settles.
        await new Promise((resolve) => setTimeout(resolve, 50));
      } finally {
        process.off('unhandledRejection', record);
      }
      expect(unhandled).toEqual([]);
      expect(received.at(-1)).toBe('last');
      expect(await staying.call('devices.list', {})).toMatchObject({ items: expect.any(Array) });
    });

    it('refuses a position older than seven days, and the client starts from now and reads the lists again', async () => {
      const office = pair();
      services.events.publishEvent('pair.mobileRegistered', null, { deviceId: 'old', name: 'Phone', model: 'iPhone' });
      clock.advance(EVENT_RETENTION_MS + 1);
      services.events.publishEvent('pair.mobileRegistered', null, { deviceId: 'new', name: 'Phone', model: 'iPhone' });
      let resets = 0;
      const session = client(office, memoryCursor(), () => { resets++; });
      await session.connect();

      const raw = await session.call('events.subscribe', { since: 0 }).catch((error: unknown) => error);
      expect(raw).toBeInstanceOf(CloudRpcError);
      expect((raw as CloudRpcError).code).toBe(RpcErrorCode.eventsExpired);

      await session.subscribe(0, () => {});
      expect(resets).toBe(1);
    });

    it('drops the stored position when the data epoch changed', async () => {
      const office = pair();
      const cursor = memoryCursor({ dataEpoch: 'an-earlier-epoch', since: 41 });
      let resets = 0;
      const session = client(office, cursor, () => { resets++; });
      await session.connect();
      expect(resets).toBe(1);
      await session.subscribe(null, () => {});
      expect(cursor.value).toEqual({ dataEpoch: session.hello!.dataEpoch, since: 0 });
    });
  });

  describe('conversations.read', () => {
    function writeConversation(id: string, count: number, bigResult?: string): void {
      const now = clock();
      store.db.prepare(`INSERT INTO conversations (id, title, location, status, created_at, updated_at) VALUES (?, 'Report', 'cloud', 'finished', ?, ?)`)
        .run(id, now, now);
      const dir = join(store.dataDir, 'conversations', id);
      mkdirSync(join(dir, 'results'), { recursive: true });
      const lines: string[] = [];
      for (let index = 0; index < count; index++) {
        const message: Record<string, unknown> = { id: `m${index}`, role: index % 2 ? 'assistant' : 'user', content: `line ${index}`, timestamp: now + index };
        if (bigResult !== undefined && index === count - 1) {
          message.toolCalls = [{ id: 'tool-1', name: 'run_command', input: {}, result: bigResult, fullResultRef: { relPath: 'results/tool-1.txt' } }];
          writeFileSync(join(dir, 'results', 'tool-1.txt'), `${bigResult}-full`);
        }
        lines.push(JSON.stringify(message));
      }
      writeFileSync(join(dir, 'messages.jsonl'), `${lines.join('\n')}\n`);
    }

    it('returns the last 200 lines without a cursor and earlier lines with beforeLine', async () => {
      writeConversation('c1', 250);
      const session = await connected(pair());
      const last = await session.call('conversations.read', { id: 'c1' });
      expect(last).toMatchObject({ firstLine: 50, lastLine: 249, totalLines: 250 });
      expect(last.lines).toHaveLength(200);
      expect(last.lines[0].content).toBe('line 50');
      const earlier = await session.call('conversations.read', { id: 'c1', beforeLine: 50 });
      expect(earlier).toMatchObject({ firstLine: 0, lastLine: 49 });
      expect(earlier.lines.at(-1)?.content).toBe('line 49');
      const forward = await session.call('conversations.read', { id: 'c1', fromLine: 240, limit: 5 });
      expect(forward.lines.map((line) => line.id)).toEqual(['m240', 'm241', 'm242', 'm243', 'm244']);
    });

    it('sends the start of a tool result over 64 KiB and the whole result over the bulk stream', async () => {
      const big = 'x'.repeat(70 * 1024);
      writeConversation('c2', 3, big);
      const office = pair();
      const session = await connected(office);
      const read = await session.call('conversations.read', { id: 'c2' });
      const call = read.lines[2].toolCalls![0];
      expect(call.truncated).toBe(true);
      expect(call.result).toHaveLength(4 * 1024);
      expect(call).not.toHaveProperty('fullResultRef');

      const transfer = await session.call('conversations.readToolResult', { id: 'c2', toolUseId: 'tool-1' });
      expect(transfer).toMatchObject({ kind: 'toolResult', offset: 0 });
      const bytes = await office.host.download(office.server, transfer);
      expect(Buffer.from(bytes).toString('utf8')).toBe(`${big}-full`);
      const resumed = await office.host.download(office.server, { ...transfer, offset: 70 * 1024 });
      expect(Buffer.from(resumed).toString('utf8')).toBe('-full');
    });

    it('does not hand one device another device\'s transfer', async () => {
      writeConversation('c3', 1, 'y'.repeat(70 * 1024));
      const office = pair('Office computer');
      const laptop = pair('Laptop');
      const transfer = await (await connected(office)).call('conversations.readToolResult', { id: 'c3', toolUseId: 'tool-1' });
      await expect(laptop.host.download(laptop.server, transfer)).rejects.toThrow();
    });

    it('reports a conversation the server does not have', async () => {
      const session = await connected(pair());
      await expect(session.call('conversations.read', { id: 'missing' })).rejects.toMatchObject({ code: RpcErrorCode.notFound });
    });
  });

  describe('abu-http/1', () => {
    async function streamEnds(stream: native.LinkStream): Promise<boolean> {
      return stream.read(1024).then((chunk) => chunk === null, () => true);
    }

    /** The server closes the connection; depending on timing that surfaces at open, write or read. */
    async function exchange(connection: native.LinkConnection, line: string): Promise<Uint8Array | null> {
      const stream = await connection.openBi();
      await stream.write(Buffer.from(line));
      return stream.read(1024);
    }

    it('accepts only the connection service identity, and closes that identity on abu/1', async () => {
      const gateKey = generateEd25519();
      const gate = await native.LinkEndpoint.bind({ secretKey: gateKey.seed, relayUrls: [], alpns: [], disableRelay: true });
      const other = await native.LinkEndpoint.bind({ secretKey: generateEd25519().seed, relayUrls: [], alpns: [], disableRelay: true });
      setSetting(store, 'gateEndpointId', gate.endpointId);
      const directAddrs = [`127.0.0.1:${port}`];
      try {
        const forwarded = await gate.connect(identity.endpointId, ALPN.http, { directAddrs });
        const stream = await forwarded.openBi();
        await stream.write(Buffer.from('{"remoteAddr":"203.0.113.7:51000"}\n'));
        expect(await streamEnds(stream)).toBe(true);
        forwarded.close(0, 'done');

        const refused = await other.connect(identity.endpointId, ALPN.http, { directAddrs });
        await expect(exchange(refused, '{"remoteAddr":"203.0.113.7:51000"}\n')).rejects.toThrow(/not the connection service|connection lost|ConnectionLost/);

        const session = await gate.connect(identity.endpointId, ALPN.session, { directAddrs });
        await expect(exchange(session, '{"jsonrpc":"2.0","id":1,"method":"devices.list","params":{}}\n'))
          .rejects.toThrow(/cannot open sessions|connection lost|ConnectionLost/);
      } finally {
        await Promise.all([gate.close(), other.close()]);
      }
    });
  });
});
