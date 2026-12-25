// @vitest-environment happy-dom
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { buildWorker } from '../../../scripts/build-worker.mjs';
import { createConversationPaths } from '@/core/session/conversationPaths';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { createMemoryConversationFs } from '@/test/conversationWriterMemoryFs';
import { serveCloudDesk } from '@/test/cloudDesk';
import type { ScheduledTask } from '@/types/schedule';
import { startRunFixture, until, type RunFixture } from '../../../server/src/daemon/testing/runFixture';
import { AutomationService } from '../../../server/src/scheduler/timer';
import { startAutomationConnection } from './automationConnection';
import { useHandoffStore } from './handoff';

// The runs of a cloud scheduled task as this computer shows them: the server's real scheduler
// starts each run, a real worker process writes its conversation from a loopback model, and the
// desktop's `CloudConnection`, conversation storage and stores read it over the real session
// (`@/test/cloudDesk`).

const desk = await vi.hoisted(async () => (await import('@/test/cloudDeskFiles')).newDesk());
vi.mock('./connection', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./connection')>();
  const { deskConnection } = await import('@/test/cloudDeskFiles');
  return { ...actual, cloudConnection: deskConnection(desk, actual.CloudConnection) };
});
vi.mock('@/core/session/conversationFsRenderer', async () => ({ rendererConversationFs: (await import('@/test/cloudDeskFiles')).deskFiles(desk) }));
vi.mock('./bridge', async (importOriginal) => ({ ...await importOriginal<typeof import('./bridge')>(), isCloudAvailable: () => true }));
// No run of a conversation is in progress on this computer.
vi.mock('@/core/agent/agentLoopRunner', () => ({ findHandoffRunSessions: () => [], runAgentLoopDispatched: vi.fn() }));
vi.mock('@/core/sidecar/sidecarManager', () => ({ request: vi.fn() }));

const scratch = join(process.cwd(), '.agent', 'cloud-schedule-tests');
const workerPath = join(scratch, 'worker.mjs');
const ledgerOf = (id: string) => createConversationPaths('/Users/testuser/.abu').messagesPath(id);
const REPLY = 'Weekly report ready.';
const task: ScheduledTask = {
  id: 'weekly', name: 'Weekly report', status: 'active', location: 'cloud', timezone: 'Asia/Shanghai',
  schedule: { frequency: 'daily', time: { hour: 9, minute: 0 } }, prompt: 'Write the weekly report',
  createdAt: 1, updatedAt: 1, totalRuns: 0, runs: [],
};

let fixture: RunFixture | undefined;
let automations: AutomationService | undefined;
let served: ReturnType<typeof serveCloudDesk> | undefined;

beforeAll(async () => {
  await mkdir(scratch, { recursive: true });
  await buildWorker({ outfile: workerPath });
}, 60_000);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(new Date('2026-03-05T00:59:30Z'));
  localStorage.clear();
  vi.stubGlobal('__ABU_SHELL__', { cloud: async (action: string) => {
    if (action !== 'operations.list') throw new Error(`unexpected host action ${action}`);
    return { ok: true, value: [] };
  } });
  desk.fs = createMemoryConversationFs();
  useChatStore.setState({ conversationIndex: {}, conversations: {} });
  useCloudTaskStore.setState({ links: {} });
  useHandoffStore.setState({ conversations: {}, moveBacks: {}, handOvers: {}, sent: {}, serverConversations: {} });
});

afterEach(async () => {
  desk.connection?.stop();
  automations?.stop();
  await served?.closeOthers();
  await fixture?.close();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const sidebar = () => useChatStore.getState().conversationIndex;

it('shows each run a cloud schedule made while this computer was closed, and the next one once it ends', async () => {
  fixture = await startRunFixture({ workerPath, scratch, answer: () => REPLY });
  const server = fixture;
  automations = new AutomationService(server.store, server.service, () => server.events);
  served = serveCloudDesk(desk, { store: server.store, events: server.events, service: server.service, envDriver: server.env }, { followEvents: true });
  const scheduler = automations;
  scheduler.schedules.upsert(task);
  scheduler.start();
  const runs = () => scheduler.schedules.require(task.id).runs;
  const finished = (count: number) => () => runs().length === count && runs().every((run) => run.status === 'completed');
  /**
   * The next morning at 9:00 in Shanghai. The scheduler ticks every 30 s of timer time, and the
   * waits before have moved its ticks off the clock's half minutes: its next tick, at most 30 s
   * after 9:00, finds the run due.
   */
  const nextMorning = async (day: string, count: number) => {
    vi.setSystemTime(new Date(`2026-03-${day}T01:00:00Z`));
    await vi.advanceTimersByTimeAsync(30_000);
    await until(server, finished(count));
  };
  // This computer is closed: the task runs on two mornings.
  await vi.advanceTimersByTimeAsync(30_000);
  await until(server, finished(1));
  await nextMorning('06', 2);

  // The computer opens: both runs are in the sidebar, with what each run wrote.
  startAutomationConnection();
  await vi.waitFor(() => {
    for (const run of runs()) expect(sidebar()[run.conversationId]).toMatchObject({ readOnly: true, title: task.name });
  });
  for (const run of runs()) {
    expect(await desk.fs.readTextFile(ledgerOf(run.conversationId))).toContain(REPLY);
    expect(useCloudTaskStore.getState().links[run.conversationId]).toEqual({ cloudId: run.conversationId, serverId: served!.paired.serverId });
  }

  // Connected, the third morning's run is in the sidebar once it has ended.
  await nextMorning('07', 3);
  const third = runs()[0].conversationId;
  await vi.waitFor(async () => {
    expect(sidebar()[third]).toMatchObject({ readOnly: true });
    expect(await desk.fs.readTextFile(ledgerOf(third))).toContain(REPLY);
  });
}, 60_000);
