import { createRequire } from 'node:module';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Operation, OperationKind } from '../../src/core/cloud/operations';
import { answerTo, LINE, newOperation, nowOf, operationParams, uuid } from '../../src/test/cloudOperations';
import helloRequest from '../../protocol/fixtures/v2/session.hello.request.json';
import hello from '../../protocol/fixtures/v2/session.hello.response.json';

const { createConnectionReads } = createRequire(import.meta.url)('./connectionReads.cjs');

const LINK = 1;
const SERVER = { serverId: LINE.serverId, deviceId: LINE.deviceId };
const KINDS: OperationKind[] = ['followUp', 'deleteConversation', 'stopTask', 'toDevice'];
const recordOf = (kind: OperationKind) => ({ ...newOperation(kind, 1), subject: 'notes' }) as unknown as Operation;

let reads: ReturnType<typeof createConnectionReads>;
let nextId: number;
beforeEach(() => {
  reads = createConnectionReads();
  nextId = 10;
  reads.opened(LINK, SERVER);
});

/** The page asks, and the server answers with `result`. */
function exchange(method: string, params: object, result: object, linkId = LINK) {
  const id = nextId += 1;
  reads.asked(linkId, { id, method, params });
  reads.received(linkId, [JSON.stringify({ jsonrpc: '2.0', id, result })]);
}
const greet = (dataEpoch: string) => exchange('session.hello', helloRequest.params, { ...hello.result, dataEpoch });
const sendsRequestOf = (op: Operation, id: number) => reads.asked(LINK, { id, method: op.method, params: op.params }, op);
const recorded = { known: false, revoked: false, now: nowOf() };
const asksForResult = (op: Operation, linkId = LINK) =>
  exchange('commands.result', { conversationId: op.subject, requestId: op.params.clientRequestId }, recorded, linkId);

describe('the answers to a record', () => {
  it.each(KINDS)('of %s are the last one it got, and what the server recorded of its request', kind => {
    const op = recordOf(kind);
    expect(reads.answersTo(op)).toEqual({ own: undefined, recorded: undefined });
    sendsRequestOf(op, 1);
    expect(reads.answersTo(op).own).toBeUndefined();
    const result = answerTo(op.method);
    reads.received(LINK, [JSON.stringify({ jsonrpc: '2.0', id: 1, result })]);
    expect(reads.answersTo(op).own).toEqual({ method: op.method, result: JSON.parse(JSON.stringify(result)) });
    asksForResult(op);
    expect(reads.answersTo(op).recorded).toEqual(recorded);
  });

  it.each(KINDS)('of %s from before a request that leaves now are forgotten', kind => {
    const op = recordOf(kind);
    sendsRequestOf(op, 1);
    reads.received(LINK, [JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32022, message: 'busy' } })]);
    expect(reads.answersTo(op).own).toEqual({ method: op.method, refusal: { code: -32022, message: 'busy' } });
    asksForResult(op);
    sendsRequestOf(op, 2);
    expect(reads.answersTo(op)).toEqual({ own: undefined, recorded: undefined });
  });

  it.each(KINDS)('of %s are none that were asked for before its last request and arrive after it', kind => {
    const op = recordOf(kind);
    const refusal = (id: number) => JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Refused' } });
    reads.opened(2, SERVER);
    sendsRequestOf(op, 1);
    for (const linkId of [LINK, 2]) reads.asked(linkId, { id: 2, method: 'commands.result', params: { conversationId: op.subject, requestId: op.params.clientRequestId } });
    sendsRequestOf(op, 3);
    const result = JSON.stringify({ jsonrpc: '2.0', id: 2, result: recorded });
    reads.received(LINK, [refusal(1), result]);
    reads.received(2, [result]);
    expect(reads.answersTo(op)).toEqual({ own: undefined, recorded: undefined });
    reads.received(LINK, [refusal(3)]);
    asksForResult(op);
    expect(reads.answersTo(op)).toEqual({ own: { method: op.method, refusal: { code: -32602, message: 'Refused' } }, recorded });
  });

  it.each(KINDS)('of %s go with it', kind => {
    const op = recordOf(kind);
    sendsRequestOf(op, 1);
    reads.received(LINK, [JSON.stringify({ jsonrpc: '2.0', id: 1, result: answerTo(op.method) })]);
    asksForResult(op);
    reads.closed(op);
    expect(reads.answersTo(op)).toEqual({ own: undefined, recorded: undefined });
  });

  it('are none that a request of the page under the same request id got', () => {
    const op = recordOf('followUp');
    exchange(op.method, op.params, answerTo(op.method));
    expect(reads.answersTo(op).own).toBeUndefined();
  });

  it('are none that arrive on another connection, or after theirs has ended', () => {
    const op = recordOf('followUp');
    const answer = JSON.stringify({ jsonrpc: '2.0', id: 1, result: answerTo(op.method) });
    sendsRequestOf(op, 1);
    reads.opened(2, SERVER);
    reads.received(2, [answer]);
    reads.ended(LINK);
    reads.received(LINK, [answer]);
    expect(reads.answersTo(op).own).toBeUndefined();
  });

  it('tell the requests of two conversations apart', () => {
    const op = recordOf('followUp');
    asksForResult({ ...op, subject: 'plans' });
    expect(reads.answersTo(op).recorded).toBeUndefined();
  });
});

describe('the id of a request', () => {
  it('waits until its answer is there, on its own connection', () => {
    reads.asked(LINK, { id: 7, method: 'tasks.send', params: operationParams('followUp', 'notes', uuid(1)).params });
    reads.opened(2, SERVER);
    expect([reads.waits(LINK, 7), reads.waits(LINK, 8), reads.waits(2, 7)]).toEqual([true, false, false]);
    // A request of the server with the same id is no answer.
    reads.received(LINK, [JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'localStep.run', params: {} })]);
    expect(reads.waits(LINK, 7)).toBe(true);
    reads.received(LINK, [JSON.stringify({ jsonrpc: '2.0', id: 7, result: {} })]);
    expect(reads.waits(LINK, 7)).toBe(false);
  });
});

describe('the data of the server', () => {
  it('is what the last greeting named, and stays known for that server and device', () => {
    expect(reads.present(SERVER)).toEqual(SERVER);
    greet('data-1');
    expect(reads.dataEpoch(LINK)).toBe('data-1');
    reads.ended(LINK);
    expect(reads.dataEpoch(LINK)).toBeUndefined();
    expect(reads.present(SERVER)).toEqual({ ...SERVER, dataEpoch: 'data-1' });
    expect(reads.present({ ...SERVER, deviceId: 'laptop' })).toEqual({ ...SERVER, deviceId: 'laptop' });
    expect(reads.present(null)).toBeNull();
  });
});

describe('the version of a conversation', () => {
  const part = (offset: number, nextOffset: number | null, seq: number, snapshotId = 'copy') => exchange('conversations.snapshot',
    { conversationId: 'notes', offset, ...(offset > 0 && { snapshotId }) }, { snapshotId, data: 'e30=', nextOffset, now: nowOf({ seq }) });

  it('is read once its last part is there, as of the first', () => {
    part(0, 100, 9);
    expect(reads.version(LINK, 'notes')).toBeUndefined();
    part(100, null, 12);
    expect(reads.version(LINK, 'notes')).toEqual({ seq: 9, contentRevision: 23 });
  });

  it('is not read from parts whose first this connection never saw', () => {
    part(100, null, 12);
    expect(reads.version(LINK, 'notes')).toBeUndefined();
  });

  it('is forgotten with the connection', () => {
    part(0, null, 9);
    expect(reads.version(LINK, 'notes')).toEqual({ seq: 9, contentRevision: 23 });
    reads.ended(LINK);
    reads.opened(LINK, SERVER);
    expect(reads.version(LINK, 'notes')).toBeUndefined();
  });
});
