import { useMemo } from 'react';
import { useChatStore } from '@/stores/chatStore';
import { useVisibleTeams } from '@/core/team/useVisibleTeams';
import { useTaskExecutionStore } from '@/stores/taskExecutionStore';
import { useBatchProgressStore } from '@/stores/batchProgressStore';
import { useDiscoveryStore } from '@/stores/discoveryStore';
import { usePluginStore } from '@/stores/pluginStore';
import { resolveTeamRouteContext } from '@/core/team/teamRouteResolver';
import type { TeamRouteContext } from '@/core/team/leaderRoute';
import { servedTeamContext } from '@/core/cloud/conversationTeams';
import { isCloudTurnActive } from '@/hooks/useCloudRun';
import { useCloudConversationId } from '@/hooks/useConversationMove';
import { useServedTeam } from '@/hooks/useServedTeam';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { collectMemberDispatches, summarizeByMember, type MemberDispatch, type MemberSummary } from './teamDispatches';

/** The leader's or a member's definition by name; a bare stand-in when the roster changed. */
export function memberDefByName(team: TeamRouteContext, name: string): { name: string; description: string; avatar?: string; filePath?: string } {
  return (name === team.leader.name ? team.leader : team.members.find((m) => m.name === name)) ?? { name, description: '' };
}

/** Team pinned to a conversation, re-resolved when the team store changes. */
export function useConversationTeam(conversationId: string): TeamRouteContext | null {
  const teamId = useChatStore((s) => s.conversations[conversationId]?.teamId);
  const teams = useVisibleTeams();
  // Roles resolve through the agent registry, which fills in asynchronously
  // after launch/reopen; without this dependency a reopened team conversation
  // stayed at "队员 · 0" (retest G1, 2026-09-07).
  const agents = useDiscoveryStore((s) => s.agents);
  // Until the first successful installed.json read the registry hides every
  // file-backed agent (activationPolicy fails closed), and at launch discovery
  // publishes BEFORE that read — so readiness must be a dependency too, or a
  // restored team conversation keeps its user experts listed as unavailable.
  const pluginRecordsReady = usePluginStore((s) => s.activationReady);
  const served = useServedTeam(conversationId);
  // `teams` / `agents` / `pluginRecordsReady` are the reactive dependencies; resolveTeamRouteContext reads through the stores.
  return useMemo(() => resolveTeamRouteContext(teamId) ?? (served ? servedTeamContext(served) : null), [teamId, served, teams, agents, pluginRecordsReady]); // eslint-disable-line react-hooks/exhaustive-deps
}

/**
 * Every hand-off of a conversation (live executions first, then the message
 * snapshots) plus the per-member summary — computed once and shared by the
 * member bar and the team tab.
 */
export function useTeamDispatches(conversationId: string): { team: TeamRouteContext | null; dispatches: MemberDispatch[]; members: MemberSummary[] } {
  const team = useConversationTeam(conversationId);
  const messages = useChatStore((s) => s.conversations[conversationId]?.messages);
  const readOnly = useChatStore((s) => s.conversations[conversationId]?.readOnly);
  const executions = useTaskExecutionStore((s) => s.executions);
  const batches = useBatchProgressStore((s) => s.batches);
  const cloudId = useCloudConversationId(conversationId);
  const runId = useCloudTaskStore((s) => (cloudId ? s.conversations[cloudId]?.runId : undefined));
  const status = useCloudTaskStore((s) => (cloudId ? s.conversations[cloudId]?.status : undefined));
  const dispatches = useMemo(() => {
    if (!team) return [];
    const entries = collectMemberDispatches({ conversationId, executions: Object.values(executions), messages: messages ?? [], batches: Object.values(batches),
      ...(status && { cloudTurnActive: (loopId: string) => isCloudTurnActive({ runId, status }, loopId) }) });
    // Only local hand-offs accept instructions from this desktop.
    return readOnly ? entries.map(entry => ({ ...entry, live: false })) : entries;
  }, [team, conversationId, executions, messages, batches, readOnly, runId, status]);
  const members = useMemo(() => summarizeByMember(team?.members.map((m) => m.name) ?? [], dispatches), [team, dispatches]);
  return { team, dispatches, members };
}
