import { afterEach, beforeEach, expect, it } from 'vitest';
import { testStore } from '../testing/fixtures';
import { newRequestId } from '../testing/linkFixture';
import { openFileSession } from './testing/fileServer';
import { proposeTodo, registerTodoMethods } from './todoProposals';

let fixture: ReturnType<typeof testStore>;
let desktop: Awaited<ReturnType<typeof openFileSession>>;
let laptop: Awaited<ReturnType<typeof openFileSession>>;

function run(id: string, device: string | null) {
  const { store } = fixture;
  store.db.prepare(`INSERT INTO conversations (id, title, location, status, created_at, updated_at)
    VALUES (?, 'Report', 'cloud', 'finished', 1, 1)`).run(`c-${id}`);
  store.db.prepare("INSERT INTO runs (id, conversation_id, source, state, created_by_device_id) VALUES (?, ?, 'user', 'running', ?)")
    .run(id, `c-${id}`, device);
}

const propose = (runId: string, title: string, toolUseId = title) =>
  proposeTodo(fixture.store, { runId, conversationId: `c-${runId}`, toolUseId, title, summary: `${title}（due Friday）` });
const titles = async ({ client }: typeof desktop) => (await client.call('todos.pull', {})).items.map(({ title }) => title);

beforeEach(async () => {
  fixture = testStore();
  desktop = await openFileSession(fixture.store, {});
  registerTodoMethods(desktop.router, fixture.store);
  laptop = await openFileSession(fixture.store, { router: desktop.router, name: 'Laptop' });
});
afterEach(async () => {
  await laptop.close();
  await desktop.close();
  fixture.dispose();
});

it('keeps a proposal for the computer that started the run until that computer has it', async () => {
  run('r1', desktop.device.deviceId);
  expect(propose('r1', 'Book the venue')).toBe(true);
  expect(await titles(laptop)).toEqual([]);
  const { items } = await desktop.client.call('todos.pull', {});
  expect(items).toEqual([expect.objectContaining({ conversationId: 'c-r1', title: 'Book the venue', summary: 'Book the venue（due Friday）' })]);
  // An answer lost on the way leaves it on the server.
  expect(await titles(desktop)).toEqual(['Book the venue']);
  await laptop.client.call('todos.ack', { ids: [items[0].id], clientRequestId: newRequestId() });
  expect(await titles(desktop)).toEqual(['Book the venue']);
  await desktop.client.call('todos.ack', { ids: [items[0].id], clientRequestId: newRequestId() });
  expect(await titles(desktop)).toEqual([]);
});

it('proposes once for a step that runs again', async () => {
  run('r1', desktop.device.deviceId);
  expect(propose('r1', 'Book the venue', 'use-1')).toBe(true);
  expect(propose('r1', 'Book the venue', 'use-1')).toBe(false);
  expect(propose('r1', 'Book the venue', 'use-2')).toBe(true);
  expect(await titles(desktop)).toHaveLength(2);
});

it('gives the proposals of a removed computer, and of a run no computer started, to the first one that asks', async () => {
  run('r1', desktop.device.deviceId);
  run('r2', null);
  propose('r1', 'Book the venue');
  propose('r2', 'Check the logs');
  fixture.store.db.prepare('UPDATE devices SET removed_at = 1 WHERE id = ?').run(desktop.device.deviceId);
  expect((await titles(laptop)).sort()).toEqual(['Book the venue', 'Check the logs']);
});
