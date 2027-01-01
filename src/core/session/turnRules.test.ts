import { describe, expect, it } from 'vitest';
import {
  chainsOf, judgeFile, MAX_TURN_FILES, putIndexEntry, turnChangesOf, turnsOverCopyLimit,
  type DeletedTurn, type JudgeAccess, type RecordedSide, type TurnIndex, type TurnIndexEntry,
} from './turnRules';
import { createTurnUndoRecord, type TurnUndoEntry, type TurnUndoRecord } from './turnUndoRecord';

const PATH = '/workspace/plan.md';
const ENTRY: TurnIndexEntry = { total: 1, added: 1, deleted: 0, firstFile: 'plan.md', files: [{ path: PATH, display: 'plan.md', status: 'modified' }] };

/** A side by a short name: null for no file. */
const side = (content: string | null): RecordedSide => (content === null ? { kind: 'absent', sha256: undefined } : { kind: 'file', sha256: content });

function entryOf(before: string | null, after: string | null, more: Partial<TurnUndoEntry> = {}): TurnUndoEntry {
  return {
    path: PATH, hash: '0123456789abcdef', before: side(before).kind, after: side(after).kind,
    ...(before !== null && { beforeSha256: before }), ...(after !== null && { afterSha256: after }), ...more,
  };
}

function turn(loopId: string, record: TurnUndoRecord | null): DeletedTurn {
  return { loopId, files: [{ path: PATH, display: 'plan.md', status: 'modified' }], record };
}

const changed = (loopId: string, before: string | null, after: string | null) => turn(loopId, createTurnUndoRecord(loopId, [entryOf(before, after)], []));

async function judge(turns: DeletedTurn[], holds: string | null, more: Partial<JudgeAccess<string | null>> = {}) {
  const [chain] = chainsOf(turns);
  return judgeFile<string | null>(chain, {
    folderExists: async () => true,
    read: async () => holds,
    holds: async (current, wanted) => (wanted.kind === 'absent' ? current === null : current === wanted.sha256),
    hasBeforeCopy: async () => true,
    authorize: async () => true,
    ...more,
  });
}

describe('judging a file by the turns that changed it', () => {
  it('goes back to what it held before the first turn', async () => {
    expect(await judge([changed('r1', 'one', 'two'), changed('r2', 'two', 'three')], 'three')).toMatchObject({ verdict: 'restore', target: side('one') });
    expect(await judge([changed('r1', null, 'two')], 'two')).toMatchObject({ verdict: 'restore', target: side(null) });
  });

  it('starts from what an undo wrote', async () => {
    const undone: TurnUndoRecord = { ...createTurnUndoRecord('r1', [entryOf('one', 'two', { last: 'done' })], []), state: 'undone' };
    expect(await judge([turn('r1', undone), changed('r2', 'one', 'three')], 'three')).toMatchObject({ verdict: 'restore', target: side('one') });
    expect(await judge([turn('r1', undone)], 'one')).toMatchObject({ verdict: 'in-place' });
  });

  it.each([
    ['changed between the turns', [changed('r1', 'one', 'two'), changed('r2', 'by hand', 'three')], 'three', {}, 'changed-since'],
    ['changed after the last turn', [changed('r1', 'one', 'two')], 'by hand', {}, 'changed-since'],
    ['has lost its copy', [changed('r1', 'one', 'two')], 'two', { hasBeforeCopy: async () => false }, 'changed-since'],
    ['was changed by a command as well', [changed('r1', 'one', 'two'), turn('r2', createTurnUndoRecord('r2', [], []))], 'two', {}, 'by-command'],
    ['was too large in one turn', [turn('r1', createTurnUndoRecord('r1', [], [PATH]))], 'two', {}, 'too-large'],
    ['has no folder any more', [changed('r1', 'one', 'two')], 'two', { folderExists: async () => false }, 'folder-gone'],
    ['may not be written', [changed('r1', 'one', 'two')], 'two', { authorize: async () => false }, 'not-authorized'],
  ] as const)('leaves a file that %s', async (_, turns, holds, more, reason) => {
    expect(await judge([...turns], holds, more)).toMatchObject({ verdict: 'skip', reason });
  });

  it('says nothing of a file one of whose turns has no record', async () => {
    expect(await judge([changed('r1', 'one', 'two'), turn('r2', null)], 'two')).toBeNull();
  });
});

describe('the copy limit', () => {
  const marks = (copyBytes: number, writeBack = false) => ({ restorable: 1, undone: false, copyBytes, writeBack });

  it('takes the turns settled longest ago first, and leaves write-backs alone', () => {
    const index: TurnIndex = {};
    putIndexEntry(index, 'wb', ENTRY, marks(1000, true));
    putIndexEntry(index, 'r1', ENTRY, marks(40));
    putIndexEntry(index, 'r2', ENTRY, marks(40));
    putIndexEntry(index, 'r3', ENTRY, marks(40));
    expect(turnsOverCopyLimit(index, 120)).toEqual([]);
    expect(turnsOverCopyLimit(index, 119)).toEqual(['r1']);
    expect(turnsOverCopyLimit(index, 79)).toEqual(['r1', 'r2']);
  });

  it('keeps the place of a turn that is saved again', () => {
    const index: TurnIndex = {};
    putIndexEntry(index, 'r1', ENTRY, marks(40));
    putIndexEntry(index, 'r2', ENTRY, marks(40));
    putIndexEntry(index, 'r1', ENTRY, marks(40));
    expect(index.r1.settledAt).toBe(1);
  });
});

it('counts every changed file and keeps the first of them by name', () => {
  const files = Array.from({ length: MAX_TURN_FILES + 2 }, (_, n) => {
    const display = `f${String(MAX_TURN_FILES + 2 - n).padStart(4, '0')}`;
    return { path: `/workspace/${display}`, display, status: 'created' as const, added: 2, deleted: 0 };
  });
  const saved = turnChangesOf('r1', files);
  expect(saved).toMatchObject({ total: MAX_TURN_FILES + 2, moreFiles: 2, added: (MAX_TURN_FILES + 2) * 2, deleted: 0 });
  expect(saved.files).toHaveLength(MAX_TURN_FILES);
  expect(saved.files[0].display).toBe('f0001');
});
