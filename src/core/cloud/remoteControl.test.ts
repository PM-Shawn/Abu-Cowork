// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { useChatStore } from '@/stores/chatStore';
import type { CloudClient } from './client';
import { useHandoffStore } from './handoffStore';
import { useRemoteControlStore, watchRemoteControl } from './remoteControl';

const handoff = vi.hoisted(() => ({ handoffToCloud: vi.fn(async () => {}) }));
vi.mock('./handoff', async () => ({
  handoffToCloud: handoff.handoffToCloud,
  useHandoffStore: (await vi.importActual<typeof import('./handoffStore')>('./handoffStore')).useHandoffStore,
}));

afterEach(() => {
  useRemoteControlStore.setState({ allowRemoteControl: false });
  useHandoffStore.setState({ serverConversations: {} });
});

it('acts on the conversation of this computer that the server names by the id of its cloud task', async () => {
  const requests = new Map<string, (params: Record<string, unknown>) => Promise<unknown>>();
  const client = {
    state: 'offline',
    onDeviceRequest: (method: string, handler: (params: Record<string, unknown>) => Promise<unknown>) => {
      requests.set(method, handler);
      return () => {};
    },
    onDeviceRunFinished: () => () => {},
    onDeviceStepDenied: () => () => {},
    sendPresence: vi.fn(async () => {}),
  } as unknown as CloudClient;
  useRemoteControlStore.setState({ allowRemoteControl: true });
  useHandoffStore.setState({ serverConversations: { notes: { serverId: 'server', conversationId: 'cloud-9' } } });
  useChatStore.setState({
    loadConversation: async () => {},
    conversations: { notes: { id: 'notes', title: 'Notes', createdAt: 1, updatedAt: 1, messages: [], status: 'idle' } },
  });
  const stop = watchRemoteControl(client, 'office', 'server');
  try {
    await requests.get('remote.handoff')!({ conversationId: 'cloud-9', clientRequestId: 'request' });
    expect(handoff.handoffToCloud).toHaveBeenCalledExactlyOnceWith('notes', expect.any(AbortSignal));
  } finally {
    stop();
  }
});
