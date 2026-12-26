import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handoffPayload, RpcErrorCode, type InputRecord } from '@abu/protocol';
import { resetGoalDriverForTest } from '@/core/goal/goalDriver';
import { MISSING_NOTE, SPILL_NOTE_ENDING } from '@/core/session/toolResultFileReference';
import { newRequestId } from '../testing/linkFixture';
import { readConversationGoal } from './goals';
import { findInput, holdOf, inputSender, inputText } from './inputs';
import { unfinishedMove } from './moves';
import { conversationDirectory } from './runState';
import { ID, openConversation } from './testing/conversationFixture';
import { attachmentPath, conversationMoves, writtenRecord, type MovedPackage } from './testing/conversationMoves';
import { openFileSession, type FileSession } from './testing/fileServer';
import { createTasks } from './workspaces';

// A conversation that goes to the cloud, is taken back from it and given back to it, through real
// sessions and the real run service: each message stays the one it is, and runs at most once.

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

const rowOf = (messageId: string) => {
  const row = findInput(f.store, ID, messageId);
  return row && { state: row.state, fact: row.fact, holder: row.holder };
};
const conversation = () => f.store.db.prepare('SELECT location, device_id, status FROM conversations WHERE id = ?').get(ID);
const runCount = () => Number(f.store.db.prepare('SELECT count(*) AS n FROM runs WHERE conversation_id = ?').get(ID)!.n);
const inputCount = () => Number(f.store.db.prepare('SELECT count(*) AS n FROM inputs WHERE conversation_id = ?').get(ID)!.n);
const refusal = (code: number) => expect.objectContaining({ code });

/** `packet` with the messages `records`, in the queue unless `waiting` names them. */
function withInputs(packet: MovedPackage, records: InputRecord[], { waiting = [], hold = 'none', seen = {} }: {
  waiting?: string[]; hold?: 'none' | 'user'; seen?: Record<string, 'mayHaveRun' | 'finished'>;
} = {}): MovedPackage {
  return {
    ...packet, queuedInputs: undefined, inputs: {
      hold, records, positions: records.map(({ messageId }, position) => ({
        messageId, position, state: waiting.includes(messageId) ? 'waiting' as const : 'queued' as const, ...(seen[messageId] && { seenFact: seen[messageId] }),
      })),
    },
  };
}
it('has no results to write back from the runs before the folder was sent', async () => {
  f.store.db.prepare("INSERT INTO runs(id, conversation_id, source, state, ended_at) VALUES('before', ?, 'user', 'finished', 1)").run(ID);
  const { packet } = await moves.moveTo(f.desk);
  await moves.giveToCloud(f.desk, packet, moves.uploadFolder(f.desk, { 'plan.txt': 'Monday' }));
  expect(f.store.db.prepare('SELECT applied_run_id FROM conversations WHERE id = ?').get(ID)).toEqual({ applied_run_id: 'before' });
});

const savedLine = (id: string) => `${JSON.stringify({ id, role: 'user', content: `Words of ${id}`, timestamp: 1 })}\n`;

/** A reply whose results are the files `names`, as a conversation that keeps them in `directory` refers to them. */
const savedResults = (directory: string, ...names: string[]) => `${JSON.stringify({
  id: 'reply', role: 'assistant', content: 'Done', timestamp: 2, toolCalls: names.map(name => ({
    id: name, name: 'run_command', input: {}, fullResultRef: { relPath: `results/${name}` },
    result: `Preview\n\n[The full output (140000 characters) is saved at ${directory}/${name}. ${SPILL_NOTE_ENDING}`,
  })),
})}\n`;

describe('the saved results of a conversation', () => {
  const directory = () => conversationDirectory(f.store.dataDir, ID);
  const ledger = () => readFileSync(join(directory(), 'messages.jsonl'), 'utf8');
  const uploadedAt = (name: string) => `.abu-attachments/saved-results/${name}`;
  const withLedger = (packet: MovedPackage, lines: string): MovedPackage => ({ ...packet, files: { ...packet.files, 'messages.jsonl': lines } });

  it('arrive with the conversation, and leave no trace in its folder', async () => {
    const { packet } = await moves.moveTo(f.desk);
    const folder = moves.uploadFolder(f.desk, { 'plan.txt': 'Monday', [uploadedAt('one.txt')]: 'All of one' });
    await moves.giveToCloud(f.desk, withLedger(packet, savedResults(`/conversations/${ID}/results`, 'one.txt', 'gone.txt')), folder);
    expect(readFileSync(join(directory(), 'results', 'one.txt'), 'utf8')).toBe('All of one');
    expect(ledger()).toContain(`is saved at ${directory()}/results/one.txt.`);
    expect(ledger()).toContain(MISSING_NOTE);
    expect(readdirSync(directory()).filter(name => name.endsWith('.incoming'))).toEqual([]);
    expect(existsSync(join(f.store.dataDir, 'workspaces', folder.uploadId, '.abu-attachments', 'saved-results'))).toBe(false);
    expect(f.store.db.prepare('SELECT path FROM file_manifests WHERE workspace_id = ?').all(folder.uploadId)).toEqual([{ path: 'plan.txt' }]);
  });

  it('are not kept when the conversation is refused, and the upload can be sent with the next request', async () => {
    const { packet } = await moves.moveTo(f.desk);
    const folder = moves.uploadFolder(f.desk, { [uploadedAt('one.txt')]: 'All of one' });
    const moved = withLedger(packet, savedResults(`/conversations/${ID}/results`, 'one.txt'));
    f.store.db.exec("CREATE TRIGGER refuse BEFORE UPDATE OF location ON conversations BEGIN SELECT RAISE(ABORT, 'refused'); END");
    await expect(moves.giveToCloud(f.desk, moved, folder)).rejects.toThrow();
    f.store.db.exec('DROP TRIGGER refuse');
    expect(existsSync(join(directory(), 'results', 'one.txt'))).toBe(false);
    await moves.giveToCloud(f.desk, moved, folder);
    expect(readFileSync(join(directory(), 'results', 'one.txt'), 'utf8')).toBe('All of one');
  });

  it('are listed in the package of a move to a computer, which alone can read them', async () => {
    mkdirSync(join(directory(), 'results'), { recursive: true });
    const partBytes = 8 * 1024 ** 2;
    const long = 'x'.repeat(partBytes + 3);
    writeFileSync(join(directory(), 'results', 'one.txt'), long);
    writeFileSync(join(directory(), 'results', 'unnamed.txt'), 'No message refers to it');
    writeFileSync(join(directory(), 'messages.jsonl'), savedResults(`${directory()}/results`, 'one.txt', 'gone.txt'));
    const requestId = newRequestId();
    await f.desk.client.call('handoff.toDevice.request', {
      conversationId: ID, deviceId: f.desk.device.deviceId, locationRevision: await moves.revision(f.desk), clientRequestId: requestId,
    });
    await vi.waitFor(() => expect(unfinishedMove(f.store, ID)?.state).toBe('ready'));
    const { data } = await f.desk.client.call('handoff.pending.read', { conversationId: ID, requestId, offset: 0 });
    expect(handoffPayload.parse(JSON.parse(Buffer.from(data, 'base64').toString('utf8'))).results)
      .toEqual([{ name: 'one.txt', size: long.length, sha256: createHash('sha256').update(long).digest('hex') }]);
    const read = (offset: number, name = 'one.txt', session = f.desk) =>
      session.client.call('handoff.pending.readResult', { conversationId: ID, requestId, name, offset });
    const first = await read(0);
    expect(first.nextOffset).toBe(partBytes);
    const last = await read(partBytes);
    expect(last).toEqual({ data: Buffer.from('xxx').toString('base64'), nextOffset: null });
    await expect(read(0, 'one.txt', office)).rejects.toEqual(refusal(RpcErrorCode.notFound));
    await expect(read(0, '../messages.jsonl')).rejects.toEqual(refusal(RpcErrorCode.notFound));
    await expect(read(0, 'gone.txt')).rejects.toEqual(refusal(RpcErrorCode.notFound));
    await expect(read(long.length + 1)).rejects.toEqual(refusal(RpcErrorCode.invalidParams));
  });
});

describe('a conversation given to the cloud', () => {
  it('stays idle when nothing is left to do', async () => {
    const { packet } = await moves.moveTo(f.desk);
    const requestId = newRequestId();
    const given = await moves.giveToCloud(f.desk, packet, { clientRequestId: requestId });
    expect(given).toMatchObject({ ok: true, replayed: false, now: { writer: 'cloud', hold: 'none' } });
    expect(conversation()).toEqual({ location: 'cloud', device_id: null, status: 'finished' });
    expect([runCount(), inputCount()]).toEqual([0, 0]);
    // After a restart the saved data give the same answer.
    expect(createTasks(f.store, () => f.service).commandResult(f.desk.device.deviceId, requestId, ID))
      .toMatchObject({ known: true, kind: 'toCloud', outcome: 'accepted', result: { ok: true } });
  });

  it('goes on with a turn that had not ended', async () => {
    const { packet } = await moves.moveTo(f.desk);
    await moves.giveToCloud(f.desk, { ...packet, unfinishedTurn: true });
    await f.advance();
    expect(runCount()).toBe(1);
    expect(f.workers).toHaveLength(1);
  });

  it('runs its queue in order, and leaves what may have run to the person', async () => {
    const { packet } = await moves.moveTo(f.desk);
    await moves.giveToCloud(f.desk, withInputs(packet, [
      writtenRecord('first'), writtenRecord('uncertain', {}, { fact: 'mayHaveRun', ranIn: ID }), writtenRecord('second'),
    ]));
    expect(rowOf('uncertain')).toEqual({ state: 'waiting', fact: 'mayHaveRun', holder: null });
    expect(holdOf(f.store, ID)).toBe('undecided');
    expect(runCount()).toBe(0);
    await f.desk.client.call('tasks.continue', { conversationId: ID, clientRequestId: newRequestId() });
    await f.advance();
    expect([rowOf('first')!.state, rowOf('second')!.state, rowOf('uncertain')!.state]).toEqual(['running', 'queued', 'waiting']);
  });

  it('keeps a queue on hold, and a queue on hold runs in order once the user continues', async () => {
    const { packet } = await moves.moveTo(f.desk);
    await moves.giveToCloud(f.desk, withInputs(packet, [writtenRecord('first'), writtenRecord('second')], { hold: 'user', waiting: ['first', 'second'] }));
    await f.advance();
    expect(runCount()).toBe(0);
    expect([rowOf('first')!.state, rowOf('second')!.state, holdOf(f.store, ID)]).toEqual(['waiting', 'waiting', 'user']);
    await f.desk.client.call('tasks.continue', { conversationId: ID, clientRequestId: newRequestId() });
    await f.advance();
    expect([rowOf('first')!.state, rowOf('second')!.state]).toEqual(['running', 'queued']);
  });

  it('takes the messages it had handed over back under their own ids, with the later fact', async () => {
    moves.addWaiting('kept');
    moves.addWaiting('ran');
    moves.addWaiting('answered');
    moves.addWaiting('dropped');
    moves.addWaiting('lost');
    moves.stopQueue();
    const { requestId, packet } = await moves.moveTo(f.desk);
    const records = packet.inputs!.records;
    await moves.confirm(f.desk, requestId, records.filter(({ messageId }) => messageId !== 'lost'));
    const by = (id: string) => records.find(({ messageId }) => messageId === id)!;
    const files = { ...packet.files, 'messages.jsonl': savedLine('answered') };
    await moves.giveToCloud(f.desk, withInputs({ ...packet, files }, [by('kept'), { ...by('ran'), fact: 'mayHaveRun', ranIn: ID }], { waiting: ['kept', 'ran'], hold: 'user' }));
    expect(['kept', 'ran', 'answered', 'dropped', 'lost'].map(rowOf)).toEqual([
      { state: 'waiting', fact: 'never', holder: null }, { state: 'waiting', fact: 'mayHaveRun', holder: null },
      expect.objectContaining({ state: 'ended', fact: 'finished' }), expect.objectContaining({ state: 'ended', fact: 'never' }),
      // The computer never said that it has this one: it can still fetch it.
      { state: 'handed', fact: 'never', holder: f.desk.device.deviceId },
    ]);
    expect(inputCount()).toBe(5);
    expect(await moves.confirm(f.desk, requestId, [by('lost')])).toMatchObject({ accepted: true });
  });

  it('moves nothing when the server has another message under an id', async () => {
    moves.addWaiting('mine');
    moves.stopQueue();
    const { packet } = await moves.moveTo(f.desk);
    const before = await moves.revision(f.desk);
    const requestId = newRequestId();
    const other = writtenRecord('mine', {}, { origin: [{ conversationId: 'elsewhere', messageId: 'earlier' }] });
    const answer = await moves.giveToCloud(f.desk, withInputs(packet, [other]), { clientRequestId: requestId });
    expect(answer).toMatchObject({ outcome: 'recordMismatch', record: { messageId: 'mine', origin: [] }, replayed: false, now: { writer: 'caller' } });
    expect(conversation()).toMatchObject({ location: 'device', device_id: f.desk.device.deviceId });
    expect(await moves.revision(f.desk)).toBe(before);
    expect(rowOf('mine')!.state).toBe('handed');
    expect(existsSync(join(f.store.dataDir, 'conversations', ID, 'messages.jsonl.incoming'))).toBe(false);
    // The request left no record: it can be sent again with the right message.
    expect(await moves.giveToCloud(f.desk, withInputs(packet, packet.inputs!.records), { clientRequestId: requestId })).toMatchObject({ ok: true, replayed: false });
  });

  it('keeps the files of its messages with the conversation, and tells the run where they are', async () => {
    const { packet } = await moves.moveTo(f.desk);
    const folder = moves.uploadFolder(f.desk, { [attachmentPath('with-file', 'notes.txt')]: 'numbers' });
    await moves.giveToCloud(f.desk, withInputs(packet, [writtenRecord('with-file', { 'notes.txt': 'numbers' })], { waiting: ['with-file'], hold: 'user' }), folder);
    expect(inputText(findInput(f.store, ID, 'with-file')!)).toContain(`/workspace/${attachmentPath('with-file', 'notes.txt')}`);
    expect(f.store.db.prepare('SELECT message_id, sent_at IS NOT NULL AS kept FROM attachment_messages WHERE conversation_id = ?').all(ID))
      .toEqual([{ message_id: 'with-file', kept: 1 }]);
    const read = await f.desk.client.call('inputs.attachments.get', { conversationId: ID, handoffId: '', messageId: 'with-file', offset: 0 });
    expect(Buffer.from(read.files[0].data, 'base64').toString()).toBe('numbers');
  });

  it.each([
    ['whose file is not in the uploaded folder', () => ({ records: [writtenRecord('with-file', { 'notes.txt': 'other' })] })],
    ['that is not of the person', () => ({ records: [writtenRecord('with-file', {}, { source: 'schedule' })] })],
    ['of another conversation', () => ({ records: [writtenRecord('with-file', {}, { conversationId: 'elsewhere' })] })],
    ['whose words are not those of its digest', () => ({ records: [writtenRecord('with-file', {}, { body: { content: 'Other words', timestamp: 1 } })] })],
    ['without its words', () => ({ records: [writtenRecord('with-file', {}, { body: undefined })] })],
  ])('refuses a message %s', async (_name, make) => {
    const { packet } = await moves.moveTo(f.desk);
    const folder = moves.uploadFolder(f.desk, { [attachmentPath('with-file', 'notes.txt')]: 'numbers' });
    await expect(moves.giveToCloud(f.desk, withInputs(packet, make().records), folder)).rejects.toEqual(refusal(RpcErrorCode.invalidParams));
    expect(conversation()).toMatchObject({ location: 'device' });
    expect(inputCount()).toBe(0);
  });

  it('refuses a package and a folder that are not those their digests name, and asks for a folder that is gone', async () => {
    const { packet } = await moves.moveTo(f.desk);
    const other = '0'.repeat(64);
    const { uploadId } = moves.uploadFolder(f.desk, {});
    await expect(moves.giveToCloud(f.desk, packet, { packageSha256: other })).rejects.toEqual(refusal(RpcErrorCode.invalidParams));
    await expect(moves.giveToCloud(f.desk, packet, { uploadId })).rejects.toEqual(refusal(RpcErrorCode.invalidParams));
    await expect(moves.giveToCloud(f.desk, packet, { uploadId, manifestDigest: other })).rejects.toEqual(refusal(RpcErrorCode.invalidParams));
    const requestId = newRequestId();
    await expect(moves.giveToCloud(f.desk, packet, { uploadId: 'gone', manifestDigest: other, clientRequestId: requestId })).rejects.toEqual(refusal(RpcErrorCode.uploadGone));
    expect(await f.desk.client.call('commands.result', { requestId, conversationId: ID })).toMatchObject({ known: false });
    expect(conversation()).toMatchObject({ location: 'device' });
  });

  it('dropping an unexecuted goal instruction after move back leaves the goal paused', async () => {
    const set = f.service.goals.setGoal(ID, { objective: 'Audit reports', goalId: 'goal-1' });
    if (!set.ok) throw new Error(set.error);
    moves.addWaiting('instruction', { goalId: 'goal-1' });
    moves.stopQueue();
    const { requestId, packet } = await moves.moveTo(f.desk);
    await moves.confirm(f.desk, requestId, packet.inputs!.records);
    const goal = { ...packet.goal!, armed: true };
    await moves.giveToCloud(f.desk, withInputs({ ...packet, goal }, []));
    await f.advance();
    expect(rowOf('instruction')!.state).toBe('ended');
    expect(readConversationGoal(f.store, ID)).toMatchObject({ state: { id: 'goal-1', phase: 'paused' } });
    expect(JSON.parse(readFileSync(join(f.store.dataDir, 'conversations', ID, 'goal.json'), 'utf8'))).toMatchObject({ phase: 'paused' });
    expect(runCount()).toBe(0);
  });
});

describe('a request to give a conversation to the cloud that the computer takes back', () => {
  const takeBack = (targetRequestId: string, clientRequestId = newRequestId()) =>
    f.desk.client.call('handoff.toCloud.revoke', { conversationId: ID, targetRequestId, clientRequestId });

  it('has no effect when it arrives later', async () => {
    const { packet } = await moves.moveTo(f.desk);
    const requestId = newRequestId(), revocation = newRequestId();
    expect(await takeBack(requestId, revocation)).toMatchObject({ target: 'neverReceived', replayed: false, now: { writer: 'caller' } });
    await expect(moves.giveToCloud(f.desk, packet, { clientRequestId: requestId })).rejects.toEqual(refusal(RpcErrorCode.createAbandoned));
    expect(conversation()).toMatchObject({ location: 'device' });
    expect(await takeBack(requestId, revocation)).toMatchObject({ target: 'neverReceived', replayed: true });
  });

  it('stays when the server accepted it, and each of its messages can be taken back', async () => {
    const { packet } = await moves.moveTo(f.desk);
    const requestId = newRequestId();
    await moves.giveToCloud(f.desk, withInputs(packet, [writtenRecord('first')], { hold: 'user', waiting: ['first'] }), { clientRequestId: requestId });
    expect(await takeBack(requestId)).toMatchObject({ target: 'accepted', now: { writer: 'cloud' } });
    expect(await f.desk.client.call('inputs.revoke', {
      conversationId: ID, messageId: 'first', sourceKind: 'toCloud', sourceRequestId: requestId, mode: 'ifNotCommitted', clientRequestId: newRequestId(),
    })).toMatchObject({ input: 'withdrawn' });
    expect(rowOf('first')!.state).toBe('ended');
  });

  it('tells a refused request, and refuses one that asked for something else', async () => {
    const { requestId: move, packet } = await moves.moveTo(f.desk);
    const refused = newRequestId();
    await expect(moves.giveToCloud(f.desk, packet, { packageSha256: '0'.repeat(64), clientRequestId: refused })).rejects.toEqual(refusal(RpcErrorCode.invalidParams));
    expect(await takeBack(refused)).toMatchObject({ target: 'refused' });
    await expect(takeBack(move)).rejects.toEqual(refusal(RpcErrorCode.invalidParams));
  });
});

describe('a conversation taken back from the cloud', () => {
  const take = async (session: FileSession, more: { version?: { seq: number; contentRevision: number }; clientRequestId?: string } = {}) =>
    session.client.call('handoff.reclaim', { conversationId: ID, version: await version(session), clientRequestId: newRequestId(), ...more });
  const version = async (session: FileSession) => {
    const { now } = await session.client.call('commands.result', { requestId: newRequestId(), conversationId: ID }) as { now: { seq: number; contentRevision: number } };
    return { seq: now.seq, contentRevision: now.contentRevision };
  };

  it('gives the messages to the first computer that asks, which confirms them, and one of two gets it', async () => {
    moves.addWaiting('never');
    moves.addWaiting('uncertain', { mayHaveRun: true });
    moves.stopQueue();
    moves.restored();
    const seen = await version(f.desk);
    const requestId = newRequestId();
    const [mine, theirs] = await Promise.allSettled([
      take(f.desk, { version: seen, clientRequestId: requestId }), take(office, { version: seen }),
    ]);
    expect(mine).toMatchObject({ status: 'fulfilled', value: {
      place: 'taken', replayed: false, now: { writer: 'caller', hold: 'none' },
      records: [{ messageId: 'never', fact: 'never', body: { content: 'Words of never' } }, { messageId: 'uncertain', fact: 'mayHaveRun' }],
      positions: [{ messageId: 'never', state: 'handed', handoffId: requestId, mine: true }, { messageId: 'uncertain', state: 'handed', handoffId: requestId }],
    } });
    expect(theirs).toMatchObject({ status: 'fulfilled', value: { place: 'elsewhere' } });
    // What it has confirmed is no longer in the answer of the same request, nor in that of a new one.
    const { records } = (mine as PromiseFulfilledResult<{ records: InputRecord[] }>).value;
    expect(await moves.confirm(f.desk, requestId, [records[0]])).toMatchObject({ accepted: true });
    expect(await take(f.desk, { version: seen, clientRequestId: requestId })).toMatchObject({ place: 'taken', replayed: true, records: [{ messageId: 'uncertain' }] });
    expect(await take(f.desk)).toMatchObject({ place: 'taken', replayed: false, records: [{ messageId: 'uncertain' }], positions: [{ handoffId: requestId }] });
  });

  it('stays in the cloud when its place there is a present one', async () => {
    expect(await take(f.desk)).toMatchObject({ place: 'inCloud', now: { writer: 'cloud' } });
    expect(conversation()).toMatchObject({ location: 'cloud' });
  });

  it('is asked for again when it changed since the computer read it', async () => {
    moves.restored();
    const { seq, contentRevision } = await version(f.desk);
    const requestId = newRequestId();
    await expect(take(f.desk, { version: { seq, contentRevision: contentRevision + 1 }, clientRequestId: requestId })).rejects.toEqual(refusal(RpcErrorCode.conversationBusy));
    expect(await take(f.desk, { version: { seq, contentRevision }, clientRequestId: newRequestId() })).toMatchObject({ place: 'taken' });
  });

  it('is given back with the word where it is, and only by the computer it is on', async () => {
    await moves.moveTo(f.desk);
    moves.restored();
    const giveBack = (session: FileSession, clientRequestId = newRequestId()) =>
      session.client.call('handoff.release', { conversationId: ID, expectNow: true, clientRequestId });
    expect(await giveBack(office)).toMatchObject({ place: 'elsewhere' });
    const requestId = newRequestId();
    expect(await giveBack(f.desk, requestId)).toMatchObject({ place: 'released', replayed: false, now: { writer: 'cloud', fromBackup: true } });
    expect(await giveBack(f.desk, requestId)).toMatchObject({ place: 'released', replayed: true });
  });

  it('comes to the cloud from another computer with the messages of its latest delivery', async () => {
    moves.addWaiting('shared');
    moves.stopQueue();
    const { requestId, packet } = await moves.moveTo(f.desk);
    await moves.confirm(f.desk, requestId, packet.inputs!.records);
    moves.restored();
    expect(await take(office)).toMatchObject({ place: 'taken', records: [] });
    const delivery = newRequestId();
    await moves.giveToCloud(office, withInputs(packet, packet.inputs!.records, { hold: 'user', waiting: ['shared'] }), { clientRequestId: delivery });
    expect(rowOf('shared')).toEqual({ state: 'waiting', fact: 'never', holder: null });
    expect(inputSender(findInput(f.store, ID, 'shared')!)).toEqual({ deviceId: office.device.deviceId, requestId: delivery, kind: 'toCloud' });
    expect(await moves.confirm(f.desk, requestId, packet.inputs!.records)).toMatchObject({ accepted: false, reason: 'notHanded' });
  });
});
