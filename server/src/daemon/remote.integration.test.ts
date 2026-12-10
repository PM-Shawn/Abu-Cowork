import { expect, it, vi } from 'vitest';
import { useChatStore } from '@/stores/chatStore';
import { useHandoffStore } from '@/core/cloud/handoff';
import { watchRemoteControl, useRemoteControlStore } from '@/core/cloud/remoteControl';
import { runAgentLoopDispatched } from '@/core/agent/agentLoopRunner';
import { SessionRegistry } from '../link/session';
import { testStore } from '../testing/fixtures';
import { newRequestId } from '../testing/linkFixture';
import { registerRemoteMethods } from './remote';
import { openFileSession } from './testing/fileServer';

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
