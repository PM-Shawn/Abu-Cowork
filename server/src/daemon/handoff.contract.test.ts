import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { events } from '@abu/protocol';
import ready from '../../../protocol/fixtures/v1/handoff.ready.event.json';
import { MethodRouter } from '../link/session';
import { newRequestId } from '../testing/linkFixture';
import { registerHandoffMethods } from './handoff';
import { conversationDirectory } from './runState';
import { openFileSession } from './testing/fileServer';
import { startRunFixture } from './testing/runFixture';

it('returns the latest cloud plan and index through the ready event and pending request', async () => {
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
  const off = fixture.events.listen(event => { if (event.type === 'handoff.ready') sent.resolve(event.payload); });
  try {
    fixture.createConversation(conversationId, 'Weekly report');
    await mkdir(directory, { recursive: true });
    const entry = { ...packet.files['index.json'].entries['conversation-1'], totalCost: 1.25 };
    await writeFile(join(directory, 'index.json'), JSON.stringify({ version: 1, entries: { [conversationId]: entry } }));
    const message = { id: 'reply', role: 'assistant', timestamp: entry.updatedAt + 1, content: 'Finished', plannedSteps };
    await writeFile(join(directory, 'messages.jsonl'), packet.files['messages.jsonl'] + JSON.stringify(message) + '\n');
    const requestId = newRequestId();
    await office.client.call('handoff.toDevice.request', { conversationId, clientRequestId: requestId, deviceId: office.device.deviceId });
    const payload = events['handoff.ready'].parse(await sent.promise);
    expect(payload.package).toMatchObject({
      plannedSteps, todos: plannedSteps, files: { 'index.json': { entries: { [conversationId]: { messageCount: 2, totalCost: 1.25, lastUserMessageAt: entry.createdAt } } } },
    });
    await expect(office.client.call('handoff.pending', {})).resolves.toEqual({ items: [{ conversationId, requestId, ready: payload }] });
    await expect(laptop.client.call('handoff.pending', {})).resolves.toEqual({ items: [] });
  } finally {
    off();
    await office.close();
    await laptop.close();
    await fixture.close();
    vi.useRealTimers();
  }
});
