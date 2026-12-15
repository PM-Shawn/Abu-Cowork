// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { useChatStore } from '@/stores/chatStore';
import { startCloudDesk } from '@/test/cloudDesk';
import { CloudDisconnectedError } from './client';
import { cloudConnection } from './connection';
import { connectionChanged, showServerConversations } from './serverConversations';

// The app starts with its conversation index not read yet, and the connection ends while the
// conversations the server started are being shown (`@/test/cloudDesk`). Its own file: the
// index is read once per app, and here that first read is the one held.

const startup = vi.hoisted(() => Promise.withResolvers<void>());
const desk = await vi.hoisted(async () => {
  const { newDesk } = await import('@/test/cloudDeskFiles');
  return { ...newDesk(), indexRead: startup.promise };
});
vi.mock('./connection', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./connection')>();
  const { deskConnection } = await import('@/test/cloudDeskFiles');
  return { ...actual, cloudConnection: deskConnection(desk, actual.CloudConnection) };
});
vi.mock('@/core/session/conversationFsRenderer', async () => ({ rendererConversationFs: (await import('@/test/cloudDeskFiles')).deskFiles(desk) }));
// No run of a conversation is in progress on this computer.
vi.mock('@/core/agent/agentLoopRunner', () => ({ findHandoffRunSessions: () => [], runAgentLoopDispatched: vi.fn() }));
vi.mock('@/core/sidecar/sidecarManager', () => ({ request: vi.fn() }));

const NOW = new Date('2026-12-14T08:00:00Z').getTime();

afterEach(() => { vi.useRealTimers(); });

it('says the connection ended when it ends while this computer reads its own conversation index', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const cloud = await startCloudDesk(desk, NOW);
  try {
    cloud.scheduled('weekly', JSON.stringify({ id: 'reply', role: 'assistant', content: 'Weekly report ready.', timestamp: NOW }) + '\n');
    await cloudConnection.start();
    const showing = showServerConversations(cloudConnection.automationSession()!).then(() => undefined, (error: unknown) => error);
    // The list is read, and the showing waits for the index with the app's own first read.
    await vi.waitFor(() => expect(desk.indexWaits).toBe(2));
    cloud.cut();
    await vi.waitFor(() => expect(cloudConnection.getSnapshot().status).toBe('offline'));
    desk.indexRead = null;
    startup.resolve();
    const failure = await showing;
    expect(failure).toBeInstanceOf(CloudDisconnectedError);
    expect(connectionChanged(failure)).toBe(true);
    // The next connection shows it.
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(cloudConnection.getSnapshot().status).toBe('connected'));
    await showServerConversations(cloudConnection.automationSession()!);
    expect(useChatStore.getState().conversationIndex.weekly).toMatchObject({ readOnly: true });
  } finally { await cloud.close(); }
});
