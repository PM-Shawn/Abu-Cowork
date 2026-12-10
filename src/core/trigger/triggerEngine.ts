import { getNotifier } from '@/core/ports/notifier';
import { startRun } from '@/core/ports/runLauncher';
import { generateId } from '@/lib/utils';
import { BROWSER_DENIAL_ABORT_CAUSE } from '../agent/browserDenialTracker';
import { buildTriggerRunPermissionCeiling } from '../permissions/runPermissionCeiling';
import {
  browserRunReportOutcomeFor,
  type BrowserRunReportSnapshot,
} from '../observability/browserRunReport';
import {
  deriveUnattendedRunOutcome,
  formatUnattendedOutcomeLine,
  formatUnattendedOutcomeSummary,
  unattendedRunOutcomeMetadata,
  type UnattendedRunOutcome,
} from '../observability/unattendedRunOutcome';
import type { AbuMessage, MessageColor, OutputContext } from '../im/adapters/types';
import type { Trigger, TriggerEventPayload, TriggerRun } from '../../types/trigger';
import type { IMReplyContext } from '../../types/im';
import type { NormalizedIMMessage } from '../im/inboundRouter';
import { getI18n } from '../../i18n';
import { cacheTriggerContext } from '../im/triggerContextCache';
import { getChannelReader } from './channelReaderPort';
import { getTriggerHost } from './triggerHostPort';
import { getTriggerStore, type TriggerStore } from './triggerStorePort';

export { resolveTriggerBindAddress } from './triggerHostPort';

/** Simple glob matching: supports * and ? */
function matchGlob(str: string, pattern: string): boolean {
  const regex = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${regex}$`, 'i').test(str);
}

// Simple string hash for debounce deduplication
function simpleHash(str: string): string {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) - hash) + str.charCodeAt(i);
    hash |= 0;
  }
  return hash.toString(36);
}

/**
 * May the run's ending be spliced into the message body?
 *
 * Batch-8 ruling (F8-3). Two payload shapes are the USER's, not ours:
 *
 * - a **webhook** body is consumed by a program. Before this batch, "a POST
 *   arrived" meant "the run delivered"; prose in `content` on top of that
 *   breaks a `JSON.parse(body.content)` reader outright.
 * - a **`custom_template`** payload is written literally by the user
 *   (`CustomAdapter.formatOutbound` passes `content` through untouched), so
 *   anything we prepend lands inside a body they designed.
 *
 * Both still learn the ending — as `metadata`, and for templates as the
 * opt-in `$RUN_OUTCOME` variable. Only a chat a person reads gets the
 * sentence, because only there does the sentence help.
 */
function prefixesOutcomeIntoContent(output: Trigger['output']): boolean {
  return output?.target === 'im_channel' && output.extractMode !== 'custom_template';
}

const MAX_CONCURRENT_TRIGGERS = 5;
const MAX_RETRY_ATTEMPTS = 3;
const MAX_DEBOUNCE_CACHE_SIZE = 10_000;

class TriggerEngine {
  private runningTriggers = new Set<string>();
  private debounceCache = new Map<string, number>(); // "triggerId:hash" → timestamp
  private unlistenHttp: (() => void) | null = null;
  private debounceCleanupInterval: ReturnType<typeof setInterval> | null = null;
  private serverPort: number | null = null;
  private fileWatchers = new Map<string, () => void>(); // triggerId → unwatch
  private cronTimers = new Map<string, ReturnType<typeof setInterval>>(); // triggerId → timer
  private imTriggersMap = new Map<string, Set<string>>(); // "channelId" → Set<triggerId>
  private unsubscribeStore: (() => void) | null = null;

  async start() {
    const host = getTriggerHost();
    if (!host.supportsSourceWatchers()) return;
    console.log('[Trigger] Engine starting...');

    const http = await host.startHttpSource(
      (triggerId, payload) => { void this.handleEvent(triggerId, payload); },
    );
    this.serverPort = http.port;
    this.unlistenHttp = http.stop;

    // IM inbound events are handled by inboundDispatcher (single dispatcher pattern)

    // Start file watchers, cron timers, and IM listeners for existing triggers
    this.setupSourceWatchers();

    // Subscribe to store changes to manage file/cron watchers dynamically
    // Only react to trigger addition/removal, status changes, and source config changes
    this.unsubscribeStore = host.watchTriggerChanges((triggers, previousTriggers) => {
      const currentIds = new Set(Object.keys(triggers));
      const prevIds = new Set(Object.keys(previousTriggers));

      // Removed triggers — stop their watchers
      for (const id of prevIds) {
        if (!currentIds.has(id)) {
          this.stopSourceWatcher(id);
        }
      }

      // Added or changed triggers — only check source/status fields
      for (const id of currentIds) {
        const trigger = triggers[id];
        const prev = previousTriggers[id];

        if (!prev) {
          if (trigger.status === 'active') this.startSourceWatcher(trigger);
        } else if (trigger.status !== prev.status) {
          if (trigger.status === 'active') {
            this.startSourceWatcher(trigger);
          } else {
            this.stopSourceWatcher(id);
          }
        } else if (trigger.source !== prev.source) {
          // Immer produces new references on change, so identity check is sufficient
          this.stopSourceWatcher(id);
          if (trigger.status === 'active') this.startSourceWatcher(trigger);
        }
      }
    });

    // Periodically clean up expired debounce entries (every 5 minutes)
    this.debounceCleanupInterval = setInterval(() => {
      const now = Date.now();
      for (const [key, timestamp] of this.debounceCache) {
        // Remove entries older than 1 hour
        if (now - timestamp > 3_600_000) {
          this.debounceCache.delete(key);
        }
      }
    }, 300_000);

    console.log('[Trigger] Engine started');
  }

  stop() {
    this.unlistenHttp?.();
    this.unlistenHttp = null;

    if (this.debounceCleanupInterval) {
      clearInterval(this.debounceCleanupInterval);
      this.debounceCleanupInterval = null;
    }

    // Clean up file watchers
    for (const [id, unwatch] of this.fileWatchers) {
      unwatch();
      console.log(`[Trigger] Stopped file watcher: ${id}`);
    }
    this.fileWatchers.clear();

    // Clean up cron timers
    for (const [id, timer] of this.cronTimers) {
      clearInterval(timer);
      console.log(`[Trigger] Stopped cron timer: ${id}`);
    }
    this.cronTimers.clear();

    // Unsubscribe from store
    this.unsubscribeStore?.();
    this.unsubscribeStore = null;

    this.runningTriggers.clear();
    this.debounceCache.clear();
    this.imTriggersMap.clear();
    this.serverPort = null;

    console.log('[Trigger] Engine stopped');
  }

  getServerPort(): number | null {
    return this.serverPort;
  }

  // ── Event handling ──

  async handleEvent(triggerId: string, payload: TriggerEventPayload, options?: { skipChecks?: boolean; _retryCount?: number }) {
    const store = getTriggerStore();
    const trigger = store.get(triggerId);
    const skipChecks = options?.skipChecks ?? false;
    const retryCount = options?._retryCount ?? 0;

    if (!trigger) {
      console.warn(`[Trigger] Unknown trigger ID: ${triggerId}`);
      return;
    }

    if (!skipChecks && trigger.status !== 'active') {
      console.log(`[Trigger] Trigger ${triggerId} is paused, skipping`);
      return;
    }

    // Event summary for skipped run records
    const eventSummary = JSON.stringify(payload.data).slice(0, 200);

    if (!skipChecks) {
      // 1. Quiet hours check
      if (this.isQuietHours(trigger)) {
        console.log(`[Trigger] Quiet hours active for ${trigger.name}, skipping`);
        return;
      }

      // 2. Filter check
      if (!this.matchFilter(trigger, payload)) {
        console.log(`[Trigger] Filter not matched for ${trigger.name}`);
        this.appendSkippedRun(store, triggerId, 'filtered', eventSummary);
        return;
      }

      // 3. Debounce check
      if (this.isDebounced(trigger, payload)) {
        console.log(`[Trigger] Debounced for ${trigger.name}`);
        this.appendSkippedRun(store, triggerId, 'debounced', eventSummary);
        return;
      }
    }

    // 4. Prevent concurrent execution of same trigger — retry with backoff (max 3 times)
    if (this.runningTriggers.has(triggerId)) {
      if (retryCount >= MAX_RETRY_ATTEMPTS) {
        console.log(`[Trigger] Max retries reached for ${trigger.name}, dropping event`);
        return;
      }
      const delay = 5000 * (retryCount + 1); // 5s, 10s, 15s
      console.log(`[Trigger] Already running: ${trigger.name}, retry ${retryCount + 1}/${MAX_RETRY_ATTEMPTS} in ${delay / 1000}s`);
      setTimeout(() => this.handleEvent(triggerId, payload, { ...options, _retryCount: retryCount + 1 }), delay);
      return;
    }

    // 5. Global concurrency limit
    if (this.runningTriggers.size >= MAX_CONCURRENT_TRIGGERS) {
      if (retryCount >= MAX_RETRY_ATTEMPTS) {
        console.log(`[Trigger] Concurrency limit reached, dropping event for ${trigger.name}`);
        return;
      }
      const delay = 5000 * (retryCount + 1);
      console.log(`[Trigger] Concurrency limit (${MAX_CONCURRENT_TRIGGERS}), retry ${retryCount + 1}/${MAX_RETRY_ATTEMPTS} in ${delay / 1000}s`);
      setTimeout(() => this.handleEvent(triggerId, payload, { ...options, _retryCount: retryCount + 1 }), delay);
      return;
    }

    // 6. Execute
    this.runningTriggers.add(triggerId);

    try {
      await this.executeAction(store, trigger, payload);
    } finally {
      this.runningTriggers.delete(triggerId);
    }
  }

  // ── Execution ──

  private appendSkippedRun(
    store: TriggerStore,
    triggerId: string,
    status: 'filtered' | 'debounced',
    eventSummary: string,
  ) {
    const now = Date.now();
    store.appendRun({
      id: generateId(),
      triggerId,
      conversationId: '',
      startedAt: now,
      completedAt: now,
      status,
      eventSummary,
    });
  }

  private async executeAction(store: TriggerStore, trigger: Trigger, payload: TriggerEventPayload) {
    console.log(`[Trigger] Executing: ${trigger.name} (${trigger.id})`);

    const host = getTriggerHost();

    // Determine workspace path: explicit config > file source path > null
    let workspacePath = trigger.action.workspacePath ?? null;
    if (!workspacePath && trigger.source.type === 'file') {
      workspacePath = trigger.source.path;
    }

    const timeStr = new Date().toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
    const conversationId = host.createConversation(trigger, workspacePath, `[Trigger] ${trigger.name} - ${timeStr}`);

    // Event summary for run history (truncate to 200 chars)
    const eventSummary = JSON.stringify(payload.data).slice(0, 200);

    // Start run tracking
    const run: TriggerRun = {
      id: generateId(),
      triggerId: trigger.id,
      conversationId,
      startedAt: Date.now(),
      status: 'running',
      eventSummary,
    };
    store.appendRun(run);

    // Build prompt with $EVENT_DATA substitution
    let prompt = trigger.action.prompt;
    const eventDataStr = JSON.stringify(payload.data, null, 2);
    prompt = prompt.replace(/\$EVENT_DATA/g, eventDataStr);

    // Append no-followup instruction for IM triggers (single-turn, no interactive Q&A)
    if (trigger.source.type === 'im') {
      prompt += '\n\n（注意：这是自动触发器任务，请直接给出完整结果，不要反问用户或等待确认。）';
    }

    // Prepend skill if configured
    if (trigger.action.skillName) {
      prompt = `/${trigger.action.skillName} ${prompt}`;
    }

    // Resolve permission callbacks based on trigger's capability level.
    // Permissions are declared at creation time — no runtime dialogs.
    // Pass resolved workspacePath so it gets pre-authorized for file access.
    const actionWithWorkspace = workspacePath
      ? { ...trigger.action, workspacePath }
      : trigger.action;
    const authorizationScopeId = host.createAuthorizationScope(
      (actionWithWorkspace.capability ?? 'read_tools') === 'full'
        ? { shell: 'full' }
        : undefined,
    );

    // U7 — same run-report window the scheduler captures, for the same reason
    // (Ruling 2): a monotonic cursor, taken before any tool can fire.
    const browserSignalCursor = host.getBrowserSignalCursor();
    let reportOutcome = browserRunReportOutcomeFor('error', false);
    /** F7 — built once, read by the IM summary and by the card. */
    let report: BrowserRunReportSnapshot | null | undefined;
    /** One ending per run — see the scheduler's copy for why this latch. */
    let outcomePushed = false;

    try {
      /*
        Where this run may ask when its policy says「每次询问」— the trigger's
        own IM output binding, i.e. the chat its results already go to. A
        trigger run binds no IM session to its conversation, so without this
        the seam has nowhere to ask and refuses with `no_binding`.

        Only for `target: 'im_channel'`: a webhook is a one-way URL with
        nobody behind it to answer.
      */
      const approvalTarget =
        trigger.output?.enabled === true && trigger.output.target === 'im_channel'
          ? getChannelReader().resolveApprovalTarget(trigger.output)
          : null;
      const callbacks = host.resolveTriggerCallbacks(actionWithWorkspace, {
        authorizationScopeId,
        conversationId,
        ...(approvalTarget !== null ? { imTarget: approvalTarget } : {}),
        runLabel: trigger.name,
      });
      const result = await startRun({ conversationId, message: prompt, hidden: true, source: 'trigger' }, {
        commandConfirmCallback: callbacks.commandConfirmCallback,
        filePermissionCallback: callbacks.filePermissionCallback,
        blockedTools: callbacks.blockedTools,
        allowedTools: callbacks.allowedTools,
        authorizationScopeId,
        runPermissionCeiling: buildTriggerRunPermissionCeiling(actionWithWorkspace),
        // F1 — the same target `resolveTriggerCallbacks` closes over, also
        // published as run context: the browser gate builds its own seam
        // request and never calls that callback, so without this a triggered
        // browser 「每次询问」 refused itself as `no_binding`.
        unattendedApproval: {
          ...(approvalTarget !== null ? { imTarget: approvalTarget } : {}),
          runLabel: trigger.name,
        },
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
      });

      // max_turns hit the cap but still produced a usable (partial) reply — fall
      // through and deliver it (just flagged below), rather than dropping the
      // output. aborted / error / no_progress have no usable output → mark the run
      // and skip the ANSWER — but not the summary (F7: the scheduler's copy of
      // this branch explains why silence is not an option here either).
      if (result.reason !== 'completed' && result.reason !== 'max_turns') {
        const errorMsg = result.error ?? (
          result.reason === 'aborted' ? 'Trigger was cancelled'
          : result.reason === 'no_progress' ? 'Stopped: the model produced no usable tool calls'
          : 'Unknown error'
        );
        store.updateRun(run.id, { status: 'error', completedAt: Date.now(), error: errorMsg });
        console.log(`[Trigger] ${result.reason}: ${trigger.name}`, result.error ?? '');
        await this.pushOutcome(trigger, runOutcome, payload);
        outcomePushed = true;
        return;
      }
      if (result.reason === 'max_turns') {
        console.log(`[Trigger] hit turn limit (partial result delivered): ${trigger.name}`);
      }

      store.updateRun(run.id, { status: 'completed', completedAt: Date.now() });

      // Cache trigger result for channel follow-up context (IM source only)
      if (trigger.source.type === 'im') {
        const chatIdFromPayload = String(payload.data?.chatId ?? '');
        if (chatIdFromPayload) {
          const aiResponse = this.extractLastAIReply(conversationId);
          if (aiResponse) {
            // Truncate to avoid bloating the channel session prompt
            const truncated = aiResponse.length > 800 ? aiResponse.slice(0, 800) + '...' : aiResponse;
            cacheTriggerContext(chatIdFromPayload, trigger.name, truncated);
          }
        }
      }

      // Output push — send results to IM channel or webhook
      if (trigger.output?.enabled) {
        const replyContext = (payload as TriggerEventPayload & { _replyContext?: IMReplyContext })._replyContext;
        await this.pushOutput(store, trigger, run, payload, runOutcome, replyContext);
        outcomePushed = true;
      }

      getNotifier().notify({ kind: 'done', conversationId, text: trigger.name });
      console.log(`[Trigger] Completed: ${trigger.name}`);
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      store.updateRun(run.id, { status: 'error', completedAt: Date.now(), error: errorMsg });
      // F7 — same as the branch above; `reportOutcome` is still 'error'.
      report = host.buildBrowserReport({
        conversationId,
        sinceSeq: browserSignalCursor,
        outcome: reportOutcome,
      });
      if (!outcomePushed) {
        await this.pushOutcome(
          trigger,
          deriveUnattendedRunOutcome({ reason: 'error', abortedByBrowserDenials: false, report }),
          payload,
        );
        // No latch here: this IS the last statement that can push.
      }
      host.notify('runFailed', trigger.name, errorMsg);
      console.error(`[Trigger] Error: ${trigger.name}`, err);
    } finally {
      // U7 — after the output push, for every terminal. See the scheduler's
      // copy for why both of those matter. F7 — the snapshot was built above
      // so the IM summary and this card come from one aggregation.
      host.appendBrowserReport({ conversationId, report: report ?? null });
      host.disposeAuthorizationScope(authorizationScopeId);
    }
  }

  // ── Output push ──

  /**
   * F7 — the ending, with no answer attached, on the trigger's own output.
   *
   * Mirrors `scheduler.pushOutcomeToIMChannel`: every non-delivering terminal
   * used to push nothing at all, so a trigger bound to a chat went silent in
   * exactly the cases a person needs to hear about. Deliberately does NOT read
   * the conversation (a failed run's last message is not an answer).
   * The run's output status tracks the answer delivery path.
   *
   * Never throws: it runs on the failure paths, including the outer catch.
   *
   * ── Deliberate exception to `prefixesOutcomeIntoContent` ──
   *
   * That predicate keeps prose out of a webhook body and out of a
   * `custom_template` payload, and this method does not consult it: it builds
   * its own `AbuMessage` instead of going through `buildMessage`, so a webhook
   * and a template DO get a human sentence in `content` here. That is the
   * ruling, not an oversight, and the reason the two do not conflict is that
   * the predicate protects *the user's payload* — on a non-delivering terminal
   * there is no answer, so `buildMessage` was never called, no template was
   * ever rendered, and there is nothing of theirs to disturb. The tradeoff is
   * real and belongs in the release notes: before this batch a failed run
   * POSTed nothing at all, so a consumer doing `JSON.parse(body.content)` now
   * meets prose on its first failing run and must branch on
   * `metadata.abuRunOutcome` (always present, always structured) instead.
   */
  private async pushOutcome(
    trigger: Trigger,
    outcome: UnattendedRunOutcome,
    payload: TriggerEventPayload,
  ) {
    if (!trigger.output?.enabled) return;
    /*
      A channel the user switched OFF is not somewhere to push a failure
      notice — see `scheduler.pushOutcomeToIMChannel` for the reasoning. Only
      an `im_channel` target has a channel to switch off; a webhook is a URL.
    */
    if (
      trigger.output.target === 'im_channel'
      && (!trigger.output.outputChannelId || getChannelReader().get(trigger.output.outputChannelId)?.enabled !== true)
    ) {
      console.warn(`[Trigger] Outcome push skipped — channel disabled: ${trigger.name}`);
      return;
    }
    try {
      const color: MessageColor = outcome.code === 'stopped' ? 'info' : 'warning';
      /*
        The non-delivering terminals: there is no answer, so nothing the user
        designed is being disturbed and the short sentence IS the message —
        for a webhook too. (An empty `content` was the alternative; the sender
        would transmit it, but the chat platforms reachable through a webhook
        URL reject an empty body, and it tells an operator watching the feed
        nothing at all.) The structured ending rides alongside either way.
      */
      const message: AbuMessage = {
        content: formatUnattendedOutcomeSummary(outcome, getI18n()),
        title: trigger.name,
        color,
        footer: `Abu AI · ${new Date().toLocaleString('zh-CN')}`,
        metadata: unattendedRunOutcomeMetadata(outcome),
      };
      const replyContext = (payload as TriggerEventPayload & { _replyContext?: IMReplyContext })._replyContext;
      const { success, error } = await getTriggerHost().output.send(trigger.output, message, replyContext);
      if (!success) {
        console.warn(`[Trigger] Outcome push failed for ${trigger.name}: ${error}`);
      }
    } catch (err) {
      console.warn(`[Trigger] Outcome push failed for ${trigger.name}`, err);
    }
  }

  private async pushOutput(
    store: TriggerStore,
    trigger: Trigger,
    run: TriggerRun,
    payload: TriggerEventPayload,
    outcome: UnattendedRunOutcome,
    replyContext?: IMReplyContext,
  ) {
    if (!trigger.output) return;

    const host = getTriggerHost();
    store.updateRun(run.id, { outputStatus: 'pending' });

    const runTimeMs = Date.now() - run.startedAt;
    const runTimeStr = runTimeMs > 0 ? `${Math.round(runTimeMs / 1000)}s` : '';

    const context: OutputContext = {
      triggerName: trigger.name,
      eventSummary:
        typeof payload.data?.content === 'string'
          ? payload.data.content
          : JSON.stringify(payload.data).slice(0, 200),
      aiResponse: '', // filled by buildMessage
      runTime: runTimeStr,
      timestamp: new Date().toLocaleString('zh-CN'),
      eventData: JSON.stringify(payload.data),
      // `$RUN_OUTCOME` — available to a template that asks for it, ignored by
      // one that does not, so a template written before this batch renders
      // byte-identically.
      runOutcome: formatUnattendedOutcomeLine(outcome, getI18n()),
    };

    const answer = host.output.buildMessage(run.conversationId, trigger.output, context);
    /*
      F7, as amended by the batch-8 ruling: the ending goes in front of the
      answer only where a PERSON reads it. A webhook body and a
      `custom_template` payload keep the exact `content` they had before —
      they get the ending as `metadata` (and, for templates, wherever the user
      put `$RUN_OUTCOME`).
    */
    const message: AbuMessage = {
      ...answer,
      content: prefixesOutcomeIntoContent(trigger.output)
        ? `${formatUnattendedOutcomeSummary(outcome, getI18n())}\n\n${answer.content}`
        : answer.content,
      metadata: { ...answer.metadata, ...unattendedRunOutcomeMetadata(outcome) },
    };
    const { success, error } = await host.output.send(trigger.output, message, replyContext);

    store.updateRun(run.id, {
      outputStatus: success ? 'sent' : 'failed',
      ...(success ? { outputSentAt: Date.now() } : {}),
      ...(error ? { outputError: error } : {}),
    });

    if (!success) {
      console.warn(`[Trigger] Output push failed for ${trigger.name}: ${error}`);
      host.notify('outputFailed', trigger.name, error);
    } else {
      console.log(`[Trigger] Output pushed: ${trigger.name}`);
      host.notify('outputSent', trigger.name);
    }
  }

  // ── Filter matching ──

  private matchFilter(trigger: Trigger, payload: TriggerEventPayload): boolean {
    const { filter } = trigger;

    // Sender match filter (IM source only)
    if (trigger.source.type === 'im' && trigger.source.senderMatch) {
      const senderName = String(payload.data?.sender ?? '');
      const senderId = String(payload.data?.senderId ?? '');
      const match = trigger.source.senderMatch;
      if (!senderName.includes(match) && !senderId.includes(match)) {
        return false;
      }
    }

    // Determine text to match against (supports nested paths like "data.content")
    let text: string;
    if (filter.field) {
      const value = filter.field.split('.').reduce<unknown>((obj, key) => {
        if (obj && typeof obj === 'object') return (obj as Record<string, unknown>)[key];
        return undefined;
      }, payload.data);
      text = value !== undefined ? String(value) : JSON.stringify(payload.data);
    } else {
      text = JSON.stringify(payload.data);
    }

    switch (filter.type) {
      case 'always':
        return true;
      case 'keyword':
        return (filter.keywords ?? []).some((kw) => text.includes(kw));
      case 'regex':
        try {
          return new RegExp(filter.pattern ?? '').test(text);
        } catch {
          console.warn(`[Trigger] Invalid regex: ${filter.pattern}`);
          return false;
        }
      default:
        return false;
    }
  }

  // ── Debounce ──

  private isDebounced(trigger: Trigger, payload: TriggerEventPayload): boolean {
    if (!trigger.debounce.enabled) return false;

    const content = JSON.stringify(payload.data);
    const hash = simpleHash(content);
    const key = `${trigger.id}:${hash}`;
    const now = Date.now();
    const last = this.debounceCache.get(key);

    if (last && now - last < trigger.debounce.windowSeconds * 1000) {
      return true;
    }

    // Evict oldest entries if cache is too large
    if (this.debounceCache.size >= MAX_DEBOUNCE_CACHE_SIZE) {
      let oldest = Infinity;
      let oldestKey = '';
      for (const [k, ts] of this.debounceCache) {
        if (ts < oldest) { oldest = ts; oldestKey = k; }
      }
      if (oldestKey) this.debounceCache.delete(oldestKey);
    }

    this.debounceCache.set(key, now);
    return false;
  }

  // ── Quiet hours ──

  private isQuietHours(trigger: Trigger): boolean {
    if (!trigger.quietHours?.enabled) return false;

    const now = new Date();
    const hhmm = now.getHours() * 100 + now.getMinutes();

    const [sh, sm] = trigger.quietHours.start.split(':').map(Number);
    const [eh, em] = trigger.quietHours.end.split(':').map(Number);
    const start = sh * 100 + sm;
    const end = eh * 100 + em;

    if (start > end) {
      // Crosses midnight: e.g. 22:00 ~ 08:00
      return hhmm >= start || hhmm < end;
    }
    return hhmm >= start && hhmm < end;
  }

  // ── Source watchers ──

  private setupSourceWatchers() {
    for (const trigger of getTriggerStore().list()) {
      if (trigger.status !== 'active') continue;
      this.startSourceWatcher(trigger);
    }
  }

  /** Start a file watcher, cron timer, or IM listener for a trigger. Safe to call multiple times. */
  startSourceWatcher(trigger: Trigger) {
    if (trigger.source.type === 'file') {
      this.startFileWatcher(trigger);
    } else if (trigger.source.type === 'cron') {
      this.startCronTimer(trigger);
    } else if (trigger.source.type === 'im') {
      this.registerIMTrigger(trigger);
    }
  }

  /** Stop a file watcher, cron timer, or IM listener for a trigger. */
  stopSourceWatcher(triggerId: string) {
    const unwatch = this.fileWatchers.get(triggerId);
    if (unwatch) {
      unwatch();
      this.fileWatchers.delete(triggerId);
      console.log(`[Trigger] Stopped file watcher: ${triggerId}`);
    }
    const timer = this.cronTimers.get(triggerId);
    if (timer) {
      clearInterval(timer);
      this.cronTimers.delete(triggerId);
      console.log(`[Trigger] Stopped cron timer: ${triggerId}`);
    }
    this.unregisterIMTrigger(triggerId);
  }

  private async startFileWatcher(trigger: Trigger) {
    if (trigger.source.type !== 'file') return;
    if (this.fileWatchers.has(trigger.id)) return; // already watching

    const { path: watchPath, events: watchEvents, pattern } = trigger.source;
    const host = getTriggerHost();

    try {
      const unwatch = await host.watchFiles(watchPath, (event) => {
        if (!watchEvents.includes(event.type)) return;

        // Pattern filter
        const matchedPaths = pattern
          ? event.paths.filter((p) => {
              const fileName = p.split('/').pop() ?? '';
              return matchGlob(fileName, pattern);
            })
          : event.paths;

        if (matchedPaths.length === 0) return;

        const payload = {
          data: {
            event: event.type,
            paths: matchedPaths,
            watchPath,
          },
        };

        this.handleEvent(trigger.id, payload);
      });

      this.fileWatchers.set(trigger.id, unwatch);
      console.log(`[Trigger] File watcher started: ${trigger.name} → ${watchPath}`);
    } catch (err) {
      console.error(`[Trigger] Failed to start file watcher for ${trigger.name}:`, err);
      host.notify('watchFailed', trigger.name, err instanceof Error ? err.message : String(err));
    }
  }

  private startCronTimer(trigger: Trigger) {
    if (trigger.source.type !== 'cron') return;
    if (this.cronTimers.has(trigger.id)) return; // already running

    const intervalMs = trigger.source.intervalSeconds * 1000;
    if (intervalMs < 10_000) {
      console.warn(`[Trigger] Cron interval too short (${trigger.source.intervalSeconds}s), min 10s`);
      return;
    }

    let cronRunCount = 0;
    const timer = setInterval(() => {
      cronRunCount++;
      const payload = {
        data: {
          event: 'cron',
          run: cronRunCount,
          timestamp: Date.now(),
        },
      };
      this.handleEvent(trigger.id, payload);
    }, intervalMs);

    this.cronTimers.set(trigger.id, timer);
    console.log(`[Trigger] Cron timer started: ${trigger.name} every ${trigger.source.intervalSeconds}s`);
  }

  // ── IM source ──

  /** Register a trigger to receive IM messages for its referenced channel */
  private registerIMTrigger(trigger: Trigger) {
    if (trigger.source.type !== 'im') return;
    const channelId = trigger.source.channelId;
    if (!this.imTriggersMap.has(channelId)) {
      this.imTriggersMap.set(channelId, new Set());
    }
    this.imTriggersMap.get(channelId)!.add(trigger.id);

    // Resolve channel name for logging
    const channel = getChannelReader().get(channelId);
    const channelName = channel?.name ?? channelId;
    console.log(`[Trigger] IM listener registered: ${trigger.name} → channel "${channelName}"`);
  }

  /** Unregister a trigger from IM messages */
  private unregisterIMTrigger(triggerId: string) {
    for (const [channelId, triggerIds] of this.imTriggersMap) {
      if (triggerIds.delete(triggerId)) {
        console.log(`[Trigger] IM listener unregistered: ${triggerId} from channel ${channelId}`);
        if (triggerIds.size === 0) {
          this.imTriggersMap.delete(channelId);
        }
      }
    }
  }

  /**
   * Try to match an inbound IM message against registered IM triggers.
   * Called by inboundDispatcher. Returns the number of triggers dispatched.
   * If > 0, the dispatcher will NOT forward the message to channelRouter.
   */
  tryMatchIMTriggers(message: NormalizedIMMessage): number {
    const store = getTriggerStore();
    const channelReader = getChannelReader();
    let dispatched = 0;

    for (const [channelId, triggerIds] of this.imTriggersMap) {
      const channel = channelReader.get(channelId);
      if (!channel || channel.platform !== message.platform) continue;

      for (const triggerId of triggerIds) {
        const trigger = store.get(triggerId);
        if (!trigger || trigger.status !== 'active') continue;
        if (trigger.source.type !== 'im') continue;

        // chatId filter
        if (trigger.source.chatId && message.chatId !== trigger.source.chatId) {
          continue;
        }

        // listenScope filter
        if (!this.matchIMScope(trigger.source.listenScope, message)) {
          continue;
        }

        // Build payload and check content filter (keyword/regex/senderMatch)
        const payload: TriggerEventPayload & { _replyContext?: IMReplyContext } = {
          data: {
            platform: message.platform,
            sender: message.senderName,
            senderId: message.senderId,
            text: message.text,
            chatId: message.chatId,
            chatName: message.chatName,
            isDirect: message.isDirect,
            isMention: message.isMention,
          },
          _replyContext: message.replyContext,
        };

        // Pre-check filter synchronously so dispatcher can decide routing
        if (!this.matchFilter(trigger, payload)) {
          continue;
        }

        this.handleEvent(triggerId, payload);
        dispatched++;
      }
    }

    return dispatched;
  }

  /** Check if a message matches the IM trigger's listen scope */
  private matchIMScope(
    scope: 'all' | 'mention_only' | 'direct_only',
    message: NormalizedIMMessage,
  ): boolean {
    switch (scope) {
      case 'all':
        return true;
      case 'mention_only':
        return message.isMention || message.isDirect;
      case 'direct_only':
        return message.isDirect;
    }
  }

  isTriggerRunning(triggerId: string): boolean {
    return this.runningTriggers.has(triggerId);
  }

  private extractLastAIReply(conversationId: string): string | null {
    const conv = getTriggerHost().readConversation(conversationId);
    if (!conv) return null;
    const lastAI = [...conv.messages].reverse().find((m) => m.role === 'assistant');
    if (!lastAI) return null;
    if (typeof lastAI.content === 'string') return lastAI.content;
    return (lastAI.content as { type: string; text?: string }[])
      .filter((c) => c.type === 'text')
      .map((c) => c.text ?? '')
      .join('\n');
  }
}

// Singleton instance
export const triggerEngine = new TriggerEngine();
