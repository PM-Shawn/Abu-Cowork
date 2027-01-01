import { existsSync, readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { InputRecord } from '@abu/protocol';
import { resetGoalDriverForTest } from '@/core/goal/goalDriver';
import { projectLedger } from '@/core/session/ledgerReader';
import { buildWorker } from '../../../scripts/build-worker.mjs';
import { MethodRouter, SessionRegistry } from '../link/session';
import { newRequestId } from '../testing/linkFixture';
import { digestOfInput, findInput } from './inputs';
import { registerRerunMethods } from './rerun';
import { registerRunMethods } from './runs';
import { openFileSession, type FileSession } from './testing/fileServer';
import { endedRun, heldAnswer, runOf, runsOf, script, startRunFixture, until, type RunFixture } from './testing/runFixture';
import { createTasks, registerTaskMethods } from './workspaces';

// A conversation runs again from an earlier message with real workers: what left it is in no later
// request to the model, over a restart of the server as well.

const scratch = path.join(process.cwd(), '.agent', 'rerun-tests');
const workerPath = path.join(scratch, 'worker.mjs');
const ID = 'notes';
let fixture: RunFixture;
let desk: FileSession;

beforeAll(async () => {
  await fs.mkdir(scratch, { recursive: true });
  await buildWorker({ outfile: workerPath });
}, 60_000);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(new Date('2026-12-10T08:00:00Z'));
  resetGoalDriverForTest();
});

afterEach(async () => {
  await desk.close();
  await fixture.close();
  vi.useRealTimers();
});

async function open(answer: Parameters<typeof startRunFixture>[0]['answer']): Promise<void> {
  fixture = await startRunFixture({ workerPath, scratch, mountWorkspaces: true, answer });
  const router = new MethodRouter();
  const runs = () => fixture.service;
  registerRunMethods(router, runs);
  registerTaskMethods(router, createTasks(fixture.store, runs));
  registerRerunMethods(router, fixture.store, runs, () => 1024 ** 3);
  desk = await openFileSession(fixture.store, { router, events: fixture.events, registry: new SessionRegistry() });
  fixture.createConversation(ID);
  await fs.mkdir(path.join(fixture.store.dataDir, 'workspaces', ID), { recursive: true });
}

const record = (messageId: string, content: string, origin: string[] = []): InputRecord => ({
  conversationId: ID, messageId, origin: origin.map(id => ({ conversationId: ID, messageId: id })), source: 'user', hidden: false, fact: 'never',
  attachments: [], digest: digestOfInput(content, []), body: { content, timestamp: 1 },
});

const ended = (messageId: string) => () => findInput(fixture.store, ID, messageId)?.state === 'ended'
  && endedRun(fixture.published, ID) === runOf(fixture, ID).id;

async function send(messageId: string, content: string): Promise<void> {
  await desk.client.call('tasks.send', { conversationId: ID, message: content, record: record(messageId, content), clientRequestId: newRequestId() });
  await until(fixture, ended(messageId));
}

function rerun(from: string, messageId: string, content: string, paths?: string[]) {
  const { seq, contentRevision } = fixture.store.db.prepare(`SELECT h.seq, c.content_revision AS contentRevision FROM conversations c
    JOIN conversation_heads h ON h.conversation_id = c.id WHERE c.id = ?`).get(ID)!;
  return desk.client.call('tasks.rerun', {
    conversationId: ID, fromMessageId: from, version: { seq: Number(seq), contentRevision: Number(contentRevision) },
    record: record(messageId, content, [from]), seenFact: 'finished', ...(paths && { restore: { paths } }),
    clientRequestId: newRequestId(),
  });
}

function shown(): string[] {
  const text = readFileSync(path.join(fixture.store.dataDir, 'conversations', ID, 'messages.jsonl'), 'utf8');
  return projectLedger({ ledgerText: text }).messages.filter(({ role }) => role === 'user').map(({ id }) => id);
}
const lastRequest = () => JSON.stringify(fixture.model.calls.at(-1)!.messages);
const changesOf = (runId: string) => path.join(fixture.store.dataDir, 'conversations', ID, 'changes', `${runId}.json`);

it('runs the new message after the ones that stayed, and forgets what the others changed', async () => {
  await open(script({
    EDITED: ['Edited reply.'],
    THIRD: ['Third reply.'],
    SECOND: [{ calls: [{ id: 'write', name: 'write_file', input: { path: 'plan.md', content: 'two\n' } }] }, 'Second reply.'],
    FIRST: ['First reply.'],
  }));
  fixture.store.db.prepare("UPDATE conversations SET permission_mode = 'autonomous' WHERE id = ?").run(ID);
  await send('m1', 'FIRST');
  await send('m2', 'SECOND');
  const second = runOf(fixture, ID).id;
  await send('m3', 'THIRD');
  expect(existsSync(changesOf(second))).toBe(true);

  await expect(rerun('m2', 'm4', 'EDITED')).resolves.toMatchObject({ outcome: 'accepted', replayed: false });
  await until(fixture, ended('m4'));

  expect(shown()).toEqual(['m1', 'm4']);
  expect(lastRequest()).toContain('First reply.');
  expect(lastRequest()).toContain('EDITED');
  expect(lastRequest()).not.toMatch(/SECOND|Second reply|THIRD|Third reply/u);
  expect(existsSync(changesOf(second))).toBe(false);
}, 60_000);

it('gives the new message the files as they were before the ones that left', async () => {
  const write = (id: string, file: string, content: string) => ({ calls: [{ id, name: 'write_file', input: { path: file, content } }] });
  const read = (id: string) => ({ calls: [{ id, name: 'read_file', input: { path: 'plan.md' } }] });
  await open(script({
    EDITED: [read('fourth-read'), 'Edited reply.'],
    THIRD: [read('third-read'), write('third', 'plan.md', 'words of the third turn\n'), 'Third reply.'],
    SECOND: [read('second-read'), write('second', 'plan.md', 'words of the second turn\n'), write('extra', 'extra.md', 'extra\n'), 'Second reply.'],
    FIRST: [write('first', 'plan.md', 'words of the first turn\n'), 'First reply.'],
  }));
  fixture.store.db.prepare("UPDATE conversations SET permission_mode = 'autonomous' WHERE id = ?").run(ID);
  const held = (name: string) => path.join(fixture.store.dataDir, 'workspaces', ID, name);
  await send('m1', 'FIRST');
  await send('m2', 'SECOND');
  await send('m3', 'THIRD');
  expect(readFileSync(held('plan.md'), 'utf8')).toBe('words of the third turn\n');

  const plan = await desk.client.call('tasks.rerunPlan', { conversationId: ID, fromMessageId: 'm2' });
  expect(plan).toMatchObject({ laterTurns: 1, willRestore: [{ path: 'extra.md', target: { kind: 'absent' } }, { path: 'plan.md' }], wontRestore: [] });
  await expect(rerun('m2', 'm4', 'EDITED', plan.willRestore.map(({ path: name }) => name))).resolves.toMatchObject({ outcome: 'accepted' });
  await until(fixture, ended('m4'));

  expect(lastRequest()).toContain('words of the first turn');
  expect(readFileSync(held('plan.md'), 'utf8')).toBe('words of the first turn\n');
  expect(existsSync(held('extra.md'))).toBe(false);
}, 60_000);

it('goes on with the new message after the server started again', async () => {
  const held = heldAnswer();
  await open(script({ EDITED: [() => held.promise, 'Edited reply.'], SECOND: ['Second reply.'], FIRST: ['First reply.'] }));
  await send('m1', 'FIRST');
  await send('m2', 'SECOND');
  await rerun('m2', 'm3', 'EDITED');
  await until(fixture, () => fixture.model.calls.some(({ messages }) => JSON.stringify(messages).includes('EDITED')));

  await fixture.restart();
  await until(fixture, ended('m3'));

  expect(shown()).toEqual(['m1', 'm3']);
  expect(lastRequest()).not.toMatch(/SECOND|Second reply/u);
  expect(runsOf(fixture.store, ID)).toHaveLength(3);
}, 60_000);
