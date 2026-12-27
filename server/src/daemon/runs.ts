import { randomUUID } from 'node:crypto';
import { existsSync, linkSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { finished } from 'node:stream/promises';
import { isDeepStrictEqual } from 'node:util';
import { methods, RpcErrorCode, runFailureReason, watchResult, type CommandKind, type CompactionOutcome, type InputAttachment, type InputFact, type InputIdentity } from '@abu/protocol';
import { cleanupWithRetry, type DiskFailureReason } from './storage';
import { WORKER_ERROR_CODES, type DaemonMethod, type DeviceToolDefinition, type WorkerStartParams } from '@abu/protocol/worker';
import { z } from 'zod';
import type { GoalRoundBaseline } from '@/core/goal/goalDriver';
import type { GoalTransitionResult } from '@/core/goal/goalTransitions';
import type { GoalRef } from '@/core/goal/goalTypes';
import { isCompactBoundary } from '@/core/context/compactBoundary';
import { buildScheduledRunPermissionCeiling, isRunPermissionCeiling, type RunPermissionCeiling } from '@/core/permissions/runPermissionCeiling';
import { cloudToolPlacement } from '@/core/tools/cloudToolPlacement';
import { format, getI18n, setLanguage } from '@/i18n';
import type { LanguageSetting } from '@/i18n/types';
import type { PermissionMode } from '@/core/permissions/permissionMode';
import type { SettingsState } from '@/stores/settingsStore';
import { getModelUnavailableReason, type ModelRef } from '@/utils/settingsSelectors';
import { EnvBackgroundJobs } from '../env/backgroundJobs';
import { environmentBindingSchema, environmentId, environmentLimits, environmentParameters, MissingEnvironmentLayer, type EnvDriver, type EnvHandle, type EnvironmentOptions, type EnvironmentStatus, type ExecSession, type Workspace } from '../env/driver';
import type { EnvFetchRequest } from '../env/egressFetch';
import type { EgressProxy } from '../env/egressProxy';
import { isTemporary } from '../env/temporaryErrors';
import type { EventLog } from '../link/events';
import { RetryableRpcFailure, RpcFailure } from '../link/rpcFailure';
import type { MethodRouter } from '../link/session';
import { NotifyRouter, type NotificationRequest, type NotifyKind } from '../notify/router';
import { getSetting, setSetting } from '../store/settings';
import { answerAutomationRequest, type ConversationAutomations } from '../scheduler/conversationAutomations';
import type { DaemonParams } from '../worker/daemonChannel';
import { Conclusion, UnrecordedAnswer } from './commandAnswers';
import { appendEvent, finishLeftWrites, finishWrite, registerWrite } from './conversationLog';
import type { CommandTarget } from './deviceCommands';
import { confirmPlace, conversationNow, requireHere } from './conversationNow';
import { appendTaskLog } from './taskLog';
import { proposeTodo } from './todoProposals';
import { workerProject } from './projectKey';
import type { Library } from './library';
import { computerOfRun, type DeviceSkills } from './deviceSkills';
import { conversationTeamId, readTeam, requireTeam, saveTeamPlan, teamLabel } from './teams';
import { endTeamScheduleRun, type TeamScheduleEnd } from '../scheduler/teamSchedules';
import { planToRemember } from '@/core/team/teamPlan';
import { searchConversations } from './conversationSearch';
import { readConversation, recallConversations } from './recall';
import { searchWeb } from './webSearch';
import { editTaskImage, imageEditOf, resendImageEdit } from './imageEdits';
import { discardReceivedImage, discardReceivedImages, generateTaskImage } from './images';
import { fatal, finishWork, pendingWork, recordWork, StorageFailure, storageOperation, type Store } from '../store/store';
import { CommandLog, readCommandLog } from './commandLog';
import { connectorEnvironmentCount, reserveConnectorEnvironment } from './connectors';
import { answerFileRequest } from './envFiles';
import { BrowserPipe } from './browserPipe';
import { BrowserLogins, loginSite } from './browserLogins';
import { BrowserTakeover, TaskBrowserLogins } from './browserTakeover';
import { readConversationGoal, ServerGoals, LEDGER_FILENAME } from './goals';
import { JobRecords } from './jobRecords';
import { builtinDeviceTools, invokeLocalStep, lookupDeviceApproval, publishDeviceStepDenied } from './localStep';
import { activeHandoff, clearMove, closeMove, expiredMoves, requireNotMoving, type MoveCause } from './moves';
import {
  acceptSteering, addInput, bringInput, continueQueue, conversationsWithQueue, deferInput, digestOfInput, endInput, endInputs, endRetryWait, endReturned, findInput, finishStopped,
  grantInput, handInputs, holdAfter, holdOf, holdQueue, inputBody, inputOfRun, inputSender, inputText, isMessage, isPending, isSaved, movingInputs, nextInput, openInputs, prepareInput,
  requireNotRevoked, resendInput, retryInput, retryWaits, returnPrepared, returnUnconfirmed, saveInputStart, sendInput, settleInputs, takeInput, takeSteering, usesEnvironment,
  type BroughtBy, type BroughtInput, type Hold, type InputRow, type InputSource, type InputStart,
} from './inputs';
import { applyFileOps, onFileOpsFinished, requireFinishedFileOps } from './fileOps';
import { heldRunKey, holdRun, restoreHeldRun, type HeldRun } from './heldRuns';
import type { SessionRegistry } from '../link/session';
import {
  ACTIVE_STATES, activeConversationRun, dequeue, ending, endPrefix, enqueue, firstFreshInQueue, queuedInputsFor, runInputId,
  needsEnvironmentCleanup, nextRuns, publishPrefix, queueHead, queuePositions, slotCount, stoppedExperts, type QueuePlace,
} from './queue';
import { fitsTaskMemory, reclaimForStart, type PausedEnvironment } from './reclaim';
import { commandOutputDirectory, commandOutputPath, decideInterruptedTurn, type RecoveryTexts } from './recovery';
import { Reminders } from './reminders';
import { recoverRestores } from './rerunRestore';
import { openRunConnectors, removeLeftoverConnectors, type MigratedConnector, type RunConnectors, type SelectConnectorDriver } from './runConnectors';
import { cloudFolderDeleted, rejectReservedConversationId } from './workspaces';
import { conversationDirectory, InvalidRunState, makeDirectory, parseRunState, RUN_STATE_FILENAME, RunStateStore, type SavedRunState, syncDirectory } from './runState';
import { createTurnRecords, type TurnRecords } from './turnRecords';
import { openStartFile, readStartFile, savedInputIds, savedMessages, saveEndedInputs, startFilePath, startOfInput, writeStartFile, type StartFile } from './startFile';
import {
  answerQuestion, beginOperation, cancelPending, completeOperation, currentWait, decideApproval, enterWait, lookupAnswers, lookupApproval,
  lookupOperation, markReminded, markUncertain, operationState, pendingItems, refuseExpertWaits, resolveOutcome, startedOperations, waitsForPerson,
  type PendingItem, type QuestionReply,
} from './waits';
import { proposalBefore, readTurnResult, saveTurnResult } from './turnResult';
import { spawnWorker, WorkerRequestFailure, type WorkerProcess } from './workerProcess';

// Runs on the server (tech plan §§3.2, 12–14): the queue, one worker process per running
// attempt, the waits between attempts, the restart decision, and the notices to the
// person. Every state change is written to SQLite first and then published as
// `run.state`.

export type RunSource = 'user' | 'goal' | 'schedule' | 'trigger' | 'handoff' | 'resume';
export type RunState = 'queued' | 'running' | 'waiting' | 'finished' | 'failed' | 'stopped' | 'stoppedForHandoff';
type GoalSet = z.output<(typeof methods)['goals.set']['result']>;
type GoalChange = z.output<(typeof methods)['goals.pause']['result']>;

/** The settings a worker runs with: the full set the desktop synced, with its revision. */
export interface WorkerSettings {
  revision: number;
  settings: Record<string, unknown>;
}

export interface RunServiceOptions {
  store: Store;
  library?: () => Library;
  /** The scheduled tasks and triggers a conversation makes and changes. */
  automations?: () => ConversationAutomations;
  /** The skills the paired computers have from their plugins and from `~/.agents/skills`. */
  deviceSkills?: DeviceSkills;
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
  source: InputSource;
  message: string;
  hidden: boolean;
  goal?: { goalId: string; revision: number; round: number };
  goalRoundBaseline?: { toolCalls: number };
  /** The id and time of a message that has its own; otherwise it takes the run's id. */
  queuedInput?: Pick<HandoffInput, 'id' | 'timestamp'>;
  /** The input of the queue this run takes. */
  queued?: InputRow;
  /** The person's words where the run is told more than them, and the files they came with. */
  content?: string;
  attachments?: readonly InputAttachment[];
  /** The goal the message sets. */
  goalId?: string;
  /** The messages it was made from, and what the person was shown about them. */
  origin?: readonly InputIdentity[];
  seenFact?: InputFact;
  broughtBy?: BroughtBy;
  createdByDeviceId?: string | null;
  runPermissionCeiling?: RunPermissionCeiling;
  catchup?: boolean;
  /** The run compacts the conversation: its worker takes no message. */
  compaction?: true;
}

/** The texts of a schedule or trigger run's end notice, in the language of the settings its attempt started with. */
interface EndTexts { notifyDone: string; notifyFailed: string; catchupTaskName: string; teamAutoPaused: string; teamPlanUnconfirmed: string }

const taskEnvironmentOptions = environmentBindingSchema.extend({
  limits: z.strictObject({ cpus: z.literal([1, 2]), pids: z.literal(1024), memoryBytes: z.int().positive(), upperBytes: z.int().positive() }),
});

const environmentLossMessage = {
  missing: 'Environment is missing',
  foreign: 'Environment ownership changed',
  changed: 'Environment parameters changed',
};

type HandoffInput = NonNullable<z.output<typeof methods['handoff.toCloud']['params']>['package']['queuedInputs']>[number];
/** A message of a device for a conversation whose run is not over. */
export interface FollowUp {
  id: string;
  /** What its run is told, and the person's words where those differ. */
  text: string;
  content?: string;
  timestamp: number;
  attachments?: readonly InputAttachment[];
  /** The goal the message sets. */
  goalId?: string;
  origin?: readonly InputIdentity[];
  seenFact?: InputFact;
  broughtBy?: BroughtBy;
}
const heldStopPrefix = 'run:held-stop:';
const pumpPrefix = 'run:pump:';
const noticePrefix = 'goal:notice:';

type EndRequests = Map<string, PromiseWithResolvers<void>>;
type AttemptStart = 'pause' | 'abort' | { discard: EnvHandle } | void;

/** A request for an environment that belongs to no run, waiting for the queue's answer. */
interface EnvironmentRequest {
  /** With the bytes the waiting pages held when a slot was taken for it, or with nothing when it gets none. */
  admit(residentBytes: number | undefined): void;
  /** The waiting pages could not be read. */
  fail(error: unknown): void;
}

/** StorageFailure is itself an AggregateError. Preserve its identity and its original cause. */
function reportCleanupFailures(results: PromiseSettledResult<unknown>[], prior?: StorageFailure): void {
  const errors: unknown[] = prior ? [prior] : [];
  for (const result of results) {
    if (result.status === 'rejected') errors.push(result.reason);
  }
  if (!errors.length) return;
  if (errors.length === 1) throw errors[0];
  const storage = errors.find(error => error instanceof StorageFailure);
  if (storage) throw new StorageFailure(storage.message, storage.cause, errors);
  throw new AggregateError(errors, 'Run cleanup failed');
}

interface PendingEnd {
  runId: string;
  nextRound: boolean;
  notice?: NotificationRequest;
}

export interface RunRow {
  run_permission_ceiling: string | null;
  catchup: number;
  id: string; conversation_id: string; source: RunSource; state: RunState; waiting_for: string | null;
  state_revision: number | null; env_state: 'none' | 'running' | 'paused' | 'reclaimed'; stop_at_step_boundary: number;
  environment_loss: keyof typeof environmentLossMessage | null;
  started_at: number | null; ended_at: number | null; error: string | null;
  /** JSON `EndTexts` and `RecoveryTexts` of the run's last attempt. */
  end_texts: string | null; recovery_texts: string | null;
  /** JSON of the model the run first started with; null before that. */
  model: string | null;
  /** The conversation's goal when the run was queued; null when it had none. */
  goal_id:string | null; goal_revision: number | null;
  /** Automatic goal round baseline recorded at enqueue time; null for non-goal runs. */
  goal_round_tool_calls: number | null;
  /** The input the run was started for; null for a compaction. */
  input_id: string | null;
  /** JSON list of the experts the person stopped; null while there is none. */
  stopped_experts: string | null;
  /** JSON `TurnResult`; null when the turn left nothing. */
  end_result: string | null;
  /** A compaction of the conversation: `running` until it ends, then its outcome; null for every other run. */
  compaction: 'running' | CompactionOutcome | null;
}

/** What `run.state` tells of the input an unended run works on. */
function activeInput({ input_id }: Pick<RunRow, 'input_id'>): { activeInputId?: string } {
  return input_id === null ? {} : { activeInputId: input_id };
}

/** The answer to a goal change that found another goal, or another phase, than the person was shown. */
function goalRefused(store: Store, conversationId: string, deviceId: string, { error, phase }: Extract<GoalTransitionResult, { ok: false }>): UnrecordedAnswer {
  return new UnrecordedAnswer(() => ({
    ok: false, error, ...(phase && { phase }), goal: readConversationGoal(store, conversationId), replayed: false,
    now: conversationNow(store, deviceId, conversationId),
  }));
}

/** The goal a run started under, for the goal driver when the run settles. */
function startedUnder(run: Pick<RunRow, 'goal_id' | 'goal_revision'>): GoalRef | null {
  return run.goal_id === null ? null : { id: run.goal_id, revision: run.goal_revision! };
}

/** Persisted baseline of an automatic goal round, for round accounting after a restart. */
function roundBaseline(
  run: Pick<RunRow, 'goal_id' | 'goal_revision' | 'goal_round_tool_calls'>,
): GoalRoundBaseline | null {
  if (run.goal_id === null || run.goal_revision === null || run.goal_round_tool_calls === null) {
    return null;
  }
  return {
    goalId: run.goal_id,
    revision: run.goal_revision,
    toolCalls: run.goal_round_tool_calls,
  };
}

interface Settled {
  generatedTitle?: string;
  proposal?: WorkerStartParams['proposal'];
  stopReason: string;
  roundsUsed: number;
  error?: string;
  compaction?: CompactionOutcome;
}

/** A driver connection may survive a pause. Each attempt acquires its own checked binding. */
interface AttemptEnvironment {
  handle: EnvHandle;
  options: EnvironmentOptions;
}

interface Attempt {
  mode: 'new' | 'resume';
  /** Where the run stood in the queue before it took its slot. */
  place?: QueuePlace;
  deviceTools?: DeviceToolDefinition[];
  /** The attempt's connector connections and environment; closed when the attempt ends. */
  connectors?: RunConnectors;
  opening: AbortController;
  connecting?: Promise<RunConnectors>;
  runId: string;
  conversationId: string;
  source: RunSource;
  environment?: AttemptEnvironment;
  acquiringEnvironment?: boolean;
  browserPipe?: BrowserPipe;
  browserWait?: BrowserTakeover;
  /** The worker holds a page for the person and takes no slot. */
  parked?: boolean;
  /** An expert is at work (`run.experts`), also while a page of it or of another expert is with the person. */
  expertsWorking?: boolean;
  /** The person answered a wait while the worker was there: an expert that waited for it goes on in the next attempt. */
  answered?: boolean;
  /** An expert the person stopped had a wait: it ends in the next attempt, also while other experts wait. */
  expertRefused?: boolean;
  /** Called once the worker of a page whose run has ended has exited and its environment is set aside. */
  released?: () => void;
  logins: TaskBrowserLogins;
  worker?: WorkerProcess;
  startSent?: boolean;
  settingsRevision?: number;
  browserPermissions?: unknown;
  /** The permission mode the worker works under. */
  permissionMode?: string;
  settingsUpdate?: Promise<unknown>;
  /** The worker was stopped because it did not take changed permissions. */
  permissionsRefused?: boolean;
  /** The worker answered `worker.start`; before that a stop waits for it. */
  started: boolean;
  stopRequested: boolean;
  /** A reclaim requests a step boundary before the abort and the end of the process. */
  escalatingStop?: boolean;
  stopTimer?: ReturnType<typeof setTimeout>;
  /** The commands the worker is waiting on (`env.exec`). */
  commands: Set<ExecSession>;
  diskFailure?: DiskFailureReason;
  /** The environment stops when the attempt ends; other attempts pause theirs. */
  stopEnvironment?: boolean;
  pausedForUpdate?: boolean;
  /** The worker has left. The finalizer still owns cleanup and reads any stop after pause. */
  exiting?: boolean;
  lateDeviceOutcome?: boolean;
  settled?: Settled;
  retryableLLMError?: boolean;
  /** The tool result of an operation the person confirmed, in the language the attempt started with. */
  outcomeConfirmed?: string;
  /** The end notice texts, in the language the attempt started with. */
  endTexts?: EndTexts;
  /** The run carries the person's own message: a goal can be set, edited, paused or resumed from it. */
  personInitiated?: boolean;
  initialTitle?: string;
}

export type RunFailureReason = z.output<typeof runFailureReason>;
/**
 * No desktop has synced its settings yet: `runs.error` of a run that started before then, and the
 * error of an automation occurrence that came due before then.
 */
export const SETTINGS_NOT_SYNCED: RunFailureReason = 'settingsNotSynced';
/** `runs.error` of a run whose environment was lost (`environment_loss` names which way). */
const ENVIRONMENT_LOST: RunFailureReason = 'environmentLost';
/** `runs.error` of a run whose team, or the team's leader, the server no longer has. */
const TEAM_UNAVAILABLE: RunFailureReason = 'teamUnavailable';

function teamEndText(end: TeamScheduleEnd, texts: Pick<EndTexts, 'teamAutoPaused' | 'teamPlanUnconfirmed'>): string {
  return end.kind === 'paused' ? format(texts.teamAutoPaused, { name: end.name })
    : format(texts.teamPlanUnconfirmed, { name: end.name, team: end.team });
}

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

/** A reclaim's stop aborts a worker that did not stop at its step boundary after this long. */
const STOP_ABORT_MS = 10_000;
/** ...and ends the process of a worker that did not take the abort after this long. */
const STOP_KILL_MS = 10_000;

const TERMINAL_BY_REASON: Record<string, RunState> = {
  completed: 'finished', max_turns: 'finished', no_progress: 'finished', awaiting_user: 'finished',
  aborted: 'stopped', error: 'failed', stoppedForHandoff: 'stoppedForHandoff',
};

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
  readonly turnRecords: TurnRecords;
  private readonly reminders: Reminders;
  private readonly jobRecords: JobRecords;
  /** Background commands per environment, for the environment instance this daemon runs. */
  private readonly envJobs = new Map<string, EnvBackgroundJobs>();
  private readonly attempts = new Map<string, Attempt>();
  private readonly preparing = new Map<string, Promise<void>>();
  private readonly pausedOperations = new Map<string, Promise<void>>();
  private readonly stateOperations = new Set<Promise<unknown>>();
  private readonly environmentCleanup: ReturnType<typeof cleanupWithRetry>;
  private readonly inspecting = new Set<string>();
  private readonly startupChecks: ReturnType<typeof cleanupWithRetry>;
  /** The conversations whose run waits until it is prepared again. */
  private readonly retries = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly handoffBoundaries = new Map<string, () => Promise<boolean>>();
  private readonly handles = new Map<string, EnvHandle>();
  private readonly queuedPositions = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  /** Work that goes on after the call that began it: starting, finishing and stopping runs. */
  private readonly work = new Set<Promise<void>>();
  private readonly finishing = new Map<string, EndRequests>();
  private readonly stopWatchingFileOps: () => void;
  private recovering = true;
  private halted = false;
  /** A reading of the waiting pages' memory is in flight; it admits queued runs when it returns. */
  private measuringPages = false;
  private pumpRequested = false;
  private halting?: Promise<void>;
  private dispatchPaused = false;
  private pauseAtBoundary = false;
  /** Environments admitted outside the queue; each holds a slot and the memory of a running task. */
  private extraEnvironments = 0;
  /** The requests for such an environment that `admitQueued` has not answered yet. */
  private readonly environmentRequests = new Set<EnvironmentRequest>();
  /** Aborts when the service stops. */
  private readonly shutdown = new AbortController();

  /**
   * Admits one environment that belongs to no run, sized as a task environment (a sign-in browser). The request is
   * answered by the code that admits queued runs (`admitQueued`): it takes a slot at the moment the queue would give
   * one to a task, and holds none while the waiting pages are read. The environment counts as a running task until
   * the returned function releases it. Undefined when the server is stopping, holds its queue, runs as many tasks as
   * it may at once or has no memory for it. `signal` gives the request up: it is taken back, what it held is
   * released, and the call rejects with the signal's reason.
   */
  async admitEnvironment(signal: AbortSignal): Promise<(() => void) | undefined> {
    signal.throwIfAborted();
    if (this.halted || this.dispatchPaused || this.recovering) return undefined;
    const answer = Promise.withResolvers<number | undefined>();
    const request: EnvironmentRequest = { admit: answer.resolve, fail: answer.reject };
    const withdraw = () => {
      this.environmentRequests.delete(request);
      answer.reject(signal.reason);
    };
    signal.addEventListener('abort', withdraw, { once: true });
    this.environmentRequests.add(request);
    this.pump();
    let residentBytes: number | undefined;
    try {
      residentBytes = await answer.promise;
    } finally {
      signal.removeEventListener('abort', withdraw);
    }
    if (residentBytes === undefined) return undefined;
    let held = true;
    const release = () => {
      if (!held) return;
      held = false;
      this.extraEnvironments--;
      if (!this.halted) this.pump();
    };
    // As for a task that took its slot: paused environments make room for it.
    const reclaiming = reclaimForStart({
      running: this.busySlots() - 1, residentBytes,
      connectors: connectorEnvironmentCount(this.store.dataDir),
      totalMemoryBytes: this.options.totalMemoryBytes,
      paused: this.pausedEnvironments(),
    }).then(({ reclaimed }) => {
      if (reclaimed.length && !this.halted) this.store.detached(() => this.changed());
    });
    const given = Promise.withResolvers<never>();
    const giveUp = () => given.reject(signal.reason);
    signal.addEventListener('abort', giveUp, { once: true });
    if (signal.aborted) giveUp();
    try {
      await Promise.race([reclaiming, given.promise]);
    } catch (error) {
      release();
      // The reclaiming goes on without the request; its failure concerns no request any more.
      if (signal.aborted) reclaiming.then(undefined, (late: unknown) => console.error('[runs] Reclaiming for a withdrawn environment failed:', late));
      throw error;
    } finally {
      signal.removeEventListener('abort', giveUp);
    }
    if (this.halted || this.dispatchPaused) {
      release();
      return undefined;
    }
    return release;
  }

  /** Answers every waiting request for an environment outside the queue: the server admits none now. */
  private refuseEnvironments(): void {
    for (const request of this.environmentRequests) request.admit(undefined);
    this.environmentRequests.clear();
  }

  setUpdatePause(paused: boolean, atBoundary = false): void {
    this.dispatchPaused = paused;
    this.pauseAtBoundary = paused && atBoundary;
    if (paused) this.refuseEnvironments();
    else this.pump();
  }

  /**
   * Ends a running run for a disk reason. Lack of space and a task over its writable limit stop
   * the worker, the command it runs and the conversation's background commands at once (those read
   * as interrupted, with their output kept); unreadable task files wait for the step boundary.
   * With `stopEnvironment` the attempt also stops every process holding disk space.
   * The workspace survives the environment's removal.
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
    this.turnRecords = createTurnRecords(options.store);
    this.environmentCleanup = cleanupWithRetry(this.store, 'Removing idle environment failed', id => this.checkIdleEnvironment(id));
    this.startupChecks = cleanupWithRetry(this.store, 'Runs waiting for environment inspection', id => this.inspectOnStartup(id), 'fixed');
    this.notifications = new NotifyRouter(options.store, options.events);
    this.jobRecords = new JobRecords(options.store);
    this.reminders = new Reminders(options.store, (item) => this.remindWait(item));
    this.goals = new ServerGoals({
      store: options.store,
      useSyncedLanguage: () => this.useSyncedLanguage(),
      enqueueRound: (request) => { this.enqueue(request); },
      hasActiveRun: (conversationId) => this.activeRun(conversationId) !== undefined || this.waitingInputs(conversationId).length > 0,
      isMoving: (conversationId) => Boolean(activeHandoff(this.store, conversationId)),
      stopRun: (conversationId) => this.stopConversation(conversationId),
      notifier: {
        notify: request => {
          if (!this.options.settings()) {
            const objective = request.kind === 'goalStopped' ? readConversationGoal(this.store, request.conversationId)!.state.objective : undefined;
            this.notifications.hold(request, objective);
          } else {
            const key = noticePrefix + randomUUID();
            recordWork(this.store, key, request);
            this.store.afterCommit(() => this.deliverNotice(key));
          }
        },
      },
      goalChanged: (conversationId, goal) => {
        this.options.events().publishEvent('goal.changed', conversationId, { conversationId, goal });
        this.store.afterCommit(() => {
          if (!goal?.activation?.armed) this.checkIdleEnvironment(conversationId);
          for (const attempt of this.attempts.values()) {
            if (attempt.conversationId === conversationId && attempt.started && attempt.worker?.running()) {
              attempt.worker.notify('worker.goal', { runId: attempt.runId, goalState: goal?.state ?? null });
            }
          }
        });
      },
    });
    // A conversation's queued run waits until its handoff file changes are made.
    this.stopWatchingFileOps = onFileOpsFinished(options.store, () => this.pump());
  }

  /** Recovers what the previous daemon left, then starts queued runs. */
  static async start(options: RunServiceOptions, pauseDispatch = false): Promise<RunService> {
    if (typeof options.envDriver.status !== 'function') throw new Error('Environment driver requires status()');
    if (options.envDriver.bindDataDirectory) {
      const id = getSetting(options.store, 'dataDirectoryId');
      if (!id || !/^[0-9a-f]{32}$/u.test(id)) throw new Error('Invalid data directory identity');
      const legacy = options.store.db.prepare('SELECT 1 FROM conversations WHERE id=? AND docker_legacy_name=1');
      const release = options.store.db.prepare('UPDATE conversations SET docker_legacy_name=0 WHERE id=? AND docker_legacy_name=1');
      options.envDriver.bindDataDirectory({
        id,
        usesLegacyName: conversation => !!legacy.get(conversation),
        releaseLegacyName: conversation => { release.run(conversation); },
      });
    }
    // File changes of handoff steps that committed before the previous daemon stopped.
    applyFileOps(options.store);
    // Connector environments belong to attempts and probes; none survives a daemon stop.
    await removeLeftoverConnectors(options.store.dataDir, options.connectorDriver, line => console.warn(line));
    const service = new RunService(options);
    service.dispatchPaused = pauseDispatch;
    await recoverRestores(options.store);
    service.turnRecords.removeLeft();
    service.recoverEnvironments();
    service.goals.install();
    service.goals.recoverFiles();
    for (const id of pendingWork(options.store, noticePrefix)) options.store.afterCommit(() => service.deliverNotice(noticePrefix + id));
    for (const runId of pendingWork(options.store, publishPrefix)) options.store.afterCommit(() => service.publishPending(runId));
    await service.finishPendingEnds();
    await service.recover();
    await service.finishPendingEnds();
    service.recovering = false;
    // Each check registers its own deletion before the queue opens. Slow drivers and
    // retries on one conversation must not hold up the rest of the startup scan.
    for (const id of service.environmentIds()) service.checkIdleEnvironment(id);
    for (const runId of pendingWork(options.store, pumpPrefix)) options.store.afterCommit(() => service.resumeAfterEnd(runId));
    for (const id of conversationsWithQueue(service.store)) service.startNextInput(id);
    service.scheduleRetries();
    service.goals.restore();
    service.reminders.scheduleAll();
    service.pump();
    return service;
  }

  // ── Notifications and texts ────────────────────────────────────────────

  private deliverNotice(key: string): void {
    this.store.transaction(() => {
      const row = this.store.db.prepare('SELECT value FROM settings WHERE key=?').get(key)!;
      this.notifications.notify(JSON.parse(String(row.value)) as NotificationRequest);
      finishWork(this.store, key);
    });
  }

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
    this.store.transaction(() => {
      markReminded(this.store, item, 'reminded_at');
      this.notifyWait(item);
    });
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
    if (this.halted || !this.useSyncedLanguage()) return;
    this.store.afterCommit(() => this.resumeSyncedRuns());
  }

  private resumeSyncedRuns(): void {
    this.store.transaction(() => {
      this.notifications.deliverHeld(['done', 'failed', 'goalStopped', 'retrying'], ({ kind, conversationId }, objective) =>
        this.endText(kind, conversationId, objective));
    });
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
    this.store.afterCommit(() => {
      for (const listener of this.listeners) {
        this.store.afterCommit(() => { if (this.listeners.has(listener)) listener(); }, 'event');
      }
    });
  }

  // ── Records ────────────────────────────────────────────────────────────

  run(runId: string): RunRow {
    const row = this.store.db.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as unknown as RunRow | undefined;
    if (!row) throw new Error(`Run ${runId} does not exist`);
    return row;
  }

  /** The conversation's run that is queued, running or waiting. */
  activeRun(conversationId: string): RunRow | undefined {
    return activeConversationRun(this.store, conversationId);
  }

  /** True while a worker of `conversationId` has not exited and released its environment. */
  hasLiveAttempt(conversationId: string): boolean {
    for (const attempt of this.attempts.values()) {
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
      if (!parsed.success) throw new RetryableRpcFailure(RpcErrorCode.noModelConfigured, 'No model is configured on the computer');
      model = JSON.stringify(parsed.data);
    }
    return { permissionMode, model };
  }

  /** A conversation a computer gave back to the cloud has no run settings: before a run is made for it, it takes those a new task gets. */
  completeRunSettings(conversationId: string): void {
    const row = this.store.db.prepare('SELECT permission_mode, model FROM conversations WHERE id = ?').get(conversationId)!;
    const needs = { permissionMode: row.permission_mode === null, model: row.model === null };
    if (!needs.permissionMode && !needs.model) return;
    const defaults = this.defaultRunSettings(needs);
    this.store.db.prepare('UPDATE conversations SET permission_mode=COALESCE(permission_mode,?),model=COALESCE(model,?) WHERE id=?')
      .run(defaults?.permissionMode ?? null, defaults?.model ?? null, conversationId);
  }

  private readQueuedStart(run: RunRow): StartFile | undefined {
    const start = openStartFile(this.store, run.conversation_id, run.id);
    if (!(start instanceof Error)) return start;
    this.end(run.id, 'error', { error: `The run could not start: ${start.message}` });
  }

  /** The open inputs of a conversation without those a worker was given. A run that was stopped keeps its own until they are saved. */
  private waitingInputs(id: string): InputRow[] {
    return openInputs(this.store, id).filter(row => row.state !== 'running');
  }

  /** The person's messages the conversation has not saved: what a stop gives back, or what a move takes along. */
  private unsavedInputs(id: string, stopping: boolean): InputRow[] {
    const rows = openInputs(this.store, id).filter(row => !row.hidden);
    if (rows.every(isPending)) return rows;
    const saved = this.savedInputIds(id);
    return rows.filter(row => {
      if (isPending(row)) return true;
      if (isSaved(row, saved) || !isMessage(row)) return false;
      // A worker was given it: a stop keeps it in the conversation, a move takes it along for the person to confirm.
      return row.state !== 'running' || !stopping;
    });
  }

  transferableInputs(id: string): HandoffInput[] {
    const held = holdOf(this.store, id) !== 'none';
    return this.unsavedInputs(id, false).map(row => {
      const mayHaveRun = row.fact === 'mayHaveRun';
      return { id: row.message_id, text: inputText(row), timestamp: inputBody(row).timestamp, ...(mayHaveRun && { mayHaveRun }),
        ...((held || mayHaveRun || row.state === 'waiting') && { paused: true }) };
    });
  }

  /** The messages a move of the conversation takes along. */
  movingInputs(id: string): InputRow[] {
    return movingInputs(this.store, id, this.savedInputIds(id));
  }

  async stopForHandoff(id: string, reserve: () => Promise<boolean>): Promise<boolean> {
    const requestId = activeHandoff(this.store, id)?.id;
    const current = () => !this.halted && requestId && activeHandoff(this.store, id)?.id === requestId;
    if (!current()) return false;
    // A schedule or trigger run that has not started has only its message: it starts in its
    // turn and stops at its first step boundary, so the package carries what it set out to do.
    const working = () => {
      const run = this.activeRun(id);
      // A page waiting for the person is held with its run and keeps its worker, once every expert is at rest.
      const attempt = run && this.attempts.get(run.id);
      return run?.state === 'running' || (attempt?.parked === true && attempt.expertsWorking === true)
        || (run?.state === 'queued' && attempt !== undefined && !attempt.parked)
        || (run?.state === 'queued' && run.started_at === null && (run.source === 'schedule' || run.source === 'trigger'));
    };
    if (working()) {
      this.handoffBoundaries.set(id, reserve);
      try {
        await new Promise<void>(resolve => {
          const off = this.onChange(() => {
            if (current() && working()) return;
            off();
            resolve();
          });
        });
      } finally {
        if (this.handoffBoundaries.get(id) === reserve) this.handoffBoundaries.delete(id);
      }
    }
    if (!current() || !await reserve() || !current()) {
      if (!this.halted) this.pump();
      return false;
    }
    const run = this.activeRun(id);
    // A compaction that has not started has nothing to take along.
    if (run?.compaction && run.state === 'queued') this.end(run.id, 'aborted');
    else if (run) {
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
      holdRun(this.store, { runId: run.id, requestId: activeHandoff(this.store, run.conversation_id)!.id,
        state: run.state, approvals: pending('approvals'), questions: pending('questions') }, run.conversation_id);
      cancelPending(this.store, run.id);
      db.prepare("UPDATE runs SET state='stoppedForHandoff' WHERE id=?").run(run.id);
      this.setConversationStatus(run.conversation_id, 'stoppedForHandoff');
      this.stageState(run.id, true);
    });
  }

  private takeHeldRun(id: string): HeldRun | undefined {
    const row = this.store.db.prepare('DELETE FROM settings WHERE key=? RETURNING value').get(heldRunKey(id));
    return row && JSON.parse(String(row.value)) as HeldRun;
  }

  restoreHandoffRun(id: string): void {
    const held = restoreHeldRun(this.store, id);
    if (!held) return;
    const restored = this.run(held.runId);
    if (restored.state === 'queued' && this.shouldStop(restored)) return this.end(restored.id, 'aborted');
    // The held approvals were hidden from restart recovery. Never offer a page that no worker owns.
    if (held.state === 'waiting' && this.lostBrowserPage(held.runId, pendingItems(this.store, held.runId))) return;
    // A server that started again during the move knows of no wait of the message it offered.
    this.store.afterCommit(failed => { if (!failed) this.scheduleRetries(); });
    this.publishAfterCommit(held.runId);
    this.store.afterCommit(() => {
      const run = this.run(held.runId);
      if (run.state !== 'queued' && run.state !== 'waiting') return;
      for (const item of pendingItems(this.store, held.runId)) this.reminders.schedule(item);
    });
  }

  private lostBrowserPage(runId: string, items: PendingItem[]): boolean {
    const attempt = this.attempts.get(runId);
    if (attempt?.browserWait && attempt.worker?.running()) return false;
    return items.some(({ kind }) => kind === 'login' || kind === 'verification' || kind === 'payment');
  }

  completeHandoffRun(id: string, afterReply: (work: () => void) => void): void {
    const held = this.takeHeldRun(id);
    if (!held) return;
    this.end(held.runId, 'stoppedForHandoff', { afterReply });
  }

  cancelHandoff(id: string): void {
    this.startNextInput(id);
    this.store.afterCommit(() => {
      const run = this.activeRun(id);
      // closeMove has registered all file changes before this callback. A failed change
      // leaves the waiting run for startup recovery, which finishes the files first.
      if (run?.state === 'waiting' && this.lostBrowserPage(run.id, pendingItems(this.store, run.id))) {
        requireFinishedFileOps(this.store, id);
        this.track(this.recoverRun({ ...run, lost_page: 1 }));
      }
      const attempt = run && this.attempts.get(run.id);
      if (!run?.stop_at_step_boundary && attempt?.started && attempt.worker?.running()) {
        this.track(attempt.worker.request('worker.cancelStopAtStepBoundary', { runId: attempt.runId }).then(() => {}));
      }
      this.goals.resumeArmedGoal(id);
      this.checkIdleEnvironment(id);
      this.pump();
      this.changed();
    });
  }

  pendingHandoffInputs(id: string): HandoffInput[] {
    return openInputs(this.store, id).filter(row => !row.hidden && isPending(row)).map(row => ({
      id: row.message_id, text: inputText(row), timestamp: inputBody(row).timestamp, ...(row.fact === 'mayHaveRun' && { mayHaveRun: true }),
    }));
  }

  private savedInputIds(id: string) {
    return savedInputIds(this.store, id);
  }

  /** The outcome in the marker the compaction `run` saved, when it had come that far. */
  private compactionWritten(run: RunRow): 'done' | 'failed' | undefined {
    const last = savedMessages(this.store, run.conversation_id).at(-1);
    if (run.started_at === null || !last || !isCompactBoundary(last) || last.compactBoundary!.source !== 'manual' || last.timestamp < run.started_at) return undefined;
    return last.compactBoundary!.status === 'failed' ? 'failed' : 'done';
  }

  queuedInputs(id: string) {
    return queuedInputsFor(this.store, id);
  }

  /**
   * Puts a message behind the run and the messages the conversation has. False when it has none, so the
   * message starts a run. `prepare` readies a conversation without a run for the one that may start now.
   */
  queueFollowUp(id: string, input: FollowUp, steer: boolean, prepare?: () => void): boolean {
    return this.store.transaction(() => {
      this.requireCloudConversation(id);
      const run = this.activeRun(id);
      if (!run && !this.waitingInputs(id).length) return false;
      if (cloudFolderDeleted(this.store, id)) throw new RpcFailure(RpcErrorCode.notFound, 'Cloud folder not found');
      if (!run) {
        if (activeHandoff(this.store, id)) throw new RetryableRpcFailure(RpcErrorCode.alreadyHandled, 'This conversation is moving');
        prepare?.();
      }
      const steered = run && steer && run.state !== 'queued' && !run.compaction && (run.source === 'user' || run.source === 'handoff');
      addInput(this.store, id, {
        messageId: input.id, source: 'user', hidden: false, content: input.content ?? input.text, text: input.text, timestamp: input.timestamp,
        attachments: input.attachments, ...(steered && { steerRunId: run.id }),
        goalId: input.goalId, origin: input.origin, seenFact: input.seenFact, broughtBy: input.broughtBy,
      });
      holdAfter(this.store, id, 'send');
      if (run) this.stageState(run.id);
      else if (!this.startNextInput(id)) this.stageLastState(id);
      return true;
    });
  }

  changeInput(id: string, inputId: string, action: 'defer' | 'cancel'): void {
    this.store.transaction(() => {
      this.requireCloudConversation(id);
      const row = findInput(this.store, id, inputId);
      if (!row || row.hidden || !isPending(row)) return;
      const held = holdOf(this.store, id) !== 'none';
      if (action === 'defer') deferInput(this.store, row);
      else {
        endInput(this.store, row);
        holdAfter(this.store, id, 'drop');
      }
      this.inputsChanged(id, held);
    });
  }

  /** The conversation's open messages changed, `held` before that: the next one starts when it may, and the computers learn of the rest. */
  inputsChanged(id: string, held = false): void {
    // A hidden continuation cannot resume a queue the user has cancelled.
    if (held && openInputs(this.store, id).every(item => item.hidden && isPending(item))) endInputs(this.store, id);
    const active = this.activeRun(id);
    if (active) this.stageState(active.id);
    else if (!this.startNextInput(id)) {
      this.store.afterCommit(() => this.checkIdleEnvironment(id));
      this.stageLastState(id);
    }
  }

  /**
   * Takes a message away that no worker was given, together with the run that was to start it. A
   * goal the message set waits for the person; any other goal goes on as if the message never came.
   */
  withdrawInput(id: string, row: InputRow): void {
    this.store.transaction(() => {
      const held = holdOf(this.store, id) !== 'none';
      const run = this.activeRun(id);
      if (row.state === 'preparing' && row.message_id !== run?.input_id) {
        throw new RetryableRpcFailure(RpcErrorCode.conversationBusy, 'The run is taking this message');
      }
      endInput(this.store, row);
      if (row.goal_id !== null && row.source === 'user') this.goals.pauseGoal(id, row.goal_id, () => {});
      if (run?.input_id === row.message_id) this.stopRun(run.id);
      holdAfter(this.store, id, 'drop');
      this.inputsChanged(id, held);
    });
  }

  /**
   * The person sends a message that waits for them: it goes to the end of the queue. One that may
   * have run goes as the new message `resent.messageId`.
   */
  sendWaiting(id: string, row: InputRow, resent?: { messageId: string; broughtBy: BroughtBy }): void {
    this.store.transaction(() => {
      if (resent) {
        resendInput(this.store, row, resent.messageId, { broughtBy: resent.broughtBy });
        resendImageEdit(this.store, id, row.message_id, resent.messageId);
      } else sendInput(this.store, row);
      this.completeRunSettings(id);
      holdAfter(this.store, id, 'send');
      this.inputsChanged(id);
    });
  }

  /** The run the conversation works on, one held for its move to a computer included. */
  currentRun(id: string): RunRow | undefined {
    const held = this.store.db.prepare("SELECT json_extract(value,'$.runId') AS id FROM settings WHERE key=?").get(heldRunKey(id));
    return this.activeRun(id) ?? (held && this.run(String(held.id)));
  }

  /**
   * Ends the conversation's unfinished move to a computer, which learns why (`endedBy`) and by
   * which device. True when it had one: `cancelHandoff` then lets its work go on.
   */
  endMove(id: string, end: MoveCause): boolean {
    return this.store.transaction(() => {
      if (!activeHandoff(this.store, id)) return false;
      const ended = closeMove(this.store, id, { move: 'superseded', ...end }, () => this.restoreHandoffRun(id))!;
      this.store.afterCommit(() => {
        this.options.events().publishEvent('handoff.pendingChanged', id, ended);
        this.changed();
      });
      return true;
    });
  }

  /** Ends the moves whose package no computer has taken for a day. Their conversations go on here. */
  expireMoves(): void {
    for (const id of expiredMoves(this.store)) {
      this.store.transaction(() => {
        if (this.endMove(id, { endedBy: 'expired' })) this.cancelHandoff(id);
      });
    }
  }

  /**
   * Stops the run of the message `seen`, or with null what the conversation does without one: the
   * goal between its rounds. False, and nothing changes, when it works on something else by now.
   * The messages that wait stay in their places, and one whose run is still getting ready goes back
   * to its own; the conversation starts nothing until the person continues it.
   */
  stopWork(id: string, seen: string | null, by?: string): { stopped: boolean } {
    return this.store.transaction(() => {
      const run = this.currentRun(id);
      if ((run?.input_id ?? null) !== seen || (!run && activeHandoff(this.store, id))) return { stopped: false };
      this.endMove(id, { endedBy: 'stopped', by });
      const activation = this.goals.activations.get(id);
      if (activation?.armed) this.goals.pauseGoal(id, activation.goalId, () => {});
      for (const row of openInputs(this.store, id)) if (row.source === 'goal' && row.hidden && isPending(row)) endInput(this.store, row);
      // The end of the move brings back a run it held.
      const active = this.activeRun(id);
      if (active && !active.stop_at_step_boundary) this.stopRun(active.id);
      holdAfter(this.store, id, 'stop');
      this.inputsChanged(id);
      return { stopped: run !== undefined };
    });
  }

  /** Ends the wait of a message whose run could not start, when it is the wait `attempt`. */
  retryMessageNow(id: string, messageId: string, attempt: number): boolean {
    return this.store.transaction(() => {
      const row = findInput(this.store, id, messageId);
      if (row?.state !== 'queued' || row.run_id === null || row.prep_retry_at === null || row.prep_attempt !== attempt
        || activeHandoff(this.store, id)) return false;
      const { run_id: runId } = row;
      endRetryWait(this.store, runId);
      this.stageState(runId, true);
      this.store.afterCommit(failed => {
        if (failed) return;
        this.forgetRetry(id);
        this.pump();
      });
      return true;
    });
  }

  /** The queue of a conversation without a run reaches the computers with the state of its last run. */
  private stageLastState(id: string): void {
    const last = this.store.db.prepare('SELECT id FROM runs WHERE conversation_id=? ORDER BY rowid DESC LIMIT 1').get(id);
    if (last) this.stageState(String(last.id));
  }

  resumeInputs(id: string, request: HandoffInput[] | { inputIds: string[] }): void {
    this.store.transaction(() => {
      this.requireCloudConversation(id);
      const rows = this.waitingInputs(id);
      const visible = rows.filter(row => !row.hidden);
      const restoring = Array.isArray(request);
      const ids = restoring ? request.map(item => item.id) : request.inputIds;
      const saved = this.savedInputIds(id);
      const held = holdOf(this.store, id) !== 'none';
      if (this.activeRun(id) || !ids.length || new Set(ids).size !== ids.length
        || ids.some(key => saved.has(key) || saved.has(`steer-${key}`))
        || (restoring ? rows.length !== 0 || ids.some(key => findInput(this.store, id, key)?.fact === 'finished')
          : visible.length !== ids.length
            || visible.some((row, i) => !(held || row.state === 'waiting') || !isPending(row) || row.message_id !== ids[i]))) {
        throw new RpcFailure(RpcErrorCode.invalidParams, 'Cannot resume this queue');
      }
      if (restoring) {
        for (const { id: messageId, text, timestamp, mayHaveRun } of request) {
          addInput(this.store, id, { messageId, source: 'user', hidden: false, content: text, timestamp, mayHaveRun });
        }
      }
      for (const row of openInputs(this.store, id)) {
        if (row.state !== 'waiting' || row.fact !== 'mayHaveRun') continue;
        const messageId = randomUUID();
        resendInput(this.store, row, messageId);
        resendImageEdit(this.store, id, row.message_id, messageId);
      }
      continueQueue(this.store, id);
      holdAfter(this.store, id, 'continue');
      this.startNextInput(id);
    });
  }

  /** Ends the messages the conversation has here, for one that is deleted or that a computer takes back. */
  private endInputs(id: string): void {
    this.store.transaction(() => {
      endInputs(this.store, id);
      this.store.afterCommit(() => this.checkIdleEnvironment(id));
    });
  }

  /** The messages the conversation has here went with it to a computer. A goal whose message is among them waits for the person there. */
  handInputs(id: string, deviceId: string, handoffId: string): void {
    this.store.transaction(() => {
      for (const { goal_id: goalId } of handInputs(this.store, id, deviceId, handoffId, this.savedInputIds(id))) {
        if (goalId !== null) this.goals.pauseGoal(id, goalId, () => {});
      }
      this.store.afterCommit(() => this.checkIdleEnvironment(id));
    });
  }

  /** Takes the messages a conversation came with, and goes on with its work after them. */
  queueHandoffInputs(id: string, inputs: HandoffInput[], continuation: string, broughtBy?: BroughtBy): void {
    this.store.transaction(() => {
      for (const { id: messageId, text, timestamp, mayHaveRun } of inputs) {
        if (findInput(this.store, id, messageId)?.fact === 'finished') continue;
        addInput(this.store, id, { messageId, source: 'user', hidden: false, content: text, timestamp, mayHaveRun, broughtBy });
      }
      addInput(this.store, id, { messageId: randomUUID(), source: 'handoff', hidden: true, content: continuation, timestamp: this.store.now(), broughtBy });
      if (inputs.some(input => input.paused && !input.mayHaveRun)) holdAfter(this.store, id, 'pausedHere');
      holdAfter(this.store, id, 'toCloud');
      this.startNextInput(id);
    });
  }

  /**
   * Takes the messages `inputs` a computer gives back with the conversation, whose files hold the
   * messages `saved`. The work goes on for a turn that has not ended (`continuation`), a message in
   * the queue or an armed goal, and for nothing else. A goal whose message waits, or was taken out
   * of the conversation there, waits for the person.
   */
  bringInputs(id: string, inputs: readonly BroughtInput[], { hold, saved, continuation }: { hold: Hold; saved: ReadonlySet<string>; continuation?: string },
    broughtBy: BroughtBy): void {
    this.store.transaction(() => {
      const kept = new Set(inputs.map(({ record }) => record.messageId));
      const goals = new Set(endReturned(this.store, id, broughtBy.deviceId, kept, saved).map(row => row.goal_id));
      if (continuation !== undefined) {
        addInput(this.store, id, { messageId: randomUUID(), source: 'handoff', hidden: true, content: continuation, timestamp: this.store.now(), broughtBy });
      }
      for (const input of inputs) {
        const { messageId, goalId } = input.record;
        bringInput(this.store, id, input, broughtBy);
        const row = findInput(this.store, id, messageId)!;
        if (row.fact === 'finished' || isSaved(row, saved)) endInput(this.store, row, true);
        else if (input.waits) goals.add(goalId ?? null);
      }
      for (const goalId of goals) if (goalId !== null) this.goals.pauseGoal(id, goalId, () => {});
      if (hold === 'user') holdAfter(this.store, id, 'pausedHere');
      holdAfter(this.store, id, 'toCloud');
      if (this.startNextInput(id)) return;
      this.setConversationStatus(id, 'finished');
      this.stageLastState(id);
      this.store.afterCommit(failed => { if (!failed) this.goals.resumeArmedGoal(id); });
    });
  }

  /**
   * The device is being removed, and had a part in the conversation: it held it, had asked for its
   * move, or was given messages it never confirmed. Its move ends, those messages come back, and
   * nothing starts here until the person continues the conversation.
   */
  leaveDevice(id: string, deviceId: string): void {
    this.store.transaction(() => {
      if (activeHandoff(this.store, id)?.deviceId === deviceId) {
        closeMove(this.store, id, { move: 'superseded' }, () => this.restoreHandoffRun(id), { recorded: false });
      }
      returnUnconfirmed(this.store, id, deviceId);
      const activation = this.goals.activations.get(id);
      if (activation?.armed) this.goals.pauseGoal(id, activation.goalId, () => {});
      const run = this.activeRun(id);
      if (run && !run.stop_at_step_boundary) this.stopRun(run.id);
      holdQueue(this.store, id);
      holdAfter(this.store, id, 'stop');
      appendEvent(this.store, id, 'device.removed', { deviceId });
      if (this.store.db.prepare("SELECT 1 FROM conversations WHERE id=? AND location='cloud'").get(id)) this.inputsChanged(id);
      // The list says that nobody writes the conversation now.
      else this.listChanged(id, deviceId);
    });
  }

  /** What the list says of a conversation on the computer `deviceId` changed: the computers read it again. */
  listChanged(id: string, deviceId: string): void {
    const mirror = this.store.db.prepare('SELECT received_lines FROM conversation_mirrors WHERE conversation_id=? AND device_id=?').get(id, deviceId);
    this.options.events().publishEvent('conversation.mirrorChanged', id, { conversationId: id, receivedLines: Number(mirror?.received_lines ?? 0) });
  }

  /** The message file of a conversation gets `line`, as it is written there, at `fromLine`: whoever shows it reads it again. */
  lineAdded(id: string, fromLine: number, line: string): void {
    this.options.events().publishEvent('conversation.lines', id, { conversationId: id, fromLine, lines: [JSON.parse(line)] });
  }

  private startNextInput(id: string): boolean {
    return this.store.transaction(() => {
      if (this.halted || ending(this.store, id) || activeHandoff(this.store, id) || this.activeRun(id)) return false;
      const next = nextInput(this.store, id);
      if (!next) return false;
      const row = this.store.db.prepare("SELECT origin_device_id FROM conversations WHERE id=? AND location='cloud' AND deleted_at IS NULL").get(id);
      if (!row) return false;
      this.enqueue({ conversationId: id, source: 'handoff', message: inputText(next), hidden: next.hidden === 1, queued: next,
        createdByDeviceId: inputSender(next)?.deviceId ?? (typeof row.origin_device_id === 'string' ? row.origin_device_id : null) });
      return true;
    });
  }

  /** A conversation on a computer keeps the status and time its mirror gives it, after a run that stops late as well. */
  private setConversationStatus(conversationId: string, status: RunState): void {
    this.store.db.prepare("UPDATE conversations SET status = ?, updated_at = ? WHERE id = ? AND location = 'cloud'").run(status, this.store.now(), conversationId);
  }

  /** The state event and removal of its registration commit together. */
  private stageState(runId: string, updateQueue = false): void {
    recordWork(this.store, publishPrefix + runId, updateQueue);
    this.publishAfterCommit(runId);
  }

  private publishAfterCommit(runId: string): void {
    this.store.afterCommit(failed => {
      if (!failed) this.publishPending(runId);
    });
  }

  private publishPending(runId: string): void {
    this.store.transaction(() => {
      const key = publishPrefix + runId;
      const row = this.store.db.prepare('SELECT value FROM settings WHERE key=?').get(key);
      if (!row) return;
      const run = this.run(runId);
      if (ending(this.store, run.conversation_id)) return;
      if (this.recovering && run.state === 'queued' && !this.readQueuedStart(run)) return;
      this.publishRunState(run);
      // Holding a run publishes its stop. Only a visible restoration clears that stop.
      if (run.state === 'stoppedForHandoff') recordWork(this.store, heldStopPrefix + runId, true);
      else finishWork(this.store, heldStopPrefix + runId);
      if (row.value === 'true') this.publishQueue();
      finishWork(this.store, key);
    });
  }

  private publishRunState(run: RunRow): void {
    const runId = run.id;
    const queuedInputs = this.queuedInputs(run.conversation_id);
    const queue = { ...(queuedInputs.length && { queuedInputs }), ...(run.compaction && { compaction: run.compaction }) };
    const state = run.state === 'stoppedForHandoff' ? 'stopped' : run.state;
    if (state === 'waiting') {
      this.options.events().publishEvent('run.state', run.conversation_id, {
        conversationId: run.conversation_id, runId, ...activeInput(run), state, ...queue, ...currentWait(this.store, runId),
      });
    } else if (state === 'queued') {
      const position = queuePositions(this.store).find((entry) => entry.runId === runId)!.position;
      this.queuedPositions.set(runId, position);
      this.options.events().publishEvent('run.state', run.conversation_id, { conversationId: run.conversation_id, runId, ...activeInput(run), state, ...queue, queuePosition: position });
    } else {
      const reason = runFailureReason.safeParse(run.error);
      const inputId = state === 'failed' && runInputId(this.store, runId);
      this.options.events().publishEvent('run.state', run.conversation_id, {
        conversationId: run.conversation_id, runId, state, ...queue,
        ...(state === 'running' && activeInput(run)),
        ...(inputId && { inputId }),
        ...(state === 'finished' && readTurnResult(run)),
        ...(state === 'failed' && reason.success ? { reason: reason.data } : {}),
      });
    }
    this.changed();
  }

  /** Tells every queued run whose place changed. */
  private publishQueue(): void {
    const current = queuePositions(this.store);
    const queued = new Set(current.map((entry) => entry.runId));
    for (const runId of this.queuedPositions.keys()) {
      if (!queued.has(runId)) this.queuedPositions.delete(runId);
    }
    for (const entry of current) {
      if (this.queuedPositions.get(entry.runId) === entry.position || ending(this.store, entry.conversationId)
        || this.store.db.prepare('SELECT 1 FROM settings WHERE key=?').get(publishPrefix + entry.runId)) continue;
      this.queuedPositions.set(entry.runId, entry.position);
      const queuedInputs = this.queuedInputs(entry.conversationId);
      const run = this.run(entry.runId);
      this.options.events().publishEvent('run.state', entry.conversationId, { conversationId: entry.conversationId, runId: entry.runId, ...activeInput(run), state: 'queued',
        ...(queuedInputs.length && { queuedInputs }), ...(run.compaction && { compaction: run.compaction }), queuePosition: entry.position });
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
      // A deleted cloud folder may keep its files until a backup ends; no run starts in it.
      if (cloudFolderDeleted(this.store, request.conversationId)) throw new RpcFailure(RpcErrorCode.notFound, 'Cloud folder not found');
      if (activeHandoff(this.store, request.conversationId)) throw new RetryableRpcFailure(RpcErrorCode.alreadyHandled, 'This conversation is moving');
      if (this.activeRun(request.conversationId)
        || (!request.queued && this.waitingInputs(request.conversationId).length)) {
        throw new RetryableRpcFailure(RpcErrorCode.invalidParams, 'The conversation already has a run');
      }
      const deviceTools = this.toolsForConversation(request.conversationId);
      const start: StartFile = request.compaction
        ? { message: request.message, hidden: request.hidden, compaction: request.compaction, deviceTools }
        : this.takeRequested(request, runId, { ...(request.goal && { goal: request.goal }), deviceTools });
      const inputId = request.compaction ? null : request.queued?.message_id ?? request.queuedInput?.id ?? runId;
      const goal = readConversationGoal(this.store, request.conversationId)?.state;
      this.store.db.prepare(`INSERT INTO runs (id, conversation_id, source, state, env_state, created_by_device_id, run_permission_ceiling, catchup,
        goal_id, goal_revision, goal_round_tool_calls, compaction, input_id) VALUES (?, ?, ?, 'queued', 'none', ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          runId, request.conversationId, request.source,
          request.createdByDeviceId ?? null, request.runPermissionCeiling ? JSON.stringify(request.runPermissionCeiling) : null,
          Number(request.catchup === true), goal?.id ?? null, goal?.revision ?? null,
          request.goalRoundBaseline?.toolCalls ?? null, request.compaction ? 'running' : null, inputId);
      enqueue(this.store, runId);
      appendEvent(this.store, request.conversationId, 'input.added', { runId, source: request.source });
      this.setConversationStatus(request.conversationId, 'queued');
      this.store.afterCommit(failed => {
        if (failed) return;
        makeDirectory(dirname(path));
        writeStartFile(path, start);
      }, 'storage');
      this.stageState(runId);
      this.store.afterCommit(failed => {
        if (failed) return;
        const id = request.conversationId;
        if (!this.dispatchPaused && needsEnvironmentCleanup(this.store, id)) this.checkIdleEnvironment(id, true);
        this.pump();
      });
    });
    return runId;
  }

  /** Gives the new run its input, one of the queue or the one the request brings, and returns what the run starts with. */
  private takeRequested(request: EnqueueRequest, runId: string, start: InputStart): StartFile {
    const { conversationId: id, queued } = request;
    const messageId = queued?.message_id ?? request.queuedInput?.id ?? runId;
    if (!queued) {
      addInput(this.store, id, {
        messageId, source: request.source, hidden: request.hidden, content: request.content ?? request.message, text: request.message,
        timestamp: request.queuedInput?.timestamp ?? this.store.now(), attachments: request.attachments,
        goalId: request.goalId ?? request.goal?.goalId, origin: request.origin, seenFact: request.seenFact, broughtBy: request.broughtBy,
      });
      if (request.source === 'user') holdAfter(this.store, id, 'send');
    }
    takeInput(this.store, id, messageId, runId);
    saveInputStart(this.store, findInput(this.store, id, messageId)!, start);
    return startOfInput(findInput(this.store, id, messageId)!, runId);
  }

  /** The settings automations start runs with; `undefined` until a desktop synced them. */
  automationSettings(): Record<string, unknown> | undefined {
    return this.options.settings()?.settings;
  }

  async syncBrowserPermissions(): Promise<void> {
    await Promise.all([...this.attempts.values()].map(attempt => this.deliverPermissions(attempt)));
  }

  /** Saves the model, the permission mode or the team the person picked in a cloud conversation (`tasks.configure`). */
  configure({ conversationId, model, permissionMode, teamId }: {
    conversationId: string; model?: ModelRef; permissionMode?: PermissionMode; teamId?: string | null;
  }): void {
    this.store.transaction(() => {
      this.requireCloudConversation(conversationId);
      const settings = this.options.settings()?.settings;
      if (model && (!settings || getModelUnavailableReason(settings as unknown as SettingsState, model))) {
        throw new RpcFailure(RpcErrorCode.noModelConfigured, 'The server has no such model');
      }
      if (typeof teamId === 'string') requireTeam(this.store, teamId);
      if (teamId !== undefined) this.store.db.prepare('UPDATE conversations SET team_id = ? WHERE id = ?').run(teamId, conversationId);
      const saved = this.store.db.prepare(`UPDATE conversations SET model = COALESCE(?, model), permission_mode = COALESCE(?, permission_mode)
        WHERE id = ? RETURNING model, permission_mode, team_id`).get(model ? JSON.stringify(model) : null, permissionMode ?? null, conversationId)!;
      this.options.events().publishEvent('conversation.settings', conversationId, { conversationId,
        ...(saved.model !== null && { model: JSON.parse(String(saved.model)) as ModelRef }),
        ...(saved.permission_mode !== null && { permissionMode: saved.permission_mode as PermissionMode }),
        ...(saved.team_id !== null && { team: teamLabel(this.store, String(saved.team_id)) }) });
    });
  }

  /** Tells the worker of the conversation its permission mode; resolves once the worker works under it or has stopped. */
  async syncPermissionMode(conversationId: string): Promise<void> {
    await Promise.all([...this.attempts.values()].filter(attempt => attempt.conversationId === conversationId)
      .map(attempt => this.deliverPermissions(attempt)));
  }

  private permissionModeOf(conversationId: string): string | null {
    return this.store.db.prepare('SELECT permission_mode FROM conversations WHERE id = ?').get(conversationId)!.permission_mode as string | null;
  }

  private async deliverPermissions(attempt: Attempt): Promise<void> {
    if (!attempt.worker?.running() || attempt.settled || attempt.settingsRevision === undefined) return;
    const config = this.options.settings()?.settings.browserPermissionConfigV2 ?? null;
    const mode = this.permissionModeOf(attempt.conversationId)!;
    const changes = {
      ...(!isDeepStrictEqual(config, attempt.browserPermissions) && { browserPermissionConfigV2: config }),
      ...(mode !== attempt.permissionMode && { permissionMode: mode }),
    };
    if (Object.keys(changes).length) {
      attempt.browserPermissions = config;
      attempt.permissionMode = mode;
      attempt.settingsUpdate = attempt.worker.request('worker.settings', { revision: ++attempt.settingsRevision, settings: changes });
    }
    // The settings are saved whatever a worker answers. A worker that did not take the new
    // permissions is stopped, and its run continues on a new worker from its saved state.
    const [delivered] = await Promise.allSettled([attempt.settingsUpdate]);
    if (delivered.status === 'rejected' && attempt.worker.running()) {
      attempt.permissionsRefused = true;
      await attempt.worker.kill();
    }
  }

  scheduledPermissionCeiling() {
    return buildScheduledRunPermissionCeiling([
      ...Object.entries(cloudToolPlacement).flatMap(([name, place]) => place === 'cloud' ? [name] : []),
      ...this.options.deviceTools().map(tool => tool.name),
    ]);
  }

  /** A waiting run whose waits are all answered goes back into the queue and resumes. */
  private requeue(runId: string): void {
    this.store.transaction(() => {
      const run = this.run(runId);
      if (run.state !== 'waiting' || pendingItems(this.store, runId).length > 0) return;
      this.queueContinuation(run);
    });
  }

  /** Called inside the transaction that has just re-read the run. */
  private queueContinuation(run: RunRow): void {
    if (this.shouldStop(run)) return this.end(run.id, 'aborted');
    this.backToQueue(run);
    returnPrepared(this.store, run.id);
    this.stageState(run.id);
    this.store.afterCommit(failed => { if (!failed) this.pump(); });
  }

  private backToQueue(run: RunRow, place?: QueuePlace): void {
    this.store.db.prepare("UPDATE runs SET state = 'queued', waiting_for = NULL WHERE id = ?").run(run.id);
    enqueue(this.store, run.id, place);
    appendEvent(this.store, run.conversation_id, 'input.requeued', { runId: run.id });
    this.setConversationStatus(run.conversation_id, 'queued');
  }

  /** The conversation moves before a worker had the input of the run: the move takes the message along as one that never ran. */
  private givesWay(run: RunRow): boolean {
    if (!activeHandoff(this.store, run.conversation_id) || run.source === 'schedule' || run.source === 'trigger') return false;
    const input = inputOfRun(this.store, run.id);
    return input !== undefined && input.state !== 'running' && !this.shouldStop(run);
  }

  // ── Preparing again ────────────────────────────────────────────────────

  /**
   * The run could not start for a reason that passes. It takes its place in the queue again and its
   * conversation starts nothing until the next time. False when the run has to end: its last time is
   * used up, it was stopped, or a worker has its input already. A goal has a wait of its own between rounds.
   */
  private prepareLater(attempt: Attempt, reason: string): boolean {
    return this.store.transaction(() => {
      const run = this.run(attempt.runId);
      const row = inputOfRun(this.store, run.id);
      if (!row || row.source === 'goal' || (row.state !== 'preparing' && row.state !== 'queued')
        || run.environment_loss || this.shouldStop(run) || !retryInput(this.store, row, reason)) return false;
      this.goals.workerEnded(run.conversation_id);
      if (run.state === 'running') this.backToQueue(run, attempt.place);
      this.stageState(run.id, true);
      this.store.afterCommit(failed => {
        if (failed) return;
        this.scheduleRetries();
        this.pump();
        // A move back waits for the run to leave its slot.
        this.changed();
      });
      return true;
    });
  }

  private scheduleRetries(): void {
    for (const { runId, conversationId, at } of retryWaits(this.store)) {
      if (this.retries.has(conversationId)) continue;
      this.retries.set(conversationId, setTimeout(() => {
        this.retries.delete(conversationId);
        this.store.detached(() => this.store.transaction(() => {
          endRetryWait(this.store, runId);
          this.pump();
        }));
      }, Math.max(0, at - this.store.now())));
    }
  }

  private forgetRetry(conversationId: string): void {
    clearTimeout(this.retries.get(conversationId));
    this.retries.delete(conversationId);
  }

  private shouldStop(run: RunRow): boolean {
    return !this.goals.mayStart(run.conversation_id, run.source === 'goal' ? startedUnder(run) : null, Boolean(run.stop_at_step_boundary));
  }

  private slots(): number {
    return slotCount(this.store, this.options.cpus, this.options.totalMemoryBytes);
  }

  /** Only a worker that is executing holds a slot. A page waiting for the person holds none. */
  private busySlots(): number {
    return [...this.attempts.values()].filter(attempt => !attempt.exiting && !attempt.parked).length + this.extraEnvironments;
  }

  private freeSlots(): number {
    if (this.halted || this.dispatchPaused) return 0;
    return Math.max(0, this.slots() - this.busySlots());
  }

  /** The workers that hold a page for the person. */
  private waitingPages(): Attempt[] {
    return [...this.attempts.values()].filter(attempt => attempt.parked && !attempt.exiting && !attempt.stopRequested);
  }

  /** The queued run of a waiting page stays available: its own worker continues it. */
  private unavailableConversations(): ReadonlySet<string> {
    const pages = new Set(this.waitingPages());
    return new Set([...this.inspecting, ...this.retries.keys(), ...Array.from(this.attempts.values())
      .filter(attempt => !pages.has(attempt)).map(attempt => attempt.conversationId)]);
  }

  queuePositionAfterCommit(runId: string): number | undefined {
    const available = this.freeSlots();
    const starting = new Set(nextRuns(this.store, available, !this.options.settings(), runId, this.unavailableConversations()));
    if (starting.has(runId)) return undefined;
    const queued = queuePositions(this.store).filter(entry => !starting.has(entry.runId));
    const position = queued.findIndex(entry => entry.runId === runId);
    if (position < 0) throw new Error(`Run ${runId} is missing from the queue`);
    return position;
  }

  /** Lifecycle failures must reach the process. Event deliveries have their own observer policy. */
  private track(promise: Promise<void>, onFailure?: typeof fatal): void {
    this.work.add(promise);
    promise.then(() => this.work.delete(promise), error => {
      if (this.halted) return;
      this.work.delete(promise);
      if (onFailure) onFailure(error);
      else if (error instanceof StorageFailure) fatal(error);
      else console.error('[runs] Detached run work failed:', error);
    });
  }

  /** A stop releases the slot immediately. Only this conversation waits for its environment. */
  private trackPreparation(id: string, work: Promise<void>): void {
    this.preparing.set(id, work);
    this.track(work.finally(() => {
      if (this.preparing.get(id) !== work) return;
      this.preparing.delete(id);
      // A stop can finish before creation or pause returns.
      if (this.halted) return;
      const active = this.activeRun(id);
      if (!active || needsEnvironmentCleanup(this.store, id)) this.checkIdleEnvironment(id);
      else if (active.state === 'queued') this.pump();
    }), fatal);
  }

  /** Reserve a slot while checking a retained environment without moving its queue entry. */
  private pump(): void {
    if (this.recovering) return;
    this.store.afterCommit(() => {
      this.pumpRequested = true;
      if (!this.measuringPages) this.admitQueued();
    });
  }

  /**
   * Starts queued runs while slots are free. `residentBytes` is a reading of the memory the
   * waiting pages hold; a run that needs one and has none waits for `measurePages`.
   */
  private admitQueued(residentBytes?: number): void {
    this.pumpRequested = false;
    // An environment outside the queue goes before the queued runs, by the same count of slots and of memory.
    for (const request of this.environmentRequests) {
      if (this.freeSlots() > 0) {
        if (this.waitingPages().length && residentBytes === undefined) return this.measurePages();
        if (fitsTaskMemory(this.busySlots(), this.options.totalMemoryBytes, residentBytes ?? 0)) {
          this.environmentRequests.delete(request);
          this.extraEnvironments++;
          request.admit(residentBytes ?? 0);
          continue;
        }
      }
      this.environmentRequests.delete(request);
      request.admit(undefined);
    }
    while (this.freeSlots() > 0) {
      const next = this.store.transaction((): 'taken' | 'measure' | undefined => {
        const synced = this.options.settings();
        const unavailable = this.unavailableConversations();
        const runId = synced ? queueHead(this.store, unavailable) : firstFreshInQueue(this.store, unavailable);
        if (!runId) return;
        const id = this.run(runId).conversation_id;
        const retained = this.readyEnvironment(id);
        if (needsEnvironmentCleanup(this.store, id)) {
          this.store.afterCommit(() => this.checkIdleEnvironment(id, true));
          return 'taken';
        }
        if (!synced) {
          this.refuseUnsynced(runId);
          return 'taken';
        }
        const page = this.attempts.get(runId);
        if (page) {
          this.resumePage(page);
          return 'taken';
        }
        const pages = this.waitingPages();
        if (pages.length && residentBytes === undefined) return 'measure';
        if (fitsTaskMemory(this.busySlots(), this.options.totalMemoryBytes, residentBytes ?? 0)) {
          this.takeSlot(runId, !!retained, residentBytes ?? 0);
          return 'taken';
        }
        // A resident page can finish and release the memory the queue head needs.
        const waiting = queueHead(this.store, unavailable, pages.map(attempt => attempt.runId));
        const resumed = waiting === undefined ? undefined : this.attempts.get(waiting);
        if (!resumed) return;
        this.resumePage(resumed);
        return 'taken';
      });
      if (next === 'measure') return this.measurePages();
      if (!next) return;
    }
  }

  /** `work`, or nothing once the service stops: a stop does not wait for a reading that is still out. */
  private beforeShutdown<T>(work: Promise<T>): Promise<T | undefined> {
    const { signal } = this.shutdown;
    return new Promise((resolve, reject) => {
      const stop = () => resolve(undefined);
      signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted) stop();
      void work.then(resolve, reject).then(() => signal.removeEventListener('abort', stop));
    });
  }

  /** Reads the memory of the waiting pages, then admits queued runs against that reading. */
  private measurePages(): void {
    this.measuringPages = true;
    const reading = Promise.all(this.waitingPages().map(page => page.environment!.handle.memoryCurrent()));
    this.track(this.beforeShutdown(reading).then(resident => {
      this.measuringPages = false;
      if (this.halted || !resident) return;
      // A change of the queue or of the pages during the reading calls for a new one.
      const residentBytes = this.pumpRequested ? undefined : resident.reduce((total, bytes) => total + bytes, 0);
      this.store.detached(() => this.admitQueued(residentBytes));
    }, (error: unknown) => {
      this.measuringPages = false;
      if (this.halted) return;
      if (error instanceof StorageFailure) throw error;
      // The requests for an environment outside the queue that waited for this reading fail with it.
      const outside = this.environmentRequests.size > 0;
      for (const request of this.environmentRequests) request.fail(error);
      this.environmentRequests.clear();
      // The run at the head of the queue ends with the reason. The next ones get a new reading.
      const reason = error instanceof Error ? error.message : String(error);
      this.store.detached(() => {
        this.store.transaction(() => {
          const head = this.options.settings() && queueHead(this.store, this.unavailableConversations());
          if (head && !this.attempts.has(head)) this.end(head, 'error', { error: `The run could not start: ${reason}` });
        });
        // What joined the queue during a reading taken for such a request is admitted now.
        if (outside) this.pump();
      });
    }));
  }

  /** The person is done with the page: its worker continues in the slot. */
  private resumePage(page: Attempt): void {
    const run = this.run(page.runId);
    if (this.shouldStop(run)) return this.end(run.id, 'aborted');
    this.startQueuedRun(run.id, run.conversation_id);
    this.recordStart(run.id, run.conversation_id);
    this.goals.workerStarted(run.conversation_id);
    this.store.afterCommit(() => {
      page.parked = false;
      page.browserWait!.resume();
    });
  }

  /** A run that would start from its message with no synced settings ends as failed and never runs. */
  private refuseUnsynced(runId: string): void {
    this.end(runId, 'error', { error: SETTINGS_NOT_SYNCED });
  }

  // ── Environments ───────────────────────────────────────────────────────

  private forgetEnvironment(conversationId: string): void {
    this.handles.delete(conversationId);
    this.envJobs.delete(conversationId);
  }

  /** A deleted conversation may still have a create or pause in progress after the stop. */
  async detachEnvironment(conversationId: string): Promise<void> {
    await this.preparing.get(conversationId);
    await this.pausedOperations.get(conversationId);
    this.startupChecks.forget(conversationId);
    this.inspecting.delete(conversationId);
    this.environmentCleanup.forget(conversationId);
    this.forgetEnvironment(conversationId);
  }

  private recordEnvironment(id: string, result: Exclude<EnvironmentStatus, 'running'>): void {
    const state = typeof result === 'string' ? result : result.status;
    if (state !== 'paused') this.forgetEnvironment(id);
    this.store.transaction(() => {
      const { db } = this.store;
      if (state === 'missing' || state === 'foreign' || state === 'changed') {
        db.prepare("UPDATE runs SET env_state='none', environment_loss=? WHERE conversation_id=? AND env_state!='none'").run(state, id);
        // Never replace a removal decision that another operation already committed.
        if (state === 'foreign') {
          db.prepare("DELETE FROM task_environments WHERE conversation_id=? AND state='ready'").run(id);
        } else if (typeof result !== 'string') {
          db.prepare(`UPDATE task_environments SET state='deleting', last_status='changed',
            options=json_set(?, '$.limits', json_extract(options,'$.limits'))
            WHERE conversation_id=? AND state='ready'`).run(JSON.stringify(result.recorded), id);
        }
      } else {
        db.prepare("UPDATE runs SET env_state=? WHERE conversation_id=? AND env_state!='none'").run(state, id);
      }
      db.prepare('UPDATE task_environments SET operation=NULL,last_status=? WHERE conversation_id=?').run(state, id);
    });
  }

  private verifyAttemptSkills(attempt: Attempt): void {
    attempt.acquiringEnvironment = false;
    let verified = false;
    try {
      this.options.envDriver.verifySkills(attempt.conversationId, attempt.runId);
      verified = true;
    } finally {
      if (!verified) this.markEnvironmentDeleting(attempt.conversationId, 'run-ended');
    }
  }

  /** A failed transition can still have reached its target. A failed measurement has no target. */
  private async withLiveEnvironment<T>(
    id: string, recorded: RunRow['env_state'],
    operate: (handle: EnvHandle, state: 'running' | 'paused') => Promise<T>,
    attempt?: Attempt,
  ): Promise<T | undefined> {
    const driver = this.options.envDriver;
    const options = this.readyEnvironment(id);
    if (!options) return;
    const expected = environmentParameters(options);
    let state = await driver.status(id, expected);
    if (attempt?.mode === 'resume' && (state === 'paused' || state === 'running' || state === 'reclaimed')) {
      // A lost copy is terminal even if opening the environment would recreate the directory.
      this.verifyAttemptSkills(attempt);
      attempt.acquiringEnvironment = true;
    }
    if (state === 'running' || state === 'paused') {
      const before = state;
      const apply = async (actual: 'running' | 'paused') => {
        // A handle opened while paused may still need its first agent connection.
        const reconnect = !!attempt && actual === 'running' && (recorded !== 'running' || before === 'paused');
        const available = () => (!attempt || this.canAcquire(attempt)) && this.readyEnvironment(id);
        if (!available()) return;
        const handle = await this.handle(id, reconnect);
        if (available()) return operate(handle, actual);
      };
      const [result] = await Promise.allSettled([apply(before)]);
      if (result.status === 'fulfilled') return result.value;
      if (result.reason instanceof StorageFailure) throw result.reason;
      state = await driver.status(id, expected);
      if (state === 'running' || state === 'paused') {
        if (attempt && state === 'running' && state !== before) return apply(state);
        throw result.reason;
      }
    }
    this.recordEnvironment(id, state);
    if (!attempt && typeof state !== 'string') this.checkIdleEnvironment(id);
    const loss = attempt && this.run(attempt.runId).environment_loss;
    if (loss) throw new Error(environmentLossMessage[loss]);
  }

  /** A delete or a new run waits for the last reader before taking over this environment. */
  private async whilePaused<T>(id: string, isPaused: () => boolean, operation: () => Promise<T>): Promise<T | undefined> {
    if (!isPaused()) return;
    const previous = this.pausedOperations.get(id);
    const { promise, resolve } = Promise.withResolvers<void>();
    this.pausedOperations.set(id, promise);
    try {
      if (previous) await previous;
      if (isPaused()) return await operation();
    } finally {
      if (this.pausedOperations.get(id) === promise) this.pausedOperations.delete(id);
      resolve();
    }
  }

  private pausedEnvironments(): PausedEnvironment[] {
    const paused = `FROM runs r JOIN task_environments e ON e.conversation_id=r.conversation_id
      WHERE r.env_state='paused' AND e.state='ready'`;
    const rows = this.store.db.prepare(`SELECT r.id, r.conversation_id, r.ended_at ${paused}`).all() as
      Array<{ id: string; conversation_id: string; ended_at: number }>;
    const current = this.store.db.prepare(`SELECT 1 ${paused} AND r.id=?`);
    return rows.filter(row => !this.preparing.has(row.conversation_id) && !this.inspecting.has(row.conversation_id)).map(row => {
      const id = row.conversation_id;
      const isPaused = () => !this.preparing.has(id) && !!current.get(row.id);
      return {
        conversationId: id, pausedAt: row.ended_at, isPaused,
        memoryCurrent: async () => {
          const bytes = await this.whilePaused(id, isPaused, () =>
            this.withLiveEnvironment(id, 'paused', async handle => isPaused() ? handle.memoryCurrent() : 0));
          return isPaused() ? bytes ?? 0 : 0;
        },
        reclaim: async () => {
          await this.whilePaused(id, isPaused, () => this.quiesceEnvironment(id, { reclaim: isPaused }));
        },
      };
    });
  }

  private async handle(conversationId: string, reconnect: boolean): Promise<EnvHandle> {
    const cached = this.handles.get(conversationId);
    if (cached && !reconnect) return cached;
    const handle = await this.options.envDriver.open(conversationId);
    this.handles.set(conversationId, handle);
    return handle;
  }

  /** A goal may stop between rounds, or a handoff may release the last queued input. */
  checkIdleEnvironment(id: string, beforeStart = false): void {
    if (this.halted || this.recovering || this.inspecting.has(id) || ending(this.store, id)) return;
    this.track(this.removeIdleEnvironment(id, beforeStart), fatal);
  }

  private environmentIds(): string[] {
    return this.store.db.prepare('SELECT conversation_id FROM task_environments ORDER BY conversation_id').all()
      .map(row => String(row.conversation_id));
  }

  private recoverEnvironments(): void {
    const { db } = this.store;
    this.store.transaction(() => {
      // A pre-v11 run without a removal request still needs the driver's ownership check.
      const legacy = db.prepare(`SELECT id, EXISTS(
        SELECT 1 FROM settings WHERE key='run:remove-environment:' || conversations.id
      ) AS removing FROM conversations WHERE id IN (
        SELECT conversation_id FROM runs WHERE env_state!='none'
        UNION SELECT substr(key,length('run:remove-environment:')+1) FROM settings WHERE key GLOB 'run:remove-environment:*'
      ) AND id NOT IN (SELECT conversation_id FROM task_environments)`).all();
      for (const row of legacy) {
        const id = environmentId(String(row.id));
        db.prepare('INSERT INTO task_environments(env_id,conversation_id,options,state) VALUES(?,?,?,?)')
          .run(id, id, JSON.stringify(this.environmentOptions(id)), row.removing ? 'deleting' : 'ready');
      }
      // Keep the legacy flag until removal succeeds so later retries can explain missing parameters.
      db.exec(`DELETE FROM settings WHERE key GLOB 'run:remove-environment:*'
        AND substr(key,length('run:remove-environment:')+1) NOT IN (SELECT conversation_id FROM task_environments)`);
      for (const id of this.environmentIds()) {
        this.discardUnfinishedCreation(id);
        this.readyEnvironment(id);
      }
    });
  }

  private canAcquire(attempt: Attempt): boolean {
    if (!this.currentAttempt(attempt) || attempt.exiting || attempt.stopRequested) return false;
    const run = this.run(attempt.runId);
    return (run.state === 'running' || run.state === 'queued') && !run.stop_at_step_boundary;
  }

  /** Check the owner and parameters on every use, including the return of a create or resume. */
  private readyEnvironment(id: string, acquisition?: Attempt): EnvironmentOptions | undefined {
    const { row, registered, expected } = this.environmentBinding(id);
    const creating = acquisition && row.operation === 'create';
    if (!registered || row.state !== (creating ? 'creating' : 'ready')) return;
    if (row.location !== 'cloud' || row.deleted_at !== null) {
      this.markEnvironmentDeleting(id, 'conversation-revoked');
      return;
    }
    if (!isDeepStrictEqual(environmentParameters(registered), environmentParameters(expected))) {
      this.markEnvironmentDeleting(id, 'binding-changed');
      return;
    }
    if (acquisition && !this.canAcquire(acquisition)) {
      if (creating) this.discardUnfinishedCreation(id);
      return;
    }
    if (acquisition) this.store.db.prepare("UPDATE task_environments SET state='ready',operation=NULL,last_status='running' WHERE conversation_id=?").run(id);
    return registered;
  }

  private discardUnfinishedCreation(id: string): void {
    this.store.db.prepare("UPDATE task_environments SET state='deleting' WHERE conversation_id=? AND state='creating'").run(id);
  }

  private markEnvironmentDeleting(id: string, _reason: 'conversation-revoked' | 'binding-changed' | 'run-ended' | 'restore'): boolean {
    return !!this.store.db.prepare("UPDATE task_environments SET state='deleting' WHERE conversation_id=? AND state!='deleting'").run(id).changes;
  }

  private async removeIdleEnvironment(id: string, beforeStart = false): Promise<void> {
    const idle = () => {
      if (this.halted || this.inspecting.has(id) || this.preparing.has(id) || !this.store.db.prepare('SELECT 1 FROM conversations WHERE id=? AND deleted_at IS NULL').get(id)) return false;
      // Once deletion starts, a later queue entry cannot make this layer reusable.
      const environment = this.store.db.prepare('SELECT state FROM task_environments WHERE conversation_id=?').get(id);
      if (!environment) return false;
      if (environment.state !== 'ready') return this.activeRun(id)?.state !== 'running';
      return !this.activeRun(id) && !activeHandoff(this.store, id)
        && !this.store.db.prepare('SELECT 1 FROM settings WHERE key=?').get(heldRunKey(id))
        && !openInputs(this.store, id).some(usesEnvironment) && !this.goals.activations.get(id)?.armed;
    };
    // Recheck the queue after any pending measurement or reclaim. An ownership
    // change, unlike ordinary idleness, has already committed the deletion.
    const removed = await this.whilePaused(id, idle, () =>
      this.environmentCleanup.run(id, target => {
        if (!needsEnvironmentCleanup(this.store, target)) this.markEnvironmentDeleting(target, 'run-ended');
        return this.destroyEnvironment(target);
      }, beforeStart));
    if (removed && this.activeRun(id)?.state === 'queued') this.pump();
  }

  /** Only execute a committed removal, including a tombstone written by the owner trigger. */
  async destroyEnvironment(id: string, driver = this.options.envDriver): Promise<void> {
    const { db } = this.store;
    const row = db.prepare("SELECT env_id,options FROM task_environments WHERE conversation_id=? AND state='deleting'").get(id);
    if (!row) return;
    await this.quiesceEnvironment(id, { driver });
    const options = taskEnvironmentOptions.parse(JSON.parse(String(row.options)));
    await driver.destroy(environmentId(String(row.env_id)), environmentParameters(options));
    this.forgetEnvironment(id);
    this.store.transaction(() => {
      db.prepare(`UPDATE runs SET env_state='none',
        environment_loss=CASE WHEN env_state!='none' AND state_revision>0 AND state IN ${ACTIVE_STATES}
          THEN 'missing' ELSE environment_loss END WHERE conversation_id=?`).run(id);
      db.prepare("DELETE FROM task_environments WHERE conversation_id=? AND state='deleting'").run(id);
      db.prepare('DELETE FROM settings WHERE key=?').run('run:remove-environment:' + id);
    });
  }

  async disposeRestoreEnvironments(): Promise<void> {
    if (!this.halted || this.work.size) throw new Error('Stop workers before disposing their environments');
    const ids = this.environmentIds();
    this.store.transaction(() => {
      for (const id of ids) this.markEnvironmentDeleting(id, 'restore');
    });
    for (const id of ids) await this.destroyEnvironment(id);
  }

  environmentOptions(conversationId: string): EnvironmentOptions {
    return this.environmentBinding(conversationId).expected;
  }

  private environmentBinding(id: string) {
    // Reclaim releases memory but the waiting run still owns the writable layer.
    // A held run can also resume if the handoff is cancelled.
    const row = this.store.db.prepare(`SELECT c.workspace_kind,c.workspace_id,c.location,c.deleted_at,e.state,e.options,e.operation,
      EXISTS (SELECT 1 FROM runs r WHERE r.conversation_id=c.id AND r.env_state!='none'
        AND (r.state IN ${ACTIVE_STATES} OR r.id=(SELECT json_extract(value,'$.runId') FROM settings WHERE key=?))) AS continuing
      FROM conversations c LEFT JOIN task_environments e ON e.conversation_id=c.id WHERE c.id=?`).get(heldRunKey(id), id) as {
      workspace_kind: Workspace['kind'] | null; workspace_id: string | null; location: string; deleted_at: number | null;
      state: string | null; options: string | null; continuing: number; operation: 'create' | 'recreate' | 'resume' | null;
    };
    const registered = row.options === null ? undefined : taskEnvironmentOptions.parse(JSON.parse(row.options));
    const original = row.state === 'ready' && row.continuing ? registered : undefined;
    const expected: EnvironmentOptions = {
      workspace: { kind: row.workspace_kind ?? 'empty', id: row.workspace_id ?? id },
      imageVersion: original?.imageVersion ?? this.options.imageVersion, imageKind: 'task',
      limits: original?.limits ?? environmentLimits(this.options.totalMemoryBytes),
    };
    return { row, registered, expected };
  }

  /** The conversation's environment, running, and recorded on this run. */
  private async environment(attempt: Attempt, projectKey?: string): Promise<AttemptEnvironment | { discard: EnvHandle } | undefined> {
    const { conversationId, runId } = attempt;
    rejectReservedConversationId(conversationId);
    const { db } = this.store;
    const binding = this.readyEnvironment(conversationId);
    if (needsEnvironmentCleanup(this.store, conversationId)) return;
    const run = this.run(runId);
    if (run.environment_loss) throw new Error(environmentLossMessage[run.environment_loss]);
    if (attempt.mode === 'resume' && !binding) throw new Error('Saved skills environment is missing');
    let refreshed = false;
    const refresh = async (handle: EnvHandle) => {
      if (attempt.mode === 'resume') return;
      attempt.acquiringEnvironment = false;
      const copy = (deviceSkills?: string[]) => handle.refreshSkills({
        dataDir: this.store.dataDir, resourceDir: this.options.resourceDir, runId, projectKey, deviceSkills,
      });
      const { deviceSkills } = this.options;
      await (deviceSkills ? deviceSkills.reading(computerOfRun(this.store, runId), copy) : copy());
      refreshed = true;
      attempt.acquiringEnvironment = true;
    };
    let handle: EnvHandle | undefined;
    if (binding) {
      let resuming: EnvHandle | undefined;
      handle = await this.withLiveEnvironment(conversationId, run.env_state, async (current, state) => {
        if (!refreshed) await refresh(current);
        // A lost resume reply can bring us back here with background jobs already running.
        if (state === 'paused') {
          if (!this.canAcquire(attempt) || needsEnvironmentCleanup(this.store, conversationId)) return;
          db.prepare("UPDATE task_environments SET operation='resume' WHERE conversation_id=?").run(conversationId);
          resuming = current;
          await current.resume();
        }
        return current;
      }, attempt);
      // Resume can take effect even if its reply is lost and revocation prevents reconnecting.
      if (!handle && resuming && (!this.canAcquire(attempt) || needsEnvironmentCleanup(this.store, conversationId))) {
        return { discard: resuming };
      }
    }
    if (!handle) {
      if (!this.canAcquire(attempt) || needsEnvironmentCleanup(this.store, conversationId)) return;
      // A reclaimed environment is created again over the writable layer it kept.
      const options = binding ? this.readyEnvironment(conversationId) : this.environmentOptions(conversationId);
      if (!options) return;
      if (!binding) db.prepare("INSERT INTO task_environments(env_id,conversation_id,options,state,operation) VALUES(?,?,?,'creating','create')")
        .run(environmentId(conversationId), conversationId, JSON.stringify(options));
      else {
        options.limits = environmentLimits(this.options.totalMemoryBytes);
        db.prepare("UPDATE task_environments SET operation='recreate',options=json_set(options,'$.limits',json(?)) WHERE conversation_id=?")
          .run(JSON.stringify(options.limits), conversationId);
      }
      let prepared = false;
      try {
        const existing = binding && db.prepare('SELECT last_status FROM task_environments WHERE conversation_id=?')
          .get(conversationId)?.last_status === 'reclaimed';
        handle = await this.options.envDriver.create(conversationId, existing ? { ...options, layer: 'existing' } : options);
        this.envJobs.delete(conversationId);
        // Both a new environment and a restarted layer have only envd until we dispatch work.
        await refresh(handle);
        prepared = true;
      } finally {
        if (!prepared && !binding) this.discardUnfinishedCreation(conversationId);
      }
    }
    return this.store.transaction(() => {
      const options = this.readyEnvironment(conversationId, attempt);
      if (!options) return { discard: handle };
      db.prepare("UPDATE runs SET env_state = 'none' WHERE conversation_id = ? AND id != ?").run(conversationId, runId);
      db.prepare("UPDATE runs SET env_state = 'running' WHERE id = ?").run(runId);
      this.handles.set(conversationId, handle);
      return { handle, options };
    });
  }

  /** The registered binding survives revocation and a lost create or resume reply. */
  private async quiesceEnvironment(id: string, {
    driver = this.options.envDriver, handle, reclaim,
  }: { driver?: EnvDriver; handle?: EnvHandle; reclaim?: () => boolean } = {}): Promise<void> {
    const row = this.store.db.prepare('SELECT options FROM task_environments WHERE conversation_id=?').get(id);
    if (!row) return;
    const expected = environmentParameters(taskEnvironmentOptions.parse(JSON.parse(String(row.options))));
    // The previous caller has finished or the daemon restarted. A failed inspection leaves
    // the last confirmed status in place until this conversation can be checked again.
    this.store.db.prepare('UPDATE task_environments SET operation=NULL WHERE conversation_id=? AND operation IS NOT NULL').run(id);
    let state = await driver.status(id, expected);
    if (state === 'running' || (state === 'paused' && reclaim?.())) {
      const stop = async () => {
        const current = handle ?? (driver === this.options.envDriver ? await this.handle(id, false) : await driver.open(id));
        if (reclaim?.()) await current.reclaim();
        else if (state === 'running') await current.pause();
      };
      const [result] = await Promise.allSettled([stop()]);
      if (result.status === 'rejected') {
        this.handles.delete(id);
        if (result.reason instanceof StorageFailure) throw result.reason;
      }
      state = await driver.status(id, expected);
      if (state === 'running') this.store.db.prepare("UPDATE task_environments SET last_status='running' WHERE conversation_id=?").run(id);
      if (result.status === 'rejected' && (state === 'running' || (state === 'paused' && reclaim?.()))) {
        throw result.reason;
      }
      if (state === 'running') throw new Error('Environment is still running after pause');
    }
    this.recordEnvironment(id, state);
  }

  private setAsideEnvironment(attempt: Attempt): Promise<void> {
    return this.quiesceEnvironment(attempt.conversationId, {
      handle: attempt.environment?.handle, reclaim: attempt.stopEnvironment ? () => true : undefined,
    });
  }

  /** A waiting or queued run has no worker exit to finish a stop or revocation. */
  private quiesceAfterCommit(id: string): void {
    // Startup already owns this check, including any retry after a driver outage.
    if (this.inspecting.has(id)) return;
    if (!this.store.db.prepare('SELECT 1 FROM task_environments WHERE conversation_id=?').get(id)) return;
    this.store.afterCommit(() => {
      const previous = this.preparing.get(id);
      const checking = this.pausedOperations.get(id);
      const stop = async () => {
        if (previous) await previous;
        if (checking) await checking;
        await this.quiesceEnvironment(id);
      };
      this.trackPreparation(id, stop());
    });
  }

  // ── Attempts ───────────────────────────────────────────────────────────

  private ledgerBytes(conversationId: string): number {
    const path = join(conversationDirectory(this.store.dataDir, conversationId), LEDGER_FILENAME);
    return existsSync(path) ? storageOperation('Inspect ledger', () => statSync(path)).size : 0;
  }

  /** The run leaves the queue for a slot. Its state and the positions of the remaining runs are published from the same transaction. */
  private startQueuedRun(runId: string, conversationId: string): QueuePlace | undefined {
    const place = dequeue(this.store, runId);
    // A run keeps the model it first starts with: its saved state belongs to that model.
    this.store.db.prepare(`UPDATE runs SET state = 'running', waiting_for = NULL, ended_at = NULL,
      model = COALESCE(model, (SELECT model FROM conversations WHERE id = runs.conversation_id)) WHERE id = ?`).run(runId);
    prepareInput(this.store, runId);
    this.setConversationStatus(conversationId, 'running');
    this.stageState(runId, true);
    return place;
  }

  /** Its worker is about to go on with the run: from here on the run has started. */
  private recordStart(runId: string, conversationId: string): void {
    this.store.db.prepare('UPDATE runs SET started_at = COALESCE(started_at, ?) WHERE id = ?').run(this.store.now(), runId);
    appendEvent(this.store, conversationId, 'input.running', { runId });
  }

  private takeSlot(runId: string, retained: boolean, residentBytes: number): void {
    const run = this.run(runId);
    if (this.shouldStop(run)) {
      // A missing directory removes both the arming evidence and the start file.
      if (!run.stop_at_step_boundary && !this.readQueuedStart(run)) return;
      this.end(run.id, 'aborted');
      return;
    }
    const start = this.readQueuedStart(run);
    if (!start) return;
    const conversationId = run.conversation_id;
    const attempt: Attempt = {
      mode: (run.state_revision ?? 0) > 0 ? 'resume' : 'new',
      runId, conversationId, source: run.source, started: false, stopRequested: false,
      commands: new Set(), opening: new AbortController(), logins: new TaskBrowserLogins(this.browserLogins),
    };
    let recoveryTexts: RecoveryTexts | undefined;
    if (this.options.settings()) {
      const texts = this.texts();
      attempt.outcomeConfirmed = texts.outcomeConfirmed;
      const { catchupTaskName, teamAutoPaused, teamPlanUnconfirmed } = getI18n().schedule;
      attempt.endTexts = { notifyDone: texts.notifyDone, notifyFailed: texts.notifyFailed, catchupTaskName, teamAutoPaused, teamPlanUnconfirmed };
      recoveryTexts = { commandInterrupted: texts.commandInterrupted, commandOutputBefore: texts.commandOutputBefore,
        commandNoOutput: texts.commandNoOutput, toolInterrupted: texts.toolInterrupted, browserPageClosed: texts.browserPageClosed };
    }
    if (recoveryTexts) {
      this.store.db.prepare('UPDATE runs SET end_texts = ?, recovery_texts = ? WHERE id = ?')
        .run(JSON.stringify(attempt.endTexts), JSON.stringify(recoveryTexts), runId);
    }
    this.store.afterCommit(() => {
      this.attempts.set(runId, attempt);
      // A startup refusal ends the run. Cleanup failures must not enter the startup refusal path.
      this.trackPreparation(conversationId, this.startAttempt(attempt, start, residentBytes).then(async stopped => {
        if (typeof stopped === 'object') return this.endUnstartedAttempt(attempt, undefined, stopped.discard);
        if (stopped === 'pause') await this.setAsideEnvironment(attempt);
        if (stopped === 'abort') return this.endUnstartedAttempt(attempt);
      }, (error: unknown) => this.endUnstartedAttempt(attempt, { error })));
    });
    if (!retained) attempt.place = this.startQueuedRun(runId, conversationId);
  }

  private toolsForConversation(id: string): DeviceToolDefinition[] {
    return [...this.options.deviceTools(), ...builtinDeviceTools(this.store, id, this.options.deviceSessions?.())];
  }

  private async startAttempt(attempt: Attempt, start: StartFile, residentBytes: number): Promise<AttemptStart> {
    const { runId, conversationId } = attempt;
    const previous = this.preparing.get(conversationId);
    if (previous) await previous;
    const checking = this.pausedOperations.get(conversationId);
    if (checking) await checking;
    if (!this.currentAttempt(attempt)) return;
    // Each run starts with the settings synced at this moment.
    const settings = this.options.settings();
    if (!settings) throw new RunRefusal(SETTINGS_NOT_SYNCED);
    attempt.personInitiated = (attempt.source === 'user' || attempt.source === 'handoff') && !start.hidden && !start.goal;
    // A run takes the connectors on the server and the team of its conversation when it first
    // starts; a change synced later reaches the next run, and the run's later attempts keep them.
    const current = this.options.connectors();
    if (!start.connectors) {
      const teamId = conversationTeamId(this.store, conversationId);
      if (teamId !== undefined) {
        const team = readTeam(this.store, teamId, computerOfRun(this.store, runId));
        if (!team) throw new RunRefusal(TEAM_UNAVAILABLE);
        start.team = team;
      }
      start.connectors = current.map(entry => entry.id);
      const { goal, deviceTools, connectors, team } = start;
      this.store.detached(() => this.store.transaction(() => {
        const row = inputOfRun(this.store, runId);
        if (row && row.body !== null) saveInputStart(this.store, row, { goal, deviceTools, connectors, team });
      }));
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
      return await this.launchAttempt(attempt, start, settings, selectedConnectors, reservations, residentBytes);
    } finally {
      for (const reservation of reservations.values()) reservation.releaseUnused();
    }
  }

  private memoryProject(conversationId: string) {
    return workerProject(this.store.db.prepare('SELECT workspace_kind, workspace_id, origin_path FROM conversations WHERE id = ?')
      .get(conversationId) as Parameters<typeof workerProject>[0]);
  }

  private async launchAttempt(
    attempt: Attempt, start: StartFile, settings: WorkerSettings, selectedConnectors: MigratedConnector[],
    reservations: ReadonlyMap<string, ReturnType<typeof reserveConnectorEnvironment>>, residentBytes: number,
  ): Promise<AttemptStart> {
    const { runId, conversationId } = attempt;
    // The run's own paused environment resumes for it: it is counted as running, and its
    // processes (a background command among them) stay.
    attempt.acquiringEnvironment = true;
    const { reclaimed } = await reclaimForStart({
      running: this.busySlots() - 1, residentBytes,
      connectors: connectorEnvironmentCount(this.store.dataDir),
      totalMemoryBytes: this.options.totalMemoryBytes,
      paused: this.pausedEnvironments().filter((environment) => environment.conversationId !== conversationId),
    });
    if (this.halted || this.attempts.get(runId) !== attempt) return;
    if (reclaimed.length) this.store.detached(() => this.changed());
    const project = this.memoryProject(conversationId);
    const environment = await this.environment(attempt, project.projectKey);
    attempt.acquiringEnvironment = false;
    if (!environment) return 'abort';
    if ('discard' in environment) return environment;
    attempt.environment = environment;
    if (!this.currentAttempt(attempt)) return 'pause';
    if (!this.readyEnvironment(conversationId)
      || this.store.transaction(() => this.shouldStop(this.run(runId)) || this.givesWay(this.run(runId)))) return 'abort';
    // Opening or recreating the environment can change the mount after the status check.
    if (attempt.mode === 'resume') this.verifyAttemptSkills(attempt);
    if (this.run(runId).state === 'queued') {
      attempt.place = this.store.detached(() => this.store.transaction(() => this.startQueuedRun(runId, conversationId)));
    }

    if (attempt.diskFailure) throw new RunRefusal(attempt.diskFailure);
    const conversation = this.store.db.prepare('SELECT title, permission_mode FROM conversations WHERE id = ?').get(conversationId) as { title: string; permission_mode: string | null };
    if (attempt.personInitiated || attempt.source === 'handoff') attempt.initialTitle = conversation.title;
    const { model } = this.run(runId);
    if (!conversation.permission_mode || !model) throw new Error(`Conversation ${conversationId} has no permission mode or model`);
    const resume = attempt.mode === 'resume';
    attempt.deviceTools = start.deviceTools ?? this.toolsForConversation(conversationId);
    const persisted = this.run(runId).run_permission_ceiling;
    const stored: unknown = persisted === null ? undefined : JSON.parse(persisted);
    if (attempt.source === 'schedule' || attempt.source === 'trigger') {
      if (!isRunPermissionCeiling(stored) || stored.source !== (attempt.source === 'schedule' ? 'scheduler' : 'trigger')) {
        throw new Error('The stored automation permission ceiling is missing or invalid');
      }
    }
    if (!start.compaction) {
      await this.turnRecords.begin(conversationId, runId);
      if (this.halted) return;
      if (!this.currentAttempt(attempt)) return 'pause';
    }
    attempt.connecting = openRunConnectors({
      connectors: selectedConnectors,
      reservations, signal: attempt.opening.signal,
      taken: new Set(attempt.deviceTools.map(tool => tool.name)),
      egress: () => this.options.egress(conversationId), dataDir: this.store.dataDir, imageVersion: this.options.imageVersion,
      select: this.options.connectorDriver, log: line => console.warn(line),
    });
    attempt.connectors = await attempt.connecting;
    if (this.halted) return;
    if (this.attempts.get(runId) !== attempt) {
      await attempt.connectors.close();
      return 'pause';
    }
    if (attempt.stopRequested || attempt.diskFailure) {
      this.track(this.finishAttempt(attempt), fatal);
      return;
    }
    if (!this.readyEnvironment(conversationId)) return 'abort';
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
        notify: (method, params) => {
          if (method === 'run.experts') {
            attempt.expertsWorking = params.working as boolean;
            this.changed();
            return;
          }
          if (method === 'run.usage') {
            if (this.attempts.get(runId) !== attempt) return;
            this.store.db.prepare("UPDATE conversations SET context_usage = ? WHERE id = ? AND location = 'cloud' AND deleted_at IS NULL")
              .run(JSON.stringify(params.usage), conversationId);
            this.options.events().publishEvent('conversation.usage', conversationId, { conversationId, usage: params.usage as never });
            return;
          }
          if (method === 'run.output' && (this.attempts.get(runId) !== attempt || params.runId !== runId || params.conversationId !== conversationId)) return;
          this.options.events().publishEvent(method === 'run.output' ? 'conversation.output' : 'conversation.lines', conversationId, params as never);
        },
      },
    });
    attempt.worker = worker;
    // halt() waits on kill() for active workers. Only an exit that arrived can start cleanup.
    void worker.exited.then(
      code => this.track(this.finishAttempt(attempt, code), fatal),
      (error: unknown) => this.track(this.endUnstartedAttempt(attempt, { error }), fatal),
    );
    attempt.settingsRevision = settings.revision;
    attempt.browserPermissions = this.options.settings()?.settings.browserPermissionConfigV2 ?? null;
    attempt.permissionMode = this.permissionModeOf(conversationId)!;
    await worker.request('worker.settings', { revision: settings.revision,
      settings: { ...settings.settings, browserPermissionConfigV2: attempt.browserPermissions } });
    if (this.halted || this.attempts.get(runId) !== attempt || !worker.running()) return;
    const ready = this.store.detached(() => this.store.transaction(() => {
      if (!this.readyEnvironment(conversationId) || this.shouldStop(this.run(runId)) || this.givesWay(this.run(runId))
        || !grantInput(this.store, runId)) return false;
      this.recordStart(runId, conversationId);
      // The time of a compaction belongs to no goal.
      if (!start.compaction) this.goals.workerStarted(conversationId);
      return true;
    }));
    if (this.attempts.get(runId) !== attempt) return;
    if (!ready) return 'abort';
    const goal = readConversationGoal(this.store, conversationId)?.state;
    const messageId = start.queuedInput?.id ?? runId;
    const imageEdit = imageEditOf(this.store, conversationId, messageId);
    attempt.startSent = true;
    // The start names the mode saved now: a change made since the settings were sent is in it.
    attempt.permissionMode = this.permissionModeOf(conversationId)!;
    const stopped = stoppedExperts(this.run(runId));
    await worker.request('worker.start', {
      ...(stopped.length && { stoppedExperts: stopped }),
      ...(attempt.initialTitle !== undefined && { initialTitle: attempt.initialTitle }),
      ...(!resume && attempt.personInitiated && { proposal: proposalBefore(this.store, conversationId, runId) }),
      runId, conversationId,
      ...project,
      mode: attempt.mode,
      history: { source: 'ledger', ledgerWatermark: this.ledgerBytes(conversationId) },
      ...(resume ? {} : start.compaction ? { compaction: start.compaction } 
        : { message: start.message, ...(!start.hidden && { clientMessageId: messageId }), ...(imageEdit && { imageEdit }) }),
      hidden: resume ? false : start.hidden,
      permissionMode: attempt.permissionMode,
      ...(ceiling === undefined ? {} : { runPermissionCeiling: ceiling }),
      model: JSON.parse(model) as { providerId: string; modelId: string },
      ...(start.goal ? { goal: start.goal } : {}),
      ...(goal ? { goalState: goal } : {}),
      ...(start.team && { team: start.team }),
      envId: conversationId,
      deviceTools: attempt.deviceTools,
      serverTools,
    });
    attempt.started = true;
    if (worker.running() && this.attempts.get(runId) === attempt) {
      const events = this.options.events();
      const detach = events.viewers.attach(conversationId, async watching => {
        const [reply] = await Promise.allSettled([worker.request('worker.watch', { watching })]);
        if (!worker.running() || this.attempts.get(runId) !== attempt) return null;
        if (reply.status === 'rejected') throw reply.reason;
        return watchResult.parse(reply.value).output;
      }, output => events.publishEvent('conversation.output', conversationId, output));
      void worker.exited.then(detach, detach);
    }
    const latestGoal = readConversationGoal(this.store, conversationId)?.state ?? null;
    if ((latestGoal?.id ?? null) !== (goal?.id ?? null) || (latestGoal?.revision ?? null) !== (goal?.revision ?? null)) {
      worker.notify('worker.goal', { runId, goalState: latestGoal });
    }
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

  private async cleanAttempt(attempt: Attempt, terminate: boolean, prior?: StorageFailure): Promise<void> {
    const results: PromiseSettledResult<unknown>[] = [];
    const worker = attempt.worker;
    if (terminate && worker) results.push(...await Promise.allSettled([Promise.resolve().then(() => worker.kill())]));
    results.push(...await Promise.allSettled([
      Promise.resolve().then(() => this.goals.workerExited(attempt.conversationId, this.store.now())),
      Promise.resolve().then(() => attempt.connectors?.close()),
      this.setAsideEnvironment(attempt),
    ]));
    reportCleanupFailures(results, prior);
  }

  /** Release an attempt stopped during startup or refused before the worker could run. */
  private async endUnstartedAttempt(attempt: Attempt, failure?: { error: unknown }, discard?: EnvHandle): Promise<void> {
    const { runId, conversationId } = attempt;
    const storage = failure?.error instanceof StorageFailure ? failure.error : undefined;
    if (failure?.error instanceof MissingEnvironmentLayer) this.recordEnvironment(conversationId, 'missing');
    // An allocation may outlive the attempt or return no handle after a lost reply.
    if (!attempt.environment && (failure || discard)) {
      const checks = await Promise.allSettled([this.quiesceEnvironment(conversationId, { handle: discard })]);
      // A driver outage while reopening a verified layer leaves the original run resumable.
      if (failure && !storage && attempt.acquiringEnvironment && !attempt.diskFailure && this.canAcquire(attempt)
        && !(failure.error instanceof MissingEnvironmentLayer) && !this.run(runId).environment_loss && this.readyEnvironment(conversationId)) {
        const check = checks[0];
        this.startupChecks.defer(conversationId, check.status === 'rejected' ? check.reason : failure.error);
        this.inspecting.add(conversationId);
        this.goals.workerExited(conversationId, this.store.now());
        this.attempts.delete(runId);
        // A run that started waits for the environment as long as it takes. A new one is tried a few
        // times and then waits for the person: whatever went wrong here, the environment is out of reach.
        const input = inputOfRun(this.store, runId);
        if (input && input.state !== 'running') this.refuseAttempt(attempt, failure.error, true);
        if (this.handoffBoundaries.has(conversationId)) this.changed();
        this.pump();
        return;
      }
      // What was left of a new environment is deleted before the next start, which tries again by itself.
      const [check] = checks;
      if (check.status === 'rejected' && isTemporary(check.reason) && needsEnvironmentCleanup(this.store, conversationId)) {
        console.error(`[runs] environment of ${conversationId} waits for its removal:`, check.reason);
        checks.pop();
      }
      if (!storage) checks.push(...await Promise.allSettled([this.releaseUnstartedAttempt(attempt, failure)]));
      return reportCleanupFailures(checks, storage);
    }
    await this.releaseUnstartedAttempt(attempt, failure);
  }

  private async releaseUnstartedAttempt(attempt: Attempt, failure?: { error: unknown }): Promise<void> {
    const { runId, conversationId } = attempt;
    const storage = failure?.error instanceof StorageFailure ? failure.error : undefined;
    // The worker's exit, or the halt, already ended this attempt.
    if (this.halted || attempt.exiting || this.attempts.get(runId) !== attempt) {
      if (storage) throw storage;
      return;
    }
    attempt.exiting = true;
    attempt.browserWait?.cancel();
    attempt.browserPipe?.close();
    clearTimeout(attempt.stopTimer);
    if (attempt.environment) await this.cleanAttempt(attempt, true, storage);
    else this.goals.workerExited(conversationId, this.store.now());
    if (this.halted) return;
    this.attempts.delete(runId);
    if (!failure) {
      return this.store.detached(() => this.store.transaction(() => {
        const run = this.run(runId);
        if (!this.givesWay(run)) return this.end(runId, 'aborted');
        this.goals.workerEnded(conversationId);
        if (run.state === 'running') this.backToQueue(run, attempt.place);
        returnPrepared(this.store, runId);
        this.stageState(runId, true);
        this.store.afterCommit(failed => {
          if (failed) return;
          this.pump();
          this.changed();
        });
      }));
    }
    this.refuseAttempt(attempt, failure.error, !storage && isTemporary(failure.error));
  }

  /** The run could not start: it is prepared again later when the reason passes, and ends otherwise. */
  private refuseAttempt(attempt: Attempt, error: unknown, temporary: boolean): void {
    const { runId, conversationId } = attempt;
    const log = `[runs] run ${runId} could not start:`;
    const loss = this.run(runId).environment_loss;
    if (loss) console.error(log, conversationId, new Error(environmentLossMessage[loss], { cause: error }));
    else console.error(log, error);
    const reason = error instanceof Error ? error.message : String(error);
    const message = loss ? ENVIRONMENT_LOST
      : error instanceof RunRefusal ? error.reason : `The run could not start: ${reason}${this.stderrTail(attempt)}`;
    this.store.detached(() => {
      if (temporary && this.prepareLater(attempt, message)) return;
      this.end(runId, 'error', { error: message, endTexts: attempt.endTexts, retryable: temporary });
    });
  }

  private async finishAttempt(attempt: Attempt, code?: number): Promise<void> {
    try {
      await this.settleAttempt(attempt, code);
    } finally {
      attempt.released?.();
    }
  }

  private async settleAttempt(attempt: Attempt, code?: number): Promise<void> {
    attempt.browserWait?.cancel();
    attempt.browserPipe?.close();
    const { runId, conversationId } = attempt;
    clearTimeout(attempt.stopTimer);
    if (this.halted || attempt.exiting || this.attempts.get(runId) !== attempt) return;
    attempt.exiting = true;
    const settled = code === 0 ? attempt.settled : undefined;
    const left = this.run(runId);
    // The worker held a page for the person, or was stopped for refusing changed website
    // permissions: the page is closed and the run continues from its saved step. The person's
    // prompt goes before the environment is set aside.
    const lostPage = !left.stop_at_step_boundary && !attempt.pausedForUpdate && !left.compaction
      && ((attempt.parked === true && (left.state === 'waiting' || left.state === 'queued'))
        || (attempt.permissionsRefused === true && !settled && left.state === 'running'));
    if (lostPage) this.store.detached(() => this.closeLostPage(left, 'pageClosed'));
    await this.cleanAttempt(attempt, false);
    if (this.halted) return;
    this.store.detached(() => this.store.transaction(() => finishWrite(this.store, conversationId)));
    const exiting = this.run(runId);
    const uncertain = lostPage || (exiting.state === 'running' && !exiting.stop_at_step_boundary && !attempt.pausedForUpdate
      && !settled && startedOperations(this.store, runId).length > 0);
    if (uncertain) {
      await this.applyRestartDecision(exiting, await this.runStates.load(conversationId, runId));
      if (this.halted) return;
    }
    // A stop that arrived during pause takes precedence over the worker's result.
    const run = this.run(runId);
    if (run.state === 'running' && !run.stop_at_step_boundary && settled?.stopReason === 'stoppedForHandoff' && this.cancelledAtBoundary(run)) {
      return this.continueFromBoundary(run);
    }
    this.attempts.delete(runId);
    if (run.state !== 'running') {
      this.store.detached(() => { this.pump(); this.changed(); });
      return;
    }
    if (!run.stop_at_step_boundary && attempt.pausedForUpdate) {
      this.store.detached(() => this.store.transaction(() => {
        this.goals.workerEnded(conversationId);
        this.queueContinuation(run);
      }));
      return;
    }
    if (!run.stop_at_step_boundary && (settled?.stopReason === 'suspended' || uncertain)) {
      this.store.detached(() => this.store.transaction(() => {
        this.goals.workerEnded(conversationId);
        if (attempt.expertRefused || ((attempt.answered || uncertain) && !pendingItems(this.store, runId).length)) this.queueContinuation(this.run(runId));
        else this.suspend(runId);
        this.pump();
        this.changed();
      }));
      return;
    }
    this.store.detached(() => this.end(runId, settled?.stopReason ?? 'error', {
      initialTitle: attempt.initialTitle, generatedTitle: settled?.generatedTitle, proposal: settled?.proposal, compaction: settled?.compaction,
      error: settled ? settled.error : `The worker exited with code ${code}${this.stderrTail(attempt)}`,
      endTexts: attempt.endTexts, retryable: settled?.stopReason === 'error' && attempt.retryableLLMError === true,
    }));
  }

  /** The move back that stopped the run's worker at a step boundary was cancelled after the worker took the stop. */
  private leftCloud(conversationId: string): boolean {
    return this.store.db.prepare("SELECT 1 FROM conversations WHERE id=? AND location<>'cloud'").get(conversationId) !== undefined;
  }

  private cancelledAtBoundary(run: RunRow): boolean {
    return !activeHandoff(this.store, run.conversation_id) && existsSync(boundaryFilePath(this.store.dataDir, run.conversation_id, run.id));
  }

  /** The run goes back to the queue and continues from the state its worker saved at the step boundary. */
  private async continueFromBoundary(run: RunRow): Promise<void> {
    const { id: runId, conversation_id: conversationId } = run;
    const copy = boundaryFilePath(this.store.dataDir, conversationId, runId);
    const file = parseRunState(storageOperation('Read boundary state', () => readFileSync(copy, 'utf8')));
    const valid = !(file instanceof InvalidRunState) && file.runId === runId && file.state.status === 'running';
    if (valid) await this.runStates.replace(conversationId, runId, this.runStates.revision(runId), file.state);
    if (this.halted) return;
    this.attempts.delete(runId);
    this.store.detached(() => this.store.transaction(() => {
      if (!valid) return this.end(runId, 'error', { error: 'The run could not recover from its saved step boundary' });
      this.goals.workerEnded(conversationId);
      this.store.afterCommit(() => storageOperation('Remove boundary state', () => rmSync(copy, { force: true })), 'storage');
      this.queueContinuation(this.run(runId));
    }));
  }

  /** The run waits for the person; each new wait is announced once and reminded later. */
  private suspend(runId: string): void {
    const run = this.run(runId);
    const items = pendingItems(this.store, runId);
    if (!items.length) throw new Error(`Run ${runId} suspended without a wait`);
    this.store.transaction(() => {
      this.store.db.prepare("UPDATE runs SET state = 'waiting', waiting_for = ?, ended_at = ? WHERE id = ?").run(items[0].kind, this.store.now(), runId);
      appendEvent(this.store, run.conversation_id, 'input.waiting', { runId, waitingFor: items[0].kind });
      this.setConversationStatus(run.conversation_id, 'waiting');
      this.stageState(runId);
      this.store.afterCommit(() => {
        for (const item of items) if (item.remindedAt === null) this.announceWait(item);
        for (const item of pendingItems(this.store, runId)) this.reminders.schedule(item);
      });
    });
  }

  /** The terminal record, elapsed time and retry decision share the caller's outer transaction. */
  private end(runId: string, reason: string, options: {
    initialTitle?: string; generatedTitle?: string; proposal?: Settled['proposal'];
    /** The reason passes by itself: a goal can try again. */
    retryable?: boolean;
    error?: string; endTexts?: EndTexts; compaction?: CompactionOutcome;
    relinquishing?: boolean; afterReply?: (work: () => void) => void;
  } = {}): void {
    this.store.transaction(() => {
      const run = this.run(runId);
      const id = run.conversation_id;
      const relinquishing = options.relinquishing || (run.error === 'restoredElsewhere' && this.leftCloud(id));
      const diskFailure = run.stop_at_step_boundary && (run.error === 'writableLimit' || run.error === 'lowSpace' || run.error === 'workspaceUnreadable');
      const outcome = diskFailure ? 'error' : run.stop_at_step_boundary ? 'aborted' : reason;
      // A compaction that failed is no failed turn: its outcome says so.
      const compaction = run.compaction && (outcome === 'aborted' ? 'stopped' : options.compaction ?? 'failed');
      if (compaction) {
        if (options.error) console.warn(`[runs] Compaction ${runId} failed: ${options.error}`);
        this.store.db.prepare('UPDATE runs SET compaction = ? WHERE id = ?').run(compaction, runId);
      }
      const state = compaction && compaction !== 'stopped' ? 'finished' : TERMINAL_BY_REASON[outcome] ?? 'finished';
      const error = compaction && !relinquishing ? undefined : diskFailure ? run.error! : outcome === 'aborted' ? undefined : options.error;
      this.goals.workerEnded(id);
      if (state === 'stoppedForHandoff' && !options.afterReply && activeHandoff(this.store, id)) {
        this.holdHandoffRun(run);
        this.store.afterCommit(() => this.pump());
        return;
      }
      if (outcome === 'completed' && !relinquishing && options.initialTitle !== undefined) {
        const title = options.generatedTitle;
        const renamed = title && this.store.db.prepare("UPDATE conversations SET title=? WHERE id=? AND title=? AND location='cloud' AND deleted_at IS NULL")
          .run(title, id, options.initialTitle).changes;
        if (renamed || options.proposal) saveTurnResult(this.store, runId, {
          ...(renamed && { generatedTitle: title }), ...(options.proposal && { proposal: options.proposal }),
        });
      }
      // The person took back the message the run was to start with: the goal goes on without it.
      const own = inputOfRun(this.store, runId);
      const withdrawn = own?.state === 'ended' && own.fact === 'never';
      if (!relinquishing) {
        settleInputs(this.store, run, { stopped: outcome === 'aborted', reason: error }, () => this.savedInputIds(id));
      }
      let notice = this.recordEnd(run, state, error, options.endTexts);
      finishWork(this.store, publishPrefix + runId);
      // An armed goal waited for the compaction to end; it counts as no round.
      let nextRound = Boolean(compaction && compaction !== 'stopped') || withdrawn;
      if (state !== 'stoppedForHandoff' && !relinquishing && !compaction && !withdrawn) {
        this.goals.onRunSettled(id, outcome, startedUnder(run), roundBaseline(run), options.retryable, () => { nextRound = true; });
        if (outcome === 'error' && run.started_at === null && this.goals.pauseUnstarted(id) && error !== SETTINGS_NOT_SYNCED && this.useSyncedLanguage()) {
          notice = { kind: 'failed', conversationId: id, runId, text: format(getI18n().cloudRun.notifyGoalPaused, { title: this.titleOf(id) }) };
        }
      }
      const pending = this.pendingEnds(id);
      recordWork(this.store, endPrefix + id, [...pending, { runId, nextRound, notice } satisfies PendingEnd]);
      if (this.recovering) return;
      this.store.afterCommit(() => {
        const finish = () => {
          this.stopBrowserWait(runId);
          const current = this.finishing.get(id);
          const requests: EndRequests = current ?? new Map();
          // Deletion and reclaim only commit the tombstone when older cleanup is pending.
          if (!current || !relinquishing) {
            const reply = this.store.deferReply();
            if (reply) requests.set(runId, reply);
          }
          if (!current) this.track(this.afterEnd(id, requests));
        };
        if (options.afterReply) options.afterReply(finish);
        else finish();
      });
    });
  }

  /**
   * The worker that held a page for the person ends with the page's run. It gets the time a
   * stop gives a worker, and the conversation's environment stays its own until it has exited.
   */
  private stopBrowserWait(runId: string): void {
    const page = this.attempts.get(runId);
    if (!page?.parked || page.exiting || page.stopRequested) return;
    page.stopRequested = true;
    page.browserWait?.cancel();
    const released = Promise.withResolvers<void>();
    page.released = released.resolve;
    this.trackPreparation(page.conversationId, Promise.all([this.abort(page), released.promise]).then(() => {}));
  }

  /** The restart decision's texts the run's last attempt recorded when it started. */
  private startedRecoveryTexts(run: RunRow): RecoveryTexts {
    if (run.recovery_texts === null) throw new Error(`Run ${run.id} has a restart decision before any attempt started`);
    return JSON.parse(run.recovery_texts) as RecoveryTexts;
  }

  /** The SQLite part of `end`; an ending attempt passes its own notice texts. */
  private recordEnd(run: RunRow, state: RunState, reported?: string, endTexts?: EndTexts): NotificationRequest | undefined {
    const runId = run.id;
    // A stop with a reason (`handoff.reclaim`) wrote it before the run ended.
    const error = reported ?? (state === 'stopped' ? run.error ?? undefined : undefined);
    const completedAt = this.store.now();
    const conversationId = run.conversation_id;
    this.store.db.prepare('UPDATE runs SET state = ?, waiting_for = NULL, ended_at = ?, error = ? WHERE id = ?').run(state, completedAt, error ?? null, runId);
    dequeue(this.store, runId);
    this.store.afterCommit(failed => { if (!failed) this.forgetRetry(conversationId); });
    this.runStates.clearRevision(runId);
    cancelPending(this.store, runId);
    appendEvent(this.store, conversationId, 'input.ended', { runId, state });
    this.setConversationStatus(conversationId, state);
    // A compaction changes no file and its end is no news: the computer that asked shows it.
    if (run.compaction) return;
    this.options.onRunEnded?.(conversationId, state);
    const history = run.source === 'schedule' ? 'schedule_runs' : run.source === 'trigger' ? 'trigger_runs' : undefined;
    if (history) {
      const status = state === 'finished' ? 'completed' : 'error';
      this.store.db.prepare(`UPDATE ${history} SET outcome=?, record=json_patch(record,?)
        WHERE run_id=?`).run(status, JSON.stringify({ status, completedAt, error }), runId);
      if (history === 'schedule_runs') this.store.db.prepare('UPDATE schedule_runs SET ended_at=? WHERE run_id=?').run(completedAt, runId);
    }
    // The words of a team rule take the place of the run's own notice.
    const teamEnd = history === 'schedule_runs' && state !== 'stoppedForHandoff' ? endTeamScheduleRun(this.store, runId, state === 'finished') : undefined;
    if (teamEnd?.kind === 'paused') this.options.events().publishEvent('automations.changed', null, { kind: 'schedule' });
    if (run.source === 'goal' || error === SETTINGS_NOT_SYNCED || (state !== 'finished' && state !== 'failed' && !teamEnd)) return;
    const kind = state !== 'finished' ? 'failed' : history ? 'scheduleDone' : 'done';
    // A recovered automation has the wording of its last attempt. Other notices
    // without settings must already be pending when the run's end becomes visible.
    if (history && run.end_texts !== null) {
      const row = this.store.db.prepare('SELECT title FROM conversations WHERE id=?').get(conversationId)!;
      const texts = endTexts ?? JSON.parse(run.end_texts) as EndTexts;
      const title = run.catchup ? format(texts.catchupTaskName, { name: String(row.title) }) : String(row.title);
      const text = teamEnd ? teamEndText(teamEnd, texts) : format(state === 'finished' ? texts.notifyDone : texts.notifyFailed, { title });
      return { kind, conversationId, runId, text };
    }
    if (!this.options.settings()) {
      this.notifications.hold({ kind, conversationId, runId });
      return;
    }
    this.useSyncedLanguage();
    return { kind, conversationId, runId, text: teamEnd ? teamEndText(teamEnd, getI18n().schedule) : this.endText(kind, conversationId) };
  }

  private async finishPendingEnds(): Promise<void> {
    for (const id of pendingWork(this.store, endPrefix)) {
      if (this.finishing.has(id)) continue;
      await this.afterEnd(id, new Map());
    }
  }

  private pendingEnds(id: string): PendingEnd[] {
    const row = this.store.db.prepare('SELECT value FROM settings WHERE key=?').get(endPrefix + id);
    return row ? JSON.parse(String(row.value)) as PendingEnd[] : [];
  }

  private async afterEnd(id: string, requests: EndRequests): Promise<void> {
    this.finishing.set(id, requests);
    try {
      while (!this.halted) {
        const first = this.pendingEnds(id)[0];
        if (!first) break;
        const reply = requests.get(first.runId);
        try {
          await this.completeEnd(id, first);
          reply?.resolve();
        } catch (error) {
          if (error instanceof StorageFailure || this.pendingEnds(id)[0]?.runId === first.runId) throw error;
          if (reply) reply.reject(error);
          else console.error(`[runs] Observer failed after ending ${first.runId}:`, error);
        }
        requests.delete(first.runId);
      }
      // The decision and pending work were committed together. Recovery finishes the work.
      for (const reply of requests.values()) reply.resolve();
    } catch (error) {
      if (!requests.size) throw error;
      for (const reply of requests.values()) reply.reject(error);
    } finally {
      this.finishing.delete(id);
    }
  }

  /** File removal is repeatable. The terminal event and the next action commit together. */
  private async completeEnd(conversationId: string, { runId, nextRound, notice }: PendingEnd): Promise<void> {
    const key = endPrefix + conversationId;
    await this.runStates.discardFile(conversationId, runId);
    await this.turnRecords.settle(conversationId, runId);
    if (this.halted) return;
    // The registration blocks this conversation alone. Publish the end and dispatch
    // other runs without waiting for the driver. Recovery and preparation check on release.
    if (!this.recovering && !this.preparing.has(conversationId)) this.track(this.removeIdleEnvironment(conversationId), fatal);
    const path = startFilePath(this.store.dataDir, conversationId, runId);
    const saved = saveEndedInputs(this.store, conversationId, this.run(runId));
    this.rememberTeamPlan(conversationId, runId, path);
    storageOperation('Remove run files', () => {
      rmSync(path, { force: true });
      rmSync(boundaryFilePath(this.store.dataDir, conversationId, runId), { force: true });
      rmSync(commandOutputDirectory(this.store.dataDir, conversationId), { recursive: true, force: true });
      discardReceivedImages(this.store, conversationId, runId);
    });
    if (existsSync(dirname(path))) syncDirectory(dirname(path));
    const directory = conversationDirectory(this.store.dataDir, conversationId);
    if (existsSync(directory)) syncDirectory(directory);
    this.store.transaction(() => {
      const run = this.run(runId);
      finishStopped(this.store, conversationId, runId);
      if (saved) this.options.events().publishEvent('conversation.lines', conversationId, { conversationId, fromLine: saved.fromLine, lines: saved.lines as never });
      const heldStop = this.store.db.prepare('DELETE FROM settings WHERE key=? RETURNING key').get(heldStopPrefix + runId);
      if (!heldStop || (run.state !== 'stopped' && run.state !== 'stoppedForHandoff')) this.publishRunState(run);
      if (notice) this.notifications.notify(notice);
      // Another user run can be queued and stopped while the state file is being removed.
      const remaining = this.pendingEnds(conversationId).slice(1);
      if (remaining.length) recordWork(this.store, key, remaining);
      else {
        finishWork(this.store, key);
        const next = this.activeRun(conversationId)?.id ?? this.store.db.prepare(
          "SELECT json_extract(value,'$.runId') AS id FROM settings WHERE key=?").get(heldRunKey(conversationId))?.id;
        if (next) this.publishPending(String(next));
      }
      this.publishQueue();
      recordWork(this.store, pumpPrefix + runId, nextRound);
      if (!this.recovering) this.store.afterCommit(() => this.resumeAfterEnd(runId));
    });
  }

  /** The team keeps the split of the run, as the desktop's teams do, for its next request. */
  private rememberTeamPlan(conversationId: string, runId: string, startPath: string): void {
    const start = readStartFile(startPath);
    if (start instanceof Error || !start.team) return;
    const messages = this.goals.reader.getConversation(conversationId)?.messages ?? [];
    const planned = messages.findLast(message => message.loopId === runId && message.plannedSteps?.length);
    if (planned?.plannedSteps) saveTeamPlan(this.store, start.team.id, planToRemember(messages, planned.plannedSteps, planned.timestamp));
  }

  private resumeAfterEnd(runId: string): void {
    const key = pumpPrefix + runId;
    const nextRound = this.store.db.prepare('SELECT value FROM settings WHERE key=?').get(key)!.value === 'true';
    const { conversation_id: conversationId } = this.run(runId);
    this.startNextInput(conversationId);
    this.goals.afterEnd(conversationId, nextRound);
    this.pump();
    this.store.transaction(() => finishWork(this.store, key));
  }

  private titleOf(conversationId: string): string {
    return (this.store.db.prepare('SELECT title FROM conversations WHERE id = ?').get(conversationId) as { title: string }).title;
  }

  private endText(kind: NotifyKind, conversationId: string, objective?: string): string {
    if (kind === 'retrying') return getI18n().chat.goal.notifyRetrying;
    if (kind === 'goalStopped') {
      if (!objective) throw new Error('A goal stop notice requires the blocked objective');
      return format(getI18n().chat.goal.notifyBlockedTitle, { objective });
    }
    const title = this.titleOf(conversationId);
    if (kind === 'done') return format(this.texts().notifyDone, { title });
    if (kind === 'failed') return format(this.texts().notifyFailed, { title });
    throw new Error(`A run's end has no ${kind} notice`);
  }

  // ── Worker requests ────────────────────────────────────────────────────

  private currentAttempt(attempt: Attempt): boolean {
    return !this.halted && this.attempts.get(attempt.runId) === attempt;
  }

  private async trackStateOperation<T>(operation: Promise<T>): Promise<T> {
    this.stateOperations.add(operation);
    try { return await operation; } finally { this.stateOperations.delete(operation); }
  }

  private async answer(attempt: Attempt, method: DaemonMethod | string, params: Record<string, unknown>): Promise<unknown> {
    const { runId, conversationId, environment } = attempt;
    if (!this.currentAttempt(attempt) || attempt.exiting || attempt.settled || !environment) {
      throw new WorkerRequestFailure(-32603, 'The worker is no longer active');
    }
    // Completing an operation already in flight, saving and settling must survive a revocation.
    if (method !== 'state.save' && method !== 'ledger.writing' && method !== 'ledger.written' && method !== 'ops.complete' && method !== 'run.settled'
      && (this.handles.get(conversationId) !== environment.handle || this.run(runId).env_state !== 'running'
        || !this.readyEnvironment(conversationId))) {
      throw new WorkerRequestFailure(WORKER_ERROR_CODES.requestDenied, 'The task environment is no longer available');
    }
    // A run changes only while it runs. A worker that holds a page for the person, or for a slot once the
    // person is done, goes on with the other experts of its batch meanwhile.
    const requireActiveAttempt = () => {
      const { state } = this.run(runId);
      // A resident page keeps its transport during a reversible handoff.
      if (method === 'env.cdp' && attempt.parked && attempt.browserPipe && state === 'stoppedForHandoff' && this.store.db
        .prepare("SELECT 1 FROM settings WHERE key=? AND json_extract(value,'$.runId')=?")
        .get(heldRunKey(conversationId), runId)) return;
      if (state !== 'running' && !((state === 'waiting' || state === 'queued') && attempt.parked)) {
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
      case 'input.takeSteering':
        return this.store.transaction(() => {
          requireActiveAttempt();
          const items = takeSteering(this.store, conversationId, runId)
            .map(row => ({ id: row.message_id, text: inputText(row), timestamp: inputBody(row).timestamp }));
          if (items.length) this.stageState(runId);
          return { items };
        });
      case 'input.acceptSteering':
        return this.store.transaction(() => {
          requireActiveAttempt();
          acceptSteering(this.store, conversationId, runId, params.ids as string[]);
          return { ok: true };
        });
      case 'ledger.writing':
        registerWrite(this.store, conversationId, runId);
        return { ok: true };
      case 'ledger.written':
        this.store.transaction(() => finishWrite(this.store, conversationId));
        return { ok: true };
      case 'turn.capture':
        requireActiveAttempt();
        await this.turnRecords.capture(conversationId, runId, params.path as string);
        return { ok: true };
      case 'state.load':
        return this.trackStateOperation(this.runStates.load(conversationId, runId));
      case 'state.save': {
        requireActiveAttempt();
        const revision = await this.trackStateOperation(this.runStates.save(
          conversationId, runId, params.expectedRevision as number, params.state as Record<string, unknown>));
        const snapshot = params.state as { status: string; result?: { reason: string; retryableLLMError?: boolean }; loop?: { turn?: unknown; result?: unknown; delegate?: unknown } };
        const atBoundary = snapshot.status === 'running' && snapshot.loop && !snapshot.loop.turn && !snapshot.loop.result && !snapshot.loop.delegate;
        attempt.retryableLLMError = snapshot.status === 'terminal' && snapshot.result?.reason === 'error' && snapshot.result.retryableLLMError === true;
        const boundary = this.handoffBoundaries.get(conversationId);
        let handedOff = false;
        if (boundary && atBoundary && this.currentAttempt(attempt)) {
          if (await boundary() && this.currentAttempt(attempt)
            && this.handoffBoundaries.get(conversationId) === boundary && activeHandoff(this.store, conversationId)) {
            const copy = boundaryFilePath(this.store.dataDir, conversationId, runId);
            storageOperation('Save boundary state', () => {
              rmSync(copy, { force: true });
              linkSync(join(conversationDirectory(this.store.dataDir, conversationId), RUN_STATE_FILENAME), copy);
            });
            syncDirectory(dirname(copy));
            await attempt.worker!.request('worker.stopAtStepBoundary', { runId });
            handedOff = true;
          }
          this.changed();
        }
        if (!handedOff && (this.pauseAtBoundary || attempt.diskFailure) && !attempt.stopRequested && atBoundary && this.currentAttempt(attempt)) {
          attempt.pausedForUpdate = !attempt.diskFailure;
          await attempt.worker!.kill();
        }
        return { revision, stopRequested: attempt.stopRequested };
      }
      case 'approvals.lookup':
        if (params.device) return lookupDeviceApproval(this.store, runId, params.toolUseId as string, params.device as Parameters<typeof lookupDeviceApproval>[3]);
        return lookupApproval(this.store, runId, params.toolUseId as string, params);
      case 'questions.lookup':
        return lookupAnswers(this.store, runId, params.toolUseId as string, params);
      case 'env.exec':
        requireActiveAttempt();
        return this.exec(attempt, environment.handle, params);
      case 'env.file':
        if (params.op !== 'read' && params.op !== 'list' && params.op !== 'digest') requireActiveAttempt();
        return answerFileRequest(environment.handle, params);
      case 'env.cdp': {
        if (params.op !== 'read' || !attempt.browserPipe) requireActiveAttempt();
        const pipe = attempt.browserPipe ??= new BrowserPipe(environment.handle.cdp());
        return params.op === 'read' ? pipe.read() : pipe.write(params.data as string);
      }
      case 'web.search':
        requireActiveAttempt();
        return searchWeb(this.store, this.options.egress(conversationId), params as Parameters<typeof searchWeb>[2]);
      case 'image.generate':
      case 'image.edit': {
        requireActiveAttempt();
        const task = { store: this.store, proxy: this.options.egress(conversationId), handle: environment.handle, runId, conversationId };
        if (method === 'image.edit') return editTaskImage(task, params as Parameters<typeof editTaskImage>[1]);
        const { providerId } = JSON.parse(this.run(runId).model!) as { providerId: string };
        return generateTaskImage({ ...task, modelProviderId: providerId }, params as Parameters<typeof generateTaskImage>[1]);
      }
      case 'memory.epoch':
      case 'memory.touch':
      case 'memory.commit': {
        requireActiveAttempt();
        if (!this.options.library) throw new Error('Memory storage is unavailable');
        const library = this.options.library();
        return library.exclusive(async () => {
          requireActiveAttempt();
          if (method === 'memory.epoch') return library.epoch();
          const key = this.memoryProject(conversationId).projectKey ?? null;
          if (method === 'memory.touch') return library.touchMemory(key, params as Parameters<Library['touchMemory']>[1]);
          return library.commitMemory(key, params as Parameters<Library['commitMemory']>[1]);
        });
      }
      case 'library.result':
      case 'library.commit': {
        requireActiveAttempt();
        if (!this.options.library) throw new Error('Library storage is unavailable');
        const library = this.options.library();
        return library.exclusive(() => {
          requireActiveAttempt();
          if (method === 'library.result') return library.commitResult(runId, params as DaemonParams<'library.result'>);
          return library.commitFiles({ runId, conversationId, projectKey: this.memoryProject(conversationId).projectKey ?? null },
            params as DaemonParams<'library.commit'>);
        });
      }
      case 'soul.introduced':
        requireActiveAttempt();
        setSetting(this.store, 'soulIntroduced', 'true');
        return { ok: true };
      case 'automations.folder':
      case 'automations.schedules':
      case 'automations.triggers':
      case 'automations.createSchedule':
      case 'automations.createTrigger':
      case 'automations.updateSchedule':
      case 'automations.updateTrigger':
      case 'automations.remove':
      case 'automations.pause':
        requireActiveAttempt();
        if (!this.options.automations) throw new Error('Automations are unavailable');
        return answerAutomationRequest(this.options.automations(), { conversationId, runId }, method, params);
      case 'todos.propose': {
        requireActiveAttempt();
        const { toolUseId, title, summary } = params as DaemonParams<'todos.propose'>;
        if (proposeTodo(this.store, { runId, conversationId, toolUseId, title, summary })) this.options.events().publishEvent('todos.changed', null, {});
        return { ok: true };
      }
      case 'taskLog.append': {
        requireActiveAttempt();
        const { toolUseId, ...entry } = params as DaemonParams<'taskLog.append'>;
        appendTaskLog(this.store, { ...entry, id: `${runId}:${toolUseId}` });
        return { ok: true };
      }
      case 'memory.conversations':
        requireActiveAttempt();
        return recallConversations(this.store, params.tokens as string[], params.limit as number);
      case 'memory.conversations.search':
        requireActiveAttempt();
        return searchConversations(this.store, params.phrases as string[], params.limit as number, conversationId);
      case 'memory.conversation.read':
        requireActiveAttempt();
        return readConversation(this.store, params.id as string, params.offset as number);
      case 'env.fetch':
        requireActiveAttempt();
        return this.options.egress(conversationId).fetch(params as unknown as EnvFetchRequest);
      case 'env.job.start':
        requireActiveAttempt();
        return this.jobsOf(conversationId).start(params as unknown as Parameters<EnvBackgroundJobs['start']>[0]);
      case 'env.job.read':
        return this.jobsOf(conversationId).read({ jobId: params.jobId as string, offset: params.offset as number });
      case 'env.job.stop':
        requireActiveAttempt();
        return this.jobsOf(conversationId).stop({ jobId: params.jobId as string });
      case 'ops.begin':
        requireActiveAttempt();
        return beginOperation(this.store, {
          runId, conversationId, toolUseId: params.toolUseId as string, toolName: params.toolName as string,
          inputDigest: params.inputDigest as string, argumentsDigest: params.argumentsDigest as string | undefined,
          userText: params.userText as string, confirmedText: attempt.outcomeConfirmed!, expert: params.expert as string | undefined,
        });
      case 'ops.lookup':
        return lookupOperation(this.store, {
          runId, conversationId, toolUseId: params.toolUseId as string, toolName: params.toolName as string,
          argumentsDigest: params.argumentsDigest as string, confirmedText: attempt.outcomeConfirmed!,
        });
      case 'ops.complete': {
        requireActiveAttempt();
        const toolUseId = completeOperation(this.store, { runId, opId: params.opId as string, result: params.result,
          ...(typeof params.isError === 'boolean' ? { isError: params.isError } : {}) });
        // A call that ended never writes its picture again.
        discardReceivedImage(this.store, conversationId, toolUseId);
        return { ok: true };
      }
      case 'wait.enter': {
        requireActiveAttempt();
        const detail = params.detail as Record<string, unknown>;
        if (params.kind === 'outcome' && attempt.lateDeviceOutcome
          && ['completed', 'resolved'].includes(operationState(this.store, runId, String(params.toolUseId)) ?? '')) return { ok: true };
        if (params.kind === 'localStep') {
          const device = this.store.db.prepare('SELECT name FROM devices WHERE id=?').get(String(detail.deviceId));
          if (device) detail.deviceName = device.name;
        }
        const browser = params.kind === 'login' || params.kind === 'verification' || params.kind === 'payment';
        if (browser && (!attempt.worker || attempt.stopRequested || this.run(runId).stop_at_step_boundary || attempt.browserWait || typeof detail.site !== 'string' ||
          typeof detail.origin !== 'string' || typeof detail.targetId !== 'string')) throw new Error('Browser wait requires a live page');
        const expert = params.expert as string | undefined;
        const refused = this.store.transaction(() => {
          enterWait(this.store, {
            runId, conversationId, kind: params.kind as never, toolUseId: params.toolUseId as string, detail, expert,
          });
          // The person stopped the expert before it came to this wait.
          return expert !== undefined && stoppedExperts(this.run(runId)).includes(expert) && this.refuseExpert(runId, expert, null);
        });
        if (refused) attempt.expertRefused = true;
        else if (browser) {
          const site = loginSite('https://' + detail.site);
          const wait = new BrowserTakeover(params.toolUseId as string, site, attempt.worker!, attempt.logins);
          attempt.browserWait = wait;
          attempt.parked = true;
          this.store.transaction(() => {
            // The time the person spends on the page is no part of a goal's working time.
            this.goals.workerExited(conversationId, this.store.now());
            this.goals.workerEnded(conversationId);
            this.suspend(runId);
          });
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
      case 'goal.manage':
        if (!this.useSyncedLanguage()) throw new Error('No desktop has synced its settings to this server');
        return this.goals.manageGoal(conversationId, params.input as Record<string, unknown>, {
          conversationId, loopId: runId,
          ...(attempt.personInitiated ? { initiatedBy: 'user' as const, interactionMode: 'foreground' as const } : { interactionMode: 'background' as const }),
        }, attempt.stopRequested);
      case 'run.settled':
        attempt.settled = params as unknown as Settled;
        attempt.browserWait?.cancel();
        attempt.browserPipe?.close();
        return { ok: true };
      default:
        throw new WorkerRequestFailure(-32601, `Method not found: ${method}`);
    }
  }

  private jobsOf(conversationId: string): EnvBackgroundJobs {
    let jobs = this.envJobs.get(conversationId);
    if (!jobs) {
      // Existing jobs survive a pause. A new job starts synchronously on the checked connection.
      jobs = new EnvBackgroundJobs({
        exec: (cmd, options) => this.handles.get(conversationId)!.exec(cmd, options),
      }, this.jobRecords, conversationId);
      this.envJobs.set(conversationId, jobs);
    }
    return jobs;
  }

  private async exec(attempt: Attempt, handle: EnvHandle, params: Record<string, unknown>): Promise<unknown> {
    const session = handle.exec(params.cmd as string[], {
      cwd: params.cwd as string, env: params.env as Record<string, string>, stdin: params.stdin !== undefined,
    });
    attempt.commands.add(session);
    if (session.stdin) {
      // A command may end without reading its input. Its exit gives the result.
      session.stdin.on('error', () => {});
      session.stdin.end(Buffer.from(params.stdin as string, 'base64'));
    }
    // What the command printed is kept per tool use, so a restart can show it.
    const limit = params.maxOutputBytes as number;
    const log = new CommandLog(commandOutputPath(this.store.dataDir, attempt.conversationId, params.toolUseId as string),
      limit, () => this.currentAttempt(attempt));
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
    if (wait && lookupApproval(this.store, runId, wait.toolUseId)?.decision === 'deny') {
      wait.closeDisplay();
    }
    this.afterAnswer(runId);
  }

  answerQuestion(input: { questionId: string; revision: number; answer: QuestionReply; deviceId: string | null }): void {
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
    const attempt = this.attempts.get(runId);
    if (attempt) attempt.answered = true;
    const run = this.run(runId);
    if (run.state !== 'waiting') return;
    if (pendingItems(this.store, runId).length > 0) this.stageState(runId);
    else this.requeue(runId);
  }

  /** Refuses what an expert the person stopped waits for, and tells the computer whose step is among it. */
  private refuseExpert(runId: string, expert: string, deviceId: string | null) {
    const refused = refuseExpertWaits(this.store, runId, expert, deviceId);
    for (const { id } of refused ?? []) publishDeviceStepDenied(this.store, this.options.events(), id);
    return refused;
  }

  /**
   * `tasks.stopExpert`: ends one expert while the run and its other experts go on. The worker ends one at work. One that
   * waited for the person ends in the next attempt of the run, which is queued also while other experts wait. A page of
   * another expert stays with the person first. False when the run is no longer the conversation's active one.
   */
  stopExpert(conversationId: string, runId: string, expert: string, deviceId: string): boolean {
    return this.store.transaction(() => {
      const run = this.activeRun(conversationId);
      if (run?.id !== runId) {
        requireNotMoving(this.store, conversationId);
        return false;
      }
      const stopped = new Set(stoppedExperts(run)).add(expert);
      this.store.db.prepare('UPDATE runs SET stopped_experts = ? WHERE id = ?').run(JSON.stringify([...stopped]), runId);
      const attempt = this.attempts.get(runId);
      const refused = this.refuseExpert(runId, expert, deviceId);
      if (refused) {
        const page = attempt?.browserWait;
        const ownPage = page !== undefined && refused.some(({ toolUseId }) => toolUseId === page.toolUseId);
        if (run.state === 'waiting' && (!attempt || ownPage)) this.queueContinuation(run);
        else this.stageState(runId);
        this.store.afterCommit(() => {
          if (ownPage) page.closeDisplay();
          if (attempt) attempt.expertRefused = true;
        });
      }
      if (attempt?.startSent) this.store.afterCommit(() => this.track(this.sendExpertStop(attempt, expert)));
      return true;
    });
  }

  private async sendExpertStop(attempt: Attempt, expert: string): Promise<void> {
    const worker = attempt.worker!;
    await worker.request('worker.stopExpert', { runId: attempt.runId, expert }).then(undefined, (error: unknown) => {
      if (worker.running()) throw error;
    });
  }

  /** `tasks.stop`: a running run is aborted by its worker, a queued or waiting one ends now. */
  stopConversation(conversationId: string, by?: string): HandoffInput[] {
    return this.store.transaction(() => {
      this.endMove(conversationId, { endedBy: 'stopped', by });
      const returned = this.unsavedInputs(conversationId, true);
      const inputs: HandoffInput[] = returned.map(row => ({
        id: row.message_id, text: inputText(row), timestamp: inputBody(row).timestamp, ...(row.fact === 'mayHaveRun' && { mayHaveRun: true }),
      }));
      for (const row of returned) endInput(this.store, row);
      for (const row of openInputs(this.store, conversationId)) if (isPending(row)) endInput(this.store, row);
      this.store.afterCommit(() => this.checkIdleEnvironment(conversationId));
      const run = this.activeRun(conversationId);
      const activation = this.goals.activations.get(conversationId);
      // The end of a run that started pauses the goal with the round it counts.
      if (activation?.armed && (!run || run.started_at === null)) this.goals.pauseGoal(conversationId, activation.goalId, () => {});
      if (run) this.stopRun(run.id);
      holdAfter(this.store, conversationId, 'stop');
      return inputs;
    });
  }

  /** The `/goal` requests take a conversation in the cloud that is not moving, as a run request does. */
  private requireCloudConversation(conversationId: string): void {
    const conversation = this.store.db.prepare("SELECT id FROM conversations WHERE id = ? AND location = 'cloud' AND deleted_at IS NULL").get(conversationId);
    if (!conversation) throw new RpcFailure(RpcErrorCode.notFound, 'Conversation not found');
    if (activeHandoff(this.store, conversationId)) throw new RetryableRpcFailure(RpcErrorCode.alreadyHandled, 'This conversation is moving');
  }

  /** A goal change as the computers and phones receive it: the goal after it, or why it was refused. */
  private goalAnswer(conversationId: string, result: GoalTransitionResult): GoalChange {
    if (!result.ok) return { ok: false, error: result.error, ...(result.phase ? { phase: result.phase } : {}) };
    return { ok: true, goal: readConversationGoal(this.store, conversationId) };
  }

  /**
   * `goals.set`: the goal is set and armed. The objective goes to the conversation as the
   * person's message when nothing runs; while a run is in progress the goal goes on after it.
   */
  setGoal(params: { conversationId: string; objective: string; maxRounds?: number; replacesGoalId?: string }, deviceId: string): GoalSet {
    return this.store.transaction(() => {
      const { conversationId } = params;
      this.requireCloudConversation(conversationId);
      const result = this.goals.setGoal(conversationId, params);
      if (!result.ok) return { ok: false, error: result.error, ...(result.phase ? { phase: result.phase } : {}) };
      const objectiveSent = !this.activeRun(conversationId) && this.waitingInputs(conversationId).length === 0;
      if (objectiveSent) {
        this.enqueue({ conversationId, source: 'user', message: result.goal.objective, hidden: false, goalId: result.goal.id,
          createdByDeviceId: deviceId, broughtBy: { deviceId, kind: 'goalSet' } });
      }
      return { ok: true, goal: readConversationGoal(this.store, conversationId)!, objectiveSent };
    });
  }

  /**
   * The same with the message as the computer keeps it: the goal gets the id the message names, and
   * the message goes to the end of the queue, during a run as well. The caller checked the message.
   */
  setGoalByMessage(conversationId: string, goal: { objective: string; maxRounds?: number; replacesGoalId?: string },
    message: Omit<FollowUp, 'text' | 'goalId'> & { goalId: string; deviceId: string }): GoalTransitionResult {
    return this.store.transaction(() => {
      const { deviceId, ...input } = message;
      const result = this.goals.setGoal(conversationId, { ...goal, goalId: input.goalId });
      if (!result.ok) return result;
      this.completeRunSettings(conversationId);
      // A round of the goal before that no run has taken has nothing to do any more.
      for (const row of openInputs(this.store, conversationId)) if (row.source === 'goal' && isPending(row)) endInput(this.store, row);
      const text = result.goal.objective;
      if (!this.queueFollowUp(conversationId, { ...input, text }, false)) {
        const { id, timestamp, ...rest } = input;
        this.enqueue({ ...rest, conversationId, source: 'user', message: text, hidden: false, queuedInput: { id, timestamp }, createdByDeviceId: deviceId });
      }
      return result;
    });
  }

  /**
   * 「继续发送」: every message that never ran is queued again in its place, and the conversation goes
   * on, with the paused goal `goalId`. The caller made sure that this is the goal there is.
   */
  continueWork(conversationId: string, goalId: string | undefined, by: string): void {
    this.store.transaction(() => {
      const moved = this.endMove(conversationId, { endedBy: 'continued', by });
      this.completeRunSettings(conversationId);
      continueQueue(this.store, conversationId);
      holdAfter(this.store, conversationId, 'continue');
      if (goalId !== undefined) {
        const result = this.goals.resumeGoal(conversationId, goalId);
        if (!result.ok) throw new RpcFailure(RpcErrorCode.invalidParams, `The goal cannot continue: ${result.error}`);
      }
      this.inputsChanged(conversationId);
      if (moved) this.cancelHandoff(conversationId);
    });
  }

  /** Ends the wait of the goal before its round `round`, when it is the wait `attempt`. */
  retryGoalNow(conversationId: string, goalId: string, round: number, attempt: number): boolean {
    return this.store.transaction(() => {
      const goal = readConversationGoal(this.store, conversationId);
      const now = this.store.now();
      if (goal?.state.id !== goalId || goal.state.roundsStarted !== round || !goal.activation?.armed
        || goal.activation.retry?.attempt !== attempt || goal.activation.retry.at <= now
        || this.activeRun(conversationId) || activeHandoff(this.store, conversationId)) return false;
      this.goals.activations.set(conversationId, { ...goal.activation, retry: { attempt, at: now } });
      this.goals.resumeArmedGoal(conversationId);
      return true;
    });
  }

  continueGoal(conversationId: string): void {
    this.store.transaction(() => {
      this.requireCloudConversation(conversationId);
      this.goals.continueGoal(conversationId);
    });
  }

  editGoal(conversationId: string, goalId: string, objective: string): GoalChange {
    return this.store.transaction(() => {
      this.requireCloudConversation(conversationId);
      return this.goalAnswer(conversationId, this.goals.editGoal(conversationId, goalId, objective));
    });
  }

  /** Pauses the goal and stops the run in progress; the messages that wait keep their places, as after a Stop. */
  pauseGoalAndHold(conversationId: string, goalId: string, by: string): GoalTransitionResult {
    return this.store.transaction(() => {
      this.requireCloudConversation(conversationId);
      const result = this.goals.pauseGoal(conversationId, goalId, () => {});
      if (result.ok) this.stopWork(conversationId, this.currentRun(conversationId)?.input_id ?? null, by);
      return result;
    });
  }

  pauseGoal(conversationId: string, goalId: string): GoalChange {
    return this.store.transaction(() => {
      this.requireCloudConversation(conversationId);
      let queuedInputs: HandoffInput[] = [];
      const result = this.goals.pauseGoal(conversationId, goalId, id => { queuedInputs = this.stopConversation(id); });
      const answer = this.goalAnswer(conversationId, result);
      return answer.ok && queuedInputs.length ? { ...answer, queuedInputs } : answer;
    });
  }

  resumeGoal(conversationId: string, goalId: string, extraRounds?: number): GoalChange {
    return this.store.transaction(() => {
      this.requireCloudConversation(conversationId);
      return this.goalAnswer(conversationId, this.goals.resumeGoal(conversationId, goalId, extraRounds));
    });
  }

  clearGoal(conversationId: string, goalId: string): GoalChange {
    return this.store.transaction(() => {
      this.requireCloudConversation(conversationId);
      return this.goalAnswer(conversationId, this.goals.clearGoal(conversationId, goalId));
    });
  }

  /**
   * `conversations.delete`: the conversation's move back ends in whatever state it was, its
   * package and mirror reservation go, and its run stops.
   */
  deleteConversation(conversationId: string, by?: string): void {
    this.endConversationWork(conversationId, { endedBy: 'deleted', by });
  }

  /**
   * `handoff.reclaim`: a computer continued the conversation after the backup the server was
   * restored from. Its move back ends and its run stops with `restoredElsewhere`. With `handoffId`
   * the messages of the person go to that computer, which confirms them under this id.
   */
  reclaimConversation(conversationId: string, by: string, handoffId?: string): void {
    this.endConversationWork(conversationId, { endedBy: 'reclaimed', by }, 'restoredElsewhere', () => {
      if (handoffId !== undefined) this.handInputs(conversationId, by, handoffId);
    });
  }

  private endConversationWork(conversationId: string, end: MoveCause, reason?: RunFailureReason, hand?: () => void): void {
    this.store.transaction(() => {
      this.endMove(conversationId, end);
      // The notice of a move that failed earlier.
      clearMove(this.store, conversationId);
      hand?.();
      this.endInputs(conversationId);
      const run = this.activeRun(conversationId);
      // `recordEnd` keeps this reason for a run that ends as stopped.
      if (run && reason) this.store.db.prepare('UPDATE runs SET error = ? WHERE id = ?').run(reason, run.id);
      if (run) this.stopRun(run.id, true);
      else this.quiesceAfterCommit(conversationId);
    });
  }

  /**
   * Writes the stop to SQLite before it returns: a running run is marked to stop at its
   * next step boundary (a restart then ends it as stopped), a queued or waiting run ends.
   * The worker's stop and cleanup continue after commit. A reclaim escalates the stop.
   */
  private stopRun(runId: string, relinquishing = false): void {
    const run = this.run(runId);
    const attempt = this.attempts.get(runId);
    // A queued or waiting run whose worker holds a page ends now, as one without a worker does.
    if (run.state === 'running' || (run.state === 'queued' && attempt !== undefined && !attempt.parked)) {
      this.store.db.prepare('UPDATE runs SET stop_at_step_boundary = 1 WHERE id = ?').run(runId);
      this.discardUnfinishedCreation(run.conversation_id);
      if (attempt?.exiting) return;
      if (!attempt) {
        // A reclaim must keep mirrors out until recovery confirms the interrupted run has stopped.
        if (run.error === 'restoredElsewhere') return;
        this.quiesceAfterCommit(run.conversation_id);
        this.end(runId, 'aborted', { relinquishing });
        return;
      }
      // A reclaim keeps the mirror blocked until the opening environment has been put aside.
      if (!attempt.worker && (attempt.connecting || run.error === 'restoredElsewhere')) {
        this.store.afterCommit(() => {
          attempt.stopRequested = true;
          attempt.opening.abort();
        });
        return;
      }
      if (!attempt.startSent) {
        this.store.afterCommit(() => {
          attempt.stopRequested = true;
          attempt.opening.abort();
          this.attempts.delete(runId);
          if (attempt.worker) this.trackPreparation(run.conversation_id, this.cleanAttempt(attempt, true));
        });
        this.end(runId, 'aborted', { relinquishing });
        return;
      }
      this.store.afterCommit(() => {
        attempt.stopRequested = true;
        attempt.escalatingStop ||= run.error === 'restoredElsewhere';
        if (attempt.started) this.track(this.sendStop(attempt), fatal);
        // A worker that never answers `worker.start` ends with the time a stop gives it.
        else this.scheduleStopExit(attempt);
      });
      return;
    }
    if (run.state !== 'queued' && run.state !== 'waiting') return;
    // The end of the run sets a page's worker and environment aside.
    if (!attempt) this.quiesceAfterCommit(run.conversation_id);
    this.end(runId, 'aborted', { relinquishing });
  }

  // ── Restart ────────────────────────────────────────────────────────────

  /** Hold only this conversation out of dispatch until the driver confirms its state. */
  private inspectOnStartup(id: string): void {
    if (this.halted) return;
    this.inspecting.add(id);
    this.track(this.whilePaused(id, () => !this.halted && this.inspecting.has(id), () =>
      this.startupChecks.run(id, target => this.quiesceEnvironment(target))).then(confirmed => {
      if (!confirmed) return;
      this.inspecting.delete(id);
      if (this.halted || this.recovering) return;
      this.checkIdleEnvironment(id);
      if (this.activeRun(id)?.state === 'queued') this.pump();
    }), fatal);
  }

  /**
   * Runs the previous daemon left running resume from their saved state after the restart
   * decision; one that never saved its state starts over from its message.
   */
  private async recover(): Promise<void> {
    finishLeftWrites(this.store);
    // A stop can already be published, or a create can still lack an associated run.
    for (const id of this.environmentIds()) this.inspectOnStartup(id);
    // A retained run can be reclaimed while it is still queued for its environment. A page a
    // run waited on went with the daemon that held it.
    const interrupted = this.store.db.prepare(`SELECT r.*, EXISTS (SELECT 1 FROM approvals a WHERE a.run_id=r.id
      AND a.state='pending' AND json_extract(a.detail,'$.kind') IN ('login','verification','payment')) AS lost_page
      FROM runs r WHERE r.state='running' OR (r.state IN ('queued','waiting') AND (r.stop_at_step_boundary=1 OR lost_page))
      ORDER BY r.started_at IS NULL, r.started_at, r.rowid`).all() as unknown as (RunRow & { lost_page: number })[];
    for (const run of interrupted) await this.recoverRun(run);
  }

  private async recoverRun(run: RunRow & { lost_page?: number }): Promise<void> {
    if (run.stop_at_step_boundary) {
      // The person, or a disk check with its reason, stopped the run before the restart.
      this.end(run.id, 'aborted', { relinquishing: run.error === 'restoredElsewhere' });
      return;
    }
    if (run.compaction) {
      // It saves no step to continue from, and the person can ask again. The last thing it writes is its marker.
      const written = this.compactionWritten(run);
      if (written) this.end(run.id, 'completed', { compaction: written });
      else this.end(run.id, 'error', { error: 'The server restarted' });
      return;
    }
    if (run.end_texts === null) {
      // An attempt an earlier daemon started without synced settings recorded no texts: the
      // run ends the way such a run is refused.
      this.end(run.id, 'error', { error: SETTINGS_NOT_SYNCED });
      return;
    }
    if (run.lost_page) this.closeLostPage(run, 'serverRestarted');
    const saved = await this.runStates.load(run.conversation_id, run.id).catch((error: unknown) => {
      if (error instanceof InvalidRunState) return error;
      throw error;
    });
    const invalid = (error: Error) => this.end(run.id, 'error', { error: `The run could not recover after the restart: ${error.message}` });
    if (saved instanceof InvalidRunState) return invalid(saved);
    if (saved?.state.status === 'terminal') {
      // The worker saved its outcome and the daemon stopped before it read `run.settled`.
      const { reason, retryableLLMError } = saved.state.result;
      if (reason === 'stoppedForHandoff' && this.cancelledAtBoundary(run)) {
        await this.continueFromBoundary(run);
        return;
      }
      this.end(run.id, reason, { retryable: retryableLLMError });
      return;
    }
    // The step that opened a lost page gets its result from the restart decision.
    if (!run.lost_page && saved?.state.status === 'suspended' && pendingItems(this.store, run.id).length > 0) {
      this.suspend(run.id);
      return;
    }
    await this.applyRestartDecision(run, saved);
    // A page can be lost while a move is cancelled, with the service running: a stop may have ended the run.
    if (this.halted || this.run(run.id).state !== 'running') return;
    if (pendingItems(this.store, run.id).length > 0) {
      this.suspend(run.id);
      return;
    }
    if (this.run(run.id).environment_loss) {
      this.end(run.id, 'error', { error: ENVIRONMENT_LOST });
      return;
    }
    this.store.transaction(() => this.queueContinuation(this.run(run.id)));
  }

  /**
   * The page a run waited on is gone, with the worker or the daemon that held it. Its wait is
   * cancelled and the run is running again, so the restart decision can save the step's results.
   */
  private closeLostPage(run: RunRow, reason: 'pageClosed' | 'serverRestarted'): void {
    this.store.transaction(() => {
      dequeue(this.store, run.id);
      this.store.db.prepare("UPDATE runs SET state='running', waiting_for=NULL WHERE id=?").run(run.id);
      appendEvent(this.store, run.conversation_id, 'input.running', { runId: run.id });
      this.setConversationStatus(run.conversation_id, 'running');
      this.store.db.prepare(`UPDATE approvals SET state='cancelled', revision=revision+1, decided_at=?, detail=json_set(detail,'$.reason',?)
        WHERE run_id=? AND state='pending' AND json_extract(detail,'$.kind') IN ('login','verification','payment')`).run(this.store.now(), reason, run.id);
    });
  }

  /**
   * The restart decision (tech plan §13) for a run whose worker ended mid-step: each tool
   * of the current step without a result gets the result its case calls for, and each
   * external operation that started and never completed becomes uncertain, for the person.
   */
  private async applyRestartDecision(run: RunRow, saved: SavedRunState | null): Promise<void> {
    const started = startedOperations(this.store, run.id);
    if (saved) {
      const closed = this.store.db.prepare(`SELECT tool_use_id FROM approvals WHERE run_id=? AND state='cancelled'
        AND json_extract(detail,'$.reason')='serverRestarted'`).all(run.id);
      const closedCalls = new Set(closed.map(row => row.tool_use_id));
      const texts = this.startedRecoveryTexts(run);
      const decision = decideInterruptedTurn({
        state: saved.state,
        operation: (toolUseId) => operationState(this.store, run.id, toolUseId),
        waiting: (toolUseId) => waitsForPerson(this.store, run.id, toolUseId),
        answered: (toolUseId, call) => lookupAnswers(this.store, run.id, toolUseId, call) !== null,
        closedBrowserPage: toolUseId => closedCalls.has(toolUseId) ? texts.browserPageClosed : undefined,
        commandOutput: (toolUseId) => readCommandLog(commandOutputPath(this.store.dataDir, run.conversation_id, toolUseId)),
        texts,
      });
      if (decision.changed) await this.runStates.replace(run.conversation_id, run.id, saved.revision, decision.state);
    }
    if (started.length) {
      this.store.transaction(() => {
        for (const operation of started) markUncertain(this.store, operation.id);
        for (const expert of stoppedExperts(run)) this.refuseExpert(run.id, expert, null);
      });
    }
  }

  get shuttingDown(): boolean { return this.halted; }

  /** Close dispatch synchronously, before the daemon waits for its other writers. */
  beginShutdown(): void {
    if (this.halted) return;
    this.halted = true;
    this.shutdown.abort();
    this.refuseEnvironments();
    this.changed();
    this.stopWatchingFileOps();
    this.reminders.stop();
    this.goals.stop();
    this.startupChecks.stop();
    this.environmentCleanup.stop();
    for (const id of this.retries.keys()) this.forgetRetry(id);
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
    this.halting = promise;
    resolve(this.stopWorkers());
    return this.halting;
  }

  private async stopWorkers(): Promise<void> {
    this.beginShutdown();
    const attempts = [...this.attempts.values()];
    for (const attempt of attempts) {
      clearTimeout(attempt.stopTimer);
      attempt.opening.abort();
      attempt.browserWait?.cancel();
      attempt.browserPipe?.close();
    }
    const pending = await Promise.allSettled([...this.pausedOperations.values(), ...this.stateOperations]);
    const workers = await Promise.allSettled(attempts.map(async attempt => attempt.worker?.kill()));
    // Await the opening promise itself so a cleanup failure during startup reaches halt().
    const connections = await Promise.allSettled(attempts.filter(attempt => !attempt.exiting)
      .map(async attempt => (await attempt.connecting)?.close()));
    const work: PromiseSettledResult<void>[] = [];
    while (this.work.size) {
      const pending = [...this.work];
      work.push(...await Promise.allSettled(pending));
      for (const task of pending) this.work.delete(task);
    }
    // A killed worker skips its exit finalizer. A stopped run may already have released its slot.
    const owners = new Map(attempts.map(attempt => [attempt.conversationId, attempt]));
    work.push(...await Promise.allSettled(this.environmentIds().map(id => {
      const owner = owners.get(id);
      return owner ? this.setAsideEnvironment(owner) : this.quiesceEnvironment(id);
    })));
    this.attempts.clear();
    // An operation already in flight may have failed after beginShutdown cleared its timer.
    this.startupChecks.stop();
    this.environmentCleanup.stop();
    this.jobRecords.close();
    reportCleanupFailures([...pending, ...workers, ...connections, ...work]);
  }
}

/**
 * The run service once `RunService.start` returned. The link takes requests while it starts: a
 * method that needs the service before then answers a retryable `conversationBusy`, which saves no
 * answer, and the computer sends the same request again.
 */
export function startedRunService(get: () => RunService | undefined): () => RunService {
  return () => {
    const service = get();
    if (!service) throw new RetryableRpcFailure(RpcErrorCode.conversationBusy, 'The server is still starting; send the request again later');
    return service;
  };
}

/** The session methods that act on runs (tech plan §8.3). */
export function registerRunMethods(router: MethodRouter, get: () => RunService | undefined): void {
  router.stopping = () => get()?.shuttingDown === true;
  const runs = startedRunService(get);
  // A conversation whose handoff file changes wait for the next start takes no run request.
  const finished = (conversationId: string) => {
    rejectReservedConversationId(conversationId);
    requireFinishedFileOps(runs().store, conversationId);
  };
  type Item = 'approvals' | 'questions' | 'external_ops';
  const conversationOf = (table: Item, itemId: string): string | undefined => {
    const row = runs().store.db.prepare(`SELECT conversation_id FROM ${table} WHERE id = ?`).get(itemId);
    return row && String(row.conversation_id);
  };
  const finishedItem = (table: Item, itemId: string) => {
    const conversationId = conversationOf(table, itemId);
    if (conversationId) finished(conversationId);
  };
  const about = (kind: CommandKind) => ({ conversationId }: { conversationId: string }): CommandTarget => ({ conversationId, kind });
  // An answer to an item the server does not have changes no conversation.
  const aboutItem = (kind: CommandKind, table: Item, itemId: string): CommandTarget | undefined => {
    const conversationId = conversationOf(table, itemId);
    return conversationId ? { conversationId, kind } : undefined;
  };
  router.guard('tasks.send', ({ conversationId }) => finished(conversationId));
  router.guard('uploads.begin', ({ conversationId }) => { if (conversationId) finished(conversationId); });
  router.guard('tasks.compact', ({ conversationId }) => finished(conversationId));
  router.guard('tasks.stop', ({ conversationId }) => finished(conversationId));
  router.guard('tasks.queue', ({ conversationId }) => finished(conversationId));
  router.registerCommand('tasks.queue', about('queue'), ({ conversationId, change }) => {
    if (change.action === 'restore') runs().resumeInputs(conversationId, change.inputs);
    else if (change.action === 'resume') runs().resumeInputs(conversationId, change);
    else runs().changeInput(conversationId, change.inputId, change.action);
    return { ok: true };
  });
  router.guard('tasks.configure', ({ conversationId }) => finished(conversationId));
  router.registerCommand('tasks.configure', about('configure'), (change) => {
    runs().configure(change);
    return { ok: true };
  });
  router.onCommitted('tasks.configure', ({ conversationId }) => runs().syncPermissionMode(conversationId));
  router.guard('goals.continue', ({ conversationId }) => finished(conversationId));
  router.guard('goals.set', ({ conversationId }) => finished(conversationId));
  router.guard('goals.edit', ({ conversationId }) => finished(conversationId));
  router.guard('goals.pause', ({ conversationId }) => finished(conversationId));
  router.guard('goals.resume', ({ conversationId }) => finished(conversationId));
  router.guard('goals.clear', ({ conversationId }) => finished(conversationId));
  router.guard('approvals.decide', ({ approvalId }) => finishedItem('approvals', approvalId));
  router.guard('questions.answer', ({ questionId }) => finishedItem('questions', questionId));
  router.guard('outcomes.resolve', ({ opId }) => finishedItem('external_ops', opId));
  // The response is recorded with the change. The request awaits committed cleanup.
  router.registerCommand('tasks.stop', about('stop'), ({ conversationId, seen }, { device: { deviceId } }) => {
    if (seen !== undefined) {
      requireHere(runs().store, conversationId);
      const { stopped } = runs().stopWork(conversationId, seen, deviceId);
      confirmPlace(runs().store, conversationId);
      return new Conclusion({ ok: true, stopped });
    }
    const queuedInputs = runs().stopConversation(conversationId, deviceId);
    return { ok: true, ...(queuedInputs.length && { queuedInputs }) };
  });
  router.guard('tasks.stopExpert', ({ conversationId }) => finished(conversationId));
  router.registerCommand('tasks.stopExpert', about('expert.stop'), ({ conversationId, runId, expert }, { device: { deviceId } }) => {
    requireHere(runs().store, conversationId);
    return { ok: true, stopped: runs().stopExpert(conversationId, runId, expert, deviceId) };
  });
  router.registerCommand('goals.continue', about('goal.continue'), ({ conversationId }) => {
    runs().continueGoal(conversationId);
    return { ok: true };
  });
  router.registerCommand('goals.set', about('goal.set'), (params, { device: { deviceId } }) => {
    const { conversationId, objective, maxRounds, replacesGoalId, record, seenFact, clientRequestId } = params;
    if (!record) return runs().setGoal(params, deviceId);
    const { store } = runs();
    requireNotRevoked(store, deviceId, conversationId, record.messageId);
    requireNotMoving(store, conversationId);
    if (record.body!.content !== objective || record.attachments.length > 0 || record.digest.toLowerCase() !== digestOfInput(objective, [])) {
      throw new RpcFailure(RpcErrorCode.invalidParams, 'The record is not of this message');
    }
    const result = runs().setGoalByMessage(conversationId, { objective, maxRounds, replacesGoalId }, {
      id: record.messageId, goalId: record.goalId!, content: objective, timestamp: record.body!.timestamp, origin: record.origin, seenFact, deviceId,
      broughtBy: { deviceId, requestId: clientRequestId, kind: 'goalSet' },
    });
    if (!result.ok) {
      if (result.error === 'empty-objective') throw new RpcFailure(RpcErrorCode.invalidParams, 'The goal objective cannot be empty');
      throw goalRefused(store, conversationId, deviceId, result);
    }
    confirmPlace(store, conversationId);
    return new Conclusion({ ok: true, goal: readConversationGoal(store, conversationId)!, objectiveSent: true, messageId: record.messageId });
  });
  router.registerCommand('goals.edit', about('goal.edit'),
    ({ conversationId, goalId, objective }) => runs().editGoal(conversationId, goalId, objective));
  router.registerCommand('goals.pause', about('goal.pause'), ({ conversationId, goalId, expectNow }, { device: { deviceId } }) => {
    if (!expectNow) return runs().pauseGoal(conversationId, goalId);
    const { store } = runs();
    requireNotMoving(store, conversationId);
    const result = runs().pauseGoalAndHold(conversationId, goalId, deviceId);
    if (!result.ok) throw goalRefused(store, conversationId, deviceId, result);
    confirmPlace(store, conversationId);
    return new Conclusion({ ok: true, goal: readConversationGoal(store, conversationId) });
  });
  router.registerCommand('goals.resume', about('goal.resume'),
    ({ conversationId, goalId, extraRounds }) => runs().resumeGoal(conversationId, goalId, extraRounds));
  router.registerCommand('goals.clear', about('goal.clear'), ({ conversationId, goalId }) => runs().clearGoal(conversationId, goalId));
  router.registerCommand('approvals.decide', ({ approvalId }) => aboutItem('approval.decide', 'approvals', approvalId), ({ approvalId, revision, allow }, context) => {
    runs().decideApproval({ approvalId, revision, allow, deviceId: context.device.deviceId });
    return { ok: true };
  });
  router.registerCommand('questions.answer', ({ questionId }) => aboutItem('question.answer', 'questions', questionId), ({ questionId, revision, answer }, context) => {
    runs().answerQuestion({ questionId, revision, answer, deviceId: context.device.deviceId });
    return { ok: true };
  });
  router.registerCommand('outcomes.resolve', ({ opId }) => aboutItem('outcome.resolve', 'external_ops', opId), ({ opId, revision, choice }) => {
    runs().resolveOutcome({ opId, revision, choice });
    return { ok: true };
  });
}
