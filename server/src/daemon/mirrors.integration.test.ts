import { appendFileSync, readFileSync, statSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { RpcErrorCode } from '@abu/protocol';
import { testStore } from '../testing/fixtures';
import { newRequestId } from '../testing/linkFixture';
import { registerMirrorMethods } from './mirrors';
import { conversationDirectory } from './runState';
import { openFileSession } from './testing/fileServer';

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
    store.db.prepare('UPDATE conversation_mirrors SET ledger_bytes=NULL WHERE conversation_id=?').run(id);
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
