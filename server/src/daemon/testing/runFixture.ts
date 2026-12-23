import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import { connect } from 'node:net';
import path from 'node:path';
import { vi } from 'vitest';
import { useSettingsStore } from '@/stores/settingsStore';
import type { EnvDriver, EnvHandle } from '../../env/driver';
import { EgressProxy } from '../../env/egressProxy';
import { createEventLog, type EventLog, type EventRecord } from '../../link/events';
import { DATA_EPOCH_SQL } from '../../store/settings';
import { openStore, type Store } from '../../store/store';
import { startFakeModel, type FakeModel, type ModelAnswer, type ModelCall } from '../../worker/testing/fakeModelServer';
import { RunService, type WorkerSettings } from '../runs';
import { markWriteBackPending } from '../workspaces';
import { readWorkerSettings } from '../workerSettings';
import { LocalConnectorDriver, LocalEnvDriver } from './localEnvDriver';
import { listDeviceTools } from '../connectors';
import { readMigratedConnectors } from '../migration';
import { createLibrary } from '../library';
import { TransferRegistry } from '../../link/transfers';
import type { SessionRegistry } from '../../link/session';

// One server for daemon tests: a SQLite store and data directory, the real RunService
// with real worker processes, a local task environment and a loopback model. A
// restart opens a second RunService over the same store and data, the way the daemon
// starts again after `systemctl restart abu` or `kill -9`.

export const GIB = 2 ** 30;
/** The web address a task requests; its requests reach the fake model's page server. */
export const PAGE_URL = 'http://pages.example/page';
const PAGE_HOST_ADDRESS = '93.184.215.14';

export interface RunFixtureOptions {
  sessions?: SessionRegistry;
  workerPath: string;
  scratch: string;
  answer(call: ModelCall, index: number): ModelAnswer | Promise<ModelAnswer>;
  /** The body of a web request to `PAGE_URL`; `null` drops the connection without an answer. */
  page?(url: string): string | null | Promise<string | null>;
  cpus?: number;
  totalMemoryBytes?: number;
  /** What each paused environment reports as its memory use. */
  environmentMemory?: number;
  /** A real task environment driver in place of the local one (the Linux acceptance). */
  driver?: { envDriver: EnvDriver; imageVersion: string };
  /** The local environment's `/workspace` is the task's folder in the data directory. */
  mountWorkspaces?: boolean;
  /**
   * Runs read their settings from what desktops synced into the store, as the daemon does,
   * in place of the fixed test settings.
   */
  synced?: true;
  /** What the desktops synced, from the fixed test settings; `undefined` when no desktop synced yet. */
  settings?: (synced: WorkerSettings) => WorkerSettings | undefined;
  /** The task environment's egress in place of the one that reaches the page server. */
  egress?: (envId: string) => EgressProxy;
}

/** The driver, with `onExec` run after each command starts. */
export function observed(driver: EnvDriver, onExec: () => void): EnvDriver {
  const watch = (handle: EnvHandle): EnvHandle => ({
    exec: (cmd, opts) => {
      const session = handle.exec(cmd, opts);
      onExec();
      return session;
    },
    file: handle.file,
    refreshSkills: sources => handle.refreshSkills(sources),
    cdp: () => handle.cdp(),
    pause: () => handle.pause(),
    resume: () => handle.resume(),
    reclaim: () => handle.reclaim(),
    memoryCurrent: () => handle.memoryCurrent(),
    destroy: () => handle.destroy(),
  });
  return {
    create: async (envId, opts) => watch(await driver.create(envId, opts)),
    open: async (envId) => watch(await driver.open(envId)),
    destroy: driver.destroy.bind(driver),
    bindDataDirectory: driver.bindDataDirectory?.bind(driver),
    status: driver.status.bind(driver),
    verifySkills: driver.verifySkills.bind(driver),
    remove: driver.remove?.bind(driver),
  };
}

export interface RunFixture {
  root: string;
  store: Store;
  events: EventLog;
  published: EventRecord[];
  model: FakeModel;
  env: LocalEnvDriver;
  /** The driver of the connector environments of runs. */
  connectorEnv: LocalConnectorDriver;
  service: RunService;
  /** Runs `listener` after every run change, model request, web request and command start. */
  onActivity(listener: () => void): () => void;
  createConversation(id: string, title?: string): void;
  /** Stops the current service as a killed daemon would and starts a new one. */
  restart(): Promise<RunService>;
  /** Opens the store again and starts a service over it, after a restore closed and replaced the data. */
  reopen(): Promise<RunService>;
  close(): Promise<void>;
  /** Path of the conversation's `run-state.json`. */
  runState(conversationId: string): string;
}

export async function startRunFixture(options: RunFixtureOptions): Promise<RunFixture> {
  const listeners = new Set<() => void>();
  const poke = () => { for (const listener of [...listeners]) listener(); };
  const model = await startFakeModel(
    (call, index) => { queueMicrotask(poke); return options.answer(call, index); },
    (url) => { queueMicrotask(poke); return options.page ? options.page(url) : 'PAGE_BODY_MARKER'; },
  );
  // Web requests leave through the real egress code; the name resolves to a public
  // address and the connection reaches the loopback page server.
  const pagePort = Number(new URL(model.pageUrl).port);
  const root = await fs.realpath(await fs.mkdtemp(path.join(options.scratch, 'run-')));
  const dataDir = path.join(root, 'data');
  const resourceDir = path.join(root, 'resources');
  await fs.mkdir(path.join(resourceDir, 'builtin-skills'), { recursive: true });
  await fs.mkdir(dataDir, { recursive: true });
  let store = openStore(path.join(dataDir, 'abu.db'), () => Date.now());
  let events = createEventLog(store);
  let library = createLibrary(store, new TransferRegistry(store.now), events.publishEvent);
  await library.start();
  const published: EventRecord[] = [];
  // A published event is activity too: `until` checks again after it.
  const record = (event: EventRecord) => { published.push(event); poke(); };
  events.listen(record);
  const env = new LocalEnvDriver(path.join(root, 'env'), {
    memoryBytes: options.environmentMemory ?? 0, onExec: poke, dataDir: options.mountWorkspaces ? dataDir : undefined,
  });
  const connectorEnv = new LocalConnectorDriver(path.join(root, 'connector-env'), 0, poke);

  const settings = JSON.parse(JSON.stringify(useSettingsStore.getState())) as Record<string, unknown>;
  settings.language = 'en-US';
  settings.providers = [{
    id: 'test-provider', source: 'custom', name: 'Test provider', enabled: true,
    apiFormat: 'openai-compatible', baseUrl: model.baseUrl, apiKey: 'daemon-secret-marker', status: 'verified', sortOrder: 0,
    models: [{ id: 'test-model', name: 'Test model', capabilities: ['tool_use'], contextWindow: 64000 }],
    declaredCapabilities: { supportsTools: true, supportsImages: false },
  }];
  settings.activeModel = { providerId: 'test-provider', modelId: 'test-model' };
  settings.agentMaxTurns = 10;
  settings.contextWindowSize = 64000;
  settings.maxOutputTokens = 2048;

  const envDriver = options.driver ? observed(options.driver.envDriver, poke) : env;
  const start = () => RunService.start({
    store, events: () => events, library: () => library, envDriver, imageVersion: options.driver?.imageVersion ?? 'test-image',
    cpus: options.cpus ?? 2, totalMemoryBytes: options.totalMemoryBytes ?? 4 * GIB,
    workerPath: options.workerPath, resourceDir,
    settings: options.synced ? () => readWorkerSettings(store) : () => (options.settings ?? (synced => synced))({ revision: 1, settings }),
    deviceTools: () => listDeviceTools(store),
    connectors: () => readMigratedConnectors(store),
    connectorDriver: async () => connectorEnv,
    deviceSessions: options.sessions && (() => options.sessions!),
    onRunEnded: (conversationId) => markWriteBackPending(store, conversationId),
    egress: options.egress ?? ((envId) => new EgressProxy(envId, {
      subnets: [],
      resolve: async () => [PAGE_HOST_ADDRESS],
      connect: async () => {
        const socket = connect({ host: '127.0.0.1', port: pagePort });
        await once(socket, 'connect');
        return socket;
      },
    })),
  });

  let unsubscribe: () => void = () => {};
  const watch = (service: RunService) => {
    unsubscribe();
    unsubscribe = service.onChange(poke);
    return service;
  };
  const fixture: RunFixture = {
    root, store, events, published, model, env, connectorEnv,
    service: watch(await start()),
    onActivity(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    createConversation(id, title = 'Report') {
      store.db.prepare(`INSERT INTO conversations (id, title, location, location_epoch, workspace_kind, permission_mode, model, status, created_at, updated_at)
        VALUES (?, ?, 'cloud', ${DATA_EPOCH_SQL}, 'empty', 'standard', ?, 'idle', ?, ?)`)
        .run(id, title, JSON.stringify({ providerId: 'test-provider', modelId: 'test-model' }), store.now(), store.now());
    },
    async restart() {
      await fixture.service.halt();
      library = createLibrary(store, new TransferRegistry(store.now), events.publishEvent);
      await library.start();
      fixture.service = watch(await start());
      return fixture.service;
    },
    async reopen() {
      fixture.store = store = openStore(path.join(dataDir, 'abu.db'), () => Date.now());
      fixture.events = events = createEventLog(store);
      library = createLibrary(store, new TransferRegistry(store.now), events.publishEvent);
      await library.start();
      events.listen(record);
      fixture.service = watch(await start());
      return fixture.service;
    },
    async close() {
      try {
        await fixture.service.halt();
      } finally {
        await model.close();
        // A restore that stopped before `reopen` has closed the store already.
        if (store.db.isOpen) store.close();
        await fs.rm(root, { recursive: true, force: true });
      }
    },
    runState(conversationId) {
      return path.join(dataDir, 'conversations', conversationId, 'run-state.json');
    },
  };
  return fixture;
}

/** Answers by the task text in the request: each task has its own list, used in order. */
export function script(tasks: Record<string, Array<ModelAnswer | (() => ModelAnswer | Promise<ModelAnswer>)>>) {
  const used = new Map<string, number>();
  return (call: ModelCall): ModelAnswer | Promise<ModelAnswer> => {
    const text = JSON.stringify(call.messages);
    if (text.includes('<first_message>') && !tasks['<first_message>']) return 'Task title';
    const task = Object.keys(tasks).find((name) => text.includes(name));
    if (!task) throw new Error(`No script for the request: ${text.slice(0, 200)}`);
    const index = used.get(task) ?? 0;
    used.set(task, index + 1);
    const answer = tasks[task][index];
    if (answer === undefined) throw new Error(`The script of ${task} has no answer ${index}`);
    return typeof answer === 'function' ? answer() : answer;
  };
}

/** Resolves once `check` holds, re-checking after every activity and pending zero-delay timer. */
export async function until(fixture: RunFixture, check: () => boolean): Promise<void> {
  for (;;) {
    const changed = new Promise<void>((resolve) => {
      const off = fixture.onActivity(() => { off(); resolve(); });
    });
    await vi.advanceTimersByTimeAsync(0);
    if (check()) return;
    await changed;
  }
}

/** The conversation's latest run. */
export function runOf(fixture: RunFixture, conversationId: string) {
  const runs = runsOf(fixture.store, conversationId);
  return runs[runs.length - 1];
}

export function stateIs(fixture: RunFixture, conversationId: string, ...states: string[]): () => boolean {
  return () => {
    const run = runOf(fixture, conversationId);
    return run !== undefined && states.includes(run.state);
  };
}

/** Runs of a conversation, oldest first. */
export function runsOf(store: Store, conversationId: string): Array<{
  id: string; state: string; source: string; waiting_for: string | null; env_state: string; error: string | null; environment_loss: string | null;
}> {
  return store.db.prepare('SELECT id, state, source, waiting_for, env_state, error, environment_loss FROM runs WHERE conversation_id = ? ORDER BY rowid')
    .all(conversationId) as never;
}

/** `run.state` payloads published for a conversation, in order. */
export function runStates(published: EventRecord[], conversationId: string): Array<Record<string, unknown>> {
  return published.filter((event) => event.type === 'run.state' && event.conversationId === conversationId).map((event) => event.payload as Record<string, unknown>);
}

/** The run whose end is the last `run.state` published for a conversation, if that is an end. */
export function endedRun(published: EventRecord[], conversationId: string): unknown {
  const last = runStates(published, conversationId).at(-1);
  return last && ['finished', 'failed', 'stopped'].includes(String(last.state)) ? last.runId : undefined;
}

/** A terminal event can precede the end of the current creation or deletion attempt. */
export async function waitForEnvironmentCleanup(service: RunService, id: string) {
  await service['preparing'].get(id);
  await service['pausedOperations'].get(id);
}

/** Subscribe before releasing the worker. Only terminal events carry the run ID. */
export async function waitForWorkerEnd({ service, events }: Pick<RunFixture, 'service' | 'events'>, runId: string, exited: Promise<number>) {
  const id = service.run(runId).conversation_id;
  const end = Promise.withResolvers<void>();
  const off = events.listen(event => {
    if (endedRun([event], id) === runId) end.resolve();
  });
  try {
    const [code] = await Promise.all([exited, end.promise]);
    await waitForEnvironmentCleanup(service, id);
    return { code, run: service.run(runId) };
  } finally {
    off();
  }
}

/** Tool results the model received in one request, by tool name. */
export function toolResults(call: ModelCall): Record<string, string> {
  const names = new Map<string, string>();
  for (const message of call.messages) {
    for (const toolCall of message.tool_calls ?? []) names.set(toolCall.id, toolCall.function.name);
  }
  return Object.fromEntries(call.messages.filter((message) => message.role === 'tool')
    .map((message) => [names.get(message.tool_call_id ?? '') ?? '', typeof message.content === 'string' ? message.content : JSON.stringify(message.content)]));
}

/** A model answer the test releases later. */
export function heldAnswer(): { promise: Promise<ModelAnswer>; release(answer: ModelAnswer): void } {
  let release!: (answer: ModelAnswer) => void;
  const promise = new Promise<ModelAnswer>((resolve) => { release = resolve; });
  return { promise, release };
}
