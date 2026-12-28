import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RpcErrorCode } from '@abu/protocol';
import { resetGoalDriverForTest } from '@/core/goal/goalDriver';
import { buildWorker } from '../../../scripts/build-worker.mjs';
import { MethodRouter } from '../link/session';
import { CloudDataChangedError } from '@/core/cloud/client';
import { getSetting, setSetting } from '../store/settings';
import type { ModelCall } from '../worker/testing/fakeModelServer';
import { registerRunMethods } from './runs';
import { openFileSession, type FileSession } from './testing/fileServer';
import { sendParams } from './testing/requests';
import { heldAnswer, runOf, startRunFixture, stateIs, toolResults, until, type RunFixture } from './testing/runFixture';
import { pendingItems } from './waits';
import { createTasks, registerTaskMethods } from './workspaces';

// The model and the permission mode of a cloud conversation changed from a computer
// (`tasks.configure`), with the real RunService and real worker processes.

const scratch = path.join(process.cwd(), '.agent', 'task-settings-tests');
const workerPath = path.join(scratch, 'worker.mjs');
const SECOND = { providerId: 'test-provider', modelId: 'second-model' };
const REMOVE = { calls: [{ id: 'call-rm', name: 'run_command', input: { command: 'rm -f note.txt' } }] };

beforeAll(async () => {
  await fs.mkdir(scratch, { recursive: true });
  await buildWorker({ outfile: workerPath });
}, 60_000);

describe('tasks.configure', () => {
  let fixture: RunFixture;
  let session: FileSession;
  /** The requests of the task itself, without those for its title. */
  const taskCalls = (): ModelCall[] => fixture.model.calls.filter(call => !JSON.stringify(call.messages).includes('<first_message>'));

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

  async function open(answers: Array<Awaited<ReturnType<Parameters<typeof startRunFixture>[0]['answer']>> | Promise<unknown>>) {
    let next = 0;
    fixture = await startRunFixture({
      workerPath, scratch,
      answer: call => JSON.stringify(call.messages).includes('<first_message>') ? 'Title' : answers[next++] as never,
      settings: synced => {
        const settings = structuredClone(synced.settings) as { providers: Array<{ models: Array<Record<string, unknown>> }> };
        settings.providers[0].models.push({ ...settings.providers[0].models[0], id: SECOND.modelId, name: 'Second model' });
        return { ...synced, settings: settings as never };
      },
    });
    const router = new MethodRouter();
    registerRunMethods(router, () => fixture.service);
    registerTaskMethods(router, createTasks(fixture.store, () => fixture.service));
    session = await openFileSession(fixture.store, { router, events: fixture.events });
    fixture.createConversation('a');
    fixture.store.db.exec("UPDATE conversations SET status = 'finished'");
  }

  const send = (message: string) => session.client.call('tasks.send', sendParams('a', message));
  const configure = (change: { model?: typeof SECOND; permissionMode?: 'standard' | 'smart' | 'autonomous'; title?: string }) =>
    session.client.call('tasks.configure', {
      conversationId: 'a', clientRequestId: randomUUID(), ...change,
    });
  const listed = async () => (await session.client.call('conversations.list', {})).items.find(item => item.id === 'a')!;

  it('runs the next command of a running task without asking once the person gave it full autonomy', async () => {
    const held = heldAnswer();
    await open([held.promise, 'Done.']);
    await send('Clean up');
    await until(fixture, () => taskCalls().length === 1);
    expect(await configure({ permissionMode: 'autonomous' })).toEqual({ ok: true });
    held.release(REMOVE);
    await until(fixture, stateIs(fixture, 'a', 'finished', 'failed', 'waiting'));
    expect(runOf(fixture, 'a')).toMatchObject({ state: 'finished', error: null });
    expect(toolResults(taskCalls()[1]).run_command).not.toContain('Error');
  });

  it('asks before the next command of a running task once the person took full autonomy back', async () => {
    const held = heldAnswer();
    await open([held.promise]);
    fixture.store.db.exec("UPDATE conversations SET permission_mode = 'autonomous'");
    await send('Clean up');
    await until(fixture, () => taskCalls().length === 1);
    await configure({ permissionMode: 'standard' });
    held.release(REMOVE);
    await until(fixture, stateIs(fixture, 'a', 'finished', 'failed', 'waiting'));
    expect(runOf(fixture, 'a')).toMatchObject({ state: 'waiting', waiting_for: 'approval' });
  });

  it.each([['smart', 'finished'], ['standard', 'waiting']] as const)(
    'acts on the mode in force when the review by the model of a command allows it: %s', async (mode, state) => {
      const review = heldAnswer();
      await open([REMOVE, review.promise, 'Done.']);
      fixture.store.db.exec("UPDATE conversations SET permission_mode = 'smart'");
      await send('Clean up');
      await until(fixture, () => taskCalls().length === 2);
      expect(JSON.stringify(taskCalls()[1].messages)).toContain('rm -f note.txt');
      await configure({ permissionMode: mode });
      review.release('{"risk":"low","reason":"ok"}');
      await until(fixture, stateIs(fixture, 'a', 'finished', 'failed', 'waiting'));
      expect(runOf(fixture, 'a')).toMatchObject({ state, waiting_for: state === 'waiting' ? 'approval' : null });
    });

  it('keeps an approval that is shown, finishes the run with its own model and starts the next one with the new model', async () => {
    await open([REMOVE, 'Done.', 'Done again.']);
    await send('Clean up');
    await until(fixture, stateIs(fixture, 'a', 'waiting', 'failed'));
    const [item] = pendingItems(fixture.store, runOf(fixture, 'a').id);
    await configure({ model: SECOND, permissionMode: 'autonomous' });
    expect(pendingItems(fixture.store, runOf(fixture, 'a').id)).toEqual([item]);
    fixture.service.decideApproval({ approvalId: item.id, revision: item.revision, allow: true, deviceId: session.device.deviceId });
    await until(fixture, stateIs(fixture, 'a', 'finished', 'failed'));
    expect(runOf(fixture, 'a')).toMatchObject({ state: 'finished', error: null });
    await send('Once more');
    await until(fixture, () => taskCalls().length === 3 && stateIs(fixture, 'a', 'finished', 'failed')());
    expect(taskCalls().map(call => call.model)).toEqual(['test-model', 'test-model', 'second-model']);
  });

  it('keeps the model of a run through a restart of the server', async () => {
    await open([REMOVE, 'Done.']);
    await send('Clean up');
    await until(fixture, stateIs(fixture, 'a', 'waiting', 'failed'));
    await configure({ model: SECOND });
    const service = await fixture.restart();
    const [item] = pendingItems(fixture.store, runOf(fixture, 'a').id);
    service.decideApproval({ approvalId: item.id, revision: item.revision, allow: true, deviceId: session.device.deviceId });
    await until(fixture, stateIs(fixture, 'a', 'finished', 'failed'));
    expect(runOf(fixture, 'a')).toMatchObject({ state: 'finished', error: null });
    expect(taskCalls().map(call => call.model)).toEqual(['test-model', 'test-model']);
  });

  it('publishes what each model request takes of the context window and lists the last of them', async () => {
    await open(['Done.']);
    expect(await listed()).not.toHaveProperty('contextUsage');
    await send('Clean up');
    await until(fixture, stateIs(fixture, 'a', 'finished', 'failed'));
    const usages = fixture.published.filter(event => event.type === 'conversation.usage').map(event => event.payload);
    expect(usages.length).toBeGreaterThan(0);
    const { usage } = usages.at(-1) as { usage: { tokensUsed: number; breakdown: Record<string, number> } };
    const { version, ...parts } = usage.breakdown;
    expect(version).toBe(1);
    expect(Object.values(parts).reduce((sum, value) => sum + value, 0)).toBe(usage.tokensUsed);
    expect((await listed()).contextUsage).toEqual(usage);
  });

  it('lists and publishes the settings of the conversation, each change with both of them', async () => {
    await open([]);
    expect(await listed()).toMatchObject({ model: { providerId: 'test-provider', modelId: 'test-model' }, permissionMode: 'standard' });
    const { contentRevision, updatedAt } = await listed();
    await configure({ model: SECOND });
    await configure({ permissionMode: 'smart' });
    expect(fixture.published.filter(event => event.type === 'conversation.settings').map(event => event.payload)).toEqual([
      { conversationId: 'a', model: SECOND, permissionMode: 'standard' },
      { conversationId: 'a', model: SECOND, permissionMode: 'smart' },
    ]);
    const item = await listed();
    expect(item).toMatchObject({ model: SECOND, permissionMode: 'smart', updatedAt });
    expect(item.contentRevision).toBeGreaterThan(contentRevision);
  });

  it('keeps the name the person gave a conversation during its first run, and tells every computer to read the list', async () => {
    const held = heldAnswer();
    await open([held.promise]);
    await send('Clean up');
    await until(fixture, () => taskCalls().length === 1);
    const { updatedAt } = await listed();
    await configure({ title: 'Spring cleaning' });
    expect(fixture.published.filter(event => event.type === 'conversation.mirrorChanged').map(event => event.conversationId)).toEqual(['a']);
    expect(await listed()).toMatchObject({ title: 'Spring cleaning', updatedAt });
    held.release('Done.');
    await until(fixture, stateIs(fixture, 'a', 'finished', 'failed'));
    expect(await listed()).toMatchObject({ title: 'Spring cleaning', status: 'finished' });
  });

  it('refuses a model the server has not, another data epoch and a conversation that is not in the cloud, and changes nothing', async () => {
    await open([]);
    await expect(configure({ model: { providerId: 'test-provider', modelId: 'removed-model' }, permissionMode: 'autonomous' }))
      .rejects.toMatchObject({ code: RpcErrorCode.noModelConfigured });
    const epoch = getSetting(fixture.store, 'dataEpoch')!;
    setSetting(fixture.store, 'dataEpoch', 'another-epoch');
    await expect(configure({ permissionMode: 'autonomous' })).rejects.toBeInstanceOf(CloudDataChangedError);
    setSetting(fixture.store, 'dataEpoch', epoch);
    expect(await listed()).toMatchObject({ model: { modelId: 'test-model' }, permissionMode: 'standard' });
    fixture.store.db.exec("UPDATE conversations SET location = 'device'");
    await expect(configure({ permissionMode: 'autonomous' })).rejects.toMatchObject({ code: RpcErrorCode.notFound });
    expect(fixture.store.db.prepare('SELECT permission_mode FROM conversations').get()).toEqual({ permission_mode: 'standard' });
    expect(fixture.published.filter(event => event.type === 'conversation.settings')).toEqual([]);
  });
});
