// ============================================================
// ABU — Core Type Definitions
// ============================================================

import { encodeBoundedIdentityPart } from '@/utils/boundedIdentity';
// Type-only: `browserDenialTracker` imports nothing, so this cannot cycle, and
// sharing the unions keeps the tool-context seam and the counter from drifting.
import type {
  BrowserAllowConsent,
  BrowserDenialKind,
} from '@/core/agent/browserDenialTracker';
import type { FileChange } from './fileChange';

export type { FileChange, FileChangeHunk } from './fileChange';

// --- Messages & Conversations ---

// ─── Interactive Notice Cards (Module I) ───────────────────────────────
//
// Cards render inline in the chat stream right after the tool call that
// produced them. They're the user-facing UI for "agent wants to do X,
// click to confirm". The source of truth is the tool's JSON result —
// chat renderer parses `notice_card` out of the stringified result and
// renders a React component per card.type.
//
// Action persistence lives in the tool call's `noticeCardAction` field
// (serialized with conversation state), so reloading the conversation
// preserves the "already accepted/rejected" UI state.

// 'deferred' (Task #43): user dismissed the card without committing to
// accept/reject. The draft stays on disk and remains actionable from the
// drafts panel — "稍后处理" just clears the in-chat card. Settled cards
// in 'deferred' state get flipped by later panel actions (see
// settleCardsForSkill's guard).
export type NoticeCardAction = 'accepted' | 'rejected' | 'rejected-category' | 'deferred';

export interface SandboxRecoveryPayload {
  kind: 'app-automation';
  targetApp?: string;
}

export type SubagentStopReason = 'completed' | 'aborted' | 'error' | 'max_turns';

export interface BatchIdentity {
  conversationId: string;
  /** Owning assistant message. Optional only for v1 persisted summaries. */
  assistantMessageId?: string;
  batchToolCallId: string;
}

export const BATCH_KEY_MAX_PART_BYTES = 1_024;
export const BATCH_KEY_MAX_BYTES = 3 + (BATCH_KEY_MAX_PART_BYTES * 3) + 2;

export function makeBatchKey(identity: BatchIdentity): string {
  const conversationId = encodeBoundedIdentityPart(identity.conversationId, BATCH_KEY_MAX_PART_BYTES);
  const batchToolCallId = encodeBoundedIdentityPart(identity.batchToolCallId, BATCH_KEY_MAX_PART_BYTES);
  if (identity.assistantMessageId) {
    const assistantMessageId = encodeBoundedIdentityPart(
      identity.assistantMessageId,
      BATCH_KEY_MAX_PART_BYTES,
    );
    return `v2:${conversationId}:${assistantMessageId}:${batchToolCallId}`;
  }
  return `v1:${conversationId}:${batchToolCallId}`;
}

export type BatchTaskTerminalStatus = 'succeeded' | 'failed' | 'stopped' | 'incomplete';
export type BatchTaskTerminalReason =
  | 'completed'
  | 'error'
  | 'aborted'
  | 'max_turns'
  | 'timeout'
  | 'invalid_structured';

export interface BatchTerminalTaskSummary {
  taskIndex: number;
  status: BatchTaskTerminalStatus;
  terminalReason: BatchTaskTerminalReason;
}

export interface BatchTerminalSummary {
  version: 1;
  batch: BatchIdentity;
  taskCount: number;
  counts: Record<BatchTaskTerminalStatus, number>;
  tasks: BatchTerminalTaskSummary[];
}

export type SandboxRecoveryAction =
  | 'pending'
  | 'started'
  | 'enqueued'
  | 'completed'
  | 'failed'
  | 'needs-review'
  | 'stopped';

/**
 * Out-of-band metadata emitted by a trusted tool implementation. It travels
 * through ToolExecutor/ChatDelta separately from stdout so imported messages
 * and command output cannot manufacture privileged UI.
 */
/** How one computer tool call ended, as the run report card shows it. */
export type ComputerStepOutcome =
  | 'verified-change'   // Host verified the expected UI change
  | 'no-change'         // dispatched, nothing changed
  | 'ambiguous'         // dispatched, change could not be attributed
  | 'done'              // completed without a verification step (activate, wait)
  | 'observed'          // an observation, not an action
  | 'not-executed'      // refused before reaching the app; re-observed
  | 'handoff'           // turn handed back to the user
  | 'boundary'          // platform boundary (secure desktop, elevated window…)
  | 'paused'            // the user took over the mouse/keyboard
  | 'stopped'           // the run was stopped
  | 'mismatch'          // the expected effect was not what happened
  | 'outcome-unknown'   // dispatched, result unknown; replay blocked
  | 'error';

/**
 * Per-step evidence for the Computer Use run report. Deliberately carries no
 * typed text, labels or screenshots — ids, counts and outcomes only; the tool
 * call's own input/resultContent hold the rest.
 */
export interface ComputerStepReport {
  action: string;
  targetApp: string | null;
  /** The declared consequence category ('none' when harmless). */
  consequence: string;
  /** The model's one-line summary the user saw in the native approval dialog. */
  consequenceDetail?: string;
  outcome: ComputerStepOutcome;
  /** Short machine code (helper/boundary code), never user content. */
  detail?: string;
  durationMs?: number;
}

export interface ToolExecutionMetadata {
  /** recall returned conversation text without searching memory files. */
  readConversationText?: true;
  /** Trusted host has joined output capture within the original operation. */
  outputSnapshotsHandled?: boolean;
  sandboxRecovery?: SandboxRecoveryPayload;
  /** Trusted computer tool: how this step ended, for the run report card. */
  computerStep?: ComputerStepReport;
  /** Trusted tool says the current agent turn must stop until the user fixes
   * an external precondition (for example, opening an explicitly named app). */
  requiresUserRecovery?:
    | 'computer-target-unavailable'
    | 'computer-manual-handoff'
    | 'computer-platform-boundary'
    | 'computer-user-takeover'
    | 'computer-verification-mismatch'
    | 'computer-outcome-unknown-new-turn';
  subagentStopReason?: SubagentStopReason;
  batchTerminalSummary?: BatchTerminalSummary;
  /** write_file, edit_file, delete_file: what the call did to its file. */
  fileChange?: FileChange;
  /** background_command_output, stop_background_command: the command the call acted on. */
  backgroundCommand?: BackgroundCommandRef;
  /** run_command: how the command ended and where its outputs sit in the result. */
  commandOutcome?: CommandOutcome;
  /** read_file: what the read returned and where the file body starts in the result. */
  fileReadOutcome?: FileReadOutcome;
  /** http_fetch: the response status and where the page body sits in the result. */
  httpFetchOutcome?: HttpFetchOutcome;
  /** The person resolved an uncertain external operation as completed. */
  userConfirmed?: true;
  /** ask_user_question: what the person answered. */
  userQuestionAnswers?: UserQuestionResult;
  /** The tool's own verdict on its result (MCP `isError`): true for a failure, false for a success. */
  resultIsError?: boolean;
}

/** The command a background-command tool call acted on, kept for its tool row. */
export interface BackgroundCommandRef {
  command: string;
}

/** How a run_command call ended; ranges are [start, end) offsets into the tool result. */
export interface CommandOutcome {
  exitCode: number;
  background?: true;
  stdout?: [number, number];
  stderr?: [number, number];
}

/** What a read_file call returned; for text, bodyStart is the offset of the file body in the result. */
export type FileReadOutcome =
  | { kind: 'text'; startLine: number; lineCount: number; totalLines: number; bodyStart: number }
  | { kind: 'document' }
  | { kind: 'notice' };

/** How an http_fetch call ended; body is the [start, end) range of the page body in the result. */
export interface HttpFetchOutcome {
  status: number;
  statusText: string;
  body: [number, number];
  truncated: boolean;
}

/** Payload for a "save this as a skill?" proposal card. */
export interface SkillProposalPayload {
  skillName: string;
  /** Short description from SKILL.md frontmatter. */
  description: string;
  /** Agent's one-line reason for proposing ("6 步任务完成"). */
  triggerReason?: string;
  /** Absolute path to the draft SKILL.md, so the card can click-through to files. */
  draftPath: string;
  /** Full SKILL.md content for the expand-to-preview UI. */
  fullContent: string;
  /**
   * Workspace captured at proposal time. Carried on the card so accept /
   * reject clicks work even after the global workspaceStore has drifted
   * (e.g. user reopened an old conversation whose conv.workspacePath was
   * never bound, and chatStore.setActiveConversation cleared the store).
   */
  workspacePath: string;
}

/**
 * Payload for an "agent silently patched a skill" notice. Not
 * interactive — just a visibility surface so users don't find their
 * skill behavior mutated without a trace. Future Task #24 can hang a
 * "view diff" button off this payload without schema changes.
 */
export interface SkillPatchedPayload {
  skillName: string;
  /** Absolute path to the file that got patched (usually SKILL.md). */
  filePath: string;
  /** One-line summary of what changed ("replaced step 3", "added guard"). */
  summary?: string;
  /** Workspace captured at patch time — same rationale as proposal card. */
  workspacePath: string;
}

/**
 * Payload for a "Abu deleted this skill" notice (Task #17 · v2 delete).
 * Read-only surface — destructive action already happened, we just let
 * the user see it. workspace-auto deletes are permanent; draft deletes
 * go to trash (7-day recovery), indicated by `rescuable`.
 */
export interface SkillDeletedPayload {
  skillName: string;
  /** Absolute directory that was removed (or moved to trash). */
  skillDir: string;
  /** The skill's source before delete ('user' only in a cloud task without a project). */
  source: 'workspace-auto' | 'user' | 'draft';
  /** True when the delete went to trash and can still be recovered. */
  rescuable: boolean;
  /** Workspace captured at delete time. */
  workspacePath: string;
}

/**
 * Discriminated union of card types. Extend by adding a new `type`
 * literal + matching payload field (optional so narrowing by `type`
 * tells TS which payload to read).
 */
export type NoticeCardType = 'skill-proposal' | 'skill-patched' | 'skill-deleted';

export interface InteractiveNoticeCard {
  type: NoticeCardType;
  /**
   * Stable ID per card. For skill-proposal this equals the skill name
   * (used by settleCardsForSkill to find peer cards). For skill-patched
   * and skill-deleted it's `${skillName}@${timestamp}` — those cards
   * don't need peer settling, but do need unique IDs so rapid
   * successive actions don't collapse visually.
   */
  id: string;
  skillProposal?: SkillProposalPayload;
  skillPatched?: SkillPatchedPayload;
  skillDeleted?: SkillDeletedPayload;
}

// --- ask_user_question — interactive choice cards ---

export interface UserQuestionOption {
  label: string;
  description?: string;
}

export interface UserQuestion {
  question: string;
  header: string;                // ≤12 chars short label
  multiSelect: boolean;
  options: UserQuestionOption[]; // 2-4 options
}

export interface UserQuestionPayload {
  questions: UserQuestion[];     // 1-4 questions
  /** Two-step confirm mode (e.g. plan approval): clicking a single-select
   * option only selects it — submission requires the explicit confirm button.
   * Guards destructive approvals against click-through. */
  confirm?: boolean;
}

/** Single-question answer: selected labels, or custom free text (Other…) */
export interface UserQuestionAnswerItem {
  header: string;
  question: string;
  selected: string[];            // single-select length=1; multi-select ≥1; other=custom text
}

export interface UserQuestionResult {
  answers: UserQuestionAnswerItem[];
  /**
   * The user wrote this in the chat while the card was open instead of
   * choosing on it (`answers` is then empty). The card is answered once, with
   * the text as written: it may answer the questions or be a new instruction.
   */
  chatReply?: string;
}

export interface ToolCall {
  id: string;
  /** Full text stored under this conversation's results directory. */
  fullResultRef?: ToolResultFileRef;
  name: string;
  input: Record<string, unknown>;
  result?: string;
  resultContent?: ToolResultContent[];  // Rich content for LLM (images etc.)
  isExecuting?: boolean;
  isError?: boolean;   // Whether tool execution resulted in an error
  startTime?: number;  // Timestamp when tool execution started
  endTime?: number;    // Timestamp when tool execution completed
  hidden?: boolean;    // Hidden from UI (e.g., report_plan)
  hideScreenshot?: boolean;  // If true, screenshot thumbnails hidden from chat UI (still sent to LLM)
  /**
   * This entry records a SUBAGENT's tool call (persisted on the parent
   * message solely so its `resultContent` image payload survives reload for
   * child-step backfill — see executionSnapshot.ts's
   * `backfillDetailBlockImages`). Unlike every other entry, it has no
   * counterpart in the parent LLM's tool_use history: it must never be sent
   * to the LLM (messageNormalizer's toolCalls fallback filters it) and never
   * counts against the screenshot history budget (contextManager's
   * trimOldScreenshots skips it).
   */
  fromSubagent?: boolean;
  /**
   * Interactive notice card attached to this tool call (e.g. a
   * "save as skill?" proposal). Populated from the tool's JSON result
   * when present. Chat renderer picks it up and renders the card right
   * below the tool's regular output.
   */
  noticeCard?: InteractiveNoticeCard;
  /**
   * User's action on the notice card, if any. Persisted with the
   * conversation so reopening shows the settled state. Absence means
   * "card still actionable" — absence is the normal state for fresh
   * cards until the user clicks a button.
   */
  noticeCardAction?: NoticeCardAction;
  /**
   * Structured recovery metadata for a Shell command that macOS blocked from
   * controlling another app through AppleScript.
   */
  sandboxRecovery?: SandboxRecoveryPayload;
  /** Persisted user choice for the recovery card. */
  sandboxRecoveryAction?: SandboxRecoveryAction;
  /** Computer Use step evidence (see ComputerStepReport); drives the run report card. */
  computerStep?: ComputerStepReport;
  /**
   * User's answers to an ask_user_question tool call. Set once the user
   * submits — drives settled read-only rendering. undefined = still
   * interactive (waiting for the user to answer).
   */
  userQuestionAnswers?: UserQuestionResult;
  /** Structured terminal state for delegate_to_agent/run_agent_batch. */
  subagentStopReason?: SubagentStopReason;
  /** Minimal persisted terminal summary for run_agent_batch. */
  batchTerminalSummary?: BatchTerminalSummary;
  /** Line counts and hunks of a write_file, edit_file or delete_file call. */
  fileChange?: FileChange;
  /** The command a background_command_output or stop_background_command call acted on. */
  backgroundCommand?: BackgroundCommandRef;
  /** How a run_command call ended (see CommandOutcome). */
  commandOutcome?: CommandOutcome;
  /** What a read_file call returned (see FileReadOutcome). */
  fileReadOutcome?: FileReadOutcome;
  /** How an http_fetch call ended (see HttpFetchOutcome). */
  httpFetchOutcome?: HttpFetchOutcome;
  userConfirmed?: true;
  /**
   * MCP Apps interface for this step (extension `io.modelcontextprotocol/ui`).
   *
   * Resolved in the RENDERER when the step first renders — `ToolDefinition.ui`
   * never crosses the sidecar wire (the loop only sees name/description/schema),
   * so it cannot be filled in where the tool call is created. Persisting it
   * means a reopened conversation still knows the step had an interface, and
   * which server to name in the placeholder, even when that server is offline.
   *
   * Optional and additive: ledgers written before MCP Apps simply lack it.
   */
  ui?: { server: string; resourceUri: string };
  /**
   * Extra model-visible context the MCP App interface attached to this step
   * (`ui/update-model-context`, spec §4.3).
   *
   * Written by the host from the sandboxed view, capped at 8 KB, OVERWRITTEN
   * (never appended) by each update. `messageNormalizer` appends it to this
   * step's tool result when the history is next sent to the model, so it
   * reaches the model on the NEXT turn — never as system-prompt bytes. The
   * tool card renders it in an expander so the user can see what the interface
   * told the model.
   */
  modelContext?: string;
}

// Multimodal content types for messages
export interface TextContent {
  type: 'text';
  text: string;
}

export interface ImageContent {
  type: 'image';
  source: {
    type: 'base64';
    media_type: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';
    data: string;
  };
  filePath?: string;  // Disk path for persistence — base64 data is stripped on persist, filePath survives
  /** Set when composer admission downscaled this image to fit provider limits.
   *  Metadata on the block, NOT a sibling text block: the note it produces is
   *  for the model only, and a text block would render in the user's own chat
   *  bubble. `messageNormalizer` turns this into the model-visible notice at
   *  send time, the same place the non-vision note is produced. */
  resized?: { fromWidth: number; fromHeight: number; toWidth: number; toHeight: number };
}

export interface DocumentContent {
  type: 'document';
  name?: string;
  source: {
    type: 'base64';
    media_type: 'application/pdf';
    data: string;
  };
  /**
   * Optional legacy/persistence provenance. It is metadata-only in this batch:
   * never use it to rehydrate stripped PDF bytes.
   */
  originConversationId?: string;
}

export type MessageContent = TextContent | ImageContent | DocumentContent;

// Attachment for images added via paste/drag in the input
export interface ImageAttachment {
  id: string;
  data: string;        // base64 data (no prefix)
  mediaType: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';
  /** Set when composer admission downscaled the image to fit provider limits.
   *  Carried to the send path so the model can be told it is not looking at the
   *  original resolution — otherwise it reads coordinates and fine print off a
   *  shrunken picture believing it is full size. */
  resized?: { fromWidth: number; fromHeight: number; toWidth: number; toHeight: number };
  /** Disk snapshot under outputs/images/, set when the attachment is rebuilt
   *  from a persisted image block (retry). After an app restart `data` is empty
   *  (stripped on persist) — this path is the only way the send-path
   *  rehydration and the thumbnail can recover the pixels. */
  filePath?: string;
}

// Thinking block for extended thinking
export interface ThinkingBlock {
  type: 'thinking';
  thinking: string;
}

/**
 * Bounded, user-visible projection of an upstream provider error. The raw
 * response body stays inside the adapter/diagnostic path and must never cross
 * the sidecar terminal wire or be persisted on a chat message.
 */
export interface UpstreamErrorDetails {
  status: number;
  error_type?: string;
  traceId?: string;
  summary?: string;
}

export interface Message {
  id: string;
  mediaArtifacts?: import('./media').MediaArtifact[];
  imageEditRequest?: import('./media').ImageEditRequest;
  /** Historical copy owned by a branch; source-run actions remain unavailable. */
  inheritedFromBranch?: true;
  /** Local configured welcome, distinct from generated assistant output. */
  introduction?: import('./expertContact').ExpertIdentity;
  /** First human contact receipt, used only for local onboarding recovery. */
  expertContactKey?: string;
  role: 'user' | 'assistant' | 'system';
  // Support both simple string and multimodal content array
  content: string | MessageContent[];
  timestamp: number;
  isStreaming?: boolean;
  /**
   * Set when the reply's stream ended and the reply was finished
   * (`finishStreaming`). A ledger row written while the reply was still
   * streaming, such as a periodic stream snapshot, does not carry it; on disk
   * `isStreaming` is false either way.
   */
  streamEnded?: true;
  /** Persisted terminal reason for an assistant turn that the user stopped. */
  stopReason?: 'user';
  /**
   * Durable shell-owned lifecycle for a user message dispatched to the
   * sidecar. The message is appended before any asynchronous preparation so
   * it can never disappear when the sidecar handshake stalls or fails.
   */
  runState?: 'pending' | 'accepted' | 'running' | 'recovering' | 'completed' | 'failed' | 'connection-failed' | 'interrupted' | 'suspended' | 'stoppedForHandoff';
  /** Persisted wall-clock terminal time for reliable-run status and duration UI. */
  runEndedAt?: number;
  /** Stable correlation ids for Reliable Run Protocol V1. */
  runId?: string;
  clientMessageId?: string;
  /** User-facing detail retained when dispatch reaches a failed terminal. */
  runError?: string;
  /** Structured provider fields retained for the failed-run error card. */
  runErrorDetails?: UpstreamErrorDetails;
  /** Why a run failed before the sidecar accepted it (#549); drives the failed-row UI. */
  runErrorKind?: 'payload_too_large' | 'sidecar_unavailable' | 'dispatch_failed';
  /**
   * What ended an interrupted run: the application closed on it, or this computer lost the server
   * that carried it out (`backupRestored`, `connectionLost`). A run the user stopped carries none.
   */
  runInterruptCause?: 'app_exit' | 'backupRestored' | 'connectionLost';
  toolCalls?: ToolCall[];
  /** Set on assistant messages created after present_files shipped; file cards read declarations instead of inferring from tool calls. */
  fileCards?: 'declared';
  // Extended thinking content
  thinking?: string;
  /**
   * Anthropic's signature over `thinking`. The API only accepts a replayed
   * thinking block together with the signature it issued, so a Claude turn
   * records it here and `claude.ts` sends `{thinking, signature}` back. A
   * thinking text without one (an older record, or a turn produced by
   * another model family) cannot be replayed as a thinking block.
   */
  thinkingSignature?: string;
  /**
   * Opaque `redacted_thinking` payloads, in arrival order. Anthropic emits
   * these in place of readable thinking when its safety systems flag the
   * reasoning; they carry no text and are replayed verbatim.
   */
  redactedThinking?: string[];
  // Thinking duration in seconds
  thinkingDuration?: number;
  // Token usage for this message
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    /**
     * The whole prompt of the request that produced this message, as the
     * provider counted it (cache reads and writes included). The context ring
     * starts from it when a conversation is reopened.
     */
    promptTokens?: number;
  };
  // Loop identifier - messages in the same agent loop share this ID
  loopId?: string;
  // Skill information - when message triggers or uses a skill
  skill?: {
    name: string;
    description?: string;
  };
  // Delegate agent information - when message is directed to a sub-agent via @agent
  delegateAgent?: {
    name: string;
    description?: string;
  };
  // Tool call context for LLM history (simplified, read-only)
  toolCallsForContext?: ToolCallForContext[];
  /** The worker assigned provider-safe ids to the tool calls of this turn. */
  cloudToolIds?: true;
  // Persisted execution steps snapshot (for post-restart rich display)
  executionSteps?: import('./execution').ExecutionStepSnapshot[];
  // Persisted planned steps snapshot (for post-restart plan display in TaskProgressPanel)
  plannedSteps?: import('./execution').PlannedStep[];
  // System-injected messages (e.g. max_tokens recovery) — hidden from chat UI
  isSystem?: boolean;
  // A user message typed while this run worked and delivered to it at a step
  // boundary (userInputQueue.ts). It shares the run's loopId, sits after the
  // step it followed and is shown inside that run's block, not as a new turn.
  steered?: true;
  // Goal mode: set on the (isSystem) user message that opens an automatic goal
  // round, so the UI can render a round marker and the goal tool can tell an
  // automatic round from a human-initiated run.
  goalRound?: { goalId: string; revision: number; round: number };
  // Crash-recovery notices remain internal for context/export purposes, but
  // must be visible so the user understands why an earlier task stopped.
  isRecoveryNotice?: boolean;
  // Compaction boundary marker payload (long-conversation Part A). Present only
  // on marker messages (id prefix `compact-boundary-`). The message is appended
  // to the log and never rewrites earlier entries; the send-side rebuilds a
  // compact context from the LAST marker.
  compactBoundary?: CompactBoundary;
  /**
   * Unattended browser run report (U7). Present only on report marker messages
   * (id prefix `browser-run-report-`).
   *
   * This is a FROZEN SNAPSHOT, deliberately: the signals it was aggregated
   * from live in an in-memory ring buffer that holds 5000 entries and is empty
   * after a restart. A card that re-derived itself at render time would
   * therefore be blank exactly when it matters — the morning after an
   * overnight run — so the whole aggregation is computed once and stored here.
   * Nothing in the render path may go back to the buffer.
   */
  browserRunReport?: import('../core/observability/browserRunReport').BrowserRunReportSnapshot;
  /**
   * Turn-cap notice payload. Present only on marker messages (id prefix
   * `max-turns-`), appended when a run stops because it reached its turn cap.
   *
   * The cap is recorded on the marker rather than read from settings at render
   * time: the notice explains a run that already happened, and changing the
   * setting afterwards must not rewrite what an old card says.
   */
  maxTurnsNotice?: import('../core/agent/maxTurnsNotice').MaxTurnsNotice;
}

/**
 * Compaction boundary marker payload (long-conversation Part A).
 *
 * Persisted append-only as a Message (id prefix `compact-boundary-`). Original
 * messages are NEVER rewritten or truncated — the send-side rebuilds a compact
 * context on the fly by honouring the last marker. Range is expressed with
 * message-id anchors (not array indices) so a deleted message invalidates the
 * marker cleanly instead of silently shifting the summarized window.
 */
export interface CompactBoundary {
  /**
   * 2 for markers written by step compaction. Markers without it were written
   * by round compaction and are rebuilt with their first round kept whole.
   */
  version?: 2;
  /**
   * 'failed' records a summary request that did not succeed: the divider stays
   * where it happened, and the context ignores the marker. Absent means done.
   */
  status?: 'done' | 'failed';
  /** LLM-generated summary of the messages between the two anchors (inclusive). */
  summaryText: string;
  /** id of the first summarized message. */
  summarizedFromId: string;
  /** id of the last summarized message. */
  summarizedToId: string;
  /** Version 2: user messages up to `summarizedToId` that are sent verbatim before the summary. */
  keptUserMessageIds?: string[];
  /** Version 2: the oldest kept user message when only the beginning of its text fits; sent as this text. */
  cutUserMessage?: { id: string; text: string };
  /** Version 2: files read before the summary, with their content when it was written. */
  restoredFiles?: RestoredFile[];
  /** Marker creation time (ms). */
  createdAt: number;
  /** Whether this boundary was created automatically or via manual /compact. */
  source: 'auto' | 'manual';
}

/** A file re-read when a summary was written, as it was sent to the model. */
export interface RestoredFile {
  path: string;
  content: string;
}

// Simplified tool call info for LLM context building
export interface ToolCallForContext {
  id?: string;  // Tool call ID for API tool_use/tool_result pairing (optional for backward compat)
  name: string;
  input: Record<string, unknown>;
  result: string;
  isError?: boolean;
  fullResultRef?: ToolResultFileRef;
  resultContent?: ToolResultContent[];  // Preserve images (screenshots) for LLM vision
}

// --- Conversation Status ---

export type ConversationStatus = 'idle' | 'running' | 'completed' | 'error';

export interface ConversationBranchOrigin {
  version: 1;
  sourceConversationId: string;
  sourceMessageId: string;
  sourceTitle: string;
  inheritedThroughMessageId: string;
}

export interface Conversation {
  id: string;
  branchOrigin?: ConversationBranchOrigin;
  /** Cleared after the branch's initial navigation has completed. */
  branchInitialOpenPending?: true;
  title: string;
  messages: Message[];
  createdAt: number;
  updatedAt: number;
  status: ConversationStatus;
  completedAt?: number;
  activeSkills?: string[];  // Skill names active in this conversation
  activeSkillArgs?: Record<string, string>;  // Per-skill invocation arguments
  workspacePath?: string | null;  // Workspace bound to this conversation
  model?: { providerId: string; modelId: string };  // Model pinned to this conversation (set at creation in personal mode; undefined = legacy/enterprise → inherit global activeModel, pinned on first run)
  permissionMode?: import('../core/permissions/permissionMode').PermissionMode;  // Per-conversation override (undefined = inherit global permissionMode)
  enabledMCPServers?: string[];  // Per-session MCP server filter (undefined = all enabled)
  scheduledTaskId?: string;  // If set, this conversation was created by a scheduled task
  triggerId?: string;  // If set, this conversation was created by a trigger
  teamId?: string;      // If set, the main loop runs as this team's leader (in-conversation team, 2026-09-04); cleared = ordinary chat
  goal?: import('../core/goal/goalTypes').GoalState;  // Goal mode: the conversation's persistent objective (absent = no goal)
  appBinding?: import('./app').ConversationAppBinding;  // The app (and mode / scene) this conversation was started in; absent = general shell
  imChannelId?: string;  // If set, this conversation was created by an IM channel
  imPlatform?: string;  // IM platform name (dchat/feishu/dingtalk/wecom/slack)
  projectId?: string;  // If set, this conversation belongs to a project
  // Ephemeral context usage state — NOT persisted (excluded by JSONL writer + chatStore partialize).
  // Published by agentLoop each turn from POST-compression tokens: the size of the
  // payload actually sent, not of the raw history kept for the UI. This is the single
  // source of truth for the water level — ContextIndicator only adds an incremental
  // estimate for messages appended AFTER `messageCountAtPublish`, so streaming output
  // stays live without re-counting (and thus un-compressing) the whole conversation.
  contextUsage?: {
    percent: number;      // 0–100, clamped; round(tokensUsed / contextWindow * 100)
    tokensUsed: number;   // post-compression input tokens (system + tools + compressed message payload)
    tokensMax: number;    // contextWindow (NOT contextWindow - reservedOutput — users expect the published model window)
    // How many of the conversation's messages `tokensUsed` accounts for. The
    // indicator estimates only `messages.slice(messageCountAtPublish)` on top,
    // which is what keeps a compacted conversation from being double-counted.
    // Absent only on a payload from an older publish — treated as "no tail".
    messageCountAtPublish?: number;
    breakdown?: {
      version: 1;
      systemPrompt: number;
      tools: number;
      mcp: number;
      skills: number;
      conversation: number;
    };
  };
  isCompressing?: boolean;  // True while compressContextIfNeeded is awaiting LLM
  /** Ephemeral location of the summary request in the visible transcript. */
  compressingAtMessageCount?: number;
  compressingLoopId?: string;
  /**
   * Post-loop proposal nudge, stashed by agentLoop completion when the
   * last loop was "sink-worthy" (see `proposalSignal.ts`). Taken and
   * cleared at the start of the next main run (`takePendingProposalNote`)
   * — single-shot, not persisted across sessions.
   */
  pendingProposalSignal?: import('../core/agent/proposalSignal').ProposalSignal;
  /**
   * True if this conversation was imported from a shared bundle (.abu.json).
   * Read-only — user cannot continue the conversation. Persisted via
   * ConversationMeta (index.json) so the flag survives restarts.
   */
  readOnly?: boolean;
  /**
   * Provenance of an imported share bundle. Populated during import alongside
   * `readOnly: true`. Persisted via ConversationMeta.
   */
  importedFrom?: {
    schemaVersion: number;
    importedAt: number;
  };
  /**
   * On a read-only copy of a conversation in the cloud: the server data its messages were read
   * from. Before other data replaces them, what only this copy has is saved.
   */
  shownFrom?: ServerData;
  /** On a read-only copy: the conversation of this computer that already holds its messages. */
  savedAs?: string;
  /** Holds what was unfinished here when the server data changed. It names its origin in the title. */
  savedCopy?: true;
  /** Goes on by itself: a server gets it only when the person sends it there. */
  localOnly?: true;
}

/** The data of one server as one paired computer knows it. */
export interface ServerData {
  serverId: string;
  deviceId: string;
  dataEpoch: string;
}

// --- Agent ---

export type AgentStatus = 'idle' | 'thinking' | 'tool-calling' | 'streaming' | 'rate-limited';

/** Live retry state surfaced to the UI so a stalled/flaky provider isn't silent. */
export interface RetryInfo {
  /** 1-based attempt number of the retry that is about to happen. */
  attempt: number;
  /** Best-effort max attempts for this error class. */
  maxAttempts: number;
  /** Delay before the next attempt, in ms. */
  delayMs: number;
}

// --- Tool Results ---

export interface ToolResultOutputRef {
  /** Path relative to conversations/{convId}/outputs/. */
  relPath: string;
  /** Display filename from the manifest, used when the file cannot be loaded. */
  basename?: string;
  /** Snapshot size in bytes, used for fixed-size downgrade UI and send placeholder. */
  sizeBytes?: number;
}

export interface ToolResultFileRef {
  relPath: string;
  legacy?: true;
  missing?: true;
}

// Rich content blocks for tool results (images, text)
export type ToolResultContent =
  | { type: 'text'; text: string }
  | {
    type: 'image';
    source: { type: 'base64'; media_type: string; data: string };
    outputRef?: ToolResultOutputRef;
  };

// Tool execute return type: simple string or rich content array
export type ToolResult = string | ToolResultContent[];

// --- Tools ---

export interface ToolParameter {
  type: string;
  description: string;
  enum?: string[];
  items?: { type: string; enum?: string[]; properties?: Record<string, ToolParameter>; required?: string[] };  // For array types
  [key: string]: unknown;    // Allow extra JSON Schema fields (e.g. default, properties)
}

/** Runtime context passed to tool execute(), e.g. the effective workspace for this conversation */
export interface ToolExecutionContext {
  stageMemoryChange?: import('@/core/memdir/write').StageMemoryChange;
  stageMemoryTouch?: (filePath: string) => void;
  /** A read requested by a cloud task has a 50 MiB source file limit. */
  remoteDeviceRead?: boolean;
  /** Trusted host-only access for this invocation; never accepted from the wire. */
  files?: import('@/core/tools/fileOperation').ToolFileAccess;
  /** Process-local authority owner; never accepted from model or wire context. */
  operationOwner?: import('../core/tools/operationAuthorization').ToolOperationOwner;
  /** Resolved workspace path (from IMContext or global store) */
  workspacePath?: string | null;
  /** Loop ID for multi-agent context lookup */
  loopId?: string;
  /** Conversation ID — tools should prefer this over activeConversationId */
  conversationId?: string;
  /** False restricts maintenance reads to existing permissions, including across RPC. */
  allowPermissionPrompts?: false;
  /**
   * The app-owned subagent run (`sar-*`) this tool call belongs to, or absent
   * for the conversation's own agent loop.
   *
   * Set by the TRUSTED runtime only (`subagentRunner`'s shell-side session for
   * a sidecar-hosted run, `subagentLoop` for an in-process one) — never taken
   * from model input, and never from the sidecar's copy of the context.
   *
   * Consumed by resources that must be owned per RUN rather than per
   * conversation, because one conversation can drive them from its own loop and
   * from several delegated subagents at the same time: today that is browser tab
   * ownership (it rides `_meta['abu/runKey']` to the browser host, which keys
   * every tab, "current tab" and takeover record on `{conversationId, runKey}`).
   */
  agentRunId?: string;
  /**
   * The subagent run whose file reads this call counts toward
   * (`core/tools/fileReadRecords.ts`), when `agentRunId` is left out.
   *
   * The shell's main-loop session folds a sidecar-supplied `agentRunId` away,
   * since run identity decides whose browser tabs a call may use; a subagent
   * nested inside the sidecar's loop still reads and writes on that runId, so
   * the shell carries its id here. It grants nothing: it only picks which
   * reader's records `write_file` compares against.
   */
  fileReadRunId?: string;
  /** Shell-owned originating dispatch; never accepted from model/wire input. */
  teamApprovalDispatch?: { id: string; fingerprint: string };
  /** Tool call ID — injected by toolExecutor; lets a tool locate itself and key per-call state (e.g. run_agent_batch progress) */
  toolCallId?: string;
  /** Execution step ID — a shell/sidecar correlation hint for delegated progress. */
  executionStepId?: string;
  /**
   * Member identity stamped by the trusted runner (the shell session's agent
   * definition across RPC, never the incoming context). Team approval keys
   * bind it alongside the run, dispatch and exact tool parameters.
   */
  agentName?: string;
  /** Assistant message ID owning this tool call; injected by toolExecutor for trusted metadata checkpoints. */
  assistantMessageId?: string;
  /**
   * Whether this tool belongs to a user-visible desktop task. Background,
   * scheduled, trigger and IM runs must never open local setup/approval UI.
   */
  interactionMode?: 'foreground' | 'background';
  /**
   * Who started this run (`'user'` = a human sent a message; `'automation'` =
   * scheduler / trigger / IM inbound / file watcher). Shell-owned like
   * `interactionMode`: stamped by the trusted runtime from the dispatch entry
   * point, never taken from model input or a sidecar's copy of the context.
   * The browser gate reads it to decide whether a dialog can be offered.
   */
  initiatedBy?: import('../core/agent/runInteractionMode').RunInitiator;
  /** Effective three-tier permission mode for this conversation. */
  permissionMode?: import('../core/permissions/permissionMode').PermissionMode;
  /**
   * Shell-created authorization scope for unattended runs. When present,
   * path checks must read only that scoped grant set and never fall back to
   * process-global interactive grants.
   */
  authorizationScopeId?: string;
  /**
   * Whether the active model supports vision/image input, resolved from the
   * turn's model capabilities. When explicitly `false`, tools that would emit
   * image content (e.g. read_file on an image) must return a text note instead
   * — a base64 image both bloats context and gets rejected (400) by text-only
   * providers. Undefined means "unknown / assume capable" (default behavior).
   */
  supportsVision?: boolean;
  /** Host-resolved Computer Use compatibility for the active model. */
  computerUseTier?: import('../core/llm/modelCapabilities').ComputerUseModelTier;
  /** Provenance for the Computer Use compatibility decision. */
  modelCapabilitySource?: import('../core/llm/modelCapabilities').ModelCapabilitySource;
  /** Model id used for diagnostics only; never a credential or provider payload. */
  modelId?: string;
  /** SHA-256 correlation for permission relaunch recovery. Raw task text is not
   * copied into the recovery token. */
  taskSummaryHash?: string;
  /**
   * Names of tools whose schemas were deliberately deferred for this turn.
   * This is selected by the trusted agent runtime only (never from model
   * input) and is wire-safe so a sidecar-hosted loop can ask the shell-side
   * registry for schemas without relying on cross-process module state.
   */
  deferredToolNames?: string[];
  /**
   * Names of every tool this turn offered the model (active + deferred). Set by
   * the trusted agent runtime only; wire-safe. Used to answer a hallucinated
   * tool name with the real choices.
   */
  offeredToolNames?: string[];
  /**
   * In-conversation team mode: exact agent names the leader may delegate to.
   * Set by the trusted runtime from the pinned team's roster (never from model
   * input); delegate_to_agent / run_agent_batch refuse any other agent or
   * preset type while it is present. Wire-safe (plain strings).
   */
  teamRoster?: string[];
  /** Strict team (先确认分工): report_plan must get the user's approval before anything is dispatched. */
  teamRequirePlanApproval?: boolean;
  /** A run without a window that waits for the user's answer all the same: a cloud run of a conversation. */
  waitsForUser?: boolean;
  /**
   * Shell-owned team task this call belongs to (teamConfirmationStore's
   * beginTask). Keys the task's hand-off bounds and refusal streak, so a
   * sidecar-supplied value is always overwritten.
   */
  teamTaskId?: string;
  /**
   * In-process cancellation signal. This is intentionally local-only: it must
   * never be relied on across JSON/RPC serialization, where AbortSignal would
   * lose its live behavior.
   */
  abortSignal?: AbortSignal;
  /**
   * Local execution-only metadata channel. Functions are deliberately omitted
   * from reverse-RPC serialization; Electron's sidecar-local run_command and
   * the in-process loop both report through this callback.
   */
  reportMetadata?: (metadata: ToolExecutionMetadata) => void;
  /**
   * Local execution-only seam for the browser authorization gate to report a
   * refusal / an allow to the run that owns this tool call. The run counts
   * consecutive refusals and stops itself after a threshold (see
   * `browserDenialTracker.ts`). Deliberately a pair of narrow callbacks, NOT
   * the run's AbortController: a tool must be able to say "the user said no"
   * without being handed the power to cancel the run for any other reason.
   * Functions, so they never cross the sidecar wire (both `toWireToolContext`
   * implementations strip them by name — see their docs).
   *
   * The arguments classify the event for the tracker's R1 rule (a site grant
   * cannot dilute a scripting refusal); both default to the strict reading, so
   * an un-argumented call keeps the pre-U5 semantics.
   */
  reportBrowserDenial?: (kind?: BrowserDenialKind) => void;
  reportBrowserAllow?: (consent?: BrowserAllowConsent) => void;
  /**
   * IM reply target for the current run, set only when the loop was dispatched
   * from an IM channel (channelRouter → agentLoop). Lets outbound tools like
   * `send_file` know which platform + chat to deliver to. Absent in interactive
   * desktop / scheduled / trigger runs, so `send_file` refuses outside IM.
   */
  imReplyTarget?: { platform: string; chatId: string };
  /**
   * IM runs: whether the sender is in the channel's non-empty allowlist
   * (`IMContext.senderInAllowlist`). Shell-owned like `imReplyTarget`: stamped
   * by the trusted runtime from the run's IM context, never taken from model
   * input or a sidecar's copy of the context. In an IM run anything but `true`
   * means "not in the allowlist" (see `core/permissions/imSenderTrust.ts`); runs that did
   * not come from an IM channel leave it absent and are not restricted by it.
   */
  imSenderInAllowlist?: boolean;
}

export interface ToolDefinition {
  name: string;
  description: string;
  /**
   * A description written for one model family, keyed by the profile's
   * `harness.promptVariant`. `selectToolsForProfile` swaps it in for that
   * family; every other family reads `description`.
   */
  descriptionByFamily?: Partial<Record<import('@/core/llm/model-data/families').ModelFamily, string>>;
  inputSchema: {
    type: 'object';
    properties: Record<string, ToolParameter>;
    required?: string[];
  };
  execute: (input: Record<string, unknown>, context?: ToolExecutionContext) => Promise<ToolResult>;
  /** External operations must be recorded before execution. Defaults to 'none'. */
  externalEffect?: 'none' | 'always' | 'perCall';
  /** Where the tool can execute. Defaults to 'server'. */
  location?: 'server' | 'device';
  /** Identifies the device selected for a device tool. */
  deviceId?: string;
  /** Runtime-only contract, not part of the model-facing input schema.
   * Computer-use presentation also requires ordered batch/status handling.
   * Host Gate owns approval-aware time/step limits; the executor adds no timer
   * and does not retry tools automatically.
   */
  execution?: { presentation: 'computer-use' };
  /**
   * Whether this tool can safely execute in parallel with other concurrent-safe tools.
   * - `true` or returns `true`: tool only reads data, no side effects
   * - `false` or returns `false`: tool writes data, needs exclusive execution
   * - `undefined`: defaults to `false` (fail-closed)
   *
   * Can be a static boolean or a function that inspects the input (e.g., run_command
   * checks if the command is read-only).
   */
  isConcurrencySafe?: boolean | ((input: Record<string, unknown>) => boolean);
  /**
   * MCP Apps interface declared by the tool's `_meta.ui`
   * (extension `io.modelcontextprotocol/ui`). Present only for MCP tools whose
   * server declares a `ui://` resource to render alongside the tool result.
   * `visibility` decides who may call the tool: without `'model'` the tool is
   * kept out of the model's tool table and is reachable only from the app
   * bridge (see MCPClientManager.getAppTool).
   */
  ui?: { resourceUri: string; visibility: ReadonlyArray<'model' | 'app'> };
}

// --- LLM ---

export type LLMProvider = 'volcengine' | 'bailian' | 'anthropic' | 'openai' | 'deepseek' | 'moonshot' | 'zhipu' | 'minimax' | 'siliconflow' | 'qiniu' | 'openrouter' | 'trustedrouter' | 'xiaomi' | 'ollama' | 'lmstudio' | 'local' | 'custom';

// --- Provider Capabilities ---

export type BuiltinSearchMethod =
  | { type: 'tool'; toolSpec: Record<string, unknown> }       // Complete tool object, injected into tools array
  | { type: 'parameter'; paramName: string; paramValue: unknown }; // Body parameter injection

export interface ProviderCapabilities {
  webSearch?: BuiltinSearchMethod;
  imageGen?: boolean;
}

export type ApiFormat = 'anthropic' | 'openai-compatible';

/** User-saved custom AI service configuration (legacy — kept for migration) */
export interface CustomService {
  id: string;
  name: string;
  baseUrl: string;
  apiFormat: ApiFormat;
  model: string;
  apiKey: string;
}

// Re-export V2 provider types
export type { ProviderSource, ProviderStatus, ModelCapability, ModelInfo, ProviderInstance, ActiveModel, AuxiliaryServices, ProviderGuide, DeclaredCapabilities } from './provider';

export interface LLMConfig {
  provider: LLMProvider;
  model: string;
  apiKey: string;
  baseUrl?: string;
  maxTokens?: number;
}

// Token usage information
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens?: number;
  cacheReadInputTokens?: number;
}

export type StreamEvent =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string }
  /** Signature Anthropic issued for the thinking block that just ended (see `Message.thinkingSignature`). */
  | { type: 'thinking_signature'; signature: string }
  /** One opaque `redacted_thinking` block (see `Message.redactedThinking`). */
  | { type: 'redacted_thinking'; data: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; toolUseId: string; result: string }
  | { type: 'usage'; usage: TokenUsage }
  | { type: 'done'; stopReason: string; usage?: TokenUsage }
  /** 正文里出现了操作的开头却识别不出（没闭合、JSON 写坏）。原文不显示给用户。 */
  | { type: 'malformed_tool_call'; raw: string }
  | { type: 'error'; error: string };

// --- Skill ---

export interface SkillHookEntry {
  matcher: string;  // Tool name pattern
  hooks: Array<{
    type: 'command';
    command: string;
  }>;
}

// Skill source — where the skill was loaded from.
//
// Priority order (first-win; earlier scans beat later ones on name collision):
//   1. project            — {workspace}/.abu/skills/, git-shareable
//   2. project-standard   — {workspace}/.agents/skills/, git-shareable cross-client
//   3. workspace-auto     — ~/.abu/projects/<key>/skills/, agent-auto-written for this project
//   4. draft              — ~/.abu/projects/<key>/skills/drafts/, pending user review
//   5. user               — ~/.abu/skills/, user's personal global
//   6. standard           — ~/.agents/skills/, cross-client global
//   7. builtin            — bundled with Abu, read-only
//
// Agent is allowed to create/modify only `workspace-auto` and (with confirm) `user`
// scopes — everything else is read-only to the agent (see PRD 2.4).
export type SkillSource =
  | 'builtin'
  | 'user'
  | 'standard'
  | 'project'
  | 'project-standard'
  | 'workspace-auto'
  | 'draft'
  | 'enterprise'
  /** Shipped inside an installed plugin package. Ranked below the user's own. */
  | 'plugin';

/**
 * User-facing skill categories surfaced in the Toolbox. This is a
 * coarser taxonomy than SkillSource: it groups several on-disk
 * sources into one mental-model bucket. The Toolbox never shows
 * SkillSource directly to users — it always goes through
 * `sourceToUXCategory()` first.
 */
export type SkillUXCategory =
  | 'mine'           // user / standard / project / project-standard / workspace-auto / enterprise
  | 'agent-evolved'  // draft
  | 'market';        // bundled with Abu, or brought in by a plugin

export interface SkillMetadata {
  name: string;
  /** What the model reads to decide when to use the skill. */
  description: string;
  /** Per-locale description for the interface (`display-description` in SKILL.md).
   *  The interface shows `displayDescription[locale] ?? description`; the model never sees it. */
  displayDescription?: Partial<Record<AgentLocale, string>>;
  source?: SkillSource;       // Where this skill was discovered (set by loader)
  trigger?: string;           // When to auto-invoke, e.g. "用户要求深度调研某个主题"
  doNotTrigger?: string;      // When NOT to auto-invoke, e.g. "用户只是随口问个简单问题"
  userInvocable?: boolean;
  disableAutoInvoke?: boolean;
  argumentHint?: string;
  allowedTools?: string[];    // Whitelist filter — only these tools are available to the LLM
  blockedTools?: string[];    // Blacklist filter — these tools are hidden from the LLM
  requiredTools?: string[];   // Must be available or skill execution is blocked
  model?: string;
  maxTurns?: number;          // Optional cap on agent loop turns. Falls back to global settings; if global also unset, runs unlimited.
  context?: 'inline' | 'fork';
  tags?: string[];
  agent?: string;             // Fork mode subagent type
  preloadSkills?: string[];   // Fork mode: preload other skills' content
  hooks?: {
    PreToolUse?: SkillHookEntry[];
    PostToolUse?: SkillHookEntry[];
  };
  // Agent Skills spec compatibility fields
  license?: string;
  compatibility?: string;
  metadata?: Record<string, string>;
}

export interface Skill extends SkillMetadata {
  content: string;
  filePath: string;
  skillDir: string;           // Absolute path to SKILL.md's parent directory
  chain?: string[];  // Chain skill names to auto-activate
}

// --- Subagent ---

/** Locale code used for i18n overrides. Mirrors SupportedLocale from i18n/types.ts
 *  — declared inline here to avoid pulling the i18n module into core agent code. */
export type AgentLocale = 'zh-CN' | 'en-US';

/** Metadata attached to definitions supplied by a runtime extension. The host
 * keeps this contract generic; enterprise catalog transport and policy stay in
 * the closed-source module. */
export interface ManagedAgentMetadata {
  source: string;
  id: string;
  version: string;
  readOnly: true;
  ready: boolean;
  unavailableReason?: string;
  requiredSkills?: string[];
  requiredMcpServers?: string[];
}

export interface SubagentMetadata {
  /** Canonical name — primary key in agentRegistry, also the `@mention` token. */
  name: string;
  /** Stable role identity for team membership (write-once, survives rename).
   *  Written into AGENT.md frontmatter the first time an agent joins a team. */
  roleId?: string;
  /** Creation timestamp (ms), written once on first save — drives newest-first
   *  ordering in the 队员 list. Absent on older agents (they sort last). */
  createdAt?: number;
  /** Default-locale description shown in toolbox / agent selector. */
  description: string;
  avatar?: string;
  model?: string;
  maxTurns?: number;          // Optional cap on subagent loop turns. Falls back to global settings; ultimate fallback is 200 for safety.
  tools?: string[];
  disallowedTools?: string[];
  /**
   * Skill names preloaded into the agent's context at start — NOT a
   * restriction. Each listed skill's full SKILL.md body is injected into the
   * prompt that starts this agent's loop (see
   * `core/agent/prompts/preloadedSkills.ts`); every other discovered skill
   * stays available on demand exactly as it is for an agent that lists none.
   */
  skills?: string[];
  memory?: 'session' | 'project' | 'user';
  background?: boolean;
  managed?: ManagedAgentMetadata;
  /**
   * Where this agent came from, when it did not come from the user.
   *
   * Only `plugin` exists: a plugin-contributed agent is read-only (a plugin
   * update rewrites its AGENT.md), so the UI has to be able to say so. Agents
   * the user wrote and the built-ins leave this `undefined` — there is no
   * enumeration of every origin (the ecosystem has one; Abu has one thing to
   * say, and says it).
   *
   * On disk it round-trips as the single frontmatter key `source:
   * plugin:<pluginKey>`; in memory a plugin agent installed before that key
   * existed gets it back from `installed.json` (see `discoveryStore.refresh`).
   */
  source?: { kind: 'plugin'; plugin: string };

  // ── Display-only fields (rendered by toolbox AgentsSection / chat welcome banner)
  //   All optional. User-defined agents can fill any subset; builtins ship full data.

  /** Per-locale display names. UI renders `displayNames[locale] ?? name`. Also
   *  used as `@mention` aliases — an en-US user can type `@product-manager` and
   *  it routes to the same agent as `@产品经理`. */
  displayNames?: Partial<Record<AgentLocale, string>>;
  /** Per-locale description overrides (falls back to `description`). */
  descriptions?: Partial<Record<AgentLocale, string>>;
  /** First-contact greeting shown in the conversation when this
   *  agent is the pending one. Default locale. */
  intro?: string;
  /** Per-locale intro overrides (falls back to `intro`). */
  intros?: Partial<Record<AgentLocale, string>>;
  /** What this agent is good at — 3-5 bullet items shown in toolbox detail. */
  expertise?: string[];
  expertiseI18n?: Partial<Record<AgentLocale, string[]>>;
  /** Suggested opening questions — clicking one starts a chat pre-filled with it. */
  samplePrompts?: string[];
  samplePromptsI18n?: Partial<Record<AgentLocale, string[]>>;
  /** Free-form category slug for grouping (no enforced taxonomy). */
  category?: string;
  /** Short tags shown as chips in toolbox list / agent selector. */
  tags?: string[];
  tagsI18n?: Partial<Record<AgentLocale, string[]>>;
}

export interface SubagentDefinition extends SubagentMetadata {
  systemPrompt: string;
  filePath: string;
}

// --- Web Search ---

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  source?: string;       // domain name
  publishedDate?: string;
}

export interface WebSearchResponse {
  query: string;
  results: SearchResult[];
}

// --- Settings ---

export interface AppSettings {
  provider: LLMProvider;
  model: string;
  apiKey: string;
  theme: 'dark' | 'light';
}
