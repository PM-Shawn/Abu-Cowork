import type { ConversationSnapshot, InputPosition, InputRecord, Preparation } from '@abu/protocol';
import { describe, expect, it } from 'vitest';
import { projectLedger } from '@/core/session/ledgerReader';
import { LINE, nowOf } from '@/test/cloudOperations';
import type { ImageEditRequest } from '@/types/media';
import { copyFiles, waitingRows } from './copyMerge';

const DIGEST = 'a'.repeat(64);
const recordOf = (messageId: string, more: Partial<InputRecord> = {}): InputRecord => ({
  conversationId: 'notes', messageId, origin: [], source: 'user', hidden: false, digest: DIGEST,
  body: { content: `Words of ${messageId}`, timestamp: 5 }, attachments: [], fact: 'never', ...more,
});
const placeOf = (messageId: string, state: InputPosition['state'], more: Partial<InputPosition> = {}): InputPosition =>
  ({ messageId, state, position: 1, mine: false, ...more });

function snapshotOf(more: Partial<ConversationSnapshot> = {}): ConversationSnapshot {
  return {
    version: { seq: 1, contentRevision: 1 }, now: nowOf(), preparation: {}, hold: 'none', records: [], positions: [],
    files: { 'index.json': { version: 1, entries: {} }, 'messages.jsonl': '', 'stream-snapshot.json': null, 'checkpoint.json': null }, ...more,
  } as ConversationSnapshot;
}
const messagesOf = (snapshot: ConversationSnapshot) => projectLedger({ ledgerText: copyFiles(snapshot)['messages.jsonl'] }).messages;

describe('the messages of a copy', () => {
  const running = { run: 'm2', records: [recordOf('m2')], positions: [placeOf('m2', 'running', { runId: 'run-2' })] };
  const saved = JSON.stringify({ id: 'm1', role: 'user', content: 'Before', timestamp: 1 });

  it('end with the message of the run that no worker has saved yet', () => {
    for (const ledger of ['', saved, `${saved}\n`]) {
      const files = { ...snapshotOf().files, 'messages.jsonl': ledger };
      expect(messagesOf(snapshotOf({ ...running, files })).at(-1)).toMatchObject({ id: 'm2', role: 'user', content: 'Words of m2', timestamp: 5, loopId: 'run-2', runState: 'pending' });
      expect(messagesOf(snapshotOf({ ...running, files }))).toHaveLength(ledger ? 2 : 1);
    }
  });

  it('hold it once when the worker has saved it', () => {
    const own = JSON.stringify({ id: 'm2', role: 'user', content: 'Words of m2', timestamp: 5, loopId: 'run-2' });
    const snapshot = snapshotOf({ ...running, files: { ...snapshotOf().files, 'messages.jsonl': `${own}\n` } });
    expect(copyFiles(snapshot)).toBe(snapshot.files);
  });

  it('leave out a round of the goal, whose message the person did not write', () => {
    expect(messagesOf(snapshotOf({ ...running, records: [recordOf('m2', { hidden: true, source: 'goal' })] }))).toEqual([]);
  });

  it('name the image edit the message submits', () => {
    const edit = { id: 'edit' } as ImageEditRequest;
    expect(JSON.parse(copyFiles(snapshotOf(running), edit)['messages.jsonl'])).toMatchObject({ id: 'm2', imageEditRequest: edit });
  });
});

describe('the messages that wait', () => {
  const listed = (id: string, more = {}) => ({ id, text: `Words of ${id}`, timestamp: 5, ...more });
  const stateOf = (...queuedInputs: ReturnType<typeof listed>[]) => ({ status: 'finished' as const, queuedInputs });
  const copyOf = (more: Partial<ConversationSnapshot>) => ({ ...snapshotOf(more), line: LINE });
  const actions = (...args: Parameters<typeof waitingRows>) => waitingRows(...args).map(row => row.actions);

  it('can be sent, put back or dropped, each as the last snapshot has it', () => {
    const copy = copyOf({
      records: [recordOf('never'), recordOf('maybe', { fact: 'mayHaveRun', ranIn: 'notes' }), recordOf('queued')],
      positions: [placeOf('never', 'waiting'), placeOf('maybe', 'waiting'), placeOf('queued', 'queued')],
    });
    const state = stateOf(listed('never', { paused: true }), listed('maybe', { paused: true, mayHaveRun: true }), listed('queued'));
    expect(actions(state, copy, true)).toEqual([['send', 'return', 'drop'], ['resend', 'return', 'drop'], ['return', 'drop']]);
    expect(actions(state, copy, false)).toEqual([['return', 'drop'], ['return', 'drop'], ['return', 'drop']]);
    expect(waitingRows(state, copy, true)[1].record).toEqual(copy.records[1]);
  });

  it('can only be dropped while the snapshot does not know them as the list does', () => {
    const state = stateOf(listed('new'), listed('changed', { mayHaveRun: true }));
    const copy = copyOf({ records: [recordOf('changed')], positions: [placeOf('changed', 'waiting')] });
    expect(actions(state, copy, true)).toEqual([['drop'], ['drop']]);
    expect(actions(state, undefined, true)).toEqual([['drop'], ['drop']]);
  });

  it('keep an image edit out of the message field', () => {
    const attachments = [{ name: 'image-edit-source.png', size: 1, sha256: DIGEST }];
    const copy = copyOf({ records: [recordOf('edit', { attachments })], positions: [placeOf('edit', 'waiting')] });
    expect(actions(stateOf(listed('edit')), copy, true)).toEqual([['send', 'drop']]);
  });

  describe('for another preparation', () => {
    const preparation: Preparation = { message: { messageId: 'first', attempt: 1, retryAt: 9, reason: 'lowSpace' } };
    const copy = copyOf({
      preparation, records: [recordOf('first'), recordOf('second')],
      positions: [placeOf('first', 'queued', { runId: 'run-1' }), placeOf('second', 'queued')],
    });

    it('come first, though the list has the message as the one of the run', () => {
      const rows = waitingRows({ status: 'queued', activeInputId: 'first', queuedInputs: [listed('second')] }, copy, true);
      expect(rows).toMatchObject([{ id: 'first', text: 'Words of first', startsAgain: true, actions: ['return', 'drop'] }, { id: 'second' }]);
    });

    it('are over once the run has started, or another one is there', () => {
      expect(waitingRows({ status: 'running', activeInputId: 'first' }, copy, true)).toEqual([]);
      expect(waitingRows({ status: 'queued', activeInputId: 'other' }, copy, true)).toEqual([]);
    });
  });
});
