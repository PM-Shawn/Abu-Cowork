import { expect, it } from 'vitest';
import { mirrorConversation } from './conversationMirror';
import type { CloudClient } from './client';

it('sends physical ledger lines after the acknowledged cursor and skips older conversations', async () => {
  const calls: unknown[] = [];
  const call = (async (_method: string, params: unknown) => { calls.push(params); return { ok: true }; }) as CloudClient['call'];
  const data = {
    id: 'notes', index: { version: 1, entries: { notes: { id: 'notes', title: 'Notes', createdAt: 11, updatedAt: 13 } } },
    lines: [1, 2].map(i => ({ id: String(i), role: 'user' as const, timestamp: 11, content: String(i) })), checkpoint: null,
  };
  await mirrorConversation(call, data, { connectedAt: 11 });
  expect(calls).toEqual([]);
  await mirrorConversation(call, data, { connectedAt: 10, received: 1 });
  expect(calls).toEqual([expect.objectContaining({ id: 'notes', ledgerFromLine: 1, lines: [data.lines[1]] })]);
  calls.length = 0;
  await mirrorConversation(call, data, { connectedAt: 20, received: 1 });
  expect(calls).toEqual([expect.objectContaining({ ledgerFromLine: 1, lines: [data.lines[1]] })]);
});
