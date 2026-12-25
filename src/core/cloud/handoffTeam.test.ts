// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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
import { handoffToCloud, useHandoffStore } from './handoff';

// The team of a conversation that this computer gives to the cloud.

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

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(readyFixture.params.payload.package.files['index.json'].entries['conversation-1'].updatedAt);
  const database = pendingDatabase();
  vi.stubGlobal('__ABU_SHELL__', { cloud: async (action: string, request: Record<string, unknown> = {}) => {
    if (/^(ops|inputs)\./.test(action)) return { ok: true, value: database.dispatch(action, request) };
    return { ok: true, value: action === 'writeBack.list' ? [] : null };
  } });
  env.files.clear();
  env.prepareRuns.mockClear();
  env.call.mockReset().mockImplementation(async (method: string) => {
    if (method === 'conversations.list') return { items: [], deletedIds: [], deletedCursor: 0 };
    if (method === 'handoff.pending') return { items: [], nextAfter: null };
    if (method === 'handoff.readCopy') return { data: Buffer.from(JSON.stringify(packet(meta))).toString('base64'), nextOffset: null };
    return { ok: true };
  });
  publishPluginActivation({}, [], true);
  hireExperts(expert('lead'), expert('reader'));
  useTeamStore.setState({ teams: [reports], managedTeamSources: {} });
  useHandoffStore.setState({ conversations: {}, moveBacks: {}, outgoing: {}, epochs: {}, sent: {}, serverConversations: {}, writableOn: {} });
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
