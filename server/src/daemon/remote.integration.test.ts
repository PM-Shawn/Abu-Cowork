import { expect, it, vi } from 'vitest';
import { useChatStore } from '@/stores/chatStore';
import { useHandoffStore } from '@/core/cloud/handoff';
import { watchRemoteControl, useRemoteControlStore } from '@/core/cloud/remoteControl';
import { runAgentLoopDispatched } from '@/core/agent/agentLoopRunner';
import { CloudClient } from '@/core/cloud/client';
import { createEventLog } from '../link/events';
import { SessionRegistry } from '../link/session';
import { testStore } from '../testing/fixtures';
import { newRequestId } from '../testing/linkFixture';
import { registerRemoteMethods } from './remote';
import { fileTransport, openFileSession } from './testing/fileServer';

vi.mock('@/core/agent/agentLoopRunner', () => ({ runAgentLoopDispatched: vi.fn(async () => ({ reason: 'completed' })) }));

it('forwards once to the computer holding the conversation and checks its consent', async () => {
  const { store, dispose } = testStore();
  const registry = new SessionRegistry();
  const office = await openFileSession(store, { registry, name: 'Office' });
  const laptop = await openFileSession(store, { registry, router: office.router, name: 'Laptop' });
  registerRemoteMethods(office.router, store, registry);
  useChatStore.setState({ conversations: { notes: { id: 'notes', title: 'Notes', status: 'idle', messages: [], createdAt: 1, updatedAt: 1 } } });
  const stop = watchRemoteControl(office.client, office.device.deviceId, office.identity.serverId);
  store.db.prepare("INSERT INTO conversations(id,title,location,device_id,status,created_at,updated_at) VALUES('notes','Notes','device',?,'finished',1,1)").run(office.device.deviceId);
  const send = (clientRequestId: string) => laptop.client.call('remote.task.send', { conversationId: 'notes', message: 'Continue', clientRequestId });
  try {
    expect(useHandoffStore.getState().conversations.notes).toBeUndefined();
    expect(laptop.device.deviceId).not.toBe(office.device.deviceId);
    await expect(send(newRequestId())).rejects.toThrow();
    useRemoteControlStore.getState().setAllowRemoteControl(true);
    await office.client.call('session.hello', { deviceId: office.device.deviceId, appVersion: '1', platform: 'darwin',
      protocolVersion: 1, minServerProtocol: 1, capabilities: [] });
    const token = newRequestId();
    expect(await Promise.all([send(token), send(token)])).toEqual([{ ok: true }, { ok: true }]);
    expect(await send(token)).toEqual({ ok: true });
    expect(runAgentLoopDispatched).toHaveBeenCalledExactlyOnceWith('notes', 'Continue', expect.objectContaining({ initiatedBy: 'automation' }));
    const preparing = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    const controller = new AbortController();
    vi.mocked(runAgentLoopDispatched).mockImplementationOnce(async (_id, _text, options) => {
      preparing.resolve();
      await resume.promise;
      options?.onAbortControllerReady?.(controller);
      finished.resolve();
      return { reason: 'aborted' };
    });
    const next = send(newRequestId());
    await preparing.promise;
    useRemoteControlStore.getState().setAllowRemoteControl(false);
    useRemoteControlStore.getState().setAllowRemoteControl(true);
    resume.resolve();
    await finished.promise;
    expect(controller.signal.aborted).toBe(true);
    await expect(next).rejects.toThrow(/disabled/);
    const running = new AbortController();
    const done = Promise.withResolvers<void>();
    vi.mocked(runAgentLoopDispatched).mockImplementationOnce(async (_id, _text, options) => {
      options?.onAbortControllerReady?.(running);
      await done.promise;
      return { reason: 'aborted' };
    });
    expect(await send(newRequestId())).toEqual({ ok: true });
    useRemoteControlStore.getState().setAllowRemoteControl(false);
    expect(running.signal.aborted).toBe(true);
    done.resolve();
  } finally {
    stop();
    useRemoteControlStore.getState().setAllowRemoteControl(false);
    await laptop.close();
    await office.close();
    dispose();
  }
});

// The server reads the lines of a session in order: the answer to session.hello follows the presence before it.
async function presence(client: CloudClient, deviceId: string, allowed: boolean): Promise<void> {
  await client.sendPresence(allowed);
  await client.call('session.hello', { deviceId, appVersion: '1', platform: 'darwin', protocolVersion: 1, minServerProtocol: 1, capabilities: [] });
}

it('tells the devices connected at that moment each time a computer starts or stops taking remote control, or goes offline, and keeps none of it', async () => {
  vi.useFakeTimers();
  const { store, dispose, clock } = testStore();
  const registry = new SessionRegistry();
  const events = createEventLog(store);
  const office = await openFileSession(store, { registry, events, name: 'Office' });
  const laptop = await openFileSession(store, { registry, events, name: 'Laptop' });
  const phone = await openFileSession(store, { registry, events, name: 'Phone', type: 'mobile' });
  const laptopTold: unknown[] = [];
  const phoneTold: unknown[] = [];
  await laptop.client.subscribe(null, (event) => { if (event.type === 'device.remoteControlChanged') laptopTold.push(event.payload); });
  await phone.client.subscribe(null, (event) => { if (event.type === 'device.remoteControlChanged') phoneTold.push(event.payload); });
  const base = events.currentSeq();
  const officeId = office.device.deviceId;
  const officeIs = (remoteControl: string) => ({ deviceId: officeId, remoteControl });
  try {
    await presence(office.client, officeId, false);
    await presence(office.client, officeId, false);
    expect(laptopTold).toEqual([officeIs('disabled')]);
    await presence(office.client, officeId, true);
    await presence(office.client, officeId, true);
    expect(laptopTold).toEqual([officeIs('disabled'), officeIs('allowed')]);
    // A presence not renewed for a minute ends, at the same moment for what devices are told and for what is forwarded,
    // whatever the server's clock is set to meanwhile.
    clock.advance(-60 * 60_000);
    await vi.advanceTimersByTimeAsync(59_999);
    expect([registry.controlState(officeId), !!registry.remoteSession(officeId)]).toEqual(['allowed', true]);
    await vi.advanceTimersByTimeAsync(1);
    expect([registry.controlState(officeId), !!registry.remoteSession(officeId)]).toEqual(['offline', false]);
    expect(laptopTold).toEqual([officeIs('disabled'), officeIs('allowed'), officeIs('offline')]);
    await presence(office.client, officeId, true);
    await office.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(laptopTold).toEqual([officeIs('disabled'), officeIs('allowed'), officeIs('offline'), officeIs('allowed'), officeIs('offline')]);
    expect(phoneTold).toEqual(laptopTold);
    // A device that connects later reads the state from the lists: no change is kept to be sent again.
    expect(events.since(base).filter((event) => event.type === 'device.remoteControlChanged')).toEqual([]);
  } finally {
    await phone.close();
    await laptop.close();
    await office.close();
    dispose();
    vi.useRealTimers();
  }
});

it('takes the state of a computer connected twice, and the computer a request goes to, from its newest connection', async () => {
  const { store, dispose } = testStore();
  const registry = new SessionRegistry();
  const office = fileTransport(store, { registry, name: 'Office' });
  const laptop = await openFileSession(store, { registry, events: office.events, router: office.router, name: 'Laptop' });
  registerRemoteMethods(office.router, store, registry);
  store.db.prepare("INSERT INTO conversations(id,title,location,device_id,status,created_at,updated_at) VALUES('notes','Notes','device',?,'finished',1,1)").run(office.device.deviceId);
  const connection = () => new CloudClient({
    server: { serverId: office.identity.serverId, serverEndpointId: office.identity.endpointId, serverName: 'Cloud', deviceId: office.device.deviceId },
    appVersion: '1', platform: 'darwin', onReset: () => {}, cursor: { load: () => null, save: () => {} }, transport: office.transport,
  });
  const older = connection();
  const newer = connection();
  const reached: string[] = [];
  older.onDeviceRequest('remote.task.send', async () => { reached.push('older'); return { ok: true }; });
  newer.onDeviceRequest('remote.task.send', async () => { reached.push('newer'); return { ok: true }; });
  const laptopTold: unknown[] = [];
  await laptop.client.subscribe(null, (event) => { if (event.type === 'device.remoteControlChanged') laptopTold.push(event.payload); });
  const officeId = office.device.deviceId;
  const send = () => laptop.client.call('remote.task.send', { conversationId: 'notes', message: 'Continue', clientRequestId: newRequestId() });
  try {
    expect(await older.connect()).toBe('connected');
    await presence(older, officeId, true);
    expect(registry.controlState(officeId)).toBe('allowed');
    expect(await newer.connect()).toBe('connected');
    await presence(newer, officeId, false);
    expect(registry.controlState(officeId)).toBe('disabled');
    expect(laptopTold).toEqual([{ deviceId: officeId, remoteControl: 'allowed' }, { deviceId: officeId, remoteControl: 'disabled' }]);
    await expect(send()).rejects.toThrow(/offline or remote control is disabled/);
    await presence(newer, officeId, true);
    expect(registry.controlState(officeId)).toBe('allowed');
    expect(await send()).toEqual({ ok: true });
    expect(reached).toEqual(['newer']);
  } finally {
    older.close();
    newer.close();
    await laptop.close();
    await Promise.all(office.serving);
    dispose();
  }
});
