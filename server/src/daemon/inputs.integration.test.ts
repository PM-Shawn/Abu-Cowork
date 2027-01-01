import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { conversationSnapshot, inputDigestSource, type InputRecord } from '@abu/protocol';
import { resetGoalDriverForTest } from '@/core/goal/goalDriver';
import { projectLedger } from '@/core/session/ledgerReader';
import { buildWorker } from '../../../scripts/build-worker.mjs';
import { markTemporary } from '../env/temporaryErrors';
import { MethodRouter, SessionRegistry } from '../link/session';
import { newRequestId } from '../testing/linkFixture';
import { readConversationGoal } from './goals';
import { registerInputMethods } from './inputMethods';
import { findInput } from './inputs';
import { registerRunMethods } from './runs';
import { registerSnapshotMethod } from './snapshot';
import { openFileSession, type FileSession } from './testing/fileServer';
import { endedRun, heldAnswer, runOf, runsOf, script, startRunFixture, until, type RunFixture } from './testing/runFixture';
import * as workerProcess from './workerProcess';
import { createTasks, registerTaskMethods } from './workspaces';

// The requests about the messages of a conversation with real worker processes, a local task
// environment and a loopback model. The clock is fake: a wait ends only when a test advances it.

const scratch = path.join(process.cwd(), '.agent', 'input-run-tests');
const workerPath = path.join(scratch, 'worker.mjs');
const ID = 'notes';
/** How long a stopped worker has to exit before the daemon ends its process. */
const STOP_EXIT_MS = 10_000;
const opened: Array<{ fixture: RunFixture; desk: FileSession }> = [];

beforeAll(async () => {
  await fs.mkdir(scratch, { recursive: true });
  await buildWorker({ outfile: workerPath });
}, 60_000);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(new Date('2026-12-10T08:00:00Z'));
  resetGoalDriverForTest();
});

afterEach(async () => {
  for (const { fixture, desk } of opened.splice(0)) {
    await desk.close();
    await fixture.close();
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function open(answer: Parameters<typeof startRunFixture>[0]['answer']) {
  const fixture = await startRunFixture({ workerPath, scratch, answer });
  const router = new MethodRouter();
  const runs = () => fixture.service;
  registerRunMethods(router, runs);
  registerInputMethods(router, fixture.store, runs);
  registerSnapshotMethod(router, fixture.store, runs);
  registerTaskMethods(router, createTasks(fixture.store, runs));
  const desk = await openFileSession(fixture.store, { router, events: fixture.events, registry: new SessionRegistry() });
  opened.push({ fixture, desk });
  fixture.createConversation(ID);
  const { client } = desk;

  const record = (messageId: string, content: string, more: Partial<InputRecord> = {}): InputRecord => ({
    conversationId: ID, messageId, origin: [], source: 'user', hidden: false, fact: 'never', attachments: [],
    digest: createHash('sha256').update(inputDigestSource(content, [])).digest('hex'), body: { content, timestamp: 1 }, ...more,
  });
  return {
    fixture, client,
    send: (messageId: string, content: string) =>
      client.call('tasks.send', { conversationId: ID, message: content, record: record(messageId, content), clientRequestId: newRequestId() }),
    setGoal: (messageId: string, goalId: string, objective: string, replacesGoalId?: string) => client.call('goals.set', {
      conversationId: ID, objective, maxRounds: 2, record: record(messageId, objective, { goalId }), clientRequestId: newRequestId(), ...(replacesGoalId && { replacesGoalId }),
    }),
    stop: (seen: string | null) => client.call('tasks.stop', { conversationId: ID, seen, clientRequestId: newRequestId() }),
    decide: (messageId: string, decision: 'send' | 'return' | 'drop', newMessageId?: string) => client.call('inputs.decide', {
      conversationId: ID, messageId, seenFact: input(fixture, messageId)!.fact, decision, ...(newMessageId && { newMessageId }), clientRequestId: newRequestId(),
    }),
    snapshot: async () => {
      const { data } = await client.call('conversations.snapshot', { conversationId: ID, offset: 0 });
      return conversationSnapshot.parse(JSON.parse(Buffer.from(data, 'base64').toString()));
    },
  };
}

const input = (fixture: RunFixture, messageId: string) => findInput(fixture.store, ID, messageId);
/** The run of the message has ended, and the computers were told. */
const ended = (fixture: RunFixture, messageId: string) => () => input(fixture, messageId)?.state === 'ended'
  && endedRun(fixture.published, ID) === runOf(fixture, ID).id;
function savedUsers(fixture: RunFixture) {
  const file = path.join(fixture.store.dataDir, 'conversations', ID, 'messages.jsonl');
  const { messages } = projectLedger({ ledgerText: readFileSync(file, 'utf8') });
  return messages.filter(message => message.role === 'user').map(({ id, runState }) => [id, runState]);
}
const lastWords = (fixture: RunFixture) => fixture.model.calls.map(call => JSON.stringify(call.messages));

/** The next worker takes its message and is gone before it saves anything. */
function nextWorkerLeaves() {
  const spawn = workerProcess.spawnWorker;
  let left = false;
  vi.spyOn(workerProcess, 'spawnWorker').mockImplementation(launch => {
    const worker = spawn(launch);
    return { ...worker, request: async (method, params) => {
      if (method !== 'worker.start' || left) return worker.request(method, params);
      left = true;
      await worker.kill();
      return { ok: true };
    } };
  });
}

function away(): Error {
  const error = new Error('Docker is away');
  markTemporary(error);
  return error;
}

describe('messages of a computer that keeps their records', () => {
  it('answers them in order, and the snapshot follows each from the queue to its saved line', async () => {
    const held = heldAnswer();
    const { fixture, send, snapshot } = await open(script({ SECOND: ['Second done.'], FIRST: [() => held.promise] }));
    await send('one', 'FIRST');
    await until(fixture, () => fixture.model.calls.length === 1);
    expect(await snapshot()).toMatchObject({ run: 'one', positions: [{ messageId: 'one', state: 'running', mine: true }] });
    await send('two', 'SECOND');
    expect((await snapshot()).positions.map(({ messageId }) => messageId)).toEqual(['one', 'two']);
    held.release('First done.');
    await until(fixture, ended(fixture, 'two'));
    expect(savedUsers(fixture).map(([id]) => id)).toEqual(['one', 'two']);
    const after = await snapshot();
    expect(after).toMatchObject({ hold: 'none', positions: [{ messageId: 'one', state: 'ended' }, { messageId: 'two', state: 'ended' }], preparation: {} });
    expect(after.records.every(({ fact, body }) => fact === 'finished' && body === undefined)).toBe(true);
    expect(after).not.toHaveProperty('run');
    expect(after.files['messages.jsonl']).toContain('Second done.');
    expect(input(fixture, 'one')).toMatchObject({ fact: 'finished', body: null });
    expect(input(fixture, 'two')).toMatchObject({ fact: 'finished', body: null });
  }, 60_000);

  it('gives a message sent during a run to its next step, once', async () => {
    const held = heldAnswer();
    const { fixture, send, client } = await open(script({ FIRST: [() => held.promise, 'Both done.'] }));
    await send('one', 'FIRST');
    await until(fixture, () => fixture.model.calls.length === 1);
    await send('two', 'ALSO_THIS');
    held.release({ calls: [{ id: 'call-write', name: 'write_file', input: { path: 'note.txt', content: 'x' } }] });
    await until(fixture, ended(fixture, 'two'));
    expect(runsOf(fixture.store, ID).map(run => run.state)).toEqual(['finished']);
    expect(lastWords(fixture).map(text => text.includes('ALSO_THIS'))).toEqual([false, true]);
    expect(input(fixture, 'two')).toMatchObject({ fact: 'finished' });
    // It ran, so it is not sent again as one that never did.
    expect(await client.call('inputs.decide', { conversationId: ID, messageId: 'two', seenFact: 'finished', decision: 'drop', clientRequestId: newRequestId() }))
      .toMatchObject({ outcome: 'refused' });
  }, 60_000);

  it('starts a message sent while the run stops after the last step of the stop', async () => {
    const held = heldAnswer();
    const { fixture, send, stop } = await open(script({ SECOND: ['Second done.'], FIRST: [() => held.promise] }));
    await send('one', 'FIRST');
    await until(fixture, () => fixture.model.calls.length === 1);
    expect(await stop('one')).toMatchObject({ stopped: true });
    expect(await send('two', 'SECOND')).toMatchObject({ input: 'queued' });
    await vi.advanceTimersByTimeAsync(STOP_EXIT_MS);
    await until(fixture, ended(fixture, 'two'));
    expect(runsOf(fixture.store, ID).map(run => run.state)).toEqual(['stopped', 'finished']);
    expect(savedUsers(fixture)).toEqual([['one', 'interrupted'], ['two', 'completed']]);
    held.release('Not used.');
  }, 60_000);

  it('ends the stop after a restart between its steps, and then starts the message sent meanwhile', async () => {
    const held = heldAnswer();
    const { fixture, send, stop } = await open(script({ SECOND: ['Second done.'], FIRST: [() => held.promise] }));
    await send('one', 'FIRST');
    await until(fixture, () => fixture.model.calls.length === 1);
    await stop('one');
    await send('two', 'SECOND');
    await fixture.restart();
    await until(fixture, ended(fixture, 'two'));
    expect(runsOf(fixture.store, ID).map(run => run.state)).toEqual(['stopped', 'finished']);
    expect(savedUsers(fixture).map(([id]) => id)).toEqual(['one', 'two']);
    expect(input(fixture, 'one')).toMatchObject({ state: 'ended', body: null });
    held.release('Not used.');
  }, 60_000);

  it.each(['send', 'drop'] as const)('waits for the person after a worker left with a message, and goes on after %s', async (decision) => {
    const held = heldAnswer();
    const { fixture, send, decide, snapshot } = await open(script({ THIRD: ['Third done.', 'Second done.'], FIRST: [() => held.promise] }));
    await send('one', 'FIRST');
    await until(fixture, () => fixture.model.calls.length === 1);
    await send('two', 'SECOND');
    await send('three', 'THIRD');
    nextWorkerLeaves();
    held.release('First done.');
    await until(fixture, () => input(fixture, 'two')?.state === 'waiting' && endedRun(fixture.published, ID) === runOf(fixture, ID).id);
    const waiting = await snapshot();
    expect(waiting.hold).toBe('undecided');
    expect(waiting.records).toContainEqual(expect.objectContaining({ messageId: 'two', fact: 'mayHaveRun', ranIn: ID, body: { content: 'SECOND', timestamp: 1 } }));
    expect(waiting.positions).toContainEqual(expect.objectContaining({ messageId: 'two', state: 'waiting' }));
    expect(input(fixture, 'three')).toMatchObject({ state: 'queued', fact: 'never' });
    expect(fixture.model.calls).toHaveLength(1);
    await decide('two', decision, decision === 'send' ? 'two-again' : undefined);
    await until(fixture, () => ended(fixture, 'three')() && (decision === 'drop' || ended(fixture, 'two-again')()));
    // A message sent again goes to the end of the queue.
    expect(savedUsers(fixture).map(([id]) => id)).toEqual(decision === 'send' ? ['one', 'three', 'two-again'] : ['one', 'three']);
    expect((await snapshot()).hold).toBe('none');
  }, 60_000);
});

describe('a start that fails for a reason that passes', () => {
  it('shows the wait, and starts at once when the person asks for it, only once per wait', async () => {
    const { fixture, client, send, snapshot } = await open(script({ FIRST: ['First done.'] }));
    const create = vi.spyOn(fixture.env, 'create').mockRejectedValueOnce(away()).mockRejectedValueOnce(away());
    const retry = (attempt: number, clientRequestId = newRequestId()) => client.call('tasks.retryNow', { conversationId: ID, messageId: 'one', attempt, clientRequestId });
    const waits = (attempt: number) => () => input(fixture, 'one')?.prep_attempt === attempt && input(fixture, 'one')?.state === 'queued';
    await send('one', 'FIRST');
    await until(fixture, waits(1));
    expect((await snapshot()).preparation).toMatchObject({ message: { messageId: 'one', attempt: 1, retryAt: fixture.store.now() + 60_000 } });
    const request = newRequestId();
    expect(await retry(1, request)).toMatchObject({ retried: true, replayed: false });
    await until(fixture, waits(2));
    // The same request and the press on the earlier wait leave the second wait alone.
    expect(await retry(1, request)).toMatchObject({ retried: true, replayed: true, preparation: { message: { attempt: 2, retryAt: fixture.store.now() + 5 * 60_000 } } });
    expect(await retry(1)).toMatchObject({ retried: false, preparation: { message: { attempt: 2 } } });
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
    expect(create).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await until(fixture, ended(fixture, 'one'));
    expect(create).toHaveBeenCalledTimes(3);
    expect(await retry(2)).toMatchObject({ retried: false, preparation: {} });
    expect(fixture.model.calls).toHaveLength(1);
  }, 60_000);

  it('waits for the person after the fourth failure, and runs once when it is sent', async () => {
    const { fixture, send, decide, snapshot } = await open(script({ FIRST: ['First done.'] }));
    const create = vi.spyOn(fixture.env, 'create').mockImplementation(() => Promise.reject(away()));
    await send('one', 'FIRST');
    for (const [index, minutes] of [1, 5, 15].entries()) {
      await until(fixture, () => input(fixture, 'one')?.prep_attempt === index + 1 && input(fixture, 'one')?.state === 'queued');
      await vi.advanceTimersByTimeAsync(minutes * 60_000);
    }
    await until(fixture, () => input(fixture, 'one')?.state === 'waiting' && endedRun(fixture.published, ID) === runOf(fixture, ID).id);
    expect(create).toHaveBeenCalledTimes(4);
    expect(await snapshot()).toMatchObject({ hold: 'user', records: [{ messageId: 'one', fact: 'never' }] });
    create.mockRestore();
    expect(await decide('one', 'send')).toMatchObject({ outcome: 'accepted' });
    await until(fixture, () => input(fixture, 'one')?.fact === 'finished');
    expect(fixture.model.calls).toHaveLength(1);
  }, 60_000);
});

it('counts no round of a goal the person replaced while it ran', async () => {
  const round = heldAnswer();
  const { fixture, setGoal } = await open(script({
    NEW_OBJECTIVE: ['New started.', 'New round one.', 'New round two.'], OLD_OBJECTIVE: ['Old started.', () => round.promise],
  }));
  await setGoal('goal-one', 'goal-1', 'OLD_OBJECTIVE');
  await until(fixture, () => fixture.model.calls.length === 2);
  expect(readConversationGoal(fixture.store, ID)?.state).toMatchObject({ id: 'goal-1', roundsStarted: 1 });
  expect(await setGoal('goal-two', 'goal-2', 'NEW_OBJECTIVE', 'goal-1')).toMatchObject({ ok: true, goal: { state: { id: 'goal-2', roundsStarted: 0 } } });
  round.release('Old round done.');
  await until(fixture, () => readConversationGoal(fixture.store, ID)?.state.phase === 'blocked');
  expect(readConversationGoal(fixture.store, ID)?.state).toMatchObject({ id: 'goal-2', roundsStarted: 2 });
  expect(input(fixture, 'goal-two')).toMatchObject({ fact: 'finished' });
}, 60_000);
