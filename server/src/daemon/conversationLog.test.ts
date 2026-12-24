import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RpcErrorCode, type CommandKind } from '@abu/protocol';
import { RetryableRpcFailure, RpcFailure } from '../link/rpcFailure';
import { testStore } from '../testing/fixtures';
import { newRequestId } from '../testing/linkFixture';
import { appendEvent, recordedCommand } from './conversationLog';
import { runCommand, type CommandTarget } from './deviceCommands';

// Every change of a conversation is one numbered command. A device's request is carried out once,
// and its repeats get the outcome it had.

const DAY = 24 * 60 * 60_000;
let fixture: ReturnType<typeof testStore>;

beforeEach(() => {
  fixture = testStore();
  fixture.store.db.exec("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES('notes','Notes','cloud','finished',1,1)");
});
afterEach(() => fixture.dispose());

const head = (id = 'notes') => fixture.store.db.prepare('SELECT seq,foreign_seq FROM conversation_heads WHERE conversation_id=?').get(id);
const revision = () => Number(fixture.store.db.prepare("SELECT content_revision AS n FROM conversations WHERE id='notes'").get()!.n);
const kinds = () => fixture.store.db.prepare("SELECT seq,kind FROM commands WHERE conversation_id='notes' ORDER BY seq").all().map(row => [row.seq, row.kind]);

function ask(work: () => unknown, options: {
  requestId?: string; deviceId?: string; message?: string; kind?: CommandKind; target?: Partial<CommandTarget> | null; unrecorded?: () => unknown;
} = {}) {
  const { requestId = newRequestId(), deviceId = 'desk', message = 'Go on', kind = 'send' } = options;
  const params = { conversationId: 'notes', message, clientRequestId: requestId };
  return runCommand(fixture.store, { deviceId, method: 'tasks.send', params },
    () => options.target === null ? undefined : { conversationId: 'notes', kind, ...options.target },
    work, options.unrecorded ?? (() => { throw new Error('Unexpected unrecorded request'); }));
}

describe('a request of a device', () => {
  it('is carried out once, and a repeat gets the same result however late it comes', () => {
    const requestId = newRequestId();
    const work = vi.fn(() => ({ ok: true, runId: 'run-1' }));
    expect(ask(work, { requestId })).toEqual({ ok: true, runId: 'run-1' });
    fixture.clock.advance(30 * DAY);
    expect(ask(work, { requestId })).toEqual({ ok: true, runId: 'run-1' });
    expect(work).toHaveBeenCalledTimes(1);
    expect(kinds()).toEqual([[1, 'send']]);
  });

  it('is refused once: the refusal is recorded, its changes are not, and a repeat is refused alike', () => {
    const requestId = newRequestId();
    const work = vi.fn(() => {
      fixture.store.db.exec("UPDATE conversations SET title='Changed' WHERE id='notes'");
      throw new RpcFailure(RpcErrorCode.alreadyHandled, 'It moved');
    });
    for (let time = 0; time < 2; time++) {
      expect(() => ask(work, { requestId })).toThrow(expect.objectContaining({ code: RpcErrorCode.alreadyHandled, message: 'It moved' }));
    }
    expect(work).toHaveBeenCalledTimes(1);
    expect(fixture.store.db.prepare("SELECT title FROM conversations WHERE id='notes'").get()).toEqual({ title: 'Notes' });
    expect(recordedCommand(fixture.store, 'desk', requestId)).toMatchObject({ seq: 1, outcome: { refusal: { code: RpcErrorCode.alreadyHandled, message: 'It moved' } } });
  });

  it('with other content under a used id is a conflict that leaves the recorded outcome', () => {
    const requestId = newRequestId();
    ask(() => ({ ok: true }), { requestId });
    const other = vi.fn();
    expect(() => ask(other, { requestId, message: 'Stop' })).toThrow(expect.objectContaining({ code: RpcErrorCode.requestConflict }));
    expect(other).not.toHaveBeenCalled();
    expect(ask(other, { requestId })).toEqual({ ok: true });
    expect(head()).toMatchObject({ seq: 1 });
  });

  it('of another device is its own request under the same id', () => {
    const requestId = newRequestId();
    ask(() => ({ runId: 'a' }), { requestId });
    expect(ask(() => ({ runId: 'b' }), { requestId, deviceId: 'laptop' })).toEqual({ runId: 'b' });
    expect(recordedCommand(fixture.store, 'desk', requestId)).toMatchObject({ outcome: { result: { runId: 'a' } } });
    expect(head()).toMatchObject({ seq: 2 });
  });

  it.each([
    ['a failure to try again', new RetryableRpcFailure(RpcErrorCode.requestConflict, 'Starting')],
    ['an unexpected error', new Error('Broken')],
  ])('that meets %s records nothing and can be sent again', (_, failure) => {
    const requestId = newRequestId();
    const before = revision();
    expect(() => ask(() => { throw failure; }, { requestId })).toThrow(failure.message);
    expect(head()).toBeUndefined();
    expect(revision()).toBe(before);
    expect(ask(() => ({ ok: true }), { requestId })).toEqual({ ok: true });
  });

  it('that meets an unexpected error is refused for good where its command says so', () => {
    const requestId = newRequestId();
    const recorded = vi.fn();
    const target = { refusalOf: () => new RpcFailure(RpcErrorCode.internalError, 'The move failed'), recorded };
    for (let time = 0; time < 2; time++) {
      expect(() => ask(() => { throw new Error('Broken'); }, { requestId, target })).toThrow(expect.objectContaining({ code: RpcErrorCode.internalError }));
    }
    expect(recorded.mock.calls).toEqual([[false]]);
  });

  it('leaves no command and no change when what goes with its record fails', () => {
    const recorded = () => { throw new Error('No receipt'); };
    const work = () => { fixture.store.db.exec("UPDATE conversations SET title='Changed' WHERE id='notes'"); };
    expect(() => ask(work, { target: { recorded } })).toThrow('No receipt');
    expect(head()).toBeUndefined();
    expect(fixture.store.db.prepare("SELECT title FROM conversations WHERE id='notes'").get()).toEqual({ title: 'Notes' });
  });

  it('refused as a first mirror leaves no command', () => {
    expect(() => ask(() => { throw new RpcFailure(RpcErrorCode.diskFull, 'Full'); }, { kind: 'mirror.first' })).toThrow('Full');
    expect(head()).toBeUndefined();
  });

  it('about no conversation is answered without a command', () => {
    expect(ask(() => 'recorded', { target: null, unrecorded: () => 'answered' })).toBe('answered');
    expect(fixture.store.db.prepare('SELECT count(*) AS n FROM commands').get()).toEqual({ n: 0 });
  });

  it('answers once the cleanup it committed has ended', async () => {
    let cleaned: PromiseWithResolvers<void> | undefined;
    const reply = Promise.resolve(ask(() => { cleaned = fixture.store.deferReply(); return { ok: true }; }));
    const answered = vi.fn();
    void reply.then(answered);
    await Promise.resolve();
    expect(answered).not.toHaveBeenCalled();
    cleaned!.resolve();
    expect(await reply).toEqual({ ok: true });
  });
});

describe('the number of a conversation', () => {
  it('grows by one with each command and event, and the conversation is read again for each', () => {
    const before = revision();
    ask(() => ({ ok: true }));
    fixture.store.transaction(() => appendEvent(fixture.store, 'notes', 'input.running', { runId: 'run-1' }));
    ask(() => ({ ok: true }), { kind: 'stop' });
    expect(kinds()).toEqual([[1, 'send'], [2, 'input.running'], [3, 'stop']]);
    expect(revision()).toBe(before + 3);
  });

  it('keeps the first accepted request that followed the creation', () => {
    ask(() => ({ conversationId: 'notes' }), { kind: 'create' });
    appendEvent(fixture.store, 'notes', 'input.running');
    expect(() => ask(() => { throw new RpcFailure(RpcErrorCode.invalidParams, 'No'); })).toThrow('No');
    expect(head()).toEqual({ seq: 3, foreign_seq: null });
    ask(() => ({ ok: true }));
    ask(() => ({ ok: true }));
    expect(head()).toEqual({ seq: 5, foreign_seq: 4 });
  });

  it('counts an input a request brings as part of the request, and one the server brings on its own', () => {
    fixture.store.db.exec("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES('other','Other','cloud','finished',1,1)");
    ask(() => {
      appendEvent(fixture.store, 'notes', 'input.added');
      appendEvent(fixture.store, 'other', 'input.added');
      return { ok: true };
    });
    expect(kinds()).toEqual([[1, 'send']]);
    expect(head('other')).toMatchObject({ seq: 1 });
    // Also after a request that was refused.
    expect(() => ask(() => { throw new RpcFailure(RpcErrorCode.invalidParams, 'No'); })).toThrow('No');
    appendEvent(fixture.store, 'notes', 'input.added');
    expect(kinds()).toEqual([[1, 'send'], [2, 'send'], [3, 'input.added']]);
  });
});
