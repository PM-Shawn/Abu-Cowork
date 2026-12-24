import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentLoopResult } from '@/core/agent/agentLoop';
import { setConversationReader, type ConversationReader } from '@/core/agent/ports/conversationReader';
import { startArmedClock, suspendArmedClock, type GoalActivation } from '@/core/goal/goalActivation';
import { installGoalActivationStore, type GoalActivationStore } from '@/core/goal/goalActivationStore';
import { getGoalConversationPort, installGoalConversationPort } from '@/core/goal/goalConversationPort';
import {
  countGoalToolCalls,
  handleDispatchSettled,
  consumeGoalRetry,
  prepareGoalRound,
  startedBeforeArming,
  type GoalRoundBaseline,
} from '@/core/goal/goalDriver';
import { isGoalEligibleConversation } from '@/core/goal/goalAuthority';
import {
  clearConversationGoal,
  createConversationGoal,
  editConversationGoal,
  pauseConversationGoal,
  resumeConversationGoal,
} from '@/core/goal/goalService';
import { addGoalElapsed, normalizeObjective, pauseGoal, type GoalTransitionResult } from '@/core/goal/goalTransitions';
import { GOAL_RESUME_EXTRA_ROUNDS, goalRef, type GoalRef, type GoalState } from '@/core/goal/goalTypes';
import { installNotifier, type Notifier } from '@/core/ports/notifier';
import { installRunLauncher, type RunLauncher } from '@/core/ports/runLauncher';
import { projectLedger, STREAM_SNAPSHOT_FILENAME } from '@/core/session/ledgerReader';
import type { ConversationMeta } from '@/core/session/conversationStorage';
import { applyManageGoal } from '@/core/goal/manageGoal';
import { getI18n } from '@/i18n';
import type { Conversation, ToolExecutionContext } from '@/types';
import { RpcErrorCode } from '@abu/protocol';
import { RpcFailure } from '../link/rpcFailure';
import { finishWork, pendingWork, recordWork, storageOperation, type Store } from '../store/store';
import { ending } from './queue';
import { conversationDirectory, makeDirectory, syncDirectory } from './runState';

// The goal driver of the desktop runs inside the daemon (tech plan §12). Its ports are
// served from the server's records: the goal itself in `conversations/<id>/goal.json`,
// the driver's activation in `goal_state`, each round through the run queue, and the
// notices through the notify router. Retries wait on daemon timers computed from
// `goal_state.next_retry_at`, so a restart keeps them.

export const GOAL_FILENAME = 'goal.json';
export const LEDGER_FILENAME = 'messages.jsonl';

interface GoalStateRow {
  conversation_id: string; goal_id: string; armed: number; disarm_reason: string | null; armed_at: number | null;
  retries_used: number; next_retry_at: number | null; retry_notified_at: number | null; armed_revision: number | null;
}

/** A conversation's goal as the computers and phones show it: the goal and its driver's activation. */
export interface ConversationGoal {
  state: GoalState;
  activation: GoalActivation | null;
}

function readActivation(store: Store, conversationId: string): GoalActivation | undefined {
  const row = store.db.prepare('SELECT * FROM goal_state WHERE conversation_id = ?').get(conversationId) as unknown as GoalStateRow | undefined;
  if (!row) return undefined;
  const activation: GoalActivation = { goalId: row.goal_id, armed: row.armed === 1 };
  if (row.disarm_reason !== null) activation.disarmReason = row.disarm_reason as GoalActivation['disarmReason'];
  if (row.armed_at !== null) activation.armedAt = row.armed_at;
  if (row.retries_used > 0) activation.retriesUsed = row.retries_used;
  if (row.next_retry_at !== null) activation.retry = { attempt: row.retries_used, at: row.next_retry_at };
  if (row.retry_notified_at !== null) activation.retryNotifiedAt = row.retry_notified_at;
  if (row.armed_revision !== null) activation.armedRevision = row.armed_revision;
  return activation;
}

/** The conversation's goal with its activation; an activation of another goal is none. */
export function readConversationGoal(store: Store, conversationId: string): ConversationGoal | null {
  const state = readGoal(store, conversationId);
  if (!state) return null;
  const activation = readActivation(store, conversationId);
  return { state, activation: activation?.goalId === state.id ? activation : null };
}

export interface GoalHost {
  store: Store;
  /** Queues one goal round; the goal reference comes from the conversation's goal. */
  enqueueRound(request: {
    conversationId: string;
    message: string;
    hidden: boolean;
    source: 'goal' | 'schedule' | 'trigger';
    goal?: { goalId: string; revision: number; round: number };
    goalRoundBaseline?: { toolCalls: number };
  }): void;
  /** Whether the conversation has a run that is queued, running or waiting. */
  hasActiveRun(conversationId: string): boolean;
  isMoving(conversationId: string): boolean;
  stopRun(conversationId: string): void;
  notifier: Notifier;
  /** Sets the language of the synced settings, in which the goal driver words its notices; false when no desktop has synced them. */
  useSyncedLanguage(): boolean;
  /** Tells the computers and phones the conversation's goal as it is now (`goal.changed`). */
  goalChanged(conversationId: string, goal: ConversationGoal | null): void;
}

interface PendingGoalEntry {
  goal: GoalState | null;
  writeToDisk: boolean;
}

// SQLite keeps the last write through savepoints, rollback and a crash after commit.
const goalWritePrefix = 'goal:write:';
const goalChangePrefix = 'goal:changed:';

function pendingGoal(store: Store, conversationId: string): PendingGoalEntry | undefined {
  const row = store.db.prepare('SELECT value FROM settings WHERE key=?').get(goalWritePrefix + conversationId);
  return row && JSON.parse(String(row.value)) as PendingGoalEntry;
}

function goalPath(dataDir: string, conversationId: string): string {
  return join(conversationDirectory(dataDir, conversationId), GOAL_FILENAME);
}

function readGoal(store: Store, conversationId: string): GoalState | undefined {
  const pending = pendingGoal(store, conversationId);
  if (pending) return pending.goal ?? undefined;
  const path = goalPath(store.dataDir, conversationId);
  return existsSync(path) ? JSON.parse(storageOperation('Read goal', () => readFileSync(path, 'utf8'))) as GoalState : undefined;
}

function writeGoalFile(dataDir: string, conversationId: string, goal: GoalState | undefined): void {
  const path = goalPath(dataDir, conversationId);
  if (!goal) {
    storageOperation('Remove goal', () => rmSync(path, { force: true }));
    const directory = conversationDirectory(dataDir, conversationId);
    if (existsSync(directory)) syncDirectory(directory);
    return;
  }
  const directory = conversationDirectory(dataDir, conversationId);
  makeDirectory(directory);
  const content = JSON.stringify(goal);
  storageOperation('Write goal', () => writeFileSync(`${path}.tmp`, content, { mode: 0o600, flush: true }));
  storageOperation('Replace goal', () => renameSync(`${path}.tmp`, path));
  syncDirectory(directory);
}

function flushGoal(store: Store, conversationId: string): void {
  const entry = pendingGoal(store, conversationId);
  if (!entry) return;
  // Incoming handoff files have their own ordered journal in handoff_file_ops.
  if (entry.writeToDisk) writeGoalFile(store.dataDir, conversationId, entry.goal ?? undefined);
  store.transaction(() => finishWork(store, goalWritePrefix + conversationId));
}

function stageGoal(store: Store, conversationId: string, goal: GoalState | undefined, writeToDisk: boolean): void {
  const entry: PendingGoalEntry = { goal: goal ?? null, writeToDisk };
  recordWork(store, goalWritePrefix + conversationId, entry);
  store.afterCommit(failed => {
    if (!failed) flushGoal(store, conversationId);
  }, 'storage');
}

/** In the transaction of a restore: an unfinished goal waits for the person, with no round and no attempt due. */
export function pauseRestoredGoal(staged: Store, conversationId: string): void {
  const goal = readGoal(staged, conversationId);
  if (goal?.phase !== 'active') return;
  const paused = pauseGoal(goal, goalRef(goal), staged.now());
  if (!paused.ok) throw new Error(`The goal of ${conversationId} cannot be paused: ${paused.error}`);
  stageGoal(staged, conversationId, paused.goal, true);
  staged.db.prepare(`UPDATE goal_state SET armed = 0, disarm_reason = 'inactive', armed_at = NULL, retries_used = 0, next_retry_at = NULL,
    retry_notified_at = NULL WHERE conversation_id = ? AND goal_id = ?`).run(conversationId, goal.id);
}

export class ServerGoals {
  private readonly host: GoalHost;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pendingChanged = new Set<string>();
  private readonly held = new Set<string>();
  private readonly executing = new Set<string>();
  private readonly exits = new Map<string, number>();

  constructor(host: GoalHost) {
    this.host = host;
  }

  /** Only starts wait for settings. The settlement and retry deadline are already durable. */
  resumeHeld(): void {
    if (!this.host.useSyncedLanguage()) return;
    const held = [...this.held];
    this.held.clear();
    for (const id of held) this.resumeArmedGoal(id);
  }

  private get store(): Store {
    return this.host.store;
  }

  private inCloud(conversationId: string): boolean {
    return Boolean(this.store.db.prepare("SELECT 1 FROM conversations WHERE id=? AND location='cloud' AND deleted_at IS NULL").get(conversationId));
  }

  /** The conversation as the goal driver reads it: its row, its ledger and its goal. */
  readonly reader: ConversationReader = {
    getConversation: (conversationId) => {
      if (!this.inCloud(conversationId)) return undefined;
      const meta = this.meta(conversationId);
      if (!meta) return undefined;
      const directory = conversationDirectory(this.store.dataDir, conversationId);
      const ledgerPath = join(directory, LEDGER_FILENAME);
      const snapshotPath = join(directory, STREAM_SNAPSHOT_FILENAME);
      const messages = projectLedger({
        ledgerText: existsSync(ledgerPath) ? storageOperation('Read ledger', () => readFileSync(ledgerPath, 'utf8')) : '',
        snapshotText: existsSync(snapshotPath) ? storageOperation('Read snapshot', () => readFileSync(snapshotPath, 'utf8')) : null,
      }).messages;
      const conversation: Conversation = {
        id: meta.id,
        title: meta.title,
        messages,
        createdAt: meta.createdAt,
        updatedAt: meta.updatedAt,
        status: this.host.hasActiveRun(conversationId) || this.host.isMoving(conversationId) ? 'running' : 'idle',
        ...(meta.permissionMode ? { permissionMode: meta.permissionMode } : {}),
        ...(meta.model ? { model: meta.model } : {}),
        ...(meta.goal ? { goal: meta.goal } : {}),
        ...(meta.teamId ? { teamId: meta.teamId } : {}),
        ...(meta.scheduledTaskId ? { scheduledTaskId: meta.scheduledTaskId } : {}),
        ...(meta.triggerId ? { triggerId: meta.triggerId } : {}),
      };
      return conversation;
    },
    getIndexEntry: (conversationId) => this.meta(conversationId),
    getThinkingStartTime: () => null,
    getActiveSkills: () => [],
  };

  private meta(conversationId: string): ConversationMeta | undefined {
    const row = this.store.db.prepare(`SELECT id, title, permission_mode, model, team_id, created_at, updated_at FROM conversations
      WHERE id = ? AND deleted_at IS NULL`).get(conversationId) as {
      id: string; title: string; permission_mode: string | null; model: string | null; team_id: string | null; created_at: number; updated_at: number;
    } | undefined;
    if (!row) return undefined;
    const goal = readGoal(this.store, conversationId);
    const schedule = this.store.db.prepare(`
      SELECT sr.schedule_id FROM schedule_runs sr
      JOIN runs r ON r.id = sr.run_id
      WHERE r.conversation_id = ?
      LIMIT 1
    `).get(conversationId) as { schedule_id: string } | undefined;
    const trigger = this.store.db.prepare(`
      SELECT tr.trigger_id FROM trigger_runs tr
      JOIN runs r ON r.id = tr.run_id
      WHERE r.conversation_id = ?
      LIMIT 1
    `).get(conversationId) as { trigger_id: string } | undefined;
    return {
      id: row.id,
      title: row.title,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      messageCount: 0,
      ...(row.permission_mode ? { permissionMode: row.permission_mode as ConversationMeta['permissionMode'] } : {}),
      ...(row.model ? { model: JSON.parse(row.model) as ConversationMeta['model'] } : {}),
      ...(goal ? { goal } : {}),
      ...(row.team_id ? { teamId: row.team_id } : {}),
      ...(schedule ? { scheduledTaskId: schedule.schedule_id } : {}),
      ...(trigger ? { triggerId: trigger.trigger_id } : {}),
    };
  }

  readonly activations: GoalActivationStore = {
    get: (conversationId) => readActivation(this.store, conversationId),
    set: (conversationId, activation) => this.store.transaction(() => {
      const goal = readGoal(this.store, conversationId);
      this.store.db.prepare(`
        INSERT INTO goal_state (conversation_id, goal_id, armed, disarm_reason, armed_at, elapsed_ms, rounds_used, retries_used,
          next_retry_at, retry_policy, retry_notified_at, armed_revision)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'every15Min', ?, ?)
        ON CONFLICT (conversation_id) DO UPDATE SET goal_id = excluded.goal_id, armed = excluded.armed,
          disarm_reason = excluded.disarm_reason, armed_at = excluded.armed_at, retries_used = excluded.retries_used,
          next_retry_at = excluded.next_retry_at, retry_policy = excluded.retry_policy, retry_notified_at = excluded.retry_notified_at,
          armed_revision = excluded.armed_revision
      `).run(conversationId, activation.goalId, activation.armed ? 1 : 0, activation.disarmReason ?? null,
        this.executing.has(conversationId) ? activation.armedAt ?? null : null,
        goal?.elapsedMs ?? 0, goal?.roundsStarted ?? 0, activation.retriesUsed ?? 0, activation.retry?.at ?? null,
        activation.retryNotifiedAt ?? null, activation.armedRevision ?? null);
      this.changed(conversationId);
    }),
    delete: (conversationId) => this.store.transaction(() => {
      this.store.db.prepare('DELETE FROM goal_state WHERE conversation_id = ?').run(conversationId);
      this.changed(conversationId);
    }),
  };

  private changed(conversationId: string): void {
    // The first change owns both callbacks. Later edits read back together at commit,
    // and rolling back a nested savepoint leaves the outer change registered.
    if (this.pendingChanged.has(conversationId)) return;
    recordWork(this.store, goalChangePrefix + conversationId, true);
    this.pendingChanged.add(conversationId);
    this.store.afterRollback(() => this.pendingChanged.delete(conversationId));
    this.store.afterCommit(failed => {
      this.pendingChanged.delete(conversationId);
      if (failed) return;
      this.publishChange(conversationId);
      const activation = readActivation(this.store, conversationId);
      if (!activation?.armed) this.cancelTimer(conversationId);
      else if (activation.retry) this.resumeArmedGoal(conversationId);
    });
  }

  private publishChange(id: string): void {
    this.store.transaction(() => {
      if (this.inCloud(id)) this.host.goalChanged(id, readConversationGoal(this.store, id));
      finishWork(this.store, goalChangePrefix + id);
    });
  }

  private cancelTimer(conversationId: string): void {
    clearTimeout(this.timers.get(conversationId));
    this.timers.delete(conversationId);
    this.held.delete(conversationId);
  }

  readonly launcher = {
    scheduleGoalRound: (id: string) => this.resumeArmedGoal(id),
    startRun: (request: Parameters<RunLauncher['startRun']>[0]) => {
      this.launcher.enqueue(request);
      return Promise.resolve({ reason: 'queued' as const });
    },
    enqueue: (request: Parameters<RunLauncher['startRun']>[0]) => {
      const goal = request.source === 'goal' ? readGoal(this.store, request.conversationId) : undefined;
      const goalRoundBaseline = goal
        ? { toolCalls: countGoalToolCalls(this.reader.getConversation(request.conversationId)?.messages ?? []) }
        : undefined;
      this.host.enqueueRound({
        conversationId: request.conversationId,
        message: request.message,
        hidden: request.hidden,
        source: request.source,
        ...(goal ? { goal: { goalId: goal.id, revision: goal.revision, round: goal.roundsStarted } } : {}),
        ...(goalRoundBaseline ? { goalRoundBaseline } : {}),
      });
    },
  };

  /**
   * The goal of a conversation that moves to the cloud. Its file is installed by `handoff_file_ops`
   * once the transfer commits; staging it in the transaction overlay lets the first handoff run
   * record its `goal_id` and `goal_revision`, and defers `goal.changed` until after commit.
   */
  receive(conversationId: string, goal: GoalState | null, armed: boolean): void {
    const hadGoal = readGoal(this.store, conversationId) !== undefined || readActivation(this.store, conversationId) !== undefined;
    stageGoal(this.store, conversationId, goal ?? undefined, false);
    if (!goal) {
      if (hadGoal) this.activations.delete(conversationId);
      return;
    }
    this.activations.set(conversationId, { goalId: goal.id, armed });
    this.store.db.prepare('UPDATE goal_state SET rounds_used = ?, elapsed_ms = ? WHERE conversation_id = ?')
      .run(goal.roundsStarted, goal.elapsedMs, conversationId);
  }

  /** Puts the server's implementations behind the goal driver's ports. */
  install(): void {
    setConversationReader(this.reader);
    installGoalActivationStore(this.activations);
    installRunLauncher(this.launcher);
    installNotifier(this.host.notifier);
    installGoalConversationPort({
      setGoal: (conversationId, goal) => this.store.transaction(() => {
        stageGoal(this.store, conversationId, goal, true);
        if (goal) {
          this.store.db.prepare('UPDATE goal_state SET rounds_used = ?, elapsed_ms = ? WHERE conversation_id = ?')
            .run(goal.roundsStarted, goal.elapsedMs, conversationId);
        }
        this.changed(conversationId);
      }),
      cancelRun: (conversationId) => this.host.stopRun(conversationId),
    });
  }

  /** Complete committed files before any interrupted or queued run reads its goal. */
  recoverFiles(): void {
    this.store.transaction(() => {
      for (const id of pendingWork(this.store, goalWritePrefix)) {
        this.store.afterCommit(() => flushGoal(this.store, id), 'storage');
      }
      this.store.db.prepare('UPDATE goal_state SET armed_at = NULL WHERE armed_at IS NOT NULL').run();
    });
    this.store.transaction(() => {
      for (const id of pendingWork(this.store, goalChangePrefix)) this.changed(id);
      for (const row of this.store.db.prepare('SELECT conversation_id,goal_id FROM goal_state WHERE armed=1').all()) {
        const id = String(row.conversation_id);
        if (readGoal(this.store, id)?.id !== row.goal_id) {
          this.activations.set(id, { goalId: String(row.goal_id), armed: false, disarmReason: 'run-error' });
        }
      }
    });
  }

  workerStarted(id: string): void {
    this.executing.add(id);
    this.store.afterRollback(() => this.executing.delete(id));
    const activation = this.activations.get(id);
    if (activation?.armed) startArmedClock(id, activation.goalId, this.store.now());
  }

  workerExited(id: string, exitedAt: number): void {
    this.executing.delete(id);
    this.exits.set(id, exitedAt);
  }

  /** The first write after exit settles this interval, including an edit during pause. */
  workerEnded(id: string): void {
    const exitedAt = this.exits.get(id);
    if (exitedAt === undefined) return;
    this.store.afterCommit(() => this.exits.delete(id));
    const activation = this.activations.get(id);
    if (!activation?.armed || activation.armedAt === undefined) return;
    const goal = readGoal(this.store, id);
    suspendArmedClock(id, activation.goalId);
    if (goal?.id !== activation.goalId || exitedAt <= activation.armedAt) return;
    const result = addGoalElapsed(goal, goalRef(goal), { elapsedMs: exitedAt - activation.armedAt, now: exitedAt });
    if (result.ok) getGoalConversationPort().setGoal(id, result.goal);
  }

  private readForChange(id: string): GoalState | undefined {
    this.workerEnded(id);
    return readGoal(this.store, id);
  }

  restore(): void {
    const rows = this.store.db.prepare('SELECT conversation_id FROM goal_state WHERE armed = 1').all();
    for (const row of rows) this.resumeArmedGoal(String(row.conversation_id));
  }

  /** Only a stop or a stale arming invalidates a run. Cleanup delays scheduling. */
  mayStart(id: string, ref: GoalRef | null, stopped: boolean): boolean {
    if (stopped) return false;
    if (!ref) return true;
    const activation = this.activations.get(id);
    return Boolean(activation?.armed && ref.id === activation.goalId
      && (activation.armedRevision === undefined || ref.revision >= activation.armedRevision)
      && readGoal(this.store, id)?.id === ref.id);
  }

  /** All automatic starts, including retries, recheck the arming in the enqueue transaction. */
  resumeArmedGoal(conversationId: string): void {
    this.store.afterCommit(failed => {
      if (failed) return;
      this.cancelTimer(conversationId);
      if (ending(this.store, conversationId)) {
        this.held.add(conversationId);
        return;
      }
      const activation = this.activations.get(conversationId);
      if (!activation?.armed || this.host.hasActiveRun(conversationId) || this.host.isMoving(conversationId)) return;
      if (!this.host.useSyncedLanguage()) {
        this.held.add(conversationId);
        return;
      }
      const delay = activation.retry ? Math.max(0, activation.retry.at - this.store.now()) : 0;
      this.timers.set(conversationId, setTimeout(() => {
        this.timers.delete(conversationId);
        this.store.detached(() => this.store.transaction(() => this.startArmedGoal(conversationId, activation)));
      }, delay));
    });
  }

  afterEnd(id: string, nextRound: boolean): void {
    if (this.held.delete(id) || nextRound || this.activations.get(id)?.retry) this.resumeArmedGoal(id);
  }

  private startArmedGoal(id: string, expected: GoalActivation): void {
    const current = this.activations.get(id);
    if (!current?.armed || current.goalId !== expected.goalId || current.armedRevision !== expected.armedRevision
      || current.retry?.at !== expected.retry?.at || current.retry?.attempt !== expected.retry?.attempt
      || !this.inCloud(id) || this.host.isMoving(id) || this.host.hasActiveRun(id)) return;
    // A run whose message the person took back before it started says nothing about the goal.
    const last = this.store.db.prepare(`SELECT goal_id,goal_revision,stop_at_step_boundary,started_at FROM runs
      WHERE conversation_id=? AND compaction IS NULL AND NOT EXISTS (SELECT 1 FROM inputs
        WHERE conversation_id=runs.conversation_id AND message_id=runs.input_id AND state='ended' AND fact='never')
      ORDER BY rowid DESC LIMIT 1`).get(id);
    const stopped = Boolean(last?.stop_at_step_boundary && last.goal_id === current.goalId
      && (current.armedRevision === undefined || Number(last.goal_revision) >= current.armedRevision));
    const goal = readGoal(this.store, id);
    if (!goal || goal.id !== current.goalId) {
      this.activations.set(id, { goalId: current.goalId, armed: false, disarmReason: 'run-error' });
      return;
    }
    if (!this.mayStart(id, goalRef(goal), stopped)) {
      if (stopped) this.pauseGoal(id, current.goalId);
      return;
    }
    if (ending(this.store, id) || !this.host.useSyncedLanguage()) {
      this.held.add(id);
      return;
    }
    // The notice says that the model service is unavailable, which a round that never started does not tell.
    const started = last !== undefined && last.started_at !== null;
    if (current.retry && !consumeGoalRetry(id, current.goalId, current.retry.attempt, current.retry.at, this.store.now(), started)) return;
    const round = prepareGoalRound(id);
    if (round) this.launcher.enqueue(round.request);
  }

  /**
   * A run of the conversation ended or stopped to wait. `startedUnder` is the conversation's goal
   * when the run was queued; null when it had none.
   */
  onRunSettled(
    conversationId: string,
    stopReason: string,
    startedUnder: GoalRef | null,
    roundBaseline: GoalRoundBaseline | null = null,
    retryableLLMError = false,
    scheduleRound: (id: string) => void = id => this.resumeArmedGoal(id),
  ): void {
    const activation = readActivation(this.store, conversationId);
    if (activation?.armed && startedUnder && activation.goalId === startedUnder.id
      && (activation.armedRevision === undefined || startedUnder.revision >= activation.armedRevision)
      && readGoal(this.store, conversationId)?.id !== startedUnder.id) {
      this.activations.set(conversationId, { goalId: startedUnder.id, armed: false, disarmReason: 'run-error' });
      return;
    }
    const result = (stopReason === 'error' ? { reason: 'error', messageTaken: true, retryableLLMError } : { reason: stopReason }) as AgentLoopResult;
    this.host.useSyncedLanguage();
    handleDispatchSettled(conversationId, result, {
      startedUnder, roundBaseline, retryPolicy: 'every15Min', hostManagesRetryTimer: true, scheduleRound,
    });
  }

  /** After `onRunSettled`, for a run that could not start: true when that paused the goal, for the person to resume. */
  pauseUnstarted(conversationId: string): boolean {
    const goal = readGoal(this.store, conversationId);
    if (goal?.phase !== 'active' || readActivation(this.store, conversationId)?.armed) return false;
    return pauseConversationGoal(conversationId, goalRef(goal)).ok;
  }

  /** `goals.continue`: the goal gets more rounds and starts again. */
  continueGoal(conversationId: string): void {
    const goal = this.readForChange(conversationId);
    if (!goal) throw new RpcFailure(RpcErrorCode.notFound, 'This conversation has no goal');
    const result = resumeConversationGoal(conversationId, goalRef(goal), { by: 'person', extraRounds: GOAL_RESUME_EXTRA_ROUNDS });
    if (!result.ok) throw new RpcFailure(RpcErrorCode.invalidParams, `The goal cannot continue: ${result.error}`);
    this.resumeArmedGoal(conversationId);
  }

  /** The goal the person acted on, when it is still the conversation's goal. */
  private named(conversationId: string, goalId: string): GoalState | Extract<GoalTransitionResult, { ok: false }> {
    const goal = this.readForChange(conversationId);
    if (!goal) return { ok: false, error: 'no-goal' };
    if (goal.id !== goalId) return { ok: false, error: 'stale-revision' };
    return goal;
  }

  /**
   * `goals.set`, as `/goal <objective>` on the computer: a finished goal is replaced, an
   * unfinished one only when it is the one the person agreed to replace. The new goal is armed;
   * the caller sends the objective as the first message.
   */
  setGoal(conversationId: string, input: { goalId?: string; objective: string; maxRounds?: number; replacesGoalId?: string }): GoalTransitionResult {
    const conversation = this.reader.getConversation(conversationId);
    if (conversation && !isGoalEligibleConversation(conversation)) {
      throw new RpcFailure(RpcErrorCode.invalidParams, 'Goal mode is not available in automated conversations');
    }
    if (!normalizeObjective(input.objective)) return { ok: false, error: 'empty-objective' };
    const current = this.readForChange(conversationId);
    if (current && current.phase !== 'complete') {
      if (input.replacesGoalId === undefined) return { ok: false, error: 'invalid-transition', phase: current.phase };
      if (current.id !== input.replacesGoalId) return { ok: false, error: 'stale-revision' };
      const cleared = clearConversationGoal(conversationId, goalRef(current));
      if (!cleared.ok) return cleared;
    }
    return createConversationGoal(conversationId, { id: input.goalId, objective: input.objective, maxRounds: input.maxRounds, by: 'person' });
  }

  /** `goals.edit`, as `/goal edit <objective>`: the objective changes; the round in progress goes on. */
  editGoal(conversationId: string, goalId: string, objective: string): GoalTransitionResult {
    const goal = this.named(conversationId, goalId);
    if ('ok' in goal) return goal;
    return editConversationGoal(conversationId, goalRef(goal), objective);
  }

  /** `goals.pause`, as `/goal pause`: the round in progress stops and no other starts. */
  pauseGoal(conversationId: string, goalId: string, stopRun = this.host.stopRun): GoalTransitionResult {
    const goal = this.named(conversationId, goalId);
    if ('ok' in goal) return goal;
    const result = pauseConversationGoal(conversationId, goalRef(goal));
    if (result.ok && this.host.hasActiveRun(conversationId)) stopRun(conversationId);
    return result;
  }

  /** `goals.resume`, as `/goal resume [extra rounds]`: the goal starts its next round. */
  resumeGoal(conversationId: string, goalId: string, extraRounds?: number): GoalTransitionResult {
    const goal = this.named(conversationId, goalId);
    if ('ok' in goal) return goal;
    const result = resumeConversationGoal(conversationId, goalRef(goal), { by: 'person', extraRounds });
    if (result.ok) this.resumeArmedGoal(conversationId);
    return result;
  }

  /**
   * A `manage_goal` call of a run's model, with the authority of that run (`context`): the
   * tool result in the synced language, and the conversation's goal after the call.
   * Refuses calls from a run whose `startedUnder` (`runs.goal_id` / `goal_revision`) belongs
   * to a replaced, cleared or pre-arming goal state.
   */
  manageGoal(
    conversationId: string,
    input: Record<string, unknown>,
    context: Pick<ToolExecutionContext, 'conversationId' | 'loopId' | 'initiatedBy' | 'interactionMode'>,
    stopRequested = false,
  ): { result: string; goal: GoalState | null } {
    return this.store.transaction(() => this.applyTool(conversationId, input, context, stopRequested), error => { throw error; });
  }

  private applyTool(
    conversationId: string, input: Record<string, unknown>, context: ToolExecutionContext, stopRequested: boolean,
  ): { result: string; goal: GoalState | null } {
    const action = typeof input.action === 'string' ? input.action : '';
    const runRow = context.loopId
      ? this.store.db.prepare('SELECT goal_id, goal_revision, stop_at_step_boundary, state FROM runs WHERE id = ? AND conversation_id = ?')
        .get(context.loopId, conversationId) as {
          goal_id: string | null; goal_revision: number | null; stop_at_step_boundary: number; state: string;
        } | undefined
      : undefined;
    const runStartedUnder: GoalRef | null = runRow && runRow.goal_id !== null
      ? { id: runRow.goal_id, revision: runRow.goal_revision! }
      : null;
    const current = action === 'get' ? readGoal(this.store, conversationId) : this.readForChange(conversationId);
    const activation = readActivation(this.store, conversationId);
    const stale = (() => {
      if (stopRequested || runRow?.stop_at_step_boundary || runRow?.state === 'stopped') return true;
      if (action === 'get') return false;
      if (action === 'create') {
        if (!current) return runStartedUnder !== null;
        if (current.phase === 'complete') return runStartedUnder !== null && runStartedUnder.id !== current.id;
        return !runStartedUnder || runStartedUnder.id !== current.id || startedBeforeArming(current, activation, runStartedUnder);
      }
      if (action === 'edit' || action === 'pause' || action === 'resume' || action === 'complete' || action === 'block') {
        if (!current) return runStartedUnder !== null;
        return !runStartedUnder || runStartedUnder.id !== current.id || startedBeforeArming(current, activation, runStartedUnder);
      }
      return false;
    })();
    if (stale) {
      return { result: getI18n().toolResult.goal.replacedByPerson, goal: current ?? null };
    }
    const result = applyManageGoal(input, context);
    const after = readGoal(this.store, conversationId) ?? null;
    if (action === 'create' && runRow && context.loopId && after && (!current || after.id !== current.id)) {
      this.store.db.prepare('UPDATE runs SET goal_id = ?, goal_revision = ? WHERE id = ?')
        .run(after.id, after.revision, context.loopId);
    }
    return { result, goal: after };
  }

  /** `goals.clear`, as `/goal clear`: the goal ends; the round in progress finishes. */
  clearGoal(conversationId: string, goalId: string): GoalTransitionResult {
    const goal = this.named(conversationId, goalId);
    if ('ok' in goal) return goal;
    return clearConversationGoal(conversationId, goalRef(goal));
  }

  stop(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.held.clear();
  }
}
