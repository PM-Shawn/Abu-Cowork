import { expect, it } from 'vitest';
import { RpcErrorCode } from '@abu/protocol';
import { testStore } from '../testing/fixtures';
import { newRequestId } from '../testing/linkFixture';
import { registerMirrorMethods } from './mirrors';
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
    await expect(send(desktop.client, 2, [2])).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
    await expect(send(laptop.client, 1, [2])).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
    await send(desktop.client, 0, [1, 2]);
    await send(desktop.client, 1, [2]);
    expect(store.db.prepare('SELECT received_lines, device_id FROM conversation_mirrors').all()).toEqual([
      { received_lines: 2, device_id: desktop.device.deviceId },
    ]);
  } finally {
    await laptop.close();
    await desktop.close();
    dispose();
  }
});
