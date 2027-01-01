// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TeamDefinition } from '@abu/protocol';
import { writeTextFile } from '@tauri-apps/plugin-fs';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useDiscoveryStore } from '@/stores/discoveryStore';
import { useTeamStore } from '@/stores/teamStore';
import { boundRequests } from '@/test/cloudRequests';
import { expert, hireExperts } from '@/test/teamExperts';
import { CloudDisconnectedError } from './client';
import type { CloudConnection } from './connection';
import { addServedTeam, followConversationTeams, servedTeamContext, serverTeamId } from './conversationTeams';

const served: TeamDefinition = {
  id: 'reports', name: 'Reports', avatar: 'icon:chart', leader: 'lead', members: ['reader', 'stranger'], missingMembers: 0,
  leaderNote: 'Check the numbers.', requirePlanApproval: true, lastPlan: { request: 'Monday', steps: ['Read @reader'], savedAt: 5 },
};

beforeEach(() => {
  hireExperts(expert('lead'), expert('reader'));
  useTeamStore.setState({ teams: [], managedTeamSources: {} });
  useCloudTaskStore.setState({ settings: {}, teams: {}, links: {} });
  useChatStore.setState({ conversationIndex: {}, conversations: {} });
});
afterEach(() => {
  useTeamStore.setState({ teams: [] });
  useCloudTaskStore.setState({ settings: {}, teams: {}, links: {} });
  useDiscoveryStore.setState({ agents: [] });
  vi.restoreAllMocks();
  vi.mocked(writeTextFile).mockClear();
});

describe('followConversationTeams', () => {
  let connected: { hello: { capabilities: string[] } } | null;
  let listeners: Set<() => void>;
  let stop: () => void;
  const call = vi.fn();
  const getSnapshot = () => ({
    status: connected ? 'connected' : 'offline', server: { serverId: 'office', deviceId: 'd1' }, revision: 1, dataEpoch: 'epoch-1',
  });
  const connection = {
    subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    getSnapshot,
    connectionClock: () => connected,
    ...boundRequests(getSnapshot, call),
  } as unknown as CloudConnection;
  function publish(next: typeof connected) {
    connected = next;
    for (const listener of listeners) listener();
  }
  const listed = (settings: Record<string, { team?: { id: string; name?: string } }>) => useCloudTaskStore.setState({ settings });
  const entry = (id: string, extra: object = {}) => ({ id, title: id, createdAt: 1, updatedAt: 1, messageCount: 0, readOnly: true, ...extra });
  const teamOf = (id: string) => useChatStore.getState().conversationIndex[id].teamId;

  beforeEach(() => {
    connected = null;
    listeners = new Set();
    call.mockReset().mockResolvedValue({ team: served });
    stop = followConversationTeams(connection);
    publish({ hello: { capabilities: ['teams'] } });
  });
  afterEach(() => stop());

  it('gives the copies here the team the server names, and leaves conversations this computer writes alone', () => {
    useChatStore.setState({ conversationIndex: {
      linked: entry('linked'), 'cloud-2': entry('cloud-2', { teamId: 'old' }), 'cloud-3': entry('cloud-3', { readOnly: false, teamId: 'mine' }),
      'cloud-4': entry('cloud-4', { importedFrom: { deviceName: 'Laptop', importedAt: 1 }, teamId: 'mine' }),
    } as never });
    useCloudTaskStore.setState({ links: { linked: { cloudId: 'cloud-1', serverId: 'office' } } });
    listed({ 'cloud-1': { team: { id: 'reports', name: 'Reports' } }, 'cloud-2': {}, 'cloud-3': {}, 'cloud-4': {} });
    expect([teamOf('linked'), teamOf('cloud-2'), teamOf('cloud-3'), teamOf('cloud-4')]).toEqual(['reports', undefined, 'mine', 'mine']);
    expect(serverTeamId('cloud-1')).toBe('reports');
  });

  it('reads a team this computer does not have once per connection', async () => {
    listed({ 'cloud-1': { team: { id: 'reports', name: 'Reports' } }, 'cloud-2': { team: { id: 'reports', name: 'Reports' } } });
    await vi.waitFor(() => expect(useCloudTaskStore.getState().teams).toEqual({ reports: served }));
    listed({ 'cloud-1': { team: { id: 'reports', name: 'Reports' } } });
    expect(call.mock.calls).toEqual([['teams.get', { teamId: 'reports' }]]);
    publish(null);
    publish({ hello: { capabilities: ['teams'] } });
    expect(call).toHaveBeenCalledTimes(2);
  });

  it('asks for no team that is here, that the server lost, or on a server without teams', () => {
    useTeamStore.getState().createTeam({ id: 'reports', name: 'Reports', leaderRoleId: 'role-lead', memberRoleIds: [] });
    listed({ 'cloud-1': { team: { id: 'reports', name: 'Reports' } }, 'cloud-2': { team: { id: 'gone' } } });
    publish({ hello: { capabilities: [] } });
    listed({ 'cloud-1': { team: { id: 'other', name: 'Other' } } });
    expect(call).not.toHaveBeenCalled();
  });

  it('asks again after a read that failed', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    call.mockRejectedValueOnce(new CloudDisconnectedError()).mockRejectedValueOnce(new Error('Busy'));
    const again = async (times: number) => {
      listed({ 'cloud-1': { team: { id: 'reports', name: 'Reports' } } });
      await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(times));
      await Promise.resolve();
    };
    await again(1);
    await again(2);
    await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(1));
    await again(3);
    await vi.waitFor(() => expect(useCloudTaskStore.getState().teams).toEqual({ reports: served }));
  });
});

describe('addServedTeam', () => {
  it('adds the team under its id with the experts that are here, under a name of its own', async () => {
    useTeamStore.getState().createTeam({ id: 'mine', name: 'Reports', leaderRoleId: 'role-lead', memberRoleIds: [] });
    expect(await addServedTeam(served)).toBe('reports');
    expect(useTeamStore.getState().teams.find(team => team.id === 'reports')).toMatchObject({
      name: 'Reports 2', leaderRoleId: 'role-lead', memberRoleIds: ['role-lead', 'role-reader'], avatar: 'icon:chart',
      leaderNote: 'Check the numbers.', requirePlanApproval: true, lastPlan: served.lastPlan,
    });
    expect(await addServedTeam({ ...served, name: 'Changed' })).toBe('reports');
    expect(useTeamStore.getState().teams).toHaveLength(2);
  });

  it('makes a plugin\'s team one of the person\'s own, once', async () => {
    const plugin = { ...served, id: 'plugin-team:kit@market/reports' };
    expect(await addServedTeam(plugin)).toBe('team-plugin-team:kit@market/reports');
    expect(await addServedTeam(plugin)).toBe('team-plugin-team:kit@market/reports');
    expect(useTeamStore.getState().teams).toHaveLength(1);
  });

  it('gives an expert its lasting identity first, and adds nothing without the leader', async () => {
    const refresh = vi.fn(async () => {});
    useDiscoveryStore.setState({ refresh });
    hireExperts(expert('lead', { roleId: undefined }));
    expect(await addServedTeam(served)).toBe('reports');
    expect(writeTextFile).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalledOnce();
    expect(useTeamStore.getState().teams[0].leaderRoleId).toMatch(/^role-/);
    useTeamStore.setState({ teams: [] });
    expect(await addServedTeam({ ...served, leader: 'stranger', members: [] })).toBeUndefined();
    expect(useTeamStore.getState().teams).toEqual([]);
  });
});

it('shows a team of the server with its experts by name, whether they are here or not', () => {
  const { teamName, leader, members } = servedTeamContext(served);
  expect([teamName, leader.description, members.map(member => member.name)]).toEqual(['Reports', 'Works as lead', ['reader', 'stranger']]);
});
