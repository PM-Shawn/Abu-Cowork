import * as fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readTaskPreferences } from '@/core/cloud/migrationManifest';
import { kickGoalDriver, resetGoalDriverForTest } from '@/core/goal/goalDriver';
import { createConversationGoal } from '@/core/goal/goalService';
import { useSettingsStore } from '@/stores/settingsStore';
import { buildWorker } from '../../../scripts/build-worker.mjs';
import { registerDevice, removeDevices } from '../store/devices';
import { offeredTools, type ModelCall } from '../worker/testing/fakeModelServer';
import { listDeviceTools } from './connectors';
import { findInput } from './inputs';
import { createMigration } from './migration';
import { REMINDER_DELAY_MS } from './reminders';
import { pendingItems } from './waits';
import { readWorkerSettings } from './workerSettings';
import type { EnvDriver, EnvHandle } from '../env/driver';
import { LocalEnvDriver } from './testing/localEnvDriver';
import {
  heldAnswer, PAGE_URL, runOf, runsOf, runStates, script, startRunFixture, stateIs, toolResults, until, type RunFixture,
} from './testing/runFixture';

// Runs read their settings and computer-only tools from what the desktops synced through
// the real `migration.apply`, at the moment each run starts, with real worker processes
// and a loopback model.

const scratch = path.join(process.cwd(), '.agent', 'daemon-settings-tests');
const workerPath = path.join(scratch, 'worker.mjs');
const START = new Date('2026-12-10T08:00:00Z');
const REQUEST_ID = '00000000-0000-4000-8000-000000000001';
const CHINESE_REPLIES = '请始终使用简体中文回复';
const MINUTE = 60_000;
const RM = { id: 'call-rm', name: 'run_command', input: { command: 'rm -f note.txt' } };
const fixtures: RunFixture[] = [];

beforeAll(async () => {
  await fs.mkdir(scratch, { recursive: true });
  await buildWorker({ outfile: workerPath });
}, 60_000);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(START);
  resetGoalDriverForTest();
});

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.close();
  vi.useRealTimers();
});

async function open(
  tasks: Parameters<typeof script>[0],
  options: Omit<Parameters<typeof startRunFixture>[0], 'workerPath' | 'scratch' | 'answer' | 'synced'> = {},
): Promise<RunFixture> {
  const fixture = await startRunFixture({ workerPath, scratch, answer: script(tasks), synced: true, ...options });
  fixtures.push(fixture);
  return fixture;
}

/** A paired desktop and what it sends with `migration.apply`. */
function desktop(fixture: RunFixture, name: string) {
  const { deviceId } = registerDevice(fixture.store, { name, type: 'desktop', publicKey: `${name}-public-key`, appVersion: '0.63.0', protocolVersion: 1 });
  const migrate = createMigration(fixture.store, async () => ({ status: 'ready' }));
  let counter = 0;
  const hlc = () => ({ time: Date.now(), counter: counter++, deviceId });
  return {
    deviceId,
    provider: (apiKey: string) => migrate(deviceId, { clientRequestId: REQUEST_ID, providers: [{
      id: 'test-provider', hlc: hlc(), secrets: { apiKey },
      config: {
        id: 'test-provider', source: 'custom', name: 'Test provider', enabled: true, apiFormat: 'openai-compatible',
        baseUrl: fixture.model.baseUrl, status: 'verified', sortOrder: 0,
        models: [{ id: 'test-model', name: 'Test model', capabilities: ['tool_use'], contextWindow: 64000 }],
        declaredCapabilities: { supportsTools: true, supportsImages: false },
      },
    }, {
      id: 'aux:webSearch', hlc: hlc(), secrets: { apiKey: 'web-search-key' }, config: { provider: 'tavily', baseUrl: 'https://search.example' },
    }] }),
    preferences: (values: Record<string, unknown>) => migrate(deviceId, { clientRequestId: REQUEST_ID, preferences: { hlc: hlc(), values: values as never } }),
    tools: (name: string) => migrate(deviceId, { clientRequestId: REQUEST_ID, deviceTools: [{
      connectorId: `${name}-connector`, name: `${name} files`, reason: 'localOnly',
      tools: [{ name, description: `Read ${name} on this computer`, inputSchema: { type: 'object' } }],
    }] }),
  };
}

/** The preferences a desktop in Chinese sends, through the desktop's own selection. */
function preferences(changes: Record<string, unknown> = {}) {
  return {
    ...readTaskPreferences({ ...useSettingsStore.getState(), language: 'zh-CN' }),
    activeModel: { providerId: 'test-provider', modelId: 'test-model' },
    agentMaxTurns: 10, contextWindowSize: 64000, maxOutputTokens: 2048, ...changes,
  };
}

function maxTokens(call: ModelCall): unknown {
  return (call as ModelCall & { max_tokens?: number }).max_tokens;
}

function systemText(call: ModelCall): string {
  return JSON.stringify(call.messages.filter((message) => message.role === 'system'));
}

/** Rejections nobody handled while `body` ran. */
async function unhandledDuring(body: () => Promise<void>): Promise<string[]> {
  const reasons: string[] = [];
  const record = (reason: unknown) => { reasons.push(reason instanceof Error ? reason.message : String(reason)); };
  process.on('unhandledRejection', record);
  try {
    await body();
  } finally {
    process.off('unhandledRejection', record);
  }
  return reasons;
}

function notificationKinds(fixture: RunFixture, conversationId: string): string[] {
  return (fixture.store.db.prepare("SELECT kind FROM notifications WHERE conversation_id = ? AND state = 'sent' ORDER BY rowid").all(conversationId) as Array<{ kind: string }>)
    .map((row) => row.kind);
}

function runStatesOf(fixture: RunFixture, conversationId: string): string[] {
  return runsOf(fixture.store, conversationId).map((run) => run.state);
}

async function runTask(fixture: RunFixture, conversationId: string, message: string): Promise<void> {
  fixture.service.enqueue({ conversationId, source: 'user', message, hidden: false });
  await until(fixture, stateIs(fixture, conversationId, 'finished'));
}

describe('worker settings from the desktops', () => {
  it('gives the worker the settings, model key and computer-only tools the desktop synced, and keeps other keys on the server', async () => {
    const fixture = await open({ TASK_A: ['A done.'] });
    const computer = desktop(fixture, 'laptop');
    await computer.provider('synced-key-1');
    await computer.tools('read_notes');
    await computer.preferences(preferences());
    fixture.createConversation('a');

    await runTask(fixture, 'a', 'TASK_A');

    const [call] = fixture.model.calls;
    expect(fixture.model.authorizations).toEqual(['Bearer synced-key-1']);
    expect(maxTokens(call)).toBe(2048);
    expect(systemText(call)).toContain(CHINESE_REPLIES);
    const [tool] = listDeviceTools(fixture.store);
    expect(tool.deviceId).toBe(computer.deviceId);
    expect(offeredTools(call)).toContain(tool.name);
    expect((readWorkerSettings(fixture.store)!.settings.providers as Array<{ id: string }>).map((provider) => provider.id)).toEqual(['test-provider']);
  }, 60_000);

  it('starts the next run with the output limit and the model key the desktop changed in between', async () => {
    const fixture = await open({ TASK_A: ['A done.'], TASK_B: ['B done.'] });
    const computer = desktop(fixture, 'laptop');
    await computer.provider('synced-key-1');
    await computer.preferences(preferences());
    fixture.createConversation('a');
    await runTask(fixture, 'a', 'TASK_A');

    await computer.provider('synced-key-2');
    await computer.preferences(preferences({ maxOutputTokens: 4096 }));
    fixture.createConversation('b');
    await runTask(fixture, 'b', 'TASK_B');

    expect(fixture.model.authorizations).toEqual(['Bearer synced-key-1', 'Bearer synced-key-2']);
    expect(fixture.model.calls.map(maxTokens)).toEqual([2048, 4096]);
  }, 60_000);

  it('drops the tools and the preferences of a removed computer from the next run', async () => {
    const fixture = await open({ TASK_A: ['A done.'], TASK_B: ['B done.'] });
    const laptop = desktop(fixture, 'laptop');
    await laptop.provider('synced-key-1');
    await laptop.preferences(preferences());
    // The office computer changes its preferences a minute later, so its copy is the latest.
    vi.setSystemTime(START.getTime() + 60_000);
    const office = desktop(fixture, 'office');
    await office.tools('read_ledger');
    await office.preferences(preferences({ maxOutputTokens: 4096 }));
    fixture.createConversation('a');
    const [officeTool] = listDeviceTools(fixture.store);
    await runTask(fixture, 'a', 'TASK_A');

    removeDevices(fixture.store, [office.deviceId]);
    fixture.createConversation('b');
    await runTask(fixture, 'b', 'TASK_B');

    const [first, second] = fixture.model.calls;
    expect(offeredTools(first)).toContain(officeTool.name);
    expect(maxTokens(first)).toBe(4096);
    expect(listDeviceTools(fixture.store)).toEqual([]);
    expect(offeredTools(second)).not.toContain(officeTool.name);
    expect(maxTokens(second)).toBe(2048);
  }, 60_000);

  it('ends a run started before any desktop sent its preferences as failed with settingsNotSynced, notifies nobody, and goes on', async () => {
    const fixture = await open({ TASK_A: ['A done.'] });
    const computer = desktop(fixture, 'laptop');
    await computer.provider('synced-key-1');
    fixture.createConversation('a');

    const unhandled = await unhandledDuring(async () => {
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      await until(fixture, () => runStates(fixture.published, 'a').at(-1)?.state === 'failed');
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(unhandled).toEqual([]);
    const run = runOf(fixture, 'a');
    expect(run).toMatchObject({ state: 'failed', error: 'settingsNotSynced' });
    expect(runStates(fixture.published, 'a').at(-1)).toEqual({ conversationId: 'a', runId: run.id, inputId: run.id, state: 'failed', reason: 'settingsNotSynced',
      queuedInputs: [expect.objectContaining({ id: run.id, text: 'TASK_A', paused: true })] });
    expect(fixture.store.db.prepare('SELECT count(*) AS count FROM notifications').get()).toEqual({ count: 0 });
    expect(fixture.model.calls).toEqual([]);

    await computer.preferences(preferences());
    fixture.service.sendWaiting('a', findInput(fixture.store, 'a', run.id)!);
    await until(fixture, stateIs(fixture, 'a', 'finished'));
    expect(fixture.model.authorizations).toEqual(['Bearer synced-key-1']);
  }, 60_000);
});

describe('notices and goal retries while no desktop has synced its settings', () => {
  it('holds the two-hour reminder of a wait after every desktop was removed and sends it once a desktop syncs', async () => {
    const fixture = await open({ TASK_A: [{ calls: [RM] }, 'Removed.'] });
    const laptop = desktop(fixture, 'laptop');
    await laptop.provider('synced-key-1');
    await laptop.preferences(preferences());
    fixture.createConversation('a');
    fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
    await until(fixture, stateIs(fixture, 'a', 'waiting'));
    expect(notificationKinds(fixture, 'a')).toEqual(['action']);

    removeDevices(fixture.store, [laptop.deviceId]);
    const unhandled = await unhandledDuring(async () => {
      await vi.advanceTimersByTimeAsync(REMINDER_DELAY_MS + 60 * MINUTE);
    });
    expect(unhandled).toEqual([]);
    expect(notificationKinds(fixture, 'a')).toEqual(['action']);
    expect(runOf(fixture, 'a').state).toBe('waiting');

    const office = desktop(fixture, 'office');
    await office.provider('synced-key-2');
    await office.preferences(preferences());
    fixture.service.settingsSynced();
    await vi.advanceTimersByTimeAsync(0);
    expect(notificationKinds(fixture, 'a')).toEqual(['action', 'action']);
    expect(fixture.published.filter((event) => event.type === 'notification').at(-1)?.payload)
      .toMatchObject({ kind: 'action', text: '等你确认：rm -f note.txt' });

    const [item] = pendingItems(fixture.store, runOf(fixture, 'a').id);
    fixture.service.decideApproval({ approvalId: item.id, revision: 0, allow: true, deviceId: office.deviceId });
    await until(fixture, stateIs(fixture, 'a', 'finished'));
    expect(fixture.model.authorizations).toEqual(['Bearer synced-key-1', 'Bearer synced-key-2']);
  }, 60_000);

  it('holds the notice of a wait that begins after every desktop was removed, and reminds two hours after it goes out', async () => {
    const first = heldAnswer();
    const fixture = await open({ TASK_A: [() => first.promise, 'Removed.'] });
    const laptop = desktop(fixture, 'laptop');
    await laptop.provider('synced-key-1');
    await laptop.preferences(preferences());
    fixture.createConversation('a');
    fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
    await until(fixture, () => fixture.model.calls.length === 1);

    removeDevices(fixture.store, [laptop.deviceId]);
    const unhandled = await unhandledDuring(async () => {
      first.release({ calls: [RM] });
      await until(fixture, stateIs(fixture, 'a', 'waiting'));
      await vi.advanceTimersByTimeAsync(3 * 60 * MINUTE);
    });
    expect(unhandled).toEqual([]);
    expect(notificationKinds(fixture, 'a')).toEqual([]);

    const office = desktop(fixture, 'office');
    await office.provider('synced-key-2');
    await office.preferences(preferences());
    fixture.service.settingsSynced();
    fixture.service.settingsSynced();
    await vi.advanceTimersByTimeAsync(0);
    expect(notificationKinds(fixture, 'a')).toEqual(['action']);
    await vi.advanceTimersByTimeAsync(REMINDER_DELAY_MS - 1);
    expect(notificationKinds(fixture, 'a')).toEqual(['action']);
    await vi.advanceTimersByTimeAsync(1);
    expect(notificationKinds(fixture, 'a')).toEqual(['action', 'action']);
  }, 60_000);

  it('keeps an automatic goal armed until settings sync and starts it once', async () => {
    const fixture = await open({ '<goal_round': ['Round two done.'] });
    const laptop = desktop(fixture, 'laptop');
    await laptop.provider('synced-key-1');
    fixture.createConversation('g', 'Goal');
    expect(createConversationGoal('g', { objective: 'GOAL_OBJECTIVE', maxRounds: 1, by: 'person' }).ok).toBe(true);

    const unhandled = await unhandledDuring(async () => {
      kickGoalDriver('g');
      await vi.advanceTimersByTimeAsync((1 + 5 + 15 + 15 + 15) * MINUTE);
    });
    expect(unhandled).toEqual([]);
    expect(runStatesOf(fixture, 'g')).toEqual([]);
    expect(fixture.store.db.prepare("SELECT armed FROM goal_state WHERE conversation_id='g'").get()).toEqual({ armed: 1 });
    expect(notificationKinds(fixture, 'g')).toEqual([]);

    await laptop.preferences(preferences());
    fixture.service.settingsSynced();
    await until(fixture, () => runStates(fixture.published, 'g').at(-1)?.state === 'finished');
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(runStatesOf(fixture, 'g')).toEqual(['finished']);
    expect(fixture.store.db.prepare("SELECT armed,next_retry_at FROM goal_state WHERE conversation_id='g'").get())
      .toEqual({ armed: 0, next_retry_at: null });
    expect(fixture.model.authorizations).toEqual(['Bearer synced-key-1']);
  }, 60_000);

  it('ends a run that settled while the server stopped with no desktop left, and sends its notice once a desktop syncs', async () => {
    const gate = heldAnswer();
    const pausing: { started: boolean; driver?: EnvDriver } = { started: false };
    const fixture = await open({ TASK_A: ['A done.'] }, {
      driver: { imageVersion: 'test-image', envDriver: {
        create: (envId, opts) => pausing.driver!.create(envId, opts), open: envId => pausing.driver!.open(envId), destroy: envId => pausing.driver!.destroy(envId),
        status: (id, expected) => pausing.driver!.status(id, expected),
        verifySkills: (id, runId) => pausing.driver!.verifySkills(id, runId),
      } },
    });
    const local = new LocalEnvDriver(path.join(fixture.root, 'own-env'));
    // The run's environment pauses only after the server has begun to stop.
    const wrap = (handle: EnvHandle): EnvHandle => ({ ...handle, pause: async () => {
      pausing.started = true;
      await gate.promise;
      await handle.pause();
    } });
    pausing.driver = {
      create: async envId => wrap(await local.create(envId)), open: async envId => wrap(await local.open(envId)),
      destroy: envId => local.destroy(envId), status: local.status.bind(local),
      verifySkills: local.verifySkills.bind(local),
    };
    const laptop = desktop(fixture, 'laptop');
    await laptop.provider('synced-key-1');
    await laptop.preferences(preferences());
    fixture.createConversation('a');
    fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
    const deadline = performance.now() + 30_000;
    while (!pausing.started && performance.now() < deadline) await new Promise((resolve) => setImmediate(resolve));
    expect(pausing.started).toBe(true);

    removeDevices(fixture.store, [laptop.deviceId]);
    const halting = fixture.service.halt();
    gate.release('go');
    await halting;
    expect(runOf(fixture, 'a').state).toBe('running');
    await fixture.restart();
    await until(fixture, () => runStates(fixture.published, 'a').at(-1)?.state === 'finished');
    await vi.advanceTimersByTimeAsync(0);
    expect(notificationKinds(fixture, 'a')).toEqual([]);

    const office = desktop(fixture, 'office');
    await office.provider('synced-key-2');
    await office.preferences(preferences());
    fixture.service.settingsSynced();
    fixture.service.settingsSynced();
    expect(notificationKinds(fixture, 'a')).toEqual(['done']);
    expect(fixture.published.filter((event) => event.type === 'notification').at(-1)?.payload).toMatchObject({ kind: 'done', runId: runOf(fixture, 'a').id });
  }, 60_000);

  it('keeps a task queued across a restart with no desktop left, out of the storage check, and resumes it once a desktop syncs', async () => {
    const cut = heldAnswer();
    const fixture = await open({ TASK_A: [() => cut.promise, 'Finished after the restart.'] });
    try {
      const laptop = desktop(fixture, 'laptop');
      await laptop.provider('synced-key-1');
      await laptop.preferences(preferences());
      fixture.createConversation('a');
      const id = fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      await until(fixture, () => fixture.model.calls.length === 1);

      removeDevices(fixture.store, [laptop.deviceId]);
      await fixture.restart();
      await vi.advanceTimersByTimeAsync(0);
      // The recovered run waits in the queue for synced settings, with no environment running for it.
      expect(runOf(fixture, 'a')).toMatchObject({ state: 'queued', error: null });
      await fixture.service.failForDisk(id, 'workspaceUnreadable', false);
      expect(runOf(fixture, 'a')).toMatchObject({ state: 'queued', error: null });

      const office = desktop(fixture, 'office');
      await office.provider('synced-key-2');
      await office.preferences(preferences());
      fixture.service.settingsSynced();
      await until(fixture, stateIs(fixture, 'a', 'finished'));
      expect(fixture.model.calls).toHaveLength(2);
    } finally {
      cut.release('Cut off.');
    }
  }, 60_000);

  it('takes the answer about a web request after every desktop was removed, and goes on with it once a desktop syncs', async () => {
    let answered = false;
    const fixture = await open({ TASK_A: [{ calls: [{ id: 'call-pay', name: 'http_fetch', input: { url: `${PAGE_URL}/pay`, extract: 'raw' } }] }, 'Done.'] }, {
      page: () => {
        if (answered) return 'SECOND_PAGE_MARKER';
        answered = true;
        return null;
      },
    });
    const laptop = desktop(fixture, 'laptop');
    await laptop.provider('synced-key-1');
    await laptop.preferences(preferences());
    fixture.createConversation('a');
    fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
    await until(fixture, stateIs(fixture, 'a', 'waiting'));
    const [item] = pendingItems(fixture.store, runOf(fixture, 'a').id);
    expect(item.kind).toBe('outcome');

    removeDevices(fixture.store, [laptop.deviceId]);
    fixture.service.resolveOutcome({ opId: item.id, revision: item.revision, choice: 'completed' });
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(pendingItems(fixture.store, runOf(fixture, 'a').id)).toEqual([]);
    expect(runOf(fixture, 'a').state).toBe('queued');
    expect(notificationKinds(fixture, 'a')).toEqual(['action']);

    const office = desktop(fixture, 'office');
    await office.provider('synced-key-2');
    await office.preferences(preferences());
    fixture.service.settingsSynced();
    await until(fixture, () => runStates(fixture.published, 'a').at(-1)?.state === 'finished');
    expect(toolResults(fixture.model.calls[1]).http_fetch).toContain('用户确认这一步已经完成。');
    expect(fixture.model.pages).toHaveLength(1);
    expect(fixture.model.authorizations).toEqual(['Bearer synced-key-1', 'Bearer synced-key-2']);
    expect(notificationKinds(fixture, 'a')).toEqual(['action', 'done']);
  }, 60_000);

  it('sends the held notice about a web request after a restart once a desktop syncs, and only once', async () => {
    let laptopId = '';
    const fixture = await open({ TASK_A: [{ calls: [{ id: 'call-pay', name: 'http_fetch', input: { url: `${PAGE_URL}/pay`, extract: 'raw' } }] }, 'Done.'] }, {
      // Every desktop is removed while the request is out, and its answer never arrives.
      page: () => {
        removeDevices(fixture.store, [laptopId]);
        return null;
      },
    });
    const laptop = desktop(fixture, 'laptop');
    laptopId = laptop.deviceId;
    await laptop.provider('synced-key-1');
    await laptop.preferences(preferences());
    fixture.createConversation('a');
    fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
    await until(fixture, stateIs(fixture, 'a', 'waiting'));
    expect(pendingItems(fixture.store, runOf(fixture, 'a').id).map((item) => item.kind)).toEqual(['outcome']);
    expect(notificationKinds(fixture, 'a')).toEqual([]);

    await fixture.restart();
    const office = desktop(fixture, 'office');
    await office.provider('synced-key-2');
    await office.preferences(preferences());
    fixture.service.settingsSynced();
    expect(notificationKinds(fixture, 'a')).toEqual(['action']);
    await fixture.restart();
    fixture.service.settingsSynced();
    expect(notificationKinds(fixture, 'a')).toEqual(['action']);
  }, 60_000);
});
