import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { setSetting } from '../store/settings';
import { finishWork, openStore, recordWork, type Store } from '../store/store';
import { defaultSlots, dequeue, enqueue, firstFreshInQueue, queueHead, queuePositions, slotCount } from './queue';

const GIB = 2 ** 30;
const scratch = path.join(process.cwd(), '.agent');
let store: Store | undefined;
let directory: string | undefined;

function open(): Store {
  directory = mkdtempSync(path.join(scratch, 'queue-'));
  store = openStore(path.join(directory, 'abu.db'), () => 1_000);
  return store;
}

afterEach(() => {
  store?.close();
  if (directory) rmSync(directory, { recursive: true, force: true });
  store = undefined;
  directory = undefined;
});

describe('queue', () => {
  describe('defaultSlots', () => {
    it('is max(1, min(cpu/2, GiB/4)): 1 on 2 cores 4 GB, 2 on 4 cores 8 GB, 4 on 16 cores 16 GB', () => {
      expect(defaultSlots(2, 4 * GIB)).toBe(1);
      expect(defaultSlots(4, 8 * GIB)).toBe(2);
      expect(defaultSlots(16, 16 * GIB)).toBe(4);
    });

    it('counts memory the way the server is sold, so an 8 GB machine reporting 7.7 GiB has two slots', () => {
      expect(defaultSlots(4, Math.floor(7.7 * GIB))).toBe(2);
      expect(defaultSlots(1, 2 * GIB)).toBe(1);
    });
  });

  it('uses the concurrency setting in place of the default', () => {
    const db = open();
    expect(slotCount(db, 16, 16 * GIB)).toBe(4);
    setSetting(db, 'concurrency', '2');
    expect(slotCount(db, 16, 16 * GIB)).toBe(2);
    setSetting(db, 'concurrency', '0');
    expect(() => slotCount(db, 16, 16 * GIB)).toThrow('Invalid concurrency setting 0');
  });

  it('orders runs by enqueued_seq and reports how many runs are ahead of each', () => {
    const db = open();
    db.db.prepare("INSERT INTO conversations (id, title, location, status, created_at, updated_at) VALUES ('c', 't', 'cloud', 'idle', 0, 0)").run();
    for (const id of ['r1', 'r2', 'r3']) {
      db.db.prepare("INSERT INTO runs (id, conversation_id, source, state) VALUES (?, 'c', 'user', 'queued')").run(id);
      enqueue(db, id);
    }
    expect(queueHead(db)).toBe('r1');
    expect(queuePositions(db).map(({ runId, position }) => [runId, position])).toEqual([['r1', 0], ['r2', 1], ['r3', 2]]);
    db.db.prepare("DELETE FROM run_queue WHERE run_id = 'r1'").run();
    expect(queuePositions(db).map(({ runId, position }) => [runId, position])).toEqual([['r2', 0], ['r3', 1]]);
  });

  it('gives a run that could not start its place back', () => {
    const db = open();
    db.db.prepare("INSERT INTO conversations (id, title, location, status, created_at, updated_at) VALUES ('c', 't', 'cloud', 'idle', 0, 0)").run();
    for (const id of ['r1', 'r2']) {
      db.db.prepare("INSERT INTO runs (id, conversation_id, source, state) VALUES (?, 'c', 'user', 'queued')").run(id);
      enqueue(db, id);
    }
    const place = dequeue(db, 'r1');
    expect(place).toMatchObject({ at: 1_000 });
    expect(queueHead(db)).toBe('r2');
    enqueue(db, 'r1', place);
    expect(queuePositions(db).map(({ runId }) => runId)).toEqual(['r1', 'r2']);
    expect(dequeue(db, 'gone')).toBeUndefined();
  });

  it('skips unpublished runs in both scheduling queries without losing their positions', () => {
    const db = open();
    db.db.exec("INSERT INTO conversations (id,title,location,status,created_at,updated_at) VALUES ('c','t','cloud','idle',0,0)");
    for (const id of ['r1', 'r2']) {
      db.db.prepare("INSERT INTO runs (id,conversation_id,source,state) VALUES (?,'c','user','queued')").run(id);
      enqueue(db, id);
    }
    recordWork(db, 'run:publish:r1', false);
    expect(queueHead(db)).toBe('r2');
    expect(firstFreshInQueue(db)).toBe('r2');
    expect(queuePositions(db).map(row => row.runId)).toEqual(['r1', 'r2']);
    finishWork(db, 'run:publish:r1');
    expect(queueHead(db)).toBe('r1');
    expect(firstFreshInQueue(db)).toBe('r1');
  });

  it('finds the first queued run that saved no continuation state', () => {
    const db = open();
    db.db.prepare("INSERT INTO conversations (id, title, location, status, created_at, updated_at) VALUES ('c', 't', 'cloud', 'idle', 0, 0)").run();
    for (const [id, revision] of [['r1', 3], ['r2', null], ['r3', null]] as const) {
      db.db.prepare("INSERT INTO runs (id, conversation_id, source, state, state_revision) VALUES (?, 'c', 'user', 'queued', ?)").run(id, revision);
      enqueue(db, id);
    }
    expect(queueHead(db)).toBe('r1');
    expect(firstFreshInQueue(db)).toBe('r2');
    db.db.prepare("DELETE FROM run_queue WHERE run_id IN ('r2', 'r3')").run();
    expect(firstFreshInQueue(db)).toBeUndefined();
  });
});
