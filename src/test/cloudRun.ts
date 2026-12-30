import { vi } from 'vitest';
import { cloudConnection, type CloudSnapshot } from '@/core/cloud/connection';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import type { Conversation, Message } from '@/types';

const SERVER = { deviceId: 'd', serverId: 's', serverName: 'Server', serverEndpointId: 'e' };

/**
 * Shows the conversation `id`, which the connected server runs as `runId`. `call` receives what the page
 * asks the server for.
 */
export function showCloudRun(id: string, messages: Message[], more: Partial<Conversation> = {}, runId = 'run-1') {
  let snapshot = { status: 'connected', revision: 1, server: SERVER, dataEpoch: 'epoch-1' } as CloudSnapshot;
  const call = vi.fn();
  const spies = [
    vi.spyOn(cloudConnection, 'getSnapshot').mockImplementation(() => snapshot),
    vi.spyOn(cloudConnection, 'on').mockReturnValue({ call, prepareCall: vi.fn() }),
  ];
  const list = (status: 'running' | 'finished') => useCloudTaskStore.getState().setConversations([
    { id, title: 'Report', location: 'cloud', locationCurrent: true, updatedAt: 1, contentRevision: 1, status, runId },
  ], snapshot, []);
  list('running');
  useChatStore.setState((state) => {
    state.conversations[id] = { id, title: 'Report', createdAt: 1, updatedAt: 1, status: 'running', readOnly: true, messages, ...more };
  });
  return {
    call,
    /** The connection is lost; a page shows it once it renders again. */
    lose(): void { snapshot = { ...snapshot, status: 'offline', revision: 2 }; },
    finish(): void { list('finished'); },
    close(): void {
      useCloudTaskStore.getState().setConversations([], snapshot, []);
      for (const spy of spies) spy.mockRestore();
    },
  };
}
