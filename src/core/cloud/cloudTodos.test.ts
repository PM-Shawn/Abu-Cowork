// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useInboxStore } from '@/stores/inboxStore';
import type { AutomationSession } from './scheduleLocation';
import { receiveCloudTodos } from './cloudTodos';

const venue = { id: 't_1', conversationId: 'cloud-1', title: 'Book the venue', summary: 'Book the venue（due Friday）', createdAt: 1 };

describe('receiveCloudTodos', () => {
  let waiting: Array<typeof venue>;
  const call = vi.fn();
  const session = { serverId: 'office', call } as unknown as AutomationSession;
  const items = () => Object.values(useInboxStore.getState().items);

  beforeEach(() => {
    waiting = [venue];
    useInboxStore.setState({ items: {} });
    useCloudTaskStore.setState({ links: {} });
    call.mockReset().mockImplementation(async (method: string, params: { ids: string[] }) => {
      if (method === 'todos.pull') return { items: waiting };
      if (method !== 'todos.ack') throw new Error(`Unexpected RPC: ${method}`);
      // The server lets a proposal go only once the inbox has it.
      for (const id of params.ids) expect(useInboxStore.getState().items[id]).toBeDefined();
      waiting = waiting.filter(({ id }) => !params.ids.includes(id));
      return { ok: true };
    });
  });

  it('puts a proposal into the inbox before the server lets it go', async () => {
    await receiveCloudTodos(session);
    expect(items()).toEqual([expect.objectContaining({
      id: 't_1', type: 'agent_proposed_todo', status: 'pending', unread: true, conversationId: 'cloud-1',
      summary: venue.summary, payload: { draft: { title: 'Book the venue' } },
    })]);
    expect(waiting).toEqual([]);
  });

  it('shows a proposal once and keeps the answer the user gave when it is read again', async () => {
    call.mockImplementationOnce(async () => ({ items: [venue] })).mockImplementationOnce(async () => { throw new Error('connection lost'); });
    await expect(receiveCloudTodos(session)).rejects.toThrow('connection lost');
    useInboxStore.getState().accept('t_1');
    await receiveCloudTodos(session);
    expect(items()).toEqual([expect.objectContaining({ id: 't_1', status: 'accepted' })]);
  });
});
