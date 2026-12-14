import { randomUUID } from 'node:crypto';
import { existsSync, linkSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { finished } from 'node:stream/promises';
import { isDeepStrictEqual } from 'node:util';
import { methods, RpcErrorCode, runFailureReason } from '@abu/protocol';
import type { DiskFailureReason } from './storage';
import { deviceTool, WORKER_ERROR_CODES, type DaemonMethod, type DeviceToolDefinition } from '@abu/protocol/worker';
import { z } from 'zod';
import { buildScheduledRunPermissionCeiling, isRunPermissionCeiling, type RunPermissionCeiling } from '@/core/permissions/runPermissionCeiling';
import { TOOL_NAMES as tools } from '@/core/tools/toolNames';
import { format, getI18n, setLanguage } from '@/i18n';
import type { LanguageSetting } from '@/i18n/types';
import { EnvBackgroundJobs } from '../env/backgroundJobs';
import { environmentId, environmentLimits, throwFailures, type EnvDriver, type EnvHandle, type ExecSession, type Workspace } from '../env/driver';
import type { EnvFetchRequest } from '../env/egressFetch';
import type { EgressProxy } from '../env/egressProxy';
import type { EventLog } from '../link/events';
import { RpcFailure } from '../link/rpcFailure';
import type { MethodRouter } from '../link/session';
import { NotifyRouter, type NotifyKind } from '../notify/router';
import type { Store } from '../store/store';
import { deleteSetting, getSetting, setSetting } from '../store/settings';
import { CommandLog, readCommandLog } from './commandLog';
import { connectorEnvironmentCount, reserveConnectorEnvironment } from './connectors';
import { answerFileRequest } from './envFiles';
import { BrowserPipe } from './browserPipe';
import { BrowserLogins, loginSite } from './browserLogins';
import { BrowserTakeover, TaskBrowserLogins } from './browserTakeover';
import { ServerGoals, LEDGER_FILENAME } from './goals';
import { JobRecords } from './jobRecords';
import { builtinDeviceTools, invokeLocalStep, lookupDeviceApproval, publishDeviceStepDenied } from './localStep';
import { activeHandoff as pendingHandoff, cancelStoppedHandoff, revokeHandoff } from './handoff';
import { applyFileOps, onFileOpsFinished, requireFinishedFileOps } from './fileOps';
import { heldRunKey, holdRun, restoreHeldRun, type HeldRun } from './heldRuns';
import type { SessionRegistry } from '../link/session';
import { dequeue, enqueue, firstFreshInQueue, queueHead, queuePositions, slotCount } from './queue';
import { fitsTaskMemory, reclaimForStart, type PausedEnvironment } from './reclaim';
import { commandOutputDirectory, commandOutputPath, decideInterruptedTurn, type RecoveryTexts } from './recovery';
import { Reminders } from './reminders';
import { openRunConnectors, removeLeftoverConnectors, type MigratedConnector, type RunConnectors, type SelectConnectorDriver } from './runConnectors';
import { conversationDirectory, makeDirectory, RUN_STATE_FILENAME, RunStateStore, syncDirectory } from './runState';
import { rejectReservedConversationId } from './workspaces';
import {
  answerQuestion, beginOperation, cancelPending, completeOperation, currentWait, decideApproval, enterWait, lookupAnswers, lookupApproval,
  markReminded, markUncertain, operationState, pendingItems, resolveOutcome, startedOperations, waitsForPerson, type PendingItem,
} from './waits';
import { spawnWorker, WorkerRequestFailure, type WorkerProcess } from './workerProcess';

// Runs on the server (tech plan §§3.2, 12–14): the queue, one worker process per running
// attempt, the waits between attempts, the restart decision, and the notices to the
// person. Every state change is written to SQLite first and then published as
// `run.state`.

export type RunSource = 'user' | 'goal' | 'schedule' | 'trigger' | 'handoff' | 'resume';
export type RunState = 'queued' | 'running' | 'waiting' | 'finished' | 'failed' | 'stopped' | 'stoppedForHandoff';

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
  /** Read at the start of each run; undefined while no desktop has synced its settings. */
  settings: () => WorkerSettings | undefined;
  /**
   * Tools that only run on a computer (tech plan §16): connectors the desktop keeps to
   * itself, brought to the server as definitions by `migration.apply` (W9 `listDeviceTools`).
   */
  deviceTools: () => DeviceToolDefinition[];
  /**
   * The connectors the desktops brought to the server (`readMigratedConnectors`): a run
   * takes the ones present when it first starts, and each attempt connects them as they are then.
   */
  connectors: () => MigratedConnector[];
  /** The driver of the connector environment an attempt's stdio connectors run in. */
  connectorDriver: SelectConnectorDriver;
  deviceSessions?: () => SessionRegistry;
  /** The egress of an environment, for the worker's `env.fetch`. */
  egress: (envId: string) => EgressProxy;
  /** Runs inside the transaction that records a run's end (results to write back, §11.2). */
  onRunEnded?: (conversationId: string, state: RunState) => void;
}

export interface EnqueueRequest {
  conversationId: string;
  source: RunSource;
  message: string;
  hidden: boolean;
  goal?: { goalId: string; revision: number; round: number };
  queuedInput?: Pick<HandoffInput, 'id' | 'timestamp'>;
  createdByDeviceId?: string | null;
  runPermissionCeiling?: RunPermissionCeiling;
  catchup?: boolean;
}

/** The texts of a schedule or trigger run's end notice, in the language of the settings its attempt started with. */
interface EndTexts { notifyDone: string; notifyFailed: string; catchupTaskName: string }

/** `runs/<runId>.json`: what a run starts from, written before its record commits. */
const startFile = z.strictObject({
  deviceTools: z.array(deviceTool).optional(),
  connectors: z.array(z.string().min(1)).optional(),
  message: z.string(),
  hidden: z.boolean(),
  queuedInput: z.strictObject({ id: z.string().min(1), timestamp: z.number().int().nonnegative() }).optional(),
  goal: z.strictObject({ goalId: z.string().min(1), revision: z.number().int().nonnegative(), round: z.number().int().nonnegative() }).optional(),
});
type StartFile = z.output<typeof startFile>;

/** A read of a start file that failed in the storage itself: the daemon ends, and the next start reads it again. */
class StorageFailure extends Error {}

/**
 * The run's start file. One a power cut cut off, one that is gone and one of another shape
 * end the run; any other failure to read it is a `StorageFailure`.
 */
function readStartFile(dataDir: string, conversationId: string, runId: string): StartFile {
  let text: string;
  try {
    text = readFileSync(startFilePath(dataDir, conversationId, runId), 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') throw new Error('The run has no start file', { cause: error });
    throw new StorageFailure('The start file could not be read', { cause: error });
  }
  const parsed = startFile.safeParse(JSON.parse(text));
  if (!parsed.success) throw new Error('The start file does not match its schema');
  return parsed.data;
}

type HandoffInput = NonNullable<z.output<typeof methods['handoff.toCloud']['params']>['package']['queuedInputs']>[number];
interface HandoffTurn extends HandoffInput { hidden?: boolean }
const handoffQueuePrefix = 'handoff:queue:';

interface RunRow {
  run_permission_ceiling: string | null;
  catchup: number;
  id: string; conversation_id: string; source: RunSource; state: RunState; waiting_for: string | null;
  state_revision: number | null; env_state: 'none' | 'running' | 'paused' | 'reclaimed'; stop_at_step_boundary: number;
  started_at: number | null; ended_at: number | null; error: string | null;
  /** JSON `EndTexts` and `RecoveryTexts` of the run's last attempt. */
  end_texts: string | null; recovery_texts: string | null;
}

interface Settled {
  stopReason: string;
  roundsUsed: number;
  error?: string;
}

interface Attempt {
  deviceTools?: DeviceToolDefinition[];
  /** The attempt's connector connections and environment; closed when the attempt ends. */
  connectors?: RunConnectors;
  opening: AbortController;
  connecting?: Promise<RunConnectors>;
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
  /** The worker answered `worker.start` and can receive stop requests. */
  started: boolean;
  stopRequested: boolean;
  /** A reclaim requests a step boundary before the abort and the end of the process. */
  escalatingStop?: boolean;
  stopTimer?: ReturnType<typeof setTimeout>;
  /** The worker's process was ended after the escalating stop. */
  killedAfterStop?: boolean;
  /** The commands the worker is waiting on (`env.exec`). */
  commands: Set<ExecSession>;
  diskFailure?: DiskFailureReason;
  /** The environment stops when the attempt ends; other attempts pause theirs. */
  stopEnvironment?: boolean;
  pausedForUpdate?: boolean;
  lateDeviceOutcome?: boolean;
  settled?: Settled;
  /** The tool result of an operation the person confirmed, in the language the attempt started with. */
  outcomeConfirmed?: string;
  /** The end notice texts, in the language the attempt started with. */
  endTexts?: EndTexts;
}

export type RunFailureReason = z.output<typeof runFailureReason>;
/**
 * No desktop has synced its settings yet: `runs.error` of a run that started before then, and the
 * error of an automation occurrence that came due before then.
 */
export const SETTINGS_NOT_SYNCED: RunFailureReason = 'settingsNotSynced';

/** A run that cannot start for a reason the desktop words itself, from `run.state`. */
class RunRefusal extends Error {
  readonly reason: RunFailureReason;

  constructor(reason: RunFailureReason) {
    super(reason);
    this.reason = reason;
  }
}

/** How long a stopped worker has to exit before its process is ended. */
const STOP_EXIT_MS = 10_000;

const ACTIVE_STATES = "('queued', 'running', 'waiting')";
/** A reclaim's stop aborts a worker that did not stop at its step boundary after this long. */
const STOP_ABORT_MS = 10_000;
/** ...and ends the process of a worker that did not take the abort after this long. */
const STOP_KILL_MS = 10_000;

const TERMINAL_BY_REASON: Record<string, RunState> = {
  completed: 'finished', max_turns: 'finished', no_progress: 'finished', awaiting_user: 'finished',
  aborted: 'stopped', error: 'failed', stoppedForHandoff: 'stoppedForHandoff',
};

function startFilePath(dataDir: string, conversationId: string, runId: string): string {
  return join(conversationDirectory(dataDir, conversationId), 'runs', `${runId}.json`);
}

function writeStartFile(path: string, start: StartFile): void {
  writeFileSync(`${path}.tmp`, JSON.stringify(start), { mode: 0o600, flush: true });
  renameSync(`${path}.tmp`, path);
  syncDirectory(dirname(path));
}

/**
 * The run's state file at the step boundary where a move back asked its worker to stop: a move
 * cancelled after the worker took the stop continues the run from it, after a restart as well.
 */
function boundaryFilePath(dataDir: string, conversationId: string, runId: string): string {
  return join(conversationDirectory(dataDir, conversationId), 'runs', `${runId}.boundary`);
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
  private readonly settlingAttempts = new Set<Attempt>();
  private readonly handoffBoundaries = new Map<string, () => Promise<boolean>>();
  private readonly handles = new Map<string, EnvHandle>();
  private readonly queuedPositions = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  /** Work that goes on after the call that began it: starting, finishing and stopping runs. */
  private readonly work = new Set<Promise<void>>();
  private readonly stopWatchingFileOps: () => void;
  private halted = false;
  private pumping = false;
  private pumpRequested = false;
  private halting?: Promise<void>;
  private dispatchPaused = false;
  private pauseAtBoundary = false;

  setUpdatePause(paused: boolean, atBoundary = false): void {
    this.dispatchPaused = paused;
    this.pauseAtBoundary = paused && atBoundary;
    if (!paused) this.pump();
  }

  /**
   * Ends a running run for a disk reason. Lack of space and a task over its writable limit stop
   * the worker, the command it runs and the conversation's background commands at once (those read
   * as interrupted, with their output kept); unreadable task files wait for the step boundary.
   * Files already written stay in the environment either way. With `stopEnvironment` the
   * environment stops when the attempt ends (envctl `stop`, its writable layer kept), which ends
   * every process in it; the next run creates it again.
   */
  async failForDisk(runId: string, reason: DiskFailureReason, stopEnvironment: boolean): Promise<void> {
    const attempt = this.attempts.get(runId);
    if (!attempt || this.run(runId).state !== 'running') return;
    this.store.db.prepare("UPDATE runs SET error=?, stop_at_step_boundary=1 WHERE id=?").run(reason, runId);
    attempt.diskFailure = reason;
    attempt.stopEnvironment = stopEnvironment;
    if (!attempt.worker) attempt.opening.abort();
    if (reason === 'workspaceUnreadable') return;
    // The worker goes first, so it takes no further step with the stopped command's result.
    await Promise.all([
      attempt.worker?.kill(), ...[...attempt.commands].map(command => command.terminate()),
      this.envJobs.get(attempt.conversationId)?.interruptAll(),
    ]);
  }

  private constructor(options: RunServiceOptions) {
    this.options = options;
    this.store = options.store;
    this.browserLogins = options.browserLogins ?? new BrowserLogins(options.store);
    this.runStates = new RunStateStore(options.store);
    this.notifications = new NotifyRouter(options.store, options.events);
    this.jobRecords = new JobRecords(options.store);
    this.reminders = new Reminders(options.store, (item) => this.remindWait(item));
    this.goals = new ServerGoals({
      store: options.store,
      useSyncedLanguage: () => this.useSyncedLanguage(),
      enqueueRound: (request) => { this.enqueue(request); },
      hasActiveRun: (conversationId) => this.activeRun(conversationId) !== undefined,
      stopRun: (conversationId) => this.stopConversation(conversationId),
      notifier: this.notifications.notifier((conversationId) => this.activeRun(conversationId)?.id),
    });
    // A conversation's queued run waits until its handoff file changes are made.
    this.stopWatchingFileOps = onFileOpsFinished(options.store, () => this.pump());
  }

  /** Recovers what the previous daemon left, then starts queued runs. */
  static async start(options: RunServiceOptions, pauseDispatch = false): Promise<RunService> {
    // File changes of handoff steps that committed before the previous daemon stopped.
    applyFileOps(options.store);
    // Connector environments belong to attempts and probes; none survives a daemon stop.
    await removeLeftoverConnectors(options.store.dataDir, options.connectorDriver, line => console.warn(line));
    const service = new RunService(options);
    service.dispatchPaused = pauseDispatch;
    const pending = getSetting(options.store, 'restoreEnvironmentCleanup');
    if (pending !== undefined) await service.finishRestoreEnvironment(pending);
    service.goals.install();
    await service.recover();
    const pendingTransfers = service.store.db.prepare('SELECT key FROM settings WHERE substr(key,1,?)=?')
      .all(handoffQueuePrefix.length, handoffQueuePrefix);
    for (const row of pendingTransfers) service.startNextHandoffInput(String(row.key).slice(handoffQueuePrefix.length));
    service.goals.restore();
    service.reminders.scheduleAll();
    service.pump();
    return service;
  }

  // ── Notifications and texts ────────────────────────────────────────────

  /** Sets the daemon's language to the synced settings' one; false when no desktop has synced them. */
  private useSyncedLanguage(): boolean {
    const settings = this.options.settings();
    if (!settings) return false;
    setLanguage(settings.settings.language as LanguageSetting);
    return true;
  }

  /** Texts in the language of the synced settings. */
  private texts() {
    if (!this.useSyncedLanguage()) throw new Error('No desktop has synced its settings to this server');
    return getI18n().cloudRun;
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

  /**
   * The first notice of a wait. Notices are worded in the language of the synced settings;
   * without them the notice waits for `settingsSynced`, which finds the wait by its empty
   * `reminded_at`, after a restart as well.
   */
  private announceWait(item: PendingItem): void {
    if (!this.options.settings()) return;
    markReminded(this.store, item, 'reminded_at');
    this.notifyWait(item);
  }

  /** The second notice of a wait; false while no desktop has synced its settings. */
  private remindWait(item: PendingItem): boolean {
    if (!this.options.settings()) return false;
    this.notifyWait(item);
    return true;
  }

  /**
   * A desktop synced its settings: the notices, the runs and the goal work held while none
   * were synced go on now.
   */
  settingsSynced(): void {
    if (this.halted || !this.options.settings()) return;
    this.notifications.deliverHeld(['done', 'failed'], ({ kind, conversationId }) => this.endText(kind, conversationId));
    const waiting = this.store.db.prepare("SELECT id FROM runs WHERE state = 'waiting'").all() as Array<{ id: string }>;
    for (const item of waiting.flatMap((run) => pendingItems(this.store, run.id))) {
      if (item.remindedAt === null) this.announceWait(item);
    }
    this.reminders.scheduleAll();
    this.goals.resumeHeld();
    this.pump();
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

  /** True while any worker or environment cleanup of `conversationId` is still running. */
  hasLiveAttempt(conversationId: string): boolean {
    for (const attempt of this.attempts.values()) {
      if (attempt.conversationId === conversationId) return true;
    }
    for (const attempt of this.settlingAttempts) {
      if (attempt.conversationId === conversationId) return true;
    }
    return false;
  }

  handoffModel(model: unknown) {
    this.texts();
    const parsed = methods['tasks.create'].params.shape.model.safeParse(model ?? this.options.settings()!.settings.activeModel);
    if (!parsed.success) throw new RpcFailure(RpcErrorCode.noModelConfigured, 'No model is configured on the computer');
    return parsed.data;
  }

  /**
   * The permission mode and model a new task gets from the synced settings, for a conversation
   * that has none of its own; none while no desktop has synced its settings.
   */
  defaultRunSettings(needs: { permissionMode: boolean; model: boolean } = { permissionMode: true, model: true }): { permissionMode?: string; model?: string } | undefined {
    const settings = this.options.settings()?.settings;
    if (!settings) return undefined;
    const create = methods['tasks.create'].params.shape;
    const permissionMode = needs.permissionMode ? create.permissionMode.parse(settings.permissionMode) : undefined;
    let model: string | undefined;
    if (needs.model) {
      const parsed = create.model.safeParse(settings.activeModel);
      if (!parsed.success) throw new RpcFailure(RpcErrorCode.noModelConfigured, 'No model is configured on the computer');
      model = JSON.stringify(parsed.data);
    }
    return { permissionMode, model };
  }

  transferableInputs(id: string) {
    const remaining = this.pendingHandoffInputs(id);
    const run = this.activeRun(id);
    if (run?.state === 'queued' && run.started_at === null && (run.source === 'user' || run.source === 'handoff')) {
      const start = readStartFile(this.store.dataDir, id, run.id);
      if (start.queuedInput) return [{ ...start.queuedInput, text: start.message }, ...remaining];
      const timestamp = Number(this.store.db.prepare('SELECT enqueued_at FROM run_queue WHERE run_id=?').get(run.id)!.enqueued_at);
      if (!start.hidden) return [{ id: run.id, text: start.message, timestamp }, ...remaining];
    }
    return remaining;
  }

  async stopForHandoff(id: string, reserve: () => Promise<boolean>): Promise<boolean> {
    const requestId = pendingHandoff(this.store, id)?.id;
    const current = () => requestId && pendingHandoff(this.store, id)?.id === requestId;
    if (!current()) return false;
    // A schedule or trigger run that has not started has only its message: it starts in its
    // turn and stops at its first step boundary, so the package carries what it set out to do.
    const working = () => {
      const run = this.activeRun(id);
      return run?.state === 'running'
        || (run?.state === 'queued' && run.started_at === null && (run.source === 'schedule' || run.source === 'trigger'));
    };
    if (working()) {
      this.handoffBoundaries.set(id, reserve);
      try {
        await new Promise<void>(resolve => {
          const off = this.onChange(() => {
            if (working() && current()) return;
            off();
            resolve();
          });
        });
      } finally {
        if (this.handoffBoundaries.get(id) === reserve) this.handoffBoundaries.delete(id);
      }
    }
    if (!current() || !await reserve() || !current()) {
      this.pump();
      return false;
    }
    const run = this.activeRun(id);
    if (run) {
      if (run.state === 'running') throw new Error('The worker passed its handoff boundary');
      this.holdHandoffRun(run);
    }
    return true;
  }

  private holdHandoffRun(run: RunRow): void {
    const { db } = this.store;
    this.store.transaction(() => {
      const pending = (table: 'approvals' | 'questions') => db.prepare(`SELECT id FROM ${table} WHERE run_id=? AND state='pending'`)
        .all(run.id).map(row => String(row.id));
      if (run.state !== 'queued' && run.state !== 'running' && run.state !== 'waiting') throw new Error(`Run ${run.id} cannot be held in state ${run.state}`);
      holdRun(this.store, { runId: run.id, requestId: pendingHandoff(this.store, run.conversation_id)!.id,
        state: run.state, approvals: pending('approvals'), questions: pending('questions') }, run.conversation_id);
      cancelPending(this.store, run.id);
      db.prepare("UPDATE runs SET state='stoppedForHandoff' WHERE id=?").run(run.id);
      this.setConversationStatus(run.conversation_id, 'stoppedForHandoff');
    });
    this.publishRunState(run.id);
    if (run.state === 'queued') this.publishQueue();
  }

  private takeHeldRun(id: string): HeldRun | undefined {
    const row = this.store.db.prepare('DELETE FROM settings WHERE key=? RETURNING value').get(heldRunKey(id));
    return row && JSON.parse(String(row.value)) as HeldRun;
  }

  restoreHandoffRun(id: string): void {
    const held = restoreHeldRun(this.store, id);
    if (!held) return;
    const items = pendingItems(this.store, held.runId);
    // The held approvals were hidden from restart recovery. Never offer a page that no worker owns.
    if (held.state === 'waiting' && this.lostBrowserPage(held.runId, items)) return;
    this.publishRunState(held.runId);
    if (held.state !== 'waiting') this.publishQueue();
    for (const item of items) this.reminders.schedule(item);
  }

  private lostBrowserPage(runId: string, items: PendingItem[]): boolean {
    const attempt = this.attempts.get(runId);
    if (attempt?.browserWait && attempt.worker?.running()) return false;
    return items.some(({ kind }) => kind === 'login' || kind === 'verification' || kind === 'payment');
  }

  completeHandoffRun(id: string, afterReply: (work: () => void) => void): void {
    const held = this.takeHeldRun(id);
    if (!held) return;
    const run = this.recordEnd(held.runId, 'stoppedForHandoff');
    afterReply(() => {
      this.stopBrowserWait(held.runId);
      this.track(this.afterEnd(run, 'stoppedForHandoff'));
    });
  }

  cancelHandoff(id: string): void {
    const run = this.activeRun(id);
    if (run?.state === 'waiting') {
      // refuseHandoff has registered all file changes before this callback. A failed change
      // leaves the waiting run for startup recovery, which finishes the files first.
      this.store.afterCommit(() => {
        const current = this.run(run.id);
        if (current.state !== 'waiting' || !this.lostBrowserPage(run.id, pendingItems(this.store, run.id))) return;
        requireFinishedFileOps(this.store, id);
        this.track(this.recoverInterruptedRun({ ...current, lost_page: 1 }).then(() => this.pump()));
      });
    }
    const attempt = run && this.attempts.get(run.id);
    if (attempt?.started && attempt.worker?.running()) {
      this.track(attempt.worker.request('worker.cancelStopAtStepBoundary', { runId: attempt.runId }).then(() => {}));
    }
    this.startNextHandoffInput(id);
    this.pump();
    this.changed();
  }

  private handoffQueue(id: string): HandoffTurn[] {
    const row = this.store.db.prepare('SELECT value FROM settings WHERE key=?').get(handoffQueuePrefix + id);
    return row ? JSON.parse(String(row.value)) as HandoffTurn[] : [];
  }

  private setHandoffQueue(id: string, turns: HandoffTurn[]): void {
    if (turns.length) this.store.db.prepare(`INSERT INTO settings(key,value,updated_at) VALUES(?,?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`)
      .run(handoffQueuePrefix + id, JSON.stringify(turns), this.store.now());
    else this.store.db.prepare('DELETE FROM settings WHERE key=?').run(handoffQueuePrefix + id);
  }

  pendingHandoffInputs(id: string): HandoffInput[] {
    return this.handoffQueue(id).filter(turn => !turn.hidden).map(({ id, text, timestamp }) => ({ id, text, timestamp }));
  }

  clearHandoffInputs(id: string): void {
    this.setHandoffQueue(id, []);
  }

  queueHandoffInputs(id: string, inputs: HandoffInput[], continuation: string): void {
    this.setHandoffQueue(id, [...inputs, { id: randomUUID(), text: continuation, timestamp: this.store.now(), hidden: true }]);
    this.startNextHandoffInput(id);
  }

  private startNextHandoffInput(id: string): boolean {
    if (this.halted || pendingHandoff(this.store, id) || this.activeRun(id)) return false;
    const [turn, ...remaining] = this.handoffQueue(id);
    if (!turn) return false;
    this.store.transaction(() => {
      const row = this.store.db.prepare('SELECT origin_device_id FROM conversations WHERE id=?').get(id);
      this.setHandoffQueue(id, remaining);
      this.enqueue({ conversationId: id, source: 'handoff', message: turn.text, hidden: Boolean(turn.hidden),
        queuedInput: turn.hidden ? undefined : { id: turn.id, timestamp: turn.timestamp },
        createdByDeviceId: typeof row?.origin_device_id === 'string' ? row.origin_device_id : null });
    });
    return true;
  }

  /** A conversation on a computer keeps the status and time its mirror gives it, after a run that stops late as well. */
  private setConversationStatus(conversationId: string, status: RunState): void {
    this.store.db.prepare("UPDATE conversations SET status = ?, updated_at = ? WHERE id = ? AND location = 'cloud'").run(status, this.store.now(), conversationId);
  }

  private publishRunState(runId: string): void {
    const run = this.run(runId);
    const state = run.state === 'stoppedForHandoff' ? 'stopped' : run.state;
    if (state === 'waiting') {
      this.options.events().publishEvent('run.state', run.conversation_id, {
        conversationId: run.conversation_id, state, ...currentWait(this.store, runId),
      });
    } else if (state === 'queued') {
      const position = queuePositions(this.store).find((entry) => entry.runId === runId)!.position;
      this.queuedPositions.set(runId, position);
      this.options.events().publishEvent('run.state', run.conversation_id, { conversationId: run.conversation_id, state, queuePosition: position });
    } else {
      const terminal = state === 'finished' || state === 'failed' || state === 'stopped';
      const reason = runFailureReason.safeParse(run.error);
      this.options.events().publishEvent('run.state', run.conversation_id, {
        conversationId: run.conversation_id, state, ...(terminal && { runId }),
        ...(state === 'failed' && reason.success ? { reason: reason.data } : {}),
      });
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
    rejectReservedConversationId(request.conversationId);
    if (request.source === 'schedule' || request.source === 'trigger') {
      const source = request.source === 'schedule' ? 'scheduler' : 'trigger';
      if (!isRunPermissionCeiling(request.runPermissionCeiling) || request.runPermissionCeiling.source !== source) {
        throw new Error('An automation run requires its own permission ceiling');
      }
    }
    const runId = randomUUID();
    const path = startFilePath(this.store.dataDir, request.conversationId, runId);
    this.store.transaction(() => {
      prepare?.(runId);
      const conversation = this.store.db.prepare("SELECT id FROM conversations WHERE id = ? AND location = 'cloud' AND deleted_at IS NULL").get(request.conversationId);
      if (!conversation) throw new RpcFailure(RpcErrorCode.notFound, 'Conversation not found');
      if (pendingHandoff(this.store, request.conversationId)) throw new RpcFailure(RpcErrorCode.alreadyHandled, 'This conversation is moving');
      if (this.activeRun(request.conversationId) || (request.source !== 'handoff' && this.handoffQueue(request.conversationId).length)) {
        throw new RpcFailure(RpcErrorCode.invalidParams, 'The conversation already has a run');
      }
      const start: StartFile = { message: request.message, hidden: request.hidden, queuedInput: request.queuedInput, ...(request.goal ? { goal: request.goal } : {}),
        deviceTools: this.toolsForConversation(request.conversationId) };
      // The run's record names this file once the transaction commits: it is on disk before that.
      makeDirectory(dirname(path));
      writeStartFile(path, start);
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

  private stopRequested(runId: string): boolean {
    return this.run(runId).stop_at_step_boundary !== 0;
  }

  /** Recovery and worker cleanup can be running without an attempt when a stop arrives. */
  private advanceRun(runId: string, change: () => void): boolean {
    return this.store.transaction(() => {
      if (this.stopRequested(runId)) {
        this.finishStoppedRun(runId);
        return false;
      }
      change();
      return true;
    });
  }

  /** A saved step can resume after an answer, an update, a cancelled move or a restart. */
  private requeue(run: RunRow): void {
    const runId = run.id;
    const queued = this.advanceRun(runId, () => {
      this.store.db.prepare("UPDATE runs SET state = 'queued', waiting_for = NULL WHERE id = ?").run(runId);
      enqueue(this.store, runId);
      this.setConversationStatus(run.conversation_id, 'queued');
    });
    if (queued) this.publishRunState(runId);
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
    void promise.then(
      () => this.work.delete(promise),
      (error: unknown) => {
        // During shutdown halt owns every failure, including work that finishes while workers exit.
        if (this.halted) return;
        this.work.delete(promise);
        throw error;
      },
    );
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
    while (!this.halted && !this.dispatchPaused && this.busySlots() < this.slots()) {
      // Without synced settings a run that resumes from its saved state (one the person
      // answered meanwhile) stays queued for `settingsSynced`; a run that would start from
      // its message is refused.
      const settings = this.options.settings();
      const runId = settings ? queueHead(this.store) : firstFreshInQueue(this.store);
      if (!runId) return;
      if (!settings) {
        this.refuseUnsynced(runId);
        continue;
      }
      const pages = [...this.attempts.values()].filter(active => active.parked);
      if (!pages.length) {
        // The caller reports the queue position immediately after enqueue. With no
        // waiting pages the admission decision needs no asynchronous memory reading.
        if (!fitsTaskMemory(this.busySlots(), this.options.totalMemoryBytes, 0)) return;
        this.startRun(runId, 0);
        continue;
      }
      const keepChecking = await this.admitWithPages(runId, pages).catch(async (error: unknown) => {
        if (this.halted) return false;
        if (this.run(runId).state !== 'queued') return true;
        const attempt = this.takeSlot(runId);
        if (attempt) await this.abandonAttempt(attempt, error);
        return true;
      });
      if (!keepChecking) return;
    }
  }

  /** A run that would start from its message with no synced settings ends as failed and never runs. */
  private refuseUnsynced(runId: string): void {
    if (this.stopRequested(runId)) {
      this.finishStoppedRun(runId);
      return;
    }
    const run = this.recordEnd(runId, 'failed', SETTINGS_NOT_SYNCED);
    this.track(this.afterEnd(run, 'failed', SETTINGS_NOT_SYNCED));
    if (!this.startNextHandoffInput(run.conversation_id)) this.goals.onRunSettled(run.conversation_id, 'error');
    this.changed();
  }

  private async admitWithPages(head: string, pages: Attempt[]): Promise<boolean> {
    let runId: string | undefined = head;
    if (!this.attempts.get(head)?.parked) {
      const resident = await Promise.all(pages.map(active => active.handle!.memoryCurrent()));
      if (this.halted || this.dispatchPaused || this.pumpRequested) return false;
      if (queueHead(this.store) !== head || !this.options.settings()) return true;
      const residentBytes = resident.reduce((total, bytes) => total + bytes, 0);
      if (fitsTaskMemory(this.busySlots(), this.options.totalMemoryBytes, residentBytes)) {
        this.startRun(head, residentBytes);
        return true;
      }
      // A resident page can finish and release the memory the queue head needs.
      runId = queueHead(this.store, pages.map(page => page.runId));
      if (!runId) return false;
    }
    const attempt = this.takeSlot(runId);
    if (!attempt) return true;
    attempt.parked = false;
    attempt.browserWait!.resume();
    return true;
  }

  private startRun(runId: string, residentBytes: number): void {
    const attempt = this.takeSlot(runId);
    if (!attempt) return;
    this.track(this.startAttempt(attempt, residentBytes).catch((error: unknown) => {
      // A storage read failure leaves the run for the next daemon start.
      if (error instanceof StorageFailure) throw error.cause;
      return this.abandonAttempt(attempt, error);
    }));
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

  private async finishRestoreEnvironment(conversationId: string): Promise<void> {
    await this.options.envDriver.destroy(environmentId(conversationId));
    this.handles.delete(conversationId);
    this.envJobs.delete(conversationId);
    this.store.transaction(() => {
      this.store.db.prepare("UPDATE runs SET env_state='none' WHERE conversation_id=?").run(conversationId);
      deleteSetting(this.store, 'restoreEnvironmentCleanup');
    });
  }

  async disposeRestoreEnvironments(): Promise<void> {
    if (!this.halted || this.work.size) throw new Error('Stop workers before disposing their environments');
    const rows = this.store.db.prepare("SELECT DISTINCT conversation_id FROM runs WHERE env_state!='none' ORDER BY conversation_id").all();
    for (const row of rows) {
      const id = environmentId(String(row.conversation_id));
      setSetting(this.store, 'restoreEnvironmentCleanup', id);
      await this.finishRestoreEnvironment(id);
    }
  }

  private workspace(conversationId: string): Workspace {
    const row = this.store.db.prepare('SELECT workspace_kind, workspace_id FROM conversations WHERE id = ?').get(conversationId) as { workspace_kind: Workspace['kind'] | null; workspace_id: string | null };
    return { kind: row.workspace_kind ?? 'empty', id: row.workspace_id ?? conversationId };
  }

  /** The conversation's environment, running, and recorded on this run. */
  private async environment(conversationId: string, runId: string): Promise<EnvHandle> {
    rejectReservedConversationId(conversationId);
    const row = this.store.db.prepare("SELECT env_state FROM runs WHERE conversation_id = ? AND env_state != 'none'").get(conversationId) as { env_state: RunRow['env_state'] } | undefined;
    let handle: EnvHandle;
    switch (row?.env_state) {
      case undefined:
      case 'reclaimed':
        // A reclaimed environment is created again over the writable layer it kept.
        handle = await this.options.envDriver.create(conversationId, {
          workspace: this.workspace(conversationId), imageVersion: this.options.imageVersion, imageKind: 'task',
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

  /** Sets aside the environment of an attempt that ended: stopped for a disk failure that asks for it, else paused. */
  private async setAsideEnvironment(attempt: Attempt): Promise<void> {
    const { runId, conversationId } = attempt;
    if (!attempt.stopEnvironment) {
      await this.pauseEnvironment(runId, conversationId);
      return;
    }
    if (this.run(runId).env_state !== 'running') return;
    await (await this.handle(conversationId)).reclaim();
    this.handles.delete(conversationId);
    // The next instance marks the commands the stop ended as interrupted.
    this.envJobs.delete(conversationId);
    this.store.db.prepare("UPDATE runs SET env_state = 'reclaimed' WHERE id = ?").run(runId);
  }

  // ── Attempts ───────────────────────────────────────────────────────────

  private ledgerBytes(conversationId: string): number {
    const path = join(conversationDirectory(this.store.dataDir, conversationId), LEDGER_FILENAME);
    return existsSync(path) ? statSync(path).size : 0;
  }

  /**
   * The run leaves the queue and holds a slot as `running`. With synced settings the attempt
   * records the texts of its end notice and restart decision in their language.
   */
  private takeSlot(runId: string): Attempt | undefined {
    const run = this.run(runId);
    const conversationId = run.conversation_id;
    const attempt: Attempt = this.attempts.get(runId) ?? {
      runId, conversationId, source: run.source, started: false, stopRequested: false,
      commands: new Set(), opening: new AbortController(), logins: new TaskBrowserLogins(this.browserLogins),
    };
    let recoveryTexts: RecoveryTexts | undefined;
    if (!attempt.parked && this.options.settings()) {
      const texts = this.texts();
      attempt.outcomeConfirmed = texts.outcomeConfirmed;
      attempt.endTexts = { notifyDone: texts.notifyDone, notifyFailed: texts.notifyFailed, catchupTaskName: getI18n().schedule.catchupTaskName };
      recoveryTexts = { commandInterrupted: texts.commandInterrupted, commandOutputBefore: texts.commandOutputBefore,
        commandNoOutput: texts.commandNoOutput, toolInterrupted: texts.toolInterrupted, browserPageClosed: texts.browserPageClosed };
    }
    const admitted = this.advanceRun(runId, () => {
      dequeue(this.store, runId);
      this.store.db.prepare("UPDATE runs SET state = 'running', waiting_for = NULL, started_at = COALESCE(started_at, ?), ended_at = NULL WHERE id = ?").run(this.store.now(), runId);
      if (recoveryTexts) {
        this.store.db.prepare('UPDATE runs SET end_texts = ?, recovery_texts = ? WHERE id = ?')
          .run(JSON.stringify(attempt.endTexts), JSON.stringify(recoveryTexts), runId);
      }
      this.setConversationStatus(conversationId, 'running');
    });
    if (!admitted) return;
    this.attempts.set(runId, attempt);
    this.publishRunState(runId);
    this.publishQueue();
    return attempt;
  }

  private toolsForConversation(id: string): DeviceToolDefinition[] {
    return [...this.options.deviceTools(), ...builtinDeviceTools(this.store, id, this.options.deviceSessions?.())];
  }

  private async startAttempt(attempt: Attempt, residentBytes: number): Promise<void> {
    const { runId, conversationId } = attempt;
    // Each run starts with the settings synced at this moment.
    const settings = this.options.settings();
    if (!settings) throw new RunRefusal(SETTINGS_NOT_SYNCED);
    const start = readStartFile(this.store.dataDir, conversationId, runId);
    // A run takes the connectors on the server when it first starts; a change synced later
    // reaches the next run, and the run's later attempts keep its list.
    const current = this.options.connectors();
    if (!start.connectors) {
      start.connectors = current.map(entry => entry.id);
      writeStartFile(startFilePath(this.store.dataDir, conversationId, runId), start);
    }
    const ids = start.connectors;
    const selectedConnectors = current.filter(entry => ids.includes(entry.id));
    const reservations = new Map<string, ReturnType<typeof reserveConnectorEnvironment>>();
    try {
      for (const { id, connector } of selectedConnectors) {
        if (connector.enabled !== false && connector.transport === 'stdio') {
          reservations.set(id, reserveConnectorEnvironment(this.store.dataDir));
        }
      }
      // The task resumes its own paused environment with its processes intact.
      const { reclaimed } = await reclaimForStart({
        running: this.busySlots() - 1, totalMemoryBytes: this.options.totalMemoryBytes, residentBytes,
        connectors: connectorEnvironmentCount(this.store.dataDir),
        paused: this.pausedEnvironments().filter(environment => environment.conversationId !== conversationId),
      });
      if (this.halted) return;
      if (reclaimed.length) this.changed();
      await this.launchAttempt(attempt, start, settings, selectedConnectors, reservations);
    } finally {
      for (const reservation of reservations.values()) reservation.releaseUnused();
    }
  }

  /** Before spawn there is no worker exit to trigger cleanup. */
  private canSpawnWorker(attempt: Attempt): boolean {
    if (this.halted) return false;
    if (!this.stopRequested(attempt.runId)) return true;
    this.track(this.finishAttempt(attempt));
    return false;
  }

  private async launchAttempt(
    attempt: Attempt, start: StartFile, settings: WorkerSettings, selectedConnectors: MigratedConnector[],
    reservations: ReadonlyMap<string, ReturnType<typeof reserveConnectorEnvironment>>,
  ): Promise<void> {
    const { runId, conversationId } = attempt;
    if (!this.canSpawnWorker(attempt)) return;
    attempt.handle = await this.environment(conversationId, runId);
    if (!this.canSpawnWorker(attempt)) return;
    const conversation = this.store.db.prepare('SELECT permission_mode, model FROM conversations WHERE id = ?').get(conversationId) as { permission_mode: string | null; model: string | null };
    if (!conversation.permission_mode || !conversation.model) throw new Error(`Conversation ${conversationId} has no permission mode or model`);
    const resume = this.runStates.revision(runId) > 0;
    attempt.deviceTools = start.deviceTools ?? this.toolsForConversation(conversationId);
    const persisted = this.run(runId).run_permission_ceiling;
    const stored: unknown = persisted === null ? undefined : JSON.parse(persisted);
    if (attempt.source === 'schedule' || attempt.source === 'trigger') {
      if (!isRunPermissionCeiling(stored) || stored.source !== (attempt.source === 'schedule' ? 'scheduler' : 'trigger')) {
        throw new Error('The stored automation permission ceiling is missing or invalid');
      }
    }
    attempt.connecting = openRunConnectors({
      connectors: selectedConnectors,
      reservations, signal: attempt.opening.signal,
      taken: new Set(attempt.deviceTools.map(tool => tool.name)),
      egress: () => this.options.egress(conversationId), dataDir: this.store.dataDir, imageVersion: this.options.imageVersion,
      select: this.options.connectorDriver, log: line => console.warn(line),
    });
    attempt.connectors = await attempt.connecting;
    if (!this.canSpawnWorker(attempt)) return;
    const serverTools = attempt.connectors.tools;
    // A scheduled run may use every tool its host offers (`buildScheduledRunPermissionCeiling`);
    // the run's connector tools are known once its connectors answered.
    const ceiling = isRunPermissionCeiling(stored) && stored.capability === 'scheduled'
      ? { ...stored, allowedTools: [...stored.allowedTools ?? [], ...serverTools.map(tool => tool.name)] }
      : stored;
    const worker = spawnWorker({
      workerPath: this.options.workerPath, dataDir: this.store.dataDir, resourceDir: this.options.resourceDir,
      redact: text => attempt.connectors ? attempt.connectors.redact(text) : text,
      handler: {
        request: (method, params) => this.answer(attempt, method, params),
        notify: (_method, params) => {
          this.options.events().publishEvent('conversation.lines', conversationId, params as never);
        },
      },
    });
    attempt.worker = worker;
    // halt() waits on kill() for active workers. Only an exit that arrived can start cleanup.
    void worker.exited.then(
      code => this.track(this.finishAttempt(attempt, code)),
      (error: unknown) => this.track(this.abandonAttempt(attempt, error)),
    );
    attempt.settingsRevision = settings.revision;
    attempt.browserPermissions = this.options.settings()?.settings.browserPermissionConfigV2 ?? null;
    await worker.request('worker.settings', { revision: settings.revision,
      settings: { ...settings.settings, browserPermissionConfigV2: attempt.browserPermissions } });
    if (this.halted || !worker.running()) return;
    if (this.stopRequested(runId)) {
      // The exit handler owns cleanup even when the agent loop never started.
      await worker.kill();
      return;
    }
    await worker.request('worker.start', {
      runId, conversationId,
      mode: resume ? 'resume' : 'new',
      history: { source: 'ledger', ledgerWatermark: this.ledgerBytes(conversationId) },
      ...(resume ? {} : { message: start.message, ...(start.queuedInput ? { clientMessageId: start.queuedInput.id } : {}) }),
      hidden: resume ? false : start.hidden,
      permissionMode: conversation.permission_mode,
      ...(ceiling === undefined ? {} : { runPermissionCeiling: ceiling }),
      model: JSON.parse(conversation.model) as { providerId: string; modelId: string },
      ...(start.goal ? { goal: start.goal } : {}),
      envId: conversationId,
      deviceTools: attempt.deviceTools,
      serverTools,
    });
    attempt.started = true;
    // A stop that came while the worker was starting.
    if (attempt.stopRequested && worker.running()) {
      clearTimeout(attempt.stopTimer);
      attempt.stopTimer = undefined;
      await this.sendStop(attempt);
    }
  }

  /**
   * A stop aborts the worker. A reclaim's stop asks it to stop at its next step boundary, aborts
   * it 10 seconds later and ends its process 10 seconds after that.
   */
  private async sendStop(attempt: Attempt): Promise<void> {
    if (!attempt.escalatingStop) return this.abort(attempt);
    if (attempt.stopTimer) return;
    const worker = attempt.worker!;
    attempt.stopTimer = setTimeout(() => {
      this.track(this.abort(attempt));
      attempt.stopTimer = setTimeout(() => {
        attempt.killedAfterStop = true;
        this.track(worker.kill().then(() => {}));
      }, STOP_KILL_MS);
    }, STOP_ABORT_MS);
    await worker.request('worker.stopAtStepBoundary', { runId: attempt.runId }).then(undefined, (error: unknown) => {
      if (worker.running()) throw error;
    });
  }

  private scheduleStopExit(attempt: Attempt): void {
    const worker = attempt.worker!;
    if (!attempt.stopTimer) {
      attempt.stopTimer = setTimeout(() => {
        if (!worker.running()) return;
        attempt.killedAfterStop = true;
        this.track(worker.kill().then(() => {}));
      }, STOP_EXIT_MS);
    }
  }

  private async abort(attempt: Attempt): Promise<void> {
    const worker = attempt.worker!;
    this.scheduleStopExit(attempt);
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
   * A run that could not start (its settings, its environment, its worker, its start files)
   * ends as failed with the reason; the daemon and the other runs go on.
   */
  private async abandonAttempt(attempt: Attempt, error: unknown): Promise<void> {
    const { runId, conversationId } = attempt;
    // The worker's exit, or the halt, already ended this attempt.
    if (this.halted || this.attempts.get(runId) !== attempt) return;
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`[runs] run ${runId} could not start:`, error);
    attempt.browserWait?.cancel();
    attempt.browserPipe?.close();
    clearTimeout(attempt.stopTimer);
    this.attempts.delete(runId);
    this.settlingAttempts.add(attempt);
    try {
      const worker = await Promise.allSettled([attempt.worker?.kill()]);
      const connectors = await Promise.allSettled([attempt.connectors?.close()]);
      throwFailures([...worker, ...connectors]);
      if (this.halted) return;
      await this.setAsideEnvironment(attempt);
      if (this.halted) return;
      const failure = error instanceof RunRefusal ? error.reason : `The run could not start: ${reason}${this.stderrTail(attempt)}`;
      const state = await this.end(runId, 'failed', this.run(runId).error ?? failure, attempt.endTexts);
      if (this.halted) return;
      if (!this.startNextHandoffInput(conversationId)) this.goals.onRunSettled(conversationId, state === 'stopped' ? 'aborted' : 'error');
      this.changed();
      this.pump();
    } finally {
      this.settlingAttempts.delete(attempt);
    }
  }

  private async finishAttempt(attempt: Attempt, code?: number): Promise<void> {
    attempt.browserWait?.cancel();
    attempt.browserPipe?.close();
    const { runId, conversationId } = attempt;
    clearTimeout(attempt.stopTimer);
    if (this.halted || this.attempts.get(runId) !== attempt) return;
    this.attempts.delete(runId);
    this.settlingAttempts.add(attempt);
    try {
      // Whatever the worker's exit means for the run (its end, a stop, a wait, a move to a
      // computer), the attempt's connectors and their environment go with it.
      await attempt.connectors?.close();
      if (this.halted) return;
      const run = this.run(runId);
      // A worker aborted before its agent loop began reports the abort as an error, and one a
      // reclaim stopped at its step boundary reports a stop for a handoff: the run was stopped,
      // so it ends as stopped, as does one whose process the reclaim's stop ended.
      const aborted = (attempt.stopRequested && attempt.settled?.stopReason === 'error') ||
        (attempt.escalatingStop && attempt.settled?.stopReason === 'stoppedForHandoff');
      const settled = code === 0 && attempt.settled
        ? (aborted ? { stopReason: 'aborted', roundsUsed: attempt.settled.roundsUsed } : attempt.settled)
        : attempt.killedAfterStop || (code === undefined && attempt.stopRequested)
          ? { stopReason: 'aborted', roundsUsed: 0 } : undefined;
      if (run.state === 'running' && run.error === 'restoredElsewhere' && this.leftCloud(conversationId)) {
        // A computer took the conversation back: its run ends as stopped however the worker ended,
        // and waits for nobody, since the cloud no longer holds the conversation.
        await this.pauseEnvironment(runId, conversationId);
        if (this.halted) return;
        await this.end(runId, 'stopped');
      } else if (run.state === 'running' && attempt.diskFailure) {
        await this.setAsideEnvironment(attempt);
        if (this.halted) return;
        await this.end(runId, 'failed', attempt.diskFailure);
        this.goals.onRunSettled(conversationId, 'error');
      } else if (attempt.pausedForUpdate) {
        await this.pauseEnvironment(runId, conversationId);
        if (this.halted) return;
        this.requeue(run);
      } else if ((attempt.parked && (run.state === 'waiting' || run.state === 'queued'))
        || (attempt.permissionsRefused && !settled && run.state === 'running')) {
        // A worker stopped for refused permissions is handled as one that held a page for the person.
        await this.interruptBrowserRun(run, 'pageClosed');
      } else if (run.state !== 'running') {
        await this.pauseEnvironment(runId, conversationId);
      } else if (settled?.stopReason === 'suspended') {
        await this.pauseEnvironment(runId, conversationId);
        if (this.halted) return;
        if (attempt.lateDeviceOutcome && !pendingItems(this.store, runId).length) this.requeue(run);
        else this.suspend(runId);
      } else if (!settled && startedOperations(this.store, runId).length > 0) {
        // The worker ended with an external operation in flight: as after a restart, the
        // person says whether it happened, and the run keeps its continuation state.
        await this.applyRestartDecision(run);
        if (this.halted) return;
        await this.pauseEnvironment(runId, conversationId);
        if (this.halted) return;
        this.suspend(runId);
      } else if (settled?.stopReason === 'stoppedForHandoff' && this.cancelledAtBoundary(run)) {
        await this.pauseEnvironment(runId, conversationId);
        if (this.halted) return;
        await this.continueFromBoundary(run);
      } else {
        await this.pauseEnvironment(runId, conversationId);
        if (this.halted) return;
        const state = settled
          ? await this.end(runId, TERMINAL_BY_REASON[settled.stopReason] ?? 'finished', settled.error, attempt.endTexts)
          : await this.end(runId, 'failed', `The worker exited with code ${code}${this.stderrTail(attempt)}`, attempt.endTexts);
        if (this.halted) return;
        if (!pendingHandoff(this.store, conversationId) && !this.startNextHandoffInput(conversationId)) {
          this.goals.onRunSettled(conversationId, state === 'stopped' ? 'aborted' : settled?.stopReason ?? 'error');
        }
      }
    } finally {
      this.settlingAttempts.delete(attempt);
    }
    if (this.halted) return;
    this.changed();
    this.pump();
  }

  /** The move back that stopped the run's worker at a step boundary was cancelled after the worker took the stop. */
  private leftCloud(conversationId: string): boolean {
    return this.store.db.prepare("SELECT 1 FROM conversations WHERE id=? AND location<>'cloud'").get(conversationId) !== undefined;
  }

  private cancelledAtBoundary(run: RunRow): boolean {
    return !pendingHandoff(this.store, run.conversation_id) && existsSync(boundaryFilePath(this.store.dataDir, run.conversation_id, run.id));
  }

  /** The run goes back to the queue and continues from the state its worker saved at the step boundary. */
  private async continueFromBoundary(run: RunRow): Promise<void> {
    const { id: runId, conversation_id: conversationId } = run;
    const copy = boundaryFilePath(this.store.dataDir, conversationId, runId);
    const { state } = JSON.parse(readFileSync(copy, 'utf8')) as { state: Record<string, unknown> };
    await this.runStates.replace(conversationId, runId, this.runStates.revision(runId), state);
    if (this.halted) return;
    rmSync(copy);
    this.requeue(run);
  }

  /** The run waits for the person; each new wait is announced once and reminded later. */
  private suspend(runId: string): void {
    const run = this.run(runId);
    const items = pendingItems(this.store, runId);
    const waiting = this.advanceRun(runId, () => {
      if (!items.length) throw new Error(`Run ${runId} suspended without a wait`);
      this.store.db.prepare("UPDATE runs SET state = 'waiting', waiting_for = ?, ended_at = ? WHERE id = ?").run(items[0].kind, this.store.now(), runId);
      this.setConversationStatus(run.conversation_id, 'waiting');
    });
    if (!waiting) return;
    this.publishRunState(runId);
    for (const item of items) if (item.remindedAt === null) this.announceWait(item);
    for (const item of pendingItems(this.store, runId)) this.reminders.schedule(item);
  }

  /** Ends the run: its continuation state goes, the files it made stay in the environment. */
  private async end(runId: string, state: RunState, error?: string, endTexts?: EndTexts): Promise<RunState> {
    const run = this.store.transaction(() => {
      const current = this.run(runId);
      // Disk checks also set the stop flag and record the failure that ended the run.
      if (current.stop_at_step_boundary && (!current.error || current.error === 'restoredElsewhere')) {
        state = 'stopped';
        error = undefined;
      }
      if (state === 'stoppedForHandoff' && pendingHandoff(this.store, current.conversation_id)) {
        this.holdHandoffRun(current);
        return;
      }
      return this.recordEnd(runId, state, error, endTexts);
    });
    if (run) await this.afterEnd(run, state, error);
    return state;
  }

  /** The end notice texts the run's last attempt recorded when it started. */
  private startedEndTexts(run: RunRow): EndTexts {
    if (run.end_texts === null) throw new Error(`Run ${run.id} ended with a notice before any attempt started`);
    return JSON.parse(run.end_texts) as EndTexts;
  }

  /** The restart decision's texts the run's last attempt recorded when it started. */
  private startedRecoveryTexts(run: RunRow): RecoveryTexts {
    if (run.recovery_texts === null) throw new Error(`Run ${run.id} has a restart decision before any attempt started`);
    return JSON.parse(run.recovery_texts) as RecoveryTexts;
  }

  /** The SQLite part of `end`; an ending attempt passes its own notice texts. */
  private recordEnd(runId: string, state: RunState, reported?: string, endTexts?: EndTexts): RunRow {
    const run = this.run(runId);
    // A stop with a reason (`handoff.reclaim`) wrote it before the run ended.
    const error = reported ?? (state === 'stopped' ? run.error ?? undefined : undefined);
    this.store.transaction(() => {
      this.store.db.prepare('UPDATE runs SET state = ?, waiting_for = NULL, ended_at = ?, error = ? WHERE id = ?').run(state, this.store.now(), error ?? null, runId);
      dequeue(this.store, runId);
      this.runStates.clearRevision(runId);
      cancelPending(this.store, runId);
      this.setConversationStatus(run.conversation_id, state);
      this.options.onRunEnded?.(run.conversation_id, state);
      const history = run.source === 'schedule' ? 'schedule_runs' : run.source === 'trigger' ? 'trigger_runs' : undefined;
      if (history) {
        const status = state === 'finished' ? 'completed' : 'error';
        const completedAt = this.store.now();
        this.store.db.prepare(`UPDATE ${history} SET outcome=?, record=json_patch(record,?)
          WHERE run_id=?`).run(status, JSON.stringify({ status, completedAt, error }), runId);
        if (history === 'schedule_runs') this.store.db.prepare('UPDATE schedule_runs SET ended_at=? WHERE run_id=?').run(completedAt, runId);
        // A run refused for lack of synced settings has no notice: the desktop words its history error.
        if ((state === 'finished' || state === 'failed') && error !== SETTINGS_NOT_SYNCED) {
          const row = this.store.db.prepare('SELECT title FROM conversations WHERE id=?').get(run.conversation_id)!;
          const texts = endTexts ?? this.startedEndTexts(run);
          const title = run.catchup ? format(texts.catchupTaskName, { name: String(row.title) }) : String(row.title);
          this.notifications.notify({ kind: state === 'finished' ? 'scheduleDone' : 'failed', conversationId: run.conversation_id,
            runId, text: format(state === 'finished' ? texts.notifyDone : texts.notifyFailed, { title }) });
        }
      }
    });
    return run;
  }

  /** What follows an ended run's record: its files go, and the person is told. */
  private async afterEnd(run: RunRow, state: RunState, error?: string): Promise<void> {
    const { id: runId, conversation_id: conversationId } = run;
    await this.runStates.discardFile(conversationId, runId);
    if (this.halted) return;
    rmSync(startFilePath(this.store.dataDir, conversationId, runId), { force: true });
    rmSync(boundaryFilePath(this.store.dataDir, conversationId, runId), { force: true });
    rmSync(commandOutputDirectory(this.store.dataDir, conversationId), { recursive: true, force: true });
    this.publishRunState(runId);
    this.publishQueue();
    // A schedule or trigger run's notice goes with its history record (`recordEnd`).
    if (run.source === 'goal' || run.source === 'schedule' || run.source === 'trigger') return;
    const kind = state === 'finished' ? 'done' : state === 'failed' ? 'failed' : undefined;
    // A run refused for lack of synced settings has no notice: the desktop words it from `run.state`.
    if (!kind || error === SETTINGS_NOT_SYNCED) return;
    // Notices are worded in the language of the synced settings; without them this one
    // waits for `settingsSynced`.
    if (!this.options.settings()) {
      this.notifications.hold({ kind, conversationId, runId });
      return;
    }
    this.notifications.notify({ kind, conversationId, runId, text: this.endText(kind, conversationId) });
  }

  private endText(kind: NotifyKind, conversationId: string): string {
    const title = (this.store.db.prepare('SELECT title FROM conversations WHERE id = ?').get(conversationId) as { title: string }).title;
    if (kind === 'done') return format(this.texts().notifyDone, { title });
    if (kind === 'failed') return format(this.texts().notifyFailed, { title });
    throw new Error(`A run's end has no ${kind} notice`);
  }

  // ── Worker requests ────────────────────────────────────────────────────

  private async answer(attempt: Attempt, method: DaemonMethod | string, params: Record<string, unknown>): Promise<unknown> {
    const { runId, conversationId } = attempt;
    // A halted service answers nothing more, as a stopped daemon would not; its workers are being killed.
    if (this.halted) throw new WorkerRequestFailure(-32603, 'The server is stopping');
    // A run asked to stop while running finishes its current step and records it; a run that
    // has ended, or a worker no longer the run's attempt, changes nothing more.
    const requireActiveAttempt = () => {
      if (attempt.settled !== undefined || this.attempts.get(runId) !== attempt) {
        throw new WorkerRequestFailure(WORKER_ERROR_CODES.requestDenied, 'The run has stopped');
      }
      const current = this.store.db.prepare('SELECT state FROM runs WHERE id = ?')
        .get(runId) as { state: RunState } | undefined;
      // A resident page keeps its transport while awaiting a slot or a reversible handoff.
      if (method === 'env.cdp' && attempt.parked && attempt.browserPipe) {
        if (current?.state === 'queued') return;
        if (current?.state === 'stoppedForHandoff' && this.store.db
          .prepare("SELECT 1 FROM settings WHERE key=? AND json_extract(value,'$.runId')=?")
          .get(heldRunKey(conversationId), runId)) return;
      }
      if (!current || (current.state !== 'running' && !(current.state === 'waiting' && attempt.parked))) {
        throw new WorkerRequestFailure(WORKER_ERROR_CODES.requestDenied, 'The run has stopped');
      }
    };
    switch (method) {
      case 'browser.login.load':
        return attempt.logins.load(params.url as string);
      case 'browser.login.invalidate':
        requireActiveAttempt();
        attempt.logins.invalidate(params.site as string);
        return { ok: true };
      case 'browser.login.refresh':
        requireActiveAttempt();
        attempt.logins.refresh(params.sites as string[], params.state as Parameters<TaskBrowserLogins['refresh']>[1]);
        return { ok: true };
      case 'browser.frame':
        requireActiveAttempt();
        if (!attempt.browserWait) throw new Error('No browser wait is active');
        await attempt.browserWait.frame(params.transferId as string, params.data as string);
        return { ok: true };
      case 'state.load':
        return this.runStates.load(conversationId, runId);
      case 'state.save': {
        requireActiveAttempt();
        const revision = await this.runStates.save(conversationId, runId, params.expectedRevision as number, params.state as Record<string, unknown>);
        const snapshot = params.state as { status: string; loop?: { turn?: unknown; result?: unknown; delegate?: unknown } };
        const atBoundary = snapshot.status === 'running' && snapshot.loop && !snapshot.loop.turn && !snapshot.loop.result && !snapshot.loop.delegate;
        const boundary = this.handoffBoundaries.get(conversationId);
        let handedOff = false;
        if (boundary && atBoundary) {
          if (await boundary() && this.handoffBoundaries.get(conversationId) === boundary && pendingHandoff(this.store, conversationId)) {
            const copy = boundaryFilePath(this.store.dataDir, conversationId, runId);
            rmSync(copy, { force: true });
            linkSync(join(conversationDirectory(this.store.dataDir, conversationId), RUN_STATE_FILENAME), copy);
            syncDirectory(dirname(copy));
            await attempt.worker!.request('worker.stopAtStepBoundary', { runId });
            handedOff = true;
          }
          this.changed();
        }
        if (!handedOff && (this.pauseAtBoundary || attempt.diskFailure) && !attempt.stopRequested && atBoundary) {
          attempt.pausedForUpdate = !attempt.diskFailure;
          await attempt.worker!.kill();
        }
        return { revision, stopRequested: attempt.stopRequested };
      }
      case 'approvals.lookup':
        if (params.device) return lookupDeviceApproval(this.store, runId, params.toolUseId as string, params.device as Parameters<typeof lookupDeviceApproval>[3]);
        return lookupApproval(this.store, conversationId, params.toolUseId as string);
      case 'questions.lookup':
        return lookupAnswers(this.store, conversationId, params.toolUseId as string);
      case 'env.exec':
        requireActiveAttempt();
        return this.exec(attempt, params);
      case 'env.file':
        if (params.op !== 'read' && params.op !== 'list' && params.op !== 'digest') requireActiveAttempt();
        return answerFileRequest(attempt.handle!, params);
      case 'env.cdp': {
        if (params.op !== 'read' || !attempt.browserPipe) requireActiveAttempt();
        if (attempt.settled || !attempt.handle) throw new Error('Task browser is unavailable');
        const pipe = attempt.browserPipe ??= new BrowserPipe(attempt.handle.cdp());
        return params.op === 'read' ? pipe.read() : pipe.write(params.data as string);
      }
      case 'env.fetch':
        requireActiveAttempt();
        return this.options.egress(conversationId).fetch(params as unknown as EnvFetchRequest);
      case 'env.job.start':
        requireActiveAttempt();
        return this.jobsOf(conversationId, attempt.handle!).start(params as unknown as Parameters<EnvBackgroundJobs['start']>[0]);
      case 'env.job.read':
        return this.jobsOf(conversationId, attempt.handle!).read({ jobId: params.jobId as string, offset: params.offset as number });
      case 'env.job.stop':
        requireActiveAttempt();
        return this.jobsOf(conversationId, attempt.handle!).stop({ jobId: params.jobId as string });
      case 'ops.begin':
        requireActiveAttempt();
        return beginOperation(this.store, {
          runId, conversationId, toolUseId: params.toolUseId as string, toolName: params.toolName as string,
          inputDigest: params.inputDigest as string, userText: params.userText as string, confirmedText: attempt.outcomeConfirmed!,
        });
      case 'ops.complete':
        requireActiveAttempt();
        completeOperation(this.store, { runId, opId: params.opId as string, result: params.result });
        return { ok: true };
      case 'wait.enter': {
        requireActiveAttempt();
        const detail = params.detail as Record<string, unknown>;
        if (params.kind === 'outcome' && attempt.lateDeviceOutcome
          && ['completed', 'resolved'].includes(operationState(this.store, String(params.toolUseId)) ?? '')) return { ok: true };
        if (params.kind === 'localStep') {
          const device = this.store.db.prepare('SELECT name FROM devices WHERE id=?').get(String(detail.deviceId));
          if (device) detail.deviceName = device.name;
        }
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
        requireActiveAttempt();
        if (!attempt.deviceTools?.some(tool => tool.name === params.tool && tool.deviceId === params.deviceId)) {
          throw new WorkerRequestFailure(-32602, 'This device tool was not offered to the run');
        }
        return this.options.deviceSessions
          ? invokeLocalStep(this.store, this.options.deviceSessions(), conversationId, params, runId, () => {
            attempt.lateDeviceOutcome = true;
            this.afterAnswer(runId);
          })
          : { deferred: true };
      case 'connector.call':
        requireActiveAttempt();
        if (!attempt.connectors) throw new WorkerRequestFailure(WORKER_ERROR_CODES.requestDenied, 'No connector tools were offered to the run');
        return attempt.connectors.call(params.name as string, params.input as Record<string, unknown>);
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
    attempt.commands.add(session);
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
    const termination = Promise.withResolvers<void>();
    const timer = setTimeout(() => {
      timedOut = true;
      termination.resolve(session.terminate());
    }, params.timeoutMs as number);
    const [exitCode] = await Promise.all([session.exit.finally(() => {
      clearTimeout(timer);
      attempt.commands.delete(session);
      if (!timedOut) termination.resolve();
    }), termination.promise]);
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
    if (!input.allow) publishDeviceStepDenied(this.store, this.options.events(), input.approvalId);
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
    const { runId } = resolveOutcome(this.store, input);
    if (input.choice === 'stop') this.stopRun(runId);
    else this.afterAnswer(runId);
  }

  private afterAnswer(runId: string): void {
    const run = this.run(runId);
    if (run.state !== 'waiting') return;
    if (pendingItems(this.store, runId).length > 0) this.publishRunState(runId);
    else {
      this.requeue(run);
      this.pump();
    }
  }

  /** `tasks.stop`: a running run is aborted by its worker, a queued or waiting one ends now. */
  stopConversation(conversationId: string): HandoffInput[] {
    return this.store.transaction(() => {
      const cancelled = cancelStoppedHandoff(this.store, conversationId, () => this.restoreHandoffRun(conversationId));
      const inputs = this.transferableInputs(conversationId);
      this.clearHandoffInputs(conversationId);
      const run = this.activeRun(conversationId);
      if (run) this.stopRun(run.id);
      if (cancelled) {
        this.options.events().publishEvent('handoff.pendingChanged', conversationId, cancelled);
        this.changed();
      }
      return inputs;
    });
  }

  /**
   * `conversations.delete`: the conversation's move back ends as cancelled in whatever state
   * it was, its package and mirror reservation go, and its run stops.
   */
  deleteConversation(conversationId: string): void {
    this.endConversationWork(conversationId);
  }

  /**
   * `handoff.reclaim`: a computer continued the conversation after the backup the server was
   * restored from. Its move back ends as cancelled and its run stops with `restoredElsewhere`.
   */
  reclaimConversation(conversationId: string): void {
    this.endConversationWork(conversationId, 'restoredElsewhere');
  }

  private endConversationWork(conversationId: string, reason?: RunFailureReason): void {
    this.store.transaction(() => {
      const revoked = revokeHandoff(this.store, conversationId, () => this.restoreHandoffRun(conversationId));
      this.clearHandoffInputs(conversationId);
      const run = this.activeRun(conversationId);
      // `recordEnd` keeps this reason for a run that ends as stopped.
      if (run && reason) this.store.db.prepare('UPDATE runs SET error = ? WHERE id = ?').run(reason, run.id);
      if (run) this.stopRun(run.id, reason === 'restoredElsewhere');
      if (revoked) {
        this.options.events().publishEvent('handoff.pendingChanged', conversationId, revoked);
        this.changed();
      }
    });
  }

  /**
   * Writes the stop to SQLite before it returns: a running run is marked to stop at its
   * next step boundary (a restart then ends it as stopped), a queued or waiting run ends.
   * The worker's stop and the cleanup go on afterwards; `escalating` is the stop of a reclaim.
   */
  private stopRun(runId: string, escalating = false): void {
    const run = this.run(runId);
    if (run.state === 'running') {
      this.store.db.prepare('UPDATE runs SET stop_at_step_boundary = 1 WHERE id = ?').run(runId);
      const attempt = this.attempts.get(runId);
      // A run the restart has not recovered yet ends as stopped when it does.
      if (!attempt) return;
      attempt.stopRequested = true;
      attempt.escalatingStop ||= escalating;
      if (!attempt.worker) attempt.opening.abort();
      else if (attempt.started) this.track(this.sendStop(attempt));
      else this.scheduleStopExit(attempt);
      return;
    }
    if (run.state !== 'queued' && run.state !== 'waiting') return;
    this.finishStoppedRun(runId);
  }

  private finishStoppedRun(runId: string): void {
    const run = this.recordEnd(runId, 'stopped');
    this.store.afterCommit(() => {
      this.stopBrowserWait(runId);
      this.track(this.afterEnd(run, 'stopped').then(() => {
        if (this.halted) return;
        if (run.source === 'goal' || run.state === 'running') this.goals.onRunSettled(run.conversation_id, 'aborted');
        this.pump();
      }));
    });
  }

  private stopBrowserWait(runId: string): void {
    const live = this.attempts.get(runId);
    if (!live?.browserWait) return;
    live.stopRequested = true;
    live.browserWait.cancel();
    this.track(this.abort(live));
  }

  // ── Restart ────────────────────────────────────────────────────────────

  /**
   * Runs the previous daemon left running resume from their saved state after the restart
   * decision; one that never saved its state starts over from its message.
   */
  private async recover(): Promise<void> {
    const interrupted = this.store.db.prepare(`SELECT r.*, EXISTS (SELECT 1 FROM approvals a WHERE a.run_id=r.id
      AND a.state='pending' AND json_extract(a.detail,'$.kind') IN ('login','verification','payment')) AS lost_page
      FROM runs r WHERE r.state='running' OR (r.state IN ('queued','waiting') AND (r.stop_at_step_boundary=1 OR lost_page))
      ORDER BY r.started_at`).all() as unknown as (RunRow & { lost_page: number })[];
    for (const run of interrupted) await this.recoverInterruptedRun(run);
  }

  /** Failure to recover a run ends that run with the reason and leaves the others running. */
  private recoverInterruptedRun(run: RunRow & { lost_page: number }): Promise<void> {
    return this.recoverRun(run).catch(async (error: unknown) => {
      console.error(`[runs] run ${run.id} could not recover:`, error);
      const state = await this.end(run.id, 'failed', `The run could not recover after the restart: ${error instanceof Error ? error.message : String(error)}`);
      this.goals.onRunSettled(run.conversation_id, state === 'stopped' ? 'aborted' : 'error');
    });
  }

  private async recoverRun(run: RunRow & { lost_page: number }): Promise<void> {
    if (run.stop_at_step_boundary) {
      // The person, or a disk check with its reason, stopped the run before the restart.
      await this.pauseEnvironment(run.id, run.conversation_id);
      const state = await this.end(run.id, run.error ? 'failed' : 'stopped', run.error ?? undefined);
      this.goals.onRunSettled(run.conversation_id, state === 'stopped' ? 'aborted' : 'error');
      return;
    }
    if (run.end_texts === null) {
      // An attempt an earlier daemon started without synced settings recorded no texts: the
      // run ends the way such a run is refused.
      await this.pauseEnvironment(run.id, run.conversation_id);
      const state = await this.end(run.id, 'failed', SETTINGS_NOT_SYNCED);
      this.goals.onRunSettled(run.conversation_id, state === 'stopped' ? 'aborted' : 'error');
      return;
    }
    if (run.lost_page) {
      await this.interruptBrowserRun(run, 'serverRestarted');
      return;
    }
    const saved = await this.runStates.load(run.conversation_id, run.id);
    const status = saved?.state.status;
    if (status === 'terminal') {
      // The worker saved its outcome and the daemon stopped before it read `run.settled`.
      const reason = (saved!.state.result as { reason: string }).reason;
      if (reason === 'stoppedForHandoff' && this.cancelledAtBoundary(run)) {
        await this.continueFromBoundary(run);
        return;
      }
      await this.pauseEnvironment(run.id, run.conversation_id);
      const state = await this.end(run.id, TERMINAL_BY_REASON[reason] ?? 'finished');
      this.goals.onRunSettled(run.conversation_id, state === 'stopped' ? 'aborted' : reason);
      return;
    }
    if (status === 'suspended' && pendingItems(this.store, run.id).length > 0) {
      await this.pauseEnvironment(run.id, run.conversation_id);
      this.suspend(run.id);
      return;
    }
    await this.applyRestartDecision(run);
    if (pendingItems(this.store, run.id).length > 0) {
      await this.pauseEnvironment(run.id, run.conversation_id);
      this.suspend(run.id);
      return;
    }
    this.requeue(run);
  }

  private async interruptBrowserRun(run: RunRow, reason: 'pageClosed' | 'serverRestarted'): Promise<void> {
    this.store.transaction(() => {
      // The restart decision below saves the step's results, which only a running run may do.
      dequeue(this.store, run.id);
      this.store.db.prepare("UPDATE runs SET state='running', waiting_for=NULL WHERE id=?").run(run.id);
      this.setConversationStatus(run.conversation_id, 'running');
      this.store.db.prepare(`UPDATE approvals SET state='cancelled', revision=revision+1, decided_at=?, detail=json_set(detail,'$.reason',?)
        WHERE run_id=? AND state='pending' AND json_extract(detail,'$.kind') IN ('login','verification','payment')`).run(this.store.now(), reason, run.id);
    });
    await this.pauseEnvironment(run.id, run.conversation_id);
    await this.applyRestartDecision(run);
    if (pendingItems(this.store, run.id).length) this.suspend(run.id);
    else this.requeue(run);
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
      const texts = this.startedRecoveryTexts(run);
      const decision = decideInterruptedTurn({
        state: saved.state,
        operation: (toolUseId) => operationState(this.store, toolUseId),
        waiting: (toolUseId) => waitsForPerson(this.store, run.id, toolUseId),
        closedBrowserPage: toolUseId => closedCalls.has(toolUseId) ? texts.browserPageClosed : undefined,
        commandOutput: (toolUseId) => readCommandLog(commandOutputPath(this.store.dataDir, run.conversation_id, toolUseId)),
        texts,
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
  halt(): Promise<void> {
    if (this.halting) return this.halting;
    // Publish the shared result before abort listeners can call halt again.
    const { promise, resolve } = Promise.withResolvers<void>();
    this.halting = promise.finally(() => { this.halting = undefined; });
    resolve(this.stopWorkers());
    return this.halting;
  }

  private async stopWorkers(): Promise<void> {
    this.halted = true;
    this.stopWatchingFileOps();
    this.reminders.stop();
    this.goals.stop();
    const attempts = [...this.attempts.values()];
    for (const attempt of attempts) {
      clearTimeout(attempt.stopTimer);
      attempt.opening.abort();
      attempt.browserWait?.cancel();
      attempt.browserPipe?.close();
    }
    const workers = await Promise.allSettled(attempts.map(attempt => attempt.worker?.kill()));
    // Await the opening promise itself so a cleanup failure during startup reaches halt().
    const connections = await Promise.allSettled(attempts.map(async attempt => (await attempt.connecting)?.close()));
    const work: PromiseSettledResult<void>[] = [];
    while (this.work.size) {
      const pending = [...this.work];
      work.push(...await Promise.allSettled(pending));
      for (const task of pending) this.work.delete(task);
    }
    this.attempts.clear();
    this.settlingAttempts.clear();
    this.jobRecords.close();
    throwFailures([...workers, ...connections, ...work]);
  }
}

/**
 * The run service once `RunService.start` returned. The link takes requests while it starts: a
 * method that needs the service before then answers `requestConflict`, and the computer sends it again.
 */
export function startedRunService(get: () => RunService | undefined): () => RunService {
  return () => {
    const service = get();
    if (!service) throw new RpcFailure(RpcErrorCode.requestConflict, 'The server is still starting; send the request again later');
    return service;
  };
}

/** The session methods that act on runs (tech plan §8.3). */
export function registerRunMethods(router: MethodRouter, runs: () => RunService): void {
  // A conversation whose handoff file changes wait for the next start takes no run request.
  const finished = (conversationId: string) => {
    rejectReservedConversationId(conversationId);
    requireFinishedFileOps(runs().store, conversationId);
  };
  const finishedItem = (table: 'approvals' | 'questions' | 'external_ops', itemId: string) => {
    const row = runs().store.db.prepare(`SELECT conversation_id FROM ${table} WHERE id = ?`).get(itemId);
    if (row) finished(String(row.conversation_id));
  };
  router.guard('tasks.send', ({ conversationId }) => finished(conversationId));
  router.guard('uploads.begin', ({ conversationId }) => { if (conversationId) finished(conversationId); });
  router.guard('tasks.stop', ({ conversationId }) => finished(conversationId));
  router.guard('goals.continue', ({ conversationId }) => finished(conversationId));
  router.guard('approvals.decide', ({ approvalId }) => finishedItem('approvals', approvalId));
  router.guard('questions.answer', ({ questionId }) => finishedItem('questions', questionId));
  router.guard('outcomes.resolve', ({ opId }) => finishedItem('external_ops', opId));
  // A request with a `clientRequestId` records its answer in the same SQLite transaction
  // as its change, so these handlers return once the change is written; the work that
  // follows a stop goes on after the answer.
  router.register('tasks.stop', ({ conversationId }) => {
    const queuedInputs = runs().stopConversation(conversationId);
    return { ok: true, ...(queuedInputs.length && { queuedInputs }) };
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
