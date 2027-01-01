import { createHash } from 'node:crypto';
import type { TodoProposal } from '@abu/protocol';
import type { MethodRouter } from '../link/session';
import type { Store } from '../store/store';

const PAGE = 1_000;

export interface NewTodoProposal {
  runId: string;
  conversationId: string;
  toolUseId: string;
  title: string;
  summary: string;
}

/** Keeps the proposal for the computer that started the run. False when this step proposed it before. */
export function proposeTodo(store: Store, { runId, conversationId, toolUseId, title, summary }: NewTodoProposal): boolean {
  const id = 't_' + createHash('sha256').update(JSON.stringify([conversationId, runId, toolUseId])).digest('hex').slice(0, 32);
  return store.db.prepare(`INSERT INTO todo_proposals (id, device_id, conversation_id, title, summary, created_at)
    VALUES (?, (SELECT created_by_device_id FROM runs WHERE id = ?), ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`)
    .run(id, runId, conversationId, title, summary, store.now()).changes === 1;
}

/** A proposal belongs to one inbox: one whose computer is not paired any more goes to the first that asks. */
function takeProposals(store: Store, deviceId: string): TodoProposal[] {
  store.db.prepare(`UPDATE todo_proposals SET device_id = ? WHERE device_id IS NULL OR device_id NOT IN
    (SELECT id FROM devices WHERE type = 'desktop' AND removed_at IS NULL)`).run(deviceId);
  return store.db.prepare(`SELECT id, conversation_id AS conversationId, title, summary, created_at AS createdAt
    FROM todo_proposals WHERE device_id = ? ORDER BY created_at, id LIMIT ${PAGE}`).all(deviceId) as unknown as TodoProposal[];
}

export function registerTodoMethods(router: MethodRouter, store: Store): void {
  router.register('todos.pull', (_, { device }) => ({
    items: device.type === 'desktop' ? takeProposals(store, device.deviceId).map(item => ({ ...item })) : [],
  }));
  router.register('todos.ack', ({ ids }, { device }) => {
    const remove = store.db.prepare('DELETE FROM todo_proposals WHERE id = ? AND device_id = ?');
    for (const id of ids) remove.run(id, device.deviceId);
    return { ok: true as const };
  });
}
