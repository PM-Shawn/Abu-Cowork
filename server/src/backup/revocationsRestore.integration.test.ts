import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { attachmentsDigestSource, RpcErrorCode } from '@abu/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetGoalDriverForTest } from '@/core/goal/goalDriver';
import { leaveRemovedDevices } from '../daemon/deviceRemoval';
import { readConversationGoal } from '../daemon/goals';
import { addInput, findInput, holdOf } from '../daemon/inputs';
import { keepMessageFiles, recordMessageFiles } from '../daemon/messageFiles';
import { ID, openConversation } from '../daemon/testing/conversationFixture';
import { attachmentPath, conversationMoves, writtenRecord } from '../daemon/testing/conversationMoves';
import { openFileSession, type FileSession } from '../daemon/testing/fileServer';
import { removeDevices } from '../store/devices';
import { openStore } from '../store/store';
import { testDir } from '../testing/fixtures';
import { newRequestId } from '../testing/linkFixture';
import { createPayload } from './create';
import { prepareRestoreDatabase } from './restore';
import { unpackPayload } from './verify';

// What a restore, and undoing one, makes of the messages, runs and goals of its data, compared with
// the data it replaces. The backup, both databases and the run service are the real ones.

let f: Awaited<ReturnType<typeof openConversation>>;
let moves: ReturnType<typeof conversationMoves>;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(1_796_860_800_000);
  resetGoalDriverForTest();
  f = await openConversation();
  moves = conversationMoves(f);
});
afterEach(async () => {
  await f.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/**
 * A backup of the data as it is now, or with `undo` what a restore keeps to be undone. The answer
 * puts it in place of the data the server has then, and starts the server with it.
 */
async function backup(undo = false) {
  const scratch = mkdtempSync(join(f.store.dataDir, 'snapshot-'));
  const kept = testDir();
  const archive = join(kept.path, 'payload.gz');
  const info = { originalSize: 0, manifestSha256: '' };
  await pipeline(createPayload(f.store, scratch, !undo, '1', info), createGzip(), createWriteStream(archive));
  return async () => {
    const dir = testDir();
    await unpackPayload(createReadStream(archive), dir.path, info.originalSize, !undo);
    const replaced = f;
    await replaced.service.halt();
    prepareRestoreDatabase(replaced.store, dir.path, undo);
    await replaced.close();
    kept.remove();
    const store = openStore(join(dir.path, 'abu.db'), replaced.clock);
    f = await openConversation({ store, clock: replaced.clock, dispose: () => { store.close(); dir.remove(); } });
    moves = conversationMoves(f);
    await f.advance();
  };
}

const rowOf = (messageId: string, id = ID) => {
  const row = findInput(f.store, id, messageId)!;
  return { state: row.state, fact: row.fact };
};
const lines = () => {
  const path = join(f.store.dataDir, 'conversations', ID, 'messages.jsonl');
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as { id: string }) : [];
};
const save = (messageId: string, name = 'messages.jsonl') => writeFileSync(join(f.store.dataDir, 'conversations', ID, name),
  JSON.stringify({ id: messageId, role: 'user', content: `Words of ${messageId}`, timestamp: 1 }) + '\n');
const events = (kind: string, id = ID) => f.store.db.prepare('SELECT count(*) AS n FROM commands WHERE conversation_id = ? AND kind = ?').get(id, kind)!.n;
const decide = (messageId: string, seenFact: 'never' | 'mayHaveRun', decision: 'send' | 'drop', newMessageId?: string) => f.desk.client.call('inputs.decide',
  { conversationId: ID, messageId, seenFact, decision, ...(newMessageId && { newMessageId }), clientRequestId: newRequestId() });
const send = (messageId: string, clientRequestId = newRequestId()) => f.desk.client.call('tasks.send',
  { conversationId: ID, message: `Words of ${messageId}`, record: writtenRecord(messageId), clientRequestId });
const office = () => openFileSession(f.store, { router: f.router, events: f.events, registry: f.registry, name: 'Office' });

it('leaves no files for a computer that was to restore its own', async () => {
  const REQUEST = '10000000-0000-4000-8000-000000000001';
  const restores = () => join(f.store.dataDir, 'conversations', ID, 'restores');
  mkdirSync(join(restores(), REQUEST, 'target'), { recursive: true });
  f.store.db.prepare("INSERT INTO rerun_restores VALUES(?, ?, ?, 'awaitingComputer', ?, '[]', 1)").run(ID, f.desk.device.deviceId, REQUEST, ID);
  const restore = await backup();
  await restore();
  expect(f.store.db.prepare('SELECT * FROM rerun_restores').all()).toEqual([]);
  expect(readdirSync(restores())).toEqual([]);
});

/** A message with the file `notes.txt` that waits in the conversation, brought by `session` with `requestId`. */
function addWithFile(messageId: string, session: FileSession, requestId = newRequestId()): string {
  const { attachments } = writtenRecord(messageId, { 'notes.txt': 'numbers' });
  const path = join(f.store.dataDir, 'workspaces', ID, attachmentPath(messageId, 'notes.txt'));
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, 'numbers');
  f.store.db.prepare("INSERT INTO file_manifests (workspace_id, path, kind, size, sha256, mtime, executable) VALUES (?, ?, 'file', 7, ?, 1, 0)")
    .run(ID, attachmentPath(messageId, 'notes.txt'), attachments[0].sha256);
  recordMessageFiles(f.store, ID, messageId, null);
  keepMessageFiles(f.store, ID, messageId);
  moves.addWaiting(messageId, { attachments, broughtBy: { deviceId: session.device.deviceId, requestId, kind: 'send' } });
  return requestId;
}
const fileOf = (messageId: string) => join(f.store.dataDir, 'workspaces', ID, attachmentPath(messageId, 'notes.txt'));

describe.each([['a restore', false], ['undoing a restore', true]])('the messages after %s', (_name, undo) => {
  it('wait for the person, as never run only when both data held them so', async () => {
    moves.addWaiting('untouched');
    moves.addWaiting('dropped');
    moves.addWaiting('resent', { mayHaveRun: true });
    moves.addWaiting('finished');
    moves.addWaiting('saved');
    f.store.db.prepare("UPDATE inputs SET prep_attempt = 2, prep_reason = 'startFailed' WHERE message_id = 'untouched'").run();
    moves.stopQueue();
    save('saved');
    const restore = await backup(undo);
    await decide('dropped', 'never', 'drop');
    f.store.db.prepare("UPDATE inputs SET fact = 'mayHaveRun', ran_in = 'notes', state = 'ended' WHERE message_id = 'resent'").run();
    moves.addWaiting('again', { origin: [{ conversationId: ID, messageId: 'resent' }], seenFact: 'mayHaveRun' });
    f.store.db.prepare("UPDATE inputs SET fact = 'finished', ran_in = 'notes', state = 'ended', body = NULL WHERE message_id = 'finished'").run();
    await restore();
    expect(rowOf('untouched')).toEqual({ state: 'waiting', fact: 'never' });
    expect(findInput(f.store, ID, 'untouched')).toMatchObject({ prep_attempt: 0, prep_retry_at: null, prep_reason: null, run_id: null });
    expect(rowOf('dropped')).toEqual({ state: 'ended', fact: 'never' });
    expect(rowOf('resent')).toEqual({ state: 'waiting', fact: 'mayHaveRun' });
    expect(rowOf('finished')).toEqual({ state: 'waiting', fact: 'mayHaveRun' });
    expect(rowOf('saved')).toEqual({ state: 'ended', fact: 'finished' });
    expect(JSON.parse(findInput(f.store, ID, 'finished')!.body!)).toMatchObject({ content: 'Words of finished' });
    expect([holdOf(f.store, ID), f.workers.length, events('restore')]).toEqual(['user', 0, 1]);
  });

  it('stops the run at work and the one that waits, and leaves their messages to the person', async () => {
    await send('first');
    await f.advance();
    await send('second');
    expect(f.workers).toHaveLength(1);
    const restore = await backup(undo);
    await restore();
    expect(f.store.db.prepare("SELECT count(*) AS n FROM runs WHERE state IN ('queued', 'running', 'waiting')").get()).toEqual({ n: 0 });
    expect([rowOf('first'), rowOf('second')]).toEqual([{ state: 'waiting', fact: 'mayHaveRun' }, { state: 'waiting', fact: 'never' }]);
    expect(lines()).toEqual([]);
    expect([holdOf(f.store, ID), f.workers.length]).toEqual(['user', 0]);
    await f.desk.client.call('tasks.continue', { conversationId: ID, clientRequestId: newRequestId() });
    await f.advance();
    expect([rowOf('second').state, rowOf('first'), f.workers.length]).toEqual(['running', { state: 'waiting', fact: 'mayHaveRun' }, 1]);
  });

  it('CP-3 pauses a goal at work, in its file as well', async () => {
    const set = f.service.goals.setGoal(ID, { objective: 'Audit reports', goalId: 'goal-1' });
    if (!set.ok) throw new Error(set.error);
    await f.advance();
    const restore = await backup(undo);
    await restore();
    expect(readConversationGoal(f.store, ID)).toMatchObject({ state: { phase: 'paused' }, activation: { armed: false } });
    expect(JSON.parse(readFileSync(join(f.store.dataDir, 'conversations', ID, 'goal.json'), 'utf8'))).toMatchObject({ id: 'goal-1', phase: 'paused' });
    expect([holdOf(f.store, ID), f.workers.length]).toEqual(['user', 0]);
  });

  it('leaves a conversation with nothing open as it is, and a new message runs at once', async () => {
    const restore = await backup(undo);
    await restore();
    expect(holdOf(f.store, ID)).toBe('none');
    await send('next');
    await f.advance();
    expect([rowOf('next').state, f.workers.length]).toEqual(['running', 1]);
  });
});

it('may have run when the replaced data did not have it, after one restore follows another', async () => {
  const older = await backup();
  moves.addWaiting('later');
  moves.stopQueue();
  const newer = await backup();
  await older();
  expect(findInput(f.store, ID, 'later')).toBeUndefined();
  await newer();
  expect(rowOf('later')).toEqual({ state: 'waiting', fact: 'mayHaveRun' });
  expect(findInput(f.store, ID, 'later')).toMatchObject({ ran_in: ID });
});

it('reads the messages of a transfer that had committed from the files it brought', async () => {
  moves.addWaiting('moved');
  moves.stopQueue();
  save('moved', 'messages.jsonl.incoming');
  f.store.db.prepare("INSERT INTO handoff_file_ops(conversation_id, kind, source, target) VALUES(?, 'rename', 'messages.jsonl.incoming', 'messages.jsonl')").run(ID);
  const restore = await backup();
  await restore();
  expect(rowOf('moved')).toEqual({ state: 'ended', fact: 'finished' });
  expect(lines().map(({ id }) => id)).toEqual(['moved']);
});

describe('what was taken back', () => {
  const revoke = (messageId: string, sourceRequestId: string, more: { conversationId?: string; sourceKind?: 'create'; mode?: 'ifNotCommitted' } = {}) => f.desk.client.call('inputs.revoke',
    { conversationId: ID, messageId, sourceKind: 'send', sourceRequestId, mode: 'always', clientRequestId: newRequestId(), ...more });

  it('C34 stays taken back, with its files, and its request asked again has the same answer', async () => {
    const requestId = addWithFile('withdrawn', f.desk);
    addWithFile('kept', f.desk);
    moves.stopQueue();
    const restore = await backup();
    expect(await revoke('withdrawn', requestId)).toMatchObject({ outcome: 'accepted', input: 'withdrawn' });
    await restore();
    expect([rowOf('withdrawn'), rowOf('kept')]).toEqual([{ state: 'ended', fact: 'never' }, { state: 'waiting', fact: 'never' }]);
    expect([existsSync(fileOf('withdrawn')), existsSync(fileOf('kept'))]).toEqual([false, true]);
    expect(events('input.revoked')).toBe(1);
    expect(await revoke('withdrawn', requestId)).toMatchObject({ outcome: 'accepted', input: 'withdrawn', conversation: 'kept' });
    await expect(send('withdrawn', requestId)).rejects.toMatchObject({ code: RpcErrorCode.createAbandoned });
  });

  it('refuses a message that never arrived before the restore', async () => {
    const restore = await backup();
    const requestId = newRequestId();
    expect(await revoke('late', requestId)).toMatchObject({ input: 'neverReceived' });
    await restore();
    await expect(send('late', requestId)).rejects.toMatchObject({ code: RpcErrorCode.createAbandoned });
  });

  async function createTask(): Promise<string> {
    const clientRequestId = newRequestId();
    await f.desk.client.call('tasks.create', {
      message: 'Prepare the report', permissionMode: 'standard', model: { providerId: 'p', modelId: 'm' }, workspace: { kind: 'empty' },
      origin: { deviceId: f.desk.device.deviceId }, conversationId: 'task-1', messageId: 'opening',
      attachmentsDigest: createHash('sha256').update(attachmentsDigestSource([])).digest('hex'), clientRequestId,
    });
    await f.advance();
    return clientRequestId;
  }

  it('leaves a message that had run, and its task, when it was to be taken back only before it ran', async () => {
    const older = await backup();
    const clientRequestId = await createTask();
    const newer = await backup(true);
    await older();
    const attempt = { conversationId: 'task-1', sourceKind: 'create', mode: 'ifNotCommitted' } as const;
    expect(await revoke('opening', clientRequestId, attempt)).toMatchObject({ input: 'neverReceived' });
    await newer();
    expect(f.store.db.prepare("SELECT deleted_at FROM conversations WHERE id = 'task-1'").get()).toEqual({ deleted_at: null });
    expect(rowOf('opening', 'task-1')).toEqual({ state: 'waiting', fact: 'mayHaveRun' });
    expect(f.store.db.prepare('SELECT * FROM revocations').all()).toEqual([]);
    expect(await revoke('opening', clientRequestId, attempt)).toMatchObject({ input: 'committed', conversation: 'kept' });
  });

  it('takes the task along that its message created', async () => {
    const clientRequestId = await createTask();
    const restore = await backup();
    expect(await revoke('opening', clientRequestId, { conversationId: 'task-1', sourceKind: 'create' })).toMatchObject({ conversation: 'removed' });
    await restore();
    expect(f.store.db.prepare("SELECT deleted_at FROM conversations WHERE id = 'task-1'").get()!.deleted_at).not.toBeNull();
    expect(rowOf('opening', 'task-1').state).toBe('ended');
    expect(f.workers).toHaveLength(0);
  });

  it('includes a message a computer had when it was taken back before the backup', async () => {
    const requestId = newRequestId();
    moves.addWaiting('given', { broughtBy: { deviceId: f.desk.device.deviceId, requestId, kind: 'send' } });
    moves.stopQueue();
    const session = await office();
    await moves.moveTo(session);
    await revoke('given', requestId);
    expect(rowOf('given').state).toBe('handed');
    const restore = await backup();
    await session.close();
    await restore();
    expect(rowOf('given').state).toBe('ended');
  });

  it('keeps the uploads that were released, and no answer about an upload', async () => {
    const answers = () => f.store.db.prepare("SELECT request_id FROM request_results WHERE request_id IN ('begin', 'other')").all();
    const restore = await backup();
    f.store.db.exec("INSERT INTO released_uploads (device_id, begin_request_id, released_at) VALUES ('pc', 'begin-1', 5)");
    const receipt = f.store.db.prepare("INSERT INTO request_results (device_id, request_id, digest, result, created_at, method) VALUES ('pc', ?, 'd', '{}', ?, ?)");
    receipt.run('begin', f.store.now(), 'uploads.begin');
    receipt.run('other', f.store.now(), 'devices.rename');
    await restore();
    expect(f.store.db.prepare('SELECT * FROM released_uploads').all()).toEqual([{ device_id: 'pc', begin_request_id: 'begin-1', released_at: 5 }]);
    expect(answers()).toEqual([{ request_id: 'other' }]);
  });
});

describe('messages a computer was given', () => {
  it('R82-4 come back with their files unless it confirmed them, also when it was removed since', async () => {
    const session = await office();
    moves.addWaiting('confirmed');
    addWithFile('unconfirmed', session);
    moves.stopQueue();
    const { requestId, packet } = await moves.moveTo(session);
    await moves.confirm(session, requestId, packet.inputs!.records.filter(({ messageId }) => messageId === 'confirmed'));
    const restore = await backup();
    await session.close();
    removeDevices(f.store, [session.device.deviceId]);
    await restore();
    expect(rowOf('confirmed').state).toBe('ended');
    expect(findInput(f.store, ID, 'unconfirmed')).toMatchObject({ state: 'waiting', fact: 'mayHaveRun', holder: null, handoff_id: null });
    expect(readFileSync(fileOf('unconfirmed'), 'utf8')).toBe('numbers');
    expect(f.store.db.prepare('SELECT location FROM conversations WHERE id = ?').get(ID)).toEqual({ location: 'cloud' });
    expect(holdOf(f.store, ID)).toBe('user');
  });

  it('end with a conversation that was deleted before the backup', async () => {
    const session = await office();
    addWithFile('unconfirmed', session);
    moves.stopQueue();
    await moves.moveTo(session);
    await session.client.call('conversations.delete', { id: ID, clientRequestId: newRequestId() });
    const restore = await backup();
    await session.close();
    await restore();
    expect(findInput(f.store, ID, 'unconfirmed')).toMatchObject({ state: 'ended', body: null });
    expect(f.store.db.prepare('SELECT deleted_at FROM conversations WHERE id = ?').get(ID)!.deleted_at).not.toBeNull();
    expect(events('restore')).toBe(0);
  });

  it('end when the conversation was deleted after the backup, which brings its files back', async () => {
    moves.addWaiting('open');
    moves.stopQueue();
    save('done');
    const restore = await backup();
    await f.desk.client.call('conversations.delete', { id: ID, clientRequestId: newRequestId() });
    await restore();
    expect(rowOf('open')).toEqual({ state: 'ended', fact: 'never' });
    expect(f.store.db.prepare('SELECT deleted_at FROM conversations WHERE id = ?').get(ID)).toEqual({ deleted_at: null });
    expect([lines().length, holdOf(f.store, ID)]).toEqual([1, 'none']);
  });
});

it('leaves a device at start that an update going back removed, once', async () => {
  const session = await office();
  addInput(f.store, ID, { messageId: 'given', source: 'user', hidden: false, content: 'Words', timestamp: 1 });
  f.store.db.prepare('INSERT OR IGNORE INTO conversation_heads(conversation_id, seq) VALUES(?, 0)').run(ID);
  moves.stopQueue();
  await moves.moveTo(session);
  await session.close();
  leaveRemovedDevices(f.store, f.service);
  expect(rowOf('given').state).toBe('handed');
  removeDevices(f.store, [session.device.deviceId]);
  leaveRemovedDevices(f.store, f.service);
  leaveRemovedDevices(f.store, f.service);
  expect(rowOf('given')).toEqual({ state: 'waiting', fact: 'mayHaveRun' });
  expect([events('device.removed'), holdOf(f.store, ID)]).toEqual([1, 'user']);
});
