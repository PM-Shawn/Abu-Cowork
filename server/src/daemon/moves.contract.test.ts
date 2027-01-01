import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handoffPayload, RpcErrorCode, type MoveEndedBy } from '@abu/protocol';
import { resetGoalDriverForTest } from '@/core/goal/goalDriver';
import { markTemporary } from '../env/temporaryErrors';
import { MethodRouter } from '../link/session';
import { newRequestId } from '../testing/linkFixture';
import { readConversationGoal } from './goals';
import { registerHandoffMethods } from './handoff';
import { addInput, findInput, holdAfter, holdOf, openInputs, type NewInput } from './inputs';
import { unfinishedMove } from './moves';
import { conversationDirectory } from './runState';
import { ID, openConversation } from './testing/conversationFixture';
import { mayHaveRun, versionOf } from './testing/conversationMoves';
import { openFileSession, type FileSession } from './testing/fileServer';
import { LocalEnvDriver } from './testing/localEnvDriver';
import { sendParams, stopParams } from './testing/requests';
import { createTasks } from './workspaces';

// The move of a conversation to a computer, through real sessions and the real run service: what it
// takes along, and that every question about it has the one answer its end recorded.

const NOW = 1_796_860_800_000;
const DAY = 24 * 60 * 60_000;

let f: Awaited<ReturnType<typeof openConversation>>;
let office: FileSession;
let client: FileSession['client'];
let deviceId: string;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(NOW);
  resetGoalDriverForTest();
  f = await openConversation();
  client = f.desk.client;
  deviceId = f.desk.device.deviceId;
  office = await openFileSession(f.store, { router: f.router, events: f.events, registry: f.registry, name: 'Office' });
});
afterEach(async () => {
  await office.close();
  await f.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const revision = async () => (await client.call('conversations.list', {})).items.find(({ id }) => id === ID)!.locationRevision ?? 0;
const kinds = () => f.store.db.prepare('SELECT kind FROM commands WHERE conversation_id=? ORDER BY seq').all(ID).map(({ kind }) => kind);
const place = (messageId: string) => {
  const { state, position, fact, prep_attempt, prep_retry_at, prep_reason } = findInput(f.store, ID, messageId)!;
  return { state, position, fact, prep_attempt, prep_retry_at, prep_reason };
};
const stateOf = (messageId: string) => findInput(f.store, ID, messageId)?.state;

function hold1(messageId: string, more: Partial<NewInput> = {}) {
  addInput(f.store, ID, {
    messageId, source: 'user', hidden: false, content: `Words of ${messageId}`, timestamp: 1, broughtBy: { deviceId, requestId: newRequestId(), kind: 'send' }, ...more,
  });
}

/** The request with which the other computer sent the message `never`. */
const SENT_NEVER = newRequestId();

/** Two messages behind a queue on hold: one that never ran, one that may have run. */
function twoWaiting() {
  hold1('never', { broughtBy: { deviceId: office.device.deviceId, requestId: SENT_NEVER, kind: 'send' } });
  hold1('uncertain');
  mayHaveRun(f.store, ID, 'uncertain');
  f.store.db.prepare('INSERT OR IGNORE INTO conversation_heads(conversation_id, seq) VALUES(?, 0)').run(ID);
  holdAfter(f.store, ID, 'stop');
}

/** The run of the message `messageId` waits for the answer to a question. */
function runWaitsFor(messageId: string) {
  f.store.db.prepare("INSERT INTO runs(id,conversation_id,source,state,waiting_for,started_at,input_id) VALUES('run',?,'user','waiting','question',1,?)").run(ID, messageId);
  f.store.db.prepare("UPDATE inputs SET state='running', fact='mayHaveRun', ran_in=?, run_id='run' WHERE message_id=?").run(ID, messageId);
  f.store.db.prepare("INSERT INTO questions(id,run_id,conversation_id,tool_use_id,prompt,revision,state,created_at) VALUES('q','run',?,'ask',?,0,'pending',1)")
    .run(ID, JSON.stringify({ payload: { questions: [{ header: 'Report', question: 'Where should it go?' }] } }));
}

const ask = (requestId = newRequestId(), locationRevision = 0) =>
  client.call('handoff.toDevice.request', { conversationId: ID, deviceId, locationRevision, clientRequestId: requestId }).then(() => requestId);
async function moveReady(locationRevision = 0): Promise<string> {
  const requestId = await ask(newRequestId(), locationRevision);
  await vi.waitFor(() => expect(unfinishedMove(f.store, ID)?.state).toBe('ready'));
  return requestId;
}
const stage = (requestId: string, session = client) => session.call('commands.result', { requestId, conversationId: ID });
const complete = (requestId: string, packageVersion: number, clientRequestId = newRequestId()) =>
  client.call('handoff.toDevice.complete', { conversationId: ID, requestId, packageVersion, clientRequestId });
const revoke = (targetRequestId: string, clientRequestId = newRequestId()) =>
  client.call('handoff.toDevice.revoke', { conversationId: ID, targetRequestId, clientRequestId });

async function readPackage(requestId: string) {
  const chunks: Buffer[] = [];
  let offset: number | null = 0;
  let answer;
  do {
    answer = await client.call('handoff.pending.read', { conversationId: ID, requestId, offset });
    chunks.push(Buffer.from(answer.data, 'base64'));
    offset = answer.nextOffset;
  } while (offset !== null);
  const bytes = Buffer.concat(chunks);
  return { bytes, payload: handoffPayload.parse(JSON.parse(bytes.toString('utf8'))), packageVersion: answer.packageVersion };
}

/** Runs `work` and returns the moves the requesting computer is told of. */
async function toldOf(work: () => Promise<unknown>): Promise<string[]> {
  const told: string[] = [];
  await client.subscribe(null, event => {
    // The end is on record by the time the computer hears of it.
    if (event.type === 'handoff.pendingChanged' && !unfinishedMove(f.store, ID)) told.push((event.payload as { requestId: string }).requestId);
  });
  await work();
  await vi.waitFor(() => expect(told).not.toEqual([]));
  return told;
}

/** No worker gets ready: the conversation's next run stays before its start. */
function heldEnvironment() {
  const opening = Promise.withResolvers<void>();
  const create = LocalEnvDriver.prototype.create;
  vi.spyOn(LocalEnvDriver.prototype, 'create').mockImplementationOnce(async function (this: LocalEnvDriver, ...args) {
    await opening.promise;
    return create.apply(this, args);
  });
  return opening;
}

describe('the package of a move', () => {
  it('lists the messages with their places, and offers them until the move ends', async () => {
    twoWaiting();
    const before = [place('never'), place('uncertain')];
    const requestId = await moveReady();
    const { payload, packageVersion } = await readPackage(requestId);
    expect(payload).toMatchObject({
      handoffId: requestId, packageVersion, package: {
        inputs: {
          hold: 'user',
          records: [{ messageId: 'never', fact: 'never', body: { content: 'Words of never' } }, { messageId: 'uncertain', fact: 'mayHaveRun' }],
          positions: [{ messageId: 'never', state: 'queued', position: before[0].position }, { messageId: 'uncertain', state: 'waiting', position: before[1].position }],
        },
      },
    });
    expect([stateOf('never'), stateOf('uncertain')]).toEqual(['offered', 'offered']);
    expect(await stage(requestId)).toMatchObject({ outcome: 'accepted', result: { move: 'ready', packageVersion } });

    expect(await revoke(requestId)).toMatchObject({ target: 'accepted', move: 'cancelled' });
    expect([place('never'), place('uncertain')]).toEqual(before);
    expect(holdOf(f.store, ID)).toBe('user');
  });

  it('keeps its bytes once it is ready', async () => {
    twoWaiting();
    const requestId = await moveReady();
    const first = await readPackage(requestId);
    // The conversation gets a new title and another computer looks at it.
    f.store.db.prepare("UPDATE conversations SET title='Renamed' WHERE id=?").run(ID);
    await office.client.call('conversations.snapshot', { conversationId: ID, offset: 0 });
    await f.advance(60_000);
    const second = await readPackage(requestId);
    expect(second.bytes.equals(first.bytes)).toBe(true);
    expect(second.packageVersion).toBe(first.packageVersion);
  });

  it('gives the messages to the computer once, and answers the completion again', async () => {
    twoWaiting();
    const requestId = await moveReady();
    const { packageVersion } = await readPackage(requestId);
    const clientRequestId = newRequestId();
    expect(await complete(requestId, packageVersion, clientRequestId)).toMatchObject({ ok: true, move: 'completed', replayed: false, now: { writer: 'caller' } });
    expect(findInput(f.store, ID, 'never')).toMatchObject({ state: 'handed', holder: deviceId, handoff_id: requestId });
    expect(findInput(f.store, ID, 'uncertain')).toMatchObject({ state: 'handed', fact: 'mayHaveRun' });
    expect(holdOf(f.store, ID)).toBe('none');
    const recorded = kinds();
    expect(recorded.slice(-3)).toEqual(['moveBack.request', 'move.ready', 'moveBack.complete']);

    expect(await complete(requestId, packageVersion, clientRequestId)).toMatchObject({ ok: true, move: 'completed', replayed: true });
    expect(await complete(requestId, packageVersion)).toMatchObject({ ok: true, move: 'completed' });
    expect(await stage(requestId)).toMatchObject({ result: { move: 'completed' }, now: { writer: 'caller' } });
    expect(await revoke(requestId)).toMatchObject({ target: 'accepted', move: 'completed' });
    expect(kinds()).toEqual([...recorded, 'moveBack.revoke']);
  });

  it('completes only the package it has, and records nothing for another one', async () => {
    twoWaiting();
    const requestId = await moveReady();
    const { packageVersion } = await readPackage(requestId);
    const before = kinds();
    expect(await complete(requestId, packageVersion + 1)).toMatchObject({ state: 'ready', packageVersion, replayed: false, now: { writer: 'cloud' } });
    expect(await complete('another-request', packageVersion)).toMatchObject({ state: 'refused' });
    expect(kinds()).toEqual(before);
    expect(stateOf('never')).toBe('offered');
  });

  it('pauses a goal whose message goes along unrun, and leaves it so once the person dropped the message there', async () => {
    const set = f.service.goals.setGoal(ID, { objective: 'Audit reports', goalId: 'goal-1' });
    expect(set.ok).toBe(true);
    hold1('instruction', { goalId: 'goal-1' });
    f.store.db.prepare('INSERT OR IGNORE INTO conversation_heads(conversation_id, seq) VALUES(?, 0)').run(ID);
    holdAfter(f.store, ID, 'stop');
    const requestId = await moveReady();
    const { packageVersion, payload } = await readPackage(requestId);
    await complete(requestId, packageVersion);
    const paused = { state: { id: 'goal-1', phase: 'paused' }, activation: null };
    expect(readConversationGoal(f.store, ID)).toMatchObject(paused);
    expect(stateOf('instruction')).toBe('handed');
    // The computer names the move by the id it asked with.
    expect(await client.call('inputs.received', {
      conversationId: ID, handoffId: payload.handoffId!, records: payload.package.inputs!.records, endedIds: ['instruction'],
    })).toMatchObject({ accepted: true });
    expect(stateOf('instruction')).toBe('ended');
    expect(readConversationGoal(f.store, ID)).toMatchObject(paused);
  });

  it('says that a turn is unfinished when the conversation holds its message already', async () => {
    hold1('asked');
    runWaitsFor('asked');
    writeFileSync(join(conversationDirectory(f.store.dataDir, ID), 'messages.jsonl'),
      `${JSON.stringify({ id: 'asked', role: 'user', content: 'Words of asked', timestamp: 1, loopId: 'run', runState: 'running' })}\n`);
    const { package: moved } = (await readPackage(await moveReady())).payload;
    expect(moved.unfinishedTurn).toBe(true);
    expect(moved.inputs!.records).toEqual([]);
  });

  it('leaves a round of the goal to the goal, and says nothing of a conversation that rests', async () => {
    const resting = await moveReady();
    expect((await readPackage(resting)).payload.package).not.toHaveProperty('unfinishedTurn');
    await revoke(resting);
    f.service.goals.setGoal(ID, { objective: 'Audit reports', goalId: 'goal-1' });
    await client.call('tasks.stop', stopParams(f.service, ID));
    hold1('round', { goalId: 'goal-1', hidden: true });
    runWaitsFor('round');
    expect((await readPackage(await moveReady())).payload.package).not.toHaveProperty('unfinishedTurn');
  });

  it('takes a message along as never run when the move meets it before its worker starts', async () => {
    const opening = heldEnvironment();
    hold1('one');
    f.service.inputsChanged(ID);
    await vi.waitFor(() => expect(LocalEnvDriver.prototype.create).toHaveBeenCalled());
    const requestId = await ask();
    expect(await stage(requestId)).toMatchObject({ result: { move: 'preparing' } });
    expect(await complete(requestId, 1)).toMatchObject({ state: 'preparing' });
    opening.resolve();
    await vi.waitFor(() => expect(unfinishedMove(f.store, ID)?.state).toBe('ready'));
    expect((await readPackage(requestId)).payload.package.inputs).toMatchObject({
      hold: 'none', records: [{ messageId: 'one', fact: 'never' }], positions: [{ messageId: 'one', state: 'queued' }],
    });
    expect(f.workers).toHaveLength(0);
    await revoke(requestId);
    await vi.waitFor(() => expect(stateOf('one')).toBe('running'));
    expect(f.workers).toHaveLength(1);
  });
});

describe('the end of a move', () => {
  const other = () => office.client;
  /** A stop names the message whose run it ends, which the move holds. */
  const oneRunning = () => { hold1('asked'); runWaitsFor('asked'); };
  const ends: Record<MoveEndedBy, () => Promise<unknown>> = {
    messageDecided: () => other().call('inputs.decide', { conversationId: ID, messageId: 'uncertain', seenFact: 'mayHaveRun', decision: 'drop', clientRequestId: newRequestId() }),
    messageWithdrawn: () => other().call('inputs.revoke', {
      conversationId: ID, messageId: 'never', sourceKind: 'send', sourceRequestId: SENT_NEVER, mode: 'ifNotCommitted', clientRequestId: newRequestId(),
    }),
    stopped: () => other().call('tasks.stop', stopParams(f.service, ID)),
    continued: () => other().call('tasks.continue', { conversationId: ID, clientRequestId: newRequestId() }),
    deleted: () => other().call('conversations.delete', { id: ID, clientRequestId: newRequestId() }),
    reclaimed: () => {
      f.store.db.prepare("UPDATE conversations SET location_epoch='before-the-restore' WHERE id=?").run(ID);
      return other().call('handoff.reclaim', { conversationId: ID, version: versionOf(f.store, ID), clientRequestId: newRequestId() });
    },
    expired: async () => {
      await f.advance(DAY - 1);
      f.service.expireMoves();
      expect(unfinishedMove(f.store, ID)?.state).toBe('ready');
      await f.advance(1);
      f.service.expireMoves();
    },
  };

  it.each(Object.keys(ends) as MoveEndedBy[])('names its reason and device in every answer: %s', async endedBy => {
    twoWaiting();
    if (endedBy === 'stopped') oneRunning();
    const requestId = await moveReady();
    const { packageVersion } = await readPackage(requestId);
    // The computer that asked learns of the end by its event and then asks for the reason.
    expect(await toldOf(ends[endedBy])).toContain(requestId);
    const reason = { endedBy, ...(endedBy !== 'expired' && { byDevice: 'Office' }) };
    const { result } = await stage(requestId) as { result: unknown };
    expect(result).toEqual({ move: 'superseded', ...reason });
    const { now: _now, ...completion } = await complete(requestId, packageVersion) as Record<string, unknown>;
    expect(completion).toEqual({ state: 'superseded', ...reason, replayed: false });
    const { now: _then, ...revoked } = await revoke(requestId) as Record<string, unknown>;
    expect(revoked).toEqual({ target: 'accepted', move: 'superseded', ...reason, replayed: false });
    expect(kinds().filter(kind => kind === 'move.ended' || kind === 'moveBack.complete')).toEqual(['move.ended']);
    expect(openInputs(f.store, ID).filter(({ state }) => state === 'offered')).toEqual([]);
    expect((await client.call('conversations.list', {})).items.find(({ id }) => id === ID)?.move).toBeUndefined();
    await expect(client.call('handoff.pending.read', { conversationId: ID, requestId, offset: 0 })).rejects.toMatchObject({ code: RpcErrorCode.notFound });
  });

  it('names no device when the computer that asked ends it itself', async () => {
    oneRunning();
    const requestId = await moveReady();
    await client.call('tasks.stop', stopParams(f.service, ID));
    expect((await stage(requestId) as { result: unknown }).result).toEqual({ move: 'superseded', endedBy: 'stopped' });
  });

  it('is shown in the list to the computer that asked, until it ended', async () => {
    twoWaiting();
    const requestId = await moveReady();
    const listed = async (session: FileSession['client']) => (await session.call('conversations.list', {})).items.find(({ id }) => id === ID)?.move;
    expect(await listed(client)).toEqual({ requestId, state: 'ready' });
    expect(await listed(office.client)).toBeUndefined();
    await revoke(requestId);
    expect(await listed(client)).toBeUndefined();
  });

  it('shows the other computers the messages this one was given, until it confirms them', async () => {
    twoWaiting();
    const listed = async (session: FileSession['client']) => (await session.call('conversations.list', {})).items.find(({ id }) => id === ID)?.handedInputs;
    const requestId = await moveReady();
    expect(await listed(office.client)).toBeUndefined();
    const { packageVersion } = await readPackage(requestId);
    await complete(requestId, packageVersion);
    const { name } = f.store.db.prepare('SELECT name FROM devices WHERE id=?').get(deviceId)!;
    expect(await listed(office.client)).toEqual(['never', 'uncertain'].map(id => ({ id, text: `Words of ${id}`, timestamp: 1, deviceName: name })));
    expect(await listed(client)).toBeUndefined();

    const heard: string[] = [];
    await office.client.subscribe(null, event => { heard.push(event.type); });
    const received = () => client.call('inputs.received', { conversationId: ID, handoffId: requestId, records: [], endedIds: ['never', 'uncertain'] });
    expect(await received()).toMatchObject({ accepted: true });
    await vi.waitFor(() => { expect(heard.filter(type => type === 'conversation.mirrorChanged')).toHaveLength(1); });
    expect(await listed(office.client)).toBeUndefined();
    // Confirming once more changes nothing for the others.
    await received();
    await listed(office.client);
    expect(heard.filter(type => type === 'conversation.mirrorChanged')).toHaveLength(1);
  });

  it('leaves the conversation where it was, so the next move takes it', async () => {
    twoWaiting();
    await revoke(await moveReady());
    expect(await revision()).toBe(0);
    const requestId = await moveReady();
    const { packageVersion } = await readPackage(requestId);
    expect(await complete(requestId, packageVersion)).toMatchObject({ ok: true, move: 'completed' });
    expect(await revision()).toBe(1);
  });

  it('ends with the reason when the storage is full at the completion', async () => {
    twoWaiting();
    const before = [place('never'), place('uncertain')];
    const requestId = await moveReady();
    const { packageVersion } = await readPackage(requestId);
    f.store.db.function('fail_completion', () => { throw Object.assign(new Error('Storage full'), { code: 'ENOSPC' }); });
    f.store.db.exec("CREATE TEMP TRIGGER fail_completion BEFORE UPDATE OF location ON conversations WHEN NEW.location='device' BEGIN SELECT fail_completion(); END");
    const failed = { state: 'failed', moveCode: RpcErrorCode.diskFull, replayed: false, now: { writer: 'cloud' } };
    const clientRequestId = newRequestId();
    expect(await complete(requestId, packageVersion, clientRequestId)).toMatchObject(failed);
    f.store.db.exec('DROP TRIGGER fail_completion');
    expect(await complete(requestId, packageVersion, clientRequestId)).toMatchObject(failed);
    expect(await stage(requestId)).toMatchObject({ result: { move: 'failed', moveCode: RpcErrorCode.diskFull } });
    expect([place('never'), place('uncertain')]).toEqual([{ ...before[0] }, { ...before[1] }]);
    expect(holdOf(f.store, ID)).toBe('user');
  });

  it('is ended by a stop that names the run it holds, and by no other', async () => {
    hold1('asked');
    runWaitsFor('asked');
    const requestId = await moveReady();
    const { package: moved } = (await readPackage(requestId)).payload;
    expect(moved.inputs).toMatchObject({ positions: [{ messageId: 'asked', state: 'waiting' }] });
    expect(moved).not.toHaveProperty('unfinishedTurn');
    const stop = (seen: string | null) => office.client.call('tasks.stop', { conversationId: ID, seen, clientRequestId: newRequestId() });
    expect(await stop(null)).toMatchObject({ stopped: false });
    expect(await stop('another')).toMatchObject({ stopped: false });
    expect(await stage(requestId)).toMatchObject({ result: { move: 'ready' } });
    expect(await stop('asked')).toMatchObject({ stopped: true });
    expect(await stage(requestId)).toMatchObject({ result: { move: 'superseded', endedBy: 'stopped', byDevice: 'Office' } });
    expect(f.service.activeRun(ID)).toBeUndefined();
  });

  it('keeps a failed preparation readable for the computer while the conversation goes on', async () => {
    const reason = new Error('The folder could not be read');
    const router = new MethodRouter();
    registerHandoffMethods(router, f.store, () => f.service, f.events, async () => { throw reason; });
    const laptop = await openFileSession(f.store, { router, events: f.events, name: 'Laptop' });
    try {
      twoWaiting();
      const requestId = newRequestId();
      await laptop.client.call('handoff.toDevice.request', { conversationId: ID, deviceId: laptop.device.deviceId, locationRevision: 0, clientRequestId: requestId });
      await vi.waitFor(async () => expect(await laptop.client.call('handoff.pending', {})).toMatchObject({ items: [{ requestId, state: 'failed', message: reason.message }] }));
      expect(unfinishedMove(f.store, ID)).toBeUndefined();
      expect(await office.client.call('tasks.continue', { conversationId: ID, clientRequestId: newRequestId() })).toMatchObject({ outcome: 'accepted' });
      await vi.waitFor(() => expect(f.workers).toHaveLength(1));
      const failed = { move: 'failed', moveCode: RpcErrorCode.internalError };
      expect(await laptop.client.call('handoff.toDevice.revoke', { conversationId: ID, targetRequestId: requestId, clientRequestId: newRequestId() }))
        .toMatchObject({ target: 'accepted', ...failed });
    } finally { await laptop.close(); }
  });
});

it.each(['the same server', 'a server that started again'])('tries a message again at its time after a move that was cancelled, on %s', async server => {
  const restarting = new Error('Docker is restarting');
  markTemporary(restarting);
  vi.spyOn(LocalEnvDriver.prototype, 'create').mockRejectedValueOnce(restarting);
  hold1('one');
  f.service.inputsChanged(ID);
  await vi.waitFor(() => expect(place('one')).toMatchObject({ state: 'queued', prep_attempt: 1, prep_retry_at: NOW + 60_000 }));
  const before = place('one');
  const requestId = await moveReady();
  expect(place('one')).toEqual({ ...before, state: 'offered' });
  if (server !== 'the same server') f.service['forgetRetry'](ID);
  await f.advance(30_000);
  await revoke(requestId);
  // `vi.waitFor` moves the timers on by a little, too.
  await f.advance(25_000);
  expect(place('one')).toEqual(before);
  expect(f.workers).toHaveLength(0);
  await f.advance(5_000);
  await vi.waitFor(() => expect(stateOf('one')).toBe('running'));
});

describe('a move that is taken back', () => {
  it('keeps its own id and the original request id, and refuses the request that arrives late', async () => {
    const target = newRequestId(), own = newRequestId();
    expect(await revoke(target, own)).toMatchObject({ target: 'neverReceived', move: 'cancelled', replayed: false });
    expect(await revoke(target, own)).toMatchObject({ target: 'neverReceived', move: 'cancelled', replayed: true });
    expect(f.store.db.prepare("SELECT request_id, target_device_id, target_request_id FROM commands WHERE kind='moveBack.revoke'").all())
      .toEqual([{ request_id: own, target_device_id: deviceId, target_request_id: target }]);
    expect(await stage(target)).toMatchObject({ known: false, revoked: true });
    await expect(ask(target)).rejects.toMatchObject({ code: RpcErrorCode.createAbandoned });
    expect(unfinishedMove(f.store, ID)).toBeUndefined();
    // Another computer's request with the same id is another request.
    expect(await stage(target, office.client)).toMatchObject({ known: false, revoked: false });
  });

  it('tells the refusal of a request that was refused', async () => {
    const requestId = newRequestId();
    await expect(ask(requestId, 7)).rejects.toMatchObject({ code: RpcErrorCode.alreadyHandled });
    expect(await revoke(requestId)).toMatchObject({ target: 'refused', move: 'refused', moveCode: RpcErrorCode.alreadyHandled });
    expect(await complete(requestId, 1)).toMatchObject({ state: 'refused', moveCode: RpcErrorCode.alreadyHandled });
  });

  it('refuses an id that asked for something else', async () => {
    const requestId = newRequestId();
    await client.call('tasks.stop', { ...stopParams(f.service, ID), clientRequestId: requestId });
    await expect(revoke(requestId)).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
  });

  it('answers with the complete recorded outcome from the saved data alone, as a server that started again does', async () => {
    twoWaiting();
    const target = await moveReady(), own = newRequestId();
    await revoke(target, own);
    const restarted = createTasks(f.store, () => f.service);
    expect(restarted.commandResult(deviceId, own, ID)).toMatchObject({
      known: true, kind: 'moveBack.revoke', outcome: 'accepted', result: { target: 'accepted', move: 'cancelled' },
    });
    expect(restarted.commandResult(deviceId, target, ID)).toMatchObject({ known: true, outcome: 'accepted', result: { move: 'cancelled' } });
  });
});

describe('requests during a move', () => {
  const sendTo = (session: FileSession['client'], message: string) => session.call('tasks.send', sendParams(ID, message));

  it('lets a message in once the move has ended', async () => {
    twoWaiting();
    const requestId = await moveReady();
    await expect(sendTo(office.client, 'Hello')).rejects.toMatchObject({ code: RpcErrorCode.conversationBusy });
    await revoke(requestId);
    await expect(sendTo(office.client, 'Hello')).resolves.toMatchObject({ ok: true });
  });

  it('continues only a queue on hold that has something to run', async () => {
    hold1('uncertain');
    mayHaveRun(f.store, ID, 'uncertain');
    f.store.db.prepare('INSERT OR IGNORE INTO conversation_heads(conversation_id, seq) VALUES(?, 0)').run(ID);
    holdAfter(f.store, ID, 'failure');
    const requestId = await moveReady();
    await expect(client.call('tasks.continue', { conversationId: ID, clientRequestId: newRequestId() })).rejects.toMatchObject({ code: RpcErrorCode.conversationBusy });
    expect(await stage(requestId)).toMatchObject({ result: { move: 'ready' } });
  });

  it('keeps what the computer was given out of a change made on the server', async () => {
    const folder = join(f.store.dataDir, 'conversations', ID);
    mkdirSync(folder, { recursive: true });
    const line = JSON.stringify({ id: 'first', role: 'user', content: 'Prepare the report', timestamp: 1 }) + '\n';
    writeFileSync(join(folder, 'messages.jsonl'), line);
    const requestId = await moveReady();
    const { packageVersion, payload } = await readPackage(requestId);
    expect(payload.package.files['messages.jsonl']).toBe(line);
    await complete(requestId, packageVersion);
    expect(readFileSync(join(folder, 'messages.jsonl'), 'utf8')).toBe(line);
  });
});
