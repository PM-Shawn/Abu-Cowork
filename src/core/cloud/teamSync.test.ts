// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { teamDefinition } from '@abu/protocol';
import { publishPluginActivation } from '@/core/plugin/activationPolicy';
import { pluginTeamId } from '@/core/team/pluginTeams';
import { useDiscoveryStore } from '@/stores/discoveryStore';
import { useTeamStore, type Team } from '@/stores/teamStore';
import { boundRequests } from '@/test/cloudRequests';
import { expert, hireExperts } from '@/test/teamExperts';
import { CloudDisconnectedError } from './client';
import type { CloudConnection } from './connection';
import { cloudTeamRefusal, installTeamSync } from './teamSync';

const reports: Team = {
  id: 'reports', name: 'Reports', leaderRoleId: 'role-lead', memberRoleIds: ['role-lead', 'role-reader', 'role-gone'], createdAt: 1,
  avatar: 'icon:chart', leaderNote: 'Check the numbers.', requirePlanApproval: true,
  lastPlan: { request: 'Monday', steps: ['Read @reader'], savedAt: 5 },
};
const team = (id: string, extra: Partial<Team> = {}): Team =>
  ({ id, name: id, leaderRoleId: 'role-lead', memberRoleIds: ['role-lead'], createdAt: 1, ...extra });

let connected: { hello: { capabilities: string[] } } | null;
let listeners: Set<() => void>;
let beforeRun: () => Promise<void>;
const call = vi.fn();
const connection = {
  subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
  connectionClock: () => connected,
  beforeRuns: (prepare: () => Promise<void>) => { beforeRun = prepare; return () => {}; },
  ...boundRequests(() => ({ server: { serverId: 'office', deviceId: 'd1' }, dataEpoch: 'epoch-1' }), call),
} as unknown as CloudConnection;

function connect(...capabilities: string[]) {
  connected = { hello: { capabilities } };
  for (const listener of listeners) listener();
}
const sentTeams = (index = -1) => call.mock.calls.at(index)![1].teams as { id: string }[];

beforeEach(() => {
  connected = null;
  listeners = new Set();
  call.mockReset().mockResolvedValue({ lastPlans: [] });
  publishPluginActivation({}, [], true);
  hireExperts(expert('lead'), expert('reader'));
  useTeamStore.setState({ teams: [reports], managedTeamSources: {} });
});
afterEach(() => {
  publishPluginActivation({}, [], true);
  useTeamStore.setState({ teams: [], managedTeamSources: {} });
  useDiscoveryStore.setState({ agents: [] });
  vi.restoreAllMocks();
});

describe('installTeamSync', () => {
  let stop: () => void;
  beforeEach(() => { stop = installTeamSync(connection); });
  afterEach(() => stop());

  it('sends the teams with their experts by name, once per connection while they stay the same', async () => {
    connect('teams');
    await beforeRun();
    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith('teams.sync', { teams: [{
      id: 'reports', name: 'Reports', avatar: 'icon:chart', leader: 'lead', members: ['reader'], missingMembers: 1,
      leaderNote: 'Check the numbers.', requirePlanApproval: true, lastPlan: { request: 'Monday', steps: ['Read @reader'], savedAt: 5 },
    }], clientRequestId: expect.any(String) });
    connect('teams');
    await beforeRun();
    expect(call).toHaveBeenCalledTimes(2);
  });

  it('has sent a team changed a moment ago before a message starts a run, and one whose expert was renamed', async () => {
    connect('teams');
    await beforeRun();
    useTeamStore.getState().updateTeam('reports', { name: 'Weekly' });
    await beforeRun();
    expect(sentTeams()).toEqual([expect.objectContaining({ name: 'Weekly' })]);
    hireExperts(expert('chief', { roleId: 'role-lead' }), expert('reader'));
    await beforeRun();
    expect(sentTeams()).toEqual([expect.objectContaining({ leader: 'chief' })]);
  });

  it('leaves out the teams that stay here, and every team is one the server takes', async () => {
    const rules = { market: { enabled: true, root: '/plugins/tools', skillDirs: [], agentFiles: ['/plugins/tools/agents/helper.md'], mcpServers: [] } };
    publishPluginActivation({ 'tools@enterprise': rules.market }, [], true);
    hireExperts(expert('lead'), expert('reader'), expert('helper', { filePath: '/plugins/tools/agents/helper.md' }));
    useTeamStore.setState({ teams: [
      reports, team('no-leader', { leaderRoleId: 'role-gone' }), team('with-company-expert', { memberRoleIds: ['role-lead', 'plugin:helper'] }),
      team(pluginTeamId('tools@enterprise', 'company')), team(pluginTeamId('kit@market', 'open')),
      team('long', { name: 'n'.repeat(900), leaderNote: 'x'.repeat(200_000), lastPlan: { request: 'r'.repeat(900), steps: ['s'.repeat(9_000)], savedAt: 1 } }),
    ] });
    connect('teams');
    await beforeRun();
    expect(sentTeams().map(sent => sent.id)).toEqual(['reports', pluginTeamId('kit@market', 'open'), 'long']);
    for (const sent of sentTeams()) teamDefinition.parse(sent);
  });

  it('takes the splits cloud tasks used, unless the one here is newer', async () => {
    const lastPlan = (savedAt: number) => ({ request: 'Tuesday', steps: ['Write @reader'], savedAt });
    call.mockResolvedValueOnce({ lastPlans: [{ teamId: 'reports', plan: lastPlan(9) }, { teamId: 'gone', plan: lastPlan(9) }] });
    connect('teams');
    await beforeRun();
    expect(useTeamStore.getState().teams[0].lastPlan).toEqual(lastPlan(9));
    call.mockResolvedValueOnce({ lastPlans: [{ teamId: 'reports', plan: lastPlan(8) }] });
    connect('teams');
    await beforeRun();
    expect(useTeamStore.getState().teams[0].lastPlan).toEqual(lastPlan(9));
  });

  it('asks a server without the capability nothing, and waits until the plugins are known', async () => {
    connect('library');
    await beforeRun();
    publishPluginActivation({}, [], false);
    connect('teams');
    await beforeRun();
    expect(call).not.toHaveBeenCalled();
  });

  it('lets the message go when the list cannot be sent, and sends it at the next change', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    call.mockRejectedValueOnce(new CloudDisconnectedError()).mockRejectedValueOnce(new Error('No space'));
    connect('teams');
    await beforeRun();
    expect(error).not.toHaveBeenCalled();
    await beforeRun();
    expect(error).toHaveBeenCalledTimes(1);
    await beforeRun();
    expect(call).toHaveBeenCalledTimes(3);
    await beforeRun();
    expect(call).toHaveBeenCalledTimes(3);
  });
});

describe('cloudTeamRefusal', () => {
  it('says why a team cannot work in the cloud', () => {
    const managed = { source: 'organization', ready: true } as unknown as Team['managed'];
    useTeamStore.setState({ teams: [reports, team('leaderless', { leaderRoleId: 'role-gone' }), team('company', { managed })] });
    connect('teams');
    expect(cloudTeamRefusal(connection, 'reports')).toBeUndefined();
    expect(cloudTeamRefusal(connection, 'gone')).toBe('missing');
    expect(cloudTeamRefusal(connection, 'leaderless')).toBe('leaderMissing');
    expect(cloudTeamRefusal(connection, 'company')).toBe('organization');
    connect('library');
    expect(cloudTeamRefusal(connection, 'reports')).toBe('serverTooOld');
    connected = null;
    expect(cloudTeamRefusal(connection, 'reports')).toBeUndefined();
  });
});
