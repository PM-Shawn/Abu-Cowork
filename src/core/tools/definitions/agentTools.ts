import { isTeamRosterMember } from '../../team/leaderRoute';
import { admitDispatches, recordDispatchOutcome } from '../../team/teamRunBounds';
import { surfaceStoppedDispatch } from '../../team/stoppedDispatch';
import { findMissingExpectedFiles, parseExpectedFiles } from '../../team/expectedFiles';
import { createParentStepResolver } from '../../agent/delegateParentStep';
import {
  createDelegateProgressRecorder,
  DELEGATE_DRAIN_MAX_ATTEMPTS,
  DELEGATE_DRAIN_POLL_MS,
} from '../../agent/delegateProgressRecorder';
import { getExecutionPort } from '../../agent/ports/executionPort';
import { snapshotExecutionSteps } from '../../agent/executionSnapshot';
import type { ToolDefinition, Conversation, SubagentDefinition, SubagentStopReason } from '../../../types';
import { skillLoader } from '../../skill/loader';
import { createSkillTools, recordSkill } from './skillTools';
import { agentRegistry } from '../../agent/registry';
import { getCurrentLoopContext, getLoopContext, requestWorkspace } from '../../agent/permissionBridge';
import { resolveParentConversationSummary } from '../../agent/parentConversationSummary';
import { getSubagentRunInheritance, runSubagent } from '../../agent/subagentRunner';
import { materializeDelegatedUserTurn } from '../../subagent/delegatedUserTurnMaterializer';
import type { SubagentProgressEvent } from '../../agent/subagentLoop';
import { createSubagentController } from '../../agent/subagentAbort';
import { PRESET_AGENTS, buildPresetAgent } from '../../agent/presetAgent';
import { takeDispatchInstructionReport } from '../../agent/dispatchInstructionReport';
import { useChatStore } from '../../../stores/chatStore';
import { useSettingsStore } from '../../../stores/settingsStore';
import { getSystemInfoData } from '../helpers/toolHelpers';
import { TOOL_NAMES } from '../toolNames';
import { getI18n, format } from '../../../i18n';

export { createSaveItemTool, saveAgentTool } from './saveItemTool';

interface SkillHookCleanupEntry {
  cleanup: () => void;
  conversationId?: string;
  loopId?: string;
}

// Hook authority belongs to the run that activated it. Conversation-only
// ownership is insufficient because a force-finalized sidecar run may still
// unwind after a newer run for the same conversation has already started.
const skillHookCleanups = new Set<SkillHookCleanupEntry>();

function clearSkillHooksWhere(predicate: (entry: SkillHookCleanupEntry) => boolean): void {
  for (const entry of skillHookCleanups) {
    if (!predicate(entry)) continue;
    entry.cleanup();
    skillHookCleanups.delete(entry);
  }
}

/** Clear all active skill hooks (called on agent loop end) */
export function clearAllSkillHooks(): void {
  clearSkillHooksWhere(() => true);
}

/** Clear skill hooks for a specific conversation only */
export function clearSkillHooksByConversation(conversationId: string): void {
  clearSkillHooksWhere((entry) => entry.conversationId === conversationId);
}

/** Clear only hooks activated by one exact loop/run owner. */
export function clearSkillHooksByLoop(loopId: string): void {
  clearSkillHooksWhere((entry) => entry.loopId === loopId);
}

export const { useSkillTool, readSkillFileTool } = createSkillTools(toolExecContext => {
  const state = useChatStore.getState();
  const id = toolExecContext?.conversationId;
  const activeId = id && state.conversations[id] ? id : toolExecContext === undefined ? state.activeConversationId : undefined;
  const active = activeId ? [...state.conversations[activeId]?.activeSkills ?? []] : [];
  const { disabledSkills, toggleSkillEnabled } = useSettingsStore.getState();
  return {
    source: skillLoader, conversationId: activeId ?? undefined, disabledSkills, enable: toggleSkillEnabled,
    activate(skillName, context) {
      if (!activeId) return;
      useChatStore.setState((draft: { conversations: Record<string, Conversation> }) => {
        const conv = draft.conversations[activeId];
        if (conv) recordSkill(conv, skillName, context);
      });
    },
    async hooks(skill) {
      if (active.includes(skill.name)) return;
      const { activateSkillHooks } = await import('../../skill/skillHooks');
      const cleanup = activateSkillHooks(skill, toolExecContext);
      skillHookCleanups.add({
        cleanup,
        conversationId: activeId ?? undefined,
        loopId: toolExecContext?.loopId,
      });
    },
  };
});

/**
 * Trailing-edge window for persisting a delegated member's step snapshot.
 * Each persist rewrites the whole assistant message to disk
 * (`setExecutionStepsSnapshot`), so a burst of child tool events has to
 * collapse into one write — otherwise a long delegation costs O(n^2) I/O.
 */
export const DELEGATE_SNAPSHOT_COALESCE_MS = 250;
/** Re-exported with the window above so the tests advance the clock by the
 *  real drain budget rather than a number that can drift away from it. */
export { DELEGATE_DRAIN_POLL_MS, DELEGATE_DRAIN_MAX_ATTEMPTS };

/** How much of a member's reply is quoted back when its expected files are missing. */
const MISSING_FILES_REPLY_TAIL = 1500;

/** The reason shown to the user when the team task stops a member after repeated failures. */
function dispatchFailureReason(stopReason: SubagentStopReason, missingFiles: readonly string[]): string | undefined {
  if (missingFiles.length > 0) return format(getI18n().team.stoppedMissingFiles, { files: missingFiles.join(', ') });
  return stopReason === 'completed' ? undefined : getI18n().toolResult.agent.stopReasonLabel[stopReason];
}

export const delegateToAgentTool: ToolDefinition = {
  name: TOOL_NAMES.DELEGATE_TO_AGENT,
  description: 'Delegate a task to a single agent (synchronously waits for the result). Can specify agent_name (user-defined agent) or type (built-in role: research/writer/executor). When parallel processing of multiple independent sub-tasks is needed, use run_agent_batch instead (more reliable).',
  inputSchema: {
    type: 'object',
    properties: {
      agent_name: { type: 'string', description: 'User-defined agent name (mutually exclusive with type)' },
      type: { type: 'string', description: 'Built-in role with a fixed tool boundary: research (lookup-focused: file reads, search, web and general HTTP requests), writer (content authoring: read/write/edit files plus web search), executor (full toolset — includes browser, image and MCP tools, except nested delegation and user prompts). Mutually exclusive with agent_name', enum: ['research', 'writer', 'executor'] },
      task: { type: 'string', description: 'Task description to delegate' },
      context: { type: 'string', description: 'Additional context (optional)' },
      expected_files: { type: 'array', items: { type: 'string' }, description: 'Files this step must produce (absolute, or relative to the workspace). Checked after the agent finishes: a missing file fails the step.' },
    },
    required: ['task'],
  },
  execute: async (input, toolExecContext) => {
    const agentName = input.agent_name as string | undefined;
    const agentType = input.type as string | undefined;
    const task = input.task as string;
    const context = input.context as string | undefined;
    const expectedFiles = parseExpectedFiles(input.expected_files);

    // 1. Resolve agent: by name (user-defined) or by type (system preset)
    let agent: SubagentDefinition | undefined;

    // In-conversation team mode: only roster members may be dispatched (presets included).
    if (toolExecContext?.teamRoster && !isTeamRosterMember(toolExecContext.teamRoster, agentName)) {
      const t = getI18n().toolResult.agent;
      return format(t.errNotTeamMember, { agentName: agentName ?? (agentType ? `type:${agentType}` : getI18n().toolResult.valueNone), roster: toolExecContext.teamRoster.join(', ') });
    }
    // Hard bounds for the run (teamRunBounds.ts): refuse loudly so the leader
    // stops dispatching and reports instead of looping.
    // The team task spans the runs the confirmation strip starts, so approving
    // a retry does not reset these bounds (teamRunBounds.ts).
    const boundsKey = toolExecContext?.teamRoster && agentName && toolExecContext.loopId
      ? (toolExecContext.teamTaskId ?? toolExecContext.loopId) : undefined;
    if (boundsKey && agentName) {
      const admission = admitDispatches(boundsKey, [agentName]);
      if (!admission.ok) {
        surfaceStoppedDispatch(toolExecContext, admission);
        const t = getI18n().toolResult.agent;
        return admission.reason === 'run_cap'
          ? format(t.errDispatchCapReached, { max: admission.max })
          : format(t.errMemberBlocked, { agentName: admission.member, n: admission.failures });
      }
    }
    if (agentType && PRESET_AGENTS[agentType]) {
      // System preset role
      agent = buildPresetAgent(agentType);
    } else if (agentName) {
      // User-defined agent
      agent = agentRegistry.getAgent(agentName);
      if (!agent) {
        const available = agentRegistry.getAvailableAgents()
          .filter((a) => a.name !== 'abu')
          .map((a) => `${a.name} (${a.description})`)
          .join(', ');
        const presetList = Object.keys(PRESET_AGENTS).join(', ');
        const t = getI18n().toolResult.agent;
        return format(t.errAgentNotFound, { agentName, available: available || getI18n().toolResult.valueNone, presetList });
      }
    } else {
      return getI18n().toolResult.agent.errMustSpecifyAgent;
    }

    const effectiveAgentName = agent.name;

    // 3. Get parent loop context (prefer loopId from ToolExecutionContext for multi-agent support)
    const loopCtx = toolExecContext?.loopId
      ? getLoopContext(toolExecContext.loopId)
      : getCurrentLoopContext();
    const materializerLoopCtx = toolExecContext?.conversationId !== undefined
      && toolExecContext.loopId !== undefined
      ? getLoopContext(toolExecContext.loopId)
      : undefined;
    const ownerConversationId = toolExecContext?.conversationId ?? loopCtx?.conversationId;

    // 4. Set agent status indicator
    if (ownerConversationId) {
      useChatStore.getState().setAgentStatus(ownerConversationId, 'tool-calling', TOOL_NAMES.DELEGATE_TO_AGENT, effectiveAgentName);
    }

    // 5. Build onProgress callback for subagent visualization
    let onProgress: ((event: SubagentProgressEvent) => void) | undefined;
    let drainProgress: (() => Promise<void>) | undefined;
    let finalizeProgress: (() => void) | undefined;

    if (loopCtx?.eventRouter && typeof loopCtx.eventRouter.addChildStepToDelegate === 'function') {
      // Parent step resolved lazily, by this call's tool_use id — see
      // delegateParentStep.ts (eager lookup lost the member process when the
      // leader loop ran in the sidecar).
      const resolveParentStepId = createParentStepResolver(
        loopCtx,
        toolExecContext?.toolCallId,
        toolExecContext?.executionStepId,
      );
      let snapshotTimer: ReturnType<typeof setTimeout> | undefined;
      let snapshotDirty = false;

      // The live panel reads the in-memory execution, so child steps are
      // applied the moment they arrive; only the persist is coalesced.
      const persistSnapshot = (): void => {
        if (!snapshotDirty) return;
        const execution = getExecutionPort().getExecutionByLoopId(loopCtx.loopId);
        if (!execution) return; // stays dirty — a later flush can still write it
        snapshotDirty = false;
        useChatStore.getState().setExecutionStepsSnapshot(
          loopCtx.conversationId,
          loopCtx.loopId,
          snapshotExecutionSteps(execution.steps),
        );
      };

      const flushSnapshot = (): void => {
        if (snapshotTimer !== undefined) {
          clearTimeout(snapshotTimer);
          snapshotTimer = undefined;
        }
        persistSnapshot();
      };

      const scheduleSnapshot = (): void => {
        snapshotDirty = true;
        // One timer per window, deliberately NOT reset by later events: a
        // steady stream of child events must still reach disk on time rather
        // than starve behind an ever-postponed debounce.
        if (snapshotTimer !== undefined) return;
        snapshotTimer = setTimeout(() => {
          snapshotTimer = undefined;
          persistSnapshot();
        }, DELEGATE_SNAPSHOT_COALESCE_MS);
      };

      const recorder = createDelegateProgressRecorder({
        loopCtx,
        resolveParentStepId,
        onChildStepChange: scheduleSnapshot,
        // Last word on this delegation's progress: write the final snapshot.
        // Runs on both exits (drained result and the catch path) so no timer
        // outlives the call and the member's last child step reaches disk.
        onSettle: flushSnapshot,
        logLabel: 'delegate_to_agent',
      });
      finalizeProgress = recorder.settle;
      // A sidecar delegate can finish its member run before the shell has
      // applied the parent's addStep frame. Keep the delegate result behind a
      // short bounded drain so the caller never observes "completed" while
      // the member's child steps are still waiting in the recorder's queue.
      drainProgress = recorder.drain;
      onProgress = recorder.record;
    }

    // 6. Extract parent conversation summary for context injection
    const parentConversationSummary = resolveParentConversationSummary(toolExecContext);

    // 7. Create per-subagent AbortController (linked to parent)
    const dispatchKey = toolExecContext?.toolCallId ? `${toolExecContext.toolCallId}:0` : undefined;
    const { signal: subagentSignal, cleanup: subagentCleanup } = createSubagentController(
      effectiveAgentName,
      loopCtx?.signal,
      dispatchKey,
    );

    // 8. Sync mode: blocking await
    let outcomeRecorded = false;
    try {
      // A model tool call may describe its task, but it never chooses the
      // source message. The active shell loop owns both ids. Refuse to
      // delegate when the tool context cannot be proved to refer to it.
      if (!materializerLoopCtx
        || toolExecContext?.conversationId !== materializerLoopCtx.conversationId
        || toolExecContext.loopId !== materializerLoopCtx.loopId) {
        throw new Error('Cannot delegate user turn: missing or mismatched trusted loop context');
      }
      const delegatedUserTurn = await materializeDelegatedUserTurn({
        conversationId: materializerLoopCtx.conversationId,
        loopId: materializerLoopCtx.loopId,
        signal: subagentSignal,
      });
      const result = await runSubagent({
        agent,
        task,
        context,
        parentConversationSummary,
        delegatedUserTurn,
        parentLoopId: delegatedUserTurn.origin.loopId,
        parentConversationId: delegatedUserTurn.origin.conversationId,
        parentUserMessageId: delegatedUserTurn.origin.messageId,
        signal: subagentSignal,
        commandConfirmCallback: loopCtx?.commandConfirmCallback,
        filePermissionCallback: loopCtx?.filePermissionCallback,
        allowedTools: loopCtx?.allowedTools,
        blockedTools: loopCtx?.blockedTools,
        imContext: loopCtx?.imContext,
        persistParentToolImages: true,
        ...(dispatchKey ? { dispatchKey } : {}),
        ...getSubagentRunInheritance(loopCtx, toolExecContext?.authorizationScopeId, toolExecContext?.workspacePath),
        onProgress,
      });
      await drainProgress?.();

      // Clear this agent from tracking and cleanup
      subagentCleanup();
      if (ownerConversationId) {
        useChatStore.getState().removeActiveAgent(ownerConversationId, effectiveAgentName);
      }
      // Define-done check: declared artifacts must exist, whatever the text says.
      const missingFiles = expectedFiles.length > 0
        ? await findMissingExpectedFiles(expectedFiles, toolExecContext?.workspacePath)
        : [];
      toolExecContext?.reportMetadata?.({ subagentStopReason: missingFiles.length > 0 ? 'error' : result.stopReason });
      if (boundsKey && agentName) {
        recordDispatchOutcome(boundsKey, agentName, result.stopReason === 'completed' && missingFiles.length === 0,
          dispatchFailureReason(result.stopReason, missingFiles));
        outcomeRecorded = true;
      }
      if (missingFiles.length > 0) {
        // The member's full reply is already in its own steps; the leader needs
        // what is missing and how the reply ended, not all of it again.
        throw new Error(format(getI18n().toolResult.agent.errExpectedFilesMissing, {
          agentName: effectiveAgentName,
          files: missingFiles.join(', '),
          text: result.text.length > MISSING_FILES_REPLY_TAIL
            ? `…${result.text.slice(-MISSING_FILES_REPLY_TAIL)}`
            : result.text,
        }));
      }
      let text = result.text;
      // The stop reason must survive the hand-off in the BODY, not only in
      // `reportMetadata`: OpenAI-compatible providers carry no `is_error`
      // channel, so a metadata-only signal reaches Claude and nobody else —
      // and the leader then reads a truncated answer as a finished one.
      if (result.stopReason !== 'completed') {
        const labels = getI18n().toolResult.agent.stopReasonLabel;
        text += `\n\n${format(getI18n().toolResult.agent.delegateStoppedNote, { reason: labels[result.stopReason] })}`;
      }
      // No tool call at all = nothing the member could have checked; flag it for the leader.
      if (result.toolCallCount === 0 && toolExecContext?.teamRoster) {
        text += `\n\n${getI18n().toolResult.agent.delegateNoToolCallsNote}`;
      }
      // The user spoke to this member mid-run: say so structurally, with the
      // verbatim instructions, so the leader treats them as the user's.
      const instructionReport = takeDispatchInstructionReport(dispatchKey, effectiveAgentName);
      if (instructionReport) text += `\n\n${instructionReport}`;
      return text;
    } catch (err) {
      subagentCleanup();
      // The run never reached drainProgress — settle the member's progress
      // here so the coalesced snapshot is written and no timer is left armed.
      finalizeProgress?.();
      if (boundsKey && agentName && !outcomeRecorded) {
        recordDispatchOutcome(boundsKey, agentName, false, err instanceof Error ? err.message : String(err));
      }
      if (ownerConversationId) {
        useChatStore.getState().removeActiveAgent(ownerConversationId, effectiveAgentName);
      }
      const instructionReport = takeDispatchInstructionReport(dispatchKey, effectiveAgentName);
      if (instructionReport) {
        const error = new Error(`${err instanceof Error ? err.message : String(err)}\n\n${instructionReport}`, { cause: err });
        if (err instanceof Error) error.name = err.name;
        throw error;
      }
      throw err;
    }
  },
  // true (not the fail-closed default): before toolExecutor.ts's scheduler
  // consumed isConcurrencySafe, EVERY multi-call batch ran fully in parallel
  // unconditionally — so a turn that fanned out several delegate_to_agent
  // calls to independent sub-agents already ran them concurrently. Each call
  // spawns its OWN subagent run with its own AbortController/conversation
  // context (createSubagentController above) — concurrent calls don't share
  // mutable state the way write_file/run_command do, so there's no new
  // correctness risk. Leaving this at the fail-closed default would silently
  // serialize multi-agent fan-out, a flagship-path product behavior change
  // this batch never intended to make.
  isConcurrencySafe: true,
};

// Mapping from user-friendly folder hints to system info keys
const FOLDER_HINT_MAP: Record<string, string> = {
  '下载': 'downloads', '下载文件夹': 'downloads', 'downloads': 'downloads',
  '桌面': 'desktop', 'desktop': 'desktop',
  '文档': 'documents', '文档文件夹': 'documents', 'documents': 'documents',
  '主目录': 'home', 'home': 'home',
};

export const requestWorkspaceTool: ToolDefinition = {
  name: TOOL_NAMES.REQUEST_WORKSPACE,
  description: 'Ask the user to select a workspace folder. Call this tool to let the user choose a working directory when their request involves file operations but no workspace is set.',
  inputSchema: {
    type: 'object',
    properties: {
      reason: {
        type: 'string',
        description: 'Explain to the user why a workspace selection is needed, e.g. "You want to organize files and need to select a working directory first"',
      },
      folder_hint: {
        type: 'string',
        description: 'Folder name mentioned by the user, e.g. "Downloads"/"下载", "Desktop"/"桌面", "Documents"/"文档". The tool will automatically resolve it to a full path.',
      },
    },
    required: ['reason'],
  },
  execute: async (input) => {
    const reason = input.reason as string;
    const ctx = getCurrentLoopContext();
    const convId = ctx?.conversationId ?? '';

    // Resolve folder_hint to a full system path
    const hint = (input.folder_hint as string || '').toLowerCase();
    const key = FOLDER_HINT_MAP[hint];
    let suggestedPath: string | undefined;
    if (key) {
      try {
        const sysInfo = await getSystemInfoData();
        suggestedPath = sysInfo[key];
      } catch {
        // Ignore — will open generic folder picker
      }
    }

    const result = await requestWorkspace(reason, convId, suggestedPath);
    const t = getI18n().toolResult.agent;
    if (result) {
      return format(t.workspaceSelected, { result });
    }
    return t.workspaceCancelled;
  },
  isConcurrencySafe: false,
};
