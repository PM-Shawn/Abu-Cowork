import { useMemo, useSyncExternalStore } from 'react';
import { subscribeTranscript, visibleTranscriptMessages } from '@/core/cloud/serverTranscript';
import { TOOL_NAMES } from '@/core/tools/toolNames';
import { format, useI18n } from '@/i18n';
import enUS from '@/i18n/locales/en-US';
import zhCN from '@/i18n/locales/zh-CN';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore, type CloudConversationState } from '@/stores/cloudTaskStore';
import type { Message, ToolCall } from '@/types';
import type { PlannedStep } from '@/types/execution';
import { getToolLabel, isMCPTool } from '@/utils/toolLabels';

// The server omits isExecuting. Only an unanswered call in the current turn can still be running.
function currentTool(messages: Message[], locale: string) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === 'user') break;
    if (message.role !== 'assistant') continue;
    const call = message.toolCalls?.slice().reverse().find(tool => !tool.hidden && tool.isExecuting !== false
      && tool.result === undefined && !tool.isError && tool.name !== TOOL_NAMES.REPORT_PLAN);
    if (!call || isMCPTool(call.name)) return;
    const { label } = getToolLabel(call.name, {}, locale);
    if (!label.includes(call.name)) return label;
    return;
  }
}

function reportedPlan(call: ToolCall): PlannedStep[] {
  if (call.name !== TOOL_NAMES.REPORT_PLAN || !call.result || call.isError || !Array.isArray(call.input.steps)) return [];
  // A rejection or timeout is also a normal tool result. Only the three accepted replies
  // in memoryTools publish a plan. The server and the viewer may use different languages.
  const result = call.result;
  const count = call.input.steps.length;
  const accepted = [zhCN, enUS].some(({ toolResult: { memory } }) =>
    result.startsWith(memory.planApproved) || result.startsWith(memory.planApprovedTeam)
    || result.startsWith(format(memory.planRecordedSteps, { count })));
  if (!accepted) return [];
  const steps: PlannedStep[] = [];
  for (const item of call.input.steps as unknown[]) {
    if (!item || typeof item !== 'object' || !('content' in item) || typeof item.content !== 'string' || !item.content.trim()) continue;
    const status = 'status' in item ? item.status : undefined;
    const owner = 'owner' in item && typeof item.owner === 'string' ? item.owner.trim().slice(0, 80) : undefined;
    steps.push({
      index: steps.length + 1, description: item.content, owner,
      status: status === 'completed' || status === 'in_progress' ? status : 'pending',
    });
  }
  return steps;
}

function latestPlan(messages: Message[]) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const { plannedSteps, toolCalls } = messages[i];
    if (plannedSteps?.length) return plannedSteps;
    if (!toolCalls || messages[i].role !== 'assistant') continue;
    for (let j = toolCalls.length - 1; j >= 0; j--) {
      const steps = reportedPlan(toolCalls[j]);
      if (steps.length) return steps;
    }
  }
  return [];
}

// The panel frame needs only the id. Updated messages belong to its progress section.
export function useVisibleCloudTranscriptId() {
  const id = useChatStore(state => state.activeConversationId);
  return useSyncExternalStore(subscribeTranscript, () => {
    const item = id && useCloudTaskStore.getState().conversations[id];
    return item && item.location === 'cloud' && visibleTranscriptMessages(item)?.length ? id : null;
  });
}

export function useCloudProgress(localId: string | null, item: CloudConversationState | undefined) {
  const { locale } = useI18n();
  const local = useChatStore(state => localId ? state.conversations[localId]?.messages : undefined);
  const remote = useSyncExternalStore(subscribeTranscript, () => item && visibleTranscriptMessages(item));
  const messages = local ?? remote;
  const running = item?.status === 'running';
  return useMemo(() => ({
    tool: running && messages ? currentTool(messages, locale) : undefined,
    plan: messages ? latestPlan(messages) : [],
  }), [messages, running, locale]);
}
