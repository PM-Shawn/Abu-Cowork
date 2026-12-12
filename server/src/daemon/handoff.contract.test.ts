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
import { answerQuestion, beginOperation, enterWait } from './waits';
import { getI18n } from '@/i18n';

type PendingPage = z.output<typeof methods['handoff.pending']['result']>;
type PendingChunk = z.output<typeof methods['handoff.pending.read']['result']>;

it('blocks move back when a delivered step becomes uncertain during preparation', async () => {
  const scratch = join(process.cwd(), '.agent', 'daemon-run-tests');
  await mkdir(scratch, { recursive: true });
  const fixture = await startRunFixture({ scratch, workerPath: join(scratch, 'worker.mjs'), answer: () => 'Finished' });
  const router = new MethodRouter();
  const scan = Promise.withResolvers<[]>();
  registerHandoffMethods(router, fixture.store, () => fixture.service, fixture.events, () => scan.promise);
  const office = await openFileSession(fixture.store, { router, events: fixture.events });
  const event = Promise.withResolvers<void>();
  const off = fixture.events.listen(record => { if (record.type === 'handoff.pendingChanged') event.resolve(); });
  const request = () => office.client.call('handoff.toDevice.request', { conversationId: 'notes', deviceId: office.device.deviceId, clientRequestId: newRequestId() });
  try {
    fixture.createConversation('notes');
    await request();
    fixture.store.db.exec("INSERT INTO runs(id,conversation_id,source,state,waiting_for,started_at) VALUES ('run','notes','user','waiting','outcome',1)");
    beginOperation(fixture.store, { conversationId: 'notes', runId: 'run', toolUseId: 'send', toolName: 'send_notice', userText: 'Send notice', inputDigest: 'a'.repeat(64), confirmedText: 'Confirmed' });
    enterWait(fixture.store, { conversationId: 'notes', runId: 'run', toolUseId: 'send', kind: 'outcome', detail: { userText: 'Send notice' } });
    scan.resolve([]);
    await event.promise;
    const page = await office.client.call('handoff.pending', {});
    expect(page.items).toMatchObject([{ state: 'failed', message: getI18n().cloudRun.deviceOutcomeUnknown }]);
    expect(fixture.service.activeRun('notes')?.waiting_for).toBe('outcome');
    await office.client.call('handoff.cancel', { conversationId: 'notes', requestId: page.items[0].requestId, clientRequestId: newRequestId() });
    await expect(request()).rejects.toMatchObject({ code: RpcErrorCode.outcomeUnknown, message: getI18n().cloudRun.deviceOutcomeUnknown });
  } finally { scan.resolve([]); off(); await office.close(); await fixture.close(); }
});

it.each(['ENOSPC', 'SQLITE_FULL', 'SQLite page limit'])('reports %s on the second chunk and keeps the pending question answerable', async code => {
  const scratch = join(process.cwd(), '.agent', 'daemon-run-tests');
  await mkdir(scratch, { recursive: true });
  const fixture = await startRunFixture({ scratch, workerPath: join(scratch, 'worker.mjs'), answer: () => 'Finished' });
  const router = new MethodRouter();
  registerHandoffMethods(router, fixture.store, () => fixture.service, fixture.events, async () => []);
  const office = await openFileSession(fixture.store, { router, events: fixture.events });
  const id = 'notes', db = fixture.store.db;
  const event = Promise.withResolvers<void>();
  const off = fixture.events.listen(record => { if (record.type === 'handoff.pendingChanged') event.resolve(); });
  try {
    fixture.createConversation(id);
    db.exec("INSERT INTO runs(id,conversation_id,source,state,waiting_for,started_at) VALUES ('run','notes','user','waiting','question',1)");
    db.prepare("INSERT INTO questions(id,run_id,conversation_id,tool_use_id,prompt,revision,state,created_at) VALUES ('q','run','notes','ask',?,0,'pending',1)")
      .run(JSON.stringify({ payload: { questions: [{ header: 'Notes', question: 'Where should the report go?' }] } }));
    const directory = conversationDirectory(fixture.store.dataDir, id);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'messages.jsonl'), JSON.stringify({ id: 'large', role: 'user', timestamp: 1, content: 'x'.repeat(10 * 1024 ** 2) }) + '\n');
    if (code === 'SQLite page limit') {
      const pages = Number(db.prepare('PRAGMA page_count').get()!.page_count);
      const pageSize = Number(db.prepare('PRAGMA page_size').get()!.page_size);
      db.exec(`PRAGMA max_page_count=${pages + Math.floor(9 * 1024 ** 2 / pageSize)}`);
    }
    const fault = vi.fn(() => {
      if (code === 'SQLite page limit') return null;
      throw Object.assign(new Error('Storage full'), { code, ...(code === 'SQLITE_FULL' && { errcode: 13 }) });
    });
    db.function('fail_chunk', fault);
    db.exec('CREATE TEMP TRIGGER fail_second BEFORE INSERT ON handoff_packages WHEN NEW.offset>0 BEGIN SELECT fail_chunk(); END');
    const requestId = newRequestId();
    await office.client.call('handoff.toDevice.request', { conversationId: id, deviceId: office.device.deviceId, clientRequestId: requestId });
    await event.promise;
    expect(fault).toHaveBeenCalledOnce();
    expect(await office.client.call('handoff.pending', {})).toMatchObject({ items: [{ requestId, state: 'diskFull' }] });
    await expect(office.client.call('handoff.pending.read', { conversationId: id, requestId, offset: 0 }))
      .rejects.toMatchObject({ code: RpcErrorCode.diskFull });
    expect(db.prepare('SELECT count(*) AS n FROM handoff_packages').get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT key FROM settings WHERE key LIKE 'handoff:mirror-reservation:%'").all()).toEqual([]);
    expect(fixture.service.activeRun(id)?.waiting_for).toBe('question');
    expect(db.prepare('SELECT state,revision FROM questions').get()).toEqual({ state: 'pending', revision: 0 });
    expect(answerQuestion(fixture.store, { questionId: 'q', revision: 0, answer: 'Inbox', deviceId: office.device.deviceId }))
      .toEqual({ runId: 'run', conversationId: id });
  } finally { off(); await office.close(); await fixture.close(); }
});

it('returns the latest cloud plan and index through paged handoff reads', () => verifyPagedHandoff('Finished', 1));

it('reads an 18 MiB cloud copy and pending handoff in three bounded replies each', () => verifyPagedHandoff('报告'.repeat(3 * 1024 * 1024), 3), 60_000);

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
    fixture.store.db.prepare('UPDATE conversations SET origin_device_id=? WHERE id=?').run(office.device.deviceId, conversationId);
    const copies: Buffer[] = [];
    let copyOffset: number | null = 0;
    let snapshotId: string | undefined;
    do {
      const chunk: z.output<typeof methods['handoff.readCopy']['result']> = await office.client.call('handoff.readCopy',
        snapshotId ? { conversationId, offset: copyOffset, snapshotId } : { conversationId, offset: 0 });
      snapshotId = chunk.snapshotId;
      copies.push(Buffer.from(chunk.data, 'base64'));
      expect(copies.at(-1)!.length).toBeLessThanOrEqual(8 * 1024 ** 2);
      copyOffset = chunk.nextOffset;
    } while (copyOffset !== null);
    expect(copies).toHaveLength(expectedChunks);
    expect(JSON.parse(Buffer.concat(copies).toString())['messages.jsonl']).toBe(packet.files['messages.jsonl'] + JSON.stringify(message) + '\n');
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
    fixture.store.db.prepare("INSERT INTO runs(id,conversation_id,source,state,waiting_for,started_at) VALUES ('run',?,'user','waiting','question',1)").run(conversationId);
    fixture.store.db.prepare("INSERT INTO questions(id,run_id,conversation_id,tool_use_id,prompt,revision,state,created_at) VALUES ('question','run',?,'ask','{}',0,'pending',1)").run(conversationId);
    const requestId = newRequestId();
    await request(requestId);
    await preparing.promise;
    await truncate(ledger, overLimit);
    prepared.resolve([]);
    expect(await changed.promise).toEqual({ conversationId, deviceId, requestId });
    await expect(office.client.call('handoff.pending', {})).resolves.toEqual({ items: [{ conversationId, requestId, state: 'diskFull' }], nextAfter: null });
    await expect(office.client.call('handoff.pending.read', { conversationId, requestId, offset: 0 })).rejects.toMatchObject({ code: RpcErrorCode.diskFull });
    expect(fixture.store.db.prepare('SELECT count(*) AS count FROM handoff_packages').get()).toEqual({ count: 0 });
    expect(fixture.service.activeRun(conversationId)?.waiting_for).toBe('question');
    expect(fixture.store.db.prepare("SELECT state FROM questions WHERE id='question'").get()?.state).toBe('pending');
  } finally {
    off();
    prepared.resolve([]);
    await office.close();
    await fixture.close();
  }
});
