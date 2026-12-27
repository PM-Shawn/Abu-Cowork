import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { conversationSnapshot, RpcErrorCode, type InputAttachment, type InputRecord } from '@abu/protocol';
import { resetGoalDriverForTest } from '@/core/goal/goalDriver';
import { newRequestId } from '../testing/linkFixture';
import { addInput, digestOfInput, findInput, inputOrigin, type NewInput } from './inputs';
import { keepMessageFiles, recordMessageFiles } from './messageFiles';
import { savedMessages } from './startFile';
import { ID, openConversation } from './testing/conversationFixture';
import { mayHaveRun } from './testing/conversationMoves';
import type { FileSession } from './testing/fileServer';
import { workspaceDirectory } from './workspaces';

// `tasks.rerun` through a real session and the real run service. Only the worker process is a
// stand-in: it runs until a test ends it.

const NOW = 1_796_860_800_000;
const NEW = 'edited';

let f: Awaited<ReturnType<typeof openConversation>>;
let client: FileSession['client'];
let deviceId: string;
let folder: string;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(NOW);
  resetGoalDriverForTest();
  f = await openConversation();
  client = f.desk.client;
  deviceId = f.desk.device.deviceId;
  folder = workspaceDirectory(f.store.dataDir, 'empty', ID);
  f.store.db.prepare('INSERT INTO conversation_heads(conversation_id, seq) VALUES(?, 4)').run(ID);
  // The person's messages `m1` to `m3`, each with its reply.
  writeFileSync(ledger(), ['1', '2', '3'].flatMap(n => [
    { id: `m${n}`, role: 'user', content: `Words of m${n}`, timestamp: 1, loopId: `r${n}` },
    { id: `a${n}`, role: 'assistant', content: `Reply ${n}`, timestamp: 2, loopId: `r${n}` },
  ]).map(line => `${JSON.stringify(line)}\n`).join(''));
});
afterEach(async () => { await f.close(); vi.restoreAllMocks(); vi.useRealTimers(); });

const ledger = () => join(f.store.dataDir, 'conversations', ID, 'messages.jsonl');
const shown = () => savedMessages(f.store, ID).map(({ id }) => id);
const row = (messageId: string) => findInput(f.store, ID, messageId);
const refusal = (code: number) => ({ code });
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const inFolder = (path: string) => join(folder, '.abu-attachments', path);
const attached = (name: string, text: string): InputAttachment => ({ name, size: Buffer.byteLength(text), sha256: sha256(text) });
const runs = () => f.store.db.prepare('SELECT id, state FROM runs WHERE conversation_id = ? ORDER BY rowid').all(ID);

function version() {
  const now = f.store.db.prepare(`SELECT h.seq, c.content_revision AS contentRevision FROM conversations c
    JOIN conversation_heads h ON h.conversation_id = c.id WHERE c.id = ?`).get(ID)!;
  return { seq: Number(now.seq), contentRevision: Number(now.contentRevision) };
}

function put(path: string, text: string): void {
  mkdirSync(dirname(inFolder(path)), { recursive: true });
  writeFileSync(inFolder(path), text);
}

/** A message of the person that ended, with the files it came with. */
function ended(messageId: string, files: Record<string, string> = {}, more: Partial<NewInput> = {}): void {
  const attachments = Object.entries(files).map(([name, text]) => attached(name, text));
  addInput(f.store, ID, {
    messageId, source: 'user', hidden: false, content: `Words of ${messageId}`, timestamp: 1, attachments,
    broughtBy: { deviceId, requestId: newRequestId(), kind: 'send' }, ...more,
  });
  f.store.db.prepare("UPDATE inputs SET state='ended', fact='finished', ran_in=?, body=NULL WHERE conversation_id=? AND message_id=?").run(ID, ID, messageId);
  if (attachments.length === 0) return;
  uploaded(messageId, files);
  keepMessageFiles(f.store, ID, messageId);
}

/** The files a computer has uploaded for a message. */
function uploaded(messageId: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    put(`${messageId}/${name}`, text);
    f.store.db.prepare("INSERT INTO file_manifests (workspace_id, path, kind, size, sha256, mtime, executable) VALUES (?, ?, 'file', ?, ?, 1, 0)")
      .run(ID, `.abu-attachments/${messageId}/${name}`, Buffer.byteLength(text), sha256(text));
  }
  recordMessageFiles(f.store, ID, messageId, null);
}

interface Rerun {
  from?: string; content?: string; messageId?: string; files?: { path: string; name: string; text: string }[];
  version?: ReturnType<typeof version>; clientRequestId?: string; digest?: string;
}

function request({ from = 'm2', content = 'Edited words', messageId = NEW, files = [], ...more }: Rerun = {}) {
  const attachments = files.map(({ name, text }) => attached(name, text));
  const record: InputRecord = {
    conversationId: ID, messageId, origin: [{ conversationId: ID, messageId: from }], source: 'user', hidden: false, fact: 'never',
    digest: more.digest ?? digestOfInput(content, attachments), body: { content, timestamp: 5 }, attachments,
  };
  return {
    conversationId: ID, fromMessageId: from, version: more.version ?? version(), record, seenFact: 'finished' as const,
    ...(files.length > 0 && { attachments: files.map(({ path, name }) => ({ path: `.abu-attachments/${path}`, name })) }),
    clientRequestId: more.clientRequestId ?? newRequestId(),
  };
}
const rerun = (more: Rerun = {}) => client.call('tasks.rerun', request(more));

async function positions() {
  const { data } = await client.call('conversations.snapshot', { conversationId: ID, offset: 0 });
  return conversationSnapshot.parse(JSON.parse(Buffer.from(data, 'base64').toString('utf8'))).positions;
}

describe('running again from a message', () => {
  it('takes the message and what follows it out of the conversation, and runs the new one', async () => {
    ended('m1');
    ended('m2');
    const before = readFileSync(ledger(), 'utf8');
    const params = request();

    const answer = await client.call('tasks.rerun', params);

    expect(answer).toMatchObject({
      outcome: 'accepted', input: expect.stringMatching(/queued|running|preparing/), replayed: false,
      record: { messageId: NEW, origin: [{ conversationId: ID, messageId: 'm2' }] }, now: { seq: 5 },
    });
    expect(shown()).toEqual(['m1', 'a1']);
    expect(readFileSync(ledger(), 'utf8').startsWith(before)).toBe(true);
    expect(existsSync(`${ledger()}.incoming`)).toBe(false);
    expect(runs()).toHaveLength(1);
    await f.advance();
    expect(f.workers).toHaveLength(1);
    // `m3` came with the conversation and had no row of its own.
    expect(['m1', 'm2', 'm3', NEW].map(id => row(id)?.removed)).toEqual([0, 1, 1, 0]);
    expect(row('m3')).toMatchObject({ state: 'ended', fact: 'finished', ran_in: ID });
    expect(inputOrigin(row(NEW)!)).toEqual([{ conversationId: ID, messageId: 'm2' }]);

    await expect(client.call('tasks.rerun', params)).resolves.toMatchObject({ outcome: 'accepted', replayed: true, record: { messageId: NEW } });
    expect(shown()).toEqual(['m1', 'a1']);
    expect(runs()).toHaveLength(1);
  });

  it('tells the computers that the messages changed', async () => {
    const from = f.events.currentSeq();
    await rerun();
    expect(f.events.since(from).filter(({ type }) => type === 'conversation.lines').map(({ payload }) => payload)).toEqual([
      expect.objectContaining({ conversationId: ID, fromLine: 6, lines: [expect.objectContaining({ lk: 'msg.truncate', from: 'm2' })] }),
    ]);
  });

  it('marks the messages that left in a snapshot', async () => {
    ended('m1');
    await rerun();
    await f.advance();
    for (const { exit } of f.workers) exit.resolve(1);
    await f.advance();
    const marks = Object.fromEntries((await positions()).map(({ messageId, removed }) => [messageId, removed]));
    expect(marks).toEqual({ m1: undefined, m2: true, m3: true, [NEW]: undefined });
  });

  it('starts from the first message with nothing before it', async () => {
    await rerun({ from: 'm1' });
    expect(shown()).toEqual([]);
  });

  it('carries out a request that comes twice while the first one prepares once', async () => {
    ended('m2', { 'plan.txt': 'plan' });
    const params = request({ files: [{ path: 'm2/plan.txt', name: 'plan.txt', text: 'plan' }] });
    const answers = await Promise.all([client.call('tasks.rerun', params), client.call('tasks.rerun', params)]);
    expect(answers.map(({ outcome }) => outcome)).toEqual(['accepted', 'accepted']);
    expect(runs()).toHaveLength(1);
  });

  it('forgets what the runs that left had changed', async () => {
    for (const id of ['r1', 'r2']) {
      f.store.db.prepare("INSERT INTO runs (id, conversation_id, source, state) VALUES (?, ?, 'user', 'finished')").run(id, ID);
    }
    const changes = join(f.store.dataDir, 'conversations', ID, 'changes');
    mkdirSync(changes, { recursive: true });
    for (const id of ['r1', 'r2', 'r3']) writeFileSync(join(changes, `${id}.json`), '{}');
    await rerun();
    // `r3` ran on a computer, whose records these are not.
    expect(readdirSync(changes).sort()).toEqual(['r1.json', 'r3.json']);
  });
});

describe('a request the server refuses', () => {
  const unchanged = async (params: ReturnType<typeof request>, code: number) => {
    const before = readFileSync(ledger(), 'utf8');
    const count = runs().length;
    await expect(client.call('tasks.rerun', params)).rejects.toMatchObject(refusal(code));
    expect(readFileSync(ledger(), 'utf8')).toBe(before);
    expect(runs()).toHaveLength(count);
    expect(existsSync(inFolder(NEW))).toBe(false);
  };

  it('was made for an earlier state of the conversation', async () => {
    const { seq, contentRevision } = version();
    await unchanged(request({ version: { seq: seq - 1, contentRevision } }), RpcErrorCode.requestConflict);
    await unchanged(request({ version: { seq, contentRevision: contentRevision + 1 } }), RpcErrorCode.requestConflict);
  });

  it.each([
    ['a reply', 'a2'], ['a message that is not there', 'm9'], ['a message given to a run between its steps', 'steer-m4'], ['a round of a goal', 'g1'],
  ])('names %s', async (_what, from) => {
    writeFileSync(ledger(), readFileSync(ledger(), 'utf8') + [
      { id: 'steer-m4', role: 'user', content: 'More', timestamp: 3, steered: true, loopId: 'r3' },
      { id: 'g1', role: 'user', content: 'Next round', timestamp: 4, isSystem: true, loopId: 'r4' },
    ].map(line => `${JSON.stringify(line)}\n`).join(''));
    await unchanged(request({ from }), RpcErrorCode.invalidParams);
  });

  it('names a message that has left already', async () => {
    await rerun();
    await f.advance();
    for (const { exit } of f.workers) exit.resolve(1);
    await f.advance();
    await expect(rerun({ from: 'm3', messageId: 'again' })).rejects.toMatchObject(refusal(RpcErrorCode.invalidParams));
  });

  it('comes while a message waits, and is carried out once none does', async () => {
    addInput(f.store, ID, { messageId: 'waits', source: 'user', hidden: false, content: 'Later', timestamp: 1 });
    mayHaveRun(f.store, ID, 'waits');
    const params = request();
    await unchanged(params, RpcErrorCode.conversationBusy);
    f.store.db.prepare("DELETE FROM inputs WHERE message_id = 'waits'").run();
    await expect(client.call('tasks.rerun', params)).resolves.toMatchObject({ outcome: 'accepted', replayed: false });
  });

  it('comes while the conversation runs or has a goal', async () => {
    const goal = f.service.goals.setGoal(ID, { objective: 'Audit reports', goalId: 'goal-1' });
    expect(goal.ok).toBe(true);
    await unchanged(request(), RpcErrorCode.conversationBusy);
  });

  it('fails after the new message file was written, and is carried out when it comes again', async () => {
    ended('m2', { 'plan.txt': 'plan' });
    const params = request({ files: [{ path: 'm2/plan.txt', name: 'plan.txt', text: 'plan' }] });
    vi.spyOn(f.service, 'enqueue').mockImplementationOnce(() => { throw new Error('The disk failed'); });
    const before = readFileSync(ledger(), 'utf8');

    await expect(client.call('tasks.rerun', params)).rejects.toMatchObject(refusal(RpcErrorCode.internalError));
    expect(existsSync(`${ledger()}.incoming`)).toBe(true);
    expect(readFileSync(ledger(), 'utf8')).toBe(before);
    expect(row('m3')).toBeUndefined();
    expect(row('m2')?.removed).toBe(0);
    expect(existsSync(inFolder(NEW))).toBe(false);
    expect(readFileSync(inFolder('m2/plan.txt'), 'utf8')).toBe('plan');

    await expect(client.call('tasks.rerun', params)).resolves.toMatchObject({ outcome: 'accepted', replayed: false });
    expect(shown()).toEqual(['m1', 'a1']);
    expect(existsSync(`${ledger()}.incoming`)).toBe(false);
  });

  it('has a digest of other words', async () => {
    await unchanged(request({ digest: sha256('other') }), RpcErrorCode.invalidParams);
  });
});

describe('the files a message keeps', () => {
  const plan = { path: 'm2/plan.txt', name: 'plan.txt', text: 'plan' };

  it('copies them under the new message, and removes those of the messages that left', async () => {
    ended('m1', { 'one.txt': 'one' });
    ended('m2', { 'plan.txt': 'plan', 'old.txt': 'old' });
    ended('m3', { 'three.txt': 'three' });

    await rerun({ files: [plan] });

    expect(readFileSync(inFolder(`${NEW}/plan.txt`), 'utf8')).toBe('plan');
    expect(readdirSync(inFolder('')).sort()).toEqual([NEW, 'm1']);
    expect(f.store.db.prepare('SELECT path, size, sha256 FROM file_manifests WHERE workspace_id = ? ORDER BY path').all(ID)).toEqual([
      { path: `.abu-attachments/${NEW}/plan.txt`, size: 4, sha256: sha256('plan') },
      { path: '.abu-attachments/m1/one.txt', size: 3, sha256: sha256('one') },
    ]);
    const start = JSON.parse(readFileSync(join(f.store.dataDir, 'conversations', ID, 'runs', `${runs()[0].id}.json`), 'utf8'));
    expect(JSON.stringify(start)).toContain(`/workspace/.abu-attachments/${NEW}/plan.txt`);
    expect(row(NEW)?.attachments).toBe(JSON.stringify([attached('plan.txt', 'plan')]));
  });

  it('keeps the files of a message whose words a message before the cut was made from', async () => {
    ended('m2', { 'plan.txt': 'plan' });
    ended('m1', {}, { origin: [{ conversationId: ID, messageId: 'm2' }], attachments: [attached('plan.txt', 'plan')] });
    await rerun();
    expect(existsSync(inFolder('m2/plan.txt'))).toBe(true);
  });

  it('copies a file of the first message, which lies beside the folders of the later ones', async () => {
    put('first.txt', 'first');
    await rerun({ from: 'm1', files: [{ path: 'first.txt', name: 'first.txt', text: 'first' }] });
    expect(readFileSync(inFolder(`${NEW}/first.txt`), 'utf8')).toBe('first');
  });

  it('copies an executable file and one that is empty as they are', async () => {
    put('m2/run.sh', 'run');
    put('m2/empty', '');
    rmSync(inFolder('m2/run.sh'));
    writeFileSync(inFolder('m2/run.sh'), 'run', { mode: 0o755 });
    await rerun({ files: [{ path: 'm2/run.sh', name: 'run.sh', text: 'run' }, { path: 'm2/empty', name: 'empty', text: '' }] });
    expect(statSync(inFolder(`${NEW}/run.sh`)).mode & 0o100).toBe(0o100);
    expect(readFileSync(inFolder(`${NEW}/empty`), 'utf8')).toBe('');
  });

  it('records them for a cloud folder', async () => {
    f.store.db.prepare("INSERT INTO cloud_folders (id, name, created_at) VALUES ('folder', 'Reports', 1)").run();
    f.store.db.prepare("UPDATE conversations SET workspace_kind = 'cloudFolder', workspace_id = 'folder' WHERE id = ?").run(ID);
    folder = workspaceDirectory(f.store.dataDir, 'cloudFolder', 'folder');
    put('m2/plan.txt', 'plan');
    await rerun({ files: [plan] });
    expect(readFileSync(inFolder(`${NEW}/plan.txt`), 'utf8')).toBe('plan');
    expect(f.store.db.prepare('SELECT path, state, conversation_id, message_id FROM cloud_folder_puts').all()).toEqual([
      { path: `.abu-attachments/${NEW}/plan.txt`, state: 'published', conversation_id: ID, message_id: NEW },
    ]);
  });

  it.each([
    ['is not there', () => {}],
    ['has other bytes', () => put('m2/plan.txt', 'nalp')],
    ['has grown', () => put('m2/plan.txt', 'plan and more')],
    ['is a link', () => { put('elsewhere/plan.txt', 'plan'); mkdirSync(inFolder('m2'), { recursive: true }); symlinkSync('../elsewhere/plan.txt', inFolder('m2/plan.txt')); }],
    ['is a second name of another file', () => { put('elsewhere/plan.txt', 'plan'); mkdirSync(inFolder('m2'), { recursive: true }); linkSync(inFolder('elsewhere/plan.txt'), inFolder('m2/plan.txt')); }],
    ['is in a folder that is a link', () => { put('elsewhere/plan.txt', 'plan'); symlinkSync('elsewhere', inFolder('m2')); }],
  ])('changes nothing when one %s, and takes the same request once it is there', async (_what, prepare) => {
    prepare();
    const params = request({ files: [plan] });
    await expect(client.call('tasks.rerun', params)).rejects.toMatchObject(refusal(RpcErrorCode.attachmentsGone));
    expect(shown()).toHaveLength(6);
    expect(existsSync(inFolder(NEW))).toBe(false);
    expect(f.store.db.prepare('SELECT message_id FROM attachment_messages').all()).toEqual([]);

    rmSync(inFolder('m2'), { recursive: true, force: true });
    put('m2/plan.txt', 'plan');
    await expect(client.call('tasks.rerun', params)).resolves.toMatchObject({ outcome: 'accepted', replayed: false });
  });

  it('takes no file from outside the messages, and no two of one name', async () => {
    ended('m2', { 'plan.txt': 'plan' });
    writeFileSync(join(folder, 'result.txt'), 'plan');
    const outside = request({ files: [plan] });
    outside.attachments![0].path = 'result.txt';
    await expect(client.call('tasks.rerun', outside)).rejects.toMatchObject(refusal(RpcErrorCode.invalidParams));
    await expect(rerun({ files: [plan, { ...plan, name: 'PLAN.txt' }] })).rejects.toMatchObject(refusal(RpcErrorCode.invalidParams));
    expect(existsSync(inFolder(NEW))).toBe(false);
  });

  it.each([
    ['leads out of the folder', () => '../../elsewhere'],
    ['is a path of the server', () => join(folder, '..', 'elsewhere')],
  ])('refuses a new message whose id %s, and leaves that folder alone', async (_what, id) => {
    ended('m2', { 'plan.txt': 'plan' });
    const other = join(folder, '..', 'elsewhere');
    mkdirSync(other);
    writeFileSync(join(other, 'kept.txt'), 'kept');
    const params = request({ files: [plan], messageId: id() });
    for (let sent = 0; sent < 2; sent += 1) {
      await expect(client.call('tasks.rerun', params)).rejects.toMatchObject(refusal(RpcErrorCode.invalidParams));
    }
    expect(readFileSync(join(other, 'kept.txt'), 'utf8')).toBe('kept');
    expect(f.store.db.prepare('SELECT message_id FROM attachment_messages WHERE message_id = ?').all(id())).toEqual([]);
    expect(shown()).toHaveLength(6);
  });

  it('says that the disk is full, and takes the same request once there is space', async () => {
    ended('m2', { 'plan.txt': 'plan' });
    f.disk.freeBytes = 3;
    const params = request({ files: [plan] });
    await expect(client.call('tasks.rerun', params)).rejects.toMatchObject(refusal(RpcErrorCode.diskFull));
    f.disk.freeBytes = 4;
    await expect(client.call('tasks.rerun', params)).resolves.toMatchObject({ outcome: 'accepted' });
  });

  it('takes those a computer uploaded for the new message', async () => {
    ended('m2', { 'old.txt': 'old' });
    uploaded(NEW, { 'photo.png': 'photo' });
    await rerun({ files: [{ path: `${NEW}/photo.png`, name: 'photo.png', text: 'photo' }] });
    expect(readdirSync(inFolder(''))).toEqual([NEW]);
    expect(readFileSync(inFolder(`${NEW}/photo.png`), 'utf8')).toBe('photo');
    expect(row(NEW)?.attachments).toBe(JSON.stringify([attached('photo.png', 'photo')]));
    expect(f.store.db.prepare('SELECT sent_at IS NOT NULL AS sent FROM attachment_messages WHERE message_id = ?').get(NEW)).toEqual({ sent: 1 });
  });

  it('changes nothing for an upload that is not there, or is another one than the record says', async () => {
    const photo = { path: `${NEW}/photo.png`, name: 'photo.png', text: 'photo' };
    const params = request({ files: [photo] });
    await expect(client.call('tasks.rerun', params)).rejects.toMatchObject(refusal(RpcErrorCode.attachmentsGone));
    uploaded(NEW, { 'photo.png': 'other' });
    await expect(rerun({ files: [photo] })).rejects.toMatchObject(refusal(RpcErrorCode.invalidParams));
    expect(shown()).toHaveLength(6);
    expect(readFileSync(inFolder(`${NEW}/photo.png`), 'utf8')).toBe('other');
  });

  it('makes the copies anew after an attempt that did not end', async () => {
    ended('m2', { 'plan.txt': 'plan' });
    recordMessageFiles(f.store, ID, NEW, null);
    put(`${NEW}/plan.txt`, 'pl');
    await rerun({ files: [plan] });
    expect(readFileSync(inFolder(`${NEW}/plan.txt`), 'utf8')).toBe('plan');
  });
});

describe('taking the request back', () => {
  const revoke = (sourceRequestId: string) => client.call('inputs.revoke', {
    conversationId: ID, messageId: NEW, sourceKind: 'rerun', sourceRequestId, mode: 'ifNotCommitted', clientRequestId: newRequestId(),
  });

  it('leaves the conversation as it is when the request comes after it', async () => {
    ended('m2', { 'plan.txt': 'plan' });
    const params = request({ files: [{ path: 'm2/plan.txt', name: 'plan.txt', text: 'plan' }] });
    await expect(revoke(params.clientRequestId)).resolves.toMatchObject({ outcome: 'accepted', input: 'neverReceived' });
    await expect(client.call('tasks.rerun', params)).rejects.toMatchObject(refusal(RpcErrorCode.createAbandoned));
    expect(shown()).toHaveLength(6);
    expect(existsSync(inFolder(NEW))).toBe(false);
    expect(readFileSync(inFolder('m2/plan.txt'), 'utf8')).toBe('plan');
  });

  it('leaves the new message in place of the others once the request was carried out', async () => {
    const params = request();
    await client.call('tasks.rerun', params);
    const { state, body } = row(NEW)!;
    await expect(revoke(params.clientRequestId)).resolves.toMatchObject({ outcome: 'accepted', input: 'committed', conversation: 'kept' });
    expect(shown()).toEqual(['m1', 'a1']);
    expect(row(NEW)).toMatchObject({ state, body });
    expect(body).not.toBeNull();
  });
});
