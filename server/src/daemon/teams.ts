import { RpcErrorCode, teamDefinition, type TeamDefinition } from '@abu/protocol';
import { requireDesktop } from '../link/requireDesktop';
import type { MethodRouter } from '../link/session';
import { RetryableRpcFailure } from '../link/rpcFailure';
import type { Store } from '../store/store';

/**
 * The teams cloud tasks can run with. Each paired computer sends its whole list, and the server
 * keeps one list per computer: computers can have a team under the same id, and what one of them
 * changes or takes away leaves the team of the others alone. The teams of a removed computer stay
 * for the scheduled tasks that use them, until another computer sends the team.
 */

type TeamPlan = NonNullable<TeamDefinition['lastPlan']>;

/** The team as `deviceId` has it, else as the computer that changed it last does. */
export function readTeam(store: Pick<Store, 'db'>, teamId: string, deviceId?: string): TeamDefinition | undefined {
  const row = store.db.prepare('SELECT definition FROM teams WHERE id = ? ORDER BY device_id IS ? DESC, updated_at DESC, rowid DESC LIMIT 1')
    .get(teamId, deviceId ?? null);
  return row && teamDefinition.parse(JSON.parse(String(row.definition)));
}

/** The team a request names; one the server does not have is refused, until a computer sends it. */
export function requireTeam(store: Pick<Store, 'db'>, teamId: string): TeamDefinition {
  const team = readTeam(store, teamId);
  if (!team) throw new RetryableRpcFailure(RpcErrorCode.invalidParams, 'The server does not have the team');
  return team;
}

/** The team of a conversation as the computers read it; without a name once the server no longer has it. */
export function teamLabel(store: Pick<Store, 'db'>, teamId: string): { id: string; name?: string } {
  const team = readTeam(store, teamId);
  return { id: teamId, ...(team && { name: team.name }) };
}

export function conversationTeamId(store: Pick<Store, 'db'>, conversationId: string): string | undefined {
  const row = store.db.prepare('SELECT team_id FROM conversations WHERE id = ?').get(conversationId);
  return typeof row?.team_id === 'string' ? row.team_id : undefined;
}

/** The team a computer's index entry of a conversation names. */
export function entryTeamId(entry: Record<string, unknown>): string | null {
  return typeof entry.teamId === 'string' && entry.teamId ? entry.teamId : null;
}

/** The team on each computer that has it. */
function copies(store: Store, teamId: string): { deviceId: string; updatedAt: number; team: TeamDefinition }[] {
  return store.db.prepare('SELECT device_id, updated_at, definition FROM teams WHERE id = ?').all(teamId).map(row => ({
    deviceId: String(row.device_id), updatedAt: Number(row.updated_at), team: teamDefinition.parse(JSON.parse(String(row.definition))),
  }));
}

/** A split belongs to the work done, so a newer one is no change of the team. */
const withoutPlan = ({ lastPlan: _lastPlan, ...team }: TeamDefinition) => JSON.stringify(teamDefinition.parse(team));

/** Takes the list of the computer and returns the splits that are newer here than in the list. */
export function syncTeams(store: Store, deviceId: string, teams: readonly TeamDefinition[]): { teamId: string; plan: TeamPlan }[] {
  return store.transaction(() => {
    const listed = new Set(teams.map(team => team.id));
    for (const row of store.db.prepare('SELECT id FROM teams WHERE device_id = ?').all(deviceId)) {
      if (!listed.has(String(row.id))) store.db.prepare('DELETE FROM teams WHERE id = ? AND device_id = ?').run(String(row.id), deviceId);
    }
    const save = store.db.prepare(`INSERT INTO teams (id, device_id, definition, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (id, device_id) DO UPDATE SET definition = excluded.definition, updated_at = excluded.updated_at`);
    const leaveRemoved = store.db.prepare(`DELETE FROM teams WHERE id = ? AND device_id NOT IN (SELECT id FROM devices WHERE removed_at IS NULL)`);
    return teams.flatMap(team => {
      const known = copies(store, team.id);
      const plan = known.flatMap(copy => copy.team.lastPlan ?? []).sort((a, b) => b.savedAt - a.savedAt)[0];
      const newer = plan && plan.savedAt > (team.lastPlan?.savedAt ?? -1) ? plan : undefined;
      const before = known.find(copy => copy.deviceId === deviceId);
      const same = before && withoutPlan(before.team) === withoutPlan(team);
      save.run(team.id, deviceId, JSON.stringify(newer ? { ...team, lastPlan: newer } : team), same ? before.updatedAt : store.now());
      leaveRemoved.run(team.id);
      return newer ? [{ teamId: team.id, plan: newer }] : [];
    });
  });
}

/** Remembers the split a run used, for the next request of the team. */
export function saveTeamPlan(store: Store, teamId: string, plan: TeamPlan): void {
  const update = store.db.prepare('UPDATE teams SET definition = ? WHERE id = ? AND device_id = ?');
  for (const { deviceId, team } of copies(store, teamId)) update.run(JSON.stringify({ ...team, lastPlan: plan }), teamId, deviceId);
}

export function registerTeamMethods(router: MethodRouter, store: Store): void {
  router.register('teams.sync', ({ teams }, context) => ({ lastPlans: syncTeams(store, requireDesktop(context), teams) }));
  router.register('teams.get', ({ teamId }) => ({ team: readTeam(store, teamId) ?? null }));
}
