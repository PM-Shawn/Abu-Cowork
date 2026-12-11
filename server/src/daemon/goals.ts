import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentLoopResult } from '@/core/agent/agentLoop';
import { setConversationReader, type ConversationReader } from '@/core/agent/ports/conversationReader';
import type { GoalActivation } from '@/core/goal/goalActivation';
import { installGoalActivationStore, type GoalActivationStore } from '@/core/goal/goalActivationStore';
import { installGoalConversationPort } from '@/core/goal/goalConversationPort';
import { handleDispatchSettled, kickGoalDriver, startPendingGoalRetry } from '@/core/goal/goalDriver';
import {
  clearConversationGoal,
  createConversationGoal,
  editConversationGoal,
  pauseConversationGoal,
  resumeConversationGoal,
} from '@/core/goal/goalService';
import { normalizeObjective, type GoalTransitionResult } from '@/core/goal/goalTransitions';
import { GOAL_RESUME_EXTRA_ROUNDS, goalRef, type GoalRef, type GoalState } from '@/core/goal/goalTypes';
import { installNotifier, type Notifier } from '@/core/ports/notifier';
import { installRunLauncher, type RunLauncher } from '@/core/ports/runLauncher';
import { projectLedger, STREAM_SNAPSHOT_FILENAME } from '@/core/session/ledgerReader';
import type { ConversationMeta } from '@/core/session/conversationStorage';
import { executeManageGoal } from '@/core/goal/manageGoal';
import type { Conversation, ToolExecutionContext } from '@/types';
import { RpcErrorCode } from '@abu/protocol';
import { RpcFailure } from '../link/rpcFailure';
import type { Store } from '../store/store';
import { conversationDirectory } from './runState';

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
  const state = readGoal(store.dataDir, conversationId);
  if (!state) return null;
  const activation = readActivation(store, conversationId);
  return { state, activation: activation?.goalId === state.id ? activation : null };
}

export interface GoalHost {
  store: Store;
  /** Queues one goal round; the goal reference comes from the conversation's goal. */
  enqueueRound(request: { conversationId: string; message: string; hidden: boolean; source: 'goal' | 'schedule' | 'trigger'; goal?: { goalId: string; revision: number; round: number } }): void;
  /** Whether the conversation has a run that is queued, running or waiting. */
  hasActiveRun(conversationId: string): boolean;
  stopRun(conversationId: string): void;
  notifier: Notifier;
  /** Sets the language of the synced settings, in which the goal driver words its notices; false when no desktop has synced them. */
  useSyncedLanguage(): boolean;
  /** Tells the computers and phones the conversation's goal as it is now (`goal.changed`). */
  goalChanged(conversationId: string, goal: ConversationGoal | null): void;
}

function goalPath(dataDir: string, conversationId: string): string {
  return join(conversationDirectory(dataDir, conversationId), GOAL_FILENAME);
}

function readGoal(dataDir: string, conversationId: string): GoalState | undefined {
  const path = goalPath(dataDir, conversationId);
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as GoalState : undefined;
}

function writeGoal(dataDir: string, conversationId: string, goal: GoalState | undefined): void {
  const path = goalPath(dataDir, conversationId);
  if (!goal) {
    rmSync(path, { force: true });
    return;
  }
  mkdirSync(conversationDirectory(dataDir, conversationId), { recursive: true });
  writeFileSync(`${path}.tmp`, JSON.stringify(goal), { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

export class ServerGoals {
  private readonly host: GoalHost;
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * Goal driver work that waits for a desktop to sync its settings: the last piece per
   * conversation that had a goal when it came, in the order the conversations came.
   */
  private readonly held = new Map<string, () => void>();

  constructor(host: GoalHost) {
    this.host = host;
  }

  /**
   * Runs goal driver work that may word a notice (a retry, the end of a round). While no
   * desktop has synced its settings the goal stays as it is and the work waits for
   * `resumeHeld`; a round started then would only fail for the same reason. Each piece of
   * work drives the goal from what is stored at the time, so a later piece replaces the one
   * held before it; a conversation with no goal has nothing to drive and holds nothing.
   */
  private withSyncedLanguage(conversationId: string, work: () => void): void {
    if (this.host.useSyncedLanguage()) {
      work();
      return;
    }
    if (!readGoal(this.store.dataDir, conversationId)) return;
    this.held.delete(conversationId);
    this.held.set(conversationId, work);
  }

  /** A desktop synced its settings: the held goal work goes on. */
  resumeHeld(): void {
    if (!this.host.useSyncedLanguage()) return;
    const held = [...this.held.values()];
    this.held.clear();
    for (const work of held) work();
  }

  private get store(): Store {
    return this.host.store;
  }

  /** The conversation as the goal driver reads it: its row, its ledger and its goal. */
  readonly reader: ConversationReader = {
    getConversation: (conversationId) => {
      const meta = this.meta(conversationId);
      if (!meta) return undefined;
      const directory = conversationDirectory(this.store.dataDir, conversationId);
      const ledgerPath = join(directory, LEDGER_FILENAME);
      const snapshotPath = join(directory, STREAM_SNAPSHOT_FILENAME);
      const messages = projectLedger({
        ledgerText: existsSync(ledgerPath) ? readFileSync(ledgerPath, 'utf8') : '',
        snapshotText: existsSync(snapshotPath) ? readFileSync(snapshotPath, 'utf8') : null,
      }).messages;
      const conversation: Conversation = {
        id: meta.id,
        title: meta.title,
        messages,
        createdAt: meta.createdAt,
        updatedAt: meta.updatedAt,
        status: this.host.hasActiveRun(conversationId) ? 'running' : 'idle',
        ...(meta.permissionMode ? { permissionMode: meta.permissionMode } : {}),
        ...(meta.model ? { model: meta.model } : {}),
        ...(meta.goal ? { goal: meta.goal } : {}),
      };
      return conversation;
    },
    getIndexEntry: (conversationId) => this.meta(conversationId),
    getThinkingStartTime: () => null,
    getActiveSkills: () => [],
  };

  private meta(conversationId: string): ConversationMeta | undefined {
    const row = this.store.db.prepare(`SELECT id, title, permission_mode, model, created_at, updated_at FROM conversations
      WHERE id = ? AND deleted_at IS NULL`).get(conversationId) as {
      id: string; title: string; permission_mode: string | null; model: string | null; created_at: number; updated_at: number;
    } | undefined;
    if (!row) return undefined;
    const goal = readGoal(this.store.dataDir, conversationId);
    return {
      id: row.id,
      title: row.title,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      messageCount: 0,
      ...(row.permission_mode ? { permissionMode: row.permission_mode as ConversationMeta['permissionMode'] } : {}),
      ...(row.model ? { model: JSON.parse(row.model) as ConversationMeta['model'] } : {}),
      ...(goal ? { goal } : {}),
    };
  }

  readonly activations: GoalActivationStore = {
    get: (conversationId) => readActivation(this.store, conversationId),
    set: (conversationId, activation) => {
      const goal = readGoal(this.store.dataDir, conversationId);
      this.store.db.prepare(`
        INSERT INTO goal_state (conversation_id, goal_id, armed, disarm_reason, armed_at, elapsed_ms, rounds_used, retries_used,
          next_retry_at, retry_policy, retry_notified_at, armed_revision)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'every15Min', ?, ?)
        ON CONFLICT (conversation_id) DO UPDATE SET goal_id = excluded.goal_id, armed = excluded.armed,
          disarm_reason = excluded.disarm_reason, armed_at = excluded.armed_at, retries_used = excluded.retries_used,
          next_retry_at = excluded.next_retry_at, retry_policy = excluded.retry_policy, retry_notified_at = excluded.retry_notified_at,
          armed_revision = excluded.armed_revision
      `).run(conversationId, activation.goalId, activation.armed ? 1 : 0, activation.disarmReason ?? null, activation.armedAt ?? null,
        goal?.elapsedMs ?? 0, goal?.roundsStarted ?? 0, activation.retriesUsed ?? 0, activation.retry?.at ?? null,
        activation.retryNotifiedAt ?? null, activation.armedRevision ?? null);
      this.scheduleRetry(conversationId, activation);
      this.changed(conversationId);
    },
    delete: (conversationId) => {
      this.store.db.prepare('DELETE FROM goal_state WHERE conversation_id = ?').run(conversationId);
      this.scheduleRetry(conversationId, undefined);
      this.changed(conversationId);
    },
  };

  private changed(conversationId: string): void {
    this.host.goalChanged(conversationId, readConversationGoal(this.store, conversationId));
  }

  private scheduleRetry(conversationId: string, activation: GoalActivation | undefined): void {
    const current = this.retryTimers.get(conversationId);
    if (current) clearTimeout(current);
    this.retryTimers.delete(conversationId);
    const retry = activation?.armed ? activation.retry : undefined;
    if (!activation || !retry) return;
    const { goalId } = activation;
    this.retryTimers.set(conversationId, setTimeout(() => {
      this.retryTimers.delete(conversationId);
      this.withSyncedLanguage(conversationId, () => { void startPendingGoalRetry(conversationId, goalId, retry.attempt, retry.at); });
    }, Math.max(0, retry.at - this.store.now())));
  }

  readonly launcher: RunLauncher = {
    startRun: (request) => {
      const goal = request.source === 'goal' ? readGoal(this.store.dataDir, request.conversationId) : undefined;
      this.host.enqueueRound({
        conversationId: request.conversationId,
        message: request.message,
        hidden: request.hidden,
        source: request.source,
        ...(goal ? { goal: { goalId: goal.id, revision: goal.revision, round: goal.roundsStarted } } : {}),
      });
      return Promise.resolve({ reason: 'queued' });
    },
  };

  /**
   * The goal of a conversation that moves to the cloud. Its file is installed after the
   * transfer commits, so its counters come from `goal`.
   */
  receive(conversationId: string, goal: GoalState, armed: boolean): void {
    this.activations.set(conversationId, { goalId: goal.id, armed });
    this.store.db.prepare('UPDATE goal_state SET rounds_used = ?, elapsed_ms = ? WHERE conversation_id = ?')
      .run(goal.roundsStarted, goal.elapsedMs, conversationId);
    this.host.goalChanged(conversationId, { state: goal, activation: this.activations.get(conversationId) ?? null });
  }

  /** Puts the server's implementations behind the goal driver's ports. */
  install(): void {
    setConversationReader(this.reader);
    installGoalActivationStore(this.activations);
    installRunLauncher(this.launcher);
    installNotifier(this.host.notifier);
    installGoalConversationPort({
      setGoal: (conversationId, goal) => {
        writeGoal(this.store.dataDir, conversationId, goal);
        if (goal) {
          this.store.db.prepare('UPDATE goal_state SET rounds_used = ?, elapsed_ms = ? WHERE conversation_id = ?')
            .run(goal.roundsStarted, goal.elapsedMs, conversationId);
        }
        this.changed(conversationId);
      },
      cancelRun: (conversationId) => this.host.stopRun(conversationId),
    });
  }

  /**
   * After a restart: armed goals count working time from now on, their pending retries
   * wait for their saved time, and an armed goal with nothing queued or running starts
   * its next round.
   */
  restore(): void {
    const rows = this.store.db.prepare('SELECT * FROM goal_state WHERE armed = 1').all() as unknown as GoalStateRow[];
    for (const row of rows) {
      if (row.armed_at !== null) {
        this.store.db.prepare('UPDATE goal_state SET armed_at = ? WHERE conversation_id = ?').run(this.store.now(), row.conversation_id);
      }
      const activation = this.activations.get(row.conversation_id)!;
      if (activation.retry) this.scheduleRetry(row.conversation_id, activation);
      else {
        this.withSyncedLanguage(row.conversation_id, () => {
          if (!this.host.hasActiveRun(row.conversation_id)) kickGoalDriver(row.conversation_id);
        });
      }
    }
  }

  /**
   * A run of the conversation ended or stopped to wait. `startedUnder` is the conversation's goal
   * when the run was queued; null when it had none.
   */
  onRunSettled(conversationId: string, stopReason: string, startedUnder: GoalRef | null): void {
    const result = (stopReason === 'error' ? { reason: 'error', messageTaken: true } : { reason: stopReason }) as AgentLoopResult;
    this.withSyncedLanguage(conversationId, () => handleDispatchSettled(conversationId, result, {
      startedUnder, retryPolicy: 'every15Min', hostManagesRetryTimer: true,
    }));
  }

  /** `goals.continue`: the goal gets more rounds and starts again. */
  continueGoal(conversationId: string): void {
    const goal = readGoal(this.store.dataDir, conversationId);
    if (!goal) throw new RpcFailure(RpcErrorCode.notFound, 'This conversation has no goal');
    const result = resumeConversationGoal(conversationId, goalRef(goal), { by: 'person', extraRounds: GOAL_RESUME_EXTRA_ROUNDS });
    if (!result.ok) throw new RpcFailure(RpcErrorCode.invalidParams, `The goal cannot continue: ${result.error}`);
    if (!this.host.hasActiveRun(conversationId)) kickGoalDriver(conversationId);
  }

  /** The goal the person acted on, when it is still the conversation's goal. */
  private named(conversationId: string, goalId: string): GoalState | Extract<GoalTransitionResult, { ok: false }> {
    const goal = readGoal(this.store.dataDir, conversationId);
    if (!goal) return { ok: false, error: 'no-goal' };
    if (goal.id !== goalId) return { ok: false, error: 'stale-revision' };
    return goal;
  }

  /**
   * `goals.set`, as `/goal <objective>` on the computer: a finished goal is replaced, an
   * unfinished one only when it is the one the person agreed to replace. The new goal is armed;
   * the caller sends the objective as the first message.
   */
  setGoal(conversationId: string, input: { objective: string; maxRounds?: number; replacesGoalId?: string }): GoalTransitionResult {
    if (!normalizeObjective(input.objective)) return { ok: false, error: 'empty-objective' };
    const current = readGoal(this.store.dataDir, conversationId);
    if (current && current.phase !== 'complete') {
      if (input.replacesGoalId === undefined) return { ok: false, error: 'invalid-transition', phase: current.phase };
      if (current.id !== input.replacesGoalId) return { ok: false, error: 'stale-revision' };
      const cleared = clearConversationGoal(conversationId, goalRef(current));
      if (!cleared.ok) return cleared;
    }
    return createConversationGoal(conversationId, { objective: input.objective, maxRounds: input.maxRounds, by: 'person' });
  }

  /** `goals.edit`, as `/goal edit <objective>`: the objective changes; the round in progress goes on. */
  editGoal(conversationId: string, goalId: string, objective: string): GoalTransitionResult {
    const goal = this.named(conversationId, goalId);
    if ('ok' in goal) return goal;
    return editConversationGoal(conversationId, goalRef(goal), objective);
  }

  /** `goals.pause`, as `/goal pause`: the round in progress stops and no other starts. */
  pauseGoal(conversationId: string, goalId: string): GoalTransitionResult {
    const goal = this.named(conversationId, goalId);
    if ('ok' in goal) return goal;
    const result = pauseConversationGoal(conversationId, goalRef(goal));
    if (result.ok && this.host.hasActiveRun(conversationId)) this.host.stopRun(conversationId);
    return result;
  }

  /** `goals.resume`, as `/goal resume [extra rounds]`: the goal starts its next round. */
  resumeGoal(conversationId: string, goalId: string, extraRounds?: number): GoalTransitionResult {
    const goal = this.named(conversationId, goalId);
    if ('ok' in goal) return goal;
    const result = resumeConversationGoal(conversationId, goalRef(goal), { by: 'person', extraRounds });
    if (result.ok && !this.host.hasActiveRun(conversationId)) kickGoalDriver(conversationId);
    return result;
  }

  /**
   * A `manage_goal` call of a run's model, with the authority of that run (`context`): the
   * tool result in the synced language, and the conversation's goal after the call.
   */
  async manageGoal(
    conversationId: string,
    input: Record<string, unknown>,
    context: Pick<ToolExecutionContext, 'conversationId' | 'loopId' | 'initiatedBy' | 'interactionMode'>,
  ): Promise<{ result: string; goal: GoalState | null }> {
    const result = await executeManageGoal(input, context);
    return { result, goal: readGoal(this.store.dataDir, conversationId) ?? null };
  }

  /** `goals.clear`, as `/goal clear`: the goal ends; the round in progress finishes. */
  clearGoal(conversationId: string, goalId: string): GoalTransitionResult {
    const goal = this.named(conversationId, goalId);
    if ('ok' in goal) return goal;
    return clearConversationGoal(conversationId, goalRef(goal));
  }

  stop(): void {
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    this.held.clear();
  }
}
