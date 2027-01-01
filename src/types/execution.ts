// ============================================================
// ABU — Task Execution Type Definitions
// ============================================================

import type { TokenUsage, ToolResultOutputRef } from './index';
import type { DetailBlockLabelKey } from '@/utils/toolLabels';

// --- Step Types ---

export type StepType =
  | 'thinking'
  | 'tool'
  | 'skill'
  | 'file-read'
  | 'file-write'
  | 'file-create'
  | 'command'
  | 'search'
  | 'mcp'
  | 'delegate';

export type StepStatus = 'pending' | 'running' | 'completed' | 'error';

export type StepSource = 'agent' | 'skill' | 'mcp';

// --- Detail Block Types ---

export type DetailBlockType =
  | 'script'   // Command/code
  | 'result'   // Plain text result
  | 'error'    // Error message
  | 'info'     // Meta information
  | 'preview'  // File preview
  | 'list'     // Clickable list (e.g., search results)
  | 'json'     // Structured JSON
  | 'diff'     // File diff
  | 'table'    // Table data
  | 'image';   // Image content (base64)

/**
 * List item for 'list' type DetailBlock
 */
export interface ListItem {
  title: string;
  url?: string;
  description?: string;
  icon?: string;
}

/**
 * Table data for 'table' type DetailBlock
 */
export interface TableData {
  headers: string[];
  rows: string[][];
}

/**
 * Detail Block - Collapsible content area
 */
export interface DetailBlock {
  id: string;
  stepId: string;

  // Type and label
  type: DetailBlockType;
  /**
   * Fallback display label. Prefer `labelKey` for localized headers — this is
   * kept for non-React consumers and blocks without a semantic label key.
   */
  label: string;
  /**
   * Language-neutral key for the collapsible header. When present, the header
   * is localized at render time (see DetailBlockView) so it follows the current
   * UI locale instead of the language baked in at creation.
   */
  labelKey?: DetailBlockLabelKey;

  // Content
  content: string;
  language?: string;  // bash, json, typescript, etc.

  // Extended fields for list type
  parsedItems?: ListItem[];

  // Extended fields for table type
  tableData?: TableData;

  // Extended fields for image type
  imageData?: {
    mediaType: string;
    base64?: string;
    outputRef?: ToolResultOutputRef;
  };

  // Long content handling
  isTruncated: boolean;
  fullContentLength?: number;

  // UI state (persisted)
  isExpanded: boolean;
}

// --- Execution Step ---

/**
 * Execution Step - Complete information for a tool call
 */
export interface ExecutionStep {
  id: string;
  executionId: string;
  /** The assistant message displaying a step before the saved tool call arrives. */
  messageId?: string;

  /**
   * The LLM tool_use id this step was created for, when the step is backed by a
   * real tool call. Lets persisted snapshots re-associate with the matching
   * `Message.toolCalls[]` entry (whose `resultContent` still holds the full
   * image payload) after the live execution is evicted. Absent for synthetic
   * steps that have no tool_use id (e.g. @agent direct delegation).
   */
  toolCallId?: string;

  // Display info
  type: StepType;
  label: string;
  detail?: string;

  // Status
  status: StepStatus;

  // Tool call details
  toolName: string;
  toolInput: Record<string, unknown>;
  toolResult?: string;
  errorMessage?: string;

  // Source tracking
  source: StepSource;
  skillName?: string;  // When source is 'skill'
  mcpServer?: string;  // When source is 'mcp'

  // Detail blocks (for UI expansion)
  detailBlocks: DetailBlock[];

  // Delegate (subagent) support
  agentName?: string;         // When type is 'delegate'
  childSteps?: ExecutionStep[];  // Nested steps from subagent
  /**
   * Set on a child step recorded under a run_agent_batch step: which batch
   * task (member) produced it. Lets the member tab replay the persisted
   * process after the live batch store is gone (in-conversation team).
   */
  batchTask?: BatchTaskRef;

  // Timing
  startTime?: number;
  endTime?: number;
  duration?: number;
}

// --- Task Execution ---

export type ExecutionStatus = 'running' | 'completed' | 'error' | 'cancelled' | 'stoppedForHandoff';

/**
 * Planned Step - AI-generated execution plan item
 */
export interface PlannedStep {
  index: number;
  description: string;
  status: 'pending' | 'in_progress' | 'completed';
  /** Who does this step — a team member's exact agent name (in-conversation team). Optional for ordinary plans. */
  owner?: string;
}

/**
 * Task Execution - Complete state for one Agent Loop
 */
export interface TaskExecution {
  id: string;
  conversationId: string;
  loopId: string;

  // Lifecycle
  status: ExecutionStatus;
  startTime: number;
  endTime?: number;

  // AI-generated execution plan
  plannedSteps: PlannedStep[];
  planParsed: boolean;

  // Steps list
  steps: ExecutionStep[];

  // Metadata
  thinking?: string;
  thinkingDuration?: number;
  usage?: TokenUsage;

  // For future nested executions (Subagent support)
  parentExecutionId?: string;
}

// --- Agent Events ---

/**
 * Unified Agent Event types for event routing
 */
export type AgentEvent =
  | { type: 'execution-start'; loopId: string; conversationId: string }
  | { type: 'thinking-start'; loopId: string }
  | { type: 'thinking-delta'; loopId: string; content: string }
  | { type: 'thinking-end'; loopId: string; duration: number }
  | { type: 'step-start'; loopId: string; step: StepStartPayload }
  | { type: 'step-progress'; loopId: string; stepId: string; progress: number }
  | {
    type: 'step-end'; loopId: string; stepId: string; result: string; resultContent?: import('./index').ToolResultContent[];
    /** The tool stated that its result is a success (`resultIsError: false`); the result text is then never read as an error. */
    reportedSuccess?: true;
  }
  | {
    type: 'step-error'; loopId: string; stepId: string; error: string;
    /** The tool stated this failure (`resultIsError: true`) or a browser call broke off: the model reads it as the tool's error. */
    reportedFailure?: true;
  }
  | { type: 'text-delta'; loopId: string; content: string }
  | { type: 'usage'; loopId: string; usage: TokenUsage }
  | { type: 'done'; loopId: string; reason: string }
  | { type: 'error'; loopId: string; error: string };

/**
 * Payload for step-start event
 */
export interface StepStartPayload {
  toolName: string;
  toolInput: Record<string, unknown>;
  /** LLM tool_use id, when this step is backed by a real tool call. */
  toolCallId?: string;
  source?: StepSource;
  skillName?: string;
  mcpServer?: string;
  /** Child of a run_agent_batch step: the batch task (member) that produced it. */
  batchTask?: BatchTaskRef;
}

/** Which task of a run_agent_batch call a child step belongs to. */
export interface BatchTaskRef {
  index: number;
  label: string;
  /** Exact agent name that ran the task (team member); absent for preset types. */
  agent?: string;
}

// --- Execution Step Snapshot (for persistence on Message) ---

/** Compact snapshot of ExecutionStep for persistence on Message.
 *  Omits large fields (toolInput, toolResult) to keep payload small. */
export interface ExecutionStepSnapshot {
  id: string;
  /**
   * LLM tool_use id of the originating tool call. Kept (it is tiny) so the
   * renderer can look the heavy payload — e.g. an image block's base64 — back up
   * from `Message.toolCalls[].resultContent` instead of duplicating it here.
   */
  toolCallId?: string;
  type: StepType;
  label: string;
  status: 'completed' | 'error';
  toolName: string;
  duration?: number;
  completionMessage?: string;
  /** A command step's plain-language purpose (the only part of its input a reopened step needs for its title). */
  purpose?: string;
  /** A command step that ran in the background (its title says so). */
  background?: boolean;
  // Delegate support
  agentName?: string;
  childSteps?: ExecutionStepSnapshot[];
  batchTask?: BatchTaskRef;
  // Detail block stubs (with truncated content for post-eviction display)
  detailBlocks?: {
    id: string;
    title: string;
    /** Language-neutral header key of the block, so a restored header follows the UI locale. */
    labelKey?: DetailBlockLabelKey;
    type: DetailBlockType;
    content?: string;
    /** Length of the whole content, present when `content` holds only its beginning. */
    fullContentLength?: number;
  }[];
}

// --- Tool Call Context (for LLM history) ---

/**
 * Simplified tool call info for LLM context building
 */
export interface ToolCallContext {
  /** LLM tool_use id for matching the request-order UI call to this completion-order context call. */
  id?: string;
  name: string;
  input: Record<string, unknown>;
  result: string;
  /** The step failed: the model reads the result as the tool's error. */
  isError?: boolean;
}
