/**
 * Clean-up of messages read back from a conversation ledger.
 *
 * A ledger row is whatever the writer had at the moment it wrote: a run state
 * that was still active when the process died, a streaming flag, an empty
 * assistant placeholder whose content never arrived. Every reader that turns
 * ledger rows into a conversation runs this module over them — the renderer
 * does it when it loads a conversation (`chatStore.ts`) — so readers see the
 * same history, and an empty assistant row never reaches a provider.
 *
 * Pure: no store, no i18n, no I/O. The user-facing string it writes into a
 * row arrives through `SanitizeLoadedMessagesOptions.text`, because a reader
 * outside the renderer has no locale of its own. Nothing here writes to disk:
 * the renderer persists the rows this module recovered.
 */
import type { Message, UpstreamErrorDetails } from '@/types';
import { normalizeUpstreamErrorDetails, sanitizeUntrustedLlmErrorText } from '@/core/llm/adapter';

export interface LoadedMessageSanitizerText {
  /** `chat.errorEmptyBody` in the reader's locale. */
  errorEmptyBody: string;
}

export interface SanitizeLoadedMessagesOptions {
  text: LoadedMessageSanitizerText;
  /**
   * The user row of the run that is being started right now. Its ledger row
   * is `pending` by construction, which is its true state and no leftover of
   * a dead process, so its run state is left as it is.
   */
  currentRunMessageId?: string;
}

export const ACTIVE_RUN_STATES: ReadonlySet<Message['runState']> = new Set<Message['runState']>([
  'pending',
  'accepted',
  'running',
  'recovering',
]);
/**
 * The states of a run a move between this computer and the cloud carries on: an active one, one that
 * waits for the user or a computer, and one that stopped at a step for the move itself.
 */
export const UNFINISHED_RUN_STATES: ReadonlySet<Message['runState']> = new Set<Message['runState']>([
  ...ACTIVE_RUN_STATES,
  'suspended',
  'stoppedForHandoff',
]);
/** The user row that carries the state of the conversation's latest run. */
export function latestRunRow(messages: readonly Message[]): Message | undefined {
  return messages.slice().reverse().find((message) => message.role === 'user' && message.runState !== undefined);
}
export const TERMINAL_RUN_STATES: ReadonlySet<Message['runState']> = new Set<Message['runState']>([
  'stoppedForHandoff',
  'completed',
  'failed',
  'connection-failed',
  'interrupted',
]);
export const RUN_FAILURE_STATES: ReadonlySet<Message['runState']> = new Set<Message['runState']>([
  'failed',
  'connection-failed',
]);

/**
 * #549: the closed set of pre-accept failure causes a failed user row may
 * carry. Anything else (including a value hand-edited into the ledger) is
 * dropped — the field drives UI affordances, so it is never trusted from disk.
 */
const RUN_ERROR_KINDS = new Set<NonNullable<Message['runErrorKind']>>([
  'payload_too_large',
  'sidecar_unavailable',
  'dispatch_failed',
]);

export function sanitizeRunErrorKind(value: unknown): Message['runErrorKind'] {
  return RUN_ERROR_KINDS.has(value as NonNullable<Message['runErrorKind']>)
    ? value as Message['runErrorKind']
    : undefined;
}

/**
 * The closed set of causes an interrupted user row may carry. The field picks
 * the notice the row shows, so a value from disk is kept only when it is one
 * of these.
 */
const RUN_INTERRUPT_CAUSES = new Set<NonNullable<Message['runInterruptCause']>>(['app_exit', 'backupRestored', 'connectionLost']);

export function sanitizeRunInterruptCause(value: unknown): Message['runInterruptCause'] {
  return RUN_INTERRUPT_CAUSES.has(value as NonNullable<Message['runInterruptCause']>)
    ? value as Message['runInterruptCause']
    : undefined;
}

export function recoverInterruptedUserRun(
  msg: Message,
  options: { answeredLoopIds?: ReadonlySet<string>; currentRunMessageId?: string },
): Message {
  if (msg.role !== 'user' || !ACTIVE_RUN_STATES.has(msg.runState)) return msg;
  if (options.currentRunMessageId !== undefined && msg.id === options.currentRunMessageId) return msg;
  // A stale-active row whose loop demonstrably produced its final reply did
  // complete: only its terminal runState revision never reached the ledger.
  if (msg.loopId && options.answeredLoopIds?.has(msg.loopId)) {
    return { ...msg, runState: 'completed' };
  }
  // The process that owned this run ended while the run was active. The row
  // keeps what the run produced and says the application closed on it; a
  // failure cause that happened to be sitting in the ledger (`runErrorKind`,
  // #549) belongs to no interrupted row and is dropped with the other
  // failure fields by `enforceRunErrorState`.
  return { ...msg, runState: 'interrupted', runInterruptCause: 'app_exit' };
}

function safeRunErrorFallback(errorDetails: UpstreamErrorDetails | undefined, emptyBodyText: string): string {
  const statusFallback = errorDetails ? `HTTP ${errorDetails.status}` : emptyBodyText;
  return errorDetails?.summary
    ? sanitizeUntrustedLlmErrorText(errorDetails.summary, statusFallback)
    : statusFallback;
}

export function sanitizeRunErrorText(
  value: unknown,
  errorDetails: UpstreamErrorDetails | undefined,
  emptyBodyText: string,
): string | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  return sanitizeUntrustedLlmErrorText(value, safeRunErrorFallback(errorDetails, emptyBodyText));
}

/** Failure fields stay on failed rows only, and the interrupt cause on interrupted rows only. */
export function enforceRunErrorState(message: Message): Message {
  const { runInterruptCause: untrustedCause, ...withoutCause } = message;
  const cause = message.runState === 'interrupted' ? sanitizeRunInterruptCause(untrustedCause) : undefined;
  const withCause = (cause ? { ...withoutCause, runInterruptCause: cause } : withoutCause) as Message;
  if (RUN_FAILURE_STATES.has(message.runState)) return withCause;
  const {
    runError: _runError,
    runErrorDetails: _runErrorDetails,
    runErrorKind: _runErrorKind,
    ...withoutRunError
  } = withCause;
  return withoutRunError as Message;
}

/** A non-ghost assistant row: text, media, tool activity, or thinking. Shared
 * by the ghost filter below and the completed-run inference above it. */
function isSubstantiveAssistant(msg: Message): boolean {
  if (msg.role !== 'assistant') return false;
  return assistantText(msg).trim().length > 0
    || (msg.toolCalls?.length ?? 0) > 0
    || (msg.toolCallsForContext?.length ?? 0) > 0
    || (msg.mediaArtifacts?.length ?? 0) > 0
    || !!msg.thinking;
}

function assistantText(msg: Message): string {
  return typeof msg.content === 'string'
    ? msg.content
    : msg.content.filter(c => c.type === 'text').map(c => (c as { type: 'text'; text: string }).text).join('');
}

/** loopIds whose turn demonstrably finished. Substantive text alone is not
 * proof: a stream that died mid-sentence leaves non-empty text too, and
 * inferring 'completed' there would hide the interruption behind a half
 * reply. Two shapes are proof:
 *  - a substantive assistant reply bearing `usage`, which is only written at
 *    a clean stream end (message_stop);
 *  - the loop's last assistant row as `finishStreaming` writes a final
 *    answer: `streamEnded`, text, no tool call. A provider that reports no
 *    usage leaves this shape and no other. A row written mid-stream (a
 *    stream snapshot) has no `streamEnded`, and a step that called tools is
 *    followed by another step, so neither proves anything.
 * Shared by the disk-load and import paths so the same ledger sanitizes
 * identically through either. */
export function collectAnsweredLoopIds(messages: readonly Message[]): ReadonlySet<string> {
  const answeredLoopIds = new Set<string>();
  const lastAssistantOfLoop = new Map<string, Message>();
  for (const msg of messages) {
    if (!msg.loopId || msg.role !== 'assistant') continue;
    lastAssistantOfLoop.set(msg.loopId, msg);
    if (msg.usage && isSubstantiveAssistant(msg)) answeredLoopIds.add(msg.loopId);
  }
  for (const [loopId, msg] of lastAssistantOfLoop) {
    if (msg.streamEnded === true
      && assistantText(msg).trim().length > 0
      && (msg.toolCalls?.length ?? 0) === 0) {
      answeredLoopIds.add(loopId);
    }
  }
  return answeredLoopIds;
}

/**
 * Ledger rows as a conversation may use them: run-error fields re-sanitised,
 * executing and streaming flags cleared, interrupted sandbox recoveries
 * rewritten, stale active runs recovered, and ghost assistant rows (empty
 * placeholders written before any content arrived) removed. Ghost rows must
 * not reach the LLM.
 */
export function sanitizeLoadedLedgerMessages(
  messages: Message[],
  options: SanitizeLoadedMessagesOptions,
): Message[] {
  const answeredLoopIds = collectAnsweredLoopIds(messages);
  return messages
    .map((msg) => {
      const {
        runErrorDetails: untrustedRunErrorDetails,
        runError: untrustedRunError,
        runErrorKind: untrustedRunErrorKind,
        ...messageWithoutErrorDetails
      } = msg;
      const runErrorDetails = normalizeUpstreamErrorDetails(untrustedRunErrorDetails);
      const runError = sanitizeRunErrorText(untrustedRunError, runErrorDetails, options.text.errorEmptyBody);
      const runErrorKind = sanitizeRunErrorKind(untrustedRunErrorKind);
      const toolCalls = msg.toolCalls?.map((tc) => {
        const safeToRetryRecovery =
          tc.sandboxRecoveryAction === 'pending'
          || tc.sandboxRecoveryAction === 'enqueued';
        return {
          ...tc,
          isExecuting: false,
          sandboxRecoveryAction: tc.sandboxRecoveryAction === 'started'
            ? 'needs-review' as const
            : safeToRetryRecovery
            ? 'failed' as const
            : tc.sandboxRecoveryAction,
        };
      });
      return enforceRunErrorState(recoverInterruptedUserRun({
        ...messageWithoutErrorDetails,
        ...(runError ? { runError } : {}),
        ...(runErrorDetails ? { runErrorDetails } : {}),
        ...(runErrorKind ? { runErrorKind } : {}),
        isStreaming: false,
        toolCalls,
      }, {
        answeredLoopIds,
        currentRunMessageId: options.currentRunMessageId,
      }));
    })
    .filter(msg => msg.role !== 'assistant' || isSubstantiveAssistant(msg));
}
