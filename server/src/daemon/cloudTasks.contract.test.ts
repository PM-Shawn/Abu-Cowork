import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { methods } from '@abu/protocol';
import listed from '../../../protocol/fixtures/v1/conversations.list.response.json';
import applied from '../../../protocol/fixtures/v1/results.applied.request.json';
import changed from '../../../protocol/fixtures/v1/results.changes.response.json';
import gotten from '../../../protocol/fixtures/v1/results.get.response.json';
import estimated from '../../../protocol/fixtures/v1/uploads.estimate.response.json';
import beginRequest from '../../../protocol/fixtures/v1/uploads.begin.request.json';
import noSpace from '../../../protocol/fixtures/v1/noSpace/uploads.begin.response.json';
import { MethodRouter } from '../link/session';
import { TransferRegistry } from '../link/transfers';
import { testStore } from '../testing/fixtures';
import { createResults, registerResultMethods } from './results';
import { openFileSession, type FileSession } from './testing/fileServer';
import { createUploads, registerUploadMethods, RESERVED_BYTES } from './uploads';
import { createTasks, registerTaskMethods, workspaceDirectory } from './workspaces';

let fixture: ReturnType<typeof testStore>;
let session: FileSession;

beforeEach(async () => {
  fixture = testStore();
  const available = RESERVED_BYTES + estimated.result.freeBytes;
  const router = new MethodRouter();
  const transfers = new TransferRegistry(fixture.clock, () => available);
  registerUploadMethods(router, createUploads(fixture.store, transfers, () => available));
  registerResultMethods(router, createResults(fixture.store, transfers));
  registerTaskMethods(router, createTasks(fixture.store, () => { throw new Error('No run expected'); }));
  session = await openFileSession(fixture.store, { router });
});

afterEach(async () => {
  await session.close();
  fixture.dispose();
});

it('lists cloud conversations with what a queued or waiting one waits for, as the shared response', async () => {
  const insert = fixture.store.db.prepare(`INSERT INTO conversations (id, title, location, device_id, origin_device_id, origin_path,
    workspace_kind, workspace_id, status, write_back_pending, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`);
  const items = listed.result.items as Array<{
    id: string; title: string; location: string; deviceId?: string; status: string; updatedAt: number;
    workspaceKind?: string; origin?: { deviceId: string; path?: string }; writeBackPending?: boolean;
    goal?: { state: { id: string }; activation: { armed: boolean; disarmReason?: string } | null };
  }>;
  for (const item of items) {
    insert.run(item.id, item.title, item.location, item.deviceId ?? null, item.origin?.deviceId ?? null, item.origin?.path ?? null,
      item.workspaceKind ?? null, item.workspaceKind ? item.id : null, item.status, item.writeBackPending ? 1 : 0, item.updatedAt);
    if (!item.goal) continue;
    mkdirSync(join(fixture.store.dataDir, 'conversations', item.id), { recursive: true });
    writeFileSync(join(fixture.store.dataDir, 'conversations', item.id, 'goal.json'), JSON.stringify(item.goal.state));
    fixture.store.db.prepare("INSERT INTO goal_state (conversation_id, goal_id, armed, disarm_reason, retry_policy) VALUES (?, ?, ?, ?, 'every15Min')")
      .run(item.id, item.goal.state.id, item.goal.activation?.armed ? 1 : 0, item.goal.activation?.disarmReason ?? null);
  }
  const run = fixture.store.db.prepare("INSERT INTO runs (id, conversation_id, source, state) VALUES (?, ?, 'user', ?)");
  run.run('run-3', 'conversation-3', 'queued');
  fixture.store.db.prepare('INSERT INTO run_queue (run_id, enqueued_at) VALUES (?, 1)').run('run-3');
  run.run('run-4', 'conversation-4', 'waiting');
  fixture.store.db.prepare(`INSERT INTO approvals (id, run_id, conversation_id, tool_use_id, summary, detail, revision, state, created_at)
    VALUES ('approval-1', 'run-4', 'conversation-4', 'tool-1', 'Deletes files', ?, 0, 'pending', 1)`)
    .run(JSON.stringify({ kind: 'approval', toolName: 'run_command' }));

  expect(await session.client.call('conversations.list', {})).toEqual(listed.result);
});

it('lists the shared results and takes the shared receipt from the computer the task came from', async () => {
  const conversationId = applied.params.conversationId;
  fixture.store.db.prepare(`INSERT INTO conversations (id, title, location, origin_device_id, origin_path, workspace_kind, workspace_id,
    status, write_back_pending, result_revision, created_at, updated_at) VALUES (?, 'Task', 'cloud', ?, '/Users/me/Reports', 'upload', ?,
    'finished', 1, ?, 1, 1)`).run(conversationId, session.device.deviceId, conversationId, changed.result.revision);
  const base = changed.result.changes.filter((change) => change.kind !== 'created') as Array<{ path: string; baseSha256: string; size: number }>;
  for (const file of base) {
    fixture.store.db.prepare(`INSERT INTO file_manifests (workspace_id, path, kind, size, sha256, mtime, executable)
      VALUES (?, ?, 'file', ?, ?, 1, 0)`).run(conversationId, file.path, file.size, file.baseSha256);
  }
  const root = workspaceDirectory(fixture.store.dataDir, 'upload', conversationId);
  mkdirSync(join(root, 'links'), { recursive: true });
  writeFileSync(join(root, 'report.md'), 'hello');
  writeFileSync(join(root, 'notes.txt'), 'hello');
  symlinkSync('../notes.txt', join(root, 'links', 'current.txt'));
  const listedResults = await session.client.call('results.changes', { conversationId });
  expect(listedResults).toEqual({ ...changed.result, excluded: [], changes: expect.arrayContaining(changed.result.changes) });
  expect(await session.client.call('results.get', { conversationId, path: 'report.md' }))
    .toEqual({ ...gotten.result, transferId: expect.any(String), kind: 'download' });

  expect(await session.client.call('results.applied', methods['results.applied'].params.parse(applied.params))).toEqual({ ok: true });
  expect((await session.client.call('conversations.list', {})).items).toMatchObject([{ id: conversationId, writeBackPending: false }]);
});

it('answers a folder that does not fit with the shared noSpace response and keeps nothing of it', async () => {
  const full = testStore();
  const router = new MethodRouter();
  registerUploadMethods(router, createUploads(full.store, new TransferRegistry(full.clock, () => RESERVED_BYTES), () => RESERVED_BYTES));
  const computer = await openFileSession(full.store, { router });
  try {
    expect(await computer.client.call('uploads.begin', methods['uploads.begin'].params.parse(beginRequest.params))).toEqual(noSpace.result);
    expect(full.store.db.prepare('SELECT COUNT(*) AS count FROM uploads').get()).toEqual({ count: 0 });
  } finally {
    await computer.close();
    full.dispose();
  }
});

it('answers the space before sending and offers the speed test as the shared response', async () => {
  const result = await session.client.call('uploads.estimate', { speedTest: true });
  expect(result).toEqual({ ...estimated.result, speedTest: { ...estimated.result.speedTest, transferId: expect.any(String) } });
});
