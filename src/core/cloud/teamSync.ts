import { MAX_TEAM_MEMBERS, MAX_TEAM_NOTE_LENGTH, MAX_TEAMS, type TeamDefinition } from '@abu/protocol';
import { pluginActivationRecordsReady, pluginOwnerForAgent } from '@/core/plugin/activationPolicy';
import { ENTERPRISE_MARKET_NAME } from '@/core/plugin/enterpriseMarket';
import { parsePluginKey } from '@/core/plugin/paths';
import { parsePluginTeamId } from '@/core/team/pluginTeams';
import { pluginTeamsLoad } from '@/core/team/pluginTeamsSync';
import { boundedPlan } from '@/core/team/teamPlan';
import { expertsDiscovered, resolveTeamRouteContext } from '@/core/team/teamRouteResolver';
import type { TranslationDict } from '@/i18n/types';
import { useDiscoveryStore } from '@/stores/discoveryStore';
import { usePluginStore } from '@/stores/pluginStore';
import { getVisibleTeamById, getVisibleTeams, useTeamStore, type Team } from '@/stores/teamStore';
import type { SubagentDefinition } from '@/types';
import type { CloudConnection } from './connection';
import { startListSync } from './listSync';

/**
 * Sends the teams of this computer that cloud tasks can run with to its server. The experts go with
 * the library, so a team names them. Teams of an organization, and teams with one of its experts,
 * stay here.
 */

/** Why a team of this computer cannot work in the cloud. */
export type CloudTeamRefusal = 'missing' | 'organization' | 'leaderMissing' | 'serverTooOld';

const MAX_NAME_LENGTH = 500;

function ofOrganization(pluginKey: string | null | undefined): boolean {
  return !!pluginKey && parsePluginKey(pluginKey)?.marketplace === ENTERPRISE_MARKET_NAME;
}

function isOrganizationExpert(agent: SubagentDefinition): boolean {
  return !!agent.managed || ofOrganization(pluginOwnerForAgent(agent));
}

/** The team as the cloud works with it, or why it cannot. */
function cloudTeam(team: Team): TeamDefinition | 'organization' | 'leaderMissing' {
  if (team.managed || ofOrganization(parsePluginTeamId(team.id)?.pluginKey)) return 'organization';
  const context = resolveTeamRouteContext(team.id);
  if (!context) return 'leaderMissing';
  if ([context.leader, ...context.members].some(isOrganizationExpert)) return 'organization';
  const { leader, members, unresolvedMemberRoleIds = [] } = context;
  return {
    id: team.id,
    name: team.name.slice(0, MAX_NAME_LENGTH),
    ...(team.avatar && { avatar: team.avatar }),
    leader: leader.name,
    members: members.slice(0, MAX_TEAM_MEMBERS).map(member => member.name),
    missingMembers: Math.min(unresolvedMemberRoleIds.length, MAX_TEAM_MEMBERS),
    ...(team.leaderNote && { leaderNote: team.leaderNote.slice(0, MAX_TEAM_NOTE_LENGTH) }),
    requirePlanApproval: team.requirePlanApproval === true,
    ...(team.lastPlan?.steps.length && { lastPlan: boundedPlan(team.lastPlan) }),
  };
}

/** Resolves once this computer has read its experts and the teams of its plugins. */
export async function teamsRead(): Promise<void> {
  await Promise.all([expertsDiscovered(), pluginTeamsLoad()]);
}

/** Why the team `teamId` cannot work in the cloud of `connection`; undefined when it can. */
export function cloudTeamRefusal(connection: CloudConnection, teamId: string): CloudTeamRefusal | undefined {
  const team = getVisibleTeamById(teamId);
  if (!team) return 'missing';
  const found = cloudTeam(team);
  if (typeof found === 'string') return found;
  const hello = connection.connectionClock()?.hello;
  return hello && !hello.capabilities?.includes('teams') ? 'serverTooOld' : undefined;
}

export function cloudTeamRefusalText(t: TranslationDict, refusal: CloudTeamRefusal): string {
  switch (refusal) {
    case 'missing': return t.cloud.teamMissing;
    case 'organization': return t.cloud.teamOfOrganization;
    case 'leaderMissing': return t.cloud.teamLeaderMissing;
    case 'serverTooOld': return t.cloud.teamNeedsUpdate;
  }
}

const installed = new WeakSet<CloudConnection>();

function createSend(connection: CloudConnection): () => Promise<void> {
  /** What the server confirmed, on which connection. */
  let sent: { hello: object; list: string } | undefined;

  return async () => {
    if (!connection.connectionClock()?.hello.capabilities?.includes('teams') || !pluginActivationRecordsReady()) return;
    await teamsRead();
    const hello = connection.connectionClock()?.hello;
    if (!hello?.capabilities?.includes('teams')) return;
    const teams = getVisibleTeams().map(cloudTeam).filter(team => typeof team !== 'string').slice(0, MAX_TEAMS);
    const list = JSON.stringify(teams);
    if (sent?.hello === hello && sent.list === list) return;
    const { lastPlans } = await connection.on(connection.currentLine()).call('teams.sync', { teams, clientRequestId: crypto.randomUUID() });
    sent = { hello, list };
    for (const { teamId, plan } of lastPlans) {
      const team = getVisibleTeamById(teamId);
      if (team && (team.lastPlan?.savedAt ?? 0) < plan.savedAt) useTeamStore.getState().updateTeam(teamId, { lastPlan: plan });
    }
  };
}

/** Keeps the list on the server the same as here for as long as the app runs. */
export function installTeamSync(connection: CloudConnection): () => void {
  if (installed.has(connection)) return () => {};
  installed.add(connection);
  const sync = startListSync(connection, {
    what: 'teams',
    send: createSend(connection),
    watch: changed => [
      useTeamStore.subscribe((state, previous) => { if (state.teams !== previous.teams) changed(); }),
      useDiscoveryStore.subscribe((state, previous) => { if (state.agents !== previous.agents) changed(); }),
      usePluginStore.subscribe((state, previous) => {
        if (state.activationByKey !== previous.activationByKey || state.activationReady !== previous.activationReady) changed();
      }),
    ],
  });
  return () => {
    sync.stop();
    installed.delete(connection);
  };
}
