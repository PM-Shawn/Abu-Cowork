import { useTeamConfirmationStore } from './teamConfirmationStore';
import { forgetSent } from '@/core/cloud/handoffStore';
import { useCloudTaskStore } from './cloudTaskStore';
import { create, type StateCreator, type StoreMutatorIdentifier, type StoreApi } from 'zustand';
import { persist } from 'zustand/middleware';
import { immer } from 'zustand/middleware/immer';
import { current, enableMapSet } from 'immer';
import type { Message, Conversation, AgentStatus, RetryInfo, TokenUsage, ConversationStatus, ToolCallForContext, ToolResultContent, ToolCall, NoticeCardAction, SandboxRecoveryAction, ToolExecutionMetadata, UserQuestionResult, UpstreamErrorDetails } from '../types';
import type { ExecutionStepSnapshot, PlannedStep } from '../types/execution';
import type { MaxTurnsNoticeAction } from '../core/agent/maxTurnsNotice';
import { useWorkspaceStore } from './workspaceStore';
import { useProjectStore } from './projectStore';
import { useTaskExecutionStore } from './taskExecutionStore';
import { clearInputQueue } from '../core/agent/userInputQueue';
import { clearSkillHooksByConversation } from '../core/tools/builtins';
import { clearPlanMode } from '../core/agent/planMode';
import { clearGoalActivation } from '../core/goal/goalActivation';
import { setComputerUseActive } from '../core/agent/computerUseStatus';
import { isConversationRunningInSidecar } from '../core/agent/sidecarRunPredicate';
import type { ConversationMeta } from '../core/session/conversationStorage';
import { planToRemember } from '../core/team/teamPlan';

import { completeMessageStreaming, keepExistingChildSteps, stopMessageStreaming } from '../core/session/messageLifecycle';
export { keepExistingChildSteps } from '../core/session/messageLifecycle';
import type { ShareBundle } from '../core/session/shareBundle';
import type { PermissionMode } from '../core/permissions/permissionMode';
import { acceptConversationPermissionMode } from '../core/session/conversationPermissionMode';
import { compareByRecentActivity, lastUserMessageAt, withLastUserMessageAt } from '../core/session/conversationActivity';
import { serverCopyFields } from '../core/session/serverCopyFields';
import type { ChatReference } from '@/types/chatReference';
import type { ExpertContact, ExpertContactReceipt } from '@/types/expertContact';
import type { ConversationAppBinding } from '@/types/app';
import { introductionMessage, isIntroductionMessage } from '@/core/team/expertContact';
import { getI18n } from '../i18n';
import { TOOL_NAMES } from '../core/tools/toolNames';
import {
  batchSummaryHasNonSuccess,
  mergeBatchTerminalSummaries,
  normalizeBatchTerminalSummary,
} from '../core/agent/batchTerminalSummary';
import { resetSessionPromotions } from '../core/tools/toolSearch';
import {
  clearConversationComposerDraft,
  getComposerDraftScopeForEnterpriseMode,
} from './composerDraftStore';
import { useEnterpriseStore } from './enterpriseStore';
import { useSettingsStore } from './settingsStore';
import { useWorkProcessFoldStore } from './workProcessFoldStore';
import { useBatchProgressStore } from './batchProgressStore';
import { usePreviewStore } from './previewStore';
import { clearBrowserReclaim, disposeOwnedBrowserViews } from '../core/browser/browserViewLifecycle';
import { appendBoundedSubagentToolCall } from '../core/session/durableToolResultContent';
import { normalizeUpstreamErrorDetails } from '../core/llm/adapter';
import { redactFailureText } from '../core/diagnostic/scrub';
import { parseFileChange } from '../core/files/fileChangeBudget';
import { parseBackgroundCommandRef } from '../core/tools/helpers/backgroundCommandRef';
import { parseCommandOutcome, parseFileReadOutcome, parseHttpFetchOutcome } from '../core/tools/helpers/toolOutcomes';
import {
  ACTIVE_RUN_STATES,
  RUN_FAILURE_STATES,
  TERMINAL_RUN_STATES,
  collectAnsweredLoopIds,
  enforceRunErrorState,
  recoverInterruptedUserRun,
  sanitizeLoadedLedgerMessages,
  sanitizeRunErrorKind,
  sanitizeRunErrorText,
  sanitizeRunInterruptCause,
  type LoadedMessageSanitizerText,
} from '../core/session/loadedMessageSanitizer';
import { clearBrowserToolTrackers } from '../core/observability/browserSignals';
import { forgetConversationFileReads } from '../core/tools/fileReadRecords';
import { sanitizeGoalState, type GoalState } from '../core/goal/goalTypes';

enableMapSet();

export type PendingAttachmentReadScope = 'workspace';

export interface PendingAttachmentRequest {
  path: string;
  draftKey: string;
  readScope: PendingAttachmentReadScope;
}

function generateId(): string {
  return Date.now().toString(36) + Math.random().toString(36).substring(2, 8);
}

/**
 * Ceiling for the undrained composer-append buffer (UTF-8 bytes). Matches the
 * per-message cap an MCP App interface is held to (`MAX_APP_MESSAGE_BYTES`),
 * so a sender that queues messages faster than `ChatInput` drains them cannot
 * grow the draft without bound.
 */
const MAX_PENDING_INPUT_APPEND_BYTES = 4 * 1024;

/** Cut `text` to `maxBytes` of UTF-8 without splitting a code point. */
function truncateUtf8(text: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  if (encoder.encode(text).length <= maxBytes) return text;
  let used = 0;
  let out = '';
  for (const char of text) {
    const size = encoder.encode(char).length;
    if (used + size > maxBytes) break;
    used += size;
    out += char;
  }
  return out;
}

export { collectAnsweredLoopIds };

function toolCallHasNonSuccessMetadata(tc: ToolCall): boolean {
  return tc.subagentStopReason !== undefined && tc.subagentStopReason !== 'completed'
    || batchSummaryHasNonSuccess(tc.batchTerminalSummary);
}

/** The string the shared sanitiser writes into a row, in the UI's locale. */
function loadedMessageSanitizerText(): LoadedMessageSanitizerText {
  return { errorEmptyBody: getI18n().chat.errorEmptyBody };
}

function sanitizeRunError(value: unknown, errorDetails?: UpstreamErrorDetails): string | undefined {
  return sanitizeRunErrorText(value, errorDetails, getI18n().chat.errorEmptyBody);
}

/** Extra safety net for messages coming in via import — ensures no streaming
 * flag survives even if the source bundle was built by a broken exporter.
 * Pass the bundle's `collectAnsweredLoopIds` so a stale-active row whose loop
 * demonstrably replied is inferred completed here too — without it, the same
 * ledger that loads clean from disk imports branded "发送失败". */
export function sanitizeImportedMessage(msg: Message, answeredLoopIds?: ReadonlySet<string>): Message {
  const {
    runErrorDetails: untrustedRunErrorDetails,
    runError: untrustedRunError,
    runErrorKind: untrustedRunErrorKind,
    ...messageWithoutErrorDetails
  } = msg;
  const runErrorDetails = normalizeUpstreamErrorDetails(untrustedRunErrorDetails);
  const runError = sanitizeRunError(untrustedRunError, runErrorDetails);
  const runErrorKind = sanitizeRunErrorKind(untrustedRunErrorKind);
  return enforceRunErrorState(recoverInterruptedUserRun({
    ...messageWithoutErrorDetails,
    ...(runError ? { runError } : {}),
    ...(runErrorDetails ? { runErrorDetails } : {}),
    ...(runErrorKind ? { runErrorKind } : {}),
    isStreaming: false,
    toolCalls: msg.toolCalls?.map((tc) => {
      const {
        sandboxRecovery: _sandboxRecovery,
        sandboxRecoveryAction: _sandboxRecoveryAction,
        fileChange: untrustedFileChange,
        backgroundCommand: untrustedBackgroundCommand,
        commandOutcome: untrustedCommandOutcome,
        fileReadOutcome: untrustedFileReadOutcome,
        httpFetchOutcome: untrustedHttpFetchOutcome,
        ...safeToolCall
      } = tc;
      const fileChange = parseFileChange(untrustedFileChange);
      const backgroundCommand = parseBackgroundCommandRef(untrustedBackgroundCommand);
      const commandOutcome = parseCommandOutcome(untrustedCommandOutcome);
      const fileReadOutcome = parseFileReadOutcome(untrustedFileReadOutcome);
      const httpFetchOutcome = parseHttpFetchOutcome(untrustedHttpFetchOutcome);
      return {
        ...safeToolCall,
        ...(fileChange ? { fileChange } : {}),
        ...(backgroundCommand ? { backgroundCommand } : {}),
        ...(commandOutcome ? { commandOutcome } : {}),
        ...(fileReadOutcome ? { fileReadOutcome } : {}),
        ...(httpFetchOutcome ? { httpFetchOutcome } : {}),
        isExecuting: false,
      };
    }),
  }, { answeredLoopIds }));
}

/**
 * Messages loaded from disk, cleaned by the shared sanitiser
 * (`core/session/loadedMessageSanitizer.ts`) with the UI locale's strings.
 */
export function sanitizeLoadedMessages(messages: Message[]): Message[] {
  return sanitizeLoadedLedgerMessages(messages, { text: loadedMessageSanitizerText() });
}

/** Build an in-memory Conversation + Meta from a validated ShareBundle.
 * Intentionally drops external references (workspacePath, scheduledTaskId,
 * triggerId, projectId, imChannelId/imPlatform, activeSkills,
 * enabledMCPServers) so the imported copy is self-contained. The recipient
 * can keep chatting on top of it — only the origin is tagged via
 * `importedFrom`, surfaced as a small sidebar badge. The `readOnly` field
 * on Conversation/Meta is kept in the type for a future team-sync use case
 * but deliberately not set here. */
function buildImportedFromShareBundle(bundle: ShareBundle): { conv: Conversation; meta: ConversationMeta } {
  const newId = generateId();
  const importedFrom = {
    schemaVersion: bundle.schema.abuShareVersion,
    importedAt: Date.now(),
  };
  const conv: Conversation = {
    id: newId,
    title: bundle.conversation.title,
    createdAt: bundle.conversation.createdAt,
    updatedAt: bundle.conversation.updatedAt,
    // Explicit lambda — bare `.map(sanitizeImportedMessage)` would feed the
    // array index into the answeredLoopIds parameter.
    messages: (() => {
      const answered = collectAnsweredLoopIds(bundle.messages);
      return bundle.messages.map((m) => sanitizeImportedMessage(m, answered));
    })(),
    status: 'idle',
    importedFrom,
  };
  const userMessageAt = lastUserMessageAt(conv.messages);
  const meta: ConversationMeta = {
    id: newId,
    title: conv.title,
    createdAt: conv.createdAt,
    updatedAt: conv.updatedAt,
    lastUserMessageAt: userMessageAt ?? null,
    messageCount: conv.messages.length,
    importedFrom,
  };
  return { conv, meta };
}


/** Default title for new conversations — resolved from i18n at creation time. */
export function getDefaultConvTitle(): string {
  return getI18n().chatDefaults.newConversationTitle;
}

/**
 * Pick the next active conversation when the currently-active one is being
 * deleted. Mirrors the visual order the sidebar renders (most recently used
 * first, `compareByRecentActivity`),
 * scoped to the same "section" the deleted conversation belonged to (project
 * vs recent vs scheduled vs trigger), so focus moves to a neighbor the user
 * would expect — not a random conversation from a different section.
 *
 * Selection rule:
 *   1. Same scope = same projectId / scheduledTaskId / triggerId tuple.
 *   2. Sort by `compareByRecentActivity` (matches Sidebar.tsx).
 *   3. Prefer the entry directly *above* the deleted one (newer, "上一个").
 *   4. Fall back to the entry directly *below* (older, "下一个").
 *   5. If nothing else is in scope, return null.
 *
 * Visible to tests via the export — keep the signature stable.
 */
export function findNextActiveConversation(
  index: Record<string, ConversationMeta>,
  deletedId: string,
): string | null {
  const deleted = index[deletedId];
  if (!deleted) return null;

  const sorted = Object.values(index)
    .filter((c) =>
      c.scheduledTaskId === deleted.scheduledTaskId
      && c.triggerId === deleted.triggerId
      && c.projectId === deleted.projectId,
    )
    .sort(compareByRecentActivity);

  const pos = sorted.findIndex((c) => c.id === deletedId);
  if (pos === -1) return null;

  // Prev (above in UI = newer) preferred
  if (pos > 0) return sorted[pos - 1].id;
  // Otherwise next (below = older)
  if (pos + 1 < sorted.length) return sorted[pos + 1].id;
  return null;
}

// Store abort controllers for each conversation
const abortControllers: Map<string, AbortController> = new Map();

// Persistence started by store actions intentionally stays off the render
// path, but sidecar runs need a durability barrier before their RPC resolves:
// otherwise the UI can show a completed assistant turn while its fire-and-
// forget JSONL append/replace is still in flight. Keep the promises grouped
// by conversation so the dispatch bridge can await only the run it owns.
interface ConversationPersistenceState {
  tail: Promise<void>;
  firstError?: unknown;
}

const pendingConversationPersistence = new Map<string, ConversationPersistenceState>();
const conversationPersistenceRevisions = new Map<string, symbol>();

export function getConversationPersistenceRevision(convId: string): symbol | undefined {
  return conversationPersistenceRevisions.get(convId);
}

export function acknowledgeConversationPersistence(convId: string, revision: symbol): void {
  if (conversationPersistenceRevisions.get(convId) === revision) {
    conversationPersistenceRevisions.delete(convId);
  }
}

function trackConversationPersistence(
  convId: string,
  operation: () => Promise<unknown>,
): void {
  conversationPersistenceRevisions.set(convId, Symbol());
  const state = pendingConversationPersistence.get(convId) ?? {
    tail: Promise.resolve(),
  };
  const tracked = state.tail
    // A failed write must not permanently poison the serial queue: later
    // mutations still get a chance to repair disk state. The first error is
    // retained separately and surfaced by the durability barrier below.
    .catch(() => undefined)
    .then(operation)
    .then(() => undefined)
    .catch((error: unknown) => {
      state.firstError ??= error;
      throw error;
    });
  state.tail = tracked;
  pendingConversationPersistence.set(convId, state);
  // Attach a rejection handler immediately so fire-and-forget store actions
  // never produce an unhandled rejection. The error remains in `state` until
  // an explicit barrier consumes it.
  void tracked.catch(() => undefined).finally(() => {
    if (pendingConversationPersistence.get(convId) === state
      && state.tail === tracked
      && state.firstError === undefined) {
      pendingConversationPersistence.delete(convId);
    }
  });
}

/**
 * Write a message revision through the conversation's serial persistence
 * queue. Every replacement must ride this queue: a bare fire-and-forget
 * replace overtakes an older revision still queued behind an append (e.g.
 * finishStreaming's checkpoint), and that stale revision then lands last and
 * wins the fold — the turn-end executionSteps / plannedSteps snapshots were
 * lost across a restart exactly this way (2026-09-16).
 */
function persistMessageReplacement(convId: string, message: Message): void {
  trackConversationPersistence(
    convId,
    () => import('../core/session/conversationStorage').then(({ replaceMessageById }) =>
      replaceMessageById(convId, message)
    ),
  );
}

/**
 * Write a conversation's index entry to `index.json` through that
 * conversation's serial persistence queue. `updateIndexEntry` alone only
 * updates the in-memory index and arms a two-second debounce, so the flush is
 * explicit: a permission mode the user just lowered, or a model the user just
 * picked, has to be on disk before the write reports done, or a quit inside
 * that window leaves the earlier value for the next start. A rejection is kept by the queue and ends the
 * conversation's next dispatch at its durability barrier
 * (`waitForConversationPersistence`) like any other failed write.
 */
function persistConversationIndexEntry(convId: string): void {
  trackConversationPersistence(
    convId,
    () => import('../core/session/conversationStorage').then(async ({ updateIndexEntry, flushIndex }) => {
      const meta = useChatStore.getState().conversationIndex[convId];
      if (!meta) return;
      await updateIndexEntry(meta);
      await flushIndex();
    }),
  );
}

/** The goal `loadConversation` takes from an index entry — validated, since index.json is untrusted input. */
function restoredGoal(meta: ConversationMeta): Pick<Conversation, 'goal'> {
  const goal = sanitizeGoalState(meta.goal);
  return goal ? { goal } : {};
}

/** The permission mode `loadConversation` takes from an index entry: the one the setter would accept now, or none. */
function restoredPermissionMode(meta: ConversationMeta): Pick<Conversation, 'permissionMode'> {
  const permissionMode = acceptConversationPermissionMode(meta.permissionMode);
  return permissionMode ? { permissionMode } : {};
}

/**
 * Wait until every message/index persistence operation already started for
 * this conversation has settled. The loop handles operations added while it
 * is awaiting an earlier snapshot, so an append that schedules its index
 * update cannot escape the barrier.
 */
export async function waitForConversationPersistence(convId: string): Promise<void> {
  while (true) {
    const state = pendingConversationPersistence.get(convId);
    if (!state) return;
    const pending = state.tail;
    try {
      await pending;
    } catch {
      // `firstError` below is the authoritative failure. Keep looping if a
      // newer queued mutation appeared while this snapshot was in flight.
    }
    if (pendingConversationPersistence.get(convId) !== state || state.tail !== pending) continue;
    pendingConversationPersistence.delete(convId);
    if (state.firstError !== undefined) throw state.firstError;
    return;
  }
}

/**
 * Wait until the persistence every conversation has started is settled: the
 * barrier before the application leaves. A write that failed was reported to
 * the dispatch that owns it (`waitForConversationPersistence`); here it only
 * has to be over, so the remaining conversations are still waited for.
 */
export async function waitForAllConversationPersistence(): Promise<void> {
  await Promise.allSettled(
    [...pendingConversationPersistence.keys()].map((convId) => waitForConversationPersistence(convId)),
  );
}

/**
 * Hand every reply that is still streaming to the stream snapshot as it
 * stands, buffered tokens included. The loop's own snapshot runs on a timer;
 * a quit between two of them would otherwise leave the next start with an
 * older copy of the reply, or none.
 */
export async function snapshotStreamingMessagesForExit(): Promise<void> {
  const { snapshotMessageRevision } = await import('../core/session/conversationStorage');
  flushTokenBuffer();
  const snapshots: Promise<void>[] = [];
  for (const [convId, conversation] of Object.entries(useChatStore.getState().conversations)) {
    if (conversation.readOnly) continue;
    for (const message of conversation.messages) {
      if (message.role === 'assistant' && message.isStreaming) {
        snapshots.push(snapshotMessageRevision(convId, message));
      }
    }
  }
  await Promise.all(snapshots);
}

// ── Streaming token buffer (RAF-based debounce) ──
// Tokens accumulate in the buffer and flush once per animation frame,
// reducing React re-renders from 1000+/sec to ~60/sec during streaming.
//
// Buffer is keyed by `${convId}::${msgId}` so that if the user sends a new
// message mid-stream (which becomes the "last" message in the conversation),
// streaming tokens still flow to the correct assistant message instead of
// being appended to the new user bubble.
type BufferKey = string;
const tokenBuffer: Map<BufferKey, string> = new Map();
// Thinking buffer — same RAF cadence as tokenBuffer, but REPLACE semantics
// instead of concatenation: every `updateMessageThinking` call already
// carries the FULL accumulated thinking text for the block (agentLoop keeps
// its own `collectedThinking` accumulator and passes that whole string on
// every call — true for both the Claude adapter, which emits one `thinking`
// event per block, and the OpenAI-compatible adapter's DeepSeek-R1-style
// per-SSE-chunk `reasoning_content` path). So batching only needs to keep
// the latest value per key, not append fragments.
const thinkingBuffer: Map<BufferKey, string> = new Map();
const FALLBACK_LAST = '__last__';
function bufferKey(convId: string, msgId?: string): BufferKey {
  return `${convId}::${msgId ?? FALLBACK_LAST}`;
}
function parseBufferKey(key: BufferKey): { convId: string; msgId: string } {
  const idx = key.indexOf('::');
  return { convId: key.slice(0, idx), msgId: key.slice(idx + 2) };
}

/** Collect the buffer keys matching an optional (convId, msgId) filter —
 *  shared selection logic between `flushTokenBuffer`'s two buffers. No
 *  filter (convId omitted) matches everything, mirroring the pre-existing
 *  tokenBuffer behavior. */
function matchingBufferKeys(buf: Map<BufferKey, string>, convId?: string, msgId?: string): BufferKey[] {
  const keys: BufferKey[] = [];
  for (const key of buf.keys()) {
    if (!convId) {
      keys.push(key);
      continue;
    }
    const parsed = parseBufferKey(key);
    if (parsed.convId !== convId) continue;
    if (msgId && parsed.msgId !== msgId && parsed.msgId !== FALLBACK_LAST) continue;
    keys.push(key);
  }
  return keys;
}

/** Find target message: by id if provided, else last message. */
function findTargetMessage(messages: Message[] | undefined, msgId: string): Message | undefined {
  if (!messages?.length) return undefined;
  if (msgId !== FALLBACK_LAST) {
    return messages.find((m) => m.id === msgId);
  }
  return messages[messages.length - 1];
}

/**
 * Best-effort catalog count adjustment for the one case `deleteMessagesFrom`
 * cannot durably reconcile: a truncate whose `from` id never reached disk
 * (see `appendTruncateEvent`'s skip guard) writes no ledger event at all, so
 * there is nothing for `catalogReindexConversation` to re-derive from. This
 * is a DISPLAY-LEVEL / session-level count nudge, not a claim that the JSONL
 * file itself shrank by `removedCount`. A wrong/stale bump here is harmless
 * and self-heals: `catalog_reconcile` re-derives the true count from JSONL on
 * next startup (same accepted-drift posture as the P0 write-through comment
 * elsewhere in this file). Do NOT "fix" this into an exact JSONL-truth
 * accounting — that's an intentional trade-off, not an oversight. (Plan
 * stage 3 retired the other two former callers, `deleteMessage` and
 * `deleteLoopMessages` — every durable truncate now goes through the exact
 * reindex path instead of this nudge.)
 *
 * Returns a promise (its only caller now runs inside `trackConversationPersistence`'s
 * tracked operation and awaits it) so `waitForConversationPersistence` actually
 * waits for this fallback bump instead of racing ahead of it.
 */
async function bumpCatalogAfterDelete(convId: string, removedCount: number): Promise<void> {
  if (removedCount <= 0) return;
  const { catalogBumpCount } = await import('../core/session/conversationStorage');
  await catalogBumpCount(convId, -removedCount, Date.now(), null).catch(() => {});
}

let flushScheduled = false;

function scheduleFlush() {
  if (flushScheduled) return;
  flushScheduled = true;
  requestAnimationFrame(() => {
    flushScheduled = false;
    if (tokenBuffer.size === 0 && thinkingBuffer.size === 0) return;
    const tokenEntries = Array.from(tokenBuffer.entries());
    tokenBuffer.clear();
    const thinkingEntries = Array.from(thinkingBuffer.entries());
    thinkingBuffer.clear();
    // Single Zustand set() call to batch all buffered tokens + thinking text
    useChatStore.setState((state) => {
      for (const [key, buffered] of tokenEntries) {
        const { convId, msgId } = parseBufferKey(key);
        const target = findTargetMessage(state.conversations[convId]?.messages, msgId);
        if (target && typeof target.content === 'string') {
          target.content += buffered;
        }
      }
      for (const [key, thinking] of thinkingEntries) {
        const { convId, msgId } = parseBufferKey(key);
        const target = findTargetMessage(state.conversations[convId]?.messages, msgId);
        if (target) target.thinking = thinking;
      }
    });
  });
}

/** Flush any pending buffered tokens AND buffered thinking text immediately
 *  (call before finishStreaming / retry / abort / tool-call batching).
 *  Deliberately covers both buffers in one call — they share the same RAF
 *  cadence and every call site that needs "land buffered stream state now"
 *  needs both, so a single flush covers both without new call sites. */
export function flushTokenBuffer(convId?: string, msgId?: string) {
  const matchingTokenKeys = matchingBufferKeys(tokenBuffer, convId, msgId);
  const matchingThinkingKeys = matchingBufferKeys(thinkingBuffer, convId, msgId);
  if (matchingTokenKeys.length === 0 && matchingThinkingKeys.length === 0) return;
  const tokenEntries = matchingTokenKeys.map((k) => [k, tokenBuffer.get(k)!] as const);
  for (const k of matchingTokenKeys) tokenBuffer.delete(k);
  const thinkingEntries = matchingThinkingKeys.map((k) => [k, thinkingBuffer.get(k)!] as const);
  for (const k of matchingThinkingKeys) thinkingBuffer.delete(k);
  useChatStore.setState((state) => {
    for (const [key, buffered] of tokenEntries) {
      const { convId: cId, msgId: mId } = parseBufferKey(key);
      const target = findTargetMessage(state.conversations[cId]?.messages, mId);
      if (target && typeof target.content === 'string') {
        target.content += buffered;
      }
    }
    for (const [key, thinking] of thinkingEntries) {
      const { convId: cId, msgId: mId } = parseBufferKey(key);
      const target = findTargetMessage(state.conversations[cId]?.messages, mId);
      if (target) target.thinking = thinking;
    }
  });
}

export interface ConversationAgentState {
  status: AgentStatus;
  currentTool: string | null;
  retryInfo: RetryInfo | null;
  thinkingStartTime: number | null;
  activeAgentNames: string[];
}

export const IDLE_AGENT_STATE: ConversationAgentState = {
  status: 'idle',
  currentTool: null,
  retryInfo: null,
  thinkingStartTime: null,
  activeAgentNames: [],
};

export function getConversationAgentState(
  agentStates: Map<string, ConversationAgentState>,
  conversationId: string | null | undefined,
): ConversationAgentState {
  if (!conversationId) return IDLE_AGENT_STATE;
  return agentStates.get(conversationId) ?? IDLE_AGENT_STATE;
}

function isIdleAgentState(state: ConversationAgentState): boolean {
  return state.status === 'idle'
    && state.currentTool === null
    && state.retryInfo === null
    && state.thinkingStartTime === null
    && state.activeAgentNames.length === 0;
}

function removeConversationAgentState(
  agentStates: Map<string, ConversationAgentState>,
  conversationId: string,
): Map<string, ConversationAgentState> {
  if (!agentStates.has(conversationId)) return agentStates;
  const next = new Map(agentStates);
  next.delete(conversationId);
  return next;
}

function upsertConversationAgentState(
  agentStates: Map<string, ConversationAgentState>,
  conversationId: string,
  nextState: ConversationAgentState,
): Map<string, ConversationAgentState> {
  const next = new Map(agentStates);
  if (isIdleAgentState(nextState)) next.delete(conversationId);
  else next.set(conversationId, nextState);
  return next;
}

// Note: Old localStorage persistence limits (MAX_CONVERSATIONS, MAX_MESSAGES_PER_CONVERSATION,
// KEEP_FIRST_MESSAGES, stripImageDataForPersist) removed in v4.
// Messages are now persisted to JSONL files — no localStorage size constraints.

interface ChatState {
  /** Lightweight metadata index — persisted to localStorage + index.json on disk.
   *  This is the source of truth for "what conversations exist". */
  conversationIndex: Record<string, ConversationMeta>;
  /** Active/loaded conversations with full messages — NOT persisted.
   *  Only contains the active conversation + LRU cache of recent ones (~5). */
  conversations: Record<string, Conversation>;
  /** Session-only results stay visible after the full conversation is unloaded. */
  unreadResults: Partial<Record<string, 'completed' | 'error'>>;
  /** Conversations whose record is on disk and could not be read — NOT persisted.
   *  Such a conversation is held in `conversations` under no form: an unread
   *  record is unknown, never empty. A read that succeeds removes the entry. */
  loadFailures: Record<string, true>;
  activeConversationId: string | null;
  /** Per-conversation live agent state. Ephemeral; never persisted. */
  agentStates: Map<string, ConversationAgentState>;
  // Token usage tracking
  currentUsage: TokenUsage | null;
  // Pending prefill supplements the target draft. A new-task intent resets its route.
  pendingInput: string | null;
  pendingInputStartsTask: boolean;
  // Pending input to APPEND to the current draft (does not clobber an
  // in-progress composer draft). Ephemeral one-shot buffer drained by
  // ChatInput. Used only by the inline-widget `window.sendPrompt` bridge —
  // kept separate from command-aware prefills so widget text stays literal.
  pendingInputAppend: string | null;
  // Bumped to move the caret into the composer without touching its draft
  // (a card asking the user to say what to change). Ephemeral.
  composerFocusRequest: number;
  // Pending agent name — set when starting a chat from an agent surface (toolbox
  // detail panel, agent selector, etc.) so the welcome screen can render an
  // agent-themed intro. Cleared on next startNewConversation or when a real
  // message is added. Ephemeral, not persisted. Stores the agent's registry
  // key (i.e. the same name used for @mention).
  pendingAgentName: string | null;
  pendingExpertContact: ExpertContact | null;
  stagedExpertContacts: Record<string, ExpertContact>;
  expertContactReceipts: Record<string, ExpertContactReceipt>;
  // Pending search jump: set when a full-text search hit is picked. ChatView
  // scrolls to and briefly highlights the first message in `convId` whose text
  // contains `query`. Ephemeral one-shot, consumed by ChatView then cleared.
  // NOT persisted.
  pendingSearchJump: { convId: string; query: string; messageId?: string } | null;
  // Pending references injected from a doc preview selection toolbar. Ephemeral
  // one-shot buffer (mirrors pendingInput): ChatInput drains it into local
  // state then clears. NOT persisted.
  pendingReferences: ChatReference[];
  // Pending file attachments injected from the workspace file tree's "Add to
  // chat" context menu item. Ephemeral one-shot buffer (mirrors
  // pendingReferences): ChatInput drains only the records for its own
  // draftKey into local attachment state via processFilePaths, then clears
  // that draft bucket. NOT persisted.
  pendingAttachmentRequests: PendingAttachmentRequest[];
  /** Bumped whenever a conversation's outputs manifest materially changes
   *  from outside the snapshot hot path — currently: after
   *  installSharedAttachments writes newly imported files. FileAttachment
   *  watches this so it re-resolves once the async import finishes, rather
   *  than getting stuck showing "missing" because it read the manifest
   *  before the install side-effects landed. Ephemeral, not persisted. */
  outputsRev: Record<string, number>;
  /** Permission mode selected on the welcome screen before any conversation exists.
   *  Consumed by createConversation() and applied as the new conversation's initial
   *  permissionMode. Does NOT modify the global settingsStore default. Ephemeral. */
  pendingPermissionMode: PermissionMode | undefined;
  /** Team picked in the composer before a conversation exists (welcome page);
   *  consumed by createConversation, mirrors pendingPermissionMode. */
  pendingTeamId: string | undefined;
  /** Whether the welcome owner follows the app default or an explicit selection. */
  pendingOwnerSource: 'app' | 'user' | undefined;
  /** The app (mode / scene) the welcome page is showing, captured onto the next
   *  conversation the way pendingTeamId is. Ephemeral, not persisted. */
  pendingAppBinding: ConversationAppBinding | undefined;
}

interface ChatActions {
  createConversation: (workspacePath?: string | null, options?: { scheduledTaskId?: string; triggerId?: string; teamId?: string; imChannelId?: string; imPlatform?: string; projectId?: string; skipActivate?: boolean }) => string;
  startNewConversation: () => void;
  switchConversation: (id: string) => Promise<void>;
  completeBranchInitialOpen: (id: string) => void;
  setConversationWorkspace: (convId: string, path: string | null) => void;
  setConversationProject: (convId: string, projectId: string | undefined) => void;
  setConversationModel: (
    convId: string,
    model: { providerId: string; modelId: string } | undefined,
    options?: { durable?: boolean },
  ) => void;
  /** Pin / clear the team whose leader runs this conversation (persisted in the index). */
  setConversationTeamId: (convId: string, teamId: string | undefined) => void;
  /** Goal mode: write the conversation's goal (undefined clears it). Callers go through goalService. */
  setConversationGoal: (convId: string, goal: GoalState | undefined) => void;
  setPendingTeamId: (teamId: string | undefined, source?: 'app' | 'user') => void;
  setPendingAppBinding: (binding: ConversationAppBinding | undefined) => void;
  setConversationPermissionMode: (convId: string, mode: PermissionMode | undefined) => void;
  setPendingPermissionMode: (mode: PermissionMode | undefined) => void;
  deleteConversation: (id: string) => void;
  renameConversation: (id: string, title: string) => void;

  addMessage: (convId: string, message: Message) => void;
  /** Append a streaming token. If `msgId` is provided, append to that specific message;
   *  otherwise fall back to the last message in the conversation. Pass `msgId` whenever
   *  the agent loop is streaming so mid-stream user messages don't get corrupted. */
  appendToLastMessage: (convId: string, token: string, msgId?: string) => void;
  setLastMessageContent: (convId: string, content: string, msgId?: string) => void;
  finishStreaming: (convId: string, msgId?: string) => void;
  updateToolCall: (convId: string, messageId: string, toolCallId: string, result: string, resultContent?: ToolResultContent[], isError?: boolean, hideScreenshot?: boolean, metadata?: ToolExecutionMetadata) => void;
  checkpointToolCallMetadata: (convId: string, messageId: string, toolCallId: string, metadata: ToolExecutionMetadata) => void;
  /**
   * Persist the user's click on an interactive notice card attached to a
   * tool call (see `ToolCall.noticeCardAction`). Called from the card
   * React component when [采纳] / [拒绝] / [这类别] is clicked. Writes
   * through to disk via replaceMessageById so reload keeps the state.
   */
  setToolCallNoticeCardAction: (convId: string, messageId: string, toolCallId: string, action: NoticeCardAction) => void;
  /**
   * Record the MCP Apps interface a tool step turned out to have
   * (`ToolCall.ui`). Written once by `ToolCallsGroup` the first time the step
   * renders, because `ToolDefinition.ui` lives only in the renderer's MCP
   * client — it never reaches the sidecar loop that creates the tool call.
   * No-op when the step already carries the same `ui`.
   */
  setToolCallAppUi: (convId: string, messageId: string, toolCallId: string, ui: NonNullable<ToolCall['ui']>) => void;
  /**
   * Persist the MCP App interface's `ui/update-model-context` text on a step.
   * Overwrite semantics (spec §4.3: each update replaces the last), capped by
   * the caller. No-op when the step already carries the same text.
   */
  setToolCallModelContext: (convId: string, messageId: string, toolCallId: string, modelContext: string) => void;
  setToolCallSandboxRecoveryAction: (convId: string, messageId: string, toolCallId: string, action: SandboxRecoveryAction) => Promise<void>;
  /** Settle a turn-cap notice card so the choice survives a reload. */
  setMaxTurnsNoticeAction: (convId: string, messageId: string, action: MaxTurnsNoticeAction) => Promise<void>;
  setToolCallUserQuestionAnswers: (convId: string, messageId: string, toolCallId: string, answers: UserQuestionResult) => void;
  /**
   * Stash a post-loop proposal signal on the conversation so the next
   * run can carry a one-shot nudge in its volatile context tail.
   * Ephemeral — not persisted. See `proposalSignal.ts`.
   */
  setPendingProposalSignal: (convId: string, signal: import('../core/agent/proposalSignal').ProposalSignal | undefined) => void;

  // New message operations
  editMessage: (convId: string, messageId: string, newContent: string) => void;
  /** The message submits `request` in the place of the image edit it had. */
  setImageEditRequest: (convId: string, messageId: string, request: NonNullable<Message['imageEditRequest']>) => void;
  updateUserMessageRun: (
    convId: string,
    messageId: string,
    patch: {
      state: NonNullable<Message['runState']>;
      /** The run that takes a message the conversation already holds. */
      runId?: string;
      error?: string;
      errorDetails?: UpstreamErrorDetails;
      errorKind?: Message['runErrorKind'];
      /** Kept only with `state: 'interrupted'`. */
      interruptCause?: Message['runInterruptCause'];
      content?: Message['content'];
      skill?: Message['skill'];
      delegateAgent?: Message['delegateAgent'];
    },
  ) => void;
  /**
   * The sole delete/truncate primitive (plan stage 3 — `deleteMessage` and
   * `deleteLoopMessages` are retired). Cuts `messageId` and everything after
   * it from the in-memory slice, then durably persists the cut via
   * `appendTruncateEvent` — see the implementation for the exact wiring and
   * the in-memory-only fallback.
   */
  deleteMessagesFrom: (convId: string, messageId: string) => void;
  updateMessageThinking: (convId: string, thinking: string, msgId?: string) => void;
  updateMessageThinkingDuration: (convId: string, duration: number, msgId?: string) => void;
  /** Records the Anthropic signature for the message's `thinking` (see `Message.thinkingSignature`). */
  updateMessageThinkingSignature: (convId: string, signature: string, msgId?: string) => void;
  /** Appends one opaque `redacted_thinking` payload (see `Message.redactedThinking`). */
  appendMessageRedactedThinking: (convId: string, data: string, msgId?: string) => void;
  updateMessageUsage: (convId: string, usage: TokenUsage & { promptTokens?: number }, msgId?: string) => void;
  /**
   * Force a specific message's `isStreaming` flag directly (looked up by exact
   * `messageId`, no FALLBACK_LAST fanout like `finishStreaming`/`appendToLastMessage`).
   * Extracted from an agentLoop.ts `useChatStore.setState` escape hatch (the
   * "user enqueued more input while the turn ended without tool calls" rescue
   * path) — kept as a narrow, purpose-specific action rather than generalizing
   * `finishStreaming` because callers here intentionally do NOT want the
   * disk-persistence / per-conversation agent-state cleanup `finishStreaming` has.
   */
  setMessageStreamingFlag: (convId: string, messageId: string, streaming: boolean) => void;
  /**
   * Atomically attach the finalized tool calls to an assistant message and
   * mark it done streaming, in one mutation. Extracted from a toolExecutor.ts
   * raw `useChatStore.setState` escape hatch (exact `messageId` lookup, no
   * FALLBACK_LAST fanout — same shape as `setMessageStreamingFlag`). The two
   * fields are set together because they represent a single transition (the
   * assistant's streamed response has finished and its tool calls are now
   * known) — splitting them into two calls would let a re-render observe an
   * inconsistent in-between state.
   */
  setMessageToolCalls: (convId: string, messageId: string, toolCalls: ToolCall[]) => void;
  appendToolCallContext: (convId: string, loopId: string, context: ToolCallForContext) => void;
  /**
   * Append one EXTRA tool call entry to the last assistant message of the
   * given loop — used to persist a subagent's image-bearing tool call
   * (`hidden` + `fromSubagent`, see the ToolCall type doc) so child-step
   * image backfill has a payload to join on after reload. Same
   * loopId-targeting as `appendToolCallContext`.
   */
  appendMessageToolCall: (convId: string, loopId: string, toolCall: ToolCall) => void;
  setExecutionStepsSnapshot: (convId: string, loopId: string, steps: ExecutionStepSnapshot[]) => void;
  setPlannedStepsSnapshot: (convId: string, loopId: string, steps: PlannedStep[]) => void;

  // Streaming control
  getAbortController: (convId: string) => AbortController;
  /** True when a live agent loop holds a controller for this conversation. */
  hasAbortController: (convId: string) => boolean;
  /**
   * `opts.fromSidecarFrame` is set ONLY by frameApplier.ts's special-cased
   * dispatch of the sidecar's own authoritative "stopped" decoration frame
   * (P1-3c-1) — never by a direct caller (Stop button et al). See this
   * action's own doc for the full branching rationale.
   */
  cancelStreaming: (convId: string, opts?: {
    fromSidecarFrame?: boolean;
    /** Safe, non-user-authored identifier for the surface that stopped the run. */
    source?: string;
  }) => void;
  /**
   * Drop the conversation's registered controller. Pass `owned` to make the
   * clear ownership-checked: a run tearing down asynchronously must not
   * delete a controller that a NEWER run has since registered for the same
   * conversation, which would leave that run's Stop button inert.
   */
  clearAbortController: (convId: string, owned?: AbortController) => void;
  /**
   * Clear a conversation's single-turn-lifecycle skill activation state
   * (`activeSkills`/`activeSkillArgs`). Extracted from an agentLoop.ts
   * `useChatStore.setState` escape hatch inside `deactivateAllSkills()` — the
   * caller still owns the "only mutate if something is active" guard and the
   * `clearAllSkillHooks()` side effect; this action is only the store mutation.
   */
  deactivateConversationSkills: (convId: string) => void;

  setAgentStatus: (convId: string, status: AgentStatus, tool?: string, agentName?: string) => void;
  setRetryInfo: (convId: string, info: RetryInfo | null) => void;
  removeActiveAgent: (convId: string, agentName: string) => void;
  setCurrentUsage: (usage: TokenUsage | null) => void;
  setPendingInput: (text: string | null, options?: { startsTask?: boolean }) => void;
  setPendingSearchJump: (v: { convId: string; query: string; messageId?: string } | null) => void;
  appendPendingInput: (text: string | null) => void;
  requestComposerFocus: () => void;
  addPendingReference: (ref: ChatReference) => void;
  clearPendingReferences: () => void;
  addPendingAttachment: (request: PendingAttachmentRequest) => void;
  clearPendingAttachments: (draftKey?: string) => void;
  setPendingAgent: (agentName: string | null) => void;
  setPendingExpertContact: (contact: ExpertContact | null) => void;
  stageExpertContact: (convId: string, contact: ExpertContact) => void;
  recoverExpertContacts: () => Promise<void>;
  clearStagedExpertContact: (convId: string) => void;
  setConversationStatus: (convId: string, status: ConversationStatus) => void;
  clearCompletedStatus: (convId: string) => void;

  // MCP per-session toggle
  toggleMCPServer: (convId: string, serverName: string) => void;
  /** Update loaded per-session MCP filters after a custom server rename. */
  renameMCPServerReferences: (oldName: string, newName: string) => void;

  setContextUsage: (convId: string, usage: NonNullable<Conversation['contextUsage']> | undefined) => void;
  setIsCompressing: (convId: string, value: boolean, loopId?: string) => void;

  // Export/Import
  exportConversation: (convId: string) => string | null;
  /**
   * `restoringDeleted` marks JSON this session produced itself (the undo of a
   * delete): the conversation comes back with its workspace, permission mode
   * and other local bindings. Without it a raw conversation JSON is a file
   * from disk and carries none of them.
   */
  importConversation: (json: string, options?: { restoringDeleted?: boolean }) => string | null;
  /**
   * Build a redacted, portable share bundle for the given conversation.
   * Returns null if the conversation does not exist. Caller is responsible
   * for awaiting `loadConversation(convId)` when the conversation may not be
   * in the in-memory cache — this action does the load itself.
   */
  exportConversationForShare: (
    convId: string,
    opts?: {
      tier?: import('../core/session/shareBundle').ShareTier;
      signal?: AbortSignal;
      onProgress?: (done: number, total: number) => void;
    },
  ) => Promise<import('../core/session/shareBundle').ShareBundle | null>;

  // Persistence — load conversation from disk on demand
  loadConversation: (convId: string) => Promise<void>;
  /** Read again a conversation whose record could not be read. Calls made while
   *  a read is in flight share that read. */
  retryLoadConversation: (convId: string) => Promise<void>;
  unloadOldConversations: () => void;
}

export type ChatStore = ChatState & ChatActions;

// Monotonic counter to discard stale switchConversation results on rapid clicks
let switchSeq = 0;

/** Retry reads in flight, one per conversation: the re-entry check of `retryLoadConversation`. */
const loadRetries = new Map<string, Promise<void>>();

// persist writes even for fields excluded by partialize. Keep the original setter private.
let setDisplay: StoreApi<ChatStore>['setState'];
function withDisplay<M extends [StoreMutatorIdentifier, unknown][]>(initialize: StateCreator<ChatStore, [], M>): StateCreator<ChatStore, [], M> {
  return (set, get, api) => {
    setDisplay = set;
    return initialize(set, get, api);
  };
}

export function displayCloudConversation(id: string, conversation: Conversation | null, agent?: ConversationAgentState | null) {
  setDisplay(state => {
    const previous = state.conversations[id];
    const entry = state.conversationIndex[id];
    if ((previous && (!previous.readOnly || previous.importedFrom)) || (entry && (!entry.readOnly || entry.importedFrom))) return state;
    const conversations = { ...state.conversations };
    if (conversation) {
      if (!conversation.readOnly || conversation.importedFrom || conversation.id !== id) return state;
      conversations[id] = conversation;
    } else {
      if (entry) return state;
      delete conversations[id];
    }
    const agentStates = !conversation || agent === null ? removeConversationAgentState(state.agentStates, id)
      : agent ? upsertConversationAgentState(state.agentStates, id, agent) : state.agentStates;
    return { conversations, agentStates };
  });
}

/** First user messages whose model-written title waits for the first reply to end (never persisted). */
const titlePending = new Map<string, { message: Message; autoTitle: string }>();
/** Conversations whose title call went out; their next run asks it to step aside. */
const titleSent = new Set<string>();

// The model resolver reads chatStore too. Load it separately and share its
// initialization across title requests and aborts.
let titleModelCalls: Promise<typeof import('../core/llm/llmCall')> | undefined;
function loadTitleModules() {
  titleModelCalls ??= import('../core/llm/llmCall');
  return Promise.all([import('../core/session/titleGen'), titleModelCalls]);
}

export const useChatStore = create<ChatStore>()(withDisplay(
  persist(
    immer((set, get) => ({
      conversationIndex: {} as Record<string, ConversationMeta>,
      conversations: {},
      unreadResults: {},
      loadFailures: {},
      activeConversationId: null,
      agentStates: new Map(),
      currentUsage: null,
      outputsRev: {} as Record<string, number>,
      pendingInput: null,
      pendingInputStartsTask: false,
      pendingInputAppend: null,
      composerFocusRequest: 0,
      pendingAgentName: null,
      pendingExpertContact: null,
      stagedExpertContacts: {},
      expertContactReceipts: {},
      pendingSearchJump: null,
      pendingReferences: [],
      pendingAttachmentRequests: [],
      pendingPermissionMode: undefined,
      pendingTeamId: undefined,
      pendingOwnerSource: undefined,
      pendingAppBinding: undefined,

      createConversation: (workspacePath, options) => {
        const id = generateId();
        const now = Date.now();
        // Auto-associate with a project when workspace matches. Covers the
        // welcome-page "create project → type first message" flow where the
        // caller never has a projectId to pass. Explicit options.projectId
        // still wins (schedule / trigger / IM can override).
        let resolvedProjectId = options?.projectId;
        if (!resolvedProjectId && workspacePath) {
          const project = useProjectStore.getState().getProjectByWorkspace(workspacePath);
          if (project) resolvedProjectId = project.id;
        }
        // The welcome-page picks — the team chip and the permission mode —
        // belong to the conversation the user is about to open. The creators
        // of an unattended run (scheduler / trigger / IM inbound / file
        // watcher) pass skipActivate and must neither inherit nor clear them:
        // such a run would otherwise take an authority the user chose for a
        // conversation of their own, and keep it on the row for ever.
        const consumePendingPicks = !options?.skipActivate;
        const initialTeamId = options?.teamId ?? (consumePendingPicks ? get().pendingTeamId : undefined);
        // The app binding travels with the team pin: both describe the welcome
        // page the user is sending from, and only that conversation gets them.
        const initialAppBinding = consumePendingPicks ? get().pendingAppBinding : undefined;
        // Pin the new-conversation default at creation (issue #545) so an empty
        // conversation never drifts with later picks elsewhere. An uninitialized
        // enterprise store skips this: until its async init() resolves, a
        // managed provider may not be registered yet and the default may still
        // be about to change; background creators can run that early, and
        // agentLoop's first-run pin covers those conversations.
        const accountReady = useEnterpriseStore.getState().initialized;
        const defaultModel = useSettingsStore.getState().activeModel;
        const initialModel = accountReady && defaultModel?.modelId
          ? { providerId: defaultModel.providerId, modelId: defaultModel.modelId }
          : undefined;
        // The mode picked on the new-task page belongs to the conversation
        // from its first moment, in memory and in its index entry.
        const initialPermissionMode = consumePendingPicks
          ? acceptConversationPermissionMode(get().pendingPermissionMode)
          : undefined;
        const meta: ConversationMeta = {
          id,
          title: getDefaultConvTitle(),
          createdAt: now,
          updatedAt: now,
          lastUserMessageAt: null,
          messageCount: 0,
          workspacePath: workspacePath ?? null,
          ...(options?.scheduledTaskId ? { scheduledTaskId: options.scheduledTaskId } : {}),
          ...(options?.triggerId ? { triggerId: options.triggerId } : {}),
          ...(initialTeamId ? { teamId: initialTeamId } : {}),
          ...(initialAppBinding ? { appBinding: initialAppBinding } : {}),
          ...(options?.imChannelId ? { imChannelId: options.imChannelId, imPlatform: options.imPlatform } : {}),
          ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
          ...(initialModel ? { model: initialModel } : {}),
          ...(initialPermissionMode ? { permissionMode: initialPermissionMode } : {}),
        };
        conversationPersistenceRevisions.set(id, Symbol());
        set((state) => {
          state.conversations[id] = {
            ...meta,
            messages: [],
            status: 'idle',
          };
          state.conversationIndex[id] = meta;
          if (!options?.skipActivate) {
            state.activeConversationId = id;
          }
          if (consumePendingPicks) {
            state.pendingPermissionMode = undefined;
            state.pendingTeamId = undefined;
            state.pendingOwnerSource = undefined;
            state.pendingAppBinding = undefined;
          }
        });
        // Sync index to disk (fire-and-forget). Also write-through the SQLite
        // catalog (message-storage P0) — best-effort, reconcile is the net.
        import('../core/session/conversationStorage').then(({ updateIndexEntry, catalogUpsertConversation }) => {
          updateIndexEntry(meta).catch(() => {});
          catalogUpsertConversation(meta).catch(() => {});
        });
        // Sync global workspace to match the new conversation.
        // Clear when no workspace so UI doesn't show a stale path from a previous conversation.
        if (!options?.skipActivate) {
          if (workspacePath) {
            useWorkspaceStore.getState().setWorkspace(workspacePath);
          } else {
            useWorkspaceStore.getState().clearWorkspace();
          }
        }
        return id;
      },

      startNewConversation: () => {
        set((state) => {
          state.activeConversationId = null;
          state.pendingAgentName = null;
          state.pendingTeamId = undefined;
          state.pendingOwnerSource = undefined;
          state.pendingAppBinding = undefined;
          state.pendingExpertContact = null;
        });
        // Top-level "新建任务" is semantically "step out of the current
        // project context" — clear the global workspace so the welcome
        // page starts fresh, no ambient project leak. If the user's new
        // task needs a workspace, agent will call request_workspace (see
        // orchestrator workspace-hint + skill_manage error hint).
        useWorkspaceStore.getState().clearWorkspace();
      },

      switchConversation: async (id) => {
        const seq = ++switchSeq;

        // Load from disk first if not in memory — ensures data is ready
        // before activeConversationId changes, so React renders only once
        // (no flash of welcome page during LRU cache miss)
        if (!get().conversations[id] && get().conversationIndex[id]) {
          await get().loadConversation(id);
        }

        // Discard if user already clicked another conversation while loading
        if (seq !== switchSeq) return;

        set((state) => {
          state.activeConversationId = id;
          state.pendingExpertContact = null;
          state.pendingAgentName = null;
          state.pendingAppBinding = undefined;
        });

        // Unload old conversations AFTER activeConversationId is set,
        // so the target conversation is protected from eviction
        get().unloadOldConversations();

        // Sync workspace to the target conversation. If the target has no
        // binding, clear so UI doesn't show a stale workspace from the
        // previous conv — users expect conversation and workspace to
        // track together. Downstream "tool lost workspace mid-session"
        // bugs from the earlier cascade (4ba56d3 / b2b69c6 / ffeb7cb)
        // are handled by those existing defensive patches + request_
        // workspace agent fallback (Task #37), not by this switch path.
        const ws = useWorkspaceStore.getState();
        const conv = get().conversations[id];
        if (conv?.workspacePath) {
          ws.setWorkspace(conv.workspacePath);
        } else {
          const meta = get().conversationIndex[id];
          if (meta?.workspacePath) ws.setWorkspace(meta.workspacePath);
          else ws.clearWorkspace();
        }
      },

      completeBranchInitialOpen: (id) => {
        set(state => {
          const conversation = state.conversations[id];
          const meta = state.conversationIndex[id];
          if (conversation) delete conversation.branchInitialOpenPending;
          if (meta) delete meta.branchInitialOpenPending;
        });
        persistConversationIndexEntry(id);
      },

      setConversationWorkspace: (convId, path) => {
        set((state) => {
          const conv = state.conversations[convId];
          if (conv) {
            conv.workspacePath = path;
          }
          if (state.conversationIndex[convId]) {
            state.conversationIndex[convId].workspacePath = path;
          }
        });
        // Persist to disk index — mirrors setConversationProject
        import('../core/session/conversationStorage').then(({ updateIndexEntry }) => {
          const meta = get().conversationIndex[convId];
          if (meta) updateIndexEntry(meta).catch(() => {});
        });
      },

      setConversationProject: (convId, projectId) => {
        set((state) => {
          const conv = state.conversations[convId];
          if (conv) {
            conv.projectId = projectId;
          }
          if (state.conversationIndex[convId]) {
            state.conversationIndex[convId].projectId = projectId;
          }
        });
        // Persist to disk index
        import('../core/session/conversationStorage').then(({ updateIndexEntry }) => {
          const meta = get().conversationIndex[convId];
          if (meta) updateIndexEntry(meta).catch(() => {});
        });
      },

      // Pin a model to a conversation (undefined = clear → inherit global).
      // Updates both the loaded conversation and the index entry, then persists
      // the entry. agentLoop reads conv.model first and pins on first run: that
      // write is best effort and stays out of the conversation's durability
      // barrier, so it cannot end the run that made it. A pick by the user
      // (`durable`) is on disk before its write reports done.
      setConversationModel: (convId, model, options) => {
        set((state) => {
          const conv = state.conversations[convId];
          if (conv) {
            conv.model = model;
          }
          if (state.conversationIndex[convId]) {
            state.conversationIndex[convId].model = model;
          }
        });
        if (options?.durable) {
          persistConversationIndexEntry(convId);
          return;
        }
        import('../core/session/conversationStorage').then(({ updateIndexEntry }) => {
          const meta = get().conversationIndex[convId];
          if (meta) updateIndexEntry(meta).catch(() => {});
        });
      },

      setConversationGoal: (convId, goal) => {
        set((state) => {
          const conv = state.conversations[convId];
          if (conv) {
            if (goal) conv.goal = goal;
            else delete conv.goal;
          }
          const meta = state.conversationIndex[convId];
          if (meta) {
            if (goal) meta.goal = goal;
            else delete meta.goal;
          }
        });
        // Persist to disk index (same path as the per-conversation team pin)
        import('../core/session/conversationStorage').then(({ updateIndexEntry }) => {
          const meta = get().conversationIndex[convId];
          if (meta) updateIndexEntry(meta).catch(() => {});
        });
      },

      setConversationTeamId: (convId, teamId) => {
        set((state) => {
          const conv = state.conversations[convId];
          if (conv) {
            conv.teamId = teamId;
          }
          if (state.conversationIndex[convId]) {
            state.conversationIndex[convId].teamId = teamId;
          }
        });
        // Persist to disk index (same path as the per-conversation model pin)
        import('../core/session/conversationStorage').then(({ updateIndexEntry }) => {
          const meta = get().conversationIndex[convId];
          if (meta) updateIndexEntry(meta).catch(() => {});
        });
      },

      setPendingAppBinding: (binding) => set((state) => { state.pendingAppBinding = binding; }),

      setPendingTeamId: (teamId, source = 'user') => {
        set((state) => {
          state.pendingTeamId = teamId;
          state.pendingOwnerSource = source;
          if (state.pendingExpertContact?.identity.key !== `team:${teamId}`) state.pendingExpertContact = null;
        });
      },

      // The conversation's own permission mode (undefined = follow the global
      // default). Updates the loaded conversation and the index entry, then
      // persists the entry. The accepted values are decided in one place,
      // `acceptConversationPermissionMode`, which the restore asks as well.
      setConversationPermissionMode: (convId, mode) => {
        if (mode !== undefined && acceptConversationPermissionMode(mode) === undefined) {
          throw new TypeError(`Unknown permission mode: ${String(mode)}`);
        }
        if (!get().conversations[convId] && !get().conversationIndex[convId]) return;
        set((state) => {
          const conv = state.conversations[convId];
          if (conv) conv.permissionMode = mode;
          const entry = state.conversationIndex[convId];
          if (entry) {
            if (mode) entry.permissionMode = mode;
            else delete entry.permissionMode;
          }
        });
        persistConversationIndexEntry(convId);
      },

      setPendingPermissionMode: (mode) => {
        set((state) => {
          state.pendingPermissionMode = mode;
        });
      },

      deleteConversation: (id) => {
        conversationPersistenceRevisions.delete(id);
        titlePending.delete(id);
        titleSent.delete(id);
        // P1-3c-2 (design doc §3 change 3 / P1-3C-SCOUT-REPORT.md §5
        // "secondary finding"): this abort MUST run before the `conversations`/
        // `conversationIndex` deletion below — verified still true, not just
        // assumed. `controller` here is the SAME AbortController instance
        // `agentLoopRunner.ts`'s `runAgentLoopDispatched` registers into via
        // `getAbortRegistry().getAbortController(conversationId)` (both read
        // through this module's `abortControllers` Map), so `.abort()` fires
        // that file's `onShellAbort` listener → the acknowledged
        // `agent.abort { runId }` request, the exact same signal the Stop
        // button (`cancelStreaming`) sends. This synchronous store action
        // cannot await that ACK, so the sidecar can still be mid-flight on a
        // `tool.invoke` when the record is erased. `handleMainLoopToolInvoke`
        // (agentLoopRunner.ts) closes that
        // residual window by refusing to execute a tool once the conversation
        // record here is gone, so the ordering below (abort, THEN erase) is
        // sufficient — no need to await the sidecar ACK here (would require making
        // this action async, breaking its synchronous call contract).
        //
        // Cancel any ongoing streaming for this conversation
        const controller = abortControllers.get(id);
        if (controller) {
          controller.abort('conversation-deleted');
          abortControllers.delete(id);
        }
        // Clean up per-conversation state in external modules
        clearInputQueue(id);
        useTeamConfirmationStore.getState().clearConversation(id);
        clearSkillHooksByConversation(id);
        resetSessionPromotions(id);
        useTaskExecutionStore.getState().clearConversation(id);
        useWorkProcessFoldStore.getState().clearConversation(id);
        // Browser-automation observability (batch 1 fix-wave): per-conversation
        // repeat/fallback trackers and the tab→origin cache in
        // core/observability/browserSignals.ts would otherwise accumulate one
        // dead entry per deleted conversation forever in a long-lived session.
        clearBrowserToolTrackers(id);
        // What its agents read: a subagent nested in the sidecar's loop has no
        // run end in this process, so its records go with the conversation.
        forgetConversationFileReads(id);
        // Workspace subagent tabs are conversation-owned. Close them before
        // clearing their ephemeral batches so the active view lease is
        // released synchronously and no clickable dead tab survives deletion.
        usePreviewStore.getState().closeSubagentTabsForConversation(id);
        // Browser tabs an agent adopted for this conversation are owned by the
        // tab RECORD, so dropping it here is what destroys the native view.
        // Without this the view keeps running with no strip anywhere able to
        // show or close it: the tab is invisible in every other conversation,
        // and this one is about to stop existing.
        usePreviewStore.getState().closeOwnedTabsForConversation(id);
        // ...and the same for main-side views this renderer holds no record of
        // (a headless fallback view, an adoption still in flight). Fire-and-
        // forget, failure-swallowed, like the disk cleanups below.
        disposeOwnedBrowserViews(id);
        useBatchProgressStore.getState().clearConversation(id);
        // A conversation deleted here is never taken back from a restored server.
        forgetSent(id);
        // What it kept of a cloud task (its link, its write-backs) goes with it.
        useCloudTaskStore.getState().forgetLocal(id);
        clearConversationComposerDraft(
          id,
          getComposerDraftScopeForEnterpriseMode(useEnterpriseStore.getState().mode),
        );
        // Clean up disk files (JSONL messages, tool results, outputs)
        import('../core/session/conversationStorage').then(({ deleteConversationFiles, removeIndexEntry, catalogMarkMissing }) => {
          deleteConversationFiles(id).catch(() => {});
          removeIndexEntry(id).catch(() => {});
          // Write-through the SQLite catalog: soft-delete the row (message-
          // storage P0). Best-effort; reconcile also marks it missing once the
          // JSONL is gone.
          catalogMarkMissing(id).catch(() => {});
        }).catch(() => {});
        // Legacy cleanup: session memory files (tool results offloaded to disk)
        import('../core/session/sessionMemory').then(({ cleanupConversationResults }) => {
          cleanupConversationResults(id).catch(() => {});
        }).catch(() => {});
        // Output snapshots: clears in-memory manifest cache + defensive disk rm
        // (deleteConversationFiles already rm -rf's the conv dir, this is mostly for cache)
        import('../core/session/outputSnapshots').then(({ cleanupConversationOutputs }) => {
          cleanupConversationOutputs(id).catch(() => {});
        }).catch(() => {});
        // Clean up IM session pointing to this conversation (lazy import to avoid circular deps)
        import('./imChannelStore').then(({ useIMChannelStore }) => {
          const imStore = useIMChannelStore.getState();
          for (const [key, session] of Object.entries(imStore.sessions)) {
            if (session.conversationId === id) {
              imStore.removeSession(key);
            }
          }
        }).catch(() => {});
        // Drain pending ask_user_question for this conversation on delete.
        import('../core/agent/permissionBridge').then(({ drainUserQuestionsForConversation }) => {
          drainUserQuestionsForConversation(id);
        }).catch(() => {});
        // Clear plan mode state to prevent the module-level Map from leaking
        // an entry for a conversation that no longer exists.
        clearPlanMode(id);
        // Same for the goal-mode armed flag (process-local, never persisted).
        clearGoalActivation(id);
        const wasActive = get().activeConversationId === id;
        // Compute the successor BEFORE the deletion mutates state, so the
        // helper can see the deleted entry's scope (projectId / scheduledTaskId
        // / triggerId) and pick a neighbor from the same section. Computing
        // post-delete would lose that scope info.
        const nextActiveId = wasActive
          ? findNextActiveConversation(get().conversationIndex, id)
          : null;
        const nextAgentStates = removeConversationAgentState(get().agentStates, id);
        set((state) => {
          delete state.conversations[id];
          delete state.unreadResults[id];
          delete state.loadFailures[id];
          delete state.stagedExpertContacts[id];
          delete state.conversationIndex[id];
          state.agentStates = nextAgentStates;
          if (state.activeConversationId === id) {
            state.activeConversationId = nextActiveId;
          }
        });
        // Clear any notice badge attached to the deleted conversation —
        // the conv no longer exists, leaving the count would just leak
        // (compounded by clearAll being keyed on conv id).
        import('./noticeBadgeStore').then(({ useNoticeBadgeStore }) => {
          useNoticeBadgeStore.getState().clear(id);
        }).catch(() => {});
        // The successor active conv: lazy-load model means messages may not
        // be in `conversations` yet, leaving ChatView stuck on the skeleton
        // until the user clicks the conv manually. Mirror what
        // switchConversation does on click: load + clear that conv's badge
        // (otherwise a stale notification badge would carry into the new
        // active view).
        if (nextActiveId) {
          if (!get().conversations[nextActiveId]) {
            get().loadConversation(nextActiveId).catch((err) => {
              console.warn('[chatStore] failed to load successor after delete:', err);
            });
          }
          import('./noticeBadgeStore').then(({ useNoticeBadgeStore }) => {
            useNoticeBadgeStore.getState().clear(nextActiveId);
          }).catch(() => {});
        }
        // Sync workspace to the newly active conversation
        if (wasActive) {
          const { activeConversationId, conversations } = get();
          const ws = useWorkspaceStore.getState();
          const nextConv = activeConversationId ? conversations[activeConversationId] : null;
          if (nextConv?.workspacePath) {
            ws.setWorkspace(nextConv.workspacePath);
          } else {
            ws.clearWorkspace();
          }
        }
      },

      renameConversation: (id, title) => {
        if (get().conversationIndex[id] || get().conversations[id]) {
          conversationPersistenceRevisions.set(id, Symbol());
        }
        set((state) => {
          if (state.conversations[id]) {
            state.conversations[id].title = title;
          }
          if (state.conversationIndex[id]) {
            state.conversationIndex[id].title = title;
          }
        });
        // Persist to disk index
        import('../core/session/conversationStorage').then(({ updateIndexEntry, catalogReindexConversation }) => {
          const meta = get().conversationIndex[id];
          // Live-freshness write-through (message-storage hybrid P2): re-index
          // this conversation's FTS title immediately so the new title is
          // searchable without waiting for the next startup reconcile.
          // Fire-and-forget — catalogReindexConversation already swallows its
          // own errors.
          //
          // Chained AFTER updateIndexEntry resolves (fix #4): updateIndexEntry
          // itself awaits loadIndex() before mutating indexCache, so firing
          // catalogReindexConversation concurrently could let its own
          // flushIndex() serialize indexCache to disk before updateIndexEntry
          // has written the new title into it — the Rust-side reindex would
          // then read the STALE on-disk title. Sequencing guarantees the new
          // title is in indexCache before catalogReindexConversation's
          // flushIndex runs.
          if (meta) {
            updateIndexEntry(meta)
              .then(() => catalogReindexConversation(id))
              .catch(() => {});
          } else {
            catalogReindexConversation(id).catch(() => {});
          }
        });
      },

      addMessage: (convId, message) => {
        // The record of this conversation is on disk and could not be read.
        // Nothing is added to it, in memory or on disk, until a read succeeds:
        // a line written now would follow, or take the place of, a history
        // this process has never seen.
        if (get().loadFailures[convId]) return;
        let newTitle: string | undefined;
        let welcome: Message | undefined;
        let persistedMessage: Message = message.role === 'assistant' && message.fileCards === undefined
          ? { ...message, fileCards: 'declared' }
          : message;
        set((state) => {
          // Clear expert intro banner once the conversation has any real
          // content — welcome screen is gone, banner has nothing to render on.
          if (state.activeConversationId === convId) {
            state.pendingAgentName = null;
            state.pendingExpertContact = null;
          }
          const conv = state.conversations[convId];
          if (conv) {
            const earlierWelcome = conv.messages.find(isIntroductionMessage);
            const contact = state.stagedExpertContacts[convId]
              ?? (earlierWelcome?.introduction ? { identity: earlierWelcome.introduction, introduction: String(earlierWelcome.content) } : undefined);
            if (contact && message.role === 'user' && !message.isSystem
              && !conv.messages.some((m) => m.role === 'user' && !m.isSystem)) {
              const key = contact.identity.key;
              // Entry decides whether to show a greeting. Once shown, preserve
              // its context even if another conversation confirms contact meanwhile.
              welcome = earlierWelcome ? current(earlierWelcome) : introductionMessage(contact, convId, message.timestamp);
              if (welcome && !earlierWelcome) conv.messages.push(welcome);
              persistedMessage = { ...message, expertContactKey: key };
              if (!state.expertContactReceipts[key]?.confirmed) {
                state.expertContactReceipts[key] = { conversationId: convId, confirmed: false };
              }
              delete state.stagedExpertContacts[convId];
            }
            conv.messages.push(persistedMessage);
            conv.updatedAt = Date.now();
            // Auto-title from first user message
            if (conv.title === getDefaultConvTitle() && message.role === 'user') {
              let content = typeof message.content === 'string'
                ? message.content
                : message.content.find(c => c.type === 'text')?.text || '';
              // Strip [Attachment: `path`] patterns from title
              content = content.replace(/\[Attachment:\s*`[^`]*`\]\s*/g, '').trim();
              if (content) {
                newTitle = content.slice(0, 30) + (content.length > 30 ? '...' : '');
                conv.title = newTitle;
              }
            }
            // Sync index metadata. messageCount is RE-DERIVED from
            // conv.messages.length, not incremented (message-storage P0,
            // code-review fix #1): in P0 there is no partial load, so
            // conv.messages is always the full history. Re-derivation is
            // both correct AND self-healing across deletes/edits/retries —
            // deleteMessagesFrom mutates conv.messages but never adjusts
            // conversationIndex.messageCount itself, so an increment-only
            // counter drifts upward forever while re-derivation always
            // reflects reality.
            if (state.conversationIndex[convId]) {
              state.conversationIndex[convId].messageCount = conv.messages.length;
              state.conversationIndex[convId].updatedAt = conv.updatedAt;
              if (message.role === 'user' && !message.isSystem) {
                state.conversationIndex[convId].lastUserMessageAt = message.timestamp;
              }
              if (newTitle) state.conversationIndex[convId].title = newTitle;
            }
          }
        });
        // A model-written title replaces the slice once the first reply is done (see setConversationStatus).
        const autoTitle = get().conversations[convId]?.title;
        if (message.role === 'user' && !message.isSystem && autoTitle
          && (newTitle || autoTitle === getDefaultConvTitle())) {
          titlePending.set(convId, { message, autoTitle });
        }
        // Async write to disk (non-blocking for rendering, tracked so a
        // sidecar run can establish a durability barrier before it settles).
        trackConversationPersistence(
          convId,
          () => import('../core/session/conversationStorage').then(async ({
            appendMessage: diskAppend,
            updateIndexEntry,
          }) => {
            if (welcome) await diskAppend(convId, welcome);
            await diskAppend(convId, persistedMessage);
            // Always persist updated index (messageCount, updatedAt, and title if changed)
            const meta = get().conversationIndex[convId];
            if (meta) await updateIndexEntry(meta);
            const key = persistedMessage.expertContactKey;
            if (key) set((state) => {
              // Durable user data is authoritative even if startup recovery
              // removed an earlier, still-unconfirmed receipt while we wrote.
              if (!state.expertContactReceipts[key]?.confirmed) {
                state.expertContactReceipts[key] = { conversationId: convId, confirmed: true };
              }
            });
          }),
        );
        // N7 — the user closing an agent's browser tab makes the host refuse to
        // open another one until they speak again; writing to the conversation
        // is them speaking. This is the one place every send path commits a user
        // message (the sidecar dispatch in agentLoopRunner and the in-process
        // loop in agentLoop both land here), so the signal is taken here
        // rather than duplicated per path. `isSystem` messages ride the `user`
        // role but are the app waking itself up — they must not hand the browser
        // back on the user's behalf. Fire-and-forget: a send never waits on, or
        // fails because of, browser bookkeeping.
        if (message.role === 'user' && !message.isSystem) {
          clearBrowserReclaim(convId);
        }
        // Snapshot any user-uploaded files (currently only images with filePath).
        // Fire-and-forget — must never block the UI flow.
        // ★ Architecture contract: when adding new content types with stripForDisk
        //   behavior (e.g. DocumentContent + filePath), add the corresponding
        //   snapshotUserUpload call here. ★
        if (message.role === 'user' && Array.isArray(message.content)) {
          const imageBlocks = message.content.filter(
            (c): c is Extract<typeof c, { type: 'image' }> =>
              c.type === 'image' && !!(c as { filePath?: string }).filePath,
          );
          if (imageBlocks.length > 0) {
            import('../core/session/outputSnapshots').then(({ snapshotUserUpload }) => {
              for (const block of imageBlocks) {
                if (block.filePath) {
                  snapshotUserUpload(convId, block.filePath, message.id, 'image').catch(() => {});
                }
              }
            }).catch(() => {});
          }
        }
      },

      appendToLastMessage: (convId, token, msgId) => {
        // Buffer tokens and flush once per animation frame for smooth rendering
        const key = bufferKey(convId, msgId);
        const existing = tokenBuffer.get(key) ?? '';
        tokenBuffer.set(key, existing + token);
        scheduleFlush();
      },

      setLastMessageContent: (convId, content, msgId) => {
        set((state) => {
          const target = findTargetMessage(
            state.conversations[convId]?.messages,
            msgId ?? FALLBACK_LAST,
          );
          if (target) target.content = content;
        });
      },

      finishStreaming: (convId, msgId) => {
        // Flush any buffered tokens before marking streaming complete
        flushTokenBuffer(convId, msgId);
        const nextAgentStates = removeConversationAgentState(get().agentStates, convId);
        set((state) => {
          const target = findTargetMessage(
            state.conversations[convId]?.messages,
            msgId ?? FALLBACK_LAST,
          );
          if (target) {
            completeMessageStreaming(target);
          }
          state.agentStates = nextAgentStates;
        });
        // Persist the final completed message to disk.
        // When msgId is provided, we must replace by id (not "last line") because the
        // user may have sent another message mid-stream — the assistant message we are
        // finishing is no longer the last JSONL line.
        const messages = get().conversations[convId]?.messages;
        const finalMsg = msgId
          ? messages?.find((m) => m.id === msgId)
          : messages?.slice(-1)[0];
        if (finalMsg) {
          if (msgId) {
            trackConversationPersistence(
              convId,
              () => import('../core/session/conversationStorage').then(({ replaceMessageById }) =>
                replaceMessageById(convId, finalMsg)
              ),
            );
          } else {
            trackConversationPersistence(
              convId,
              () => import('../core/session/conversationStorage').then(({ updateLastMessage }) =>
                updateLastMessage(convId, finalMsg)
              ),
            );
          }
        }
      },

      updateToolCall: (convId, messageId, toolCallId, result, resultContent, isError, hideScreenshot, metadata) => {
        set((state) => {
          const msg = state.conversations[convId]?.messages.find((m) => m.id === messageId);
          if (msg?.toolCalls) {
            const tc = msg.toolCalls.find((t) => t.id === toolCallId);
            if (tc) {
              tc.result = result;
              if (resultContent) tc.resultContent = resultContent;
              if (isError) tc.isError = true;
              // A success the tool stated is kept as one: the text of its result may begin with "Error:".
              else if (metadata?.resultIsError === false) tc.isError = false;
              if (hideScreenshot != null) tc.hideScreenshot = hideScreenshot;
              tc.isExecuting = false;
              if (metadata?.computerStep) tc.computerStep = metadata.computerStep;
              if (metadata?.fileChange) tc.fileChange = metadata.fileChange;
              if (metadata?.backgroundCommand) tc.backgroundCommand = metadata.backgroundCommand;
              if (metadata?.commandOutcome) tc.commandOutcome = metadata.commandOutcome;
              if (metadata?.fileReadOutcome) tc.fileReadOutcome = metadata.fileReadOutcome;
              if (metadata?.httpFetchOutcome) tc.httpFetchOutcome = metadata.httpFetchOutcome;
              if (
                metadata?.subagentStopReason
                && !(tc.subagentStopReason !== undefined && tc.subagentStopReason !== 'completed' && metadata.subagentStopReason === 'completed')
              ) {
                tc.subagentStopReason = metadata.subagentStopReason;
                tc.isError = metadata.subagentStopReason !== 'completed' || batchSummaryHasNonSuccess(tc.batchTerminalSummary);
              }
              const incomingSummary = normalizeBatchTerminalSummary(metadata?.batchTerminalSummary, {
                conversationId: convId,
                assistantMessageId: messageId,
                batchToolCallId: toolCallId,
              });
              if (incomingSummary) {
                tc.batchTerminalSummary = mergeBatchTerminalSummaries(tc.batchTerminalSummary, incomingSummary);
                if (batchSummaryHasNonSuccess(tc.batchTerminalSummary)) tc.isError = true;
                else if (!toolCallHasNonSuccessMetadata(tc)) tc.isError = false;
              }

              // Lift notice_card out of the tool's JSON result into a
              // first-class field on the tool call so the chat renderer
              // can pick it up without re-parsing on every frame. Best-
              // effort — a malformed result just leaves noticeCard unset.
              try {
                const parsed = JSON.parse(result) as { notice_card?: ToolCall['noticeCard'] };
                if (parsed?.notice_card) {
                  tc.noticeCard = parsed.notice_card;
                }
              } catch {
                /* non-JSON result — skip card extraction */
              }

              if (
                tc.name === TOOL_NAMES.RUN_COMMAND
                && metadata?.sandboxRecovery
              ) {
                tc.sandboxRecovery = metadata.sandboxRecovery;
                tc.isError = true;
              }
            }
          }
        });
        // Persist the updated tool result immediately. Without this, tool results
        // only hit disk when finishStreaming / turn-boundary replaceMessageById fires —
        // so a crash/force-quit mid-stream (or a late-arriving result after the
        // enclosing message was already snapshotted) loses toolCalls on reload.
        //
        // This goes to the stream snapshot rather than the ledger: it fires once
        // per tool result, and each write carries the whole message including
        // every earlier result, so appending here would cost O(N²) bytes within
        // a single tool-heavy turn. The turn-boundary checkpoint in agentLoop is
        // what commits the batch to the ledger.
        const updatedMsg = get().conversations[convId]?.messages.find((m) => m.id === messageId);
        if (updatedMsg) {
          import('../core/session/conversationStorage').then(({ snapshotMessageRevision }) => {
            snapshotMessageRevision(convId, updatedMsg).catch(() => {});
          });
        }
      },

      checkpointToolCallMetadata: (convId, messageId, toolCallId, metadata) => {
        set((state) => {
          const msg = state.conversations[convId]?.messages.find((m) => m.id === messageId);
          const tc = msg?.toolCalls?.find((t) => t.id === toolCallId);
          if (!tc) return;
          if (metadata.computerStep) tc.computerStep = metadata.computerStep;
          if (metadata.fileChange) tc.fileChange = metadata.fileChange;
          if (metadata.backgroundCommand) tc.backgroundCommand = metadata.backgroundCommand;
          if (metadata.commandOutcome) tc.commandOutcome = metadata.commandOutcome;
          if (metadata.fileReadOutcome) tc.fileReadOutcome = metadata.fileReadOutcome;
          if (metadata.httpFetchOutcome) tc.httpFetchOutcome = metadata.httpFetchOutcome;
          if (
            metadata.subagentStopReason
            && !(tc.subagentStopReason !== undefined && tc.subagentStopReason !== 'completed' && metadata.subagentStopReason === 'completed')
          ) {
            tc.subagentStopReason = metadata.subagentStopReason;
            tc.isError = metadata.subagentStopReason !== 'completed' || batchSummaryHasNonSuccess(tc.batchTerminalSummary);
          }
          const incomingSummary = normalizeBatchTerminalSummary(metadata.batchTerminalSummary, {
            conversationId: convId,
            assistantMessageId: messageId,
            batchToolCallId: toolCallId,
          });
          if (incomingSummary) {
            tc.batchTerminalSummary = mergeBatchTerminalSummaries(tc.batchTerminalSummary, incomingSummary);
            if (batchSummaryHasNonSuccess(tc.batchTerminalSummary)) tc.isError = true;
            else if (!toolCallHasNonSuccessMetadata(tc)) tc.isError = false;
          }
          if (tc.name === TOOL_NAMES.RUN_COMMAND && metadata.sandboxRecovery) {
            tc.sandboxRecovery = metadata.sandboxRecovery;
            tc.isError = true;
          }
        });
        const updatedMsg = get().conversations[convId]?.messages.find((m) => m.id === messageId);
        if (updatedMsg) {
          import('../core/session/conversationStorage').then(({ snapshotMessageRevision }) => {
            snapshotMessageRevision(convId, updatedMsg).catch(() => {});
          });
        }
      },

      setPendingProposalSignal: (convId, signal) => {
        // By design: NOT PERSISTED.
        //
        // The signal lives only on the in-memory Conversation object
        // (conversations are backed by JSONL on disk, but that file
        // persists messages only — conv-level fields stay ephemeral).
        //
        // We *want* this to be ephemeral. Reasons (see proposalSignal.ts
        // module docstring):
        //   1. Avoid stale signals firing days later after the user
        //      already moved on ("why is Abu suddenly asking about a
        //      task I did last Tuesday?").
        //   2. Avoid signals computed under one proactivity preset
        //      firing under a different preset (user dialed from
        //      butler to shy, signal from butler-era would surprise).
        //   3. Keeps the mental model simple — signal is a nudge for
        //      the *next turn in the current session*, nothing more.
        //
        // Losing the signal on app restart is fine: the next
        // sink-worthy loop will compute a fresh one. The only impact
        // is that the specific loop that fired signal pre-restart
        // doesn't get a follow-up nudge — and that's a feature, see (1).
        //
        // If you think this needs to persist, re-read proposalSignal.ts
        // first and convince yourself (1)-(3) don't apply.
        set((state) => {
          const conv = state.conversations[convId];
          if (conv) conv.pendingProposalSignal = signal;
        });
      },

      setToolCallNoticeCardAction: (convId, messageId, toolCallId, action) => {
        set((state) => {
          const msg = state.conversations[convId]?.messages.find((m) => m.id === messageId);
          const tc: ToolCall | undefined = msg?.toolCalls?.find((t) => t.id === toolCallId);
          if (tc) {
            tc.noticeCardAction = action;
          }
        });
        // Persist so the settled state survives reload. Mirrors the pattern
        // used by updateToolCall above.
        const updatedMsg = get().conversations[convId]?.messages.find((m) => m.id === messageId);
        if (updatedMsg) {
          persistMessageReplacement(convId, updatedMsg);
        }
      },

      setToolCallAppUi: (convId, messageId, toolCallId, ui) => {
        let changed = false;
        set((state) => {
          const msg = state.conversations[convId]?.messages.find((m) => m.id === messageId);
          const tc: ToolCall | undefined = msg?.toolCalls?.find((t) => t.id === toolCallId);
          if (!tc) return;
          if (tc.ui?.server === ui.server && tc.ui?.resourceUri === ui.resourceUri) return;
          tc.ui = ui;
          changed = true;
        });
        if (!changed) return;
        // Persist so a reopened conversation still knows this step had an
        // interface even if the server is gone. Same write-through as
        // setToolCallNoticeCardAction above.
        const updatedMsg = get().conversations[convId]?.messages.find((m) => m.id === messageId);
        if (updatedMsg) {
          persistMessageReplacement(convId, updatedMsg);
        }
      },

      setToolCallModelContext: (convId, messageId, toolCallId, modelContext) => {
        let changed = false;
        set((state) => {
          const msg = state.conversations[convId]?.messages.find((m) => m.id === messageId);
          const tc: ToolCall | undefined = msg?.toolCalls?.find((t) => t.id === toolCallId);
          if (!tc) return;
          if (tc.modelContext === modelContext) return;
          tc.modelContext = modelContext;
          changed = true;
        });
        if (!changed) return;
        // Write-through so the appendix survives a reload — the model only
        // sees it on the next turn, which may be after a restart.
        const updatedMsg = get().conversations[convId]?.messages.find((m) => m.id === messageId);
        if (updatedMsg) {
          persistMessageReplacement(convId, updatedMsg);
        }
      },

      setToolCallSandboxRecoveryAction: async (convId, messageId, toolCallId, action) => {
        const currentMsg = get().conversations[convId]?.messages.find((m) => m.id === messageId);
        const currentToolCall = currentMsg?.toolCalls?.find((t) => t.id === toolCallId);
        if (!currentMsg || !currentToolCall?.sandboxRecovery) {
          throw new Error(`Sandbox recovery tool call "${toolCallId}" no longer exists`);
        }
        const persistedMsg: Message = {
          ...currentMsg,
          toolCalls: currentMsg.toolCalls?.map((toolCall) =>
            toolCall.id === toolCallId
              ? { ...toolCall, sandboxRecoveryAction: action }
              : toolCall
          ),
        };
        const { replaceMessageByIdStrict } = await import('../core/session/conversationStorage');
        await replaceMessageByIdStrict(convId, persistedMsg);

        let updated = false;
        set((state) => {
          const msg = state.conversations[convId]?.messages.find((m) => m.id === messageId);
          const tc: ToolCall | undefined = msg?.toolCalls?.find((t) => t.id === toolCallId);
          if (tc?.sandboxRecovery) {
            tc.sandboxRecoveryAction = action;
            updated = true;
          }
        });
        if (!updated) {
          throw new Error(`Sandbox recovery tool call "${toolCallId}" no longer exists`);
        }
      },

      setMaxTurnsNoticeAction: async (convId, messageId, action) => {
        const currentMsg = get().conversations[convId]?.messages.find((m) => m.id === messageId);
        if (!currentMsg?.maxTurnsNotice) {
          throw new Error(`Max-turns notice "${messageId}" no longer exists`);
        }
        // Write-through BEFORE the in-memory flip, exactly as the sandbox
        // recovery card does: a card that looked settled but wasn't persisted
        // would come back actionable after a reload and continue a second time.
        const persistedMsg: Message = {
          ...currentMsg,
          maxTurnsNotice: { ...currentMsg.maxTurnsNotice, action },
        };
        const { replaceMessageByIdStrict } = await import('../core/session/conversationStorage');
        await replaceMessageByIdStrict(convId, persistedMsg);

        let updated = false;
        set((state) => {
          const msg = state.conversations[convId]?.messages.find((m) => m.id === messageId);
          if (msg?.maxTurnsNotice) {
            msg.maxTurnsNotice.action = action;
            updated = true;
          }
        });
        if (!updated) {
          throw new Error(`Max-turns notice "${messageId}" no longer exists`);
        }
      },

      setToolCallUserQuestionAnswers: (convId, messageId, toolCallId, answers) => {
        set((state) => {
          const msg = state.conversations[convId]?.messages.find((m) => m.id === messageId);
          const tc: ToolCall | undefined = msg?.toolCalls?.find((t) => t.id === toolCallId);
          if (tc) {
            tc.userQuestionAnswers = answers;
          }
        });
        const updatedMsg = get().conversations[convId]?.messages.find((m) => m.id === messageId);
        if (updatedMsg) {
          persistMessageReplacement(convId, updatedMsg);
        }
      },

      // New message operations
      updateUserMessageRun: (convId, messageId, patch) => {
        let updatedMessage: Message | undefined;
        set((state) => {
          const conv = state.conversations[convId];
          const message = conv?.messages.find((candidate) => candidate.id === messageId);
          if (!conv || !message || message.role !== 'user') return;

          message.runState = patch.state;
          if (patch.runId !== undefined) {
            message.runId = patch.runId;
            message.loopId = patch.runId;
            message.clientMessageId = messageId;
          }
          if (TERMINAL_RUN_STATES.has(patch.state)) {
            message.runEndedAt ??= Date.now();
          } else {
            delete message.runEndedAt;
          }
          const errorDetails = normalizeUpstreamErrorDetails(patch.errorDetails);
          const isFailure = RUN_FAILURE_STATES.has(patch.state);
          const runError = isFailure ? sanitizeRunError(patch.error, errorDetails) : undefined;
          if (runError) message.runError = runError;
          else delete message.runError;
          if (isFailure && errorDetails) message.runErrorDetails = errorDetails;
          else delete message.runErrorDetails;
          const errorKind = isFailure ? sanitizeRunErrorKind(patch.errorKind) : undefined;
          if (errorKind) message.runErrorKind = errorKind;
          else delete message.runErrorKind;
          const interruptCause = patch.state === 'interrupted'
            ? sanitizeRunInterruptCause(patch.interruptCause)
            : undefined;
          if (interruptCause) message.runInterruptCause = interruptCause;
          else delete message.runInterruptCause;
          if ('content' in patch && patch.content !== undefined) message.content = patch.content;
          if ('skill' in patch) message.skill = patch.skill;
          if ('delegateAgent' in patch) message.delegateAgent = patch.delegateAgent;
          conv.updatedAt = Date.now();
          // `current`, not a spread: `message` is an immer draft, and a shallow
          // copy keeps nested values (a multimodal `content` ARRAY) as draft
          // proxies that are revoked the moment this producer returns. The
          // tracked persistence below then serializes a revoked proxy —
          // "Cannot perform 'IsArray' on a proxy that has been revoked" — so
          // every runState revision for an image-carrying row failed to
          // persist and the ledger showed the run stuck at `pending`.
          updatedMessage = current(message);
        });

        if (!updatedMessage) return;
        const messageToPersist = updatedMessage;
        trackConversationPersistence(
          convId,
          () => import('../core/session/conversationStorage').then(async ({ replaceMessageByIdStrict, appendMessage }) => {
            const key = messageToPersist.expertContactKey;
            if (key) {
              // Retry can follow an interrupted first append. Idempotent ledger
              // writes repair both rows before accepting the run-state revision.
              const welcome = get().conversations[convId]?.messages.find(isIntroductionMessage);
              if (welcome) await appendMessage(convId, welcome);
              await appendMessage(convId, messageToPersist);
            }
            await replaceMessageByIdStrict(convId, messageToPersist);
            if (key) set((state) => {
              // Durable user data is authoritative even if startup recovery
              // removed an earlier, still-unconfirmed receipt while we wrote.
              if (!state.expertContactReceipts[key]?.confirmed) {
                state.expertContactReceipts[key] = { conversationId: convId, confirmed: true };
              }
            });
          }),
        );
      },

      setImageEditRequest: (convId, messageId, request) => {
        let updatedMessage: Message | undefined;
        set((state) => {
          const message = state.conversations[convId]?.messages.find((candidate) => candidate.id === messageId);
          if (!message) return;
          message.imageEditRequest = request;
          updatedMessage = current(message);
        });
        if (!updatedMessage) throw new Error('The message of the image edit is not in the conversation');
        const messageToPersist = updatedMessage;
        trackConversationPersistence(convId, () => import('../core/session/conversationStorage')
          .then(({ replaceMessageByIdStrict }) => replaceMessageByIdStrict(convId, messageToPersist)));
      },

      editMessage: (convId, messageId, newContent) => {
        set((state) => {
          const msg = state.conversations[convId]?.messages.find((m) => m.id === messageId);
          if (msg) {
            // Preserve non-text blocks (images, documents) when content is multimodal
            delete msg.inheritedFromBranch;
            if (Array.isArray(msg.content)) {
              const nonTextBlocks = msg.content.filter((c) => c.type !== 'text');
              if (nonTextBlocks.length > 0) {
                msg.content = [...nonTextBlocks, { type: 'text' as const, text: newContent }];
              } else {
                msg.content = newContent;
              }
            } else {
              msg.content = newContent;
            }
            state.conversations[convId].updatedAt = Date.now();
          }
        });
      },

      deleteMessagesFrom: (convId, messageId) => {
        let removedIds: string[] = [];
        let survivingTailId: string | undefined;
        let metaToPersist: ConversationMeta | undefined;
        set((state) => {
          const conv = state.conversations[convId];
          if (conv) {
            const idx = conv.messages.findIndex((m) => m.id === messageId);
            if (idx !== -1) {
              removedIds = conv.messages.slice(idx).map((m) => m.id);
              // The id of the last message SURVIVING the cut — omitted (left
              // undefined) when truncating from the conversation's first
              // message (plan §3.2's `pid` definition).
              survivingTailId = idx > 0 ? conv.messages[idx - 1].id : undefined;
              conv.messages = conv.messages.slice(0, idx);
              conv.updatedAt = Date.now();
              const meta = state.conversationIndex[convId];
              if (meta) {
                meta.messageCount = conv.messages.length;
                meta.updatedAt = conv.updatedAt;
                // `current`, not a spread: same revoked-draft hazard as
                // updateUserMessageRun above — `meta.model` is a nested object,
                // so a shallow copy of the draft hands the async persistence a
                // child proxy that is revoked when this producer returns.
                metaToPersist = current(meta);
              }
            }
          }
        });
        if (removedIds.length === 0) return;
        const finalMeta = metaToPersist;
        const pid = survivingTailId;
        const removedCount = removedIds.length;
        // Durable persistence (plan stage 3): appendTruncateEvent decides
        // whether there is anything on disk to cut. When it durably writes
        // the event, catalogReindexConversation derives an EXACT count from
        // the folded ledger — no approximate bump needed. When it reports
        // nothing durable (a pure in-memory ghost never appended to disk),
        // there is no ledger event and thus nothing for a reindex to
        // reconcile, so fall back to the same approximate display-level nudge
        // the retired deleteMessage's skipCatalogBump path used to apply.
        trackConversationPersistence(
          convId,
          () => import('../core/session/conversationStorage').then(async ({
            appendTruncateEvent,
            updateIndexEntry,
            catalogReindexConversation,
          }) => {
            const wrote = await appendTruncateEvent(convId, messageId, { pid, removedIds });
            if (wrote) {
              if (finalMeta) await updateIndexEntry(finalMeta);
              await catalogReindexConversation(convId);
            } else {
              await bumpCatalogAfterDelete(convId, removedCount);
            }
          }),
        );
      },

      updateMessageThinking: (convId, thinking, msgId) => {
        // Buffer and flush once per animation frame, mirroring
        // appendToLastMessage's tokenBuffer — the OpenAI-compatible adapter's
        // reasoning models (DeepSeek-R1 style) emit one `thinking` event per
        // SSE chunk, which without batching means one React re-render per
        // chunk. REPLACE (not append) semantics: `thinking` here is already
        // the full accumulated text for this call (see thinkingBuffer's
        // doc comment above), so the buffer just remembers the latest value.
        const key = bufferKey(convId, msgId);
        thinkingBuffer.set(key, thinking);
        scheduleFlush();
      },

      updateMessageThinkingDuration: (convId, duration, msgId) => {
        // Flush first: thinkingDuration marks the thinking step "done" in the
        // UI, so any still-buffered thinking text must land before the
        // duration freezes — otherwise the step reads as complete while its
        // final text tail hasn't rendered yet. flushTokenBuffer covers the
        // thinking buffer as well as the token buffer (see its doc comment).
        flushTokenBuffer(convId, msgId);
        set((state) => {
          const target = findTargetMessage(
            state.conversations[convId]?.messages,
            msgId ?? FALLBACK_LAST,
          );
          if (target) target.thinkingDuration = duration;
        });
      },

      updateMessageThinkingSignature: (convId, signature, msgId) => {
        set((state) => {
          const target = findTargetMessage(
            state.conversations[convId]?.messages,
            msgId ?? FALLBACK_LAST,
          );
          if (target) target.thinkingSignature = signature;
        });
      },

      appendMessageRedactedThinking: (convId, data, msgId) => {
        set((state) => {
          const target = findTargetMessage(
            state.conversations[convId]?.messages,
            msgId ?? FALLBACK_LAST,
          );
          if (target) target.redactedThinking = [...(target.redactedThinking ?? []), data];
        });
      },

      setMessageStreamingFlag: (convId, messageId, streaming) => {
        set((state) => {
          const msg = state.conversations[convId]?.messages.find((m) => m.id === messageId);
          if (msg) msg.isStreaming = streaming;
        });
      },

      setMessageToolCalls: (convId, messageId, toolCalls) => {
        set((state) => {
          const msg = state.conversations[convId]?.messages.find((m) => m.id === messageId);
          if (msg) {
            // Wholesale replacement, with one exception: fields the sender
            // cannot know about. This frame is built in the sidecar from the
            // model's tool calls, so it never carries `ui` (resolved from the
            // renderer's MCP client at render time) or `modelContext` (written
            // by an MCP App through the bridge). Assigning it verbatim would
            // blank an interface that is already on screen — the same class of
            // regression `sandboxRecoveryAction` had on the disk side, see
            // `preservePersistedSandboxRecoveryActions` in conversationStorage.
            // An incoming value still wins; only absence falls back.
            const previousById = new Map((msg.toolCalls ?? []).map((tc) => [tc.id, tc]));
            msg.toolCalls = toolCalls.map((tc) => {
              const previous = previousById.get(tc.id);
              if (!previous) return tc;
              const ui = tc.ui ?? previous.ui;
              const modelContext = tc.modelContext ?? previous.modelContext;
              if (ui === tc.ui && modelContext === tc.modelContext) return tc;
              return {
                ...tc,
                ...(ui ? { ui } : {}),
                ...(modelContext !== undefined ? { modelContext } : {}),
              };
            });
            msg.isStreaming = false;
          }
        });
        // Persist the *intent* immediately, for the same reason updateToolCall
        // persists the result: this call clears isStreaming, which switches off
        // the streaming snapshot loop, so without an explicit write the pending
        // tool calls would not reach disk until the batch finishes. A crash
        // between here and that point would replay as "the model never called
        // anything" even though a side effect (rm, write_file, an API call) had
        // already run — the recovery path could not tell "not started" from
        // "started, unrecorded", and a retry would execute it twice.
        //
        // Same routing as updateToolCall: this is mid-turn state, so it belongs
        // in the stream snapshot (durable, folded in on load) rather than as a
        // permanent ledger line that the batch checkpoint would supersede
        // seconds later anyway.
        const updatedMsg = get().conversations[convId]?.messages.find((m) => m.id === messageId);
        if (updatedMsg) {
          import('../core/session/conversationStorage').then(({ snapshotMessageRevision }) => {
            snapshotMessageRevision(convId, updatedMsg).catch(() => {});
          });
        }
      },

      updateMessageUsage: (convId, usage, msgId) => {
        set((state) => {
          const target = findTargetMessage(
            state.conversations[convId]?.messages,
            msgId ?? FALLBACK_LAST,
          );
          if (target) {
            target.usage = {
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              ...(usage.promptTokens !== undefined ? { promptTokens: usage.promptTokens } : {}),
            };
          }
        });
      },

      appendToolCallContext: (convId, loopId, context) => {
        set((state) => {
          const conv = state.conversations[convId];
          if (!conv) return;
          // Find the last assistant message with this loopId (scan backward, no copy)
          for (let i = conv.messages.length - 1; i >= 0; i--) {
            const m = conv.messages[i];
            if (m.role === 'assistant' && m.loopId === loopId) {
              if (!m.toolCallsForContext) {
                m.toolCallsForContext = [];
              }
              m.toolCallsForContext.push(context);
              break;
            }
          }
        });
      },

      appendMessageToolCall: (convId, loopId, toolCall) => {
        let targetMsgId: string | undefined;
        set((state) => {
          const conv = state.conversations[convId];
          if (!conv) return;
          // Same backward loopId scan as appendToolCallContext above.
          for (let i = conv.messages.length - 1; i >= 0; i--) {
            const m = conv.messages[i];
            if (m.role === 'assistant' && m.loopId === loopId) {
              // Canonical admission boundary: the sidecar frame path can
              // re-deliver, and image-bearing child steps can otherwise grow
              // this repeatedly-snapshotted message without bound. The helper
              // deduplicates by the app-scoped id and retains only the newest
              // bounded rich payloads while leaving ordinary parent calls
              // untouched.
              const appended = appendBoundedSubagentToolCall(
                m.toolCalls as ToolCall[] | undefined,
                toolCall,
              );
              if (appended.appended) {
                m.toolCalls = appended.toolCalls;
                targetMsgId = m.id;
              }
              break;
            }
          }
        });
        // Persist immediately — same crash-safety rationale (and same stream-
        // snapshot channel) as updateToolCall above: this fires mid-turn,
        // before any turn-boundary checkpoint would carry it to disk.
        if (targetMsgId) {
          const msg = get().conversations[convId]?.messages.find((m) => m.id === targetMsgId);
          if (msg) {
            import('../core/session/conversationStorage').then(({ snapshotMessageRevision }) => {
              snapshotMessageRevision(convId, msg).catch(() => {});
            });
          }
        }
      },

      setExecutionStepsSnapshot: (convId, loopId, steps) => {
        let targetMsgId: string | undefined;
        set((state) => {
          const conv = state.conversations[convId];
          if (!conv) return;
          // Find the last assistant message with this loopId (scan backward, no copy)
          for (let i = conv.messages.length - 1; i >= 0; i--) {
            const m = conv.messages[i];
            if (m.role === 'assistant' && m.loopId === loopId) {
              m.executionSteps = keepExistingChildSteps(m.executionSteps, steps);
              targetMsgId = m.id;
              break;
            }
          }
        });
        // Persist to disk so execution steps survive conversation reload.
        // finishStreaming writes the message before the snapshot exists, so we
        // must explicitly re-persist here — same pattern as updateToolCall.
        if (targetMsgId) {
          const msg = get().conversations[convId]?.messages.find((m) => m.id === targetMsgId);
          if (msg) {
            persistMessageReplacement(convId, msg);
          }
        }
      },

      setPlannedStepsSnapshot: (convId, loopId, steps) => {
        let targetMsgId: string | undefined;
        // Team conversations remember the split on the Team record so the
        // leader can reuse it next time as reference input (block S).
        const conversation = get().conversations[convId];
        const teamId = conversation?.teamId;
        if (teamId && steps.length > 0) {
          const lastPlan = planToRemember(conversation.messages, steps, Date.now());
          import('./teamStore').then(({ useTeamStore }) => {
            useTeamStore.getState().updateTeam(teamId, { lastPlan });
          }).catch(() => {});
        }
        set((state) => {
          const conv = state.conversations[convId];
          if (!conv) return;
          for (let i = conv.messages.length - 1; i >= 0; i--) {
            const m = conv.messages[i];
            if (m.role === 'assistant' && m.loopId === loopId) {
              m.plannedSteps = steps;
              targetMsgId = m.id;
              break;
            }
          }
        });
        if (targetMsgId) {
          const msg = get().conversations[convId]?.messages.find((m) => m.id === targetMsgId);
          if (msg) {
            persistMessageReplacement(convId, msg);
          }
        }
      },

      // Streaming control
      getAbortController: (convId) => {
        let controller = abortControllers.get(convId);
        if (!controller) {
          controller = new AbortController();
          abortControllers.set(convId, controller);
        }
        return controller;
      },

      hasAbortController: (convId) => abortControllers.has(convId),

      cancelStreaming: (convId, opts) => {
        get().setIsCompressing(convId, false);
        // P1-3c-1 (design doc §3, "conversation-authority"): while a
        // sidecar-hosted run owns this conversation, it remains authoritative
        // for in-flight frames. A direct Stop therefore cannot decorate
        // immediately: `agentLoopRunner` first obtains an ordered abort ACK
        // (the sidecar flushes its frame coalescer before replying), closes
        // the late-frame gate, then calls this action again with
        // `opts.fromSidecarFrame: true`. The sidecar's normal abort catch may
        // also emit the same frame; the full path below is idempotent, so both
        // the healthy and 5s force-finalize paths converge safely.
        //
        // `opts.fromSidecarFrame` always takes the full path below
        // unconditionally — that call IS the authoritative decoration, not a
        // second guess of it, so no registry re-check is needed (and would
        // be wrong: by the time the frame applies, the RunSession this
        // predicate reads is typically STILL registered — unregistration
        // only happens after the `agent.run` RPC resolves, which is later).
        //
        // A direct call (Stop button or any other in-process caller;
        // `opts` undefined) checks `isConversationRunningInSidecar` — if a
        // sidecar run is live, it must NOT also mutate/persist here (that
        // would race the sidecar's own trailing frames); it only signals
        // abort, retains ownership, clears its UI-only overlay, and returns.
        if (!opts?.fromSidecarFrame && isConversationRunningInSidecar(convId)) {
          const controller = abortControllers.get(convId);
          if (controller) {
            controller.abort(opts?.source ?? 'unspecified');
          }
          // Keep the controller registered until the sidecar ACK (or the
          // shell's force-finalize watchdog) reaches the full path below.
          // Deleting it here used to abandon run ownership while the
          // `agent.run` RPC could remain pending forever, leaving the UI on
          // "thinking" with no controller/session able to finish cleanup.
          // Pass convId — see computerUseStatus.ts's ownership guard doc: a
          // stale deactivate must never clobber a DIFFERENT conversation's
          // now-active CU session.
          setComputerUseActive(false, convId);
          import('@tauri-apps/api/core').then(({ invoke }) => {
            invoke('hide_screen_border').catch(() => {});
            invoke('window_show').catch(() => {});
          }).catch(() => {});
          return;
        }

        // Land any RAF-buffered stream tokens first, so the stop marker below
        // is appended AFTER the streamed text (and both get persisted). The
        // stop button reaches here before the aborted loop's own flush runs.
        flushTokenBuffer(convId);

        const controller = abortControllers.get(convId);
        if (controller) {
          controller.abort(opts?.source ?? (opts?.fromSidecarFrame ? 'sidecar-terminal' : 'unspecified'));
          abortControllers.delete(convId);
        }
        // Clean up Computer Use overlay and status on abort (synchronous
        // imports for reliability). Pass convId — see computerUseStatus.ts's
        // ownership guard doc.
        setComputerUseActive(false, convId);
        import('@tauri-apps/api/core').then(({ invoke }) => {
          invoke('hide_screen_border').catch(() => {});
          invoke('window_show').catch(() => {});
        }).catch(() => {});

        const agentStateBeforeCancel = getConversationAgentState(get().agentStates, convId);
        const nextAgentStates = removeConversationAgentState(get().agentStates, convId);
        const cancelledMsgIds = new Set<string>();
        set((state) => {
          const messages = state.conversations[convId]?.messages;
          if (messages?.length) {
            for (const id of stopMessageStreaming(messages, agentStateBeforeCancel.thinkingStartTime, Date.now(), getI18n().task.cancelled)) cancelledMsgIds.add(id);
          }
          state.agentStates = nextAgentStates;
        });

        // Persist the stop mutation (terminal + cancelled tool calls) — without
        // this the live view shows "已停止" while reload shows the pre-stop
        // JSONL snapshot (often a blank bubble).
        //
        // MUST go through trackConversationPersistence, not a bare
        // fire-and-forget: the assistant placeholder's own append (addMessage's
        // diskAppend) rides that per-conversation serial queue, and under load
        // it can still be in flight when Stop lands. An untracked
        // replaceMessageById then overtakes the append, finds no row on disk,
        // and hits the upsert guard's silent no-op (`id-not-found`) — the
        // placeholder lands moments later as a permanent content:"" ghost and
        // the visible partial reply is durably lost. frameApplier.ts defends
        // its session replacements against exactly this with
        // waitForConversationPersistence; chaining onto the tracked queue
        // gives this path the same ordering AND makes the write visible to
        // finalizeAbortedRun's durability barrier.
        for (const cancelledMsgId of cancelledMsgIds) {
          const finalMsg = useChatStore.getState().conversations[convId]
            ?.messages.find((m) => m.id === cancelledMsgId);
          if (finalMsg) {
            trackConversationPersistence(
              convId,
              () => import('../core/session/conversationStorage').then(({ replaceMessageById }) =>
                replaceMessageById(convId, finalMsg)
              ),
            );
          }
        }
      },

      clearAbortController: (convId, owned) => {
        if (owned && abortControllers.get(convId) !== owned) return;
        abortControllers.delete(convId);
      },

      deactivateConversationSkills: (convId) => {
        set((state) => {
          const conv = state.conversations[convId];
          if (conv) {
            conv.activeSkills = [];
            conv.activeSkillArgs = {};
          }
        });
      },

      setRetryInfo: (convId, info) => {
        if (!get().conversations[convId]) return;
        const currentAgentState = getConversationAgentState(get().agentStates, convId);
        const nextAgentState: ConversationAgentState = {
          ...currentAgentState,
          activeAgentNames: [...currentAgentState.activeAgentNames],
          retryInfo: info,
        };
        set({
          agentStates: upsertConversationAgentState(get().agentStates, convId, nextAgentState),
        });
      },

      setAgentStatus: (convId, status, tool, agentName) => {
        if (!get().conversations[convId]) return;
        const currentAgentState = getConversationAgentState(get().agentStates, convId);
        const activeAgentNames = [...currentAgentState.activeAgentNames];
        if (agentName && status === 'tool-calling' && !activeAgentNames.includes(agentName)) {
          activeAgentNames.push(agentName);
        }

        const nextAgentState: ConversationAgentState = {
          status,
          currentTool: tool ?? null,
          // A resumed stream (any non-retry status) means a prior retry
          // succeeded — clear the retry strip so it doesn't linger.
          retryInfo: status === 'rate-limited' ? currentAgentState.retryInfo : null,
          thinkingStartTime: status === 'thinking'
            ? Date.now()
            : status === 'idle'
              ? null
              : currentAgentState.thinkingStartTime,
          activeAgentNames: status === 'idle' ? [] : activeAgentNames,
        };

        set({
          agentStates: upsertConversationAgentState(get().agentStates, convId, nextAgentState),
        });
      },

      removeActiveAgent: (convId, agentName) => {
        const currentAgentState = get().agentStates.get(convId);
        if (!currentAgentState) return;
        const nextAgentState: ConversationAgentState = {
          ...currentAgentState,
          activeAgentNames: currentAgentState.activeAgentNames.filter(n => n !== agentName),
        };
        set({
          agentStates: upsertConversationAgentState(get().agentStates, convId, nextAgentState),
        });
      },

      setCurrentUsage: (usage) => {
        set((state) => {
          state.currentUsage = usage;
        });
      },

      setPendingInput: (text, options) => {
        set((state) => {
          state.pendingInput = text;
          state.pendingInputStartsTask = text !== null && options?.startsTask === true;
        });
      },

      setPendingSearchJump: (v) => {
        set((state) => {
          state.pendingSearchJump = v;
        });
      },

      appendPendingInput: (text) => {
        set((state) => {
          if (text === null) {
            state.pendingInputAppend = null;
            return;
          }
          // APPEND, not overwrite. `ChatInput` drains this buffer in an effect,
          // so two writes can land before the first is consumed — an MCP App
          // interface sending two `ui/message` calls in a row, or a widget and
          // an app writing at once. Clobbering there would silently swallow the
          // first message. Capped so a busy sender cannot grow the buffer
          // without bound before the composer gets a chance to drain it.
          const previous = state.pendingInputAppend;
          const merged = previous ? `${previous}\n${text}` : text;
          state.pendingInputAppend = truncateUtf8(merged, MAX_PENDING_INPUT_APPEND_BYTES);
        });
      },

      requestComposerFocus: () => {
        set((state) => {
          state.composerFocusRequest += 1;
        });
      },

      addPendingReference: (ref) => {
        set((state) => {
          state.pendingReferences.push(ref);
        });
      },

      clearPendingReferences: () => {
        set((state) => {
          state.pendingReferences = [];
        });
      },

      addPendingAttachment: (request) => {
        set((state) => {
          // Dedup: "Add to chat" on the same file twice (before the drain runs)
          // must not buffer it twice — images carry no path once decoded, so the
          // ChatInput drain can't dedup them downstream.
          const exists = state.pendingAttachmentRequests.some((pending) => (
            pending.path === request.path
              && pending.draftKey === request.draftKey
              && pending.readScope === request.readScope
          ));
          if (!exists) {
            state.pendingAttachmentRequests.push(request);
          }
        });
      },

      clearPendingAttachments: (draftKey) => {
        set((state) => {
          state.pendingAttachmentRequests = draftKey === undefined
            ? []
            : state.pendingAttachmentRequests.filter((request) => request.draftKey !== draftKey);
        });
      },

      setPendingAgent: (agentName) => {
        set((state) => {
          state.pendingAgentName = agentName;
          if (agentName !== null) state.pendingOwnerSource = 'user';
          if (state.pendingExpertContact?.identity.agentName !== agentName) state.pendingExpertContact = null;
        });
      },

      setPendingExpertContact: (contact) => {
        set((state) => { state.pendingExpertContact = contact; });
      },

      stageExpertContact: (convId, contact) => {
        set((state) => {
          const conv = state.conversations[convId];
          if (!conv || conv.readOnly || conv.imChannelId || conv.scheduledTaskId || conv.triggerId
            || conv.messages.some((m) => m.role === 'user' && !m.isSystem)) return;
          if (contact.identity.kind === 'team' && contact.identity.key !== `team:${conv.teamId}`) return;
          state.stagedExpertContacts[convId] = contact;
        });
      },

      clearStagedExpertContact: (convId) => { set((state) => { delete state.stagedExpertContacts[convId]; }); },

      recoverExpertContacts: async () => {
        const pending = Object.entries(get().expertContactReceipts).filter(([, receipt]) => !receipt.confirmed);
        if (!pending.length) return;
        const { loadMessages } = await import('../core/session/conversationStorage');
        for (const [key, receipt] of pending) {
          try {
            const messages = await loadMessages(receipt.conversationId, { strictRead: true });
            const confirmed = messages.some((m) => m.role === 'user' && !m.isSystem && m.expertContactKey === key);
            set((state) => {
              const currentReceipt = state.expertContactReceipts[key];
              if (currentReceipt?.conversationId !== receipt.conversationId || currentReceipt.confirmed) return;
              if (confirmed) currentReceipt.confirmed = true;
              else delete state.expertContactReceipts[key];
            });
          } catch { /* Keep the receipt for recovery after a transient read failure. */ }
        }
      },

      setConversationStatus: (convId, status) => {
        let shouldReindex = false;
        let runEnded = false;
        const isTerminal = status === 'completed' || status === 'error';
        const nextAgentStates = isTerminal
          ? removeConversationAgentState(get().agentStates, convId)
          : get().agentStates;
        set((state) => {
          if (isTerminal) {
            state.agentStates = nextAgentStates;
          }
          if (status === 'running') delete state.unreadResults[convId];
          const conv = state.conversations[convId];
          if (conv) {
            if (isTerminal) state.unreadResults[convId] = status;
            const prevStatus = conv.status;
            // Fix #2: 'error' is also a terminal state — the user message +
            // partial assistant reply are already appended to messages.jsonl
            // by the time a turn ends in error, but without this the
            // conversation was never indexed until the next restart.
            // Fix #5: only fire when the conversation actually exists AND is
            // transitioning INTO a terminal state — not on a redundant
            // re-set of a status it's already in (e.g. a duplicate
            // 'completed' call), and never for a convId absent from state.
            // A run that ends WITHOUT 'completed' still settles this
            // conversation's messages for the round — the turn cap now lands
            // on 'idle' (agentLoop's max_turns path), and gating the
            // write-through on `isTerminal` alone would leave the catalog row
            // and FTS body stale until the next startup reconcile. Additive:
            // every transition that re-indexed before still does.
            shouldReindex = prevStatus !== status && (isTerminal || prevStatus === 'running');
            conv.status = status;
            runEnded = prevStatus === 'running' && status !== 'running';
            if (status === 'completed') {
              conv.completedAt = Date.now();
            } else {
              conv.completedAt = undefined;
            }
          }
        });
        // A title call still out must not make the next run wait (one-slot local server, one-request key).
        if (status === 'running' && titleSent.delete(convId)) {
          void loadTitleModules().then(([{ abortConversationTitle }]) => abortConversationTitle(convId));
        }
        // The first reply is over (finished, failed or stopped): now the title side call may go out.
        const pendingTitle = runEnded ? titlePending.get(convId) : undefined;
        if (pendingTitle) {
          titlePending.delete(convId);
          titleSent.add(convId);
          // Not awaited: the run's end does not wait for the title. A provider error or an abort comes
          // back as an outcome; anything this chain rejects with is a bug and stays unhandled.
          void loadTitleModules()
            .then(([{ requestConversationTitle }, model]) =>
              requestConversationTitle(convId, pendingTitle.message, pendingTitle.autoTitle, get, model))
            .then((outcome) => {
              // No title came back: ask again when the next run ends (titleGen bounds the attempts),
              // unless the conversation went away or a newer first message is already waiting.
              const stillThere = get().conversations[convId] ?? get().conversationIndex[convId];
              if (outcome === 'retry' && stillThere && !titlePending.has(convId)) titlePending.set(convId, pendingTitle);
            });
        }
        // Live-freshness write-through (message-storage hybrid P2): turn-end
        // is the moment a conversation's messages are settled for this round,
        // so re-index its catalog row + FTS body now instead of waiting for
        // the next startup reconcile. The reindex reads messages.jsonl in the
        // main process, so it rides the conversation's serial persistence
        // queue: every write this turn already queued there (finishStreaming's
        // checkpoint of the final reply among them) reaches the file first.
        if (shouldReindex) {
          trackConversationPersistence(
            convId,
            () => import('../core/session/conversationStorage').then(({ catalogReindexConversation }) =>
              catalogReindexConversation(convId)
            ),
          );
        }
      },

      clearCompletedStatus: (convId) => {
        set((state) => {
          delete state.unreadResults[convId];
          const conv = state.conversations[convId];
          if (conv && (conv.status === 'completed' || conv.status === 'error')) {
            conv.status = 'idle';
            conv.completedAt = undefined;
          }
        });
      },

      // Toggle MCP server for per-session filter
      toggleMCPServer: (convId, serverName) => {
        set((state) => {
          const conv = state.conversations[convId];
          if (!conv) return;
          const current = conv.enabledMCPServers;
          if (!current) {
            // First toggle: disable this server (start from "all enabled")
            conv.enabledMCPServers = [serverName];
          } else if (current.includes(serverName)) {
            conv.enabledMCPServers = current.filter((n) => n !== serverName);
            if (conv.enabledMCPServers.length === 0) {
              // Empty array = reset to "all enabled"
              conv.enabledMCPServers = undefined;
            }
          } else {
            conv.enabledMCPServers = [...current, serverName];
          }
          const meta = state.conversationIndex[convId];
          if (meta) {
            if (conv.enabledMCPServers) meta.enabledMCPServers = [...conv.enabledMCPServers];
            else delete meta.enabledMCPServers;
          }
        });
        persistConversationIndexEntry(convId);
      },

      renameMCPServerReferences: (oldName, newName) => {
        if (!oldName || !newName || oldName === newName) return;
        const affected = Object.values(get().conversationIndex).filter(meta => meta.enabledMCPServers?.includes(oldName)).map(meta => meta.id);
        set((state) => {
          for (const conv of Object.values(state.conversations)) {
            if (!conv.enabledMCPServers?.includes(oldName)) continue;
            conv.enabledMCPServers = Array.from(new Set(
              conv.enabledMCPServers.map((name) => name === oldName ? newName : name),
            ));
          }
          for (const id of affected) {
            const meta = state.conversationIndex[id];
            meta.enabledMCPServers = Array.from(new Set(meta.enabledMCPServers!.map(name => name === oldName ? newName : name)));
          }
        });
        for (const id of affected) persistConversationIndexEntry(id);
      },

      setContextUsage: (convId, usage) => {
        set((state) => {
          const conv = state.conversations[convId];
          if (conv) conv.contextUsage = usage;
        });
      },
      setIsCompressing: (convId, value, loopId) => {
        set((state) => {
          const conv = state.conversations[convId];
          if (conv) {
            conv.isCompressing = value;
            conv.compressingAtMessageCount = value ? conv.messages.length : undefined;
            conv.compressingLoopId = value ? loopId : undefined;
          }
        });
      },

      // Export conversation as JSON string
      exportConversation: (convId: string): string | null => {
        const conversations = get().conversations;
        const conv = conversations[convId];
        if (!conv) return null;
        return JSON.stringify(conv, null, 2);
      },

      // Import conversation from JSON string, returns new conversation ID.
      //
      // Accepts two payload shapes, auto-dispatched by inspecting the parsed
      // structure:
      //   1. Share bundle (`schema.abuShareVersion === 1`) — built by
      //      `exportConversationForShare`. Produces a read-only conversation
      //      with external references stripped and an `importedFrom` stamp.
      //   2. Raw conversation JSON (legacy, used by the undo-delete flow via
      //      `exportConversation`). Retained verbatim so undo keeps working.
      importConversation: (json: string, options) => {
        try {
          const parsed = JSON.parse(json) as unknown;

          // ── Share bundle path ───────────────────────────────────────────
          if (
            parsed &&
            typeof parsed === 'object' &&
            (parsed as { schema?: { abuShareVersion?: unknown } }).schema?.abuShareVersion === 1
          ) {
            const bundle = parsed as ShareBundle;
            if (!Array.isArray(bundle.messages) || !bundle.conversation) return null;
            const { conv, meta } = buildImportedFromShareBundle(bundle);
            trackConversationPersistence(conv.id, async () => {
              const { migrateConversation } = await import('../core/session/conversationStorage');
              await migrateConversation(conv);
            });

            set((state) => {
              state.conversations[conv.id] = conv;
              state.conversationIndex[conv.id] = meta;
              state.activeConversationId = conv.id;
            });
            // Persist messages to JSONL + install bundled attachments. Both
            // happen async; attach a rev bump at the end so FileAttachment
            // components re-resolve once the outputs manifest materially
            // changes (otherwise they'd stay stuck on the empty snapshot
            // they read in the same tick as `set` landed).
            const attachmentsToInstall = bundle.attachments && Object.keys(bundle.attachments).length > 0
              ? bundle.attachments
              : null;
            (async () => {
              await waitForConversationPersistence(conv.id).catch(() => undefined);
              if (attachmentsToInstall) {
                try {
                  const { installSharedAttachments } = await import('../core/session/outputSnapshots');
                  await installSharedAttachments(conv.id, attachmentsToInstall);
                } catch { /* non-fatal */ }
                set((state) => {
                  state.outputsRev[conv.id] = (state.outputsRev[conv.id] ?? 0) + 1;
                });
              }
            })();
            // Imported share bundles are not bound to any workspace.
            useWorkspaceStore.getState().clearWorkspace();
            return conv.id;
          }

          // ── Raw conversation path (undo-delete, or a file picked from disk) ──
          const conv = parsed as Conversation;
          if (!conv.id || !conv.messages) return null;

          // A permission mode is kept only for JSON this session produced
          // itself (the undo of a delete), and only if the setter would
          // accept it. The same import drops every binding to this machine
          // (the share bundle path drops the same set): a file from disk
          // names a workspace the user never chose here.
          const {
            permissionMode: rawPermissionMode,
            workspacePath: rawWorkspacePath,
            projectId: rawProjectId,
            scheduledTaskId: rawScheduledTaskId,
            triggerId: rawTriggerId,
            imChannelId: rawImChannelId,
            imPlatform: rawImPlatform,
            activeSkills: rawActiveSkills,
            enabledMCPServers: rawEnabledMCPServers,
            // An app binding carries text that joins the system prompt.
            appBinding: rawAppBinding,
            ...rawConversation
          } = conv;
          const restoringDeleted = options?.restoringDeleted === true;
          const keptPermissionMode = restoringDeleted
            ? acceptConversationPermissionMode(rawPermissionMode)
            : undefined;
          const keptBindings: Partial<Conversation> = restoringDeleted
            ? {
              ...(rawWorkspacePath !== undefined ? { workspacePath: rawWorkspacePath } : {}),
              ...(rawProjectId !== undefined ? { projectId: rawProjectId } : {}),
              ...(rawScheduledTaskId !== undefined ? { scheduledTaskId: rawScheduledTaskId } : {}),
              ...(rawTriggerId !== undefined ? { triggerId: rawTriggerId } : {}),
              ...(rawImChannelId !== undefined ? { imChannelId: rawImChannelId } : {}),
              ...(rawImPlatform !== undefined ? { imPlatform: rawImPlatform } : {}),
              ...(rawActiveSkills !== undefined ? { activeSkills: rawActiveSkills } : {}),
              ...(rawEnabledMCPServers !== undefined ? { enabledMCPServers: rawEnabledMCPServers } : {}),
              ...(rawAppBinding !== undefined ? { appBinding: rawAppBinding } : {}),
            }
            : {};

          // Generate new ID to avoid conflicts
          const newId = generateId();
          const imported: Conversation = {
            ...rawConversation,
            ...keptBindings,
            ...(keptPermissionMode ? { permissionMode: keptPermissionMode } : {}),
            id: newId,
            status: 'idle',
            completedAt: undefined,
            messages: (() => {
              const answered = collectAnsweredLoopIds(conv.messages);
              return conv.messages.map((m) => sanitizeImportedMessage(m, answered));
            })(),
          };

          const userMessageAt = lastUserMessageAt(imported.messages);
          const meta: ConversationMeta = {
            id: newId,
            title: imported.title,
            createdAt: imported.createdAt,
            updatedAt: imported.updatedAt,
            lastUserMessageAt: userMessageAt ?? null,
            messageCount: imported.messages.length,
            ...(imported.workspacePath !== undefined ? { workspacePath: imported.workspacePath } : {}),
            ...(imported.imChannelId !== undefined ? { imChannelId: imported.imChannelId } : {}),
            ...(imported.imPlatform !== undefined ? { imPlatform: imported.imPlatform } : {}),
            ...(imported.scheduledTaskId !== undefined ? { scheduledTaskId: imported.scheduledTaskId } : {}),
            ...(imported.triggerId !== undefined ? { triggerId: imported.triggerId } : {}),
            ...(imported.projectId !== undefined ? { projectId: imported.projectId } : {}),
            readOnly: imported.readOnly,
            importedFrom: imported.importedFrom,
            ...(imported.branchOrigin ? { branchOrigin: imported.branchOrigin } : {}),
            ...(imported.branchInitialOpenPending ? { branchInitialOpenPending: true as const } : {}),
            ...(imported.enabledMCPServers ? { enabledMCPServers: [...imported.enabledMCPServers] } : {}),
            ...(keptPermissionMode ? { permissionMode: keptPermissionMode } : {}),
          };

          set((state) => {
            state.conversations[newId] = imported;
            state.conversationIndex[newId] = meta;
            state.activeConversationId = newId;
          });
          // Write messages to disk + update index
          trackConversationPersistence(newId, async () => {
            const { migrateConversation } = await import('../core/session/conversationStorage');
            await migrateConversation(imported);
          });
          // Sync workspace to imported conversation
          const ws = useWorkspaceStore.getState();
          if (imported.workspacePath) {
            ws.setWorkspace(imported.workspacePath);
          } else {
            ws.clearWorkspace();
          }

          return newId;
        } catch {
          return null;
        }
      },

      // Build a redacted share bundle. Does not write to disk — the caller
      // (preview dialog) is responsible for persisting the JSON after the
      // user confirms.
      exportConversationForShare: async (convId, opts = {}) => {
        await get().loadConversation(convId);
        const conv = get().conversations[convId];
        if (!conv) return null;
        const { buildShareBundle } = await import('../core/session/shareBundle');
        return buildShareBundle(conv, {
          tier: opts.tier ?? 'standard',
          signal: opts.signal,
          onProgress: opts.onProgress,
        });
      },

      // ── Persistence: load conversation from disk on demand ──

      loadConversation: async (convId: string) => {
        // Already loaded
        if (get().conversations[convId]) return;
        // Not in index
        if (!get().conversationIndex[convId]) return;

        try {
          const { loadMessages, replaceMessageById } = await import('../core/session/conversationStorage');
          const { preloadTurnIndex } = await import('../hooks/useTurnChanges');
          // Strict: a record that is on disk and cannot be read rejects. A
          // record that is not on disk is an empty conversation and a damaged
          // line is skipped, as in a tolerant read.
          // The changes index is read alongside, so the transcript's first
          // frame holds the cards of what each turn changed.
          const [loadedMessages] = await Promise.all([
            loadMessages(convId, { strictRead: true }),
            preloadTurnIndex(convId),
          ]);
          const messages = sanitizeLoadedMessages(loadedMessages);
          const meta = get().conversationIndex[convId];
          if (!meta) return;

          // Rows whose stale active state the sanitiser settled, matched by id:
          // the sanitiser drops ghost rows, so positions differ between the two lists.
          const loadedRunStates = new Map(loadedMessages.map((message) => [message.id, message.runState]));
          const recoveredMessages = messages.filter((message) => (
            message.role === 'user'
            && !ACTIVE_RUN_STATES.has(message.runState)
            && ACTIVE_RUN_STATES.has(loadedRunStates.get(message.id))
          ));
          set((state) => {
            delete state.loadFailures[convId];
            state.conversations[convId] = {
              id: meta.id,
              ...(meta.branchOrigin ? { branchOrigin: meta.branchOrigin } : {}),
              ...(meta.branchInitialOpenPending ? { branchInitialOpenPending: true as const } : {}),
              ...(meta.enabledMCPServers ? { enabledMCPServers: [...meta.enabledMCPServers] } : {}),
              title: meta.title,
              createdAt: meta.createdAt,
              updatedAt: meta.updatedAt,
              messages,
              status: 'idle',
              workspacePath: meta.workspacePath,
              model: meta.model,
              imChannelId: meta.imChannelId,
              imPlatform: meta.imPlatform,
              scheduledTaskId: meta.scheduledTaskId,
              triggerId: meta.triggerId,
              teamId: meta.teamId,
              ...restoredGoal(meta),
              appBinding: meta.appBinding,
              projectId: meta.projectId,
              readOnly: meta.readOnly,
              importedFrom: meta.importedFrom,
              ...serverCopyFields(meta),
              ...restoredPermissionMode(meta),
            };
          });

          // Recovery persistence is best-effort. The sanitized in-memory
          // conversation must remain available even if a disk replacement
          // fails (for example, a transient permission or I/O error). A
          // failed repair must never fall through to the outer load catch
          // and replace a successfully-read conversation with an empty one.
          if (recoveredMessages.length > 0) {
            trackConversationPersistence(convId, () => Promise.allSettled(
              recoveredMessages.map((message) => replaceMessageById(convId, message)),
            ));
            await waitForConversationPersistence(convId).catch(() => undefined);
          }
        } catch (err) {
          // The record is on disk and could not be read. No conversation is
          // put in memory for it: an empty one would say "this conversation
          // has no messages", and every later write would act on that. The
          // chat page shows the failure with a retry (`loadFailures`).
          // The host's text can carry a path and whatever a server put in an
          // error, so it goes to the log only, as redacted text.
          console.warn(
            '[chatStore] loadConversation failed:',
            redactFailureText(err instanceof Error ? err.message : String(err)),
          );
          // A conversation deleted while the read was in flight, or read by a
          // concurrent call meanwhile, has no failure to show.
          if (get().conversationIndex[convId] && !get().conversations[convId]) {
            set((state) => {
              state.loadFailures[convId] = true;
            });
          }
        }

      },

      retryLoadConversation: (convId: string) => {
        const inFlight = loadRetries.get(convId);
        if (inFlight) return inFlight;
        const running = get().loadConversation(convId).finally(() => {
          if (loadRetries.get(convId) === running) loadRetries.delete(convId);
        });
        loadRetries.set(convId, running);
        return running;
      },

      unloadOldConversations: () => {
        const MAX_LOADED = 5;
        const { conversations, activeConversationId } = get();
        const ids = Object.keys(conversations);
        if (ids.length <= MAX_LOADED) return;

        // Sort by updatedAt, keep newest + active
        const sorted = ids
          .filter((id) => id !== activeConversationId)
          .sort((a, b) =>
            (conversations[b]?.updatedAt ?? 0) - (conversations[a]?.updatedAt ?? 0)
          );

        // Keep (MAX_LOADED - 1) non-active + 1 active
        const toUnload = sorted.slice(MAX_LOADED - 1);
        if (toUnload.length === 0) return;

        set((state) => {
          for (const id of toUnload) {
            // Don't unload conversations with running status
            if (state.conversations[id]?.status === 'running') continue;
            delete state.conversations[id];
            delete state.stagedExpertContacts[id];
            // Drop the conversation's live agent state together with its
            // record. Every writer (`setAgentStatus`/`setRetryInfo`) refuses
            // to touch a conversation that is no longer loaded, so an entry
            // left behind here can never be cleared again: it retains memory
            // for the process lifetime AND resurrects a stale non-idle status
            // strip the next time that conversation is loaded and viewed.
            // Same class of leak the computerUseStatus per-conversation map
            // had to fix after PR #209/#216.
            state.agentStates = removeConversationAgentState(state.agentStates, id);
          }
        });
      },
    })),
    {
      name: 'abu-chat',
      version: 18,
      migrate: (persisted, version) => {
        const state = persisted as Record<string, unknown>;
        // v1 → v2: added executionSteps on Message (optional field, no-op migration)
        if (version < 2) { /* no transform needed */ }
        // v2 → v3: added projectId on Conversation (optional field, no-op migration)
        if (version < 3) { /* no transform needed */ }
        // v4 → v5: added readOnly + importedFrom on ConversationMeta (optional fields, no-op migration)
        if (version < 5) { /* no transform needed */ }
        // v5 → v6: added per-conversation `model` on ConversationMeta (optional field;
        // undefined = inherit global activeModel, pinned on first run, no-op migration)
        if (version < 6) { /* no transform needed */ }
        // v6 → v7: added compact-boundary markers (long-conversation Part A).
        // Markers are plain append-only Messages with an optional `compactBoundary`
        // payload — persisted state (conversationIndex) is unchanged, so this is a
        // no-op bump that just guards against older builds mis-reading the schema.
        if (version < 7) { /* no transform needed */ }
        // v7 → v8: added the unattended browser run report card (U7) — an
        // append-only Message (id prefix `browser-run-report-`) carrying an
        // optional `browserRunReport` snapshot. Messages live in JSONL, not in
        // the persisted `conversationIndex`, so there is nothing to transform.
        // (The team branch used v8 for teamTaskId; both were no-transform.)
        if (version < 8) { /* no transform needed */ }
        // v8 → v9: added teamId on Conversation/ConversationMeta (optional field;
        // absent = ordinary chat, present = the main loop runs as that team's
        // leader. Nothing to transform for pre-team conversations).
        if (version < 9) { /* no transform needed */ }
        // v9 → v10: teamTaskId removed with the task board (optional, never written
        // by the in-conversation team; stale values are simply ignored).
        if (version < 10) { /* no transform needed */ }
        // v10 → v11: merge of the two v8 lineages above (no transform).
        if (version < 11) { /* no transform needed */ }
        // v11 → v12: added the turn-cap notice card — an append-only Message
        // (id prefix `max-turns-`) carrying an optional `maxTurnsNotice`
        // payload. Messages live in JSONL, not in the persisted
        // `conversationIndex`, so there is nothing to transform.
        if (version < 12) { /* no transform needed */ }
        // v12 → v13: per-identity contact receipts; old histories remain untouched.
        if (version < 13) state.expertContactReceipts = {};
        // v13 → v14: added per-conversation permissionMode on ConversationMeta
        // (optional field; absent = the conversation follows the global
        // permission mode, no-op migration).
        if (version < 14) { /* no transform needed */ }
        // v14 → v15: added appBinding on Conversation/ConversationMeta (optional
        // field; absent = general shell, present = the app the conversation was
        // started in. Nothing to transform for pre-app conversations).
        if (version < 15) { /* no transform needed */ }
        // v15 → v16: added goal (goal mode) on Conversation/ConversationMeta
        // (optional field; absent = no goal. Activation is never persisted).
        if (version < 16) { /* no transform needed */ }
        // v3 → v4: migrate conversations from localStorage to file system
        if (version < 4) {
          // Mark for async migration in onRehydrateStorage
          state._v3Conversations = state.conversations;
          // Build conversationIndex from old conversations
          const oldConvs = state.conversations as Record<string, Conversation> | undefined;
          if (oldConvs) {
            const index: Record<string, ConversationMeta> = {};
            for (const conv of Object.values(oldConvs)) {
              index[conv.id] = {
                id: conv.id,
                title: conv.title,
                createdAt: conv.createdAt,
                updatedAt: conv.updatedAt,
                messageCount: conv.messages.length,
                workspacePath: conv.workspacePath,
                imChannelId: conv.imChannelId,
                imPlatform: conv.imPlatform,
                scheduledTaskId: conv.scheduledTaskId,
                triggerId: conv.triggerId,
                projectId: conv.projectId,
              };
            }
            state.conversationIndex = index;
          }
          // Clear conversations from persisted state — they'll be on disk
          state.conversations = {};
        }
        // v16 → v17: keep the sidebar's activity time in the persisted index.
        if (version < 17) {
          const index = state.conversationIndex as Record<string, ConversationMeta> | undefined;
          if (index) {
            for (const [id, meta] of Object.entries(index)) {
              index[id] = withLastUserMessageAt(meta);
            }
          }
        }
        // v17 → v18: optional branch origin, initial navigation and conversation MCP selection.
        if (version < 18) { /* Existing conversations retain their ordinary history. */ }
        return state;
      },
      partialize: (state) => ({
        // Only persist lightweight index to localStorage (~100KB max)
        conversationIndex: state.conversationIndex,
        expertContactReceipts: state.expertContactReceipts,
        // conversations NOT persisted — loaded from JSONL on demand
        // activeConversationId NOT persisted — app always starts on welcome screen
      }),
      onRehydrateStorage: () => (state) => {
        if (!state) return;
        void state.recoverExpertContacts().catch(() => undefined);

        // v3 → v4 async migration: write old conversations to JSONL files
        const stateAny = state as unknown as Record<string, unknown>;
        const v3Convs = stateAny._v3Conversations as Record<string, Conversation> | undefined;
        if (v3Convs) {
          delete stateAny._v3Conversations;
          // Fire-and-forget migration — if it fails, we still have the index
          import('../core/session/conversationStorage').then(async ({ migrateConversation }) => {
            for (const conv of Object.values(v3Convs)) {
              try {
                await migrateConversation(conv);
              } catch {
                // Individual conversation migration failure is non-critical
              }
            }
          }).catch(() => {});
        }

        // Sync conversationIndex from disk (file system is authoritative after migration)
        import('../core/session/conversationStorage').then(async ({ loadIndex }) => {
          const diskIndex = await loadIndex();
          const diskEntries = diskIndex.entries;
          // Disk is authoritative. Only keep localStorage entries that were created
          // very recently (within 60s) — these survive the brief window between
          // conversation creation and the first disk index flush.
          // Older localStorage-only entries are ghost leftovers from failed v3→v4
          // migration and must be dropped (their JSONL files never existed).
          const cutoff = Date.now() - 60_000;
          const localOnly: Record<string, ConversationMeta> = {};
          for (const [id, meta] of Object.entries(state.conversationIndex)) {
            if (!diskEntries[id] && meta.createdAt > cutoff) {
              localOnly[id] = meta;
            }
          }
          const merged = { ...localOnly, ...diskEntries };
          useChatStore.setState({ conversationIndex: merged });
        }).catch(() => {});

        // Reset running conversations to idle (no longer have messages in memory)
        // Messages will be loaded on demand when user switches to them
        state.conversations = {};
        state.activeConversationId = null;
      },
    }
  )
));

// Helper: get active conversation
export function useActiveConversation() {
  return useChatStore((s) => {
    const id = s.activeConversationId;
    return id ? s.conversations[id] ?? null : null;
  });
}
