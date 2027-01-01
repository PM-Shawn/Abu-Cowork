import { z } from 'zod';
import { id, mutation, timestamp, uint } from './common.ts';

/**
 * The teams of a computer that its cloud tasks can run with. The computer sends its whole list, as
 * it does with its skills; the experts themselves are files of the synced library, so a team names
 * them. For servers advertising `teams`.
 */

export const MAX_TEAMS = 500;
export const MAX_TEAM_MEMBERS = 100;
export const MAX_TEAM_NOTE_LENGTH = 100_000;
export const MAX_TEAM_PLAN_STEPS = 200;
export const MAX_TEAM_PLAN_STEP_LENGTH = 2_000;

const teamId = id.max(500);
const expertName = z.string().min(1).max(200);

/** The split the leader used last time. */
const teamPlan = z.strictObject({
  request: z.string().max(300),
  steps: z.array(z.string().max(MAX_TEAM_PLAN_STEP_LENGTH)).min(1).max(MAX_TEAM_PLAN_STEPS),
  savedAt: timestamp,
});

export const teamDefinition = z.strictObject({
  id: teamId,
  name: z.string().min(1).max(500),
  avatar: z.string().max(500).optional(),
  leader: expertName,
  /** Without the leader. */
  members: z.array(expertName).max(MAX_TEAM_MEMBERS),
  /** Members the computer finds no expert for. */
  missingMembers: uint.max(MAX_TEAM_MEMBERS),
  leaderNote: z.string().max(MAX_TEAM_NOTE_LENGTH).optional(),
  requirePlanApproval: z.boolean(),
  lastPlan: teamPlan.optional(),
}).refine(team => !team.members.includes(team.leader) && new Set(team.members).size === team.members.length,
  'A team names an expert twice');

export type TeamDefinition = z.output<typeof teamDefinition>;

export const teamMethods = {
  'teams.sync': {
    params: mutation({
      teams: z.array(teamDefinition).max(MAX_TEAMS)
        .refine(teams => new Set(teams.map(team => team.id)).size === teams.length, 'Two teams share an id'),
    }),
    // The splits cloud tasks used after the ones the list carries.
    result: z.strictObject({ lastPlans: z.array(z.strictObject({ teamId, plan: teamPlan })).max(MAX_TEAMS) }),
  },
  // The team of a cloud conversation, for a computer that does not have it.
  'teams.get': {
    params: z.strictObject({ teamId }),
    result: z.strictObject({ team: teamDefinition.nullable() }),
  },
} as const;
