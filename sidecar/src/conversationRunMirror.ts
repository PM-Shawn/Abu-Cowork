/**
 * Per-run conversation read-mirror — P1-3B-3A item 3. A local, in-memory
 * `ConversationReader` implementation, seeded from the full conversation
 * snapshot the shell includes in `agent.run` params, kept coherent for the
 * DURATION OF THE RUN by write-through application of the SAME writes the
 * run's `ChatDelta` sends out as `agent.delta` frames (`onLocalApply`, see
 * `portFrameSenders.ts`'s `createFrameChatDelta`), plus scalar patches
 * pushed in by the shell (`state.convPatch` — workspacePath/title/
 * activeSkills/model changing mid-run, e.g. via `bindWorkspaceFromWrite`).
 *
 * Message mutations apply synchronously in frame order. Completion, stop
 * state and execution snapshots share their message rules with the desktop.
 * View-only state remains in the receiving client. A persistence receiver
 * uses its own cloned seed and cloned frames so it owns its message objects.
 * `pendingProposalSignal` is read once, at run start, from the seed
 * (`takePendingProposalNote`); the signal this run stores at its end is for
 * the next run.
 */
import type { ChatDelta } from '@/core/agent/ports/chatDelta';
import type { ConversationReader } from '@/core/agent/ports/conversationReader';
import {
  batchSummaryHasNonSuccess,
  mergeBatchTerminalSummaries,
  normalizeBatchTerminalSummary,
} from '@/core/agent/batchTerminalSummary';
import type { Conversation, Message, AgentStatus, ToolCall } from '@/types';
import type { ConversationMeta } from '@/core/session/conversationStorage';
import type { ActiveSkillInfo } from '@/core/skill/activeSkillInstructions';
import { appendBoundedSubagentToolCall } from '@/core/session/durableToolResultContent';
import { sanitizeGoalState, type GoalState } from '@/core/goal/goalTypes';
import { completeMessageStreaming, keepExistingChildSteps, stopMessageStreaming } from '@/core/session/messageLifecycle';
import { getI18n } from '@/i18n';

export interface ConversationRunMirrorSeed {
  conversation: Conversation;
  indexEntry?: ConversationMeta;
  /** The conversation's active skills as the shell resolved them at run start. Absent = none active. */
  activeSkillInfo?: ActiveSkillInfo[];
}

export interface ConversationPatch {
  workspacePath?: string | null;
  title?: string;
  activeSkills?: string[];
  activeSkillArgs?: Conversation['activeSkillArgs'];
  /** Travels with every `activeSkills` change: the same names, shell-resolved. */
  activeSkillInfo?: ActiveSkillInfo[];
  model?: { providerId: string; modelId: string };
  /** Goal mode state; `null` = the goal was cleared. */
  goal?: GoalState | null;
}

export interface ConversationRunMirror {
  reader: ConversationReader;
  /** Write-through apply — wire as `createFrameChatDelta(push, applyChatDeltaWrite)`'s `onLocalApply`. */
  applyChatDeltaWrite(method: string, args: unknown[]): void;
  /** Apply a `state.convPatch` notification's scalar-field patch. */
  applyConvPatch(patch: ConversationPatch): void;
  /** Live workspacePath read for the per-run `WorkspaceReader` — always reflects the latest conv-patch/write. */
  getWorkspacePathSnapshot(): string | null;
}

function toolCallHasNonSuccessMetadata(tc: ToolCall): boolean {
  return tc.subagentStopReason !== undefined && tc.subagentStopReason !== 'completed'
    || batchSummaryHasNonSuccess(tc.batchTerminalSummary);
}

export function createConversationRunMirror(
  conversationId: string,
  seed: ConversationRunMirrorSeed,
): ConversationRunMirror {
  const conversation: Conversation = seed.conversation;
  let indexEntry: ConversationMeta | undefined = seed.indexEntry;
  let thinkingStartTime: number | null = null;
  let activeSkillInfo: ActiveSkillInfo[] = seed.activeSkillInfo ?? [];

  const reader: ConversationReader = {
    getActiveSkills: (convId) => (convId === conversationId ? activeSkillInfo : []),
    getConversation: (convId) => (convId === conversationId ? conversation : undefined),
    getIndexEntry: (convId) => (convId === conversationId ? indexEntry : undefined),
    getThinkingStartTime: (convId) => (convId === conversationId ? thinkingStartTime : null),
  };

  function findTarget(msgId: string | undefined): Message | undefined {
    if (!conversation.messages.length) return undefined;
    if (msgId !== undefined) return conversation.messages.find((m) => m.id === msgId);
    return conversation.messages[conversation.messages.length - 1];
  }

  function applyChatDeltaWrite(method: string, args: unknown[]): void {
    switch (method as keyof ChatDelta) {
      case 'addMessage': {
        const [, message] = args as [string, Message];
        if (message.role === 'assistant' && message.fileCards === undefined) message.fileCards = 'declared';
        conversation.messages.push(message);
        conversation.updatedAt = Date.now();
        if (indexEntry) {
          indexEntry = { ...indexEntry, messageCount: conversation.messages.length, updatedAt: conversation.updatedAt };
        }
        break;
      }
      case 'appendText': {
        const [, token, msgId] = args as [string, string, string | undefined];
        const target = findTarget(msgId);
        if (target && typeof target.content === 'string') {
          target.content += token;
        } else if (target && Array.isArray(target.content)) {
          const last = target.content[target.content.length - 1];
          if (last && last.type === 'text') last.text += token;
        }
        break;
      }
      case 'setLastMessageContent': {
        const [, content, msgId] = args as [string, string, string | undefined];
        const target = findTarget(msgId);
        if (target) target.content = content;
        break;
      }
      case 'appendThinking': {
        // REPLACE, not append: `thinking` is already the full accumulated
        // text for the call (mirrors chatStore's updateMessageThinking's
        // documented REPLACE semantics). Concatenating duplicated the whole
        // thinking over and over — same root cause as the coalescer's
        // MERGEABLE bug fixed in portFrameCoalescer.ts.
        const [, thinking, msgId] = args as [string, string, string | undefined];
        const target = findTarget(msgId);
        if (target) target.thinking = thinking;
        break;
      }
      case 'setThinkingDuration': {
        const [, duration, msgId] = args as [string, number, string | undefined];
        const target = findTarget(msgId);
        if (target) target.thinkingDuration = duration;
        break;
      }
      case 'setThinkingSignature': {
        const [, signature, msgId] = args as [string, string, string | undefined];
        const target = findTarget(msgId);
        if (target) target.thinkingSignature = signature;
        break;
      }
      case 'appendRedactedThinking': {
        const [, data, msgId] = args as [string, string, string | undefined];
        const target = findTarget(msgId);
        if (target) target.redactedThinking = [...(target.redactedThinking ?? []), data];
        break;
      }
      case 'finishStreaming': {
        const [, msgId] = args as [string, string | undefined];
        const target = findTarget(msgId);
        if (target) completeMessageStreaming(target);
        break;
      }
      case 'cancelStreaming': {
        stopMessageStreaming(conversation.messages, thinkingStartTime, Date.now(), getI18n().task.cancelled);
        thinkingStartTime = null;
        break;
      }
      case 'setExecutionStepsSnapshot': {
        const [, loopId, steps] = args as Parameters<ChatDelta['setExecutionStepsSnapshot']>;
        const target = conversation.messages.findLast(message => message.role === 'assistant' && message.loopId === loopId);
        if (target) target.executionSteps = keepExistingChildSteps(target.executionSteps, steps);
        break;
      }
      case 'setPlannedStepsSnapshot': {
        const [, loopId, steps] = args as Parameters<ChatDelta['setPlannedStepsSnapshot']>;
        const target = conversation.messages.findLast(message => message.role === 'assistant' && message.loopId === loopId);
        if (target) target.plannedSteps = steps;
        break;
      }
      case 'deactivateSkills': {
        conversation.activeSkills = [];
        activeSkillInfo = [];
        break;
      }
      case 'setMessageStreamingFlag': {
        const [, messageId, streaming] = args as [string, string, boolean];
        const msg = conversation.messages.find((m) => m.id === messageId);
        if (msg) msg.isStreaming = streaming;
        break;
      }
      case 'setMessageToolCalls': {
        const [, messageId, toolCalls] = args as [string, string, Message['toolCalls']];
        const msg = conversation.messages.find((m) => m.id === messageId);
        if (msg) {
          msg.toolCalls = toolCalls;
          msg.isStreaming = false;
        }
        break;
      }
      case 'updateToolCall': {
        const [, messageId, toolCallId, result, resultContent, isError, hideScreenshot, metadata] = args as [
          string, string, string, string,
          ToolCall['resultContent'],
          boolean | undefined, boolean | undefined,
          import('@/types').ToolExecutionMetadata | undefined,
        ];
        const msg = conversation.messages.find((m) => m.id === messageId);
        const tc = msg?.toolCalls?.find((t) => t.id === toolCallId);
        if (tc) {
          tc.result = result;
          if (resultContent) tc.resultContent = resultContent;
          if (isError) tc.isError = true;
          // A success the tool stated is kept as one: the text of its result may begin with "Error:".
          else if (metadata?.resultIsError === false) tc.isError = false;
          if (hideScreenshot != null) tc.hideScreenshot = hideScreenshot;
          if (metadata?.computerStep) tc.computerStep = metadata.computerStep;
          if (metadata?.fileChange) tc.fileChange = metadata.fileChange;
          if (metadata?.backgroundCommand) tc.backgroundCommand = metadata.backgroundCommand;
          if (metadata?.commandOutcome) tc.commandOutcome = metadata.commandOutcome;
          if (metadata?.fileReadOutcome) tc.fileReadOutcome = metadata.fileReadOutcome;
          if (metadata?.httpFetchOutcome) tc.httpFetchOutcome = metadata.httpFetchOutcome;
          if (metadata?.userConfirmed) tc.userConfirmed = true;
          if (metadata?.userQuestionAnswers) tc.userQuestionAnswers = metadata.userQuestionAnswers;
          if (tc.name === 'run_command' && metadata?.sandboxRecovery) {
            tc.sandboxRecovery = metadata.sandboxRecovery;
            tc.isError = true;
          }
          if (
            metadata?.subagentStopReason
            && !(tc.subagentStopReason !== undefined && tc.subagentStopReason !== 'completed' && metadata.subagentStopReason === 'completed')
          ) {
            tc.subagentStopReason = metadata.subagentStopReason;
            tc.isError = metadata.subagentStopReason !== 'completed' || batchSummaryHasNonSuccess(tc.batchTerminalSummary);
          }
          const incomingSummary = normalizeBatchTerminalSummary(metadata?.batchTerminalSummary, {
            conversationId,
            assistantMessageId: messageId,
            batchToolCallId: toolCallId,
          });
          if (incomingSummary) {
            tc.batchTerminalSummary = mergeBatchTerminalSummaries(tc.batchTerminalSummary, incomingSummary);
            if (batchSummaryHasNonSuccess(tc.batchTerminalSummary)) tc.isError = true;
            else if (!toolCallHasNonSuccessMetadata(tc)) tc.isError = false;
          }
          tc.isExecuting = false;
        }
        break;
      }
      case 'checkpointToolCallMetadata': {
        const [, messageId, toolCallId, metadata] = args as [
          string,
          string,
          string,
          import('@/types').ToolExecutionMetadata,
        ];
        const msg = conversation.messages.find((m) => m.id === messageId);
        const tc = msg?.toolCalls?.find((t) => t.id === toolCallId);
        if (!tc) break;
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
          conversationId,
          assistantMessageId: messageId,
          batchToolCallId: toolCallId,
        });
        if (incomingSummary) {
          tc.batchTerminalSummary = mergeBatchTerminalSummaries(tc.batchTerminalSummary, incomingSummary);
          if (batchSummaryHasNonSuccess(tc.batchTerminalSummary)) tc.isError = true;
          else if (!toolCallHasNonSuccessMetadata(tc)) tc.isError = false;
        }
        if (tc.name === 'run_command' && metadata.sandboxRecovery) {
          tc.sandboxRecovery = metadata.sandboxRecovery;
          tc.isError = true;
        }
        break;
      }
      case 'deleteMessagesFrom': {
        // Truncate semantics (plan stage 3): remove the given message AND
        // everything the mirror has placed after it — mirrors chatStore's
        // `deleteMessagesFrom`, the sole delete primitive.
        const [, messageId] = args as [string, string];
        const idx = conversation.messages.findIndex((m) => m.id === messageId);
        if (idx !== -1) {
          conversation.messages = conversation.messages.slice(0, idx);
          conversation.updatedAt = Date.now();
        }
        break;
      }
      case 'updateMessageUsage': {
        // The loop reads the turn's message back right after this write and
        // persists it via `replaceMessageById` — the row must carry `usage`.
        const [, usage, msgId] = args as [string, { inputTokens: number; outputTokens: number; promptTokens?: number }, string | undefined];
        const target = findTarget(msgId);
        if (target) {
          target.usage = {
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            ...(usage.promptTokens !== undefined ? { promptTokens: usage.promptTokens } : {}),
          };
        }
        break;
      }
      case 'appendToolCallContext': {
        const [, loopId, context] = args as [string, string, NonNullable<Message['toolCallsForContext']>[number]];
        for (let i = conversation.messages.length - 1; i >= 0; i--) {
          const msg = conversation.messages[i];
          if (msg.role === 'assistant' && msg.loopId === loopId) {
            if (!msg.toolCallsForContext) msg.toolCallsForContext = [];
            msg.toolCallsForContext.push(context);
            break;
          }
        }
        break;
      }
      case 'appendMessageToolCall': {
        // Subagent image persistence (hidden + fromSubagent entry) — mirrored
        // so a later ledger checkpoint of this message carries it too, instead
        // of clobbering the shell's applied copy. Same loopId scan + same
        // duplicate-id guard as chatStore's action.
        const [, loopId, toolCall] = args as [string, string, ToolCall];
        for (let i = conversation.messages.length - 1; i >= 0; i--) {
          const msg = conversation.messages[i];
          if (msg.role === 'assistant' && msg.loopId === loopId) {
            msg.toolCalls = appendBoundedSubagentToolCall(msg.toolCalls, toolCall).toolCalls;
            break;
          }
        }
        break;
      }
      case 'setConversationStatus': {
        const [, status] = args as [string, Conversation['status']];
        conversation.status = status;
        break;
      }
      case 'setConversationModel': {
        const [, model] = args as [string, Conversation['model']];
        conversation.model = model;
        if (indexEntry) indexEntry = { ...indexEntry, model };
        break;
      }
      case 'setAgentStatus': {
        const [convId, status] = args as [string, AgentStatus, string | undefined, string | undefined];
        if (convId !== conversationId) break;
        if (status === 'thinking') thinkingStartTime = Date.now();
        else if (status === 'idle') thinkingStartTime = null;
        break;
      }
      default:
        // See module doc — every other ChatDelta method doesn't feed any of
        // this mirror's read facts. No-op; the frame still ships to the shell.
        break;
    }
  }

  function applyConvPatch(patch: ConversationPatch): void {
    if (Object.prototype.hasOwnProperty.call(patch, 'workspacePath')) {
      conversation.workspacePath = patch.workspacePath;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'title') && patch.title !== undefined) {
      conversation.title = patch.title;
      if (indexEntry) indexEntry = { ...indexEntry, title: patch.title };
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'activeSkills')) {
      conversation.activeSkills = patch.activeSkills;
      if (patch.activeSkillArgs) conversation.activeSkillArgs = patch.activeSkillArgs;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'activeSkillInfo')) {
      activeSkillInfo = patch.activeSkillInfo ?? [];
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'model')) {
      conversation.model = patch.model;
      if (indexEntry) indexEntry = { ...indexEntry, model: patch.model };
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'goal')) {
      // Validate: the patch crosses a process boundary.
      const goal = sanitizeGoalState(patch.goal);
      if (goal) conversation.goal = goal;
      else delete conversation.goal;
    }
  }

  function getWorkspacePathSnapshot(): string | null {
    return conversation.workspacePath ?? null;
  }

  return { reader, applyChatDeltaWrite, applyConvPatch, getWorkspacePathSnapshot };
}
