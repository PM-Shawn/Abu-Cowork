import { createHash } from 'node:crypto';
import { chmodSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RpcErrorCode, type InputRecord } from '@abu/protocol';
import { resetGoalDriverForTest } from '@/core/goal/goalDriver';
import { withBackupOperation } from '../backup/operation';
import { newRequestId } from '../testing/linkFixture';
import { leaveDevices } from './deviceRemoval';
import { requireFinishedFileOps } from './fileOps';
import { digestOfInput } from './inputs';
import { recoverRestores, restoreFiles } from './rerunRestore';
import { savedMessages } from './startFile';
import { ID, openConversation } from './testing/conversationFixture';
import { openFileSession, type FileSession } from './testing/fileServer';
import { workspaceDirectory } from './workspaces';

// `tasks.rerunPlan`, `tasks.rerun` with `restore` and what follows it, through a real session, the
// real run service and real folders. The files of a turn are recorded as its run records them.

const NOW = 1_796_860_800_000;
const NEW = 'edited';

let f: Awaited<ReturnType<typeof openConversation>>;
let client: FileSession['client'];
let deviceId: string;
let folder: string;
let laptop: FileSession | undefined;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(NOW);
  resetGoalDriverForTest();
  f = await openConversation();
  client = f.desk.client;
  deviceId = f.desk.device.deviceId;
  folder = workspaceDirectory(f.store.dataDir, 'empty', ID);
  f.store.db.prepare('INSERT INTO conversation_heads(conversation_id, seq) VALUES(?, 4)').run(ID);
  writeFileSync(join(f.store.dataDir, 'conversations', ID, 'messages.jsonl'), ['1', '2', '3'].flatMap(n => [
    { id: `m${n}`, role: 'user', content: `Words of m${n}`, timestamp: 1, loopId: `r${n}` },
    { id: `a${n}`, role: 'assistant', content: `Reply ${n}`, timestamp: 2, loopId: `r${n}` },
  ]).map(line => `${JSON.stringify(line)}\n`).join(''));
});
afterEach(async () => {
  await laptop?.close();
  laptop = undefined;
  await f.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const file = (text: string) => ({ kind: 'file', sha256: sha256(text), size: Buffer.byteLength(text) });
const at = (path: string) => join(folder, path);
const text = (path: string) => (existsSync(at(path)) ? readFileSync(at(path), 'utf8') : undefined);
const shown = () => savedMessages(f.store, ID).map(({ id }) => id);
const rows = () => f.store.db.prepare('SELECT request_id, state FROM rerun_restores').all();
const copies = (requestId = '') => join(f.store.dataDir, 'conversations', ID, 'restores', requestId);
const refusal = (code: number) => ({ code });

function put(path: string, content: string): void {
  mkdirSync(dirname(at(path)), { recursive: true });
  writeFileSync(at(path), content);
}

/** A second computer; its connection closes before the server does. */
async function openLaptop(): Promise<FileSession> {
  laptop = await openFileSession(f.store, { router: f.router, events: f.events, registry: f.registry, name: 'Laptop' });
  return laptop;
}

/** The conversation works in a folder of this kind. */
function workIn(kind: 'upload' | 'cloudFolder', id: string): void {
  folder = workspaceDirectory(f.store.dataDir, kind, id);
  mkdirSync(folder, { recursive: true });
  f.store.db.prepare('UPDATE conversations SET workspace_kind = ?, workspace_id = ? WHERE id = ?').run(kind, id, ID);
}

/** The turn `runId` gives each path its text, or removes it for null. */
async function turn(runId: string, files: Record<string, string | null>, command: () => void = () => {}): Promise<void> {
  f.store.db.prepare("INSERT INTO runs(id, conversation_id, source, state, ended_at) VALUES(?, ?, 'user', 'finished', 1)").run(runId, ID);
  const records = f.service.turnRecords;
  await records.begin(ID, runId);
  for (const [path, content] of Object.entries(files)) {
    await records.capture(ID, runId, `/workspace/${path}`);
    if (content === null) rmSync(at(path));
    else put(path, content);
  }
  command();
  await records.settle(ID, runId);
}

const plan = (from = 'm2') => client.call('tasks.rerunPlan', { conversationId: ID, fromMessageId: from });

function request(paths: string[], clientRequestId = newRequestId()) {
  const now = f.store.db.prepare(`SELECT h.seq, c.content_revision AS contentRevision FROM conversations c
    JOIN conversation_heads h ON h.conversation_id = c.id WHERE c.id = ?`).get(ID)!;
  const record: InputRecord = {
    conversationId: ID, messageId: NEW, origin: [{ conversationId: ID, messageId: 'm2' }], source: 'user', hidden: false, fact: 'never',
    digest: digestOfInput('Edited words', []), body: { content: 'Edited words', timestamp: 5 }, attachments: [],
  };
  return {
    conversationId: ID, fromMessageId: 'm2', version: { seq: Number(now.seq), contentRevision: Number(now.contentRevision) }, record,
    seenFact: 'finished' as const, restore: { paths }, clientRequestId,
  };
}
const rerun = (paths: string[], clientRequestId?: string) => client.call('tasks.rerun', request(paths, clientRequestId));

/** Two turns after `m1`: they changed `report.md` twice, made `made/new.md` and removed `gone.md`. */
async function changed(): Promise<void> {
  put('report.md', 'first');
  put('gone.md', 'kept words');
  await turn('r2', { 'report.md': 'second', 'made/new.md': 'new' });
  await turn('r3', { 'report.md': 'third', 'gone.md': null });
}
const ALL = ['gone.md', 'made/new.md', 'report.md'];
function expectChanged(): void {
  expect([text('report.md'), text('made/new.md'), text('gone.md')]).toEqual(['third', 'new', undefined]);
}
function expectRestored(): void {
  expect([text('report.md'), text('made/new.md'), text('gone.md')]).toEqual(['first', undefined, 'kept words']);
}

describe('the plan of running again from a message', () => {
  it('names the files that go back to what they held before that message, and the turns that leave', async () => {
    await changed();

    await expect(plan()).resolves.toEqual({
      version: { seq: 4, contentRevision: expect.any(Number) }, laterTurns: 1, wontRestore: [],
      willRestore: [
        { path: 'gone.md', exists: false, target: file('kept words') }, { path: 'made/new.md', exists: true, target: { kind: 'absent' } },
        { path: 'report.md', exists: true, target: file('first') },
      ],
    });
    await expect(plan('m3')).resolves.toMatchObject({
      laterTurns: 0, willRestore: [{ path: 'gone.md' }, { path: 'report.md', target: file('second') }],
    });
    expectChanged();
  });

  it('says why a file stays', async () => {
    put('large.bin', 'x'.repeat(3 * 1024 * 1024));
    put('later.md', 'before');
    put('link.md', 'before');
    put('hard.md', 'before');
    await turn('r2', { 'large.bin': 'small', 'later.md': 'turn', 'link.md': 'turn', 'hard.md': 'turn' }, () => put('made.csv', 'by a command'));
    put('later.md', 'by the person');
    rmSync(at('link.md'));
    symlinkSync(at('later.md'), at('link.md'));
    linkSync(at('hard.md'), at('other-name.md'));

    const { willRestore, wontRestore } = await plan();

    expect(willRestore).toEqual([]);
    expect(wontRestore).toEqual([
      { path: 'hard.md', reason: 'changed-since' }, { path: 'large.bin', reason: 'too-large' }, { path: 'later.md', reason: 'changed-since' },
      { path: 'link.md', reason: 'changed-since' }, { path: 'made.csv', reason: 'by-command' },
    ]);
  });

  it('leaves out a file that is back already', async () => {
    await changed();
    put('report.md', 'first');
    await expect(plan()).resolves.toMatchObject({ willRestore: [{ path: 'gone.md' }, { path: 'made/new.md' }], wontRestore: [] });
  });

  it('restores nothing for a computer the folder did not come from', async () => {
    workIn('upload', 'folder-1');
    await changed();
    const laptop = await openLaptop();

    const other = await laptop.client.call('tasks.rerunPlan', { conversationId: ID, fromMessageId: 'm2' });

    expect(other.willRestore).toEqual([]);
    expect(other.wontRestore).toEqual(ALL.map(path => ({ path, reason: 'folder-gone' })));
    await expect(plan()).resolves.toMatchObject({ willRestore: ALL.map(path => ({ path })) });
  });

  it('is refused for a conversation that still runs, and for a message that is not there', async () => {
    await expect(plan('m9')).rejects.toMatchObject(refusal(RpcErrorCode.invalidParams));
    f.store.db.prepare("INSERT INTO runs(id, conversation_id, source, state) VALUES('now', ?, 'user', 'queued')").run(ID);
    await expect(plan()).rejects.toMatchObject(refusal(RpcErrorCode.conversationBusy));
  });
});

describe('running again with files restored', () => {
  it('gives the files back together with the messages', async () => {
    await changed();
    const params = request(ALL);

    await expect(client.call('tasks.rerun', params)).resolves.toMatchObject({ outcome: 'accepted', replayed: false });

    expectRestored();
    expect(shown()).toEqual(['m1', 'a1']);
    expect(rows()).toEqual([]);
    expect(existsSync(copies(params.clientRequestId))).toBe(false);
    // The repeated request answers the same and touches no file.
    put('report.md', 'by the new turn');
    await expect(client.call('tasks.rerun', params)).resolves.toMatchObject({ outcome: 'accepted', replayed: true });
    expect(text('report.md')).toBe('by the new turn');
  });

  it('restores only the files the person chose', async () => {
    await changed();
    await expect(rerun(['report.md'])).resolves.toMatchObject({ outcome: 'accepted' });
    expect([text('report.md'), text('made/new.md'), text('gone.md')]).toEqual(['first', 'new', undefined]);
  });

  it('keeps a file executable that is, and one that was when the computer sent it', async () => {
    await changed();
    chmodSync(at('report.md'), 0o755);
    f.store.db.prepare("INSERT INTO file_manifests (workspace_id, path, kind, size, sha256, mtime, executable) VALUES (?, 'gone.md', 'file', 10, 'x', 1, 1)").run(ID);
    await rerun(ALL);
    expect([statSync(at('report.md')).mode & 0o777, statSync(at('gone.md')).mode & 0o777]).toEqual([0o770, 0o770]);
  });

  it('changes nothing and leaves no record when a file changed since the person looked', async () => {
    await changed();
    const params = request(ALL);
    put('report.md', 'by the person');

    await expect(client.call('tasks.rerun', params)).resolves.toMatchObject({
      outcome: 'filesChanged', replayed: false, now: { seq: 4 },
      plan: { willRestore: [{ path: 'gone.md' }, { path: 'made/new.md' }], wontRestore: [{ path: 'report.md', reason: 'changed-since' }] },
    });
    expect([text('report.md'), text('made/new.md'), text('gone.md')]).toEqual(['by the person', 'new', undefined]);
    expect(shown()).toHaveLength(6);
    expect(rows()).toEqual([]);
    expect(existsSync(copies(params.clientRequestId))).toBe(false);

    put('report.md', 'third');
    await expect(client.call('tasks.rerun', params)).resolves.toMatchObject({ outcome: 'accepted', replayed: false });
    expectRestored();
  });

  it('puts the files back when one of them cannot be written', async () => {
    await changed();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    chmodSync(at('made'), 0o500);
    const answer = await rerun(ALL);
    chmodSync(at('made'), 0o700);

    expect(answer).toMatchObject({ outcome: 'restoreFailed', notDone: ['made/new.md'], replayed: false });
    expect(log).toHaveBeenCalledOnce();
    expectChanged();
    expect(shown()).toHaveLength(6);
    expect(rows()).toEqual([]);
    expect(readdirSync(copies())).toEqual([]);
  });

  it('puts the files back when the request is not carried out after them', async () => {
    await changed();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(f.service.turnRecords, 'forget').mockImplementationOnce(() => {
      expectRestored();
      throw new Error('stopped');
    });

    await expect(rerun(ALL)).rejects.toMatchObject(refusal(RpcErrorCode.internalError));

    expectChanged();
    expect(shown()).toHaveLength(6);
    expect(rows()).toEqual([]);
    await expect(rerun(ALL)).resolves.toMatchObject({ outcome: 'accepted' });
    expectRestored();
  });

  it('waits for results a computer still has to write back, for a backup and for space', async () => {
    await changed();
    f.store.db.prepare("UPDATE conversations SET write_back_pending = 1, origin_path = '/work' WHERE id = ?").run(ID);
    await expect(rerun(ALL)).rejects.toMatchObject(refusal(RpcErrorCode.conversationBusy));
    f.store.db.prepare('UPDATE conversations SET write_back_pending = 0 WHERE id = ?').run(ID);

    await withBackupOperation(f.store, async () => {
      await expect(rerun(ALL)).rejects.toMatchObject(refusal(RpcErrorCode.maintenance));
    });

    f.disk.freeBytes = 10;
    await expect(rerun(ALL)).rejects.toMatchObject(refusal(RpcErrorCode.diskFull));
    expectChanged();
    expect(rows()).toEqual([]);
  });

  it('waits while another task runs in the same cloud folder', async () => {
    workIn('cloudFolder', 'shared');
    f.store.db.prepare("INSERT INTO cloud_folders(id, name, created_at) VALUES('shared', 'Shared', 1)").run();
    await changed();
    f.store.db.prepare(`INSERT INTO conversations(id, title, location, workspace_kind, workspace_id, status, permission_mode, created_at, updated_at)
      VALUES('other', 'Other', 'cloud', 'cloudFolder', 'shared', 'running', 'standard', 1, 1)`).run();
    f.store.db.prepare("INSERT INTO runs(id, conversation_id, source, state) VALUES('busy', 'other', 'user', 'running')").run();

    await expect(rerun(ALL)).rejects.toMatchObject(refusal(RpcErrorCode.conversationBusy));
    expectChanged();

    f.store.db.prepare("UPDATE runs SET state = 'finished', ended_at = 1 WHERE id = 'busy'").run();
    await expect(rerun(ALL)).resolves.toMatchObject({ outcome: 'accepted' });
    expectRestored();
    expect(rows()).toEqual([]);
  });
});

describe('a stop of the server before the request took effect', () => {
  const REQUEST = '10000000-0000-4000-8000-000000000001';
  /** The files are written, and the command is not. */
  async function stopped(): Promise<void> {
    await changed();
    const done = await restoreFiles(f.store, f.service.turnRecords, { conversationId: ID, deviceId, requestId: REQUEST }, ['r2', 'r3'], ALL, 1024 ** 2, () => {});
    expect(done).toBe('restored');
    expectRestored();
    expect(rows()).toEqual([{ request_id: REQUEST, state: 'restoring' }]);
  }
  async function expectUndone(): Promise<void> {
    await recoverRestores(f.store);
    expectChanged();
    expect(rows()).toEqual([]);
    expect(readdirSync(copies())).toEqual([]);
    // Another start finds nothing to do.
    await recoverRestores(f.store);
    expectChanged();
  }

  it('gives every file back what it held', async () => {
    await stopped();
    await expectUndone();
  });

  it('does so when only some of the files were written', async () => {
    await stopped();
    put('report.md', 'third');
    await expectUndone();
  });

  it('does so when none was written', async () => {
    await stopped();
    put('report.md', 'third');
    put('made/new.md', 'new');
    rmSync(at('gone.md'));
    await expectUndone();
  });

  it('keeps what someone wrote meanwhile', async () => {
    await stopped();
    put('report.md', 'by the person');
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await recoverRestores(f.store);
    expect([text('report.md'), text('made/new.md'), text('gone.md')]).toEqual(['by the person', 'new', undefined]);
    expect(log).toHaveBeenCalledOnce();
    expect(rows()).toEqual([]);
  });

  it('takes no request of the conversation until the files are back', async () => {
    await stopped();
    expect(() => requireFinishedFileOps(f.store, ID)).toThrow(expect.objectContaining(refusal(RpcErrorCode.fileChangesUnfinished)));
    await expect(plan()).rejects.toMatchObject(refusal(RpcErrorCode.fileChangesUnfinished));
    await expectUndone();
    await expect(plan()).resolves.toMatchObject({ laterTurns: 1 });
  });

  it('removes copies no request names', async () => {
    mkdirSync(copies(REQUEST), { recursive: true });
    writeFileSync(join(copies(REQUEST), 'left'), 'x');
    await recoverRestores(f.store);
    expect(readdirSync(copies())).toEqual([]);
  });
});

describe('the computer the folder came from restores its own files', () => {
  let requestId: string;
  beforeEach(async () => {
    workIn('upload', 'folder-1');
    await changed();
    for (const [path, content] of [['report.md', 'third'], ['made/new.md', 'new']]) {
      f.store.db.prepare("INSERT INTO file_manifests (workspace_id, path, kind, size, sha256, mtime, executable) VALUES ('folder-1', ?, 'file', ?, ?, 1, 0)")
        .run(path, content.length, sha256(content));
    }
    requestId = newRequestId();
    await rerun(ALL, requestId);
  });
  const manifest = () => f.store.db.prepare("SELECT path, sha256 FROM file_manifests WHERE workspace_id = 'folder-1' ORDER BY path").all();
  const target = (path: string, session = client) => session.call('rerun.target', { conversationId: ID, rerunRequestId: requestId, path });
  const restored = (files: { path: string; outcome: 'restored' | 'kept' }[], session = client) =>
    session.call('rerun.restored', { conversationId: ID, rerunRequestId: requestId, files, clientRequestId: newRequestId() });
  const BEFORE = [{ path: 'made/new.md', sha256: sha256('new') }, { path: 'report.md', sha256: sha256('third') }];

  it('gets what each file holds now, also after a restart of the server', async () => {
    expectRestored();
    await recoverRestores(f.store);
    expectRestored();
    expect(rows()).toEqual([{ request_id: requestId, state: 'awaitingComputer' }]);
    expect(readdirSync(copies(requestId))).toEqual(['target']);

    put('report.md', 'by the new turn');
    await expect(target('report.md')).resolves.toEqual({ data: Buffer.from('first').toString('base64'), executable: false });
    await expect(target('gone.md')).resolves.toEqual({ data: Buffer.from('kept words').toString('base64'), executable: false });
    await expect(target('made/new.md')).rejects.toMatchObject(refusal(RpcErrorCode.notFound));
    await expect(target('other.md')).rejects.toMatchObject(refusal(RpcErrorCode.notFound));
  });

  it('gets the content of an empty file', async () => {
    put('empty.md', '');
    f.store.db.prepare('DELETE FROM rerun_restores').run();
    f.store.db.prepare("INSERT INTO rerun_restores VALUES(?, ?, ?, 'awaitingComputer', 'folder-1', ?, 1)")
      .run(ID, deviceId, requestId, JSON.stringify([{ path: 'empty.md', hash: 'empty', before: { kind: 'absent' }, target: file(''), executable: false }]));
    writeFileSync(join(copies(requestId), 'target', 'empty'), '');
    await expect(target('empty.md')).resolves.toEqual({ data: '', executable: false });
  });

  it('is compared from what it restored, and the server keeps nothing more for it', async () => {
    await restored(ALL.map(path => ({ path, outcome: 'restored' })));

    expect(manifest()).toEqual([{ path: 'gone.md', sha256: sha256('kept words') }, { path: 'report.md', sha256: sha256('first') }]);
    expect(rows()).toEqual([]);
    expect(existsSync(copies(requestId))).toBe(false);
    await expect(target('report.md')).rejects.toMatchObject(refusal(RpcErrorCode.notFound));
    await expect(restored([{ path: 'report.md', outcome: 'restored' }])).resolves.toEqual({ ok: true });
  });

  it('keeps the record of a file that stayed on the computer', async () => {
    await restored(ALL.map(path => ({ path, outcome: 'kept' })));
    expect(manifest()).toEqual(BEFORE);
    expect(rows()).toEqual([]);
  });

  it('records nothing for a file the request did not restore', async () => {
    await restored([{ path: 'secret.md', outcome: 'restored' }]);
    expect(manifest()).toEqual(BEFORE);
  });

  it('takes no word of another computer', async () => {
    const laptop = await openLaptop();
    await expect(target('report.md', laptop.client)).rejects.toMatchObject(refusal(RpcErrorCode.notFound));
    await expect(restored([{ path: 'report.md', outcome: 'restored' }], laptop.client)).resolves.toEqual({ ok: true });
    expect(manifest()).toEqual(BEFORE);
    expect(rows()).toHaveLength(1);
  });

  it('is waited for no longer once it is removed', () => {
    f.store.transaction(() => leaveDevices(f.store, f.service, [deviceId]));
    expect(rows()).toEqual([]);
    expect(readdirSync(copies())).toEqual([]);
  });

  it('is not waited for after a start that finds it removed', async () => {
    f.store.db.prepare('UPDATE devices SET removed_at = 1 WHERE id = ?').run(deviceId);
    await recoverRestores(f.store);
    expect(rows()).toEqual([]);
    expect(readdirSync(copies())).toEqual([]);
  });
});
