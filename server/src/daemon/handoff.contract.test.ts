import { mkdir, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { events, methods, RpcErrorCode } from '@abu/protocol';
import type { z } from 'zod';
import ready from '../../../protocol/fixtures/v1/handoff.ready.event.json';
import { MethodRouter } from '../link/session';
import { newRequestId } from '../testing/linkFixture';
import { registerHandoffMethods } from './handoff';
import { conversationDirectory } from './runState';
import { openFileSession } from './testing/fileServer';
import { startRunFixture } from './testing/runFixture';

type PendingPage = z.output<typeof methods['handoff.pending']['result']>;
type PendingChunk = z.output<typeof methods['handoff.pending.read']['result']>;

it('returns the latest cloud plan and index through paged handoff reads', () => verifyPagedHandoff('Finished', 1));

it('returns an 18 MiB handoff across three bounded control replies', () => verifyPagedHandoff('报告'.repeat(3 * 1024 * 1024), 3), 60_000);

async function verifyPagedHandoff(content: string, expectedChunks: number) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-09T12:00:00Z'));
  const scratch = join(process.cwd(), '.agent', 'daemon-run-tests');
  await mkdir(scratch, { recursive: true });
  const fixture = await startRunFixture({ scratch, workerPath: join(scratch, 'worker.mjs'), answer: () => 'Finished' });
  const router = new MethodRouter();
  registerHandoffMethods(router, fixture.store, () => fixture.service, fixture.events, async () => []);
  const office = await openFileSession(fixture.store, { router, events: fixture.events });
  const laptop = await openFileSession(fixture.store, { name: 'Laptop', router, events: fixture.events });
  const { conversationId, package: packet } = ready.params.payload;
  const directory = conversationDirectory(fixture.store.dataDir, conversationId);
  const plannedSteps = [{ index: 0, description: 'Prepare the weekly report', status: 'completed' }];
  const sent = Promise.withResolvers<unknown>();
  const off = fixture.events.listen(event => { if (event.type === 'handoff.pendingChanged') sent.resolve(event.payload); });
  try {
    fixture.createConversation(conversationId, 'Weekly report');
    await mkdir(directory, { recursive: true });
    const entry = { ...packet.files['index.json'].entries['conversation-1'], totalCost: 1.25 };
    await writeFile(join(directory, 'index.json'), JSON.stringify({ version: 1, entries: { [conversationId]: entry } }));
    const message = { id: 'reply', role: 'assistant', timestamp: entry.updatedAt + 1, content, plannedSteps };
    await writeFile(join(directory, 'messages.jsonl'), packet.files['messages.jsonl'] + JSON.stringify(message) + '\n');
    const requestId = newRequestId();
    await office.client.call('handoff.toDevice.request', { conversationId, clientRequestId: requestId, deviceId: office.device.deviceId });
    expect(await sent.promise).toEqual({ conversationId, requestId, deviceId: office.device.deviceId });
    const chunks: Buffer[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const chunk: PendingChunk = await office.client.call('handoff.pending.read', { conversationId, requestId, offset });
      expect(Buffer.byteLength(JSON.stringify(chunk))).toBeLessThan(16 * 1024 ** 2);
      chunks.push(Buffer.from(chunk.data, 'base64'));
      offset = chunk.nextOffset;
    }
    expect(chunks).toHaveLength(expectedChunks);
    const payload = events['handoff.ready'].parse(JSON.parse(Buffer.concat(chunks).toString()));
    expect(payload.package.files['messages.jsonl']).toBe(packet.files['messages.jsonl'] + JSON.stringify(message) + '\n');
    expect(payload.package).toMatchObject({
      plannedSteps, todos: plannedSteps, files: { 'index.json': { entries: { [conversationId]: { messageCount: 2, totalCost: 1.25, lastUserMessageAt: entry.createdAt } } } },
    });
    await expect(office.client.call('handoff.pending', {})).resolves.toEqual({ items: [{ conversationId, requestId, state: 'ready' }], nextAfter: null });
    await expect(laptop.client.call('handoff.pending', {})).resolves.toEqual({ items: [], nextAfter: null });
    await expect(laptop.client.call('handoff.pending.read', { conversationId, requestId, offset: 0 })).rejects.toMatchObject({ code: RpcErrorCode.notFound });
    expect(fixture.store.db.prepare("SELECT type, payload FROM events WHERE type LIKE 'handoff.%'").all()).toEqual([{
      type: 'handoff.pendingChanged', payload: JSON.stringify({ conversationId, deviceId: office.device.deviceId, requestId }),
    }]);
    await office.client.call('handoff.toDevice.complete', { conversationId, requestId, clientRequestId: newRequestId() });
    expect(fixture.store.db.prepare('SELECT count(*) AS count FROM handoff_packages').get()).toEqual({ count: 0 });
    await expect(office.client.call('handoff.pending', {})).resolves.toEqual({ items: [], nextAfter: null });
  } finally {
    off();
    await office.close();
    await laptop.close();
    await fixture.close();
    vi.useRealTimers();
  }
}

it('limits pending handoffs by computer and serves summaries in order with a bounded page', async () => {
  const scratch = join(process.cwd(), '.agent', 'daemon-run-tests');
  await mkdir(scratch, { recursive: true });
  const fixture = await startRunFixture({ scratch, workerPath: join(scratch, 'worker.mjs'), answer: () => 'Finished' });
  const router = new MethodRouter();
  registerHandoffMethods(router, fixture.store, () => fixture.service, fixture.events, async () => []);
  const office = await openFileSession(fixture.store, { router, events: fixture.events });
  const laptop = await openFileSession(fixture.store, { name: 'Laptop', router, events: fixture.events });
  const send = (client: typeof office.client, deviceId: string, conversationId: string) => {
    fixture.createConversation(conversationId);
    return client.call('handoff.toDevice.request', { conversationId, clientRequestId: newRequestId(), deviceId });
  };
  try {
    const ids = Array.from({ length: 20 }, (_, i) => `notes-${String(i).padStart(2, '0')}`);
    for (const id of ids) await send(office.client, office.device.deviceId, id);
    await expect(send(office.client, office.device.deviceId, 'overflow')).rejects.toMatchObject({ code: RpcErrorCode.diskFull });
    await expect(send(laptop.client, laptop.device.deviceId, 'laptop')).resolves.toEqual({ ok: true });
    const seen: string[] = [];
    let after: string | null = null;
    do {
      const page: PendingPage = await office.client.call('handoff.pending', after ? { after } : {});
      expect(page.items).toHaveLength(5);
      seen.push(...page.items.map(item => item.conversationId));
      after = page.nextAfter;
    } while (after);
    expect(seen).toEqual(ids);
  } finally {
    await office.close();
    await laptop.close();
    await fixture.close();
  }
});

it('reports a storage limit both before stopping and if the ledger grows during preparation', async () => {
  const scratch = join(process.cwd(), '.agent', 'daemon-run-tests');
  await mkdir(scratch, { recursive: true });
  const fixture = await startRunFixture({ scratch, workerPath: join(scratch, 'worker.mjs'), answer: () => 'Finished' });
  const router = new MethodRouter();
  const preparing = Promise.withResolvers<void>();
  const prepared = Promise.withResolvers<[]>();
  registerHandoffMethods(router, fixture.store, () => fixture.service, fixture.events, () => {
    preparing.resolve();
    return prepared.promise;
  });
  const office = await openFileSession(fixture.store, { router, events: fixture.events });
  const changed = Promise.withResolvers<unknown>();
  const off = fixture.events.listen(event => { if (event.type === 'handoff.pendingChanged') changed.resolve(event.payload); });
  try {
    const conversationId = 'oversized';
    fixture.createConversation(conversationId);
    const directory = conversationDirectory(fixture.store.dataDir, conversationId);
    await mkdir(directory, { recursive: true });
    const ledger = join(directory, 'messages.jsonl');
    await writeFile(ledger, '');
    const overLimit = 64 * 1024 ** 2 + 1;
    const deviceId = office.device.deviceId;
    const request = (clientRequestId: string) => office.client.call('handoff.toDevice.request', { conversationId, clientRequestId, deviceId });
    await truncate(ledger, overLimit);
    await expect(request(newRequestId())).rejects.toMatchObject({ code: RpcErrorCode.diskFull });
    await expect(office.client.call('handoff.pending', {})).resolves.toEqual({ items: [], nextAfter: null });
    await truncate(ledger, 0);
    const requestId = newRequestId();
    await request(requestId);
    await preparing.promise;
    await truncate(ledger, overLimit);
    prepared.resolve([]);
    expect(await changed.promise).toEqual({ conversationId, deviceId, requestId });
    await expect(office.client.call('handoff.pending', {})).resolves.toEqual({ items: [{ conversationId, requestId, state: 'diskFull' }], nextAfter: null });
    await expect(office.client.call('handoff.pending.read', { conversationId, requestId, offset: 0 })).rejects.toMatchObject({ code: RpcErrorCode.diskFull });
    expect(fixture.store.db.prepare('SELECT count(*) AS count FROM handoff_packages').get()).toEqual({ count: 0 });
  } finally {
    off();
    prepared.resolve([]);
    await office.close();
    await fixture.close();
  }
});
