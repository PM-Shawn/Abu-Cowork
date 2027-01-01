import { describe, expect, it } from 'vitest';
import { methods, RpcErrorCode, type InputRecord } from '../../../protocol/src/index.ts';
import { CASES } from '../../../protocol/src/model/cases.ts';
import { MODEL, runSequence } from '../../../protocol/src/model/runner.ts';
import { DEVICES, type Op, type World } from '../../../protocol/src/model/types.ts';
import { answerTo, LINE, newOperation, nowOf, uuid } from '../../test/cloudOperations';
import {
  acceptedAfter, changedOperation as changedAfter, checkTarget, concludedOperation, copiedOffer, endedWith, goesWithCopy, GOVERNED_METHODS, handedOver, isOnLine,
  messageTaken, movedOn, movedPaths, nextOperation, offerOf, OPERATION_KINDS,openedOperation, requestEvent, restoreOf, takenOffer, taskIsThere, untakenOffer, writtenOperation,
  type Answers, type LocalOffer, type NewOperation, type Operation, type OperationChange, type OperationEvent, type OperationKind,
} from './operations';

/** The record after a step on a computer that has no server and has read no answer. */
const changedOperation = (op: Operation, change: OperationChange) => changedAfter(op, change, {}, null);

const opened = (value: NewOperation, position = 1) => openedOperation(value, position, uuid(900 + position));
const KINDS = Object.keys(OPERATION_KINDS) as OperationKind[];
const TARGET_OF: Partial<Record<string, OperationKind>> = { resendInterrupted: 'decideInput', dropInterrupted: 'decideInput' };
/** The kind of the model whose records are of this computer alone. */
const ELSEWHERE = 'localRun';

/** Runs every named case of the model, with a look at the world before and after each step of it. */
function eachStep(look: (before: World, after: World, action: { t: string }) => void): void {
  const api: typeof MODEL = { ...MODEL, step: (world, action) => {
    const after = MODEL.step(world, action);
    if (after) look(world, after, action);
    return after;
  } };
  for (const named of CASES) runSequence(named, api);
}

describe('the steps of a record', () => {
  it('has every change of state the model goes through', { timeout: 120_000 }, () => {
    const seen = new Set<string>();
    eachStep((before, after) => {
      for (const device of DEVICES) {
        const earlier = new Map(before.devices[device].ops.map(op => [op.id, op]));
        for (const op of after.devices[device].ops) {
          const from = earlier.get(op.id);
          if (from && !op.closed && from.state !== op.state && op.kind !== ELSEWHERE) seen.add(`${op.kind} ${from.state} ${op.state}`);
        }
      }
    });
    const has = (kind: OperationKind, from: string, to: string) => OPERATION_KINDS[kind].changes.some(([, a, b]) => a === from && b === to);
    const missing = [...seen].filter(change => {
      const [name, from, to] = change.split(' ');
      const kind = TARGET_OF[name] ?? name as OperationKind;
      // The model saves the package or the backup and asks, and keeps a refusal and shows it, in one step each.
      const between = { 'toCloud prepared asked': 'packed', 'backupSaved saving asked': 'prepared', 'followUp asked refused': 'concluded' }[change];
      return between ? !has(kind, from, between) || !has(kind, between, to) : !has(kind, from, to);
    });
    // The model calls it `uploading` while the files of a message to put back in the composer are fetched
    // from the server. That only reads, and the record waits in `prepared` for it.
    const fetching = ['revoke', 'dropInterrupted'].flatMap(kind => [`${kind} prepared uploading`, `${kind} uploading prepared`]);
    expect(missing.sort()).toEqual(fetching.sort());
    expect(seen.size).toBeGreaterThan(10);
  });

  it('goes on with the record the model sends for', { timeout: 120_000 }, () => {
    let compared = 0;
    eachStep((before, after, action) => {
      if (action.t !== 'drive' || after.requests.length <= before.requests.length) return;
      const { from, opId } = after.requests.at(-1)!;
      const ops = before.devices[from].ops.filter(op => !op.closed && !['releaseUpload', 'backupSaved', 'restoreFiles', ELSEWHERE].includes(op.kind));
      const sending = ops.find(op => op.id === opId);
      if (!sending) return;
      const records = ops.map((op: Op) => ({ opId: op.id, subject: op.conversationId, targetOpId: op.targetOp ?? undefined }) as Operation);
      expect(nextOperation(records, sending.conversationId)?.opId).toBe(opId);
      compared += 1;
    });
    expect(compared).toBeGreaterThan(100);
  });

  it.each(KINDS)('takes the steps of %s and no other', kind => {
    const { changes } = OPERATION_KINDS[kind];
    const states = new Set(changes.flatMap(([, from, to]) => [from, to]));
    const events = new Set(KINDS.flatMap(name => OPERATION_KINDS[name].changes.map(([event]) => event as OperationEvent)));
    const base = opened(newOperation(kind, 1, kind === 'createTask' ? { upload: { key: uuid(50) } } : {}));
    expect(states).toContain(base.state);
    for (const state of states) {
      for (const event of events) {
        for (const packed of [false, true]) {
          const op: Operation = { ...base, state, params: { ...base.params, ...(packed && { packageSha256: 'a'.repeat(64) }) } };
          const allowed = changes.filter(([name, from]) => name === event && from === state).map(([, , to]) => to);
          if (allowed.length === 0) expect(() => movedOn(op, event)).toThrow(`in ${state} takes no ${event}`);
          else {
            const to = allowed.length === 1 ? allowed[0] : packed ? 'packed' : 'prepared';
            expect(movedOn(op, event)).toEqual({ ...op, state: to, version: 2 });
          }
        }
      }
    }
  });
});

describe('a new record', () => {
  it.each(KINDS)('starts a record of %s with the whole of its request', kind => {
    const value = newOperation(kind, 1, kind === 'createTask' ? { upload: { key: uuid(50) } } : {});
    const op = opened(value);
    const starts: Partial<Record<OperationKind, string>> = { toDevice: 'requested', backupSaved: 'saving', restoreFiles: 'restoring' };
    expect(op).toMatchObject({ version: 1, state: starts[kind] ?? 'prepared', params: value.params });
    expect(op.subject).toBe({ releaseUpload: `upload:${uuid(1)}`, backupSaved: 'backup:backup' }[kind as string] ?? 'notes');
    expect(op.askedAt ?? op.publishedAt ?? op.outcome).toBeUndefined();
  });

  it.each(KINDS.flatMap(kind => OPERATION_KINDS[kind].required.map(name => [kind, name] as const)))('refuses a record of %s without %s', (kind, name) => {
    const value = newOperation(kind, 1, kind === 'createTask' ? { upload: { key: uuid(50) } } : {});
    const params = Object.fromEntries(Object.entries(value.params).filter(([key]) => key !== name));
    expect(() => opened({ ...value, params })).toThrow();
  });

  it('refuses a method of another kind, parameters the protocol refuses, and files where none are sent', () => {
    expect(() => opened({ ...newOperation('followUp', 1), method: 'tasks.stop' })).toThrow('does not ask for tasks.stop');
    expect(() => opened(newOperation('decideInput', 1, { params: { conversationId: 'notes', clientRequestId: uuid(1) } }))).toThrow();
    expect(() => opened(newOperation('stopTask', 1, { upload: {} }))).toThrow('has no files');
  });

  it('names the conversation of this computer for a move to the cloud, and for no other record', () => {
    expect(opened(newOperation('toCloud', 1, { handOver: { localId: 'here', unfinishedTurn: true, armedGoalId: 'goal' } })).handOver)
      .toEqual({ localId: 'here', unfinishedTurn: true, armedGoalId: 'goal' });
    expect(() => opened(newOperation('toCloud', 1, { handOver: undefined }))).toThrow('names the conversation it takes along');
    expect(() => opened(newOperation('toDevice', 1, { handOver: { localId: 'here' } }))).toThrow('names the conversation it takes along');
  });

  it('lists as governed only methods of the protocol, and never a release of an upload', () => {
    for (const method of GOVERNED_METHODS) expect(Object.hasOwn(methods, method), method).toBe(true);
    expect(GOVERNED_METHODS.has('uploads.release')).toBe(false);
    expect(GOVERNED_METHODS.has('handoff.toDevice.complete')).toBe(true);
  });

  const local = { conversationId: 'here', content: 'Words of P', timestamp: 1, text: 'Words of P', imagePaths: [], filePaths: [], folderPath: null };

  it.each(KINDS)('keeps a message of the person only where %s brings one', kind => {
    const value = newOperation(kind, 1, { local, ...(kind === 'createTask' && { upload: { key: uuid(50) } }) });
    if (!['createTask', 'followUp', 'setGoal'].includes(kind)) {
      expect(() => opened(value)).toThrow('keeps no message');
      return;
    }
    const op = opened(value);
    expect(offerOf(op)).toEqual({
      opId: op.opId, messageId: 'P', task: local,
      ...(kind !== 'createTask' && { origin: { line: LINE, conversationId: 'notes' } }),
    });
  });

  it('keeps the message that is taken back from the queue of the server, and offers it to the person', () => {
    const decided = newOperation('decideInput', 1);
    const back = { ...decided, params: { ...decided.params, decision: 'return' } };
    expect(() => opened(back)).toThrow('keeps the message it takes back');
    const op = opened({ ...back, local });
    expect(offerOf(op)).toEqual({ opId: op.opId, messageId: 'P', task: local, origin: { line: LINE, conversationId: 'notes' } });
  });

  it('leaves to records every request that starts, stops or withdraws work', () => {
    for (const kind of KINDS) {
      expect(GOVERNED_METHODS.has(newOperation(kind, 1).method), kind).toBe(kind !== 'releaseUpload');
    }
    for (const method of ['handoff.toCloud.revoke', 'handoff.toDevice.revoke', 'handoff.toDevice.complete', 'goals.resume', 'tasks.rerun']) {
      expect(GOVERNED_METHODS.has(method), method).toBe(true);
    }
  });
});

describe('taking a record back', () => {
  const followUp = opened(newOperation('followUp', 1));
  const revoke = (more: Partial<NewOperation> = {}) => opened(newOperation('revoke', 2, { targetOpId: followUp.opId, then: 'return', ...more }), 2);

  it('names the request of an open record', () => {
    expect(() => checkTarget([followUp], revoke())).not.toThrow();
    const other = { ...newOperation('revoke', 2).params, sourceRequestId: uuid(7) };
    expect(() => checkTarget([followUp], revoke({ params: other }))).toThrow('names the request');
    expect(() => checkTarget([followUp], revoke({ line: { ...followUp.line, dataEpoch: 'data-2' } }))).toThrow('names the request');
    expect(() => checkTarget([], revoke())).toThrow('names a record that is open');
    expect(() => checkTarget([followUp, revoke()], { ...revoke(), opId: uuid(103) })).toThrow('taken back already');
    expect(() => checkTarget([{ ...followUp, state: 'concluded' }], revoke())).toThrow('already has its answer');
  });

  it('is the way on past a message whose files cannot be sent, as are requests that bring no message', () => {
    const blocked: Operation = { ...followUp, state: 'blocked', problem: 'noSpace' };
    const later = opened(newOperation('followUp', 3), 3);
    const stop = opened(newOperation('stopTask', 4), 4);
    expect(nextOperation([blocked, later], 'notes')).toBe(blocked);
    expect(nextOperation([blocked, later, stop], 'notes')).toBe(stop);
    expect(nextOperation([followUp, later, stop], 'notes')).toBe(followUp);
    const back = revoke();
    expect(nextOperation([blocked, stop, back], 'notes')).toBe(back);
  });

  it('waits for the files of an earlier rerun, which go back before anything else of the conversation', () => {
    const restore = opened(newOperation('restoreFiles', 3), 3);
    expect(nextOperation([followUp, revoke(), restore], 'notes')).toBe(restore);
    expect(nextOperation([followUp, { ...restore, subject: 'other' }], 'notes')).toBe(followUp);
  });

  it('goes before the record it takes back, and asks nothing when that one never left', () => {
    const all = [followUp, opened(newOperation('stopTask', 3), 3), revoke()];
    expect(nextOperation(all, 'notes')).toBe(all[2]);
    expect(requestEvent(all, all[2], 'inputs.revoke')).toBeUndefined();
    expect(endedWith(all, all[2])).toEqual({ ended: [followUp, all[2]], left: [] });
    const asked = writtenOperation(followUp, 'ask', 5);
    expect(requestEvent([asked, all[2]], all[2], 'inputs.revoke')).toBe('ask');
    expect(endedWith([asked, all[2]], all[2])).toBeUndefined();
    expect(endedWith([{ ...asked, state: 'concluded' }, all[2]], { ...asked, state: 'concluded' })).toBeUndefined();
  });

  it('lets the server drop the upload of a record it did not take', () => {
    const upload = { key: uuid(50), id: 'upload-1', done: true };
    const target: Operation = { ...opened(newOperation('createTask', 1, { upload: { key: uuid(50) } })), upload, publishedAt: 5, askedAt: 6, state: 'asked' };
    const answered = (input: string): Operation => ({ ...revoke(), state: 'concluded', outcome: { accepted: true, answer: { input } } });
    expect(endedWith([target, answered('withdrawn')], answered('withdrawn'))?.left).toEqual([target]);
    expect(endedWith([target, answered('committed')], answered('committed'))?.left).toEqual([]);
    const done = (accepted: boolean): Operation => ({ ...target, state: 'concluded', outcome: { accepted, answer: {} } });
    expect(endedWith([done(false)], done(false))?.left).toEqual([done(false)]);
    expect(endedWith([done(true)], done(true))?.left).toEqual([]);
  });

  it('asks no server to drop the upload of a move when that server is not the connected one', () => {
    const upload = { key: uuid(50), id: 'upload-1', done: true };
    const move: Operation = { ...opened(newOperation('toCloud', 1, { upload: { key: uuid(50) } })), upload, publishedAt: 5, state: 'uploading' };
    const left = changedOperation(move, { event: 'lineLeft' });
    expect(left).toMatchObject({ state: 'concluded', outcome: { accepted: false, answer: {} } });
    expect(endedWith([left], left)).toEqual({ ended: [left], left: [] });
    const refused: Operation = { ...move, state: 'concluded', outcome: { accepted: false, answer: {}, now: nowOf() } };
    expect(endedWith([refused], refused)?.left).toEqual([refused]);
  });

  it('knows from either answer whether the server took a conversation', () => {
    const move: Operation = { ...opened(newOperation('toCloud', 1)), state: 'asked' };
    const answered = (target: string, deleted = false): Operation =>
      ({ ...revoke(), state: 'concluded', outcome: { accepted: true, answer: { target }, now: nowOf({ deleted }) } });
    const own = (accepted: boolean): Operation => ({ ...move, state: 'concluded', outcome: { accepted, answer: {}, now: nowOf() } });
    expect([own(true), own(false)].map(op => handedOver(op, undefined))).toEqual([true, false]);
    expect(['accepted', 'neverReceived', 'refused'].map(target => handedOver(move, answered(target)))).toEqual([true, false, false]);
    expect([answered('accepted'), answered('accepted', true)].map(op => taskIsThere(move, op))).toEqual([true, false]);
    // Its end without any answer: it was taken back before anything of it left.
    expect(handedOver(opened(newOperation('toCloud', 1)), { ...revoke(), state: 'prepared' })).toBe(false);
  });
});

describe('a message the server took', () => {
  const RECORD = newOperation('followUp', 1).params.record as InputRecord;
  const local = { conversationId: 'here', content: 'Words of P', timestamp: 1, text: 'Words of P', imagePaths: [], filePaths: [], folderPath: null };
  const message = opened(newOperation('followUp', 1, { local }));
  const answered = (accepted: boolean, fact = 'never', now = nowOf()): Operation =>
    ({ ...message, state: 'concluded', outcome: { accepted, answer: { record: { fact } }, now } });
  const revoked = (input: string): Operation => ({
    ...opened(newOperation('revoke', 2, { targetOpId: message.opId, then: 'return' }), 2), state: 'concluded',
    outcome: { accepted: true, answer: { input }, now: nowOf({ seq: 12 }) },
  });

  it('is known from its own answer or that of its revoke', () => {
    expect([answered(true), answered(false)].map(op => messageTaken(op, undefined))).toEqual([true, false]);
    expect(['committed', 'withdrawn', 'neverReceived'].map(input => messageTaken(message, revoked(input)))).toEqual([true, false, false]);
    expect(messageTaken({ ...opened(newOperation('stopTask', 1)), outcome: { accepted: true, answer: {}, now: nowOf() } }, undefined)).toBe(false);
  });

  it('counts as never taken when it was deleted there before a run had it', () => {
    const gone = nowOf({ writer: 'none', deleted: true });
    expect(messageTaken(answered(true, 'never', gone), undefined)).toBe(false);
    expect(messageTaken(answered(true, 'mayHaveRun', gone), undefined)).toBe(true);
  });

  it('may have run from then on, and names where', () => {
    const ran = { ...RECORD, fact: 'mayHaveRun', ranIn: 'notes' };
    expect(takenOffer(answered(true), undefined, RECORD, false)).toEqual({
      ...offerOf(message), task: { ...local, record: ran }, accepted: { line: LINE, conversationId: 'notes', seq: 9 },
    });
    expect(takenOffer(message, revoked('committed'), RECORD, false).accepted).toMatchObject({ seq: 12 });
    expect(takenOffer(answered(true), undefined, { ...RECORD, fact: 'mayHaveRun', ranIn: 'elsewhere' }, true))
      .toEqual({ ...offerOf(message), task: { ...local, record: { ...ran, ranIn: 'elsewhere' } } });
  });

  it('is kept until the copy on this computer shows it, or cannot show it any more', () => {
    const kept = takenOffer(answered(true), undefined, RECORD, false);
    const copy = { line: LINE, conversationId: 'notes', messageIds: ['other'] };
    expect(acceptedAfter(kept, { ...copy, messageIds: ['other', 'P'] })).toBe('shown');
    expect(acceptedAfter(kept, { ...copy, messageIds: ['steer-P'] })).toBe('shown');
    expect(acceptedAfter(kept, copy)).toBe('kept');
    // A copy read before the server took the message, and one that still has it waiting.
    expect(acceptedAfter(kept, { ...copy, held: [], seq: 8 })).toBe('kept');
    expect(acceptedAfter(kept, { ...copy, held: ['P'], seq: 9 })).toBe('kept');
    expect(acceptedAfter(kept, { ...copy, held: [], seq: 9 })).toBe('shown');
    expect(acceptedAfter(kept, { ...copy, line: { ...LINE, dataEpoch: 'data-2' }, held: [], seq: 99 })).toBe('offered');
    expect(acceptedAfter(kept, { ...copy, conversationId: 'another' })).toBe('offered');
  });
});

describe('a record of server data this computer has left', () => {
  it.each(KINDS.filter(kind => kind !== 'createTask' && kind !== 'toCloud'))('ends without an answer, whether its request had gone out or not (%s)', kind => {
    const op = opened(newOperation(kind, 1, kind === 'revoke' ? { targetOpId: uuid(9), then: 'return' } : {}));
    const first: Partial<Record<OperationKind, OperationChange>> = { backupSaved: { event: 'fileSaved' }, restoreFiles: { event: 'filesRestored', files: [] } };
    const ready = first[kind] ? changedOperation(op, first[kind]) : op;
    for (const before of [op, writtenOperation(ready, 'ask', 5)]) {
      expect(changedOperation(before, { event: 'lineLeft' })).toMatchObject({ state: 'concluded', outcome: { accepted: false, answer: {}, left: true } });
    }
  });

  it('keeps a task of its own for the person, who sends it anew or runs it here', () => {
    expect(() => changedOperation(opened(newOperation('createTask', 1)), { event: 'lineLeft' })).toThrow();
  });

  it('offers its message as one that may have run once the request had gone out', () => {
    const local = { conversationId: 'here', content: 'Words of P', timestamp: 1, text: 'Words of P', imagePaths: [], filePaths: [], folderPath: null };
    const recordOf = (op: Operation) => op.params.record as InputRecord;
    const message = opened(newOperation('followUp', 1, { local }));
    const left = (op: Operation) => changedOperation(op, { event: 'lineLeft' });
    expect(untakenOffer(left(message), undefined, recordOf).task.record).toBeUndefined();
    const asked = writtenOperation(message, 'ask', 5);
    const mayHaveRun = { messageId: 'P', fact: 'mayHaveRun', ranIn: 'notes' };
    expect(untakenOffer(left(asked), undefined, recordOf).task.record).toMatchObject(mayHaveRun);
    const revoke = left(opened(newOperation('revoke', 2, { targetOpId: message.opId, then: 'return' }), 2));
    expect(untakenOffer(asked, revoke, recordOf).task.record).toMatchObject(mayHaveRun);
    // The server's own word that it did not take the message.
    const refused: Operation = { ...asked, state: 'concluded', outcome: { accepted: false, answer: { code: -32004 } } };
    expect(untakenOffer(refused, undefined, recordOf).task.record).toBeUndefined();
  });

  it('is told from one of the present data by all that is known of that', () => {
    const { dataEpoch: _dataEpoch, ...paired } = LINE;
    expect([LINE, paired].map(line => isOnLine(line, LINE))).toEqual([true, true]);
    expect([null, { ...LINE, dataEpoch: 'data-2' }, { ...paired, deviceId: 'laptop' }, { ...paired, serverId: 'home' }].map(line => isOnLine(line, LINE)))
      .toEqual([false, false, false, false]);
  });
});

describe('a message in a copy of its conversation', () => {
  const folders = { from: '/data/conversations/notes', to: '/data/conversations/copy' };
  const task = { conversationId: 'notes', content: 'Words', timestamp: 1, text: 'Words', imagePaths: [], filePaths: [`${folders.from}/outputs/a.txt`], folderPath: '/home/project' };
  const offer: LocalOffer = { opId: uuid(1), messageId: 'P', origin: { line: LINE, conversationId: 'notes' }, aside: true, task };

  it('names the files of the copy wherever a path of the conversation stands, on every system', () => {
    const value = { text: `See ${folders.from}/a.txt and ${folders.from}/b.txt`, deep: [{ path: `${folders.from}/c`, size: 1, none: null }], other: '/data/conversations/notes-2/a' };
    expect(movedPaths(value, folders)).toEqual({
      text: `See ${folders.to}/a.txt and ${folders.to}/b.txt`, deep: [{ path: `${folders.to}/c`, size: 1, none: null }], other: '/data/conversations/notes-2/a',
    });
    const windows = { from: 'C:\\data\\notes', to: 'C:\\data\\$&copy' };
    expect(movedPaths(['C:\\data\\notes\\a', 'C:/data/notes/a'], windows)).toEqual(['C:\\data\\$&copy\\a', 'C:/data/$&copy/a']);
  });

  it('goes with it unless the present data holds it, the server took it, or it is a task of its own', () => {
    expect(goesWithCopy(offer, { ...LINE, dataEpoch: 'data-2' })).toBe(true);
    expect(goesWithCopy(offer, LINE)).toBe(false);
    expect(goesWithCopy(offer, undefined)).toBe(true);
    expect(goesWithCopy({ ...offer, origin: undefined }, LINE)).toBe(true);
    expect(goesWithCopy({ ...offer, accepted: { line: LINE, conversationId: 'notes', seq: 1 } }, undefined)).toBe(false);
    expect(goesWithCopy({ opId: uuid(1), messageId: 'P', task }, undefined)).toBe(false);
  });

  it('is a message of the copy, out of the message field', () => {
    expect(copiedOffer({ ...offer, aside: undefined, editing: true }, 'copy', 'Q', folders)).toEqual({
      ...offer, messageId: 'Q', task: { ...task, conversationId: 'copy', filePaths: [`${folders.to}/outputs/a.txt`] },
    });
  });
});

describe('a record that gives files back', () => {
  const { ownFiles } = newOperation('restoreFiles', 1);

  it('names the files, as no other record does but the rerun they come from', () => {
    expect(() => opened(newOperation('restoreFiles', 1, { ownFiles: undefined }))).toThrow('names them');
    expect(() => opened(newOperation('restoreFiles', 1, { ownFiles: { ...ownFiles!, files: [] } }))).toThrow('names them');
    expect(() => opened(newOperation('followUp', 1, { ownFiles }))).toThrow('names them');
    const outside = { ...ownFiles!, files: [{ ...ownFiles!.files[0], now: { kind: 'file', sha256: 'short' } }] } as typeof ownFiles;
    expect(() => opened(newOperation('restoreFiles', 1, { ownFiles: outside }))).toThrow();
  });

  it('follows the rerun under a request of its own, and says what became of each file', () => {
    const rerun = { ...opened(newOperation('followUp', 1)), ownFiles };
    const op = openedOperation(restoreOf(rerun), 2, uuid(902));
    expect(op).toMatchObject({ kind: 'restoreFiles', state: 'restoring', subject: 'notes', line: rerun.line, ownFiles, params: { rerunRequestId: rerun.params.clientRequestId, files: [] } });
    const files = [{ path: 'a.md', outcome: 'kept' as const }];
    expect(changedOperation(op, { event: 'filesRestored', files })).toMatchObject({ state: 'prepared', params: { files } });
  });
});

describe('a request to take back a conversation', () => {
  it('says of a conversation taken back that its files were written, once they were', () => {
    const asked = writtenOperation(opened(newOperation('reclaim', 1)), 'ask', 5);
    expect(() => changedOperation(asked, { event: 'filesInstalled' })).toThrow();
    const taken = concludedOperation(asked, { own: { method: asked.method, result: answerTo(asked.method) } });
    expect(taken.installed).toBeUndefined();
    expect(changedOperation(taken, { event: 'filesInstalled' })).toMatchObject({ state: 'concluded', installed: true });
  });
});

describe('an answer', () => {
  const asked = writtenOperation(opened(newOperation('stopTask', 1)), 'ask', 5);

  it('keeps the first time a request went out', () => {
    expect(writtenOperation(asked, 'ask', 9)).toMatchObject({ askedAt: 5, version: 3 });
    const uploading = writtenOperation(opened(newOperation('followUp', 1, { upload: {} })), 'publish', 5);
    expect(writtenOperation(uploading, 'publish', 9).publishedAt).toBe(5);
    expect(uploading.askedAt).toBeUndefined();
  });

  it('is kept only when it is about the data of the record', () => {
    const conclude = (now: ReturnType<typeof nowOf>) => concludedOperation(asked, { own: { method: asked.method, result: answerTo(asked.method, { now }) } });
    expect(conclude(nowOf())).toMatchObject({ state: 'concluded', outcome: { accepted: true } });
    expect(() => conclude(nowOf({ dataEpoch: 'data-2' }))).toThrow('another data line');
    expect(() => conclude(nowOf({ pairing: { deviceId: 'another', pairedAt: 1 } }))).toThrow('another data line');
  });

  describe('of the server', () => {
    const sent = (kind: OperationKind, more: Partial<NewOperation> = {}) => writtenOperation(opened(newOperation(kind, 1, more)), 'ask', 5);
    const NONE = 'no answer that ends';
    const refused = (method: string, code: number) => ({ own: { method, refusal: { code, message: 'Refused' } } });
    const result = (method: string, more?: object) => ({ own: { method, result: answerTo(method, more) } });

    it.each<[string, Operation, Answers, boolean]>([
      ['a deletion refused in its answer', sent('deleteConversation'), result('conversations.delete', { result: 'refused' }), false],
      ['a deletion of what is gone', sent('deleteConversation'), result('conversations.delete', { result: 'alreadyDeleted' }), true],
      ['a conversation another computer has', sent('reclaim'), { own: { method: 'handoff.reclaim', result: { place: 'elsewhere', replayed: false, now: nowOf() } } }, false],
      ['files the server no longer waits for', sent('releaseUpload'), refused('uploads.release', RpcErrorCode.notFound), false],
      ['a goal that goes on, whose answer has no state', sent('setGoal'), { own: { method: 'goals.resume', result: { ok: false, error: 'invalid-transition', phase: 'complete' } } }, false],
      ['a message the person took back', sent('followUp'), refused('tasks.send', RpcErrorCode.createAbandoned), false],
      ['a message to run again whose conversation changed', sent('followUp'), refused('tasks.rerun', RpcErrorCode.requestConflict), false],
      ['a message to run again whose files are gone', sent('followUp'), refused('tasks.rerun', RpcErrorCode.attachmentsGone), false],
    ])('ends the record: %s', (_name, op, answers, accepted) => {
      expect(concludedOperation(op, answers)).toMatchObject({ state: 'concluded', outcome: { accepted } });
    });

    const uploading = { ...sent('followUp'), upload: { key: uuid(50), done: true } } as Operation;
    it.each<[string, Operation, Answers]>([
      ['nothing was read', sent('stopTask'), {}],
      ['the files have to go up again', uploading, refused('tasks.rerun', RpcErrorCode.attachmentsGone)],
      ['a new task can still be taken', sent('createTask', { params: { ...newOperation('createTask', 1).params, workspace: { kind: 'empty' } } }), refused('tasks.create', RpcErrorCode.notFound)],
      ['the upload is still being written', sent('releaseUpload'), result('uploads.release', { state: 'busy' })],
      ['a revoke never ends with a refusal', sent('revoke', { targetOpId: uuid(9), then: 'return' }), refused('inputs.revoke', RpcErrorCode.notFound)],
    ])('leaves the record open: %s', (_name, op, answers) => {
      expect(() => concludedOperation(op, answers)).toThrow(NONE);
    });

    it('says where the conversation is, else it is no answer', () => {
      expect(() => concludedOperation(sent('stopTask'), { own: { method: 'tasks.stop', result: { ok: true } } })).toThrow();
    });

    it('ends a request to take back a conversation whose answer was lost only once it can no longer be carried out', () => {
      const op = sent('reclaim');
      const unknown = (now: object) => concludedOperation(op, { recorded: { known: false, revoked: false, now: nowOf(now) } });
      expect(() => unknown({ writer: 'stale' })).toThrow(NONE);
      for (const now of [{ deleted: true, writer: 'none' }, { writer: 'other' }, { writer: 'stale', seq: 10 }, { writer: 'callerStale', contentRevision: 24 }] as const) {
        expect(unknown(now)).toMatchObject({ outcome: { accepted: false, answer: {} } });
      }
      const recorded = { known: true, seq: 10, kind: 'reclaim', now: nowOf({ writer: 'caller' }) } as const;
      expect(concludedOperation(op, { recorded: { ...recorded, outcome: 'accepted', result: answerTo('handoff.reclaim') as never } })).toMatchObject({ outcome: { accepted: true, answer: { place: 'taken' } } });
      expect(concludedOperation(op, { recorded: { ...recorded, outcome: 'refused', refusalCode: -32004 } })).toMatchObject({ outcome: { accepted: false, answer: { code: -32004 } } });
    });

    it('ends no other record by what the server recorded', () => {
      const recorded = { known: true, seq: 10, kind: 'stop', now: nowOf(), outcome: 'accepted', result: answerTo('tasks.stop') as never } as const;
      expect(() => concludedOperation(sent('stopTask'), { recorded })).toThrow(NONE);
      expect(() => concludedOperation(sent('toDevice'), { recorded: { known: false, revoked: false, now: nowOf() } })).toThrow(NONE);
    });
  });

  it('ends an upload only once the server has named it', () => {
    const uploading = writtenOperation(opened(newOperation('createTask', 1, { upload: { key: uuid(50) } })), 'publish', 5);
    expect(() => changedOperation(uploading, { event: 'uploadDone' })).toThrow('has not named');
    const blocked = changedOperation(uploading, { event: 'uploadBlocked', problem: 'noSpace' });
    expect(blocked).toMatchObject({ state: 'blocked', problem: 'noSpace' });
    expect(changedOperation(blocked, { event: 'retryUpload' })).toMatchObject({ state: 'prepared', problem: undefined });
  });
});
