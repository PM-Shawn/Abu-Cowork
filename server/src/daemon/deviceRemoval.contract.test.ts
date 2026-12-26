import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetGoalDriverForTest } from '@/core/goal/goalDriver';
import { removePairedDevices } from '../link/coreMethods';
import { TransferRegistry } from '../link/transfers';
import { newRequestId } from '../testing/linkFixture';
import { leaveDevices } from './deviceRemoval';
import { readConversationGoal } from './goals';
import { addInput, findInput, holdOf } from './inputs';
import { unfinishedMove } from './moves';
import { ID, openConversation } from './testing/conversationFixture';
import { attachmentPath, conversationMoves, writtenRecord } from './testing/conversationMoves';
import { openFileSession, type FileSession } from './testing/fileServer';

// A computer that is removed while it has a part in a conversation, and a conversation that is
// deleted while a computer still has to fetch its messages.

let f: Awaited<ReturnType<typeof openConversation>>;
let moves: ReturnType<typeof conversationMoves>;
let office: FileSession;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(1_796_860_800_000);
  resetGoalDriverForTest();
  f = await openConversation();
  moves = conversationMoves(f);
  office = await openFileSession(f.store, { router: f.router, events: f.events, registry: f.registry, name: 'Office' });
});
afterEach(async () => {
  await office.close();
  await f.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const remove = (session: FileSession) => removePairedDevices({
  store: f.store, registry: f.registry, transfers: new TransferRegistry(f.store.now), gate: () => undefined,
  leaveDevices: ids => leaveDevices(f.store, f.service, ids),
}, [session.device.deviceId]);
const rowOf = (messageId: string) => {
  const row = findInput(f.store, ID, messageId)!;
  return { state: row.state, fact: row.fact, holder: row.holder };
};
const events = (kind: string) => f.store.db.prepare('SELECT count(*) AS n FROM commands WHERE conversation_id = ? AND kind = ?').get(ID, kind)!.n;
const conversation = () => f.store.db.prepare('SELECT location, location_epoch, files_deleted_at FROM conversations WHERE id = ?').get(ID)!;
const messageFolder = (messageId: string) => join(f.store.dataDir, 'workspaces', ID, '.abu-attachments', messageId);

describe('a computer that is removed', () => {
  it('leaves the messages it never confirmed to the person, and a conversation on a removed pairing is reclaimed and can go to the cloud again', async () => {
    moves.addWaiting('confirmed');
    moves.addWaiting('unconfirmed');
    moves.stopQueue();
    const { requestId, packet } = await moves.moveTo(office);
    await moves.confirm(office, requestId, packet.inputs!.records.filter(({ messageId }) => messageId === 'confirmed'));
    // What the other computers read when they hear of the change.
    const heard: unknown[] = [];
    f.events.listen(({ type, conversationId }) => { if (type === 'conversation.mirrorChanged') heard.push({ conversationId, epoch: conversation().location_epoch }); });
    remove(office);
    expect(heard).toEqual([{ conversationId: ID, epoch: null }]);
    expect(conversation()).toMatchObject({ location: 'device', location_epoch: null });
    expect(rowOf('unconfirmed')).toEqual({ state: 'waiting', fact: 'mayHaveRun', holder: null });
    expect(rowOf('confirmed')).toMatchObject({ state: 'handed' });
    expect([events('device.removed'), holdOf(f.store, ID)]).toEqual([1, 'user']);
    const { now } = await f.desk.client.call('commands.result', { requestId: newRequestId(), conversationId: ID }) as { now: { seq: number; contentRevision: number; writer: string } };
    expect(now.writer).toBe('stale');
    const taken = await f.desk.client.call('handoff.reclaim', {
      conversationId: ID, version: { seq: now.seq, contentRevision: now.contentRevision }, clientRequestId: newRequestId(),
    });
    expect(taken).toMatchObject({ place: 'taken', records: [{ messageId: 'unconfirmed', fact: 'mayHaveRun' }], now: { writer: 'caller' } });
    expect(await moves.giveToCloud(f.desk, { ...packet, queuedInputs: undefined, inputs: undefined })).toMatchObject({ ok: true, now: { writer: 'cloud' } });
  });

  it('ends the move it asked for, and the conversation waits for the person', async () => {
    moves.addWaiting('next');
    moves.stopQueue();
    const set = f.service.goals.setGoal(ID, { objective: 'Audit reports', goalId: 'goal-1' });
    if (!set.ok) throw new Error(set.error);
    await office.client.call('handoff.toDevice.request', { conversationId: ID, deviceId: office.device.deviceId, locationRevision: 0, clientRequestId: newRequestId() });
    await vi.waitFor(() => expect(unfinishedMove(f.store, ID)?.state).toBe('ready'));
    remove(office);
    await f.advance();
    expect(unfinishedMove(f.store, ID)).toBeUndefined();
    expect(rowOf('next')).toEqual({ state: 'waiting', fact: 'never', holder: null });
    expect(readConversationGoal(f.store, ID)).toMatchObject({ state: { phase: 'paused' } });
    expect([events('move.ended'), events('device.removed'), holdOf(f.store, ID)]).toEqual([0, 1, 'user']);
    expect(f.workers).toHaveLength(0);
  });

  it('changes nothing in a conversation it has no part in', async () => {
    moves.addWaiting('first');
    moves.stopQueue();
    const before = { row: rowOf('first'), hold: holdOf(f.store, ID), place: conversation() };
    remove(office);
    expect({ row: rowOf('first'), hold: holdOf(f.store, ID), place: conversation() }).toEqual(before);
    expect(events('device.removed')).toBe(0);
  });
});

describe('a deleted conversation with messages a computer still has to fetch', () => {
  /** A message with a file goes to the computer, which deletes the conversation before it has the message. */
  async function deletedInDelivery() {
    const record = writtenRecord('with-file', { 'notes.txt': 'numbers' });
    mkdirSync(messageFolder('with-file'), { recursive: true });
    writeFileSync(join(messageFolder('with-file'), 'notes.txt'), 'numbers');
    writeFileSync(join(f.store.dataDir, 'workspaces', ID, 'result.md'), 'result');
    f.store.db.prepare("INSERT INTO file_manifests (workspace_id, path, kind, size, sha256, mtime, executable) VALUES (?, ?, 'file', 7, ?, 1, 0)")
      .run(ID, attachmentPath('with-file', 'notes.txt'), record.attachments[0].sha256);
    addInput(f.store, ID, {
      messageId: 'with-file', source: 'user', hidden: false, content: record.body!.content, timestamp: 1, attachments: record.attachments,
      broughtBy: { deviceId: office.device.deviceId, requestId: newRequestId(), kind: 'send' },
    });
    f.store.db.prepare('INSERT OR IGNORE INTO conversation_heads(conversation_id, seq) VALUES(?, 0)').run(ID);
    moves.stopQueue();
    const { requestId, packet } = await moves.moveTo(office);
    await office.client.call('conversations.delete', { id: ID, clientRequestId: newRequestId() });
    await f.cleanDeleted();
    return { requestId, records: packet.inputs!.records };
  }
  const read = (requestId: string) =>
    office.client.call('inputs.attachments.get', { conversationId: ID, handoffId: requestId, messageId: 'with-file', offset: 0 });

  it('keeps their words and files alone until the computer has them', async () => {
    const { requestId, records } = await deletedInDelivery();
    expect(readdirSync(join(f.store.dataDir, 'workspaces', ID))).toEqual(['.abu-attachments']);
    expect(existsSync(join(f.store.dataDir, 'conversations', ID))).toBe(false);
    expect(conversation().files_deleted_at).toBeNull();
    expect(Buffer.from((await read(requestId)).files[0].data, 'base64').toString()).toBe('numbers');
    expect(await f.cleanDeleted()).toBe(0);
    expect(await moves.confirm(office, requestId, records)).toMatchObject({ accepted: true, now: { deleted: true } });
    // The computer may not have heard the answer.
    expect(await moves.confirm(office, requestId, records)).toMatchObject({ accepted: true });
    expect(findInput(f.store, ID, 'with-file')).toMatchObject({ state: 'ended', body: null });
    expect(await f.cleanDeleted()).toBe(1);
    expect(existsSync(join(f.store.dataDir, 'workspaces', ID))).toBe(false);
    expect(conversation().files_deleted_at).not.toBeNull();
  });

  it('keeps nothing for a computer that is removed', async () => {
    await deletedInDelivery();
    remove(office);
    expect(findInput(f.store, ID, 'with-file')).toMatchObject({ state: 'ended', body: null });
    expect(events('device.removed')).toBe(0);
    expect(await f.cleanDeleted()).toBe(1);
    expect(existsSync(join(f.store.dataDir, 'workspaces', ID))).toBe(false);
  });
});
