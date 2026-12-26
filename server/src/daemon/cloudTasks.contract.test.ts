import { linkSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { JSONType } from 'zod';
import { methods, RpcErrorCode } from '@abu/protocol';
import listRequest from '../../../protocol/fixtures/v1/conversations.list.request.json';
import { messageWithAttachments } from '@/core/cloud/attachments';
import listed from '../../../protocol/fixtures/v1/conversations.list.response.json';
import applied from '../../../protocol/fixtures/v1/results.applied.request.json';
import changed from '../../../protocol/fixtures/v1/results.changes.response.json';
import gotten from '../../../protocol/fixtures/v1/results.get.response.json';
import sendAttachmentsRequest from '../../../protocol/fixtures/v1/attachments/tasks.send.request.json';
import sendResponse from '../../../protocol/fixtures/v1/tasks.send.response.json';
import estimated from '../../../protocol/fixtures/v1/uploads.estimate.response.json';
import abortRequest from '../../../protocol/fixtures/v1/uploads.abort.request.json';
import abortResponse from '../../../protocol/fixtures/v1/uploads.abort.response.json';
import abortByBeginRequest from '../../../protocol/fixtures/v1/beginLost/uploads.abort.request.json';
import beginRequest from '../../../protocol/fixtures/v1/uploads.begin.request.json';
import beginAttachmentsRequest from '../../../protocol/fixtures/v1/attachments/uploads.begin.request.json';
import noSpace from '../../../protocol/fixtures/v1/noSpace/uploads.begin.response.json';
import noModelError from '../../../protocol/fixtures/v1/failed/tasks.send.error.json';
import sendRequest from '../../../protocol/fixtures/v1/tasks.send.request.json';
import { createEventLog } from '../link/events';
import { MethodRouter } from '../link/session';
import { TransferRegistry } from '../link/transfers';
import { registerDevice, removeDevices } from '../store/devices';
import { DATA_EPOCH_SQL } from '../store/settings';
import { testStore } from '../testing/fixtures';
import { createCloudFolders, registerCloudFolderMethods } from './cloudFolders';
import { createMigration } from './migration';
import { syncTeams } from './teams';
import { createResults, registerResultMethods } from './results';
import { LocalConnectorDriver, LocalEnvDriver } from './testing/localEnvDriver';
import { bulkUpload, memoryBulk, openFileSession, type FileSession } from './testing/fileServer';
import { RunService, type EnqueueRequest } from './runs';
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

it('lists the queue position and the oldest pending item of a waiting cloud run, and the reason of a failed one', async () => {
  const insert = fixture.store.db.prepare(`INSERT INTO conversations (id, title, location, location_epoch, device_id, origin_device_id, origin_path,
    workspace_kind, workspace_id, status, write_back_pending, created_at, updated_at, content_revision, model, permission_mode, team_id)
    VALUES (?, ?, ?, CASE WHEN ? THEN ${DATA_EPOCH_SQL} ELSE 'before-the-restore' END, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`);
  const items = listed.result.items as Array<{
    id: string; title: string; location: string; locationCurrent: boolean; deviceId?: string; status: string; updatedAt: number;
    contentRevision: number; workspaceKind?: string; origin?: { deviceId: string; path?: string }; writeBackPending?: boolean;
    goal?: { state: { id: string }; activation: { armed: boolean; disarmReason?: string } | null };
    model?: { providerId: string; modelId: string }; permissionMode?: string; team?: { id: string; name?: string };
  }>;
  // The computer still has the team that the list names, and no longer the other one.
  syncTeams(fixture.store, session.device.deviceId, items.flatMap(({ team }) => (team?.name
    ? [{ id: team.id, name: team.name, leader: 'lead', members: [], missingMembers: 0, requirePlanApproval: false }] : [])));
  for (const item of items) {
    insert.run(item.id, item.title, item.location, item.locationCurrent ? 1 : 0, item.deviceId ?? null, item.origin?.deviceId ?? null,
      item.origin?.path ?? null, item.workspaceKind ?? null, item.workspaceKind ? item.id : null, item.status, item.writeBackPending ? 1 : 0, item.updatedAt,
      item.contentRevision, item.model ? JSON.stringify(item.model) : null, item.permissionMode ?? null, item.team?.id ?? null);
    if (!item.goal) continue;
    mkdirSync(join(fixture.store.dataDir, 'conversations', item.id), { recursive: true });
    writeFileSync(join(fixture.store.dataDir, 'conversations', item.id, 'goal.json'), JSON.stringify(item.goal.state));
    fixture.store.db.prepare("INSERT INTO goal_state (conversation_id, goal_id, armed, disarm_reason, retry_policy) VALUES (?, ?, ?, ?, 'every15Min')")
      .run(item.id, item.goal.state.id, item.goal.activation?.armed ? 1 : 0, item.goal.activation?.disarmReason ?? null);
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
  fixture.store.db.exec("UPDATE runs SET input_id = 'message-4' WHERE id = 'run-4'");
  fixture.store.db.prepare(`INSERT INTO approvals (id, run_id, conversation_id, tool_use_id, summary, detail, revision, state, created_at)
    VALUES ('approval-1', 'run-4', 'conversation-4', 'tool-1', 'Deletes files', ?, 2, 'pending', 1)`)
    .run(JSON.stringify({ kind: 'approval', toolName: 'run_command' }));
  fixture.store.db.prepare(`INSERT INTO questions (id, run_id, conversation_id, tool_use_id, prompt, revision, state, created_at)
    VALUES ('question-1', 'run-4', 'conversation-4', 'tool-2', ?, 0, 'pending', 2)`)
    .run(JSON.stringify({ payload: { questions: [{ question: 'Which folder?' }] } }));
  fixture.store.db.prepare("INSERT INTO runs (id, conversation_id, source, state, ended_at, error) VALUES ('run-7', 'conversation-7', 'user', 'failed', 1, 'environmentLost')").run();

  // Only the third one has had a command.
  fixture.store.db.exec("INSERT INTO conversation_heads (conversation_id, seq) VALUES ('conversation-3', 4)");

  expect(await session.client.call('conversations.list', listRequest.params)).toEqual({
    ...listed.result, items: listed.result.items.map(item => ({ ...item, seq: item.id === 'conversation-3' ? 4 : 0 })),
  });
});

it('lists the reason of the last run of a failed cloud task, as its run.state named it', async () => {
  const conversation = fixture.store.db.prepare(`INSERT INTO conversations (id, title, location, workspace_kind, status, created_at, updated_at)
    VALUES (?, 'Report', 'cloud', 'empty', 'failed', 1, 1)`);
  const run = fixture.store.db.prepare("INSERT INTO runs (id, conversation_id, source, state, ended_at, error) VALUES (?, ?, 'user', 'failed', ?, ?)");
  conversation.run('lost');
  // The later run ended at an earlier time: the server clock was set back between the two.
  run.run('lost-1', 'lost', 2, 'lowSpace');
  run.run('lost-2', 'lost', 1, 'environmentLost');
  conversation.run('worded');
  run.run('worded-1', 'worded', 1, 'The run could not start: the worker exited with code 1');

  const { items } = await session.client.call('conversations.list', {});
  expect(items.find(item => item.id === 'lost')).toMatchObject({ status: 'failed', reason: 'environmentLost' });
  expect(items.find(item => item.id === 'worded')).toMatchObject({ status: 'failed' });
  expect(items.find(item => item.id === 'worded')).not.toHaveProperty('reason');
});

it('numbers each change of a conversation, its new lines and its state, whatever the server clock says', async () => {
  fixture.store.db.prepare("INSERT INTO conversations (id,title,location,status,created_at,updated_at) VALUES ('daily','Daily','cloud','running',1,?)")
    .run(fixture.clock());
  const listedItem = async () => (await session.client.call('conversations.list', {})).items.find((item) => item.id === 'daily')!;
  const first = await listedItem();
  session.events.publishEvent('conversation.lines', 'daily', { conversationId: 'daily', fromLine: 0, lines: [
    { id: 'reply', role: 'assistant', content: 'Summary ready.', timestamp: 1 },
  ] });
  const lines = await listedItem();
  expect(lines.contentRevision).toBeGreaterThan(first.contentRevision);
  // The run ends after the server's clock was set back an hour: its time goes back, its number on.
  fixture.clock.advance(-3_600_000);
  fixture.store.db.prepare("UPDATE conversations SET status='finished',updated_at=? WHERE id='daily'").run(fixture.clock());
  const ended = await listedItem();
  expect(ended.updatedAt).toBeLessThan(lines.updatedAt);
  expect(ended.contentRevision).toBeGreaterThan(lines.contentRevision);
  // Reading changes nothing.
  expect((await listedItem()).contentRevision).toBe(ended.contentRevision);
});

it('numbers a change of the permission mode the desktops synced in each conversation that takes it, and in no other', async () => {
  fixture.store.db.exec(`INSERT INTO conversations (id,title,location,status,created_at,updated_at) VALUES ('given','Given back','cloud','finished',1,1);
    INSERT INTO conversations (id,title,location,status,permission_mode,created_at,updated_at) VALUES ('own','Own','cloud','finished','standard',1,1)`);
  const revisions = async () => Object.fromEntries((await session.client.call('conversations.list', {})).items.map((item) => [item.id, item.contentRevision]));
  const migrate = createMigration(fixture.store, async () => ({ status: 'ready' }));
  const office = session.device.deviceId;
  const laptop = registerDevice(fixture.store, { name: 'Laptop', publicKey: 'laptop', type: 'desktop', appVersion: '1', protocolVersion: 1 }).deviceId;
  const sync = (deviceId: string, counter: number, values: Record<string, JSONType>) =>
    migrate(deviceId, { clientRequestId: crypto.randomUUID(), preferences: { hlc: { time: fixture.clock(), counter, deviceId }, values } });
  const start = await revisions();
  await sync(office, 0, { language: 'en-US', permissionMode: 'smart' });
  const synced = await revisions();
  expect(synced.given).toBeGreaterThan(start.given);
  expect(synced.own).toBe(start.own);
  // Another preference changes nothing a copy shows.
  await sync(office, 1, { language: 'zh-CN', permissionMode: 'smart' });
  expect(await revisions()).toEqual(synced);
  // The laptop's later choice is the one new tasks take.
  await sync(laptop, 2, { language: 'en-US', permissionMode: 'autonomous' });
  const changed = await revisions();
  expect(changed.given).toBeGreaterThan(synced.given);
  expect(changed.own).toBe(start.own);
  // Once the laptop is removed, the office's choice counts again.
  removeDevices(fixture.store, [laptop]);
  const removed = await revisions();
  expect(removed.given).toBeGreaterThan(changed.given);
  expect(removed.own).toBe(start.own);
});

it('lists the shared results and takes the shared receipt from the computer the task came from', async () => {
  const conversationId = applied.params.conversationId;
  fixture.store.db.prepare(`INSERT INTO conversations (id, title, location, origin_device_id, origin_path, workspace_kind, workspace_id,
    status, write_back_pending, result_revision, created_at, updated_at) VALUES (?, 'Task', 'cloud', ?, '/Users/me/Reports', 'upload', ?,
    'finished', 1, ?, 1, 1)`).run(conversationId, session.device.deviceId, conversationId, changed.result.revision);
  const run = fixture.store.db.prepare("INSERT INTO runs (id, conversation_id, source, state, ended_at) VALUES (?, ?, 'user', 'finished', 1)");
  for (const id of ['run-1', 'run-2', 'run-3']) run.run(id, conversationId);
  // The results of the first one were written back before.
  fixture.store.db.prepare("UPDATE conversations SET applied_run_id = 'run-1' WHERE id = ?").run(conversationId);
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

it('gives up an upload named by the shared request and answers the shared response', async () => {
  const begun = await session.client.call('uploads.begin', methods['uploads.begin'].params.parse(beginRequest.params));
  if ('noSpace' in begun) throw new Error('Expected space for the folder');
  const request = methods['uploads.abort'].params.parse(abortRequest.params);
  expect(await session.client.call('uploads.abort', { ...request, uploadId: begun.uploadId })).toEqual(abortResponse.result);
  expect(fixture.store.db.prepare('SELECT COUNT(*) AS count FROM uploads').get()).toEqual({ count: 0 });
});

it('gives up an upload by the shared request that began it and answers the shared response', async () => {
  const begun = await session.client.call('uploads.begin', methods['uploads.begin'].params.parse(beginRequest.params));
  if ('noSpace' in begun) throw new Error('Expected space for the folder');
  const request = methods['uploads.abort'].params.parse(abortByBeginRequest.params);
  expect(request).toMatchObject({ beginRequestId: beginRequest.params.clientRequestId });
  expect(await session.client.call('uploads.abort', request)).toEqual(abortResponse.result);
  expect(fixture.store.db.prepare('SELECT COUNT(*) AS count FROM uploads').get()).toEqual({ count: 0 });
});

it('answers the space before sending and offers the speed test as the shared response', async () => {
  const result = await session.client.call('uploads.estimate', { speedTest: true });
  expect(result).toEqual({ ...estimated.result, speedTest: { ...estimated.result.speedTest, transferId: expect.any(String) } });
});

it('answers tasks.send with the shared noModelConfigured error when neither the conversation nor the synced settings hold a model', async () => {
  const events = createEventLog(fixture.store);
  const service = await RunService.start({
    store: fixture.store, events: () => events, deviceTools: () => [],
    connectors: () => [], connectorDriver: async () => new LocalConnectorDriver(join(fixture.store.dataDir, 'connector-environments')),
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

it('accepts tasks.send with uploaded attachments and rejects invalid attachment paths without starting a run', async () => {
  const enqueued: EnqueueRequest[] = [];
  const available = RESERVED_BYTES + estimated.result.freeBytes;
  const router = new MethodRouter();
  const transfers = new TransferRegistry(fixture.clock, () => available);
  const uploads = createUploads(fixture.store, transfers, () => available);
  registerUploadMethods(router, uploads);
  registerTaskMethods(router, createTasks(fixture.store, () => ({
    queueFollowUp: () => false,
    enqueue: (request: EnqueueRequest) => {
      enqueued.push(request);
      return 'run-1';
    },
  }) as never));
  const computer = await openFileSession(fixture.store, { router });
  const bulk = memoryBulk(transfers, computer.device.deviceId);
  try {
    const conversationId = sendAttachmentsRequest.params.conversationId;
    const messageId = sendAttachmentsRequest.params.clientRequestId;
    fixture.store.db.prepare(`INSERT INTO conversations (id, title, location, origin_device_id, workspace_kind, workspace_id,
      permission_mode, model, status, write_back_pending, created_at, updated_at)
      VALUES (?, 'Task', 'cloud', ?, 'upload', ?, 'standard', '{"providerId":"p","modelId":"m"}', 'finished', 0, 1, 1)`)
      .run(conversationId, computer.device.deviceId, 'ws-1');
    const root = workspaceDirectory(fixture.store.dataDir, 'upload', 'ws-1');
    mkdirSync(root, { recursive: true });

    // Upload the shared attachment request (3 bytes 'abc', matching sha256 in the fixture).
    const begun = await computer.client.call('uploads.begin', methods['uploads.begin'].params.parse(beginAttachmentsRequest.params));
    if ('noSpace' in begun) throw new Error('Expected space for the attachment');
    const offer = await computer.client.call('uploads.put', {
      uploadId: begun.uploadId,
      chunkSha256: beginAttachmentsRequest.params.files[0].sha256,
      clientRequestId: '00000000-0000-4000-8000-000000000210',
    });
    expect(await bulkUpload(bulk, offer, Buffer.from('abc'))).toEqual({ ok: true });

    // Before commit, tasks.send rejects because the attachment is not committed yet. The refusal
    // is not kept for the message id: the same request is answered anew once the upload is committed.
    await expect(computer.client.call('tasks.send', methods['tasks.send'].params.parse(sendAttachmentsRequest.params)))
      .rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
    expect(enqueued).toEqual([]);

    await computer.client.call('uploads.commit', {
      uploadId: begun.uploadId,
      clientRequestId: '00000000-0000-4000-8000-000000000211',
    });

    // Valid follow-up with uploaded attachment matches shared request and response fixtures. The
    // run gets one message, which names each attachment where the task sees it.
    expect(await computer.client.call('tasks.send', methods['tasks.send'].params.parse(sendAttachmentsRequest.params)))
      .toEqual(sendResponse.result);
    expect(enqueued).toEqual([{
      conversationId, source: 'user', hidden: false, createdByDeviceId: computer.device.deviceId,
      queuedInput: { id: sendAttachmentsRequest.params.clientRequestId, timestamp: 1796860800000 },
      message: messageWithAttachments(sendAttachmentsRequest.params.message, [`/workspace/${sendAttachmentsRequest.params.attachments[0]}`]),
      content: sendAttachmentsRequest.params.message,
      attachments: [{ name: sendAttachmentsRequest.params.attachments[0].split('/')[2], size: expect.any(Number), sha256: expect.stringMatching(/^[0-9a-f]{64}$/) }],
      broughtBy: { deviceId: computer.device.deviceId, requestId: sendAttachmentsRequest.params.clientRequestId, kind: 'send' },
    }]);
    enqueued.length = 0;

    // Attachments alone: the message is the list of where they are.
    const aloneId = '00000000-0000-4000-8000-000000000112';
    mkdirSync(join(root, '.abu-attachments', aloneId), { recursive: true });
    writeFileSync(join(root, '.abu-attachments', aloneId, 'Café.png'), 'png');
    fixture.store.db.prepare(`INSERT INTO file_manifests (workspace_id, path, kind, size, sha256, mtime, executable)
      VALUES ('ws-1', ?, 'file', 3, ?, 1, 0)`).run(`.abu-attachments/${aloneId}/Café.png`, 'd'.repeat(64));
    // The computer may spell the name in NFD; the server names the file as it was stored, in NFC.
    expect(await computer.client.call('tasks.send', {
      conversationId, message: '', attachments: [`.abu-attachments/${aloneId}/${'Café.png'.normalize('NFD')}`], clientRequestId: aloneId,
    })).toEqual(sendResponse.result);
    expect(enqueued.map((request) => request.message)).toEqual([`[Attachment: \`/workspace/.abu-attachments/${aloneId}/Café.png\`]`]);
    enqueued.length = 0;

    // Prepare invalid filesystem entries under distinct message ids (each clientRequestId is unique).
    const linkMsgId = '00000000-0000-4000-8000-000000000106';
    const dirMsgId = '00000000-0000-4000-8000-000000000109';
    const folderItselfMsgId = '00000000-0000-4000-8000-000000000110';
    const symlinkFolderMsgId = '00000000-0000-4000-8000-000000000111';
    const hardLinkMsgId = '00000000-0000-4000-8000-000000000113';
    const otherConversationMsgId = '00000000-0000-4000-8000-000000000114';
    mkdirSync(join(root, '.abu-attachments', hardLinkMsgId), { recursive: true });
    // A task may link a file of its folder into a message folder; the link would let the next message name it.
    writeFileSync(join(root, 'linked.txt'), 'linked');
    linkSync(join(root, 'linked.txt'), join(root, '.abu-attachments', hardLinkMsgId, 'copy.png'));
    // Another conversation's workspace holds the attachment; this conversation has none of that name.
    const otherRoot = workspaceDirectory(fixture.store.dataDir, 'upload', 'ws-other');
    mkdirSync(join(otherRoot, '.abu-attachments', otherConversationMsgId), { recursive: true });
    writeFileSync(join(otherRoot, '.abu-attachments', otherConversationMsgId, 'theirs.png'), 'theirs');
    fixture.store.db.prepare(`INSERT INTO file_manifests (workspace_id, path, kind, size, sha256, mtime, executable)
      VALUES ('ws-other', ?, 'file', 6, ?, 1, 0)`).run(`.abu-attachments/${otherConversationMsgId}/theirs.png`, 'e'.repeat(64));
    mkdirSync(join(root, '.abu-attachments', linkMsgId), { recursive: true });
    mkdirSync(join(root, '.abu-attachments', dirMsgId, 'nested'), { recursive: true });
    mkdirSync(join(root, '.abu-attachments', folderItselfMsgId), { recursive: true });
    mkdirSync(join(root, 'outside-dir'), { recursive: true });
    writeFileSync(join(root, 'outside-dir', 'escape.png'), 'secret');
    symlinkSync('../outside-dir', join(root, '.abu-attachments', symlinkFolderMsgId));
    writeFileSync(join(root, 'target.txt'), 'secret');
    symlinkSync('../../target.txt', join(root, '.abu-attachments', linkMsgId, 'link.png'));
    const insertManifest = fixture.store.db.prepare(`INSERT INTO file_manifests (workspace_id, path, kind, size, sha256, mtime, executable)
      VALUES ('ws-1', ?, 'file', 6, ?, 1, 0)`);
    insertManifest.run(`.abu-attachments/${linkMsgId}/link.png`, 'a'.repeat(64));
    insertManifest.run(`.abu-attachments/${dirMsgId}/nested`, 'b'.repeat(64));
    insertManifest.run(`.abu-attachments/${symlinkFolderMsgId}/escape.png`, 'c'.repeat(64));
    insertManifest.run(`.abu-attachments/${hardLinkMsgId}/copy.png`, 'f'.repeat(64));

    // Path with '..' is rejected by the protocol schema.
    expect(methods['tasks.send'].params.safeParse({
      conversationId, message: 'Bad', attachments: [`.abu-attachments/${linkMsgId}/../${messageId}/photo.png`], clientRequestId: linkMsgId,
    }).success).toBe(false);

    // Path pointing to another message id's folder, symlink, symlinked folder, directory, folder itself, or missing file are all rejected with invalidParams.
    const invalidCases: Array<[string, string]> = [
      ['00000000-0000-4000-8000-000000000107', `.abu-attachments/${messageId}/photo.png`],
      [linkMsgId, `.abu-attachments/${linkMsgId}/link.png`],
      [symlinkFolderMsgId, `.abu-attachments/${symlinkFolderMsgId}/escape.png`],
      [dirMsgId, `.abu-attachments/${dirMsgId}/nested`],
      [folderItselfMsgId, `.abu-attachments/${folderItselfMsgId}`],
      ['00000000-0000-4000-8000-000000000108', `.abu-attachments/00000000-0000-4000-8000-000000000108/missing.png`],
      [hardLinkMsgId, `.abu-attachments/${hardLinkMsgId}/copy.png`],
      [otherConversationMsgId, `.abu-attachments/${otherConversationMsgId}/theirs.png`],
    ];
    for (const [reqId, attachmentPath] of invalidCases) {
      await expect(computer.client.call('tasks.send', {
        conversationId, message: 'Bad', attachments: [attachmentPath], clientRequestId: reqId,
      })).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
    }
    expect(enqueued).toEqual([]);
  } finally {
    await bulk.close();
    await computer.close();
    uploads.stop();
  }
});

it('accepts tasks.send with published cloud folder attachments and rejects unpublished ones', async () => {
  const enqueued: EnqueueRequest[] = [];
  const available = RESERVED_BYTES + estimated.result.freeBytes;
  const router = new MethodRouter();
  const transfers = new TransferRegistry(fixture.clock, () => available);
  registerCloudFolderMethods(router, createCloudFolders(fixture.store, transfers, () => false));
  registerTaskMethods(router, createTasks(fixture.store, () => ({
    queueFollowUp: () => false,
    enqueue: (request: EnqueueRequest) => {
      enqueued.push(request);
      return 'run-1';
    },
  }) as never));
  const computer = await openFileSession(fixture.store, { router });
  const bulk = memoryBulk(transfers, computer.device.deviceId);
  try {
    const { folderId } = await computer.client.call('cloudFolders.create', {
      name: 'Shared', clientRequestId: '00000000-0000-4000-8000-000000000301',
    });
    const conversationId = 'conv-cf-1';
    fixture.store.db.prepare(`INSERT INTO conversations (id, title, location, origin_device_id, workspace_kind, workspace_id,
      permission_mode, model, status, write_back_pending, created_at, updated_at)
      VALUES (?, 'Task', 'cloud', ?, 'cloudFolder', ?, 'standard', '{"providerId":"p","modelId":"m"}', 'finished', 0, 1, 1)`)
      .run(conversationId, computer.device.deviceId, folderId);

    const msgId = '00000000-0000-4000-8000-000000000302';
    const relPath = `.abu-attachments/${msgId}/photo.png`;
    const bytes = Buffer.from('abc');
    const put = (path: string, clientRequestId: string) => computer.client.call('cloudFolders.files.put', {
      folderId, path, size: bytes.length, sha256: beginAttachmentsRequest.params.files[0].sha256,
      mtime: 1_796_860_800_000, executable: false, clientRequestId,
    });
    const offer = await put(relPath, '00000000-0000-4000-8000-000000000303');

    // Offered and not sent: the file is not in the folder yet, and no run starts. The refusal is
    // not kept for the message id, so the same request succeeds once the file is published.
    await expect(computer.client.call('tasks.send', {
      conversationId, message: 'Look', attachments: [relPath], clientRequestId: msgId,
    })).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
    expect(enqueued).toEqual([]);

    expect(await bulkUpload(bulk, offer, bytes)).toEqual({ ok: true });
    expect(await computer.client.call('tasks.send', {
      conversationId, message: 'Look', attachments: [relPath], clientRequestId: msgId,
    })).toEqual(sendResponse.result);
    expect(enqueued.map((request) => request.message)).toEqual([messageWithAttachments('Look', [`/workspace/${relPath}`])]);
  } finally {
    await bulk.close();
    await computer.close();
  }
});
