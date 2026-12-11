import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { RpcErrorCode } from '@abu/protocol';
import listRequest from '../../../protocol/fixtures/v1/conversations.list.request.json';
import listed from '../../../protocol/fixtures/v1/conversations.list.response.json';
import estimated from '../../../protocol/fixtures/v1/uploads.estimate.response.json';
import noModelError from '../../../protocol/fixtures/v1/failed/tasks.send.error.json';
import sendRequest from '../../../protocol/fixtures/v1/tasks.send.request.json';
import { createEventLog } from '../link/events';
import { MethodRouter } from '../link/session';
import { TransferRegistry } from '../link/transfers';
import { DATA_EPOCH_SQL } from '../store/settings';
import { testStore } from '../testing/fixtures';
import { LocalEnvDriver } from './testing/localEnvDriver';
import { openFileSession, type FileSession } from './testing/fileServer';
import { RunService } from './runs';
import { createUploads, registerUploadMethods, RESERVED_BYTES } from './uploads';
import { createTasks, registerTaskMethods } from './workspaces';

let fixture: ReturnType<typeof testStore>;
let session: FileSession;

beforeEach(async () => {
  fixture = testStore();
  const available = RESERVED_BYTES + estimated.result.freeBytes;
  const router = new MethodRouter();
  registerUploadMethods(router, createUploads(fixture.store, new TransferRegistry(fixture.clock, () => available), () => available));
  registerTaskMethods(router, createTasks(fixture.store, () => { throw new Error('No run expected'); }));
  session = await openFileSession(fixture.store, { router });
});

afterEach(async () => {
  await session.close();
  fixture.dispose();
});

it('lists cloud conversations with what a queued or waiting one waits for, as the shared response', async () => {
  const insert = fixture.store.db.prepare(`INSERT INTO conversations (id, title, location, location_epoch, device_id, origin_device_id, origin_path,
    workspace_kind, workspace_id, status, write_back_pending, created_at, updated_at)
    VALUES (?, ?, ?, CASE WHEN ? THEN ${DATA_EPOCH_SQL} ELSE 'before-the-restore' END, ?, ?, ?, ?, ?, ?, ?, 1, ?)`);
  const items = listed.result.items as Array<{
    id: string; title: string; location: string; locationCurrent: boolean; deviceId?: string; status: string; updatedAt: number;
    workspaceKind?: string; origin?: { deviceId: string; path?: string }; writeBackPending?: boolean;
  }>;
  for (const item of items) {
    insert.run(item.id, item.title, item.location, item.locationCurrent ? 1 : 0, item.deviceId ?? null, item.origin?.deviceId ?? null,
      item.origin?.path ?? null, item.workspaceKind ?? null, item.workspaceKind ? item.id : null, item.status, item.writeBackPending ? 1 : 0, item.updatedAt);
  }
  const deleted = fixture.store.db.prepare(`INSERT INTO conversations (id, title, location, workspace_kind, status, created_at, updated_at, deleted_at)
    VALUES (?, 'Deleted', 'cloud', 'empty', 'idle', 1, 1, ?)`);
  for (const id of listed.result.deletedIds) deleted.run(id, listed.result.deletedCursor);
  // A deletion the computer read with its previous list.
  deleted.run('conversation-6', listRequest.params.deletedSince);
  const run = fixture.store.db.prepare("INSERT INTO runs (id, conversation_id, source, state) VALUES (?, ?, 'user', ?)");
  run.run('run-3', 'conversation-3', 'queued');
  fixture.store.db.prepare('INSERT INTO run_queue (run_id, enqueued_at) VALUES (?, 1)').run('run-3');
  run.run('run-4', 'conversation-4', 'waiting');
  fixture.store.db.prepare(`INSERT INTO approvals (id, run_id, conversation_id, tool_use_id, summary, detail, revision, state, created_at)
    VALUES ('approval-1', 'run-4', 'conversation-4', 'tool-1', 'Deletes files', ?, 0, 'pending', 1)`)
    .run(JSON.stringify({ kind: 'approval', toolName: 'run_command' }));

  expect(await session.client.call('conversations.list', listRequest.params)).toEqual(listed.result);
});

it('answers the space before sending and offers the speed test as the shared response', async () => {
  const result = await session.client.call('uploads.estimate', { speedTest: true });
  expect(result).toEqual({ ...estimated.result, speedTest: { ...estimated.result.speedTest, transferId: expect.any(String) } });
});

it('answers tasks.send with the shared noModelConfigured error when neither the conversation nor the synced settings hold a model', async () => {
  const events = createEventLog(fixture.store);
  const service = await RunService.start({
    store: fixture.store, events: () => events, deviceTools: () => [],
    settings: () => ({ revision: 1, settings: { language: 'en-US', permissionMode: 'standard' } }),
    cpus: 2, totalMemoryBytes: 4 * 1024 ** 3, imageVersion: 'test', resourceDir: fixture.store.dataDir,
    envDriver: new LocalEnvDriver(join(fixture.store.dataDir, 'env')), workerPath: join(fixture.store.dataDir, 'worker.mjs'),
    egress: () => { throw new Error('Unexpected worker'); },
  });
  const router = new MethodRouter();
  registerTaskMethods(router, createTasks(fixture.store, () => service));
  const desk = await openFileSession(fixture.store, { router, events, name: 'NoModel' });
  try {
    fixture.store.db.prepare(`INSERT INTO conversations (id, title, location, location_epoch, status, created_at, updated_at)
      VALUES (?, 'Notes', 'cloud', 'before-restore', 'finished', 1, 2)`).run(sendRequest.params.conversationId);
    await expect(desk.client.call('tasks.send', sendRequest.params)).rejects.toMatchObject({
      code: RpcErrorCode.noModelConfigured,
      message: noModelError.error.message,
    });
    expect(noModelError.error.code).toBe(RpcErrorCode.noModelConfigured);
  } finally {
    await desk.close();
    await service.halt();
  }
});
