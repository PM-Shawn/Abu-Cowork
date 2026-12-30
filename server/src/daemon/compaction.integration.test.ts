import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RpcErrorCode } from '@abu/protocol';
import { createCompactBoundaryMarker, createFailedCompactBoundaryMarker } from '@/core/context/compactBoundary';
import { resetGoalDriverForTest } from '@/core/goal/goalDriver';
import { buildWorker } from '../../../scripts/build-worker.mjs';
import { MethodRouter } from '../link/session';
import { CloudDataChangedError } from '@/core/cloud/client';
import { getSetting, setSetting } from '../store/settings';
import type { ModelAnswer, ModelCall } from '../worker/testing/fakeModelServer';
import { registerRunMethods } from './runs';
import { openFileSession, type FileSession } from './testing/fileServer';
import { goalParams, sendParams, stopParams } from './testing/requests';
import { endedRun, heldAnswer, runOf, runsOf, runStates, startRunFixture, until, type RunFixture } from './testing/runFixture';
import { createTasks, registerTaskMethods } from './workspaces';

// `/compact` in a cloud conversation (`tasks.compact`), with the real RunService and real
// worker processes.

const scratch = path.join(process.cwd(), '.agent', 'compaction-tests');
const workerPath = path.join(scratch, 'worker.mjs');

beforeAll(async () => {
  await fs.mkdir(scratch, { recursive: true });
  await buildWorker({ outfile: workerPath });
}, 60_000);

// Every run starts a real worker process, and a test has up to six of them.
describe('tasks.compact', { timeout: 30_000 }, () => {
  let fixture: RunFixture;
  let session: FileSession;
  const text = (call: ModelCall) => JSON.stringify(call.messages);
  const isSummary = (call: ModelCall) => JSON.stringify(call.messages.at(-1)?.content).includes('Do not call any tools');
  const summaries = () => fixture.model.calls.filter(isSummary);
  const turns = () => fixture.model.calls.filter(call => !isSummary(call) && !text(call).includes('<first_message>'));

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-12-10T08:00:00Z'));
    resetGoalDriverForTest();
  });

  afterEach(async () => {
    await session?.close();
    await fixture?.close();
    vi.useRealTimers();
  });

  async function open(summary: () => ModelAnswer | Promise<ModelAnswer>) {
    fixture = await startRunFixture({
      workerPath, scratch,
      answer: call => isSummary(call) ? summary() : text(call).includes('<first_message>') ? 'Title' : `Answer ${turns().length}.`,
    });
    const router = new MethodRouter();
    registerRunMethods(router, () => fixture.service);
    registerTaskMethods(router, createTasks(fixture.store, () => fixture.service));
    session = await openFileSession(fixture.store, { router, events: fixture.events });
    fixture.createConversation('a');
    fixture.store.db.exec("UPDATE conversations SET status = 'finished'");
  }

  const send = (message: string) => session.client.call('tasks.send', sendParams('a', message));
  const compact = (clientRequestId = randomUUID()) => session.client.call('tasks.compact', { conversationId: 'a', clientRequestId });
  const ended = (runId: string) => until(fixture, () => endedRun(fixture.published, 'a') === runId);
  const listed = async () => (await session.client.call('conversations.list', {})).items.find(item => item.id === 'a')!;
  const dividers = () => fixture.published.filter(event => event.type === 'conversation.lines')
    .flatMap(event => (event.payload as { lines: Array<{ compactBoundary?: { status: string } }> }).lines)
    .flatMap(line => line.compactBoundary?.status ?? []);
  async function talk(...messages: string[]) {
    for (const message of messages) {
      await send(message);
      const { id } = runOf(fixture, 'a');
      await ended(id);
    }
  }

  it('summarizes the conversation for the turns after it, as a run that is no turn of its own', async () => {
    await open(() => 'SUMMARY_MARKER');
    await talk('FIRST_QUESTION', 'SECOND_QUESTION');
    fixture.store.db.exec('UPDATE conversations SET write_back_pending = 0');
    const notices = fixture.published.filter(event => event.type === 'notification').length;
    const { runId } = await compact();
    await ended(runId);
    expect(runStates(fixture.published, 'a').filter(state => state.runId === runId).map(({ state, compaction }) => [state, compaction]))
      .toEqual([['queued', 'running'], ['running', 'running'], ['finished', 'done']]);
    expect(runStates(fixture.published, 'a').at(-1)).not.toHaveProperty('generatedTitle');
    expect(dividers()).toEqual(['done']);
    expect(await listed()).toMatchObject({ status: 'finished', compaction: { runId, state: 'done' }, writeBackPending: false });
    expect(fixture.published.filter(event => event.type === 'notification')).toHaveLength(notices);

    await talk('THIRD_QUESTION');
    const request = text(turns().at(-1)!);
    expect(request).toContain('SUMMARY_MARKER');
    expect(request).toContain('THIRD_QUESTION');
    expect(request).not.toContain('/compact');
    expect(await listed()).not.toHaveProperty('compaction');
  });

  it('says that a conversation is too short and changes nothing in it', async () => {
    await open(() => 'SUMMARY_MARKER');
    const { runId } = await compact();
    await ended(runId);
    expect((await listed()).compaction).toEqual({ runId, state: 'tooFew' });
    expect(summaries()).toEqual([]);
    expect(dividers()).toEqual([]);
  });

  it('marks a failed summary in the conversation, which goes on with its whole history', async () => {
    await open(() => ({ status: 400, message: 'Bad request' }));
    await talk('FIRST_QUESTION', 'SECOND_QUESTION');
    const { runId } = await compact();
    await ended(runId);
    expect(await listed()).toMatchObject({ status: 'finished', compaction: { runId, state: 'failed' } });
    expect(await listed()).not.toHaveProperty('reason');
    expect(dividers()).toEqual(['failed']);
    await talk('THIRD_QUESTION');
    expect(text(turns().at(-1)!)).toContain('FIRST_QUESTION');
  });

  it('refuses a second one and a changed data epoch, and answers a repeated request with the same run', async () => {
    const held = heldAnswer();
    await open(() => held.promise);
    await talk('FIRST_QUESTION', 'SECOND_QUESTION');
    const epoch = getSetting(fixture.store, 'dataEpoch')!;
    setSetting(fixture.store, 'dataEpoch', 'another-epoch');
    await expect(compact()).rejects.toBeInstanceOf(CloudDataChangedError);
    setSetting(fixture.store, 'dataEpoch', epoch);
    const clientRequestId = randomUUID();
    const { runId } = await compact(clientRequestId);
    expect(await compact(clientRequestId)).toEqual({ runId });
    await expect(compact()).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
    held.release('SUMMARY_MARKER');
    await ended(runId);
    expect(runsOf(fixture.store, 'a')).toHaveLength(3);
  });

  it('starts a message sent meanwhile once it has ended, with the summary', async () => {
    const held = heldAnswer();
    await open(() => held.promise);
    await talk('FIRST_QUESTION', 'SECOND_QUESTION');
    const { runId } = await compact();
    await until(fixture, () => summaries().length === 1);
    await send('THIRD_QUESTION');
    expect(runStates(fixture.published, 'a').at(-1)).toMatchObject({ runId, compaction: 'running', queuedInputs: [{ text: 'THIRD_QUESTION' }] });
    held.release('SUMMARY_MARKER');
    await until(fixture, () => runsOf(fixture.store, 'a').length === 4 && endedRun(fixture.published, 'a') === runOf(fixture, 'a').id);
    expect(text(turns().at(-1)!)).toContain('SUMMARY_MARKER');
    expect(text(turns().at(-1)!)).toContain('THIRD_QUESTION');
  });

  it('leaves the conversation as it was when the person stops it', async () => {
    const held = heldAnswer();
    await open(() => held.promise);
    await talk('FIRST_QUESTION', 'SECOND_QUESTION');
    const { runId } = await compact();
    await until(fixture, () => summaries().length === 1);
    expect(await session.client.call('tasks.stop', stopParams(fixture.service, 'a'))).toMatchObject({ ok: true, stopped: true });
    await ended(runId);
    expect(await listed()).toMatchObject({ status: 'stopped', compaction: { runId, state: 'stopped' } });
    expect(dividers()).toEqual([]);
    held.release('SUMMARY_MARKER');
  });

  it('ends as failed when the server restarts, and the next message runs', async () => {
    const held = heldAnswer();
    await open(() => held.promise);
    await talk('FIRST_QUESTION', 'SECOND_QUESTION');
    const { runId } = await compact();
    await until(fixture, () => summaries().length === 1);
    await fixture.restart();
    await ended(runId);
    expect(await listed()).toMatchObject({ status: 'finished', compaction: { runId, state: 'failed' } });
    held.release('SUMMARY_MARKER');
    await talk('THIRD_QUESTION');
    expect(runOf(fixture, 'a')).toMatchObject({ state: 'finished', error: null });
  });

  it.each(['done', 'failed'] as const)('ends as the divider says that the worker saved before the server restarted (%s)', async (state) => {
    const held = heldAnswer();
    await open(() => held.promise);
    await talk('FIRST_QUESTION', 'SECOND_QUESTION');
    const { runId } = await compact();
    await until(fixture, () => summaries().length === 1);
    await fixture.service.halt();
    const ledger = path.join(fixture.store.dataDir, 'conversations', 'a', 'messages.jsonl');
    const [first] = (await fs.readFile(ledger, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line) as { id: string });
    const marker = state === 'failed' ? createFailedCompactBoundaryMarker({ source: 'manual', timestamp: Date.now() })
      : createCompactBoundaryMarker({ source: 'manual', timestamp: Date.now(), summaryText: 'SUMMARY_MARKER',
        summarizedFromId: first.id, summarizedToId: first.id, keptUserMessageIds: [first.id], restoredFiles: [] });
    await fs.appendFile(ledger, `${JSON.stringify(marker)}\n`);
    await fixture.restart();
    await ended(runId);
    expect(await listed()).toMatchObject({ status: 'finished', compaction: { runId, state } });
    held.release('Late.');
  });

  it('does not take the divider of an earlier one for its own', async () => {
    const held = heldAnswer();
    let asked = 0;
    await open(() => asked++ ? held.promise : 'SUMMARY_MARKER');
    await talk('FIRST_QUESTION', 'SECOND_QUESTION');
    await ended((await compact()).runId);
    await talk('THIRD_QUESTION', 'FOURTH_QUESTION');
    const { runId } = await compact();
    await until(fixture, () => summaries().length === 2);
    await fixture.restart();
    await ended(runId);
    expect((await listed()).compaction).toEqual({ runId, state: 'failed' });
    held.release('Late.');
  });

  it('keeps an armed goal waiting while it runs, and the goal goes on after it', async () => {
    const held = heldAnswer();
    await open(() => held.promise);
    await talk('FIRST_QUESTION', 'SECOND_QUESTION');
    const { runId } = await compact();
    await until(fixture, () => summaries().length === 1);
    const set = await session.client.call('goals.set', goalParams('a', 'GOAL_OBJECTIVE', { maxRounds: 1 }));
    expect(set).toMatchObject({ ok: true, input: 'queued', objectiveSent: true });
    held.release('SUMMARY_MARKER');
    await until(fixture, () => turns().length === 3);
    expect(fixture.store.db.prepare('SELECT compaction FROM runs WHERE id = ?').get(runId)).toEqual({ compaction: 'done' });
    expect(text(turns()[2])).toContain('GOAL_OBJECTIVE');
  });
});
