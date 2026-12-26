// @vitest-environment happy-dom
import { methods } from '@abu/protocol';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useChatStore } from '@/stores/chatStore';
import { recordlessShell } from '@/test/uploadRecordAnswers';
import listed from '../../../protocol/fixtures/v1/conversations.list.response.json';
import page from '../../../protocol/fixtures/v1/conversations.read.response.json';
import { readTranscript } from './serverTranscript';
import { showServerConversations } from './serverConversations';

it('reads the optional confirmation only on the marked call', async () => {
  const result = methods['conversations.read'].result.parse(page.result);
  const messages = await readTranscript(async from => from ? undefined : { ...result, totalLines: 8 }, () => true);
  const calls = messages![1].toolCalls!;
  expect(calls[0]).not.toHaveProperty('userConfirmed');
  expect(calls[1]).toHaveProperty('userConfirmed', true);
  const invalid = structuredClone(page.result);
  Object.assign(invalid.lines[1].toolCalls![1], { userConfirmed: 'true' });
  expect(methods['conversations.read'].result.safeParse(invalid).success).toBe(false);
});

// The desktop reads the v1 conversation list the server writes: the conversations the server
// started are the cloud ones with no origin, and a changed revision says to read one again.

const env = vi.hoisted(() => ({ call: vi.fn(), index: {} as Record<string, unknown> }));
vi.mock('./connection', () => ({ cloudConnection: {
  on: () => ({ call: env.call }),
  getSnapshot: () => ({ status: 'connected', server: { deviceId: 'office', serverId: 'server' }, dataEpoch: 'epoch-1' }),
  connectionClock: () => ({ hello: { dataEpoch: 'epoch-1' }, correction: 0 }),
} }));
vi.mock('@/core/session/conversationStorage', async importOriginal => ({
  ...await importOriginal<typeof import('@/core/session/conversationStorage')>(),
  flushIndex: async () => {}, releaseConversationWriter: async () => {},
  loadIndex: async () => ({ version: 1, entries: { ...env.index } }),
  updateIndexEntry: async (entry: { id: string }) => { env.index[entry.id] = entry; },
}));
vi.mock('@/core/session/conversationFsRenderer', () => ({ rendererConversationFs: {
  mkdir: async () => {}, atomicWriteText: async () => {}, exists: async () => false, remove: async () => {},
} }));
vi.mock('@/core/agent/agentLoopRunner', () => ({ findHandoffRunSessions: () => [], runAgentLoopDispatched: vi.fn() }));
vi.mock('@/core/sidecar/sidecarManager', () => ({ request: vi.fn() }));

beforeEach(() => {
  localStorage.clear();
  env.index = {};
  vi.stubGlobal('__ABU_SHELL__', recordlessShell());
  useChatStore.setState({ conversationIndex: {} });
});

afterEach(() => { vi.unstubAllGlobals(); });

it('shows the conversation the v1 list names as the server\'s own, and reads it again only once its revision changed', async () => {
  let result = methods['conversations.list'].result.parse(listed.result);
  const own = result.items.filter((item) => item.location === 'cloud' && !item.origin);
  expect(own.map((item) => item.id)).toEqual(['conversation-8']);
  env.call.mockImplementation(async (method: string, params: { conversationId: string }) => {
    if (method === 'conversations.list') return result;
    if (method !== 'handoff.readCopy') throw new Error('Unexpected call ' + method);
    const id = params.conversationId;
    const files = {
      'index.json': { version: 1, entries: { [id]: { id, title: 'Daily summary', createdAt: 1, updatedAt: 2, permissionMode: 'smart' } } },
      'messages.jsonl': JSON.stringify({ id: 'reply', role: 'assistant', content: 'Done.', timestamp: 2 }) + '\n',
      'stream-snapshot.json': null, 'checkpoint.json': null,
    };
    return { data: Buffer.from(JSON.stringify(files)).toString('base64'), nextOffset: null, snapshotId: '00000000-0000-4000-8000-000000000007' };
  });
  const session = { serverId: 'server', call: env.call } as never;
  const reads = () => env.call.mock.calls.filter(([method]) => method === 'handoff.readCopy').map(([, params]) => params.conversationId);

  await showServerConversations(session);
  expect(reads()).toEqual(['conversation-8']);
  expect(useChatStore.getState().conversationIndex['conversation-8']).toMatchObject({ readOnly: true, permissionMode: 'smart' });

  await showServerConversations(session);
  expect(reads()).toEqual(['conversation-8']);
  result = { ...result, items: result.items.map((item) => item.id === 'conversation-8' ? { ...item, contentRevision: item.contentRevision + 1 } : item) };
  await showServerConversations(session);
  expect(reads()).toEqual(['conversation-8', 'conversation-8']);
});
