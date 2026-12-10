import * as fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readTaskPreferences } from '@/core/cloud/migrationManifest';
import { useSettingsStore } from '@/stores/settingsStore';
import { buildWorker } from '../../../scripts/build-worker.mjs';
import { registerDevice, removeDevices } from '../store/devices';
import type { ModelCall } from '../worker/testing/fakeModelServer';
import { listDeviceTools } from './connectors';
import { createMigration } from './migration';
import { readWorkerSettings } from './workerSettings';
import { runOf, runStates, script, startRunFixture, stateIs, until, type RunFixture } from './testing/runFixture';

// Runs read their settings and computer-only tools from what the desktops synced through
// the real `migration.apply`, at the moment each run starts, with real worker processes
// and a loopback model.

const scratch = path.join(process.cwd(), '.agent', 'daemon-settings-tests');
const workerPath = path.join(scratch, 'worker.mjs');
const START = new Date('2026-12-10T08:00:00Z');
const REQUEST_ID = '00000000-0000-4000-8000-000000000001';
const CHINESE_REPLIES = '请始终使用简体中文回复';
const fixtures: RunFixture[] = [];

beforeAll(async () => {
  await fs.mkdir(scratch, { recursive: true });
  await buildWorker({ outfile: workerPath });
}, 60_000);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(START);
});

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.close();
  vi.useRealTimers();
});

async function open(tasks: Parameters<typeof script>[0]): Promise<RunFixture> {
  const fixture = await startRunFixture({ workerPath, scratch, answer: script(tasks), synced: true });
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

function toolNames(call: ModelCall): string[] {
  return (call.tools ?? []).map((tool) => tool.function.name);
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
    expect(toolNames(call)).toContain(tool.name);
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
    expect(toolNames(first)).toContain(officeTool.name);
    expect(maxTokens(first)).toBe(4096);
    expect(listDeviceTools(fixture.store)).toEqual([]);
    expect(toolNames(second)).not.toContain(officeTool.name);
    expect(maxTokens(second)).toBe(2048);
  }, 60_000);

  it('ends a run started before any desktop sent its preferences as failed with settingsNotSynced, notifies nobody, and goes on', async () => {
    const fixture = await open({ TASK_B: ['B done.'] });
    const computer = desktop(fixture, 'laptop');
    await computer.provider('synced-key-1');
    fixture.createConversation('a');

    const unhandled = await unhandledDuring(async () => {
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      await until(fixture, () => runStates(fixture.published, 'a').at(-1)?.state === 'failed');
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(unhandled).toEqual([]);
    expect(runOf(fixture, 'a')).toMatchObject({ state: 'failed', error: 'settingsNotSynced' });
    expect(runStates(fixture.published, 'a').at(-1)).toEqual({ conversationId: 'a', state: 'failed', reason: 'settingsNotSynced' });
    expect(fixture.store.db.prepare('SELECT count(*) AS count FROM notifications').get()).toEqual({ count: 0 });
    expect(fixture.model.calls).toEqual([]);

    await computer.preferences(preferences());
    await runTask(fixture, 'a', 'TASK_B');
    expect(fixture.model.authorizations).toEqual(['Bearer synced-key-1']);
  }, 60_000);
});
