import { randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { finished } from 'node:stream/promises';
import { RpcErrorCode } from '@abu/protocol';
import { WORKER_ERROR_CODES, type DaemonMethod, type DeviceToolDefinition } from '@abu/protocol/worker';
import { format, getI18n, setLanguage } from '@/i18n';
import type { LanguageSetting } from '@/i18n/types';
import { EnvBackgroundJobs } from '../env/backgroundJobs';
import { environmentLimits, type EnvDriver, type EnvHandle, type EnvPath, type Workspace } from '../env/driver';
import type { EnvFetchRequest } from '../env/egressFetch';
import type { EgressProxy } from '../env/egressProxy';
import type { EventLog } from '../link/events';
import { RpcFailure } from '../link/rpcFailure';
import type { MethodRouter } from '../link/session';
import { NotifyRouter } from '../notify/router';
import type { Store } from '../store/store';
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
  events: () => EventLog;
  envDriver: EnvDriver;
  imageVersion: string;
  cpus: number;
  totalMemoryBytes: number;
  workerPath: string;
  resourceDir: string;
  settings: () => WorkerSettings;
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
}

interface StartFile {
  message: string;
  hidden: boolean;
  goal?: { goalId: string; revision: number; round: number };
}

interface RunRow {
  id: string; conversation_id: string; source: RunSource; state: RunState; waiting_for: string | null;
  state_revision: number | null; env_state: 'none' | 'running' | 'paused' | 'reclaimed'; started_at: number | null; ended_at: number | null;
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
  worker?: WorkerProcess;
  stopRequested: boolean;
  settled?: Settled;
}

const ACTIVE_STATES = "('queued', 'running', 'waiting')";
const TERMINAL_BY_REASON: Record<string, RunState> = {
  completed: 'finished', max_turns: 'finished', no_progress: 'finished', awaiting_user: 'finished',
  aborted: 'stopped', error: 'failed', stoppedForHandoff: 'stoppedForHandoff',
};
/** envd reports a missing path with the operating system's text for ENOENT. */
const ENV_NOT_FOUND = /\(os error 2\)$/;

function startFilePath(dataDir: string, conversationId: string, runId: string): string {
  return join(conversationDirectory(dataDir, conversationId), 'runs', `${runId}.json`);
}

export class RunService {
  readonly store: Store;
  readonly notifications: NotifyRouter;
  readonly goals: ServerGoals;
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
  private readonly starting = new Set<Promise<void>>();
  private halted = false;

  private constructor(options: RunServiceOptions) {
    this.options = options;
    this.store = options.store;
    this.runStates = new RunStateStore(options.store);
    this.notifications = new NotifyRouter(options.store, options.events);
    this.jobRecords = new JobRecords(options.store);
    this.reminders = new Reminders(options.store, (item) => this.notifyWait(item));
    this.goals = new ServerGoals({
      store: options.store,
      enqueueRound: (request) => { this.enqueue(request); },
      hasActiveRun: (conversationId) => this.activeRun(conversationId) !== undefined,
      stopRun: (conversationId) => { void this.stopConversation(conversationId); },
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
    setLanguage(this.options.settings().settings.language as LanguageSetting);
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
  enqueue(request: EnqueueRequest): string {
    const conversation = this.store.db.prepare('SELECT id FROM conversations WHERE id = ? AND deleted_at IS NULL').get(request.conversationId);
    if (!conversation) throw new RpcFailure(RpcErrorCode.notFound, 'Conversation not found');
    if (this.activeRun(request.conversationId)) throw new RpcFailure(RpcErrorCode.invalidParams, 'The conversation already has a run');
    const runId = randomUUID();
    const path = startFilePath(this.store.dataDir, request.conversationId, runId);
    mkdirSync(dirname(path), { recursive: true });
    const start: StartFile = { message: request.message, hidden: request.hidden, ...(request.goal ? { goal: request.goal } : {}) };
    writeFileSync(path, JSON.stringify(start), { mode: 0o600 });
    this.store.transaction(() => {
      this.store.db.prepare(`INSERT INTO runs (id, conversation_id, source, state, env_state, created_by_device_id)
        VALUES (?, ?, ?, 'queued', 'none', ?)`).run(runId, request.conversationId, request.source, request.createdByDeviceId ?? null);
      enqueue(this.store, runId);
      this.setConversationStatus(request.conversationId, 'queued');
    });
    this.publishRunState(runId);
    this.pump();
    return runId;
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
   * Starts queued runs while slots are free. `startAttempt` takes its run off the queue
   * and holds its slot before its first await, so each pass sees the next run.
   */
  private pump(): void {
    while (!this.halted && this.attempts.size < this.slots()) {
      const runId = queueHead(this.store);
      if (!runId) return;
      const starting = this.startAttempt(runId);
      this.starting.add(starting);
      void starting.finally(() => this.starting.delete(starting));
    }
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

  private async startAttempt(runId: string): Promise<void> {
    const run = this.run(runId);
    const conversationId = run.conversation_id;
    const attempt: Attempt = { runId, conversationId, source: run.source, stopRequested: false };
    this.attempts.set(runId, attempt);
    this.store.transaction(() => {
      dequeue(this.store, runId);
      this.store.db.prepare("UPDATE runs SET state = 'running', waiting_for = NULL, started_at = ?, ended_at = NULL WHERE id = ?").run(this.store.now(), runId);
      this.setConversationStatus(conversationId, 'running');
    });
    this.publishRunState(runId);
    this.publishQueue();

    const reclaimed = await reclaimForStart({
      running: this.attempts.size - 1, totalMemoryBytes: this.options.totalMemoryBytes, paused: this.pausedEnvironments(),
    });
    if (reclaimed.length) this.changed();
    attempt.handle = await this.environment(conversationId, runId);

    const conversation = this.store.db.prepare('SELECT permission_mode, model FROM conversations WHERE id = ?').get(conversationId) as { permission_mode: string | null; model: string | null };
    if (!conversation.permission_mode || !conversation.model) throw new Error(`Conversation ${conversationId} has no permission mode or model`);
    const resume = this.runStates.revision(runId) > 0;
    const start = JSON.parse(readFileSync(startFilePath(this.store.dataDir, conversationId, runId), 'utf8')) as StartFile;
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
    void worker.exited.then((code) => this.finishAttempt(attempt, code));
    const settings = this.options.settings();
    await worker.request('worker.settings', { revision: settings.revision, settings: settings.settings });
    await worker.request('worker.start', {
      runId, conversationId,
      mode: resume ? 'resume' : 'new',
      history: { source: 'ledger', ledgerWatermark: this.ledgerBytes(conversationId) },
      ...(resume ? {} : { message: start.message }),
      hidden: resume ? false : start.hidden,
      permissionMode: conversation.permission_mode,
      model: JSON.parse(conversation.model) as { providerId: string; modelId: string },
      ...(start.goal ? { goal: start.goal } : {}),
      envId: conversationId,
      deviceTools: this.options.deviceTools(),
    });
    if (attempt.stopRequested) await worker.request('worker.abort', { runId });
  }

  private async finishAttempt(attempt: Attempt, code: number): Promise<void> {
    if (this.halted) return;
    const { runId, conversationId } = attempt;
    this.attempts.delete(runId);
    const run = this.run(runId);
    if (run.state === 'running') {
      const settled = attempt.settled;
      if (code === 0 && settled?.stopReason === 'suspended') {
        await this.pauseEnvironment(runId, conversationId);
        this.suspend(runId);
      } else {
        await this.pauseEnvironment(runId, conversationId);
        if (code === 0 && settled) {
          await this.end(runId, TERMINAL_BY_REASON[settled.stopReason] ?? 'finished', settled.error);
        } else {
          const stderr = attempt.worker?.stderr().trim().split('\n').slice(-5).join('\n') ?? '';
          await this.end(runId, 'failed', `The worker exited with code ${code}${stderr ? `: ${stderr}` : ''}`);
        }
        this.goals.onRunSettled(conversationId, settled && code === 0 ? settled.stopReason : 'error');
      }
    } else {
      await this.pauseEnvironment(runId, conversationId);
    }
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
    const run = this.run(runId);
    const conversationId = run.conversation_id;
    this.store.transaction(() => {
      this.store.db.prepare('UPDATE runs SET state = ?, waiting_for = NULL, ended_at = ?, error = ? WHERE id = ?').run(state, this.store.now(), error ?? null, runId);
      dequeue(this.store, runId);
      this.runStates.clearRevision(runId);
      cancelPending(this.store, runId);
      this.setConversationStatus(conversationId, state);
    });
    await this.runStates.discardFile(conversationId, runId);
    rmSync(startFilePath(this.store.dataDir, conversationId, runId), { force: true });
    rmSync(commandOutputDirectory(this.store.dataDir, conversationId), { recursive: true, force: true });
    this.publishRunState(runId);
    this.publishQueue();
    if (run.source === 'goal') return;
    const title = (this.store.db.prepare('SELECT title FROM conversations WHERE id = ?').get(conversationId) as { title: string }).title;
    if (state === 'finished') this.notifications.notify({ kind: 'done', conversationId, runId, text: format(this.texts().notifyDone, { title }) });
    if (state === 'failed') this.notifications.notify({ kind: 'failed', conversationId, runId, text: format(this.texts().notifyFailed, { title }) });
  }

  // ── Worker requests ────────────────────────────────────────────────────

  private async answer(attempt: Attempt, method: DaemonMethod | string, params: Record<string, unknown>): Promise<unknown> {
    const { runId, conversationId } = attempt;
    switch (method) {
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
        return this.file(attempt.handle!, params);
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
      case 'wait.enter':
        enterWait(this.store, {
          runId, conversationId, kind: params.kind as never, toolUseId: params.toolUseId as string, detail: params.detail as Record<string, unknown>,
        });
        return { ok: true };
      case 'localStep.invoke':
        // Running a step on a computer belongs to the device link (W14); until then the step waits.
        return { deferred: true };
      case 'run.settled':
        attempt.settled = params as unknown as Settled;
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
    const path = commandOutputPath(this.store.dataDir, attempt.conversationId, params.toolUseId as string);
    mkdirSync(dirname(path), { recursive: true });
    const record = createWriteStream(path, { flags: 'w', mode: 0o600 });
    const limit = params.maxOutputBytes as number;
    const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    let bytes = 0;
    let truncated = false;
    const collect = (target: Buffer[]) => (chunk: Buffer) => {
      record.write(chunk);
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
    record.end();
    await finished(record);
    return {
      exitCode: timedOut ? null : exitCode,
      stdout: Buffer.concat(output.stdout).toString('utf8'),
      stderr: Buffer.concat(output.stderr).toString('utf8'),
      timedOut,
      truncated,
    };
  }

  private async file(handle: EnvHandle, params: Record<string, unknown>): Promise<unknown> {
    const path = params.path as EnvPath;
    const notFound = (error: Error): never => {
      if (ENV_NOT_FOUND.test(error.message)) throw new WorkerRequestFailure(WORKER_ERROR_CODES.notFound, 'Path does not exist');
      throw error;
    };
    switch (params.op) {
      case 'read':
        return { data: Buffer.from(await handle.file.read(path).then(undefined, notFound)).toString('base64') };
      case 'write':
        await handle.file.write(path, Buffer.from(params.data as string, 'base64'));
        return { ok: true };
      case 'list':
        return { entries: await handle.file.list(path).then(undefined, notFound) };
      case 'mkdir':
        await handle.file.mkdir(path);
        return { ok: true };
      case 'rename': {
        const to = params.to as EnvPath;
        if (to.root !== path.root) throw new WorkerRequestFailure(-32602, 'A file moves within its own root');
        await handle.file.rename(path, to).then(undefined, notFound);
        return { ok: true };
      }
      case 'remove':
        await handle.file.remove(path).then(undefined, notFound);
        return { ok: true };
      case 'digest':
        return { sha256: await handle.file.digest(path).then(undefined, notFound) };
      default:
        throw new WorkerRequestFailure(-32602, `Unknown file operation ${String(params.op)}`);
    }
  }

  // ── Answers from the person ────────────────────────────────────────────

  decideApproval(input: { approvalId: string; revision: number; allow: boolean; deviceId: string | null }): void {
    const { runId } = decideApproval(this.store, input);
    this.afterAnswer(runId);
  }

  answerQuestion(input: { questionId: string; revision: number; answer: string; deviceId: string | null }): void {
    const { runId } = answerQuestion(this.store, input);
    this.afterAnswer(runId);
  }

  /**
   * Records the person's answer in SQLite before it returns (a refused answer throws here);
   * the promise covers what a stop does afterwards.
   */
  resolveOutcome(input: { opId: string; revision: number; choice: 'completed' | 'retry' | 'stop' }): Promise<void> {
    const { runId } = resolveOutcome(this.store, { ...input, confirmedText: this.texts().outcomeConfirmed });
    if (input.choice === 'stop') return this.stopRun(runId);
    this.afterAnswer(runId);
    return Promise.resolve();
  }

  private afterAnswer(runId: string): void {
    const run = this.run(runId);
    if (run.state !== 'waiting') return;
    if (pendingItems(this.store, runId).length > 0) this.publishRunState(runId);
    else this.requeue(runId);
  }

  /** `tasks.stop`: a running run is aborted by its worker, a queued or waiting one ends now. */
  stopConversation(conversationId: string): Promise<void> {
    const run = this.activeRun(conversationId);
    if (!run) return Promise.resolve();
    return this.stopRun(run.id);
  }

  /**
   * Records the stop before it returns: the running attempt is marked, or a queued or
   * waiting run ends in SQLite (`end` writes its row before its first await). The promise
   * covers the worker's abort and the cleanup that follow.
   */
  private stopRun(runId: string): Promise<void> {
    const run = this.run(runId);
    const attempt = this.attempts.get(runId);
    if (run.state === 'running' && attempt) {
      attempt.stopRequested = true;
      return attempt.worker ? attempt.worker.request('worker.abort', { runId }).then(() => undefined) : Promise.resolve();
    }
    if (run.state !== 'queued' && run.state !== 'waiting') return Promise.resolve();
    return this.end(runId, 'stopped').then(() => {
      if (run.source === 'goal') this.goals.onRunSettled(run.conversation_id, 'aborted');
      this.pump();
    });
  }

  // ── Restart ────────────────────────────────────────────────────────────

  /**
   * Runs the previous daemon left running resume from their saved state after the restart
   * decision; one that never saved its state starts over from its message.
   */
  private async recover(): Promise<void> {
    const interrupted = this.store.db.prepare("SELECT * FROM runs WHERE state = 'running' ORDER BY started_at").all() as unknown as RunRow[];
    for (const run of interrupted) {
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
      const started = startedOperations(this.store, run.id);
      if (saved) {
        const decision = decideInterruptedTurn({
          state: saved.state,
          operation: (toolUseId) => operationState(this.store, toolUseId),
          waiting: (toolUseId) => waitsForPerson(this.store, run.id, toolUseId),
          commandOutput: (toolUseId) => {
            const path = commandOutputPath(this.store.dataDir, run.conversation_id, toolUseId);
            return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
          },
          texts: this.recoveryTexts(),
        });
        if (decision.changed) await this.runStates.replace(run.conversation_id, run.id, saved.revision, decision.state);
      }
      if (started.length) {
        this.store.transaction(() => {
          for (const operation of started) markUncertain(this.store, operation.id);
        });
      }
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

  /**
   * Stops every worker without recording an outcome, the way a killed daemon leaves its
   * runs. Tests use it to restart the service over the same records.
   */
  async halt(): Promise<void> {
    this.halted = true;
    this.reminders.stop();
    this.goals.stop();
    await Promise.allSettled([...this.starting]);
    await Promise.all([...this.attempts.values()].map((attempt) => attempt.worker?.kill()));
    this.jobRecords.flush();
  }
}

/** The session methods that act on runs (tech plan §8.3). */
export function registerRunMethods(router: MethodRouter, runs: () => RunService): void {
  // A request with a `clientRequestId` records its answer in the same SQLite transaction
  // as its change, so these handlers return once the change is written; the work that
  // follows a stop goes on after the answer.
  router.register('tasks.stop', ({ conversationId }) => {
    void runs().stopConversation(conversationId);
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
    void runs().resolveOutcome({ opId, revision, choice });
    return { ok: true };
  });
}
