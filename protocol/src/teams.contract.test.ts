import { describe, expect, it } from 'vitest';
import {
  MAX_TEAM_MEMBERS, MAX_TEAM_NOTE_LENGTH, MAX_TEAM_PLAN_STEP_LENGTH, MAX_TEAM_PLAN_STEPS, MAX_TEAMS, teamDefinition, teamMethods,
} from './methods/teams.ts';
import { methods } from './rpc.ts';

const clientRequestId = '00000000-0000-4000-8000-000000000001';
const team = (over: object = {}) => ({ id: 'team-1', name: 'Report', leader: 'lead', members: ['writer'], missingMembers: 0, requirePlanApproval: false, ...over });
const accepts = (over: object) => teamDefinition.safeParse(team(over)).success;
const plan = (steps: string[]) => ({ lastPlan: { request: '', steps, savedAt: 1 } });

describe('the teams a computer sends', () => {
  it('names a leader and each member once', () => {
    expect(accepts({})).toBe(true);
    expect(accepts({ members: [] })).toBe(true);
    expect(accepts({ leader: '' })).toBe(false);
    expect(accepts({ members: ['writer', 'writer'] })).toBe(false);
    expect(accepts({ members: ['lead', 'writer'] })).toBe(false);
  });

  it('takes no field it does not know, such as one of an organization', () => {
    expect(accepts({ managed: { source: 'organization' } })).toBe(false);
  });

  it('holds its limits', () => {
    const members = (count: number) => Array.from({ length: count }, (_, i) => 'expert-' + i);
    expect(accepts({ members: members(MAX_TEAM_MEMBERS) })).toBe(true);
    expect(accepts({ members: members(MAX_TEAM_MEMBERS + 1) })).toBe(false);
    expect(accepts({ leaderNote: 'a'.repeat(MAX_TEAM_NOTE_LENGTH) })).toBe(true);
    expect(accepts({ leaderNote: 'a'.repeat(MAX_TEAM_NOTE_LENGTH + 1) })).toBe(false);
    expect(accepts(plan(Array.from({ length: MAX_TEAM_PLAN_STEPS }, () => 'a'.repeat(MAX_TEAM_PLAN_STEP_LENGTH))))).toBe(true);
    expect(accepts(plan(Array.from({ length: MAX_TEAM_PLAN_STEPS + 1 }, () => 'a')))).toBe(false);
    expect(accepts(plan(['a'.repeat(MAX_TEAM_PLAN_STEP_LENGTH + 1)]))).toBe(false);
    expect(accepts(plan([]))).toBe(false);
  });

  it('sends each team of the list once', () => {
    const { params } = teamMethods['teams.sync'];
    const list = (count: number) => Array.from({ length: count }, (_, i) => team({ id: 'team-' + i }));
    expect(params.safeParse({ clientRequestId, teams: list(MAX_TEAMS) }).success).toBe(true);
    expect(params.safeParse({ clientRequestId, teams: list(MAX_TEAMS + 1) }).success).toBe(false);
    expect(params.safeParse({ clientRequestId, teams: [team(), team()] }).success).toBe(false);
    expect(params.safeParse({ teams: [] }).success).toBe(false);
  });
});

describe('the team of a cloud conversation', () => {
  it('is changed and taken away with tasks.configure', () => {
    const { params } = methods['tasks.configure'];
    const change = { clientRequestId, conversationId: 'conversation-1', dataEpoch: 'epoch-1' };
    expect(params.parse({ ...change, teamId: 'team-1' }).teamId).toBe('team-1');
    expect(params.parse({ ...change, teamId: null }).teamId).toBeNull();
    expect(params.safeParse(change).success).toBe(false);
  });
});
