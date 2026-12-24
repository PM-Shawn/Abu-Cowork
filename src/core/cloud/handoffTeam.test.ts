// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { TeamDefinition } from '@abu/protocol';
import { publishPluginActivation } from '@/core/plugin/activationPolicy';
import { clearInputQueue } from '@/core/agent/userInputQueue';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useDiscoveryStore } from '@/stores/discoveryStore';
import { useTeamStore, type Team } from '@/stores/teamStore';
import { pendingDatabase } from '@/test/pendingDatabase';
import { expert, hireExperts } from '@/test/teamExperts';
import type { ConversationMeta } from '@/types';
import readyFixture from '../../../protocol/fixtures/v1/handoff.ready.event.json';
import { MoveRefusedError } from './moveFailure';
import { handoffToCloud, moveBackToThisComputer, receiveHandoffReady, useHandoffStore } from './handoff';

// The team of a conversation that moves between this computer and the cloud.

const env = vi.hoisted(() => ({
  call: vi.fn(), prepareRuns: vi.fn(async () => {}), files: new Map<string, string>(),
  index: {} as Record<string, unknown>,
}));
vi.mock('./connection', () => ({ cloudConnection: {
  prepareRuns: env.prepareRuns,
  getSnapshot: () => ({ status: 'connected', revision: 1, server: { deviceId: 'office', serverId: 'server' }, dataEpoch: 'epoch-1' }),
  connectionClock: () => ({ hello: { dataEpoch: 'epoch-1', capabilities: ['teams'] }, correction: 0 }),
  on: () => ({
    call: env.call,
    prepareCall: (method: string, params: unknown) => ({ line: JSON.stringify({ method, params }) + '\n', send: () => env.call(method, params) }),
  }),
} }));
vi.mock('@/core/agent/agentLoopRunner', () => ({ findHandoffRunSessions: () => [], runAgentLoopDispatched: vi.fn(async () => ({ reason: 'completed' })) }));
vi.mock('@/core/session/conversationStorage', async original => ({
  ...await original<typeof import('@/core/session/conversationStorage')>(),
  flushIndex: async () => {}, flushWrites: async () => {}, flushStreamSnapshots: async () => {}, releaseConversationWriter: async () => {},
  loadIndex: async () => ({ version: 1, entries: { ...env.index } }),
  updateIndexEntry: async (entry: { id: string }) => { env.index[entry.id] = entry; },
  loadMessages: async () => [{ id: 'message', role: 'user', content: 'Continue', timestamp: 1 }],
}));
vi.mock('./conversationMirror', () => ({
  allowConversationMirror: vi.fn(), mirrorAllowed: () => false, mirrorReclaimedConversation: async () => {},
  readConversationFiles: async (meta: ConversationMeta) => packet(meta),
}));
vi.mock('@/core/session/conversationFsRenderer', () => ({ rendererConversationFs: {
  mkdir: async () => {}, atomicWriteText: async (path: string, data: string) => { env.files.set(path, data); }, exists: async () => false,
  readTextFile: async (path: string) => env.files.get(path), remove: async (path: string) => { env.files.delete(path); },
} }));

const meta = { id: 'notes', title: 'Notes', createdAt: 1, updatedAt: 2, messageCount: 1 };
const packet = (entry: object) => ({
  'index.json': { version: 1, entries: { notes: entry } },
  'messages.jsonl': JSON.stringify({ id: 'message', role: 'user', content: 'Continue', timestamp: 1 }) + '\n',
  'stream-snapshot.json': null, 'checkpoint.json': null,
});
const reports: Team = { id: 'reports', name: 'Reports', leaderRoleId: 'role-lead', memberRoleIds: ['role-lead', 'role-reader'], createdAt: 1 };
const served: TeamDefinition = { id: 'reports', name: 'Reports', leader: 'lead', members: ['reader'], missingMembers: 0, requirePlanApproval: true };
let onServer: TeamDefinition | null;
let listed: object[];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(readyFixture.params.payload.package.files['index.json'].entries['conversation-1'].updatedAt);
  const database = pendingDatabase();
  vi.stubGlobal('__ABU_SHELL__', { cloud: async (action: string, request: Record<string, unknown> = {}) => {
    if (/^(ops|inputs)\./.test(action)) return { ok: true, value: database.dispatch(action, request) };
    return { ok: true, value: action === 'writeBack.list' ? [] : null };
  } });
  onServer = served;
  listed = [];
  env.files.clear();
  env.prepareRuns.mockClear();
  env.call.mockReset().mockImplementation(async (method: string) => {
    if (method === 'conversations.list') return { items: listed, deletedIds: [], deletedCursor: 0 };
    if (method === 'handoff.pending') return { items: [], nextAfter: null };
    if (method === 'handoff.readCopy') return { data: Buffer.from(JSON.stringify(packet(meta))).toString('base64'), nextOffset: null };
    if (method === 'results.changes') return { revision: 1, changes: [], excluded: [] };
    if (method === 'teams.get') return { team: onServer };
    return { ok: true };
  });
  publishPluginActivation({}, [], true);
  hireExperts(expert('lead'), expert('reader'));
  useTeamStore.setState({ teams: [reports], managedTeamSources: {} });
  useHandoffStore.setState({ conversations: {}, outgoing: {}, incoming: {}, installed: {}, epochs: {}, sent: {}, serverConversations: {}, writableOn: {} });
  useCloudTaskStore.setState({ links: {}, writeBackTurns: {}, uploadRequests: {}, conversations: {}, settings: {}, teams: {}, sends: {}, followUps: {} });
});
afterEach(() => {
  clearInputQueue('notes');
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useTeamStore.setState({ teams: [] });
  useDiscoveryStore.setState({ agents: [] });
});

const inCloud = (teamId?: string) => ({ id: 'notes', location: 'cloud', ...(teamId && { team: { id: teamId, name: 'Reports' } }) });
function hold(entry: object) {
  env.index = { notes: entry };
  useChatStore.setState({ conversationIndex: { notes: entry } as never, conversations: {} });
}
const sentEntry = () => {
  const params = env.call.mock.calls.find(([method]) => method === 'handoff.toCloud')![1];
  return params.package.files['index.json'].entries.notes;
};
const methodsSent = () => env.call.mock.calls.map(([method]) => method);

it('takes the team to the cloud, once the server has it', async () => {
  hold({ ...meta, teamId: 'reports' });
  env.prepareRuns.mockImplementationOnce(async () => { expect(methodsSent()).not.toContain('handoff.toCloud'); });
  await handoffToCloud('notes');
  expect(env.prepareRuns).toHaveBeenCalledOnce();
  expect(sentEntry()).toMatchObject({ teamId: 'reports' });
});

it('moves a conversation whose team was deleted without one', async () => {
  hold({ ...meta, teamId: 'gone' });
  await handoffToCloud('notes');
  expect(sentEntry()).not.toHaveProperty('teamId');
});

it('keeps a conversation here whose team works on this computer only, with nothing of the move written', async () => {
  hireExperts(expert('lead', { managed: { source: 'organization' } as never }), expert('reader'));
  hold({ ...meta, teamId: 'reports' });
  await expect(handoffToCloud('notes')).rejects.toMatchObject({ name: 'MoveRefusedError', reason: 'organization' } satisfies Partial<MoveRefusedError>);
  expect(env.call).not.toHaveBeenCalled();
  expect(useHandoffStore.getState().conversations.notes).toBeUndefined();
});

it('moves no conversation with a team that may be one of a plugin while the plugins are not known', async () => {
  publishPluginActivation({}, [], false);
  hold({ ...meta, teamId: 'plugin-team:kit@market/reports' });
  await expect(handoffToCloud('notes')).rejects.toMatchObject({ reason: 'unavailable' });
  expect(env.call).not.toHaveBeenCalled();
});

async function moveBack(teamId?: string) {
  hold({ ...meta, readOnly: true, teamId: 'old' });
  listed = [inCloud(teamId)];
  useHandoffStore.setState({ conversations: { notes: 'cloud' } });
  await moveBackToThisComputer('notes');
  const { requestId } = useHandoffStore.getState().incoming.notes;
  await receiveHandoffReady({ ...readyFixture.params.payload, conversationId: 'notes', deviceId: 'office', requestId, changes: [],
    package: { ...readyFixture.params.payload.package, files: packet({ ...meta, ...(teamId && { teamId }) }) } });
  expect(useHandoffStore.getState().conversations.notes).toBe('device');
  return useChatStore.getState().conversationIndex.notes.teamId;
}

it('comes back with the team the server names, or with none', async () => {
  expect(await moveBack('reports')).toBe('reports');
  expect(methodsSent()).not.toContain('teams.get');
  expect(useTeamStore.getState().teams).toEqual([reports]);
  expect(await moveBack()).toBeUndefined();
});

it('adds a team of another computer to this one with the conversation', async () => {
  useTeamStore.setState({ teams: [] });
  expect(await moveBack('reports')).toBe('reports');
  expect(useTeamStore.getState().teams).toEqual([expect.objectContaining({
    id: 'reports', name: 'Reports', leaderRoleId: 'role-lead', memberRoleIds: ['role-lead', 'role-reader'], requirePlanApproval: true,
  })]);
});

it('comes back without a team the server lost as well', async () => {
  useTeamStore.setState({ teams: [] });
  onServer = null;
  expect(await moveBack('reports')).toBeUndefined();
  expect(useTeamStore.getState().teams).toEqual([]);
});

it('stays in the cloud when the leader of its team is not on this computer', async () => {
  useTeamStore.setState({ teams: [] });
  hireExperts(expert('reader'));
  hold({ ...meta, readOnly: true });
  listed = [inCloud('reports')];
  useHandoffStore.setState({ conversations: { notes: 'cloud' } });
  await expect(moveBackToThisComputer('notes')).rejects.toMatchObject({ reason: 'teamLeaderNotHere' });
  expect(methodsSent()).not.toContain('handoff.toDevice.request');
  expect(useHandoffStore.getState().conversations.notes).toBe('cloud');
  expect(useHandoffStore.getState().incoming).toEqual({});
});
