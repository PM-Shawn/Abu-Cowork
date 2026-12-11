import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { finished } from 'node:stream/promises';
import { isDeepStrictEqual } from 'node:util';
import { RpcErrorCode } from '@abu/protocol';
import type { DaemonMethod, DeviceToolDefinition } from '@abu/protocol/worker';
import { buildScheduledRunPermissionCeiling, isRunPermissionCeiling, type RunPermissionCeiling } from '@/core/permissions/runPermissionCeiling';
import { TOOL_NAMES as tools } from '@/core/tools/toolNames';
import { format, getI18n, setLanguage } from '@/i18n';
import type { LanguageSetting } from '@/i18n/types';
import { EnvBackgroundJobs } from '../env/backgroundJobs';
import { environmentLimits, type EnvDriver, type EnvHandle, type Workspace } from '../env/driver';
import type { EnvFetchRequest } from '../env/egressFetch';
import type { EgressProxy } from '../env/egressProxy';
import type { EventLog } from '../link/events';
import { RpcFailure } from '../link/rpcFailure';
import type { MethodRouter } from '../link/session';
import { NotifyRouter } from '../notify/router';
import type { Store } from '../store/store';
import { CommandLog, readCommandLog } from './commandLog';
import { answerFileRequest } from './envFiles';
import { BrowserPipe } from './browserPipe';
import { BrowserLogins, loginSite } from './browserLogins';
import { BrowserTakeover, TaskBrowserLogins } from './browserTakeover';
import { ServerGoals, LEDGER_FILENAME } from './goals';
import { JobRecords } from './jobRecords';
import { dequeue, enqueue, queueHead, queuePositions, slotCount } from './queue';
import { reclaimForStart, type PausedEnvironment } from './reclaim';
import { commandOutputDirectory, commandOutputPath, decideInterruptedTurn, type RecoveryTexts } from './recovery';
import { Reminders } from './reminders';
import { conversationDirectory, RunStateStore } from './runState';
import {
  answerQuestion, beginOperation, cancelPending, completeOperation, decideApproval, enterWait, lookupAnswers, lookupApproval,
  markReminded, markUncertain, operationState, pendingItems, resolveOutcome, startedOperations, waitsForPerson, type PendingItem,
} from './waits';
import { spawnWorker, WorkerRequestFailure, type WorkerProcess } from './workerProcess';

// Runs on the server (tech plan §§3.2, 12–14): the queue, one worker process per running
// attempt, the waits between attempts, the restart decision, and the notices to the
// person. Every state change is written to SQLite first and then published as
// `run.state`.

export type RunSource = 'user' | 'goal' | 'schedule' | 'trigger' | 'handoff' | 'resume';
type RunState = 'queued' | 'running' | 'waiting' | 'finished' | 'failed' | 'stopped' | 'stoppedForHandoff';

/** The settings a worker runs with: the full set the desktop synced, with its revision. */
export interface WorkerSettings {
  revision: number;
  settings: Record<string, unknown>;
}

export interface RunServiceOptions {
  store: Store;
  browserLogins?: BrowserLogins;
  events: () => EventLog;
  envDriver: EnvDriver;
  imageVersion: string;
  cpus: number;
  totalMemoryBytes: number;
  workerPath: string;
  resourceDir: string;
  /** What the paired desktops synced; `undefined` until one has. */
  settings: () => WorkerSettings | undefined;
  /**
   * Tools that only run on a computer (tech plan §16): connectors the desktop keeps to
   * itself, brought to the server as definitions by `migration.apply` (W9 `listDeviceTools`).
   */
  deviceTools: () => DeviceToolDefinition[];
  /** The egress of an environment, for the worker's `env.fetch`. */
  egress: (envId: string) => EgressProxy;
}

export interface EnqueueRequest {
  conversationId: string;
  source: RunSource;
  message: string;
  hidden: boolean;
  goal?: { goalId: string; revision: number; round: number };
  createdByDeviceId?: string | null;
  runPermissionCeiling?: RunPermissionCeiling;
  catchup?: boolean;
}

interface StartFile {
  message: string;
  hidden: boolean;
  goal?: { goalId: string; revision: number; round: number };
}

interface RunRow {
  run_permission_ceiling: string | null;
  catchup: number;
  id: string; conversation_id: string; source: RunSource; state: RunState; waiting_for: string | null;
  state_revision: number | null; env_state: 'none' | 'running' | 'paused' | 'reclaimed'; stop_at_step_boundary: number;
  started_at: number | null; ended_at: number | null;
}

interface Settled {
  stopReason: string;
  roundsUsed: number;
  error?: string;
}

interface Attempt {
  runId: string;
  conversationId: string;
  source: RunSource;
  handle?: EnvHandle;
  browserPipe?: BrowserPipe;
  browserWait?: BrowserTakeover;
  parked?: boolean;
  logins: TaskBrowserLogins;
  worker?: WorkerProcess;
  settingsRevision?: number;
  browserPermissions?: unknown;
  settingsUpdate?: Promise<unknown>;
  /** The worker was stopped because it did not take changed website permissions. */
  permissionsRefused?: boolean;
  /** The worker answered `worker.start`; before that a stop waits for it. */
  started: boolean;
  stopRequested: boolean;
  /** Ends the worker that has not exited `STOP_EXIT_MS` after the stop. */
  stopTimer?: ReturnType<typeof setTimeout>;
  /** The worker was ended after a stop it did not finish in time. */
  killedAfterStop?: boolean;
  settled?: Settled;
}

/** How long a stopped worker has to exit before its process is ended. */
const STOP_EXIT_MS = 10_000;

const ACTIVE_STATES = "('queued', 'running', 'waiting')";
const TERMINAL_BY_REASON: Record<string, RunState> = {
  completed: 'finished', max_turns: 'finished', no_progress: 'finished', awaiting_user: 'finished',
  aborted: 'stopped', error: 'failed', stoppedForHandoff: 'stoppedForHandoff',
};

function startFilePath(dataDir: string, conversationId: string, runId: string): string {
  return join(conversationDirectory(dataDir, conversationId), 'runs', `${runId}.json`);
}

export class RunService {
  readonly store: Store;
  readonly notifications: NotifyRouter;
  readonly goals: ServerGoals;
  private readonly browserLogins: BrowserLogins;
  private readonly options: RunServiceOptions;
  private readonly runStates: RunStateStore;
  private readonly reminders: Reminders;
  private readonly jobRecords: JobRecords;
  /** Background commands per environment, for the environment instance this daemon runs. */
  private readonly envJobs = new Map<string, EnvBackgroundJobs>();
  private readonly attempts = new Map<string, Attempt>();
  private readonly handles = new Map<string, EnvHandle>();
  private readonly queuedPositions = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  /** Work that goes on after the call that began it: starting, finishing and stopping runs. */
  private readonly work = new Set<Promise<void>>();
  private halted = false;
  private pumping = false;
  private pumpRequested = false;

  private constructor(options: RunServiceOptions) {
    this.options = options;
    this.store = options.store;
    this.browserLogins = options.browserLogins ?? new BrowserLogins(options.store);
    this.runStates = new RunStateStore(options.store);
    this.notifications = new NotifyRouter(options.store, options.events);
    this.jobRecords = new JobRecords(options.store);
    this.reminders = new Reminders(options.store, (item) => this.notifyWait(item));
    this.goals = new ServerGoals({
      store: options.store,
      enqueueRound: (request) => { this.enqueue(request); },
      hasActiveRun: (conversationId) => this.activeRun(conversationId) !== undefined,
      stopRun: (conversationId) => this.stopConversation(conversationId),
      notifier: this.notifications.notifier((conversationId) => this.activeRun(conversationId)?.id),
    });
  }

  /** Recovers what the previous daemon left, then starts queued runs. */
  static async start(options: RunServiceOptions): Promise<RunService> {
    const service = new RunService(options);
    service.goals.install();
    await service.recover();
    service.goals.restore();
    service.reminders.scheduleAll();
    service.pump();
    return service;
  }

  // ── Notifications and texts ────────────────────────────────────────────

  /** Texts in the language of the synced settings. */
  private texts() {
    const settings = this.options.settings();
    if (!settings) throw new Error('No desktop has synced its settings to this server');
    setLanguage(settings.settings.language as LanguageSetting);
    return getI18n().cloudRun;
  }

  private recoveryTexts(): RecoveryTexts {
    const t = this.texts();
    return { commandInterrupted: t.commandInterrupted, commandOutputBefore: t.commandOutputBefore, commandNoOutput: t.commandNoOutput, toolInterrupted: t.toolInterrupted };
  }

  private waitText(item: PendingItem): string {
    const t = this.texts();
    const template = {
      approval: t.notifyApproval, question: t.notifyQuestion, localStep: t.notifyLocalStep, login: t.notifyLogin,
      verification: t.notifyVerification, payment: t.notifyPayment, outcome: t.notifyOutcome,
    }[item.kind];
    return format(template, { summary: item.summary });
  }

  private notifyWait(item: PendingItem): void {
    this.notifications.notify({ kind: 'action', conversationId: item.conversationId, runId: item.runId, text: this.waitText(item) });
  }

  /** Runs `listener` after every change of a run's state; returns the unsubscribe. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }

  // ── Records ────────────────────────────────────────────────────────────

  run(runId: string): RunRow {
    const row = this.store.db.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as unknown as RunRow | undefined;
    if (!row) throw new Error(`Run ${runId} does not exist`);
    return row;
  }

  /** The conversation's run that is queued, running or waiting. */
  activeRun(conversationId: string): RunRow | undefined {
    return this.store.db.prepare(`SELECT * FROM runs WHERE conversation_id = ? AND state IN ${ACTIVE_STATES}`)
      .get(conversationId) as unknown as RunRow | undefined;
  }

  private setConversationStatus(conversationId: string, status: RunState): void {
    this.store.db.prepare('UPDATE conversations SET status = ?, updated_at = ? WHERE id = ?').run(status, this.store.now(), conversationId);
  }

  private publishRunState(runId: string): void {
    const run = this.run(runId);
    const state = run.state === 'stoppedForHandoff' ? 'stopped' : run.state;
    if (state === 'waiting') {
      const item = pendingItems(this.store, runId)[0];
      this.options.events().publishEvent('run.state', run.conversation_id, {
        conversationId: run.conversation_id, state, waitingFor: item.kind,
        pending: { id: item.id, revision: item.revision, detail: { ...item.detail, summary: item.summary } as never },
      });
    } else if (state === 'queued') {
      const position = queuePositions(this.store).find((entry) => entry.runId === runId)!.position;
      this.queuedPositions.set(runId, position);
      this.options.events().publishEvent('run.state', run.conversation_id, { conversationId: run.conversation_id, state, queuePosition: position });
    } else {
      this.options.events().publishEvent('run.state', run.conversation_id, { conversationId: run.conversation_id, state });
    }
    this.changed();
  }

  /** Tells every queued run whose place changed. */
  private publishQueue(): void {
    const current = queuePositions(this.store);
    const queued = new Set(current.map((entry) => entry.runId));
    for (const runId of this.queuedPositions.keys()) if (!queued.has(runId)) this.queuedPositions.delete(runId);
    for (const entry of current) {
      if (this.queuedPositions.get(entry.runId) === entry.position) continue;
      this.queuedPositions.set(entry.runId, entry.position);
      this.options.events().publishEvent('run.state', entry.conversationId, { conversationId: entry.conversationId, state: 'queued', queuePosition: entry.position });
    }
    this.changed();
  }

  // ── Queue ──────────────────────────────────────────────────────────────

  /** Queues a new run of the conversation; it starts when a slot is free. */
  enqueue(request: EnqueueRequest, prepare?: (runId: string) => void): string {
    if (request.source === 'schedule' || request.source === 'trigger') {
      const source = request.source === 'schedule' ? 'scheduler' : 'trigger';
      if (!isRunPermissionCeiling(request.runPermissionCeiling) || request.runPermissionCeiling.source !== source) {
        throw new Error('An automation run requires its own permission ceiling');
      }
    }
    const runId = randomUUID();
    const path = startFilePath(this.store.dataDir, request.conversationId, runId);
    const start: StartFile = { message: request.message, hidden: request.hidden, ...(request.goal ? { goal: request.goal } : {}) };
    this.store.transaction(() => {
      prepare?.(runId);
      const conversation = this.store.db.prepare('SELECT id FROM conversations WHERE id = ? AND deleted_at IS NULL').get(request.conversationId);
      if (!conversation) throw new RpcFailure(RpcErrorCode.notFound, 'Conversation not found');
      if (this.activeRun(request.conversationId)) throw new RpcFailure(RpcErrorCode.invalidParams, 'The conversation already has a run');
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(start), { mode: 0o600 });
      this.store.db.prepare(`INSERT INTO runs (id, conversation_id, source, state, env_state, created_by_device_id, run_permission_ceiling, catchup)
        VALUES (?, ?, ?, 'queued', 'none', ?, ?, ?)`).run(runId, request.conversationId, request.source, request.createdByDeviceId ?? null,
          request.runPermissionCeiling ? JSON.stringify(request.runPermissionCeiling) : null, Number(request.catchup === true));
      enqueue(this.store, runId);
      this.setConversationStatus(request.conversationId, 'queued');
    });
    this.publishRunState(runId);
    this.pump();
    return runId;
  }

  /** The settings automations start runs with; `undefined` until a desktop synced them. */
  automationSettings(): Record<string, unknown> | undefined {
    return this.options.settings()?.settings;
  }

  async syncBrowserPermissions(): Promise<void> {
    const config = this.options.settings()?.settings.browserPermissionConfigV2 ?? null;
    await Promise.all([...this.attempts.values()].map(async attempt => {
      if (!attempt.worker?.running() || attempt.settled || attempt.settingsRevision === undefined) return;
      if (!isDeepStrictEqual(config, attempt.browserPermissions)) {
        attempt.browserPermissions = config;
        attempt.settingsUpdate = attempt.worker.request('worker.settings', { revision: ++attempt.settingsRevision,
          settings: { browserPermissionConfigV2: config } });
      }
      // The settings are saved whatever a worker answers. A worker that did not take the new
      // permissions is stopped, and its run continues on a new worker from its saved state.
      const [delivered] = await Promise.allSettled([attempt.settingsUpdate]);
      if (delivered.status === 'rejected' && attempt.worker.running()) {
        attempt.permissionsRefused = true;
        await attempt.worker.kill();
      }
    }));
  }

  scheduledPermissionCeiling() {
    return buildScheduledRunPermissionCeiling([
      tools.READ_FILE, tools.WRITE_FILE, tools.EDIT_FILE, tools.LIST_DIRECTORY, tools.SEARCH_FILES, tools.FIND_FILES,
      tools.RUN_COMMAND, tools.HTTP_FETCH, tools.BACKGROUND_COMMAND_OUTPUT, tools.STOP_BACKGROUND_COMMAND,
      tools.ASK_USER_QUESTION, tools.DELEGATE_TO_AGENT, ...this.options.deviceTools().map(tool => tool.name),
    ]);
  }

  /** A waiting run whose waits are all answered goes back into the queue and resumes. */
  private requeue(runId: string): void {
    const run = this.run(runId);
    if (run.state !== 'waiting' || pendingItems(this.store, runId).length > 0) return;
    this.store.transaction(() => {
      this.store.db.prepare("UPDATE runs SET state = 'queued', waiting_for = NULL WHERE id = ?").run(runId);
      enqueue(this.store, runId);
      this.setConversationStatus(run.conversation_id, 'queued');
    });
    this.publishRunState(runId);
    this.pump();
  }

  private slots(): number {
    return slotCount(this.store, this.options.cpus, this.options.totalMemoryBytes);
  }

  /**
   * Keeps `promise` until it settles, so `halt()` waits for it. Each promise handed here
   * handles the failures of its own run; a rejection that still reaches this point (the
   * database itself failing) ends the daemon.
   */
  private track(promise: Promise<void>): void {
    this.work.add(promise);
    void promise.finally(() => this.work.delete(promise));
  }

  /**
   * Starts queued runs while slots are free. `takeSlot` takes the run off the queue and
   * holds its slot at once, so each pass sees the next run.
   */
  private pump(): void {
    this.pumpRequested = true;
    if (this.pumping) return;
    this.pumping = true;
    this.track(this.admitQueued().finally(() => {
      this.pumping = false;
      if (this.pumpRequested && !this.halted) this.pump();
    }));
  }

  private async admitQueued(): Promise<void> {
    this.pumpRequested = false;
    while (!this.halted && this.busySlots() < this.slots()) {
      const runId = queueHead(this.store);
      if (!runId) return;
      const started = await this.admit(runId).catch(async (error: unknown) => {
        if (this.halted) return false;
        const attempt = this.attempts.get(runId);
        if (attempt) await this.abandonAttempt(attempt, error);
        else if (this.run(runId).state === 'queued') {
          await this.end(runId, 'failed', error instanceof Error ? error.message : String(error));
          this.goals.onRunSettled(this.run(runId).conversation_id, 'error');
        }
        return true;
      });
      if (!started) return;
    }
  }

  private async admit(head: string): Promise<boolean> {
    let runId: string | undefined = head;
    if (!this.attempts.get(head)?.parked) {
      // The run's own paused environment resumes for it: it is counted as running, and its
      // processes (a background command among them) stay. Pages waiting for the person
      // keep their memory, so they count against the budget as well.
      const conversationId = this.run(runId).conversation_id;
      const resident = await Promise.all([...this.attempts.values()].filter(active => active.parked)
        .map(active => active.handle!.memoryCurrent()));
      const { fits, reclaimed } = await reclaimForStart({
        running: this.busySlots(), totalMemoryBytes: this.options.totalMemoryBytes,
        residentBytes: resident.reduce((total, bytes) => total + bytes, 0),
        paused: this.pausedEnvironments().filter(environment => environment.conversationId !== conversationId),
      });
      if (this.halted) return false;
      if (reclaimed.length) this.changed();
      if (this.pumpRequested || queueHead(this.store) !== head) return false;
      if (!fits) {
        // A resident page can finish and release the memory the queue head needs.
        runId = queuePositions(this.store).find(entry => this.attempts.get(entry.runId)?.parked)?.runId;
        if (!runId) return false;
      }
    }
    const attempt = this.takeSlot(runId);
    if (attempt.parked) {
      attempt.parked = false;
      attempt.browserWait!.resume();
    } else await this.startAttempt(attempt);
    return true;
  }

  private busySlots(): number {
    return [...this.attempts.values()].filter(attempt => !attempt.parked).length;
  }

  // ── Environments ───────────────────────────────────────────────────────

  private pausedEnvironments(): PausedEnvironment[] {
    const rows = this.store.db.prepare("SELECT conversation_id, ended_at FROM runs WHERE env_state = 'paused'").all() as Array<{ conversation_id: string; ended_at: number }>;
    return rows.map((row) => ({
      conversationId: row.conversation_id,
      pausedAt: row.ended_at,
      memoryCurrent: async () => (await this.handle(row.conversation_id)).memoryCurrent(),
      reclaim: async () => {
        await (await this.handle(row.conversation_id)).reclaim();
        this.handles.delete(row.conversation_id);
        this.store.db.prepare("UPDATE runs SET env_state = 'reclaimed' WHERE conversation_id = ? AND env_state = 'paused'").run(row.conversation_id);
        // The next instance marks the commands the reclaim ended as interrupted.
        this.envJobs.delete(row.conversation_id);
      },
    }));
  }

  private async handle(conversationId: string): Promise<EnvHandle> {
    const cached = this.handles.get(conversationId);
    if (cached) return cached;
    const handle = await this.options.envDriver.open(conversationId);
    this.handles.set(conversationId, handle);
    return handle;
  }

  private workspace(conversationId: string): Workspace {
    const row = this.store.db.prepare('SELECT workspace_kind, workspace_id FROM conversations WHERE id = ?').get(conversationId) as { workspace_kind: Workspace['kind'] | null; workspace_id: string | null };
    return { kind: row.workspace_kind ?? 'empty', id: row.workspace_id ?? conversationId };
  }

  /** The conversation's environment, running, and recorded on this run. */
  private async environment(conversationId: string, runId: string): Promise<EnvHandle> {
    const row = this.store.db.prepare("SELECT env_state FROM runs WHERE conversation_id = ? AND env_state != 'none'").get(conversationId) as { env_state: RunRow['env_state'] } | undefined;
    let handle: EnvHandle;
    switch (row?.env_state) {
      case undefined:
      case 'reclaimed':
        // A reclaimed environment is created again over the writable layer it kept.
        handle = await this.options.envDriver.create(conversationId, {
          workspace: this.workspace(conversationId), imageVersion: this.options.imageVersion,
          limits: environmentLimits(this.options.totalMemoryBytes),
        });
        this.handles.set(conversationId, handle);
        this.envJobs.delete(conversationId);
        break;
      case 'paused':
        handle = await this.handle(conversationId);
        await handle.resume();
        break;
      default:
        handle = await this.handle(conversationId);
    }
    this.store.transaction(() => {
      this.store.db.prepare("UPDATE runs SET env_state = 'none' WHERE conversation_id = ? AND id != ?").run(conversationId, runId);
      this.store.db.prepare("UPDATE runs SET env_state = 'running' WHERE id = ?").run(runId);
    });
    return handle;
  }

  private async pauseEnvironment(runId: string, conversationId: string): Promise<void> {
    if (this.run(runId).env_state !== 'running') return;
    await (await this.handle(conversationId)).pause();
    this.store.db.prepare("UPDATE runs SET env_state = 'paused' WHERE id = ?").run(runId);
  }

  // ── Attempts ───────────────────────────────────────────────────────────

  private ledgerBytes(conversationId: string): number {
    const path = join(conversationDirectory(this.store.dataDir, conversationId), LEDGER_FILENAME);
    return existsSync(path) ? statSync(path).size : 0;
  }

  /** The run leaves the queue and holds a slot as `running`. */
  private takeSlot(runId: string): Attempt {
    const run = this.run(runId);
    const conversationId = run.conversation_id;
    const attempt: Attempt = this.attempts.get(runId) ?? { runId, conversationId, source: run.source, started: false,
      stopRequested: false, logins: new TaskBrowserLogins(this.browserLogins) };
    this.attempts.set(runId, attempt);
    this.store.transaction(() => {
      dequeue(this.store, runId);
      this.store.db.prepare("UPDATE runs SET state = 'running', waiting_for = NULL, started_at = COALESCE(started_at, ?), ended_at = NULL WHERE id = ?").run(this.store.now(), runId);
      this.setConversationStatus(conversationId, 'running');
    });
    this.publishRunState(runId);
    this.publishQueue();
    return attempt;
  }

  private async startAttempt(attempt: Attempt): Promise<void> {
    const { runId, conversationId } = attempt;
    attempt.handle = await this.environment(conversationId, runId);
    if (this.halted) return;

    const conversation = this.store.db.prepare('SELECT permission_mode, model FROM conversations WHERE id = ?').get(conversationId) as { permission_mode: string | null; model: string | null };
    if (!conversation.permission_mode || !conversation.model) throw new Error(`Conversation ${conversationId} has no permission mode or model`);
    const resume = this.runStates.revision(runId) > 0;
    const start = JSON.parse(readFileSync(startFilePath(this.store.dataDir, conversationId, runId), 'utf8')) as StartFile;
    const persisted = this.run(runId).run_permission_ceiling;
    const ceiling: unknown = persisted === null ? undefined : JSON.parse(persisted);
    if (attempt.source === 'schedule' || attempt.source === 'trigger') {
      if (!isRunPermissionCeiling(ceiling) || ceiling.source !== (attempt.source === 'schedule' ? 'scheduler' : 'trigger')) {
        throw new Error('The stored automation permission ceiling is missing or invalid');
      }
    }
    const worker = spawnWorker({
      workerPath: this.options.workerPath, dataDir: this.store.dataDir, resourceDir: this.options.resourceDir,
      handler: {
        request: (method, params) => this.answer(attempt, method, params),
        notify: (_method, params) => {
          this.options.events().publishEvent('conversation.lines', conversationId, params as never);
        },
      },
    });
    attempt.worker = worker;
    void worker.exited.then((code) => this.track(this.finishAttempt(attempt, code)));
    const settings = this.options.settings();
    if (!settings) throw new Error('No desktop has synced its settings to this server yet');
    attempt.settingsRevision = settings.revision;
    attempt.browserPermissions = settings.settings.browserPermissionConfigV2 ?? null;
    await worker.request('worker.settings', { revision: settings.revision, settings: settings.settings });
    await worker.request('worker.start', {
      runId, conversationId,
      mode: resume ? 'resume' : 'new',
      history: { source: 'ledger', ledgerWatermark: this.ledgerBytes(conversationId) },
      ...(resume ? {} : { message: start.message }),
      hidden: resume ? false : start.hidden,
      permissionMode: conversation.permission_mode,
      ...(ceiling === undefined ? {} : { runPermissionCeiling: ceiling }),
      model: JSON.parse(conversation.model) as { providerId: string; modelId: string },
      ...(start.goal ? { goal: start.goal } : {}),
      envId: conversationId,
      deviceTools: this.options.deviceTools(),
    });
    attempt.started = true;
    // A stop that came while the worker was starting.
    if (attempt.stopRequested) await this.abort(attempt);
  }

  /**
   * Asks the worker to stop at its next step boundary; a worker that exits meanwhile has stopped. One still
   * running `STOP_EXIT_MS` later is ended, and its run ends as stopped.
   */
  private async abort(attempt: Attempt): Promise<void> {
    const worker = attempt.worker!;
    if (!attempt.stopTimer) {
      attempt.stopTimer = setTimeout(() => {
        if (!worker.running()) return;
        attempt.killedAfterStop = true;
        this.track(worker.kill().then(() => {}));
      }, STOP_EXIT_MS);
      void worker.exited.then(() => { clearTimeout(attempt.stopTimer); });
    }
    await worker.request('worker.abort', { runId: attempt.runId }).then(undefined, (error: unknown) => {
      if (worker.running()) throw error;
    });
  }

  /** The last lines the worker wrote to stderr, as the end of a failure's reason. */
  private stderrTail(attempt: Attempt): string {
    const stderr = attempt.worker?.stderr().trim().split('\n').slice(-5).join('\n') ?? '';
    return stderr ? `: ${stderr}` : '';
  }

  /**
   * A run that could not start (its environment, its worker, its start files) ends as
   * failed with the reason; the daemon and the other runs go on.
   */
  private async abandonAttempt(attempt: Attempt, error: unknown): Promise<void> {
    const { runId, conversationId } = attempt;
    // The worker's exit, or the halt, already ended this attempt.
    if (this.halted || this.attempts.get(runId) !== attempt) return;
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`[runs] run ${runId} could not start:`, error);
    this.attempts.delete(runId);
    await attempt.worker?.kill();
    if (this.halted) return;
    await this.pauseEnvironment(runId, conversationId);
    if (this.halted) return;
    await this.end(runId, 'failed', `The run could not start: ${reason}${this.stderrTail(attempt)}`);
    if (this.halted) return;
    this.goals.onRunSettled(conversationId, 'error');
    this.changed();
    this.pump();
  }

  private async finishAttempt(attempt: Attempt, code: number): Promise<void> {
    attempt.browserWait?.cancel();
    attempt.browserPipe?.close();
    const { runId, conversationId } = attempt;
    if (this.halted || this.attempts.get(runId) !== attempt) return;
    this.attempts.delete(runId);
    const run = this.run(runId);
    // A worker aborted before its agent loop began reports the abort as an error: the
    // person stopped the run, so it ends as stopped.
    const settled = code === 0 && attempt.settled
      ? (attempt.stopRequested && attempt.settled.stopReason === 'error' ? { stopReason: 'aborted', roundsUsed: attempt.settled.roundsUsed } : attempt.settled)
      : undefined;
    if ((attempt.parked && (run.state === 'waiting' || run.state === 'queued'))
      || (attempt.permissionsRefused && !settled && run.state === 'running')) {
      // A worker stopped for refused permissions is handled as one that held a page for the person.
      await this.interruptBrowserRun(run, 'pageClosed');
    } else if (run.state !== 'running') {
      await this.pauseEnvironment(runId, conversationId);
    } else if (settled?.stopReason === 'suspended') {
      await this.pauseEnvironment(runId, conversationId);
      if (this.halted) return;
      this.suspend(runId);
    } else if (!settled && attempt.killedAfterStop) {
      await this.pauseEnvironment(runId, conversationId);
      if (this.halted) return;
      await this.end(runId, 'stopped');
      if (this.halted) return;
      this.goals.onRunSettled(conversationId, 'aborted');
    } else if (!settled && startedOperations(this.store, runId).length > 0) {
      // The worker ended with an external operation in flight: as after a restart, the
      // person says whether it happened, and the run keeps its continuation state.
      await this.applyRestartDecision(run);
      if (this.halted) return;
      await this.pauseEnvironment(runId, conversationId);
      if (this.halted) return;
      this.suspend(runId);
    } else {
      await this.pauseEnvironment(runId, conversationId);
      if (this.halted) return;
      if (settled) await this.end(runId, TERMINAL_BY_REASON[settled.stopReason] ?? 'finished', settled.error);
      else await this.end(runId, 'failed', `The worker exited with code ${code}${this.stderrTail(attempt)}`);
      if (this.halted) return;
      this.goals.onRunSettled(conversationId, settled ? settled.stopReason : 'error');
    }
    if (this.halted) return;
    this.changed();
    this.pump();
  }

  /** The run waits for the person; each new wait is announced once and reminded later. */
  private suspend(runId: string): void {
    const run = this.run(runId);
    const items = pendingItems(this.store, runId);
    if (!items.length) throw new Error(`Run ${runId} suspended without a wait`);
    this.store.transaction(() => {
      this.store.db.prepare("UPDATE runs SET state = 'waiting', waiting_for = ?, ended_at = ? WHERE id = ?").run(items[0].kind, this.store.now(), runId);
      this.setConversationStatus(run.conversation_id, 'waiting');
    });
    this.publishRunState(runId);
    for (const item of items) {
      if (item.remindedAt === null) {
        markReminded(this.store, item, 'reminded_at');
        this.notifyWait(item);
      }
      this.reminders.schedule(item);
    }
  }

  /** Ends the run: its continuation state goes, the files it made stay in the environment. */
  private async end(runId: string, state: RunState, error?: string): Promise<void> {
    const run = this.recordEnd(runId, state, error);
    await this.afterEnd(run, state);
  }

  /** The SQLite part of `end`. */
  private recordEnd(runId: string, state: RunState, error?: string): RunRow {
    const run = this.run(runId);
    this.store.transaction(() => {
      this.store.db.prepare('UPDATE runs SET state = ?, waiting_for = NULL, ended_at = ?, error = ? WHERE id = ?').run(state, this.store.now(), error ?? null, runId);
      dequeue(this.store, runId);
      this.runStates.clearRevision(runId);
      cancelPending(this.store, runId);
      this.setConversationStatus(run.conversation_id, state);
      const history = run.source === 'schedule' ? 'schedule_runs' : run.source === 'trigger' ? 'trigger_runs' : undefined;
      if (history) {
        const status = state === 'finished' ? 'completed' : 'error';
        const completedAt = this.store.now();
        this.store.db.prepare(`UPDATE ${history} SET outcome=?, record=json_patch(record,?)
          WHERE run_id=?`).run(status, JSON.stringify({ status, completedAt, error }), runId);
        if (history === 'schedule_runs') this.store.db.prepare('UPDATE schedule_runs SET ended_at=? WHERE run_id=?').run(completedAt, runId);
        if (state === 'finished' || state === 'failed') {
          const row = this.store.db.prepare('SELECT title FROM conversations WHERE id=?').get(run.conversation_id)!;
          const texts = this.texts();
          const title = run.catchup ? format(getI18n().schedule.catchupTaskName, { name: String(row.title) }) : String(row.title);
          this.notifications.notify({ kind: state === 'finished' ? 'scheduleDone' : 'failed', conversationId: run.conversation_id,
            runId, text: format(state === 'finished' ? texts.notifyDone : texts.notifyFailed, { title }) });
        }
      }
    });
    return run;
  }

  /** What follows an ended run's record: its files go, and the person is told. */
  private async afterEnd(run: RunRow, state: RunState): Promise<void> {
    const { id: runId, conversation_id: conversationId } = run;
    await this.runStates.discardFile(conversationId, runId);
    if (this.halted) return;
    rmSync(startFilePath(this.store.dataDir, conversationId, runId), { force: true });
    rmSync(commandOutputDirectory(this.store.dataDir, conversationId), { recursive: true, force: true });
    this.publishRunState(runId);
    this.publishQueue();
    if (run.source === 'goal' || run.source === 'schedule' || run.source === 'trigger') return;
    const title = (this.store.db.prepare('SELECT title FROM conversations WHERE id = ?').get(conversationId) as { title: string }).title;
    if (state === 'finished') this.notifications.notify({ kind: 'done', conversationId, runId, text: format(this.texts().notifyDone, { title }) });
    if (state === 'failed') this.notifications.notify({ kind: 'failed', conversationId, runId, text: format(this.texts().notifyFailed, { title }) });
  }

  // ── Worker requests ────────────────────────────────────────────────────

  private async answer(attempt: Attempt, method: DaemonMethod | string, params: Record<string, unknown>): Promise<unknown> {
    const { runId, conversationId } = attempt;
    // A halted service answers nothing more, as a stopped daemon would not; its workers are being killed.
    if (this.halted) throw new WorkerRequestFailure(-32603, 'The server is stopping');
    switch (method) {
      case 'browser.login.load':
        return attempt.logins.load(params.url as string);
      case 'browser.login.invalidate':
        attempt.logins.invalidate(params.site as string);
        return { ok: true };
      case 'browser.login.refresh':
        attempt.logins.refresh(params.sites as string[], params.state as Parameters<TaskBrowserLogins['refresh']>[1]);
        return { ok: true };
      case 'browser.frame':
        if (!attempt.browserWait) throw new Error('No browser wait is active');
        await attempt.browserWait.frame(params.transferId as string, params.data as string);
        return { ok: true };
      case 'state.load':
        return this.runStates.load(conversationId, runId);
      case 'state.save': {
        const revision = await this.runStates.save(conversationId, runId, params.expectedRevision as number, params.state as Record<string, unknown>);
        return { revision, stopRequested: attempt.stopRequested };
      }
      case 'approvals.lookup':
        return lookupApproval(this.store, conversationId, params.toolUseId as string);
      case 'questions.lookup':
        return lookupAnswers(this.store, conversationId, params.toolUseId as string);
      case 'env.exec':
        return this.exec(attempt, params);
      case 'env.file':
        return answerFileRequest(attempt.handle!, params);
      case 'env.cdp': {
        if (attempt.settled || !attempt.handle) throw new Error('Task browser is unavailable');
        const pipe = attempt.browserPipe ??= new BrowserPipe(attempt.handle.cdp());
        return params.op === 'read' ? pipe.read() : pipe.write(params.data as string);
      }
      case 'env.fetch':
        return this.options.egress(conversationId).fetch(params as unknown as EnvFetchRequest);
      case 'env.job.start':
        return this.jobsOf(conversationId, attempt.handle!).start(params as unknown as Parameters<EnvBackgroundJobs['start']>[0]);
      case 'env.job.read':
        return this.jobsOf(conversationId, attempt.handle!).read({ jobId: params.jobId as string, offset: params.offset as number });
      case 'env.job.stop':
        return this.jobsOf(conversationId, attempt.handle!).stop({ jobId: params.jobId as string });
      case 'ops.begin':
        return beginOperation(this.store, {
          runId, conversationId, toolUseId: params.toolUseId as string, toolName: params.toolName as string,
          inputDigest: params.inputDigest as string, userText: params.userText as string,
        });
      case 'ops.complete':
        completeOperation(this.store, { runId, opId: params.opId as string, result: params.result });
        return { ok: true };
      case 'wait.enter': {
        const detail = params.detail as Record<string, unknown>;
        const browser = params.kind === 'login' || params.kind === 'verification' || params.kind === 'payment';
        if (browser && (!attempt.worker || attempt.stopRequested || attempt.browserWait || typeof detail.site !== 'string' ||
          typeof detail.origin !== 'string' || typeof detail.targetId !== 'string')) throw new Error('Browser wait requires a live page');
        enterWait(this.store, {
          runId, conversationId, kind: params.kind as never, toolUseId: params.toolUseId as string, detail,
        });
        if (browser) {
          const site = loginSite('https://' + detail.site);
          const wait = new BrowserTakeover(params.toolUseId as string, site, attempt.worker!, attempt.logins);
          attempt.browserWait = wait;
          attempt.parked = true;
          this.suspend(runId);
          this.pump();
          try { await wait.continuation; }
          finally { attempt.browserWait = undefined; }
        }
        return { ok: true };
      }
      case 'localStep.invoke':
        // Running a step on a computer belongs to the device link (W14); until then the step waits.
        return { deferred: true };
      case 'run.settled':
        attempt.settled = params as unknown as Settled;
        attempt.browserWait?.cancel();
        attempt.browserPipe?.close();
        return { ok: true };
      default:
        throw new WorkerRequestFailure(-32601, `Method not found: ${method}`);
    }
  }

  private jobsOf(conversationId: string, handle: EnvHandle): EnvBackgroundJobs {
    let jobs = this.envJobs.get(conversationId);
    if (!jobs) {
      jobs = new EnvBackgroundJobs(handle, this.jobRecords, conversationId);
      this.envJobs.set(conversationId, jobs);
    }
    return jobs;
  }

  private async exec(attempt: Attempt, params: Record<string, unknown>): Promise<unknown> {
    const session = attempt.handle!.exec(params.cmd as string[], {
      cwd: params.cwd as string, env: params.env as Record<string, string>, stdin: params.stdin !== undefined,
    });
    if (session.stdin) session.stdin.end(Buffer.from(params.stdin as string, 'base64'));
    // What the command printed is kept per tool use, so a restart can show it.
    const limit = params.maxOutputBytes as number;
    const log = new CommandLog(commandOutputPath(this.store.dataDir, attempt.conversationId, params.toolUseId as string), limit, () => !this.halted);
    const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    let bytes = 0;
    let truncated = false;
    const collect = (target: Buffer[]) => (chunk: Buffer) => {
      log.append(chunk);
      const room = limit - bytes;
      if (room <= 0) { truncated = true; return; }
      if (chunk.length > room) truncated = true;
      const kept = chunk.subarray(0, room);
      target.push(kept);
      bytes += kept.length;
    };
    session.stdout.on('data', collect(output.stdout));
    session.stderr.on('data', collect(output.stderr));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void session.terminate();
    }, params.timeoutMs as number);
    const exitCode = await session.exit.finally(() => clearTimeout(timer));
    await Promise.all([finished(session.stdout), finished(session.stderr)]);
    log.flush();
    return {
      exitCode: timedOut ? null : exitCode,
      stdout: Buffer.concat(output.stdout).toString('utf8'),
      stderr: Buffer.concat(output.stderr).toString('utf8'),
      timedOut,
      truncated,
    };
  }

  // ── Answers from the person ────────────────────────────────────────────

  displayedBrowser(conversationId: string): BrowserTakeover {
    const run = this.activeRun(conversationId);
    const wait = run?.state === 'waiting' && this.attempts.get(run.id)?.browserWait;
    if (!wait) throw new RpcFailure(RpcErrorCode.notFound, 'No browser page is waiting in this conversation');
    return wait;
  }

  completeBrowser(conversationId: string, deviceId: string, transferId: string, snapshot: Awaited<ReturnType<BrowserTakeover['snapshot']>>) {
    const wait = this.displayedBrowser(conversationId);
    const run = this.activeRun(conversationId)!;
    this.store.transaction(() => {
      const changed = this.store.db.prepare(`UPDATE approvals SET state='allowed', revision=revision+1, decided_by=?, decided_at=?
        WHERE run_id=? AND tool_use_id=? AND state='pending' AND json_extract(detail, '$.kind') IN ('login','verification','payment')`)
        .run(deviceId, this.store.now(), run.id, wait.toolUseId);
      if (!changed.changes) throw new RpcFailure(RpcErrorCode.alreadyHandled, 'This browser wait was already handled');
      wait.save(deviceId, transferId, snapshot);
    });
    this.afterAnswer(run.id);
  }

  decideApproval(input: { approvalId: string; revision: number; allow: boolean; deviceId: string | null }): void {
    const { runId } = decideApproval(this.store, input);
    const wait = this.attempts.get(runId)?.browserWait;
    if (wait && lookupApproval(this.store, this.run(runId).conversation_id, wait.toolUseId)?.decision === 'deny') {
      wait.closeDisplay();
    }
    this.afterAnswer(runId);
  }

  answerQuestion(input: { questionId: string; revision: number; answer: string; deviceId: string | null }): void {
    const { runId } = answerQuestion(this.store, input);
    this.afterAnswer(runId);
  }

  /** Records the person's answer in SQLite before it returns (a refused answer throws here). */
  resolveOutcome(input: { opId: string; revision: number; choice: 'completed' | 'retry' | 'stop' }): void {
    const { runId } = resolveOutcome(this.store, { ...input, confirmedText: this.texts().outcomeConfirmed });
    if (input.choice === 'stop') this.stopRun(runId);
    else this.afterAnswer(runId);
  }

  private afterAnswer(runId: string): void {
    const run = this.run(runId);
    if (run.state !== 'waiting') return;
    if (pendingItems(this.store, runId).length > 0) this.publishRunState(runId);
    else this.requeue(runId);
  }

  /** `tasks.stop`: a running run is aborted by its worker, a queued or waiting one ends now. */
  stopConversation(conversationId: string): void {
    const run = this.activeRun(conversationId);
    if (run) this.stopRun(run.id);
  }

  /**
   * Writes the stop to SQLite before it returns: a running run is marked to stop at its
   * next step boundary (a restart then ends it as stopped), a queued or waiting run ends.
   * The worker's abort and the cleanup go on afterwards.
   */
  private stopRun(runId: string): void {
    const run = this.run(runId);
    if (run.state === 'running') {
      this.store.db.prepare('UPDATE runs SET stop_at_step_boundary = 1 WHERE id = ?').run(runId);
      const attempt = this.attempts.get(runId);
      if (!attempt) return;
      attempt.stopRequested = true;
      // Before `worker.start` is answered, `startAttempt` sends the abort once it is.
      if (attempt.started) this.track(this.abort(attempt));
      return;
    }
    if (run.state !== 'queued' && run.state !== 'waiting') return;
    this.recordEnd(runId, 'stopped');
    const live = this.attempts.get(runId);
    if (live?.browserWait) {
      live.stopRequested = true;
      live.browserWait.cancel();
      this.track(this.abort(live));
    }
    this.track(this.afterEnd(run, 'stopped').then(() => {
      if (this.halted) return;
      if (run.source === 'goal') this.goals.onRunSettled(run.conversation_id, 'aborted');
      this.pump();
    }));
  }

  // ── Restart ────────────────────────────────────────────────────────────

  /**
   * Runs the previous daemon left running resume from their saved state after the restart
   * decision; one that never saved its state starts over from its message.
   */
  private async recover(): Promise<void> {
    const lostPages = this.store.db.prepare(`SELECT r.* FROM runs r WHERE r.state IN ('running','queued','waiting')
      AND r.stop_at_step_boundary=0 AND EXISTS (SELECT 1 FROM approvals a WHERE a.run_id=r.id
        AND a.state='pending' AND json_extract(a.detail,'$.kind') IN ('login','verification','payment'))`).all() as unknown as RunRow[];
    for (const run of lostPages) await this.interruptBrowserRun(run, 'serverRestarted');
    const interrupted = this.store.db.prepare("SELECT * FROM runs WHERE state = 'running' ORDER BY started_at").all() as unknown as RunRow[];
    for (const run of interrupted) {
      if (run.stop_at_step_boundary) {
        // The person stopped the run before the restart.
        await this.pauseEnvironment(run.id, run.conversation_id);
        await this.end(run.id, 'stopped');
        this.goals.onRunSettled(run.conversation_id, 'aborted');
        continue;
      }
      const saved = await this.runStates.load(run.conversation_id, run.id);
      const status = saved?.state.status;
      if (status === 'terminal') {
        // The worker saved its outcome and the daemon stopped before it read `run.settled`.
        const reason = (saved!.state.result as { reason: string }).reason;
        await this.pauseEnvironment(run.id, run.conversation_id);
        await this.end(run.id, TERMINAL_BY_REASON[reason] ?? 'finished');
        this.goals.onRunSettled(run.conversation_id, reason);
        continue;
      }
      if (status === 'suspended' && pendingItems(this.store, run.id).length > 0) {
        await this.pauseEnvironment(run.id, run.conversation_id);
        this.suspend(run.id);
        continue;
      }
      await this.applyRestartDecision(run);
      if (pendingItems(this.store, run.id).length > 0) {
        await this.pauseEnvironment(run.id, run.conversation_id);
        this.suspend(run.id);
        continue;
      }
      this.store.transaction(() => {
        this.store.db.prepare("UPDATE runs SET state = 'queued' WHERE id = ?").run(run.id);
        enqueue(this.store, run.id);
        this.setConversationStatus(run.conversation_id, 'queued');
      });
      this.publishRunState(run.id);
    }
  }

  private async interruptBrowserRun(run: RunRow, reason: 'pageClosed' | 'serverRestarted'): Promise<void> {
    this.store.transaction(() => {
      // The restart decision below saves the step's results, which only a running run may do.
      dequeue(this.store, run.id);
      this.store.db.prepare("UPDATE runs SET state='running', waiting_for=NULL WHERE id=?").run(run.id);
      this.store.db.prepare(`UPDATE approvals SET state='cancelled', revision=revision+1, decided_at=?, detail=json_set(detail,'$.reason',?)
        WHERE run_id=? AND state='pending' AND json_extract(detail,'$.kind') IN ('login','verification','payment')`).run(this.store.now(), reason, run.id);
    });
    await this.pauseEnvironment(run.id, run.conversation_id);
    await this.applyRestartDecision(run);
    if (pendingItems(this.store, run.id).length) {
      dequeue(this.store, run.id);
      this.suspend(run.id);
    } else {
      this.store.transaction(() => {
        dequeue(this.store, run.id);
        this.store.db.prepare("UPDATE runs SET state='queued', waiting_for=NULL WHERE id=?").run(run.id);
        enqueue(this.store, run.id);
        this.setConversationStatus(run.conversation_id, 'queued');
      });
      this.publishRunState(run.id);
    }
  }

  /**
   * The restart decision (tech plan §13) for a run whose worker ended mid-step: each tool
   * of the current step without a result gets the result its case calls for, and each
   * external operation that started and never completed becomes uncertain, for the person.
   */
  private async applyRestartDecision(run: RunRow): Promise<void> {
    const started = startedOperations(this.store, run.id);
    const saved = await this.runStates.load(run.conversation_id, run.id);
    if (saved) {
      const closed = this.store.db.prepare(`SELECT tool_use_id FROM approvals WHERE run_id=? AND state='cancelled'
        AND json_extract(detail,'$.reason')='serverRestarted'`).all(run.id);
      const closedCalls = new Set(closed.map(row => row.tool_use_id));
      const decision = decideInterruptedTurn({
        state: saved.state,
        operation: (toolUseId) => operationState(this.store, toolUseId),
        waiting: (toolUseId) => waitsForPerson(this.store, run.id, toolUseId),
        closedBrowserPage: toolUseId => closedCalls.has(toolUseId) ? this.texts().browserPageClosed : undefined,
        commandOutput: (toolUseId) => readCommandLog(commandOutputPath(this.store.dataDir, run.conversation_id, toolUseId)),
        texts: this.recoveryTexts(),
      });
      if (decision.changed) await this.runStates.replace(run.conversation_id, run.id, saved.revision, decision.state);
    }
    if (started.length) {
      this.store.transaction(() => {
        for (const operation of started) markUncertain(this.store, operation.id);
      });
    }
  }

  /**
   * Stops every worker without recording an outcome, the way a killed daemon leaves its
   * runs, after the work already under way reaches a point it can stop at. Tests use it
   * to restart the service over the same records.
   */
  async halt(): Promise<void> {
    this.halted = true;
    this.reminders.stop();
    this.goals.stop();
    for (const attempt of this.attempts.values()) {
      attempt.browserWait?.cancel();
      attempt.browserPipe?.close();
    }
    await Promise.all([...this.attempts.values()].map((attempt) => attempt.worker?.kill()));
    while (this.work.size) await Promise.allSettled([...this.work]);
    this.jobRecords.close();
  }
}

/** The session methods that act on runs (tech plan §8.3). */
export function registerRunMethods(router: MethodRouter, runs: () => RunService): void {
  // A request with a `clientRequestId` records its answer in the same SQLite transaction
  // as its change, so these handlers return once the change is written; the work that
  // follows a stop goes on after the answer.
  router.register('tasks.stop', ({ conversationId }) => {
    runs().stopConversation(conversationId);
    return { ok: true };
  });
  router.register('goals.continue', ({ conversationId }) => {
    runs().goals.continueGoal(conversationId);
    return { ok: true };
  });
  router.register('approvals.decide', ({ approvalId, revision, allow }, context) => {
    runs().decideApproval({ approvalId, revision, allow, deviceId: context.device.deviceId });
    return { ok: true };
  });
  router.register('questions.answer', ({ questionId, revision, answer }, context) => {
    runs().answerQuestion({ questionId, revision, answer, deviceId: context.device.deviceId });
    return { ok: true };
  });
  router.register('outcomes.resolve', ({ opId, revision, choice }) => {
    runs().resolveOutcome({ opId, revision, choice });
    return { ok: true };
  });
}
