import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { attachmentsDigestSource } from '@abu/protocol';
import { resetGoalDriverForTest } from '@/core/goal/goalDriver';
import { createConversationPaths } from '@/core/session/conversationPaths';
import type { ConversationMeta } from '@/core/session/conversationStorage';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import type { Message } from '@/types';
import { NO_RECORDS } from '@/test/recordlessShell';
import { pendingDatabase } from '@/test/pendingDatabase';
import { buildWorker } from '../../../scripts/build-worker.mjs';
import { MethodRouter } from '../../../server/src/link/session';
import { registerHandoffMethods } from '../../../server/src/daemon/handoff';
import { registerSnapshotMethod } from '../../../server/src/daemon/snapshot';
import { digestOfPackage } from '../../../server/src/daemon/testing/conversationMoves';
import { openFileSession, type FileSession } from '../../../server/src/daemon/testing/fileServer';
import { runsOf, script, startRunFixture, until, type RunFixture } from '../../../server/src/daemon/testing/runFixture';
import { createTasks, registerTaskMethods } from '../../../server/src/daemon/workspaces';
import { joinConversation } from './cloudTaskRuntime';
import { cloudConnection, type CloudConnection } from './connection';
import { cloudConversationOf } from './conversationPlace';
import { lineOf } from './dataLine';
import { readConversationFiles } from './conversationMirror';
import { followConversationLines, keepCloudTaskConversation, packConversation, refreshCloudCopy, setSent, useHandoffStore } from './handoff';
import { setReadOnly } from './localCopy';

// A conversation of this computer in the cloud — a cloud task it sent (S3) and a conversation it
// moved there (S7) — against the real server methods, RunService, worker processes and SQLite:
// the server's lines of the conversation show in it here. The desktop's connection, conversation
// index and conversation files are in memory.

const scratch = path.join(process.cwd(), '.agent', 'cloud-copy-tests');
const workerPath = path.join(scratch, 'worker.mjs');
const MODEL = { providerId: 'test-provider', modelId: 'test-model' };
const NOW = new Date('2026-12-11T08:00:00Z').getTime();
const FIRST_REQUEST = '00000000-0000-4000-8000-0000000000f0';
const FOLLOW_UP_REQUEST = '00000000-0000-4000-8000-0000000000f1';

const desk = vi.hoisted(() => ({
  serverId: '', deviceId: '', call: undefined as unknown as (method: string, params: unknown) => Promise<unknown>,
  clock: (): ReturnType<CloudConnection['connectionClock']> => null,
  index: {} as Record<string, ConversationMeta>,
  files: new Map<string, string>(),
}));
vi.mock('./connection', () => ({ cloudConnection: {
  prepareRuns: async () => {},
  getSnapshot: () => ({ status: 'connected', server: { serverId: desk.serverId, deviceId: desk.deviceId }, revision: 1,
    dataEpoch: desk.clock()?.hello.dataEpoch }),
  connectionClock: () => desk.clock(),
  on: () => ({
    call: (method: string, params: unknown) => desk.call(method, params),
    prepareCall: (method: string, params: unknown) => ({
      line: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\n', send: () => desk.call(method, params),
    }),
  }),
} }));
vi.mock('@/core/session/conversationStorage', async (original) => ({
  ...await original<typeof import('@/core/session/conversationStorage')>(),
  loadIndex: async () => ({ version: 1, entries: { ...desk.index } }),
  updateIndexEntry: async (entry: ConversationMeta) => { desk.index[entry.id] = entry; },
  flushIndex: async () => {}, flushWrites: async () => {}, flushStreamSnapshots: async () => {},
  releaseConversationWriter: async () => {},
}));
vi.mock('@/core/session/conversationFsRenderer', () => ({ rendererConversationFs: {
  mkdir: async () => {},
  atomicWriteText: async (file: string, text: string) => { desk.files.set(file, text); },
  exists: async (file: string) => desk.files.has(file),
  readTextFile: async (file: string) => desk.files.get(file)!,
  remove: async (file: string) => { desk.files.delete(file); },
} }));
// No run of the conversation is in progress on this computer when it moves.
vi.mock('@/core/agent/agentLoopRunner', () => ({ findHandoffRunSessions: () => [], runAgentLoopDispatched: vi.fn() }));
vi.mock('@/core/sidecar/sidecarManager', () => ({ request: vi.fn() }));

beforeAll(async () => {
  await fs.mkdir(scratch, { recursive: true });
  await buildWorker({ outfile: workerPath });
}, 60_000);

describe('a conversation of this computer in the cloud', () => {
  let fixture: RunFixture;
  let session: FileSession;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(NOW);
    const database = pendingDatabase();
    vi.stubGlobal('__ABU_SHELL__', { cloud: async (action: string, request: Record<string, unknown>) => ({
      ok: true, value: action.startsWith('inputs.') ? database.dispatch(action, request) : NO_RECORDS[action]!(request),
    }) });
    resetGoalDriverForTest();
    desk.files.clear();
    useHandoffStore.setState({ conversations: {}, moveBacks: {}, handOvers: {}, epochs: {}, sent: {}, serverConversations: {} });
    useCloudTaskStore.setState({ links: {}, writeBackTurns: {}, conversations: {}, sends: {}, needsFolder: {}, resultFiles: {} });
  });

  afterEach(async () => {
    await session?.close();
    await fixture?.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function open(answers: Parameters<typeof script>[0]) {
    fixture = await startRunFixture({ workerPath, scratch, answer: script(answers) });
    const router = new MethodRouter();
    registerTaskMethods(router, createTasks(fixture.store, () => fixture.service));
    registerHandoffMethods(router, fixture.store, () => fixture.service, fixture.events, async () => []);
    registerSnapshotMethod(router, fixture.store, () => fixture.service);
    session = await openFileSession(fixture.store, { router, events: fixture.events });
    desk.serverId = session.identity.serverId;
    desk.deviceId = session.device.deviceId;
    desk.call = session.client.call.bind(session.client) as typeof desk.call;
    // As connection.ts answers once the session said hello.
    desk.clock = () => session.client.hello ? { hello: session.client.hello, correction: session.client.clockCorrection } : null;
    // The desktop's subscription (connection.ts): lines of a conversation refresh its copy here.
    await session.client.subscribe(null, (event) => {
      if (event.type === 'conversation.lines' || event.type === 'conversation.mirrorChanged') {
        void followConversationLines(desk.serverId, event);
      }
    });
  }

  /** A conversation of this computer, in the store, the index and its ledger file. */
  async function conversation(id: string, messages: Message[], title = 'Report') {
    const meta: ConversationMeta = {
      id, title, createdAt: NOW, updatedAt: NOW, lastUserMessageAt: NOW, messageCount: messages.length, workspacePath: null, model: MODEL,
    };
    desk.index = { [id]: meta };
    const ledger = createConversationPaths('/Users/testuser/.abu').messagesPath(id);
    desk.files.set(ledger, messages.map((message) => JSON.stringify(message) + '\n').join(''));
    useChatStore.setState({
      conversationIndex: { [id]: meta },
      conversations: { [id]: { ...meta, messages, status: 'idle' } },
      activeConversationId: id,
    });
  }

  const shown = (id: string) => useChatStore.getState().conversations[id]!.messages.map((message) => [message.role, message.content]);
  const runsEnded = (cloudId: string, count: number) => () => {
    const runs = runsOf(fixture.store, cloudId);
    return runs.length === count && runs.every((run) => run.state === 'finished' || run.state === 'failed');
  };

  async function showsInConversation(id: string, entry: [string, string]) {
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(0);
      expect(shown(id)).toContainEqual(entry);
    }, { timeout: 10_000 });
  }

  it('shows what Abu replied to a cloud task sent from it, with the message it sent once', async () => {
    await open({ TASK_REPORT: ['CLOUD_REPLY_MARKER'] });
    const sent: Message = { id: 'sent', role: 'user', content: 'TASK_REPORT', timestamp: NOW };
    await conversation('local-report', [sent]);

    const { conversationId: cloudId } = await session.client.call('tasks.create', {
      conversationId: randomUUID(), messageId: sent.id, message: 'TASK_REPORT', permissionMode: 'standard', model: MODEL,
      attachmentsDigest: createHash('sha256').update(attachmentsDigestSource([])).digest('hex'),
      workspace: { kind: 'empty' }, origin: { deviceId: desk.deviceId }, clientRequestId: randomUUID(),
    });
    joinConversation('local-report', cloudId, desk.serverId, undefined, undefined);
    await keepCloudTaskConversation('local-report', cloudId, lineOf(cloudConnection.getSnapshot())!);
    expect(useCloudTaskStore.getState().links['local-report']).toEqual({ cloudId, serverId: desk.serverId });
    await until(fixture, runsEnded(cloudId, 1));
    await showsInConversation('local-report', ['assistant', 'CLOUD_REPLY_MARKER']);
    expect(shown('local-report').filter(([role, content]) => role === 'user' && content === 'TASK_REPORT')).toHaveLength(1);
  }, 30_000);

  /** The conversation is in the cloud, as a finished move leaves it (`moveToCloud.ts`). */
  async function givenToCloud(id: string) {
    const { serverId, deviceId } = desk;
    const requestId = FIRST_REQUEST;
    const packet = packConversation({
      formatVersion: 1, files: await readConversationFiles(desk.index[id]), goal: null, todos: [], plannedSteps: [], permissionMode: 'standard', unfinishedTurn: true,
    });
    await session.client.call('handoff.toCloud', {
      conversationId: id, locationRevision: 0, origin: { deviceId }, clientRequestId: requestId, package: packet, packageSha256: digestOfPackage(packet),
    });
    await setReadOnly(id, true);
    setSent(id, { serverId, deviceId, requestId, queuedInputs: [], messageCount: desk.index[id].messageCount });
    await refreshCloudCopy(id);
  }

  it('titles the first reply completed after a move to the cloud', async () => {
    await open({ '<first_message>': ['Weekly summary'], HANDED_REPORT: ['Completed report'] });
    await conversation('weekly', [{ id: 'first', role: 'user', content: 'HANDED_REPORT', timestamp: NOW }], 'HANDED_REPORT');
    await givenToCloud('weekly');
    await until(fixture, runsEnded('weekly', 1));
    const list = await session.client.call('conversations.list', {});
    expect(list.items.find(item => item.id === 'weekly')?.title).toBe('Weekly summary');
  }, 30_000);

  it('shows what Abu replied in the cloud to a conversation moved there, and to a message sent to it afterwards, each once', async () => {
    await open({ HANDED_NOTES: ['CONTINUED_MARKER', 'FOLLOW_UP_MARKER'] });
    await conversation('notes', [
      { id: 'first', role: 'user', content: 'HANDED_NOTES', timestamp: NOW },
      { id: 'reply', role: 'assistant', content: 'LOCAL_REPLY', timestamp: NOW },
    ]);

    await givenToCloud('notes');
    const records = { snapshot: cloudConnection.getSnapshot(), handoff: useHandoffStore.getState(), cloudTasks: useCloudTaskStore.getState() };
    const cloudId = cloudConversationOf('notes', records)!;
    expect(cloudId).toBe('notes');
    await until(fixture, runsEnded(cloudId, 1));
    await showsInConversation('notes', ['assistant', 'CONTINUED_MARKER']);
    expect(useChatStore.getState().conversations.notes.messages.filter(message => !message.isSystem)
      .map(message => message.role)).not.toContain('system');

    // A message typed afterwards goes to the server as ChatView sends it.
    await cloudConnection.on(lineOf(cloudConnection.getSnapshot())!).call('tasks.send', { conversationId: cloudId, message: 'HANDED_NOTES again', clientRequestId: FOLLOW_UP_REQUEST });
    await until(fixture, runsEnded(cloudId, 2));
    await showsInConversation('notes', ['assistant', 'FOLLOW_UP_MARKER']);
    const texts = shown('notes');
    for (const text of ['HANDED_NOTES', 'HANDED_NOTES again', 'LOCAL_REPLY', 'CONTINUED_MARKER', 'FOLLOW_UP_MARKER']) {
      expect(texts.filter(([, content]) => content === text)).toHaveLength(1);
    }
  }, 30_000);
});
