import { BROWSER_DENIAL_ABORT_CAUSE } from '../agent/browserDenialTracker';
import { getNotifier } from '@/core/ports/notifier';
import { startRun } from '@/core/ports/runLauncher';
import { getScheduleStore, type ScheduleRunRecord } from './scheduleStorePort';
import { getSchedulerHost } from './schedulerHostPort';
import { getTeamReader } from './teamReaderPort';
import { getI18n, format } from '../../i18n';
import type { ScheduledTask } from '../../types/schedule';
import type { PermissionMode } from '../permissions/permissionMode';
import type { ConfirmationInfo, FilePermissionCallback } from '../tools/registry';
import { TOOL_NAMES } from '../tools/toolNames';
import type { AbuMessage, MessageColor, OutputContext } from '../im/adapters/types';
import { buildScheduledRunPermissionCeiling } from '../permissions/runPermissionCeiling';
import {
  browserRunReportOutcomeFor,
  type BrowserRunReportSnapshot,
} from '../observability/browserRunReport';
import {
  deriveUnattendedRunOutcome,
  formatUnattendedOutcomeSummary,
  unattendedRunOutcomeMetadata,
  type UnattendedRunOutcome,
  type UnattendedRuntimeGapCode,
} from '../observability/unattendedRunOutcome';

/** How many distinct denials to quote back; beyond this the list is summarized. */
const MAX_REPORTED_DENIALS = 5;

/** task.permissionMode, falling back to the global settings mode — the same
 *  fallback registry.ts applies for a conversation carrying no mode of its
 *  own. `undefined` on the task means "follow settings", not "strictest". */
function resolveEffectivePermissionMode(task: ScheduledTask): PermissionMode {
  return task.permissionMode ?? getSchedulerHost().getPermissionMode();
}

/** Same wording chat's PermissionModeChip uses — no scheduler-only vocabulary. */
function permissionModeLabel(mode: PermissionMode): string {
  const t = getI18n();
  switch (mode) {
    case 'smart': return t.settings.permissionModeSmart;
    case 'autonomous': return t.settings.permissionModeAutonomous;
    case 'standard':
    default: return t.settings.permissionModeStandard;
  }
}

/**
 * Permission callbacks for one scheduled run, plus a recorder for whatever got
 * refused.
 *
 * There is nobody unattended to answer a confirmation, so this reuses the
 * exact gate chat itself uses instead of a scheduler-only tier vocabulary:
 * `executeTask` sets the run's conversation `permissionMode` (via
 * `setConversationPermissionMode`) to the task's mode (or leaves it unset to
 * follow the global settings mode), and `registry.ts` already reads that
 * per-conversation mode — same standard/smart/autonomous strategy, same AI
 * reviewer for 'smart' escalations. These callbacks only decide what happens
 * on the "confirm" outcome that strategy produces: whatever reaches here
 * would have popped a dialog in an interactive session, so with nobody
 * present it is an auto-deny, regardless of mode. ('smart' still gets its AI
 * reviewer pass first — a low-risk escalation there can be silently allowed
 * without ever reaching this callback; 'autonomous' still routes browser/
 * self-extension actions through this same confirm gate, per the hard floor
 * `decideOtherTool` keeps in every mode.)
 *
 * The recorder exists because of the failure mode this whole change is about:
 * a task used to run at 3am, hit a permission wall, and surface nothing but
 * "failed". Browser gating flows through the same confirmation callback (the
 * registry calls `onRequireConfirmation` with `kind: 'browser'` and the
 * origin), so per-site refusals land here too — that is what makes the
 * "blocked on example.com, authorize it in Settings" message possible without
 * a separate accounting layer.
 */
function resolveScheduledRunPermissions(
  task: ScheduledTask,
  authorizationScopeId: string,
  conversationId?: string,
): {
  commandConfirmCallback: (info: ConfirmationInfo) => Promise<boolean>;
  filePermissionCallback: FilePermissionCallback;
  blockedTools: string[];
  /**
   * F1 — the same approval destination the callback closure carries, returned
   * so the run can also publish it as trusted run context. Gates that build
   * their own seam request (the browser gate) never call the callback, so the
   * closure alone left them with nowhere to ask.
   */
  unattendedApproval: import('../permissions/unattendedConfirmation').UnattendedApprovalContext;
  getDenials: () => string[];
} {
  // The workspace gets the same rights an interactive chat conversation would
  // have in it — standard/smart/autonomous all treat "inside the authorized
  // workspace" as free read+write; the ceiling is entirely about escalations
  // (outside the workspace, risky commands, browser actions), not about
  // capping the workspace itself to read-only. Unlike the old TriggerCapability
  // tiers this model has no read-only rung, so there is nothing to restrict here.
  const host = getSchedulerHost();
  if (task.workspacePath) {
    host.authorizeWorkspace(authorizationScopeId, task.workspacePath);
  }

  // Deduplicated: an agent retrying the same blocked action ten times should
  // produce one line, not ten.
  const denials = new Set<string>();

  /*
    Where this run may ask, when its policy says「每次询问」.

    A scheduled run mints a fresh conversation every time, so the seam's
    fallback — the IM session bound to the conversation — never finds
    anything, and until this was passed, every ask in an automatic task
    refused itself with `no_binding`. The task already names a channel: the
    one its RESULTS go to. Approvals now go to the same place, addressed the
    same way (`resolveUnattendedImTarget` mirrors `pushToIMChannel`).

    Null when the task nominates no channel — the old behavior, deliberately:
    guessing a channel would route a 3am approval for someone's signed-in
    banking session into a chat they never chose.
  */
  const imTarget = host.resolveApprovalTarget(task);

  return {
    // One seam for "an unattended run needs approval" (see
    // `unattendedConfirmation.ts`) instead of a hand-rolled always-false
    // closure per entry point. The recorder below turns a refusal into a
    // user-readable line; the IM round-trip is what can now turn it into an
    // approval instead.
    commandConfirmCallback: host.createConfirmation({
      source: 'scheduler',
      ...(conversationId !== undefined ? { conversationId } : {}),
      ...(imTarget !== null ? { imTarget } : {}),
      // Names the automation in the IM prompt: a user with several tasks
      // cannot otherwise tell which one is asking.
      runLabel: task.name,
      onDenied: (reason, info) => {
        const t = getI18n();
        denials.add(
          // A refusal the gate already explained (`deniedNotice`) carries the
          // precise cause — master switch off, policy, blocked site — which is
          // strictly better than re-deriving "site not authorized" from the
          // origin alone. Name the site too when there is one, so the user
          // knows WHERE it happened as well as why.
          info.deniedNotice !== undefined
            ? (info.browserOrigin ? `${reason} (${info.browserOrigin})` : reason)
            : info.kind === 'browser' && info.browserOrigin
              ? format(t.schedule.denialBrowserSite, { origin: info.browserOrigin })
              : format(t.schedule.denialCommand, { command: info.command }),
        );
      },
    }),
    filePermissionCallback: async (request) => {
      const t = getI18n();
      denials.add(format(t.schedule.denialFile, { path: request.path }));
      return false;
    },
    // request_workspace pops a UI dialog a scheduled run can never answer.
    blockedTools: [TOOL_NAMES.REQUEST_WORKSPACE],
    // Same two values the callback above closes over — see the return type.
    unattendedApproval: {
      ...(imTarget !== null ? { imTarget } : {}),
      runLabel: task.name,
    },
    getDenials: () => Array.from(denials),
  };
}

/**
 * Turn recorded denials into the sentence appended to a failed run's result
 * text, including where to grant what was missing (plan §4.4 — say the reason
 * in the result, do not build a separate accounting UI).
 */
function describeDenials(denials: string[], mode: PermissionMode): string {
  if (denials.length === 0) return '';
  const t = getI18n();
  const shown = denials.slice(0, MAX_REPORTED_DENIALS);
  const more = denials.length - shown.length;
  const list = shown.join('; ') + (more > 0 ? format(t.schedule.denialMore, { count: String(more) }) : '');
  return format(t.schedule.denialSummary, {
    mode: permissionModeLabel(mode),
    list,
  });
}

const TICK_INTERVAL_MS = 60_000; // 60 seconds

/**
 * Consecutive most-recent failed runs (runs are unshifted, newest first).
 * Drives the fail-loud auto-pause for unattended team dispatch.
 */
export function countLeadingErrorRuns(runs: Array<{ status: string }>): number {
  let count = 0;
  for (const run of runs) {
    if (run.status === 'error') count += 1;
    else if (run.status === 'running') continue; // an unrelated in-flight run doesn't break the streak
    else break;
  }
  return count;
}

/**
 * How long a dispatch waits for the BUILT-IN browser runtime before freezing
 * this run's tool roster (issue #389).
 *
 * Long enough for the connect that races app start — spawning the child
 * process and completing the MCP handshake — on a machine busy enough to have
 * lost that race in the first place. Short enough that a runtime which will
 * never arrive costs one delayed dispatch rather than a hung 9am task: past
 * this point the run proceeds without browser tools and SAYS SO
 * (`runtimeGap`), instead of leaving the model to interpret a bare
 * "tool ... is not allowed for this agent run".
 *
 * Only the built-in server is waited on. A third-party MCP server may be
 * unreachable or user-disabled for days, and no scheduled run may sit behind
 * one.
 */
const BUILTIN_BROWSER_READY_TIMEOUT_MS = 15_000;

class SchedulerEngine {
  private intervalId: ReturnType<typeof setInterval> | null = null;
  private runningTasks = new Set<string>();

  start() {
    if (this.intervalId) return;
    console.log('[Scheduler] Engine started');
    // Run an initial tick immediately to catch missed tasks
    this.tick();
    this.intervalId = setInterval(() => this.tick(), TICK_INTERVAL_MS);
  }

  stop() {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
      console.log('[Scheduler] Engine stopped');
    }
  }

  private tick() {
    const now = Date.now();
    const dueTasks = getScheduleStore().list().filter(
      (task) => task.status === 'active' && task.nextRunAt !== undefined && task.nextRunAt <= now
        && !task.runs.some((run) => run.status === 'running'),
    );

    for (const task of dueTasks) {
      void this.runTask(task, task.catchupPending === true);
    }
  }

  /** Team schedules fail loud: two consecutive failed runs pause the schedule
   *  instead of quietly burning money (product decision 2026-09-01). */
  private autoPauseTeamScheduleAfterRepeatedFailures(task: ScheduledTask): void {
    if (!task.teamId) return;
    const store = getScheduleStore();
    const fresh = store.get(task.id);
    if (fresh && countLeadingErrorRuns(fresh.runs) >= 2) {
      store.upsert({ ...fresh, status: 'paused', nextRunAt: undefined, catchupPending: undefined, updatedAt: Date.now() });
      getSchedulerHost().notifyTaskError(format(getI18n().schedule.teamAutoPaused, { name: task.name }));
    }
  }

  /** A strict team ("confirm the split first") has nobody to confirm during a
   *  scheduled run, so report_plan auto-approves (memoryTools.ts). Say so once
   *  the run delivers, instead of letting the skipped confirmation pass silently. */
  private notifyStrictTeamSkippedConfirmation(task: ScheduledTask): void {
    if (!task.teamId) return;
    const team = getTeamReader().get(task.teamId);
    if (!team || team.requirePlanApproval !== true) return;
    const message = format(getI18n().schedule.teamPlanUnconfirmed, { name: task.name, team: team.name });
    const host = getSchedulerHost();
    host.notifyTeamRunUnconfirmed(message);
    host.showToast({ type: 'info', title: message });
  }

  private async runTask(task: ScheduledTask, catchup: boolean) {
    if (this.runningTasks.has(task.id)) return;
    this.runningTasks.add(task.id);
    try {
      await this.executeTask(task, catchup);
    } finally {
      this.runningTasks.delete(task.id);
    }
  }

  private async executeTask(task: ScheduledTask, catchup: boolean) {
    console.log(`[Scheduler] Executing task: ${task.name} (${task.id})`);
    const host = getSchedulerHost();

    // F1.4 (batch 1, observation only): planned-vs-actual trigger drift.
    // `task.nextRunAt` must be read here, before completeRun/errorRun
    // recompute it for the task's NEXT occurrence — this is the slot that
    // made the task due for THIS run. No nextRunAt (e.g. a bare "run now" on
    // a task not currently due) means there's nothing to compare against.
    // Token cost is intentionally left unset — see docs/plans/
    // 2026-09-01-browser-batch1-observability.md's delivery notes: neither
    // the main agent loop nor ScheduledTask exposes a per-run token figure
    // today (ConversationMeta.totalCost is declared but never written), so
    // this batch reports drift only rather than inventing a ledger.
    if (typeof task.nextRunAt === 'number') {
      host.recordDrift(task.id, task.nextRunAt, Date.now());
    }

    const scheduleStore = getScheduleStore();
    const startedAt = Date.now();
    const taskLabel = catchup ? format(getI18n().schedule.catchupTaskName, { name: task.name }) : task.name;
    const outputTask = catchup ? { ...task, name: taskLabel } : task;
    const timeStr = new Date(startedAt).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
    const conversationId = host.createConversation(task, `[定时] ${taskLabel} - ${timeStr}`);

    // Start run tracking
    const run: ScheduleRunRecord = {
      id: startedAt.toString(36) + Math.random().toString(36).substring(2, 8),
      scheduledTaskId: task.id,
      conversationId,
      startedAt,
      status: 'running',
      ...(catchup ? { catchup: true } : {}),
    };
    scheduleStore.appendRun(run);

    // Build the prompt
    let prompt = task.prompt;
    if (task.skillName) {
      prompt = `/${task.skillName} ${prompt}`;
    }

    const authorizationScopeId = host.createAuthorizationScope(
      resolveEffectivePermissionMode(task) === 'autonomous'
        ? { shell: 'full' }
        : undefined,
    );

    /**
     * U7 — the run report's window boundary (Ruling 2).
     *
     * Captured HERE, before a single tool can fire, and never from a clock:
     * `getBrowserSignalCursor()` is a process-monotonic counter, so the
     * boundary holds across an NTP step, a DST change, and a second run of the
     * same task landing in the same conversation. Slicing by conversation
     * alone would let last night's actions into tonight's report.
     */
    const browserSignalCursor = host.getBrowserSignalCursor();
    /**
     * What the card will say the run's ending was. Starts at 'error' so an
     * exception thrown anywhere below still produces an honest card rather
     * than none — a run that blew up is exactly the one worth reporting.
     */
    let reportOutcome = browserRunReportOutcomeFor('error', false);
    /**
     * Built ONCE per run, read twice: by the IM summary below (which must go
     * out before the card is appended — see the `finally`) and by the card
     * itself. One aggregation, so the two can never describe the same run
     * differently.
     */
    let report: BrowserRunReportSnapshot | null | undefined;
    /**
     * One ending per run.
     *
     * The delivering branch pushes, and then keeps going — toasts, desktop
     * notification, i18n lookups. Anything throwing in there lands in the
     * outer `catch`, which would push a SECOND message saying the run failed,
     * directly under the one that said it worked. Nothing on that stretch
     * throws today (reviewed call by call), which is exactly why this is a
     * one-line latch rather than a restructure.
     */
    let outcomePushed = false;
    /**
     * A capability the host could not give this run, decided before the first
     * tool call. Declared out here because BOTH endings report it: the outcome
     * built in `try`, and the one the outer `catch` builds when the run blew
     * up after dispatching without the browser.
     */
    let runtimeGap: UnattendedRuntimeGapCode | undefined;
    try {
      // Everything after scope creation belongs inside this lifecycle owner.
      // Tool discovery and permission initialization can throw synchronously;
      // the finally below must still dispose the scope and release runningTasks.
      const permissions = resolveScheduledRunPermissions(task, authorizationScopeId, conversationId);
      /**
       * #389 — take the roster snapshot AFTER the host has settled, not during.
       *
       * The ceiling below is "a reachability snapshot, not a new grant", and
       * that is the right posture; the bug was WHEN it was taken.
       * `schedulerEngine.start()` ticks immediately to catch up missed tasks,
       * and `abu-browser` connects asynchronously after every renderer load —
       * so an overdue browser task at app start could freeze "no browser
       * exists" into its whole lifetime and report it only as a tool error the
       * model cannot act on. It never retried, and the runtime was up seconds
       * later.
       *
       * `runAgentLoopDispatched` already awaits exactly this readiness a few
       * lines below (for every entry point); the fix is to do it BEFORE the
       * snapshot rather than after it. Bounded, and a timeout is reported as
       * `runtimeGap` on the run's ending rather than silently frozen in.
       *
       * NOT solved by refreshing the roster mid-run: the ceiling's whole
       * contract is that it is frozen at dispatch and may only remove
       * authority. Widening it while a run is in flight is a different (and
       * much larger) security question than this bug.
       */
      const browserReadiness = await host.waitForBrowserTools({
        timeoutMs: BUILTIN_BROWSER_READY_TIMEOUT_MS,
      });
      if (browserReadiness === 'not-ready') {
        runtimeGap = 'browser-tools-not-ready';
        console.warn(
          `[Scheduler] Built-in browser not ready within ${BUILTIN_BROWSER_READY_TIMEOUT_MS}ms — running without browser tools: ${task.name}`,
        );
      }
      const runPermissionCeiling = buildScheduledRunPermissionCeiling(host.getToolNames());
      // Builder output is deeply frozen. AgentLoopOptions predates immutable
      // rosters and types this field as mutable, but no consumer mutates it;
      // keep the exact frozen host snapshot at both authorization boundaries.
      const allowedTools = runPermissionCeiling.allowedTools as string[];

      const result = await startRun({
        conversationId,
        message: prompt,
        hidden: false,
        source: 'schedule',
        ...(task.permissionMode ? { permissionMode: task.permissionMode } : {}),
      }, {
        commandConfirmCallback: permissions.commandConfirmCallback,
        filePermissionCallback: permissions.filePermissionCallback,
        blockedTools: permissions.blockedTools,
        allowedTools,
        authorizationScopeId,
        runPermissionCeiling,
        // F1 — published on the run so the browser gate can ask the task's own
        // chat. The callback above carries the identical values for the gates
        // that DO go through it; this is the same fact, on the channel the
        // browser gate can actually read.
        unattendedApproval: permissions.unattendedApproval,
        // The tick started this run, not a person — unattended even if the
        // user later types into the same conversation (that send is theirs).
        initiatedBy: 'automation',
      });

      if (result.reason === 'queued') return;

      const abortedByBrowserDenials =
        result.reason === 'aborted' && result.abortCause === BROWSER_DENIAL_ABORT_CAUSE;
      reportOutcome = browserRunReportOutcomeFor(result.reason, abortedByBrowserDenials);
      report = host.buildBrowserReport({
        conversationId,
        sinceSeq: browserSignalCursor,
        outcome: reportOutcome,
      });
      const runOutcome = deriveUnattendedRunOutcome({
        reason: result.reason,
        abortedByBrowserDenials,
        report,
        ...(runtimeGap ? { runtimeGap } : {}),
      });

      // max_turns hit the cap but still produced a usable (partial) answer — deliver
      // it like a completion, just flagged as possibly incomplete, rather than
      // silently dropping the output. (no_progress / error / aborted have no usable
      // output, so they skip the ANSWER below — but not the summary: F7.)
      if (result.reason === 'completed' || result.reason === 'max_turns') {
        const incomplete = result.reason === 'max_turns';
        scheduleStore.updateRun(run.id, { status: 'completed', completedAt: Date.now() });

        // Push results to IM channel if configured
        if (task.outputChannelId) {
          await this.pushToIMChannel(outputTask, conversationId, runOutcome);
          outcomePushed = true;
        }
        this.notifyStrictTeamSkippedConfirmation(task);

        const t = getI18n();
        if (incomplete) {
          // Delivered, but warn the cap was reached.
          host.showToast({
            type: 'info',
            title: format(t.schedule.taskCompleted, { name: taskLabel }),
            message: 'Reached the turn limit — result may be incomplete',
          });
          console.log(`[Scheduler] Task hit turn limit (partial result delivered): ${task.name}`);
        } else {
          getNotifier().notify({ kind: 'scheduleDone', conversationId, text: taskLabel });
          console.log(`[Scheduler] Task completed: ${task.name}`);
        }
      } else {
        // aborted, error, or no_progress (degenerate output) — no delivery; mark the
        // run with a reason-specific message instead of "Unknown error".
        // An abort the RUN issued is not the same event as a user pressing
        // Stop, and the run history has to say which: a task that stopped
        // itself after consecutive browser refusals reads as a bare
        // "cancelled" otherwise, and the one fact that explains it — the
        // abort cause — has no reader anywhere.
        const baseError = result.error ?? (
          result.reason === 'aborted'
            ? (result.abortCause === BROWSER_DENIAL_ABORT_CAUSE
              ? getI18n().schedule.abortedBrowserDenials
              : 'Task was cancelled')
          : result.reason === 'no_progress' ? 'Stopped: the model produced no usable tool calls'
          : 'Unknown error'
        );
        // A task that failed after being blocked used to read as a bare
        // "failed". Say what was refused and at which tier, so the run history
        // carries the fix instead of the user having to guess.
        const errorMsg = baseError + describeDenials(
          permissions.getDenials(),
          resolveEffectivePermissionMode(task),
        );
        scheduleStore.updateRun(run.id, { status: 'error', completedAt: Date.now(), error: errorMsg });
        /**
         * F7 — the ending reaches the user WHERE THEY ARE.
         *
         * There is no answer to deliver on this branch (that is why it does
         * not extract the conversation's last message), but "no usable
         * output" and "say nothing" were wrongly the same decision: a task
         * bound to an IM channel used to go completely silent on every
         * failing terminal, which in IM is indistinguishable from never
         * having run. The desktop notification below is not a substitute —
         * 9am unattended runs exist precisely because nobody is at the
         * machine.
         */
        if (task.outputChannelId) {
          await this.pushOutcomeToIMChannel(outputTask, runOutcome);
          outcomePushed = true;
        }
        if (result.reason === 'error' || result.reason === 'no_progress' || result.reason === 'awaiting_user') {
          host.notifyTaskError(taskLabel);
        }
        this.autoPauseTeamScheduleAfterRepeatedFailures(task);
        const t = getI18n();
        host.showToast({
          type: result.reason === 'aborted' ? 'info' : 'error',
          title: format(result.reason === 'aborted' ? t.schedule.taskCompleted : t.schedule.taskError, { name: taskLabel }),
          message: result.reason === 'aborted' ? undefined : errorMsg.slice(0, 100),
        });
        console.log(`[Scheduler] Task ${result.reason}: ${task.name}`, result.error ?? '');
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      scheduleStore.updateRun(run.id, { status: 'error', completedAt: Date.now(), error: errorMsg });
      // Same F7 reasoning as the else branch above. `reportOutcome` is still
      // the 'error' it was initialized to, which is exactly what this is.
      report = host.buildBrowserReport({
        conversationId,
        sinceSeq: browserSignalCursor,
        outcome: reportOutcome,
      });
      if (task.outputChannelId && !outcomePushed) {
        await this.pushOutcomeToIMChannel(
          outputTask,
          deriveUnattendedRunOutcome({
            reason: 'error',
            abortedByBrowserDenials: false,
            report,
            ...(runtimeGap ? { runtimeGap } : {}),
          }),
        );
        // No latch here: this IS the last statement that can push.
      }
      host.notifyTaskError(taskLabel);
      this.autoPauseTeamScheduleAfterRepeatedFailures(task);
      const t = getI18n();
      host.showToast({
        type: 'error',
        title: format(t.schedule.taskError, { name: taskLabel }),
        message: errorMsg.slice(0, 100),
      });
      console.error(`[Scheduler] Task error: ${task.name}`, err);
    } finally {
      /**
       * U7 — the morning report.
       *
       * In `finally` on purpose, for two reasons. It runs for EVERY terminal:
       * a run that failed, was stopped, or aborted itself after repeated
       * refusals is precisely the run the user needs an explanation for, and
       * only the success branch used to write anything into the conversation
       * at all. And it runs AFTER `pushToIMChannel`, whose `last_message`
       * extraction would otherwise pick up this (deliberately text-less) card
       * instead of the answer the task produced.
       *
       * Emits nothing when the run never touched the browser.
       *
       * F7 — the snapshot itself was built earlier (in `try`, or in `catch`),
       * because the IM summary is derived from it and has to go out before
       * this line appends the card. Same object, both surfaces.
       */
      host.appendBrowserReport({ conversationId, report: report ?? null });
      host.disposeAuthorizationScope(authorizationScopeId);
    }
  }

  async runNow(taskId: string) {
    const task = getScheduleStore().get(taskId);
    if (!task) {
      console.warn(`[Scheduler] Task not found: ${taskId}`);
      return;
    }
    if (this.runningTasks.has(taskId) || task.runs.some((run) => run.status === 'running')) {
      console.warn(`[Scheduler] Task already running: ${taskId}`);
      return;
    }
    await this.runTask(task, false);
  }

  isTaskRunning(taskId: string): boolean {
    return this.runningTasks.has(taskId);
  }

  private async pushToIMChannel(
    task: ScheduledTask,
    conversationId: string,
    outcome: UnattendedRunOutcome,
  ) {
    const context: OutputContext = {
      triggerName: task.name,
      aiResponse: '',
      timestamp: new Date().toLocaleString('zh-CN'),
    };

    const baseOutput = {
      enabled: true as const,
      target: 'im_channel' as const,
      outputChannelId: task.outputChannelId,
      extractMode: 'last_message' as const,
    };

    const answer = getSchedulerHost().output.buildMessage(conversationId, baseOutput, context);
    /**
     * F7 — the ending goes in front of the answer, then a blank line.
     *
     * One line on the common path (a run that worked is just its label). A run
     * that left the user something to do gets a second 「接下来：…」 line, which
     * is the whole point of saying anything at all — the earlier comment here
     * claimed "one line, never more", and the next person would have
     * "fixed" the behavior to match it.
     */
    const message: AbuMessage = {
      ...answer,
      content: `${formatUnattendedOutcomeSummary(outcome, getI18n())}\n\n${answer.content}`,
      // The same ending as data (F8-3). A scheduled task always delivers to a
      // chat, so the sentence above is what a person reads; this is here so
      // every channel carries the fact in one shape.
      metadata: { ...answer.metadata, ...unattendedRunOutcomeMetadata(outcome) },
    };

    await this.sendToTaskChats(task, baseOutput, message);
  }

  /**
   * F7 — the ending, with no answer attached.
   *
   * Used by every terminal that produces nothing to deliver (error, stopped,
   * no progress, and the outer catch). It deliberately does NOT read the
   * conversation: `last_message` on a failed run pulls whatever half-thought
   * the model stopped on, which reads like an answer and is not one. The
   * summary is built from closed codes and local counts only.
   *
   * Never throws: it is called from the failure paths, including the catch
   * block, and a notification about a failure must not become a second one.
   */
  private async pushOutcomeToIMChannel(task: ScheduledTask, outcome: UnattendedRunOutcome) {
    /*
      A channel the user switched OFF is not somewhere to push a failure
      notice. `outputSender.sendViaIMChannel` has no `enabled` check
      (`approvalTarget.ts` records the same gap on the approval side), so
      without this the one action a user has for "stop talking to me here"
      would be ignored by the newest, chattiest thing pushed to it — a failing
      task now speaks on EVERY tick.
    */
    if (!getSchedulerHost().isOutputChannelEnabled(task.outputChannelId)) {
      console.warn(`[Scheduler] Outcome push skipped — channel disabled: ${task.name}`);
      return;
    }
    try {
      const color: MessageColor = outcome.code === 'stopped' ? 'info' : 'warning';
      const message: AbuMessage = {
        content: formatUnattendedOutcomeSummary(outcome, getI18n()),
        title: task.name,
        color,
        footer: `Abu AI · ${new Date().toLocaleString('zh-CN')}`,
        metadata: unattendedRunOutcomeMetadata(outcome),
      };
      await this.sendToTaskChats(
        task,
        {
          enabled: true as const,
          target: 'im_channel' as const,
          outputChannelId: task.outputChannelId,
          extractMode: 'last_message' as const,
        },
        message,
        { quiet: true },
      );
    } catch (err) {
      console.warn(`[Scheduler] Outcome push failed for ${task.name}`, err);
    }
  }

  /** Send one built message to every chat / user the task names. */
  private async sendToTaskChats(
    task: ScheduledTask,
    baseOutput: {
      enabled: true;
      target: 'im_channel';
      outputChannelId: string | undefined;
      extractMode: 'last_message';
    },
    message: AbuMessage,
    options: { quiet?: boolean } = {},
  ) {
    // Collect all targets: group chats + DM users
    const targets: { id: string; receiveIdType?: 'chat_id' | 'open_id' }[] = [];

    if (task.outputChatIds) {
      for (const id of task.outputChatIds.split(',').map((s) => s.trim()).filter(Boolean)) {
        targets.push({ id, receiveIdType: 'chat_id' });
      }
    }
    if (task.outputUserIds) {
      for (const id of task.outputUserIds.split(',').map((s) => s.trim()).filter(Boolean)) {
        targets.push({ id, receiveIdType: 'open_id' });
      }
    }

    if (targets.length === 0) {
      console.warn(`[Scheduler] No chat/user IDs configured for ${task.name}, skipping push`);
      return;
    }

    // Send to all targets
    const output = getSchedulerHost().output;
    const results = await Promise.allSettled(
      targets.map((t) =>
        output.send(
          { ...baseOutput, outputChatId: t.id },
          message,
          undefined,
          t.receiveIdType,
        )
      )
    );

    const failures = results.filter(
      (r) => r.status === 'rejected' || (r.status === 'fulfilled' && !r.value.success)
    );

    if (failures.length === 0) {
      console.log(`[Scheduler] Result pushed to ${targets.length} target(s): ${task.name}`);
    } else {
      console.warn(`[Scheduler] IM push: ${targets.length - failures.length}/${targets.length} succeeded for ${task.name}`);
      // `quiet` for the outcome-only push: the run already raised its own
      // failure toast and desktop notification, and a second red toast saying
      // the failure NOTICE failed is noise stacked on noise.
      if (!options.quiet) {
        const t = getI18n();
        getSchedulerHost().showToast({
          type: 'error',
          title: format(t.schedule.taskCompleted, { name: task.name }),
          message: t.schedule.outputPushFailed,
        });
      }
    }
  }
}

// Singleton instance
export const schedulerEngine = new SchedulerEngine();
