import type { TeamDefinition } from '@abu/protocol';
import { agentRegistry } from '@/core/agent/registry';
import { redactFailureText } from '@/core/diagnostic/scrub';
import type { TeamRouteContext } from '@/core/team/leaderRoute';
import { ensureRoleId } from '@/core/team/roleIdentity';
import { useChatStore } from '@/stores/chatStore';
import { localIdForCloud, useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useDiscoveryStore } from '@/stores/discoveryStore';
import { freeTeamName, getVisibleTeamById, isReadOnlyTeam, useTeamStore } from '@/stores/teamStore';
import type { SubagentDefinition } from '@/types';
import { isConnectionLoss } from './bridge';
import type { CloudConnection } from './connection';
import { localConversationId } from './handoffStore';
import { teamsRead } from './teamSync';

/**
 * The team of a cloud conversation is the server's to say (`cloudTaskStore.settings`). The copies
 * here carry it, so the conversation shows its team as a local one does; a team this computer does
 * not have is read from the server.
 */

/** The team the server names for its conversation `cloudId`, as a copy made here carries it. */
export function serverTeamId(cloudId: string): string | undefined {
  return useCloudTaskStore.getState().settings[cloudId]?.team?.id;
}

function showTeam(localId: string, teamId: string | undefined): void {
  const { conversations, conversationIndex, setConversationTeamId } = useChatStore.getState();
  const copies = [conversationIndex[localId], conversations[localId]].filter(copy => copy !== undefined);
  if (copies.some(copy => !copy.readOnly || copy.importedFrom) || copies.every(copy => copy.teamId === teamId)) return;
  setConversationTeamId(localId, teamId);
}

export function followConversationTeams(connection: CloudConnection): () => void {
  let hello = connection.connectionClock()?.hello;
  /** The teams asked for on this connection. */
  const asked = new Set<string>();

  const readTeam = async (teamId: string) => {
    if (!hello?.capabilities?.includes('teams') || asked.has(teamId)) return;
    asked.add(teamId);
    await connection.on(connection.currentLine()).call('teams.get', { teamId }).then(({ team }) => {
      if (team) useCloudTaskStore.setState(state => ({ teams: { ...state.teams, [teamId]: team } }));
    }, (error: unknown) => {
      asked.delete(teamId);
      if (!isConnectionLoss(error)) console.error('[cloud] reading a team failed', redactFailureText(String(error)));
    });
  };

  const follow = () => {
    const { server } = connection.getSnapshot();
    if (!server) return;
    const { settings, links } = useCloudTaskStore.getState();
    for (const [cloudId, { team }] of Object.entries(settings)) {
      showTeam(localIdForCloud(links, cloudId, server.serverId) ?? localConversationId(cloudId, server.serverId), team?.id);
      if (team?.name && !getVisibleTeamById(team.id)) void readTeam(team.id);
    }
  };

  const stops = [
    useCloudTaskStore.subscribe((state, previous) => {
      if (state.settings !== previous.settings || state.links !== previous.links) follow();
    }),
    connection.subscribe(() => {
      const now = connection.connectionClock()?.hello;
      if (now === hello) return;
      hello = now;
      asked.clear();
      if (now) follow();
    }),
  ];
  return () => { for (const stop of stops) stop(); };
}

/**
 * Adds a team the server gave to the teams of this computer, with its experts found by name; gives
 * its id here, or undefined when its leader is not here. A plugin's or a shipped team becomes one
 * of the person's own, always under the same id.
 */
export async function addServedTeam(team: TeamDefinition): Promise<string | undefined> {
  const id = isReadOnlyTeam(team) ? `team-${team.id}` : team.id;
  await teamsRead();
  const here = [team.id, id].find(candidate => getVisibleTeamById(candidate));
  if (here) return here;
  const leader = agentRegistry.getAgent(team.leader);
  if (!leader) return undefined;
  const experts = [leader, ...team.members.map(name => agentRegistry.getAgent(name)).filter(agent => agent !== undefined)];
  const roleIds: string[] = [];
  let wrote = false;
  for (const expert of experts) {
    const identity = await ensureRoleId(expert);
    roleIds.push(identity.roleId);
    wrote ||= identity.wrote;
  }
  if (wrote) await useDiscoveryStore.getState().refresh();
  useTeamStore.getState().createTeam({
    id, name: freeTeamName(team.name.trim()), leaderRoleId: roleIds[0], memberRoleIds: roleIds,
    leaderNote: team.leaderNote, requirePlanApproval: team.requirePlanApproval, avatar: team.avatar,
  });
  if (team.lastPlan) useTeamStore.getState().updateTeam(id, { lastPlan: team.lastPlan });
  return id;
}

function expertHere(name: string): SubagentDefinition {
  return agentRegistry.getAgent(name) ?? { name, description: '', systemPrompt: '', filePath: '' };
}

/** A team the server gave, for display: an expert this computer does not have shows by its name. */
export function servedTeamContext(team: TeamDefinition): TeamRouteContext {
  return { teamId: team.id, teamName: team.name, leader: expertHere(team.leader), members: team.members.map(expertHere) };
}
