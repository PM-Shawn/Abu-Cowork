import { RpcErrorCode } from '@abu/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scriptedServer, type ScriptedReply } from '@/test/cloudLink';
import { LINE, newOperation, nowOf, uuid } from '@/test/cloudOperations';
import { operationDesk } from '@/test/operationDesk';
import { CloudClient } from './client';
import { ANSWER_WAIT_MS, OperationRound, releaseUpload, RETRY_MS, type OperationEnd, type OperationHandler } from './operationRounds';
import type { NewOperation, OperationKind } from './operations';

const SERVER = { serverId: LINE.serverId, deviceId: LINE.deviceId, serverName: 'Office', serverEndpointId: 'endpoint' };
const refused = (code: number): ScriptedReply => ({ error: { code, message: 'Refused' } });
const stopped = (seq = 9): ScriptedReply => ({ result: { ok: true, stopped: true, replayed: false, now: nowOf({ seq }) } });
const revoked: ScriptedReply = { result: { outcome: 'accepted', input: 'neverReceived', conversation: 'kept', replayed: false, now: nowOf() } };

function setUp() {
  const desk = operationDesk(LINE);
  const server = scriptedServer(SERVER);
  server.restore(LINE.dataEpoch);
  const ends: OperationEnd[] = [];
  const following: NewOperation[] = [];
  let interrupted = false;
  /** Sends the record's own request and keeps what it ended with. */
  const own: OperationHandler = {
    async step(op, round) {
      if (op.state === 'blocked') return false;
      if (op.upload && !op.upload.done) {
        const { record } = await round.ask(op, 'uploads.begin', { files: [], conversationId: op.subject, clientRequestId: op.upload.key! });
        await round.change(record, { event: 'uploadBlocked', problem: 'tooManyUploads' });
        return true;
      }
      if (op.kind === 'followUp') await round.prepareRun(op);
      const reply = await round.ask(op, op.method as 'tasks.stop');
      await round.conclude(reply.record, 'refusal' in reply ? { accepted: false, answer: { code: reply.refusal.code } }
        : { accepted: true, answer: reply.result, now: (reply.result as { now?: ReturnType<typeof nowOf> }).now });
      return true;
    },
    async settle(end) {
      if (interrupted) return new Promise(() => {});
      ends.push(end);
      return { open: following.splice(0) };
    },
  };
  const kinds: OperationKind[] = ['stopTask', 'followUp', 'revoke', 'deleteConversation'];
  const handlers = { releaseUpload, ...Object.fromEntries(kinds.map(kind => [kind, own])) };
  return {
    desk, server, ends, following,
    /** While true, the application closes before the computer's own part of an answer. */
    interrupt: (value: boolean) => { interrupted = value; },
    sent: () => server.requests.map(({ method, params }) => [method, params.clientRequestId ?? params.beginRequestId ?? params.requestId]),
    async connect(prepareRuns?: () => Promise<void>) {
      const client = new CloudClient({
        transport: desk.transport(server.transport), server: SERVER, appVersion: '1.0.0', platform: 'darwin',
        cursor: { load: () => null, save: () => {} }, onReset: () => {},
      });
      expect(await client.connect()).toBe('connected');
      const round = new OperationRound(client, LINE, handlers, prepareRuns);
      client.onStateChange(state => { if (state === 'disconnected') round.end(); });
      return round;
    },
  };
}

describe('taking the records of this computer to their end', () => {
  let t: ReturnType<typeof setUp>;
  const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

  beforeEach(() => {
    vi.useFakeTimers();
    t = setUp();
  });
  afterEach(() => { vi.useRealTimers(); });

  it('sends the requests of a conversation one after the other and closes each record with its answer', async () => {
    t.desk.open(newOperation('stopTask', 1), newOperation('deleteConversation', 2));
    t.server.answerWith(method => (method === 'tasks.stop' ? stopped() : refused(RpcErrorCode.notYours)));
    const round = await t.connect();
    await round.refresh();
    await settle();
    expect(t.sent()).toEqual([['tasks.stop', uuid(1)], ['conversations.delete', uuid(2)]]);
    expect(t.ends.map(({ op, outcome }) => [op.kind, outcome?.accepted])).toEqual([['stopTask', true], ['deleteConversation', false]]);
    expect(t.desk.list()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('goes on with one conversation while another waits to send again (RV8-4)', async () => {
    t.desk.open(newOperation('stopTask', 1), newOperation('stopTask', 2, { conversation: 'other' }), newOperation('stopTask', 3, { conversation: 'other' }));
    t.server.answerWith((_, { conversationId }) => (conversationId === 'notes' ? refused(RpcErrorCode.conversationBusy) : stopped()));
    await (await t.connect()).refresh();
    await settle();
    expect(t.desk.list().map(({ opId }) => opId)).toEqual([uuid(101)]);
  });

  it.each([RpcErrorCode.conversationBusy, RpcErrorCode.maintenance])('sends the same request again after 2, 4, 8 … 60 seconds while the server answers %i', async code => {
    t.desk.open(newOperation('stopTask', 1), newOperation('stopTask', 2));
    t.server.answerWith(() => refused(code));
    await (await t.connect()).refresh();
    await settle();
    let count = 1;
    for (const seconds of [2, 4, 8, 16, 32, 60, 60]) {
      await settle(seconds * 1000 - 1);
      expect(t.server.requests).toHaveLength(count);
      await settle(1);
      expect(t.server.requests).toHaveLength(count += 1);
    }
    expect(new Set(t.sent().map(String))).toEqual(new Set([`tasks.stop,${uuid(1)}`]));
    // The next record starts with a short wait again.
    t.server.answerWith((_, { clientRequestId }) => (clientRequestId === uuid(1) ? stopped() : refused(code)));
    await settle(60_000);
    expect(t.server.requests).toHaveLength(count += 2);
    await settle(RETRY_MS);
    expect(t.server.requests).toHaveLength(count + 1);
  });

  it('sends again at once when something happens to the conversation', async () => {
    t.desk.open(newOperation('stopTask', 1));
    t.server.answerWith(() => refused(RpcErrorCode.conversationBusy));
    const round = await t.connect();
    await round.refresh();
    await settle();
    t.server.answerWith(() => stopped());
    round.wake('other');
    await settle();
    expect(t.server.requests).toHaveLength(1);
    round.wake('notes');
    await settle();
    expect(t.desk.list()).toEqual([]);
  });

  it('sends a request without an answer again after a minute, and a late answer changes nothing', async () => {
    t.desk.open(newOperation('stopTask', 1));
    let late!: (reply: ScriptedReply) => void;
    t.server.answerWith(() => new Promise(resolve => { late = resolve; }));
    await (await t.connect()).refresh();
    await settle(ANSWER_WAIT_MS);
    expect(t.server.requests).toHaveLength(1);
    const first = late;
    t.server.answerWith(() => stopped(12));
    await settle(RETRY_MS);
    expect(t.ends).toMatchObject([{ outcome: { now: { seq: 12 } } }]);
    first(stopped(3));
    await settle();
    expect(t.ends).toHaveLength(1);
    expect(t.sent()).toEqual([['tasks.stop', uuid(1)], ['tasks.stop', uuid(1)]]);
  });

  it('stops every wait when the connection ends, and sends the same request over the next one', async () => {
    t.desk.open(newOperation('stopTask', 1), newOperation('stopTask', 2, { conversation: 'other' }));
    t.server.answerWith((_, { conversationId }) => (conversationId === 'notes' ? refused(RpcErrorCode.conversationBusy) : undefined));
    const round = await t.connect();
    await round.refresh();
    await settle();
    expect(vi.getTimerCount()).toBe(2);
    t.server.drop();
    await settle();
    expect(vi.getTimerCount()).toBe(0);
    expect(t.server.requests).toHaveLength(2);
    await round.refresh();
    t.server.answerWith(() => stopped());
    await (await t.connect()).refresh();
    await settle();
    expect(t.sent().map(String).sort()).toEqual([uuid(1), uuid(1), uuid(2), uuid(2)].map(id => `tasks.stop,${id}`));
    expect(t.desk.list()).toEqual([]);
  });

  it('gives up waiting for a request the person takes back, and ends both with the answer of the revoke', async () => {
    t.desk.open(newOperation('followUp', 1));
    t.server.answerWith(method => (method === 'inputs.revoke' ? revoked : undefined));
    const round = await t.connect();
    await round.refresh();
    await settle();
    t.desk.open(newOperation('revoke', 2, { targetOpId: uuid(101), then: 'return' }));
    await round.refresh();
    await settle();
    expect(t.sent()).toEqual([['tasks.send', uuid(1)], ['inputs.revoke', uuid(2)]]);
    expect(t.ends).toMatchObject([{ op: { kind: 'revoke' }, target: { kind: 'followUp', state: 'asked' }, outcome: { accepted: true } }]);
    expect(t.desk.list()).toEqual([]);
  });

  it('does not send a message that was taken back while the lists of this computer were on their way', async () => {
    const lists = Promise.withResolvers<void>();
    t.desk.open(newOperation('followUp', 1));
    t.server.answerWith(() => revoked);
    const round = await t.connect(() => lists.promise);
    await round.refresh();
    // Longer than a request waits for its answer.
    await settle(ANSWER_WAIT_MS + 1);
    expect(t.sent()).toEqual([]);
    t.desk.open(newOperation('revoke', 2, { targetOpId: uuid(101), then: 'return' }));
    await round.refresh();
    await settle();
    // The person has the message back before the lists have arrived.
    expect(t.desk.list()).toEqual([]);
    lists.resolve();
    await settle();
    expect(t.sent()).toEqual([]);
  });

  it('takes a record back without a request when it never left, and opens what follows', async () => {
    t.desk.open(newOperation('followUp', 1));
    t.desk.open(newOperation('revoke', 2, { targetOpId: uuid(101), then: 'replace' }));
    t.following.push(newOperation('stopTask', 3));
    t.server.answerWith(() => stopped());
    await (await t.connect()).refresh();
    await settle();
    expect(t.ends).toMatchObject([{ op: { kind: 'revoke' }, target: { state: 'prepared' }, outcome: undefined }, { op: { kind: 'stopTask' } }]);
    expect(t.sent()).toEqual([['tasks.stop', uuid(3)]]);
  });

  it('leaves a follow-up whose files find no space until the person takes it back, and stops the conversation meanwhile (RV8-11)', async () => {
    t.desk.open(newOperation('followUp', 1, { upload: { key: uuid(50) } }), newOperation('stopTask', 3));
    t.server.answerWith(method => ({
      'uploads.begin': refused(RpcErrorCode.tooManyUploads), 'inputs.revoke': revoked, 'uploads.release': { result: { state: 'released' } }, 'tasks.stop': stopped(),
    } as Record<string, ScriptedReply>)[method]);
    const round = await t.connect();
    await round.refresh();
    await settle(ANSWER_WAIT_MS);
    expect(t.sent()).toEqual([['uploads.begin', uuid(50)], ['tasks.stop', uuid(3)]]);
    expect(t.desk.list()).toMatchObject([{ kind: 'followUp', state: 'blocked' }]);
    t.desk.open(newOperation('revoke', 2, { targetOpId: uuid(101), then: 'return' }));
    await round.refresh();
    await settle();
    expect(t.sent().slice(2).map(String).sort()).toEqual([`inputs.revoke,${uuid(2)}`, `uploads.release,${uuid(50)}`]);
    expect(t.desk.list()).toEqual([]);
  });

  it('asks to release an upload again while the server is still assembling it', async () => {
    t.desk.open(newOperation('releaseUpload', 1));
    const states = ['busy', 'taken'];
    t.server.answerWith(() => ({ result: { state: states.shift() } }));
    await (await t.connect()).refresh();
    await settle();
    expect(t.desk.list()).toMatchObject([{ state: 'asked' }]);
    await settle(RETRY_MS);
    expect(t.desk.list()).toEqual([]);
  });

  it('leaves a record another window works on', async () => {
    const [op] = t.desk.open(newOperation('stopTask', 1));
    expect(t.desk.act('operations.lease', { opId: op.opId }, { isDestroyed: () => false })).toBe(true);
    await (await t.connect()).refresh();
    await settle();
    expect(t.server.requests).toEqual([]);
    expect(t.desk.list()).toEqual([op]);
  });

  it('leaves a record of other server data where it is', async () => {
    const [op] = t.desk.open(newOperation('stopTask', 1, { line: { ...LINE, dataEpoch: 'data-0' } }));
    await (await t.connect()).refresh();
    await settle();
    expect(t.server.requests).toEqual([]);
    expect(t.desk.list()).toEqual([op]);
  });

  describe('an answer saved as the application closed (R8M-2)', () => {
    it.each([
      ['with the answer the server recorded', { known: true, seq: 9, kind: 'stop', outcome: 'accepted', result: { ok: true, stopped: false } }, { ok: true, stopped: false }],
      ['with the saved answer when the server recorded none', { known: false, revoked: false }, { ok: true, stopped: true }],
    ])('is applied after the restart to the conversation as it is now, %s', async (_, found, answer) => {
      t.desk.open(newOperation('stopTask', 1));
      t.server.answerWith(() => stopped(9));
      t.interrupt(true);
      await (await t.connect()).refresh();
      await settle();
      expect(t.desk.list()).toMatchObject([{ state: 'concluded', outcome: { now: { seq: 9 } } }]);
      t.server.drop();
      await settle();
      await t.desk.restart();
      t.interrupt(false);
      t.server.answerWith(() => ({ result: { ...found, now: nowOf({ seq: 12 }) } }));
      await (await t.connect()).refresh();
      await settle();
      expect(t.sent()).toEqual([['tasks.stop', uuid(1)], ['commands.result', uuid(1)]]);
      expect(t.ends).toMatchObject([{ outcome: { accepted: true, answer, now: { seq: 12 } } }]);
      expect(t.desk.list()).toEqual([]);
    });
  });

  it('fails on an answer that says the request id stands for another request', async () => {
    t.desk.open(newOperation('stopTask', 1));
    t.server.answerWith(() => refused(RpcErrorCode.requestConflict));
    const round = await t.connect();
    await expect(round.drive('notes')).rejects.toMatchObject({ code: RpcErrorCode.requestConflict });
    expect(t.desk.list()).toMatchObject([{ state: 'asked' }]);
    expect(round.stopOf(uuid(101))).toMatchObject({ code: RpcErrorCode.requestConflict });
  });

  it('leaves a record that failed alone until the person has it tried again, and goes on with other conversations meanwhile', async () => {
    t.desk.open(newOperation('stopTask', 1), newOperation('stopTask', 2, { conversation: 'other' }));
    t.server.answerWith((_, params) => (params.conversationId === 'notes' ? refused(RpcErrorCode.requestConflict) : stopped()));
    const round = await t.connect();
    await expect(round.drive('notes')).rejects.toThrow();
    await round.refresh();
    round.wake('notes');
    await settle(ANSWER_WAIT_MS);
    expect(t.sent()).toEqual([['tasks.stop', uuid(1)], ['tasks.stop', uuid(2)]]);
    t.server.answerWith(() => stopped());
    round.resend('notes', uuid(101));
    await settle();
    expect(round.stopOf(uuid(101))).toBeUndefined();
    expect(t.sent().at(-1)).toEqual(['tasks.stop', uuid(1)]);
    expect(t.desk.list()).toEqual([]);
  });
});
