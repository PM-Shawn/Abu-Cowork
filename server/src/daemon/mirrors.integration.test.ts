import { appendFileSync, readFileSync, statSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { methods, RpcErrorCode } from '@abu/protocol';
import { createLedgerEvent } from '@/core/session/messageLedger';
import { registerCoreMethods } from '../link/coreMethods';
import { SessionRegistry } from '../link/session';
import { TransferRegistry } from '../link/transfers';
import { createTasks, registerTaskMethods } from './workspaces';
import { testStore } from '../testing/fixtures';
import { newRequestId } from '../testing/linkFixture';
import { registerMirrorMethods } from './mirrors';
import { conversationDirectory } from './runState';
import { openFileSession } from './testing/fileServer';
import { mirrorConversation } from '@/core/cloud/conversationMirror';

it('publishes the shorter mirror and its new contentRevision together on msg.truncate', async () => {
  const { store, clock, dispose } = testStore();
  const registry = new SessionRegistry();
  const desktop = await openFileSession(store, { registry });
  const { router, events, client } = desktop;
  try {
    registerCoreMethods(router, { store, registry, transfers: new TransferRegistry(clock), gate: () => undefined });
    registerTaskMethods(router, createTasks(store, () => { throw new Error('Unexpected run'); }));
    registerMirrorMethods(router, store, events);
    const id = 'notes';
    const createdAt = clock() + 1;
    const index = { version: 1, entries: { notes: { id, title: 'Notes', createdAt, updatedAt: createdAt + 1 } } };
    const revision = async () => (await client.call('conversations.list', {})).items.find(item => item.id === id)!.contentRevision;
    const read = () => client.call('conversations.read', { id, fromLine: 0, limit: 1000 });
    const lines = ['keep', 'remove'].map(content => ({ id: content, content, role: 'user' as const, timestamp: createdAt }));
    await client.call('conversations.mirror', { id, index, ledgerFromLine: 0, lines, checkpoint: null, clientRequestId: newRequestId() });
    const before = await revision();
    expect((await read()).lines).toEqual(lines);
    // Older metadata leaves only the appended ledger event to advance the revision.
    index.entries.notes.updatedAt = createdAt;
    const truncate = createLedgerEvent('msg.truncate', { id: 'cut', from: 'remove', timestamp: createdAt });
    await client.call('conversations.mirror', methods['conversations.mirror'].params.parse({
      id, index, ledgerFromLine: 2, lines: [truncate], checkpoint: null, clientRequestId: newRequestId(),
    }));
    const after = await revision();
    expect(after).toBeGreaterThan(before);
    expect((await read()).lines).toEqual([lines[0]]);
    expect(await revision()).toBe(after);
  } finally { await desktop.close(); dispose(); }
});

it('transfers oversized UTF-8 ledger lines in bounded requests and commits complete lines', async () => {
  const { store, clock, dispose } = testStore();
  const desktop = await openFileSession(store, {});
  registerMirrorMethods(desktop.router, store, desktop.events);
  const id = 'large';
  const createdAt = clock() + 1;
  const lines = [1, 2].map(i => ({ id: String(i), role: 'user' as const, content: '报告'.repeat(1500000), timestamp: createdAt }));
  const sizes: number[] = [];
  const entry = { id, title: id, createdAt, updatedAt: createdAt };
  try {
    await mirrorConversation((method, params) => {
      sizes.push(Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: 100, method, dataEpoch: desktop.client.hello!.dataEpoch, params })) + 1);
      return desktop.client.call(method, params);
    }, { id, index: { version: 1, entries: { [id]: entry } }, lines, checkpoint: null },
    { connectedAt: createdAt - 1 });
    expect(Math.max(...sizes)).toBeLessThanOrEqual(8 * 1024 ** 2);
    expect(readFileSync(join(conversationDirectory(store.dataDir, id), 'messages.jsonl'), 'utf8')).toBe(lines.map(line => JSON.stringify(line) + '\n').join(''));
  } finally { await desktop.close(); dispose(); }
  // Moves more than 8 MiB through the real link: 0.8 s alone, past 5 s at a load average of 38.
}, 30_000);

it('accepts only contiguous lines from the owning computer after pairing', async () => {
  const { store, clock, dispose } = testStore();
  const desktop = await openFileSession(store, {});
  registerMirrorMethods(desktop.router, store, desktop.events);
  const laptop = await openFileSession(store, { router: desktop.router, name: 'Laptop' });
  const id = 'notes';
  const createdAt = clock() + 1;
  const line = (number: number) => ({ id: String(number), content: String(number), role: 'user' as const, timestamp: createdAt });
  const send = (client: typeof desktop.client, from: number, numbers: number[], created = createdAt) =>
    client.call('conversations.mirror', {
      id, index: { version: 1, entries: { [id]: { id, title: 'Notes', createdAt: created, updatedAt: createdAt } } },
      ledgerFromLine: from, lines: numbers.map(line), checkpoint: null, clientRequestId: newRequestId(),
    });
  try {
    await expect(send(desktop.client, 0, [1], clock() - 1)).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
    await send(desktop.client, 0, [1]);
    const ledger = join(conversationDirectory(store.dataDir, id), 'messages.jsonl');
    const inode = statSync(ledger).ino;
    const history = readFileSync(ledger, 'utf8');
    appendFileSync(ledger, '{"partial":');
    await expect(send(desktop.client, 2, [2])).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
    await expect(send(laptop.client, 1, [2])).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
    await expect(send(desktop.client, 0, [3])).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
    await send(desktop.client, 0, [1, 2]);
    await send(desktop.client, 1, [2]);
    expect(statSync(ledger).ino).toBe(inode);
    const extended = readFileSync(ledger, 'utf8');
    expect(extended.startsWith(history)).toBe(true);
    expect(extended.trimEnd().split('\n').map(record => JSON.parse(record))).toEqual([line(1), line(2)]);
    expect(desktop.events.since(0).map(event => event.payload)).toEqual([
      { conversationId: id, receivedLines: 1 }, { conversationId: id, receivedLines: 2 },
    ]);
    expect(store.db.prepare('SELECT received_lines, device_id, ledger_bytes FROM conversation_mirrors').all()).toEqual([
      { received_lines: 2, device_id: desktop.device.deviceId, ledger_bytes: Buffer.byteLength(extended) },
    ]);
  } finally {
    await laptop.close();
    await desktop.close();
    dispose();
  }
});

it('rejects a mirror that would exceed the same computer’s combined quota', async () => {
  const { store, clock, dispose } = testStore();
  const desktop = await openFileSession(store, {});
  registerMirrorMethods(desktop.router, store, desktop.events);
  const laptop = await openFileSession(store, { router: desktop.router, name: 'Laptop' });
  const send = (client: typeof desktop.client, id: string) => client.call('conversations.mirror', {
    id, index: { version: 1, entries: { [id]: { id, title: id, createdAt: clock() + 1, updatedAt: clock() + 1 } } },
    ledgerFromLine: 0, lines: [{ id: 'message', role: 'user', content: 'Hello', timestamp: clock() + 1 }],
    checkpoint: null, clientRequestId: newRequestId(),
  });
  try {
    await send(desktop.client, 'existing');
    const ledger = join(conversationDirectory(store.dataDir, 'existing'), 'messages.jsonl');
    truncateSync(ledger, 2 * 1024 ** 3);
    await expect(send(desktop.client, 'rejected')).rejects.toMatchObject({ code: RpcErrorCode.diskFull });
    expect(store.db.prepare("SELECT id FROM conversations WHERE id='rejected'").get()).toBeUndefined();
    await expect(send(laptop.client, 'accepted')).resolves.toEqual({ ok: true });
  } finally {
    await laptop.close();
    await desktop.close();
    dispose();
  }
});
