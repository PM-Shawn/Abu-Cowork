import { createHash } from 'node:crypto';
import { inputDigestSource } from '@abu/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Store } from '../store/store';
import { testStore } from '../testing/fixtures';
import {
  acceptSteering, addInput, advance, continueQueue, conversationsWithQueue, endInput, findInput, grantInput, handInputs, holdAfter, holdOf, inputBody,
  inputText, nextHold, nextInput, openInputs, resendInput, settleInputs, takeInput, takeSteering, type Hold, type HoldAction, type NewInput,
} from './inputs';

let fixture: ReturnType<typeof testStore>;
let store: Store;
beforeEach(() => {
  fixture = testStore();
  store = fixture.store;
  store.db.exec(`INSERT INTO conversations (id, title, location, workspace_kind, status, created_at, updated_at)
    VALUES ('a', 'Report', 'cloud', 'empty', 'idle', 1, 1)`);
});
afterEach(() => fixture.dispose());

const add = (messageId: string, more: Partial<NewInput> = {}) =>
  addInput(store, 'a', { messageId, source: 'user', hidden: false, content: `Words of ${messageId}`, timestamp: 1, ...more });
const row = (messageId: string) => findInput(store, 'a', messageId)!;
const order = () => openInputs(store, 'a').map(input => input.message_id);
const none = () => new Set<string>();

/** Starts a run of the input, as the queue does, and returns it as `settleInputs` takes it. */
function run(messageId: string, source = 'handoff', runId = `run-${messageId}`) {
  takeInput(store, 'a', messageId, runId);
  store.db.prepare("INSERT INTO runs (id, conversation_id, source, state, input_id) VALUES (?, 'a', ?, 'running', ?)").run(runId, source, messageId);
  return { id: runId, conversation_id: 'a', source, input_id: messageId };
}

describe('taking an input', () => {
  it('keeps the words, what the run is told, the attachments and their digest', () => {
    const attachments = [{ name: 'sales.csv', size: 12, sha256: 'AB'.repeat(32) }];
    add('one', { content: 'Read this', text: 'Read this\n/workspace/sales.csv', attachments, broughtBy: { deviceId: 'desk', requestId: 'one', kind: 'send' } });
    expect(inputBody(row('one'))).toEqual({ content: 'Read this', text: 'Read this\n/workspace/sales.csv', timestamp: 1 });
    expect(inputText(row('one'))).toBe('Read this\n/workspace/sales.csv');
    expect(row('one')).toMatchObject({
      state: 'queued', fact: 'never', ran_in: null, position: 1, attachments: JSON.stringify(attachments),
      digest: createHash('sha256').update(JSON.stringify(['Read this', [['sales.csv', 12, 'ab'.repeat(32)]]])).digest('hex'),
    });
    expect(inputDigestSource('Read this', attachments)).toBe(JSON.stringify(['Read this', [['sales.csv', 12, 'ab'.repeat(32)]]]));
  });

  it('refuses an id that is open or has finished, and takes one back that left without running', () => {
    add('one');
    expect(() => add('one')).toThrow('Duplicate input');
    add('two');
    endInput(store, row('one'));
    add('one', { content: 'Again' });
    expect(order()).toEqual(['two', 'one']);
    expect(inputText(row('one'))).toBe('Again');
    endInput(store, row('one'), true);
    expect(row('one')).toMatchObject({ state: 'ended', fact: 'finished', ran_in: 'a', body: null });
    expect(() => add('one')).toThrow('Duplicate input');
  });

  it('has one that may have run wait for the person, also when that is known from here alone', () => {
    add('one', { mayHaveRun: true });
    expect(row('one')).toMatchObject({ state: 'waiting', fact: 'mayHaveRun', ran_in: 'a' });
    endInput(store, row('one'));
    add('one');
    expect(row('one')).toMatchObject({ state: 'waiting', fact: 'mayHaveRun' });
  });
});

it('moves a fact forward only, and keeps the first place it ran in', () => {
  expect(advance({ fact: 'never', ran_in: null }, 'mayHaveRun', 'a')).toEqual({ fact: 'mayHaveRun', ran_in: 'a' });
  expect(advance({ fact: 'mayHaveRun', ran_in: 'a' }, 'finished', 'b')).toEqual({ fact: 'finished', ran_in: 'a' });
  expect(() => advance({ fact: 'mayHaveRun', ran_in: 'a' }, 'never', 'a')).toThrow('cannot become never');
  expect(() => advance({ fact: 'finished', ran_in: 'a' }, 'mayHaveRun', 'a')).toThrow('cannot become mayHaveRun');
});

describe('the queue', () => {
  it('runs in order and stops while the conversation is held', () => {
    add('one');
    add('two');
    expect(conversationsWithQueue(store)).toEqual(['a']);
    expect(nextInput(store, 'a')?.message_id).toBe('one');
    run('one');
    expect(nextInput(store, 'a')?.message_id).toBe('two');
    expect(() => takeInput(store, 'a', 'one', 'other')).toThrow('Duplicate input');
    holdAfter(store, 'a', 'stop');
    expect(holdOf(store, 'a')).toBe('user');
    expect(nextInput(store, 'a')).toBeUndefined();
    holdAfter(store, 'a', 'continue');
    expect(nextInput(store, 'a')?.message_id).toBe('two');
  });

  it('sends one again as a new input at the same place, which names where it came from', () => {
    add('one', { mayHaveRun: true });
    add('two');
    resendInput(store, row('one'), 'one-again');
    expect(order()).toEqual(['one-again', 'two']);
    expect(row('one-again')).toMatchObject({
      state: 'queued', fact: 'never', ran_in: null, origin: JSON.stringify([{ conversationId: 'a', messageId: 'one' }]),
    });
    expect(inputText(row('one-again'))).toBe('Words of one');
    expect(row('one')).toMatchObject({ state: 'ended', fact: 'mayHaveRun', body: null });
  });
});

describe('the end of a run', () => {
  it('finishes the input the conversation has saved', () => {
    add('one');
    const ended = run('one');
    grantInput(store, 'run-one');
    settleInputs(store, ended, () => new Set(['one']));
    expect(row('one')).toMatchObject({ state: 'ended', fact: 'finished', body: null });
    expect(holdOf(store, 'a')).toBe('none');
  });

  it('has an unsaved one the worker was given wait for the person, before the ones after it', () => {
    add('one');
    const ended = run('one');
    add('two');
    grantInput(store, 'run-one');
    grantInput(store, 'run-one');
    settleInputs(store, ended, none);
    expect(openInputs(store, 'a').map(({ message_id, state, fact, run_id }) => ({ message_id, state, fact, run_id }))).toEqual([
      { message_id: 'one', state: 'waiting', fact: 'mayHaveRun', run_id: 'run-one' }, { message_id: 'two', state: 'queued', fact: 'never', run_id: null },
    ]);
    expect(holdOf(store, 'a')).toBe('undecided');
    expect(nextInput(store, 'a')).toBeUndefined();
  });

  it('puts one the worker never got back at its place and holds the queue', () => {
    add('one');
    const ended = run('one');
    add('two');
    settleInputs(store, ended, none);
    expect(order()).toEqual(['one', 'two']);
    expect(row('one')).toMatchObject({ state: 'queued', fact: 'never', run_id: null });
    expect(holdOf(store, 'a')).toBe('user');
  });

  it('ends a message that came with its own run and a hidden one, which the end of the run saves or drops', () => {
    add('own');
    const own = run('own', 'user');
    settleInputs(store, own, none);
    expect(row('own')).toMatchObject({ state: 'ended', fact: 'never' });
    add('hidden', { hidden: true, source: 'handoff' });
    const hidden = run('hidden');
    grantInput(store, 'run-hidden');
    settleInputs(store, hidden, none);
    expect(row('hidden')).toMatchObject({ state: 'ended', fact: 'finished' });
    expect(holdOf(store, 'a')).toBe('none');
  });

  it('settles the messages a worker took between two steps by the id they are saved under', () => {
    add('own');
    const ended = run('own', 'user');
    for (const id of ['saved', 'given', 'taken']) add(id, { steerRunId: 'run-own' });
    add('later');
    expect(takeSteering(store, 'a', 'run-own').map(input => input.message_id)).toEqual(['saved', 'given', 'taken']);
    expect(takeSteering(store, 'a', 'run-own')).toEqual([]);
    acceptSteering(store, 'a', 'run-own', ['saved', 'given']);
    expect(() => acceptSteering(store, 'a', 'run-own', ['saved'])).toThrow('Steering input is no longer available');
    settleInputs(store, ended, () => new Set(['own', 'steer-saved']));
    expect(openInputs(store, 'a').map(({ message_id, state, steer_run_id }) => [message_id, state, steer_run_id])).toEqual([
      ['given', 'waiting', null], ['taken', 'queued', null], ['later', 'queued', null],
    ]);
    expect(row('saved')).toMatchObject({ state: 'ended', fact: 'finished' });
    expect(holdOf(store, 'a')).toBe('user');
    continueQueue(store, 'a');
    expect(row('given').state).toBe('waiting');
  });
});

it('hands the person\'s open messages to the computer and ends its own', () => {
  add('saved');
  run('saved');
  add('open');
  add('uncertain', { mayHaveRun: true });
  add('hidden', { hidden: true, source: 'handoff' });
  holdAfter(store, 'a', 'failure');
  handInputs(store, 'a', 'desk', new Set(['saved']));
  expect(openInputs(store, 'a')).toEqual([]);
  expect(['saved', 'open', 'uncertain', 'hidden'].map(id => [row(id).state, row(id).holder])).toEqual([
    ['ended', null], ['handed', 'desk'], ['handed', 'desk'], ['ended', null],
  ]);
  expect(inputText(row('open'))).toBe('Words of open');
  expect(holdOf(store, 'a')).toBe('none');
  add('open');
  expect(row('open')).toMatchObject({ state: 'queued', holder: null });
});

describe('hold', () => {
  const undecided = { undecided: true, unfinished: true };
  const queued = { undecided: false, unfinished: true };
  const empty = { undecided: false, unfinished: false };
  it.each<[HoldAction, Hold, typeof empty, Hold]>([
    ['stop', 'none', queued, 'user'], ['stop', 'user', empty, 'none'],
    ['toCloud', 'none', undecided, 'undecided'], ['toCloud', 'user', undecided, 'user'], ['toCloud', 'none', queued, 'none'],
    ['pausedHere', 'none', queued, 'user'],
    ['failure', 'none', undecided, 'undecided'], ['failure', 'user', undecided, 'user'], ['failure', 'none', queued, 'none'],
    ['prepFail', 'undecided', undecided, 'user'],
    ['continue', 'user', undecided, 'none'], ['moved', 'undecided', undecided, 'none'],
    ['send', 'none', undecided, 'none'], ['send', 'user', undecided, 'undecided'], ['send', 'user', queued, 'none'],
    ['drop', 'undecided', queued, 'none'], ['drop', 'undecided', undecided, 'undecided'], ['drop', 'user', empty, 'user'],
  ])('after %s from %s with %o is %s', (action, before, has, after) => {
    expect(nextHold(before, action, has)).toBe(after);
  });
});
