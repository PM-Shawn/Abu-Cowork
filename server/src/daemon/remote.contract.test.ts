import { expect, it, vi } from 'vitest';
import fixture from '../../../protocol/fixtures/v1/device.remoteControlChanged.event.json';
import createRequest from '../../../protocol/fixtures/v1/remote.task.create.request.json';
import createResponse from '../../../protocol/fixtures/v1/remote.task.create.response.json';
import sendRequest from '../../../protocol/fixtures/v1/remote.task.send.request.json';
import sendResponse from '../../../protocol/fixtures/v1/remote.task.send.response.json';
import { CloudClient, type CloudTransport } from '@/core/cloud/client';
import { SessionRegistry } from '../link/session';
import { testStore } from '../testing/fixtures';
import { newRequestId } from '../testing/linkFixture';
import { registerRemoteMethods } from './remote';
import { fileTransport, openFileSession } from './testing/fileServer';

it('hands the v1 requests to start and to continue a task to the computer they are for, and its answers back', async () => {
  const { store, dispose } = testStore();
  const registry = new SessionRegistry();
  const office = await openFileSession(store, { registry, name: 'Office' });
  const laptop = await openFileSession(store, { registry, router: office.router, name: 'Laptop' });
  registerRemoteMethods(office.router, store, registry);
  store.db.prepare("INSERT INTO conversations(id,title,location,device_id,status,created_at,updated_at) VALUES(?,'Notes','device',?,'finished',1,1)")
    .run(sendRequest.params.conversationId, office.device.deviceId);
  const received: unknown[] = [];
  let created: object = createResponse.result;
  office.client.onDeviceRequest('remote.task.create', async (params) => { received.push(params); return created as typeof createResponse.result; });
  office.client.onDeviceRequest('remote.task.send', async (params) => { received.push(params); return { ok: true }; });
  const create = async (extra: object = {}) => laptop.client.call('remote.task.create', {
    ...createRequest.params, permissionMode: 'smart', workspace: { kind: 'empty' },
    origin: { deviceId: office.device.deviceId }, clientRequestId: newRequestId(), ...extra,
  });
  try {
    await office.client.sendPresence(true);
    await vi.waitFor(() => expect(registry.remoteSession(office.device.deviceId)).toBeDefined());

    expect(await create()).toEqual(createResponse.result);
    expect(await laptop.client.call('remote.task.send', sendRequest.params)).toEqual(sendResponse.result);
    expect(received).toEqual([
      { ...createRequest.params, origin: { deviceId: office.device.deviceId }, clientRequestId: expect.any(String) },
      sendRequest.params,
    ]);

    // A task there names its model, starts without a folder of the server and is answered by its conversation alone.
    await expect(create({ model: undefined })).rejects.toThrow();
    await expect(create({ workspace: { kind: 'cloudFolder', folderId: 'reports' } })).rejects.toThrow();
    expect(received).toHaveLength(2);
    created = { ...createResponse.result, queuePosition: 0 };
    await expect(create()).rejects.toThrow();
  } finally {
    await laptop.close();
    await office.close();
    dispose();
  }
});

it('writes the v1 remote control change of a computer that goes offline to the other devices', async () => {
  const { store, dispose } = testStore();
  const registry = new SessionRegistry();
  const office = await openFileSession(store, { registry, name: 'Office' });
  const laptop = fileTransport(store, { registry, events: office.events, name: 'Laptop' });
  const lines: string[] = [];
  const recording: CloudTransport = { open: async (server) => {
    const link = await laptop.transport.open(server);
    return { ...link, read: async () => {
      const read = await link.read();
      if (Array.isArray(read)) lines.push(...read);
      return read;
    } };
  } };
  const client = new CloudClient({
    server: { serverId: laptop.identity.serverId, serverEndpointId: laptop.identity.endpointId, serverName: 'Cloud', deviceId: laptop.device.deviceId },
    appVersion: '1', platform: 'darwin', onReset: () => {}, cursor: { load: () => null, save: () => {} }, transport: recording,
  });
  try {
    expect(await client.connect()).toBe('connected');
    await client.subscribe(null, () => {});
    await office.client.sendPresence(true);
    await office.client.call('session.hello', { deviceId: office.device.deviceId, appVersion: '1', platform: 'darwin',
      protocolVersion: 2, minServerProtocol: 2, capabilities: [] });
    await office.close();
    await client.call('session.hello', { deviceId: laptop.device.deviceId, appVersion: '1', platform: 'darwin',
      protocolVersion: 2, minServerProtocol: 2, capabilities: [] });
    const told = lines.map((line) => JSON.parse(line)).filter((message) => message.params?.type === 'device.remoteControlChanged');
    expect(told.at(-1)).toEqual({
      ...fixture,
      params: { ...fixture.params, seq: office.events.currentSeq(), payload: { ...fixture.params.payload, deviceId: office.device.deviceId } },
    });
  } finally {
    client.close();
    await office.close();
    await Promise.all(laptop.serving);
    dispose();
  }
});
