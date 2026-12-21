import { expect, it } from 'vitest';
import fixture from '../../../protocol/fixtures/v1/device.remoteControlChanged.event.json';
import { CloudClient, type CloudTransport } from '@/core/cloud/client';
import { SessionRegistry } from '../link/session';
import { testStore } from '../testing/fixtures';
import { fileTransport, openFileSession } from './testing/fileServer';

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
