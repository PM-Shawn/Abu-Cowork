import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WORKER_ERROR_CODES } from '@abu/protocol/worker';
import { openStore, type Store } from '../store/store';
import { conversationDirectory, makeDirectory, RunStateStore } from './runState';

// The directories whose changes were synced to disk, by the path each was opened with.
const synced = vi.hoisted(() => ({ paths: [] as string[] }));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  const opened = new Map<number, string>();
  return { ...fs,
    openSync: ((...args: Parameters<typeof fs.openSync>) => {
      const fd = fs.openSync(...args);
      opened.set(fd, String(args[0]));
      return fd;
    }) as typeof fs.openSync,
    fsyncSync: (fd: number) => {
      fs.fsyncSync(fd);
      if (fs.fstatSync(fd).isDirectory()) synced.paths.push(opened.get(fd)!);
    },
  };
});

const scratch = path.join(process.cwd(), '.agent');
const first = { status: 'running', step: 1 };
const second = { status: 'running', step: 2 };
let store: Store | undefined;
let directory: string | undefined;

function setup(): { store: Store; states: RunStateStore; file: string } {
  directory = mkdtempSync(path.join(scratch, 'run-state-'));
  store = openStore(path.join(directory, 'abu.db'), () => 1_000);
  store.db.prepare("INSERT INTO conversations (id, title, location, status, created_at, updated_at) VALUES ('c1', 't', 'cloud', 'running', 0, 0)").run();
  store.db.prepare("INSERT INTO runs (id, conversation_id, source, state) VALUES ('r1', 'c1', 'user', 'running')").run();
  mkdirSync(conversationDirectory(directory, 'c1'), { recursive: true });
  return { store, states: new RunStateStore(store), file: path.join(conversationDirectory(directory, 'c1'), 'run-state.json') };
}

afterEach(() => {
  store?.close();
  if (directory) rmSync(directory, { recursive: true, force: true });
  store = undefined;
  directory = undefined;
});

function revisionOf(db: Store): number | null {
  return (db.db.prepare("SELECT state_revision FROM runs WHERE id = 'r1'").get() as { state_revision: number | null }).state_revision;
}

describe('RunStateStore', () => {
  it('saves revisions in order and raises runs.state_revision with each', async () => {
    const { store: db, states } = setup();
    expect(await states.load('c1', 'r1')).toBeNull();
    expect(await states.save('c1', 'r1', 0, first)).toBe(1);
    expect(await states.save('c1', 'r1', 1, second)).toBe(2);
    expect(revisionOf(db)).toBe(2);
    expect(await states.load('c1', 'r1')).toEqual({ revision: 2, state: second });
  });

  it('refuses a save whose expectedRevision is not the saved revision', async () => {
    const { store: db, states } = setup();
    await states.save('c1', 'r1', 0, first);
    await expect(states.save('c1', 'r1', 0, { step: 'stale' })).rejects.toMatchObject({ code: WORKER_ERROR_CODES.revisionConflict });
    expect(revisionOf(db)).toBe(1);
    expect(await states.load('c1', 'r1')).toEqual({ revision: 1, state: first });
  });

  it.each(['stopped', 'finished', 'stoppedForHandoff'])('refuses a save for a run that is %s', async (state) => {
    const { store: db, states } = setup();
    db.db.prepare("UPDATE runs SET state = ? WHERE id = 'r1'").run(state);
    await expect(states.save('c1', 'r1', 0, first)).rejects.toMatchObject({ code: WORKER_ERROR_CODES.revisionConflict });
  });

  it.each(['waiting', 'queued'])('saves what the other experts do while the page of one leaves the run %s', async (state) => {
    const { store: db, states } = setup();
    db.db.prepare("UPDATE runs SET state = ? WHERE id = 'r1'").run(state);
    expect(await states.save('c1', 'r1', 0, first)).toBe(1);
  });

  it('reads the last complete state when power failed while the next one was being written', async () => {
    const { states, file } = setup();
    await states.save('c1', 'r1', 0, first);
    // The interrupted write left a partial temporary file and never reached the rename.
    writeFileSync(`${file}.2.tmp`, '{"revision":2,"runId":"r1","state":{"st');
    expect(await states.load('c1', 'r1')).toEqual({ revision: 1, state: first });
    expect(await states.save('c1', 'r1', 1, second)).toBe(2);
    expect(existsSync(`${file}.2.tmp`)).toBe(false);
  });

  it('takes a file one revision ahead as the newer state when power failed between the rename and the commit', async () => {
    const { store: db, states, file } = setup();
    await states.save('c1', 'r1', 0, first);
    writeFileSync(file, JSON.stringify({ revision: 2, runId: 'r1', state: second }));
    expect(await states.load('c1', 'r1')).toEqual({ revision: 2, state: second });
    expect(revisionOf(db)).toBe(2);
  });

  it('stops on any other disagreement between the file and SQLite', async () => {
    const { store: db, states, file } = setup();
    await states.save('c1', 'r1', 0, first);
    writeFileSync(file, JSON.stringify({ revision: 5, runId: 'r1', state: second }));
    await expect(states.load('c1', 'r1')).rejects.toThrow('state file has revision 5, SQLite has 1');
    rmSync(file);
    await expect(states.load('c1', 'r1')).rejects.toThrow('has state revision 1 and no state file');
    db.db.prepare('UPDATE runs SET state_revision = NULL').run();
    expect(await states.load('c1', 'r1')).toBeNull();
  });

  it('reads no state for a new run of the conversation while the file of an ended run is still there', async () => {
    const { store: db, states, file } = setup();
    writeFileSync(file, JSON.stringify({ revision: 3, runId: 'r0', state: first }));
    expect(await states.load('c1', 'r1')).toBeNull();
    expect(await states.save('c1', 'r1', 0, first)).toBe(1);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ runId: 'r1', revision: 1 });
    states.clearRevision('r1');
    await states.discardFile('c1', 'r1');
    expect(existsSync(file)).toBe(false);
    expect(revisionOf(db)).toBeNull();
  });

  it('syncs the parent of the conversation directory it creates for a first save', async () => {
    const { states } = setup();
    store!.db.prepare("INSERT INTO conversations (id, title, location, status, created_at, updated_at) VALUES ('c2', 't', 'cloud', 'running', 0, 0)").run();
    store!.db.prepare("INSERT INTO runs (id, conversation_id, source, state) VALUES ('r2', 'c2', 'user', 'running')").run();
    synced.paths.length = 0;
    expect(await states.save('c2', 'r2', 0, { step: 1 })).toBe(1);
    expect(synced.paths).toContain(path.join(directory!, 'conversations'));
  });
});

describe('makeDirectory', () => {
  it('creates the missing directories and syncs the parent of each one it created', () => {
    directory = mkdtempSync(path.join(scratch, 'run-state-'));
    synced.paths.length = 0;
    makeDirectory(path.join(directory, 'conversations', 'c1', 'runs'));
    expect(existsSync(path.join(directory, 'conversations', 'c1', 'runs'))).toBe(true);
    expect(synced.paths).toEqual([path.join(directory, 'conversations', 'c1'), path.join(directory, 'conversations'), directory]);
    synced.paths.length = 0;
    makeDirectory(path.join(directory, 'conversations', 'c1', 'runs'));
    expect(synced.paths).toEqual([]);
  });
});
