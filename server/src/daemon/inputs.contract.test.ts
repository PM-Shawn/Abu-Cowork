import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  attachmentsDigestSource, conversationSnapshot, INPUT_CHUNK_BYTES, inputDigestSource, inputRecord, RpcErrorCode, type InputAttachment, type InputRecord,
} from '@abu/protocol';
import { resetGoalDriverForTest } from '@/core/goal/goalDriver';
import { newRequestId } from '../testing/linkFixture';
import { readConversationGoal } from './goals';
import { pendingHandoff, unfinishedMove } from './moves';
import { imageEditOf, recordImageEdit } from './imageEdits';
import { addInput, findInput, handInputs, holdAfter, holdOf, inputOrigin, inputText, openInputs, type NewInput } from './inputs';
import { recordMessageFiles } from './messageFiles';
import { ID, openConversation } from './testing/conversationFixture';
import { mayHaveRun } from './testing/conversationMoves';
import { openFileSession, type FileSession } from './testing/fileServer';
import { LocalEnvDriver } from './testing/localEnvDriver';
import { workspaceDirectory } from './workspaces';

// The requests of servers advertising `inputs`, through a real session and the real run service.
// Only the worker process is a stand-in: it runs until a test ends it.

const NOW = 1_796_860_800_000;

let f: Awaited<ReturnType<typeof openConversation>>;
let client: FileSession['client'];
let deviceId: string;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(NOW);
  resetGoalDriverForTest();
  f = await openConversation();
  client = f.desk.client;
  deviceId = f.desk.device.deviceId;
});
afterEach(async () => { await f.close(); vi.restoreAllMocks(); vi.useRealTimers(); });

const advance = (ms = 0) => f.advance(ms);

const sha256 = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
const row = (messageId: string, conversationId = ID) => findInput(f.store, conversationId, messageId);
const hold = () => holdOf(f.store, ID);
const stateOf = (messageId: string, conversationId = ID) => row(messageId, conversationId)?.state;
const seq = (id = ID) => Number(f.store.db.prepare('SELECT seq FROM conversation_heads WHERE conversation_id=?').get(id)?.seq ?? 0);
const kinds = (id = ID) => f.store.db.prepare('SELECT kind FROM commands WHERE conversation_id=? ORDER BY seq').all(id).map(({ kind }) => kind);
const refusal = (code: number) => ({ code });

/** A message the server holds, sent by this computer with the request `request-<id>`. */
function hold1(messageId: string, more: Partial<NewInput> = {}) {
  addInput(f.store, ID, {
    messageId, source: 'user', hidden: false, content: `Words of ${messageId}`, timestamp: 1,
    broughtBy: { deviceId, requestId: requestOf(messageId), kind: 'send' }, ...more,
  });
}
const requests = new Map<string, string>();
function requestOf(messageId: string): string {
  if (!requests.has(messageId)) requests.set(messageId, newRequestId());
  return requests.get(messageId)!;
}

/** A message that waits for the person: with `uncertain` one that may have run. */
function waiting(messageId: string, uncertain: boolean, more: Partial<NewInput> = {}) {
  hold1(messageId, more);
  if (uncertain) mayHaveRun(f.store, ID, messageId);
  else f.store.db.prepare("UPDATE inputs SET state='waiting', prep_reason='startFailed' WHERE conversation_id=? AND message_id=?").run(ID, messageId);
  f.store.db.prepare('INSERT OR IGNORE INTO conversation_heads(conversation_id, seq) VALUES(?, 0)').run(ID);
  holdAfter(f.store, ID, uncertain ? 'failure' : 'prepFail');
}

function recordFor(content: string, more: Partial<InputRecord> = {}, attachments: InputAttachment[] = []): InputRecord {
  return {
    conversationId: ID, messageId: 'message-1', origin: [], source: 'user', hidden: false, fact: 'never',
    digest: sha256(inputDigestSource(content, attachments)), body: { content, timestamp: 5 }, attachments, ...more,
  };
}
const send = (messageId: string, content = `Words of ${messageId}`, more: Partial<InputRecord> = {}) =>
  client.call('tasks.send', { conversationId: ID, message: content, record: recordFor(content, { messageId, ...more }), clientRequestId: requestOf(messageId) });
const decide = (messageId: string, seenFact: 'never' | 'mayHaveRun' | 'finished', decision: 'send' | 'return' | 'drop', newMessageId?: string, clientRequestId = newRequestId()) =>
  client.call('inputs.decide', { conversationId: ID, messageId, seenFact, decision, ...(newMessageId && { newMessageId }), clientRequestId });
const revoke = (messageId: string, mode: 'ifNotCommitted' | 'always' = 'ifNotCommitted', more: Partial<{ sourceKind: 'create' | 'send' | 'toCloud' | 'goalSet'; sourceRequestId: string; clientRequestId: string; conversationId: string }> = {}) =>
  client.call('inputs.revoke', { conversationId: ID, messageId, sourceKind: 'send', sourceRequestId: requestOf(messageId), mode, clientRequestId: newRequestId(), ...more });

/** The package for this computer is there. */
async function moveReady(): Promise<string> {
  const requestId = newRequestId();
  await client.call('handoff.toDevice.request', { conversationId: ID, deviceId, locationRevision: 0, clientRequestId: requestId });
  await advance();
  await vi.waitFor(() => expect(unfinishedMove(f.store, ID)?.state).toBe('ready'));
  return requestId;
}

function savedMessages(...ids: string[]) {
  writeFileSync(join(f.store.dataDir, 'conversations', ID, 'messages.jsonl'),
    ids.map(id => JSON.stringify({ id, role: 'user', content: `Words of ${id}`, timestamp: 1 }) + '\n').join(''));
}

function setGoal() {
  const set = f.service.goals.setGoal(ID, { objective: 'Audit reports', goalId: 'goal-1' });
  if (!set.ok) throw new Error(set.error);
  return set.goal;
}

describe('requests that carry the message as the computer keeps it', () => {
  it('creates a task under the ids the computer gave it, and answers the request again with the present state', async () => {
    const params = {
      message: 'Prepare the report', permissionMode: 'standard' as const, model: { providerId: 'p', modelId: 'm' }, workspace: { kind: 'empty' as const },
      origin: { deviceId }, conversationId: 'task-1', messageId: 'first', attachmentsDigest: sha256(attachmentsDigestSource([])), clientRequestId: newRequestId(),
    };
    const made = await client.call('tasks.create', params);
    expect(made).toMatchObject({
      conversationId: 'task-1', input: expect.stringMatching(/queued|preparing/), replayed: false,
      record: { conversationId: 'task-1', messageId: 'first', fact: 'never', body: { content: 'Prepare the report' } },
      now: { writer: 'cloud', fromBackup: false, seq: seq('task-1'), pairing: { deviceId } },
    });
    await advance();
    const before = seq('task-1');
    expect(await client.call('tasks.create', params)).toMatchObject({ input: 'running', run: 'running', replayed: true, record: { fact: 'mayHaveRun', ranIn: 'task-1' } });
    expect(seq('task-1')).toBe(before);
    expect(f.workers).toHaveLength(1);
    // The same ids in another request make no second task.
    await expect(client.call('tasks.create', { ...params, clientRequestId: newRequestId() })).rejects.toMatchObject(refusal(RpcErrorCode.requestConflict));
    // Its facts stay known after the task was deleted.
    await client.call('conversations.delete', { id: 'task-1', expectNow: true, clientRequestId: newRequestId() });
    expect(await client.call('commands.result', { requestId: params.clientRequestId, conversationId: 'task-1' })).toMatchObject({
      known: true, kind: 'create', outcome: 'accepted', now: { writer: 'none', deleted: true }, result: { record: { messageId: 'first', fact: 'mayHaveRun' } },
    });
    await expect(client.call('tasks.create', { ...params, clientRequestId: newRequestId() })).rejects.toMatchObject(refusal(RpcErrorCode.notFound));
  });

  it('makes no task under an id that is no name of a folder', async () => {
    f.store.db.prepare("INSERT INTO cloud_folders (id, name, created_at) VALUES ('folder', 'Reports', 1)").run();
    const before = f.store.db.prepare('SELECT COUNT(*) AS count FROM conversations').get();
    await expect(client.call('tasks.create', {
      message: 'Prepare the report', permissionMode: 'standard', model: { providerId: 'p', modelId: 'm' }, workspace: { kind: 'cloudFolder', cloudFolderId: 'folder' },
      origin: { deviceId }, conversationId: '../elsewhere', messageId: 'first', attachmentsDigest: sha256(attachmentsDigestSource([])), clientRequestId: newRequestId(),
    })).rejects.toMatchObject(refusal(RpcErrorCode.invalidParams));
    await advance();
    expect(existsSync(join(f.store.dataDir, 'elsewhere'))).toBe(false);
    expect(f.store.db.prepare('SELECT COUNT(*) AS count FROM conversations').get()).toEqual(before);
  });

  it('takes a message of a named task only with the attachments it names', async () => {
    const params = {
      message: 'Read', permissionMode: 'standard' as const, model: { providerId: 'p', modelId: 'm' }, workspace: { kind: 'empty' as const }, origin: { deviceId },
      conversationId: 'task-2', messageId: 'first', attachmentsDigest: sha256(attachmentsDigestSource([{ name: 'a.csv', size: 1, sha256: sha256('a') }])), clientRequestId: newRequestId(),
    };
    await expect(client.call('tasks.create', params)).rejects.toMatchObject(refusal(RpcErrorCode.invalidParams));
    expect(f.store.db.prepare("SELECT 1 FROM conversations WHERE id='task-2'").get()).toBeUndefined();
  });

  it('takes a follow-up with its record, and refuses a record of other words', async () => {
    expect(await send('one')).toMatchObject({ ok: true, input: expect.stringMatching(/queued|preparing/), replayed: false, now: { hold: 'none' } });
    await advance();
    expect(await send('one')).toMatchObject({ ok: true, input: 'running', replayed: true });
    expect(await send('two')).toMatchObject({ input: 'queued' });
    expect(row('two')).toMatchObject({ fact: 'never', digest: recordFor('Words of two').digest });
    await expect(client.call('tasks.send', { conversationId: ID, message: 'Other words', record: recordFor('Words of three', { messageId: 'three' }), clientRequestId: newRequestId() }))
      .rejects.toMatchObject(refusal(RpcErrorCode.invalidParams));
    expect(row('three')).toBeUndefined();
    expect(kinds().filter(kind => kind === 'send')).toHaveLength(3);
  });

  it('stops the run of the message the person saw, and no other', async () => {
    await send('one');
    await advance();
    expect(await client.call('tasks.stop', { conversationId: ID, seen: 'earlier', clientRequestId: newRequestId() })).toMatchObject({ ok: true, stopped: false });
    expect(stateOf('one')).toBe('running');
    expect(await client.call('tasks.stop', { conversationId: ID, seen: 'one', clientRequestId: newRequestId() })).toMatchObject({ ok: true, stopped: true });
    // A message sent while the run stops waits for its end, and starts then.
    expect(await send('two')).toMatchObject({ input: 'queued' });
    f.workers[0].exit.resolve(0);
    await advance();
    expect(stateOf('one')).toBe('ended');
    expect(stateOf('two')).toBe('running');
    expect(hold()).toBe('none');
  });

  it('gives a goal the id its message names, and tells of another goal without keeping a record', async () => {
    const set = (messageId: string, goalId: string, more = {}) => client.call('goals.set', {
      conversationId: ID, objective: 'Audit reports', record: recordFor('Audit reports', { messageId, goalId }), clientRequestId: requestOf(messageId), ...more,
    });
    expect(await set('goal-message', 'goal-1')).toMatchObject({ ok: true, objectiveSent: true, goal: { state: { id: 'goal-1', phase: 'active' } }, replayed: false });
    const before = seq();
    expect(await set('second-goal', 'goal-2')).toMatchObject({ ok: false, goal: { state: { id: 'goal-1' } }, replayed: false });
    expect(seq()).toBe(before);
    expect(row('second-goal')).toBeUndefined();
    // Nothing was decided under that request, so the person's answer can go under it.
    expect(await set('second-goal', 'goal-2', { replacesGoalId: 'goal-1' })).toMatchObject({ ok: true, goal: { state: { id: 'goal-2' } } });
    expect(await set('goal-message', 'goal-1')).toMatchObject({ replayed: true, goal: { state: { id: 'goal-1' } } });
  });

  it('names the input of the run in progress, in the list and in its events', async () => {
    const events: Array<Record<string, unknown>> = [];
    await client.subscribe(null, event => { if (event.type === 'run.state') events.push(event.payload as Record<string, unknown>); });
    const listed = async () => (await client.call('conversations.list', {})).items.find(({ id }) => id === ID);
    await send('one');
    await advance();
    await send('two');
    await advance();
    expect(await listed()).toMatchObject({ status: 'running', activeInputId: 'one' });
    expect(events.at(-1)).toMatchObject({ state: 'running', activeInputId: 'one' });
    f.workers[0].exit.resolve(0);
    await advance();
    expect(await listed()).toMatchObject({ activeInputId: 'two' });
    await client.call('tasks.stop', { conversationId: ID, seen: 'two', clientRequestId: newRequestId() });
    f.workers[1].exit.resolve(0);
    await advance();
    expect(await listed()).not.toHaveProperty('activeInputId');
    expect(events.at(-1)).toMatchObject({ state: 'stopped' });
    expect(events.at(-1)).not.toHaveProperty('activeInputId');
  });

  it('pauses a goal with the round in progress, and leaves the messages that wait on the server', async () => {
    setGoal();
    f.service.goals.resumeArmedGoal(ID);
    await advance();
    const round = f.service.activeRun(ID)!;
    expect(round.source).toBe('goal');
    await send('one');
    const request = newRequestId();
    const pause = (goalId: string, clientRequestId = request) =>
      client.call('goals.pause', { conversationId: ID, goalId, expectNow: true, clientRequestId });
    expect(await pause('goal-0')).toMatchObject({ ok: false, error: 'stale-revision', goal: { state: { id: 'goal-1' } }, replayed: false });
    expect(f.service.activeRun(ID)?.id).toBe(round.id);
    const paused = await pause('goal-1');
    expect(paused).toMatchObject({ ok: true, goal: { state: { phase: 'paused' }, activation: { armed: false } }, replayed: false, now: { hold: 'user' } });
    expect(paused).not.toHaveProperty('queuedInputs');
    expect(await pause('goal-1')).toMatchObject({ ok: true, replayed: true });
    f.workers[0].exit.resolve(0);
    await advance(60_000);
    expect(stateOf('one')).toBe('queued');
    expect(f.service.activeRun(ID)).toBeUndefined();
    const { items } = await client.call('conversations.list', {});
    expect(items.find(({ id }) => id === ID)?.queuedInputs).toMatchObject([{ id: 'one', paused: true }]);
  });

  it('asks again later for a pause while the conversation is on its way to a computer', async () => {
    setGoal();
    await moveReady();
    await expect(client.call('goals.pause', { conversationId: ID, goalId: 'goal-1', expectNow: true, clientRequestId: newRequestId() }))
      .rejects.toMatchObject(refusal(RpcErrorCode.conversationBusy));
  });

  it('deletes with the state it found, and marks a conversation the server never had', async () => {
    const remove = (id: string, clientRequestId = newRequestId()) => client.call('conversations.delete', { id, expectNow: true, clientRequestId });
    const request = newRequestId();
    expect(await remove(ID, request)).toMatchObject({ result: 'deleted', replayed: false, now: { deleted: true, writer: 'none' } });
    expect(await remove(ID, request)).toMatchObject({ result: 'deleted', replayed: true });
    expect(await remove(ID)).toMatchObject({ result: 'alreadyDeleted' });
    expect(await remove('never-here')).toMatchObject({ result: 'notHeld', now: { deleted: true, writer: 'none' } });
    expect(await remove('never-here')).toMatchObject({ result: 'alreadyDeleted' });
  });

  it('says of an unknown request whether its message was taken back, and gives the code of a refusal', async () => {
    const asked = (requestId: string) => client.call('commands.result', { requestId, conversationId: ID });
    expect(await asked(requestOf('lost'))).toMatchObject({ known: false, revoked: false, now: { writer: 'cloud' } });
    await revoke('lost');
    expect(await asked(requestOf('lost'))).toMatchObject({ known: false, revoked: true });
    await expect(send('lost')).rejects.toMatchObject(refusal(RpcErrorCode.createAbandoned));
    const refused = newRequestId();
    await decide('unknown', 'never', 'drop', undefined, refused);
    expect(await asked(refused)).toMatchObject({ known: true, kind: 'input.decide', outcome: 'refused', refusalCode: RpcErrorCode.invalidParams });
  });
});

describe('inputs.decide', () => {
  it('sends a message whose run could not start, which then runs', async () => {
    waiting('one', false);
    expect(hold()).toBe('user');
    const request = newRequestId();
    expect(await decide('one', 'never', 'send', undefined, request)).toMatchObject({ outcome: 'accepted', record: { messageId: 'one', fact: 'never' }, replayed: false, now: { hold: 'none' } });
    await advance();
    expect(stateOf('one')).toBe('running');
    const before = seq();
    expect(await decide('one', 'never', 'send', undefined, request)).toMatchObject({ outcome: 'accepted', record: { fact: 'mayHaveRun' }, replayed: true });
    expect(seq()).toBe(before);
  });

  it('sends a message that may have run as a new one made from it, with the edit it carries', async () => {
    waiting('one', true);
    const edit = {
      schemaVersion: 1 as const, id: 'one', scope: 'local', conversationId: ID, messageId: 'one', sourceArtifactId: 'artifact',
      sourceCaptureId: 'capture', sourceDigest: sha256('picture'), prompt: 'Make the sky blue', comments: [], markup: [], region: [],
      attachmentRefs: [{
        kind: 'source' as const, mimeType: 'image/png' as const, width: 10, height: 10, byteLength: 7,
        fileRef: { originalPath: '/workspace/.abu-attachments/one/image-edit-source.png', captureId: 'capture', contentDigest: sha256('picture') },
      }],
      backendId: 'main', capabilityVersion: '1',
    };
    recordImageEdit(f.store, edit);
    expect(await decide('one', 'mayHaveRun', 'send', 'one-again')).toMatchObject({ outcome: 'accepted', record: { messageId: 'one-again', fact: 'never' } });
    expect(stateOf('one')).toBe('ended');
    expect(inputOrigin(row('one-again')!)).toEqual([{ conversationId: ID, messageId: 'one' }]);
    await advance();
    // The person was told that it may have run, so it runs.
    expect(stateOf('one-again')).toBe('running');
    expect(imageEditOf(f.store, ID, 'one-again')).toEqual({ ...edit, id: 'one-again', messageId: 'one-again' });
  });

  it.each(['return', 'drop'] as const)('ends a message on %s, and lets the ones that never ran go on once nothing is undecided', async (decision) => {
    waiting('one', true);
    waiting('two', true);
    hold1('three');
    expect(hold()).toBe('undecided');
    expect(await decide('one', 'mayHaveRun', decision)).toMatchObject({ outcome: 'accepted', record: { messageId: 'one', fact: 'mayHaveRun' }, now: { hold: 'undecided' } });
    expect(stateOf('three')).toBe('queued');
    expect(await decide('two', 'mayHaveRun', decision)).toMatchObject({ now: { hold: 'none' } });
    await advance();
    expect(stateOf('three')).toBe('running');
  });

  it('tells what is different when the person saw another fact, and records nothing', async () => {
    waiting('one', true);
    const before = seq();
    const request = newRequestId();
    expect(await decide('one', 'never', 'send', undefined, request)).toMatchObject({ outcome: 'factChanged', record: { fact: 'mayHaveRun' }, replayed: false });
    expect(seq()).toBe(before);
    expect(kinds()).toEqual([]);
    expect(await decide('one', 'mayHaveRun', 'drop', undefined, request)).toMatchObject({ outcome: 'accepted' });
  });

  it.each([
    ['one that is not here', () => {}],
    ['a hidden one', () => hold1('one', { hidden: true, source: 'goal' })],
    ['one that has ended', () => { waiting('one', false); f.store.db.exec("UPDATE inputs SET state='ended', body=NULL"); }],
  ])('refuses a decision about %s', async (_name, prepare) => {
    prepare();
    expect(await decide('one', 'never', 'drop')).toMatchObject({ outcome: 'refused', replayed: false });
    expect(kinds()).toEqual(['input.decide']);
  });

  it('ends the move whose package holds the message, and refuses to send while the package is being made', async () => {
    waiting('one', true);
    waiting('never', false);
    await moveReady();
    expect([stateOf('one'), stateOf('never')]).toEqual(['offered', 'offered']);
    expect(await decide('never', 'never', 'send')).toMatchObject({ outcome: 'refused' });
    expect(unfinishedMove(f.store, ID)?.state).toBe('ready');
    expect(await decide('one', 'mayHaveRun', 'send', 'again')).toMatchObject({ outcome: 'accepted' });
    expect(pendingHandoff(f.store, ID)).toBeUndefined();
    expect(stateOf('never')).toBe('waiting');
    await advance();
    expect(stateOf('again')).toBe('running');
    // The run goes to its next step before the package is made.
    waiting('two', false);
    await client.call('handoff.toDevice.request', { conversationId: ID, deviceId, locationRevision: await revision(), clientRequestId: newRequestId() });
    expect(unfinishedMove(f.store, ID)?.state).toBe('preparing');
    await expect(decide('two', 'never', 'send')).rejects.toMatchObject(refusal(RpcErrorCode.conversationBusy));
    expect(await decide('two', 'never', 'drop')).toMatchObject({ outcome: 'accepted' });
  });
});

async function revision(): Promise<number> {
  return (await client.call('conversations.list', {})).items.find(item => item.id === ID)!.locationRevision ?? 0;
}

describe('inputs.revoke', () => {
  const answer = (input: string, conversation: string) => ({ outcome: 'accepted', input, conversation, replayed: false });
  const revoked = (messageId: string) => f.store.db.prepare('SELECT 1 FROM revocations WHERE message_id=?').get(messageId) !== undefined;

  it.each([
    ['send', 'neverReceived', true],
    ['goalSet', 'neverReceived', true],
    ['create', 'neverReceived', true],
    ['toCloud', 'neverReceived', false],
  ] as const)('answers for a message of a %s that never arrived', async (sourceKind, input, written) => {
    expect(await revoke('lost', 'always', { sourceKind })).toMatchObject(answer(input, sourceKind === 'toCloud' ? 'none' : 'kept'));
    expect(revoked('lost')).toBe(written);
    expect(kinds()).toEqual(written ? ['input.revoke', 'input.revoked'] : ['input.revoke']);
  });

  it('names no conversation when there never was one, and keeps the create request that arrives late from making it', async () => {
    const params = {
      message: 'Late', permissionMode: 'standard' as const, model: { providerId: 'p', modelId: 'm' }, workspace: { kind: 'empty' as const }, origin: { deviceId },
      conversationId: 'late', messageId: 'first', attachmentsDigest: sha256(attachmentsDigestSource([])), clientRequestId: requestOf('first'),
    };
    expect(await revoke('first', 'ifNotCommitted', { conversationId: 'late', sourceKind: 'create' })).toMatchObject(answer('neverReceived', 'none'));
    await expect(client.call('tasks.create', params)).rejects.toMatchObject(refusal(RpcErrorCode.createAbandoned));
    expect(f.store.db.prepare("SELECT 1 FROM conversations WHERE id='late'").get()).toBeUndefined();
  });

  it('refuses a message another request or another computer brought', async () => {
    hold1('one');
    expect(await revoke('one', 'always', { sourceRequestId: newRequestId() })).toMatchObject({ outcome: 'refused', refusalCode: RpcErrorCode.notYours });
    hold1('two', { broughtBy: { deviceId: 'other', requestId: requestOf('two'), kind: 'send' } });
    expect(await revoke('two', 'always')).toMatchObject({ outcome: 'refused', refusalCode: RpcErrorCode.notYours });
    // The request was carried out, with another message.
    await send('three');
    expect(await revoke('four', 'always', { sourceRequestId: requestOf('three') })).toMatchObject({ outcome: 'refused', refusalCode: RpcErrorCode.notYours });
    expect(f.store.db.prepare('SELECT count(*) AS n FROM revocations').get()).toEqual({ n: 0 });
  });

  it.each([
    ['queued', () => { waiting('first', true); hold1('one'); }],
    ['waiting', () => waiting('one', false)],
    ['ended without running', () => { waiting('one', false); f.store.db.exec("UPDATE inputs SET state='ended', body=NULL"); }],
  ])('takes back a message that is %s', async (_name, prepare) => {
    prepare();
    recordMessageFiles(f.store, ID, 'one', null);
    expect(await revoke('one')).toMatchObject(answer('withdrawn', 'kept'));
    expect(stateOf('one')).toBe('ended');
    expect(revoked('one')).toBe(true);
    expect(f.store.db.prepare('SELECT 1 FROM attachment_messages').get()).toBeUndefined();
    // Said again under another request, it has the same conclusion and writes no second revocation.
    expect(await revoke('one', 'always')).toMatchObject(answer('withdrawn', 'kept'));
    expect(kinds()).toEqual(['input.revoke', 'input.revoked', 'input.revoke']);
  });

  it('takes back a message whose run is getting ready, and starts the next one', async () => {
    const opening = Promise.withResolvers<never>();
    const create = vi.spyOn(LocalEnvDriver.prototype, 'create').mockReturnValueOnce(opening.promise);
    await send('one');
    await vi.waitFor(() => expect(stateOf('one')).toBe('preparing'));
    await send('two');
    expect(await revoke('one')).toMatchObject(answer('withdrawn', 'kept'));
    opening.reject(new Error('The environment is not needed any more'));
    await advance();
    await vi.waitFor(() => expect(stateOf('two')).toBe('running'));
    expect(stateOf('one')).toBe('ended');
    expect(row('one')).toMatchObject({ fact: 'never' });
    create.mockRestore();
  });

  it('leaves a message a worker has, unless it is to go in any case', async () => {
    await send('one');
    await advance();
    expect(await revoke('one')).toMatchObject(answer('committed', 'kept'));
    expect(revoked('one')).toBe(false);
    expect(stateOf('one')).toBe('running');
    expect(await revoke('one', 'always')).toMatchObject(answer('committed', 'kept'));
    expect(revoked('one')).toBe(true);
    expect(f.service.currentRun(ID)?.stop_at_step_boundary).toBe(1);
    f.workers[0].exit.resolve(0);
    await advance();
    expect(f.service.activeRun(ID)).toBeUndefined();
  });

  it('ends a message that waits and may have run only when it is to go in any case', async () => {
    waiting('one', true);
    expect(await revoke('one')).toMatchObject(answer('committed', 'kept'));
    expect(stateOf('one')).toBe('waiting');
    expect(await revoke('one', 'always')).toMatchObject(answer('committed', 'kept'));
    expect(stateOf('one')).toBe('ended');
    expect(hold()).toBe('none');
  });

  it('removes a task with its first message while nothing else was asked of it', async () => {
    const create = (conversationId: string, messageId: string) => client.call('tasks.create', {
      message: 'Prepare', permissionMode: 'standard', model: { providerId: 'p', modelId: 'm' }, workspace: { kind: 'empty' }, origin: { deviceId },
      conversationId, messageId, attachmentsDigest: sha256(attachmentsDigestSource([])), clientRequestId: requestOf(messageId),
    });
    const place = (id: string) => f.store.db.prepare('SELECT deleted_at IS NOT NULL AS deleted FROM conversations WHERE id=?').get(id);
    await create('alone', 'alone-1');
    await advance();
    const request = newRequestId();
    const taken = { conversationId: 'alone', sourceKind: 'create' as const, clientRequestId: request };
    expect(await revoke('alone-1', 'always', taken)).toMatchObject({ ...answer('committed', 'removed'), now: { deleted: true, writer: 'none' } });
    expect(place('alone')).toEqual({ deleted: 1 });
    expect(await revoke('alone-1', 'always', taken)).toMatchObject({ input: 'committed', conversation: 'removed', replayed: true });
    expect(await revoke('alone-1', 'always', { ...taken, clientRequestId: newRequestId() })).toMatchObject(answer('committed', 'removed'));

    await create('used', 'used-1');
    await client.call('tasks.stop', { conversationId: 'used', seen: null, clientRequestId: newRequestId() });
    expect(await revoke('used-1', 'always', { conversationId: 'used', sourceKind: 'create' })).toMatchObject({ conversation: 'kept' });
    expect(place('used')).toEqual({ deleted: 0 });
  });
});

describe('tasks.continue', () => {
  const goOn = (goalId?: string, clientRequestId = newRequestId()) => client.call('tasks.continue', { conversationId: ID, ...(goalId && { goalId }), clientRequestId });

  it('queues what never ran again in its place, and keeps what may have run waiting', async () => {
    waiting('one', false);
    waiting('two', true);
    hold1('three');
    f.store.db.prepare("UPDATE conversation_heads SET hold='user' WHERE conversation_id=?").run(ID);
    expect(await goOn()).toMatchObject({ outcome: 'accepted', replayed: false, now: { hold: 'none' } });
    await advance();
    expect(['one', 'two', 'three'].map(id => stateOf(id))).toEqual(['running', 'waiting', 'queued']);
  });

  it('goes on with the paused goal the person saw, and tells of another one', async () => {
    setGoal();
    f.service.goals.pauseGoal(ID, 'goal-1', () => {});
    const request = newRequestId();
    expect(await goOn('goal-0', request)).toMatchObject({ outcome: 'goalChanged', goal: { state: { id: 'goal-1', phase: 'paused' } } });
    expect(await goOn(undefined, request)).toMatchObject({ outcome: 'goalChanged' });
    expect(kinds()).toEqual([]);
    expect(await goOn('goal-1', request)).toMatchObject({ outcome: 'accepted' });
    expect(readConversationGoal(f.store, ID)).toMatchObject({ state: { phase: 'active' }, activation: { armed: true } });
    await advance();
    expect(f.service.activeRun(ID)?.source).toBe('goal');
  });

  it.each(['continue', 'inputs.decide', 'goals.set'] as const)('takes the settings of a new task for a conversation a computer gave back without any (%s)', async (kind) => {
    f.store.db.prepare('UPDATE conversations SET permission_mode=NULL, model=NULL WHERE id=?').run(ID);
    waiting('one', false);
    if (kind === 'continue') await goOn();
    else if (kind === 'inputs.decide') await decide('one', 'never', 'send');
    else {
      await client.call('goals.set', {
        conversationId: ID, objective: 'Audit reports', record: recordFor('Audit reports', { messageId: 'set', goalId: 'goal-1' }), clientRequestId: newRequestId(),
      });
    }
    expect(f.store.db.prepare('SELECT permission_mode, model FROM conversations WHERE id=?').get(ID))
      .toEqual({ permission_mode: 'smart', model: '{"providerId":"p","modelId":"m"}' });
    await advance();
    expect(f.workers).toHaveLength(1);
  });

  it('is asked again later while the conversation moves with nothing that waits for it', async () => {
    await moveReady();
    await expect(goOn()).rejects.toMatchObject(refusal(RpcErrorCode.conversationBusy));
    expect(unfinishedMove(f.store, ID)).toBeDefined();
  });
});

describe('tasks.retryNow', () => {
  it('ends the wait of the message the person saw, once', async () => {
    const failure = vi.spyOn(LocalEnvDriver.prototype, 'create').mockRejectedValueOnce(Object.assign(new Error('Docker is restarting'), { temporary: true }));
    hold1('one');
    f.store.db.prepare("UPDATE inputs SET prep_attempt=1, prep_retry_at=?, prep_reason='startFailed' WHERE message_id='one'").run(NOW + 60_000);
    const retry = (attempt: number, clientRequestId = newRequestId()) => client.call('tasks.retryNow', { conversationId: ID, messageId: 'one', attempt, clientRequestId });
    // No run waits with it, so there is no wait to end.
    expect(await retry(1)).toMatchObject({ retried: false, preparation: { message: { messageId: 'one', attempt: 1, retryAt: NOW + 60_000 } } });
    expect(await retry(2)).toMatchObject({ retried: false });
    failure.mockRestore();
  });

  it('ends the wait of the goal before its round, and leaves a later wait alone', async () => {
    const goal = setGoal();
    const activation = readConversationGoal(f.store, ID)!.activation!;
    f.service.goals.activations.set(ID, { ...activation, retriesUsed: 1, retry: { attempt: 1, at: f.store.now() + 60_000 } });
    const retry = (attempt: number, clientRequestId = newRequestId()) => client.call('tasks.retryNow', { conversationId: ID, goalId: 'goal-1', round: goal.roundsStarted, attempt, clientRequestId });
    expect(await retry(2)).toMatchObject({ retried: false, preparation: { goal: { goalId: 'goal-1', attempt: 1 } } });
    const request = newRequestId();
    expect(await retry(1, request)).toMatchObject({ retried: true, replayed: false });
    await advance();
    expect(f.service.activeRun(ID)?.source).toBe('goal');
    expect(await retry(1, request)).toMatchObject({ retried: true, replayed: true, preparation: {} });
    expect(f.workers).toHaveLength(1);
  });
});

describe('inputs.received', () => {
  const received = (records: InputRecord[], endedIds: string[], handoffId = 'move-1') =>
    client.call('inputs.received', { conversationId: ID, handoffId, records, endedIds });
  beforeEach(() => {
    hold1('one');
    waiting('two', true);
    handInputs(f.store, ID, deviceId, 'move-1', new Set());
    f.store.db.prepare(`UPDATE conversations SET location='device', device_id=? WHERE id=?`).run(deviceId, ID);
  });
  const known = (messageId: string, more: Partial<InputRecord> = {}) => recordFor(`Words of ${messageId}`, { messageId, body: { content: `Words of ${messageId}`, timestamp: 1 }, ...more });

  it('takes what the computer says about the messages it was given, also when it says more later', async () => {
    const raised = () => Number(f.store.db.prepare('SELECT content_revision AS n FROM conversations WHERE id=?').get(ID)!.n);
    const before = raised();
    expect(await received([known('one'), known('two', { fact: 'mayHaveRun', ranIn: ID })], [])).toMatchObject({ accepted: true, now: { writer: 'caller' } });
    expect(raised()).toBeGreaterThan(before);
    expect(row('one')).toMatchObject({ state: 'handed', received_at: f.store.now(), body: null });
    expect(await received([known('one', { fact: 'finished', ranIn: 'local-copy' })], ['one', 'two'])).toMatchObject({ accepted: true });
    expect(row('one')).toMatchObject({ state: 'ended', fact: 'finished', ran_in: 'local-copy' });
    expect(row('two')).toMatchObject({ state: 'ended', fact: 'mayHaveRun', ran_in: ID });
    // What it knows less than the server changes nothing.
    expect(await received([known('one')], ['one'])).toMatchObject({ accepted: true });
    expect(row('one')).toMatchObject({ fact: 'finished' });
  });

  it.each([
    ['a message it was not given', 'notHanded', () => received([known('one'), known('three')], [])],
    ['another move', 'notHanded', () => received([known('one')], [], 'move-2')],
    ['other words', 'recordMismatch', () => received([known('two', { fact: 'mayHaveRun', ranIn: ID }), known('one', { digest: sha256('other'), body: undefined })], [])],
  ])('takes nothing of a report about %s', async (_name, reason, report) => {
    expect(await report()).toMatchObject({ accepted: false, reason });
    expect(f.store.db.prepare('SELECT count(*) AS n FROM inputs WHERE received_at IS NOT NULL').get()).toEqual({ n: 0 });
  });
});

describe('inputs.attachments.get', () => {
  /** The files of a message in the task's folder, as an upload leaves them. */
  function files(messageId: string | null, contents: Record<string, Buffer>): InputAttachment[] {
    const folder = join(workspaceDirectory(f.store.dataDir, 'empty', ID), '.abu-attachments', ...(messageId ? [messageId] : []));
    mkdirSync(folder, { recursive: true });
    return Object.entries(contents).map(([name, data]) => {
      writeFileSync(join(folder, name), data);
      return { name, size: data.length, sha256: sha256(data) };
    });
  }
  const get = (messageId: string, offset = 0, handoffId = '') => client.call('inputs.attachments.get', { conversationId: ID, handoffId, messageId, offset });
  const text = (data: string) => Buffer.from(data, 'base64').toString();

  it('gives the files in one answer, empty ones included', async () => {
    waiting('one', true, { attachments: files('one', { 'a.txt': Buffer.from('first'), 'b.txt': Buffer.alloc(0), 'c.txt': Buffer.from('last'), 'd.txt': Buffer.alloc(0) }) });
    const answer = await get('one');
    expect(answer.files.map(file => [file.name, file.offset, text(file.data)])).toEqual([['a.txt', 0, 'first'], ['b.txt', 0, ''], ['c.txt', 0, 'last'], ['d.txt', 0, '']]);
    expect(answer.nextOffset).toBeNull();
    await expect(get('one', 9)).rejects.toMatchObject(refusal(RpcErrorCode.invalidParams));
  });

  it('gives large files in parts that follow each other', async () => {
    const big = Buffer.alloc(INPUT_CHUNK_BYTES + 3, 'x');
    waiting('one', true, { attachments: files('one', { 'a.txt': Buffer.from('ab'), 'b.bin': big, 'c.txt': Buffer.from('c') }) });
    const first = await get('one');
    expect(first.files.map(({ name, offset, data }) => [name, offset, Buffer.from(data, 'base64').length])).toEqual([['a.txt', 0, 2], ['b.bin', 0, INPUT_CHUNK_BYTES - 2]]);
    expect(first.nextOffset).toBe(INPUT_CHUNK_BYTES);
    const second = await get('one', first.nextOffset!);
    expect(second.files.map(({ name, offset, data }) => [name, offset, text(data)])).toEqual([['b.bin', INPUT_CHUNK_BYTES - 2, 'xxxxx'], ['c.txt', 0, 'c']]);
    expect(second.nextOffset).toBeNull();
  });

  it('reads the files of the message it was made from, and those of the first message beside the folder', async () => {
    const attachments = files('one', { 'a.txt': Buffer.from('of one') });
    waiting('one', true, { attachments });
    await decide('one', 'mayHaveRun', 'send', 'again');
    expect((await get('again')).files.map(file => text(file.data))).toEqual(['of one']);
    hold1('first', { attachments: files(null, { 'plan.txt': Buffer.from('the plan') }) });
    expect((await get('first')).files.map(file => text(file.data))).toEqual(['the plan']);
  });

  it('gives a message that left to the computer that got it, and to no one else', async () => {
    waiting('one', true, { attachments: files('one', { 'a.txt': Buffer.from('mine') }) });
    handInputs(f.store, ID, deviceId, 'move-1', new Set());
    f.store.db.prepare(`UPDATE conversations SET location='device', device_id=? WHERE id=?`).run(deviceId, ID);
    expect((await get('one', 0, 'move-1')).files.map(file => text(file.data))).toEqual(['mine']);
    for (const handoffId of ['', 'move-2']) await expect(get('one', 0, handoffId)).rejects.toMatchObject(refusal(RpcErrorCode.notFound));
    const other = await openFileSession(f.store, { router: f.router, events: f.events, registry: f.registry, name: 'Other' });
    try {
      await expect(other.client.call('inputs.attachments.get', { conversationId: ID, handoffId: 'move-1', messageId: 'one', offset: 0 }))
        .rejects.toMatchObject(refusal(RpcErrorCode.notFound));
    } finally { await other.close(); }
  });

  it('reads and takes no name that leads out of the folder of the message', async () => {
    files('one', {});
    writeFileSync(join(workspaceDirectory(f.store.dataDir, 'empty', ID), 'outside.txt'), 'outside');
    const outside = { name: '../../outside.txt', size: 7, sha256: sha256('outside') };
    waiting('one', true, { attachments: [outside] });
    await expect(get('one')).rejects.toMatchObject(refusal(RpcErrorCode.invalidParams));
    expect(inputRecord.safeParse(recordFor('Words', {}, [{ ...outside, name: 'outside.txt' }])).success).toBe(true);
    for (const name of [outside.name, 'folder/outside.txt', '..', '.', '/outside.txt', 'out\u0000side.txt']) {
      expect(inputRecord.safeParse(recordFor('Words', {}, [{ ...outside, name }])).success).toBe(false);
    }
  });

  it('refuses a file that is gone or has another size', async () => {
    const attachments = files('one', { 'a.txt': Buffer.from('first') });
    waiting('one', true, { attachments: [{ ...attachments[0], size: 9 }] });
    await expect(get('one')).rejects.toMatchObject(refusal(RpcErrorCode.notFound));
    waiting('two', true, { attachments });
    await expect(get('two')).rejects.toMatchObject(refusal(RpcErrorCode.notFound));
  });
});

describe('conversations.snapshot', () => {
  const chunk = (params: { offset: 0 } | { snapshotId: string; offset: number }) =>
    client.call('conversations.snapshot', { conversationId: ID, ...params } as Parameters<typeof client.call<'conversations.snapshot'>>[1]);

  it('gives the files, every message and what the conversation waits for, as they are together', async () => {
    savedMessages('zero');
    waiting('one', true);
    hold1('two');
    setGoal();
    f.service.goals.pauseGoal(ID, 'goal-1', () => {});
    const { data, nextOffset, now } = await chunk({ offset: 0 });
    expect(nextOffset).toBeNull();
    const snapshot = conversationSnapshot.parse(JSON.parse(Buffer.from(data, 'base64').toString()));
    expect(snapshot).toMatchObject({
      now, hold: 'undecided', goal: { goalId: 'goal-1', phase: 'paused' }, preparation: {},
      records: [{ messageId: 'one', fact: 'mayHaveRun', body: { content: 'Words of one' } }, { messageId: 'two', fact: 'never' }],
      positions: [{ messageId: 'one', state: 'waiting', mine: true, requestId: requestOf('one') }, { messageId: 'two', state: 'queued', mine: true }],
    });
    expect(snapshot.version).toEqual({ seq: now.seq, contentRevision: now.contentRevision });
    expect(snapshot.files['messages.jsonl']).toContain('Words of zero');
    expect(snapshot.files['messages.jsonl']).not.toContain('Words of one');
    expect(snapshot).not.toHaveProperty('run');
    expect(snapshot).not.toHaveProperty('move');
  });

  it('names the message that runs and the move that has not ended', async () => {
    const read = async () => conversationSnapshot.parse(JSON.parse(Buffer.from((await chunk({ offset: 0 })).data, 'base64').toString()));
    const requestId = await moveReady();
    expect((await read()).move).toEqual({ requestId, state: 'ready', mine: true });
    await client.call('handoff.toDevice.revoke', { conversationId: ID, targetRequestId: requestId, clientRequestId: newRequestId() });
    await send('one');
    await advance();
    expect(await read()).toMatchObject({ run: 'one', positions: [{ messageId: 'one', state: 'running' }] });
  });

  it('stays the same over its chunks, and is kept for one reading', async () => {
    savedMessages('zero');
    writeFileSync(join(f.store.dataDir, 'conversations', ID, 'messages.jsonl'),
      JSON.stringify({ id: 'zero', role: 'user', content: 'y'.repeat(INPUT_CHUNK_BYTES), timestamp: 1 }) + '\n');
    const first = await chunk({ offset: 0 });
    expect(first.nextOffset).toBe(INPUT_CHUNK_BYTES);
    await expect(chunk({ snapshotId: first.snapshotId, offset: 5 })).rejects.toMatchObject(refusal(RpcErrorCode.invalidParams));
    waiting('one', false);
    const second = await chunk({ snapshotId: first.snapshotId, offset: first.nextOffset! });
    expect(second.nextOffset).toBeNull();
    const parsed = conversationSnapshot.parse(JSON.parse(Buffer.concat([first, second].map(({ data }) => Buffer.from(data, 'base64'))).toString()));
    expect(parsed.records).toEqual([]);
    expect(second.now.hold).toBe('user');
    await expect(chunk({ snapshotId: first.snapshotId, offset: first.nextOffset! })).rejects.toMatchObject(refusal(RpcErrorCode.snapshotExpired));
  });

  it('is gone after 5 minutes without a request', async () => {
    writeFileSync(join(f.store.dataDir, 'conversations', ID, 'messages.jsonl'),
      JSON.stringify({ id: 'zero', role: 'user', content: 'y'.repeat(2 * INPUT_CHUNK_BYTES), timestamp: 1 }) + '\n');
    const first = await chunk({ offset: 0 });
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
    const second = await chunk({ snapshotId: first.snapshotId, offset: INPUT_CHUNK_BYTES });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await expect(chunk({ snapshotId: first.snapshotId, offset: second.nextOffset! })).rejects.toMatchObject(refusal(RpcErrorCode.snapshotExpired));
  });

  it('is asked for again while a run writes, and says that a conversation is deleted', async () => {
    await send('one');
    f.store.db.prepare('UPDATE conversation_heads SET writing_run_id=(SELECT id FROM runs LIMIT 1) WHERE conversation_id=?').run(ID);
    await expect(chunk({ offset: 0 })).rejects.toMatchObject(refusal(RpcErrorCode.conversationBusy));
    f.store.db.prepare('UPDATE conversation_heads SET writing_run_id=NULL WHERE conversation_id=?').run(ID);
    await client.call('conversations.delete', { id: ID, expectNow: true, clientRequestId: newRequestId() });
    await expect(chunk({ offset: 0 })).rejects.toMatchObject(refusal(RpcErrorCode.notFound));
  });
});

it('starts the messages in their order after 「继续发送」', async () => {
  waiting('one', false);
  hold1('two');
  await client.call('tasks.continue', { conversationId: ID, clientRequestId: newRequestId() });
  await advance();
  expect(openInputs(f.store, ID).map(input => [input.message_id, input.state])).toEqual([['one', 'running'], ['two', 'queued']]);
  expect(inputText(row('one')!)).toBe('Words of one');
});
