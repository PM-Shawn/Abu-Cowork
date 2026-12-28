// @vitest-environment happy-dom
import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createConversationPaths } from '@/core/session/conversationPaths';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { createMemoryConversationFs } from '@/test/conversationWriterMemoryFs';
import { startCloudDesk } from '@/test/cloudDesk';
import { recordlessShell } from '@/test/recordlessShell';
import { setSetting } from '../../../server/src/store/settings';
import { startAutomationConnection } from './automationConnection';
import { CloudDisconnectedError, CloudRequestTimeoutError, COPY_REQUEST_TIMEOUT_MS } from './client';
import { cloudConnection } from './connection';
import { useHandoffStore } from './handoff';
import { isConnectionLoss } from './bridge';
// Loaded before a connection starts: the test runner gives a second import of a module that is still loading its unfinished exports.
import './leftLine';
import { showServerConversations } from './serverConversations';
import { readServerStarted } from './serverStartedRecord';

// The conversations a server started, as this computer shows them over its real connection:
// the desktop's `CloudConnection`, `CloudClient`, conversation storage and stores against the
// real server session, methods, RunService and SQLite (`@/test/cloudDesk`).

const desk = await vi.hoisted(async () => (await import('@/test/cloudDeskFiles')).newDesk());
vi.mock('./connection', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./connection')>();
  const { deskConnection } = await import('@/test/cloudDeskFiles');
  return { ...actual, cloudConnection: deskConnection(desk, actual.CloudConnection) };
});
vi.mock('@/core/session/conversationFsRenderer', async () => ({ rendererConversationFs: (await import('@/test/cloudDeskFiles')).deskFiles(desk) }));
vi.mock('./bridge', async (importOriginal) => ({ ...await importOriginal<typeof import('./bridge')>(), isCloudAvailable: () => true }));
// No run of a conversation is in progress on this computer.
vi.mock('@/core/agent/agentLoopRunner', () => ({ findHandoffRunSessions: () => [], runAgentLoopDispatched: vi.fn() }));
vi.mock('@/core/sidecar/sidecarManager', () => ({ request: vi.fn() }));

const NOW = new Date('2026-12-14T08:00:00Z').getTime();
const INDEX = createConversationPaths('/Users/testuser/.abu').indexFilePath();
const ledgerOf = (id: string) => createConversationPaths('/Users/testuser/.abu').messagesPath(id);
const line = (id: string, text: string) => JSON.stringify({ id, role: 'assistant', content: text, timestamp: NOW }) + '\n';

let cloud: Awaited<ReturnType<typeof startCloudDesk>>;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  localStorage.clear();
  desk.fs = createMemoryConversationFs();
  desk.indexRead = null;
  desk.fullDisk.clear();
  desk.heldWrites.clear();
  desk.waitingWrites.clear();
  vi.mocked(invoke).mockReset().mockResolvedValue(null);
  vi.stubGlobal('__ABU_SHELL__', recordlessShell());
  useChatStore.setState({ conversationIndex: {}, conversations: {} });
  useCloudTaskStore.setState({ links: {} });
  useHandoffStore.setState({ conversations: {}, moveBacks: {}, handOvers: {}, sent: {}, serverConversations: {} });
  cloud = await startCloudDesk(desk, NOW);
});

afterEach(async () => {
  await cloud.close();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const session = () => cloudConnection.automationSession()!;
const sidebar = () => useChatStore.getState().conversationIndex;
const offline = () => vi.waitFor(() => expect(cloudConnection.getSnapshot().status).toBe('offline'));
const connected = () => vi.waitFor(() => expect(cloudConnection.getSnapshot().status).toBe('connected'));
/** The network drops the link and the desktop connects again after its first wait. */
async function reconnect() {
  cloud.cut();
  await offline();
  await vi.advanceTimersByTimeAsync(1_000);
  await connected();
}

describe('the conversations the server started, over the real connection', () => {
  it('shows a scheduled run once connected, with the run settings a new task gets when it has none of its own', async () => {
    cloud.scheduled('weekly-1', line('reply', 'Weekly report ready.'));
    startAutomationConnection();
    await vi.waitFor(() => expect(sidebar()['weekly-1']).toMatchObject({ readOnly: true, messageCount: 1, permissionMode: 'smart' }));
    expect(useCloudTaskStore.getState().links['weekly-1']).toEqual({ cloudId: 'weekly-1', serverId: cloud.paired.serverId });
    expect(useHandoffStore.getState().conversations['weekly-1']).toBe('cloud');
  });

  it('shows what another computer has in the cloud, and leaves out what this computer sent or has under another id', async () => {
    const laptop = await cloud.otherComputer('Laptop');
    cloud.sentBy(laptop.device.deviceId, 'laptop-1', line('reply', 'Trip planned.'));
    cloud.sentBy(laptop.device.deviceId, 'laptop-2', line('reply', 'Budget ready.'));
    cloud.sentBy(cloud.paired.deviceId, 'own-1', line('reply', 'Notes sorted.'));
    useHandoffStore.setState({ serverConversations: { 'copy-2': { serverId: cloud.paired.serverId, conversationId: 'laptop-2' } } });
    await cloudConnection.start();
    await showServerConversations(session());
    expect(sidebar()['laptop-1']).toMatchObject({ readOnly: true, messageCount: 1 });
    expect(useCloudTaskStore.getState().links['laptop-1']).toEqual({ cloudId: 'laptop-1', serverId: cloud.paired.serverId });
    expect(Object.keys(sidebar())).toEqual(['laptop-1']);
    expect(Object.keys(readServerStarted(cloud.paired)!.conversations)).toEqual(['laptop-1']);
  });

  it('gives way to the computer that takes a conversation from the cloud, and keeps a copy with words of the person', async () => {
    await cloud.close();
    cloud = await startCloudDesk(desk, NOW, { followEvents: true });
    const laptop = await cloud.otherComputer('Laptop');
    for (const id of ['laptop-3', 'typed-3']) cloud.sentBy(laptop.device.deviceId, id, line('reply', 'Trip planned.'));
    startAutomationConnection();
    await vi.waitFor(() => expect(Object.keys(sidebar()).sort()).toEqual(['laptop-3', 'typed-3']));
    await vi.waitFor(() => expect(Object.values(readServerStarted(cloud.paired)!.conversations)
      .filter(({ revision }) => revision !== undefined)).toHaveLength(2));
    vi.stubGlobal('__ABU_SHELL__', { cloud: async (action: string, request: Record<string, unknown> = {}) => (
      action === 'inputs.list' && request.localConversationId === 'typed-3' ? { ok: true, value: [{}] } : recordlessShell().cloud(action, request)) });

    cloud.store.db.prepare("UPDATE conversations SET location='device',device_id=?").run(laptop.device.deviceId);
    cloud.events.publishEvent('conversation.mirrorChanged', 'laptop-3', { conversationId: 'laptop-3', receivedLines: 1 });
    await vi.waitFor(() => expect(readServerStarted(cloud.paired)!.conversations).toEqual({}));
    expect(useCloudTaskStore.getState().links).toEqual({});
    expect(Object.keys(sidebar())).toEqual(['typed-3']);
    const onDisk = JSON.parse(await desk.fs.readTextFile(INDEX)).entries;
    expect(onDisk).toHaveProperty('typed-3');
    expect(onDisk).not.toHaveProperty('laptop-3');
    expect(await desk.fs.exists(ledgerOf('laptop-3'))).toBe(false);
  });

  it('shows the task another computer sends while this one is connected, once it runs', async () => {
    await cloud.close();
    cloud = await startCloudDesk(desk, NOW, { followEvents: true });
    startAutomationConnection();
    await connected();
    await vi.waitFor(() => expect(cloud.sent('conversations.list').length).toBeGreaterThan(0));
    const laptop = await cloud.otherComputer('Laptop');
    cloud.sentBy(laptop.device.deviceId, 'laptop-4', line('reply', 'Trip planned.'));
    cloud.events.publishEvent('run.state', 'laptop-4', { conversationId: 'laptop-4', runId: 'run-4', inputId: 'message-4', state: 'running' });
    await vi.waitFor(() => expect(sidebar()['laptop-4']).toMatchObject({ readOnly: true }));
  });

  it('reads a conversation the server changed while this computer was away, whatever the server clock says', async () => {
    cloud.scheduled('weekly-2', line('reply', 'Weekly report ready.'));
    startAutomationConnection();
    await vi.waitFor(() => expect(sidebar()['weekly-2']).toMatchObject({ messageCount: 1 }));
    cloud.cut();
    await offline();
    // The server's clock is set back an hour before the run writes again.
    cloud.clock.advance(-3_600_000);
    cloud.write('weekly-2', line('more', 'Numbers checked.'));
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(sidebar()['weekly-2']).toMatchObject({ messageCount: 2 }));
  });

  it('runs one showing at a time: a second request waits for the first and both finish', async () => {
    cloud.scheduled('weekly-3', line('reply', 'Weekly report ready.'));
    await cloudConnection.start();
    const release = cloud.hold('conversations.list');
    const first = showServerConversations(session());
    const second = showServerConversations(session());
    await vi.waitFor(() => expect(cloud.sent('conversations.list')).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(0);
    expect(cloud.sent('conversations.list')).toHaveLength(1);
    release();
    await expect(first).resolves.toBeUndefined();
    await expect(second).resolves.toBeUndefined();
    expect(cloud.sent('conversations.list')).toHaveLength(2);
    // The second found the copy in place and read nothing again.
    expect(cloud.sent('conversations.snapshot')).toHaveLength(1);
    expect(sidebar()['weekly-3']).toMatchObject({ readOnly: true });
  });

  it('enters a conversation in the sidebar after its index entry could not be written, before counting it as read', async () => {
    cloud.scheduled('weekly-4', line('reply', 'Weekly report ready.'));
    await cloudConnection.start();
    desk.fullDisk.add(INDEX);
    await expect(showServerConversations(session())).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(sidebar()['weekly-4']).toBeUndefined();
    // Space is freed; the same app shows it again.
    await showServerConversations(session());
    expect(sidebar()['weekly-4']).toMatchObject({ readOnly: true, messageCount: 1 });
    expect(useCloudTaskStore.getState().links['weekly-4']).toEqual({ cloudId: 'weekly-4', serverId: cloud.paired.serverId });
  });

  it('reports a write that failed before the connection ended, and leaves the rest to the next connection', async () => {
    cloud.scheduled('first-5', line('one', 'First report.'), NOW);
    cloud.scheduled('second-5', line('two', 'Second report.'), NOW - 1);
    await cloudConnection.start();
    desk.fullDisk.add(INDEX);
    const release = cloud.hold('conversations.snapshot', 'second-5');
    const showing = showServerConversations(session()).then(() => undefined, (error: unknown) => error);
    await vi.waitFor(() => expect(cloud.sent('conversations.snapshot').map((params) => params.conversationId)).toEqual(['first-5', 'second-5']));
    cloud.cut();
    release();
    expect(await showing).toMatchObject({ code: 'ENOSPC' });
    expect(sidebar()['second-5']).toBeUndefined();
  });

  it('leaves a conversation that moves back to this computer alone, and reads it again once the move has ended', async () => {
    cloud.scheduled('weekly-6', line('reply', 'Weekly report ready.'));
    await cloudConnection.start();
    await showServerConversations(session());
    useHandoffStore.setState({ conversations: { 'weekly-6': 'waitingForDeviceBoundary' }, moveBacks: { 'weekly-6': { opId: 'move' } } });
    cloud.write('weekly-6', line('more', 'Numbers checked.'));
    await showServerConversations(session());
    expect(useHandoffStore.getState().conversations['weekly-6']).toBe('waitingForDeviceBoundary');
    expect(sidebar()['weekly-6']).toMatchObject({ messageCount: 1 });
    useHandoffStore.setState({ conversations: { 'weekly-6': 'cloud' }, moveBacks: {} });
    // The line written while the move waited was not read: the next showing reads it.
    await showServerConversations(session());
    expect(sidebar()['weekly-6']).toMatchObject({ messageCount: 2 });
  });

  it('counts a changed copy as read only once its index entry is written', async () => {
    cloud.scheduled('weekly-11', line('reply', 'Weekly report ready.'));
    await cloudConnection.start();
    await showServerConversations(session());
    cloud.write('weekly-11', line('more', 'Numbers checked.'));
    desk.fullDisk.add(INDEX);
    await expect(showServerConversations(session())).rejects.toMatchObject({ code: 'ENOSPC' });
    // Space is freed; the next showing reads it again, and the index on disk has both messages.
    await showServerConversations(session());
    expect(JSON.parse(await desk.fs.readTextFile(INDEX)).entries['weekly-11']).toMatchObject({ messageCount: 2 });
  });

  it('reads a copy again once the run settings the computers synced change what it shows', async () => {
    cloud.scheduled('weekly-9', line('reply', 'Weekly report ready.'));
    await cloudConnection.start();
    await showServerConversations(session());
    expect(sidebar()['weekly-9']).toMatchObject({ permissionMode: 'smart' });
    // Another computer chose another permission mode for new tasks, which the conversation takes.
    const laptop = await cloud.otherComputer('Laptop');
    await cloud.sync(laptop.device.deviceId, { language: 'en-US', permissionMode: 'autonomous' });
    await showServerConversations(session());
    expect(sidebar()['weekly-9']).toMatchObject({ permissionMode: 'autonomous' });
  });

  it('leaves a copy whose first writing ends after this computer was unpaired out of the cloud', async () => {
    cloud.scheduled('weekly-12', line('reply', 'Weekly report ready.'));
    await cloudConnection.start();
    const written = Promise.withResolvers<void>();
    desk.heldWrites.set(ledgerOf('weekly-12'), written.promise);
    const showing = showServerConversations(session()).then(() => undefined, (error: unknown) => error);
    await vi.waitFor(() => expect(desk.waitingWrites).toContain(ledgerOf('weekly-12')));
    await cloudConnection.removeDevice(cloudConnection.currentLine(), cloud.paired.deviceId);
    written.resolve();
    expect(isConnectionLoss(await showing)).toBe(true);
    expect(readServerStarted(cloud.paired)).toBeUndefined();
    expect(useCloudTaskStore.getState().links['weekly-12']).toBeUndefined();
    expect(useHandoffStore.getState().conversations['weekly-12']).toBeUndefined();
    expect(sidebar()['weekly-12']).toMatchObject({ readOnly: true });
  });

  it('ends a request the server never answers after its wait, and goes on with the other conversations', async () => {
    cloud.scheduled('first-13', line('one', 'First report.'), NOW);
    cloud.scheduled('second-13', line('two', 'Second report.'), NOW - 1);
    await cloudConnection.start();
    // The answer to the first copy does not come, and the connection stays.
    const releaseCopy = cloud.hold('conversations.snapshot', 'first-13');
    const showing = showServerConversations(session()).then(() => undefined, (error: unknown) => error);
    await vi.waitFor(() => expect(cloud.sent('conversations.snapshot')).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(COPY_REQUEST_TIMEOUT_MS);
    expect(await showing).toBeInstanceOf(CloudRequestTimeoutError);
    expect(sidebar()['first-13']).toBeUndefined();
    expect(sidebar()['second-13']).toMatchObject({ readOnly: true });
    // A list that does not come ends the same way, and the showing after it goes on.
    const releaseList = cloud.hold('conversations.list');
    const listing = showServerConversations(session()).then(() => undefined, (error: unknown) => error);
    const next = showServerConversations(session());
    await vi.waitFor(() => expect(cloud.sent('conversations.list')).toHaveLength(2));
    await vi.advanceTimersByTimeAsync(COPY_REQUEST_TIMEOUT_MS);
    expect(await listing).toBeInstanceOf(CloudRequestTimeoutError);
    await vi.waitFor(() => expect(cloud.sent('conversations.list')).toHaveLength(3));
    // The late answers reach requests that ended; the showing under way reads the copy.
    releaseCopy();
    releaseList();
    await expect(next).resolves.toBeUndefined();
    expect(sidebar()['first-13']).toMatchObject({ readOnly: true, messageCount: 1 });
    expect(cloudConnection.getSnapshot().status).toBe('connected');
  });

  it('removes the copies of conversations deleted on the server while this computer was away, their commands stopped first', async () => {
    cloud.scheduled('weekly-14', line('reply', 'Weekly report ready.'));
    cloud.scheduled('weekly-15', line('reply', 'Weekly report ready.'));
    cloud.scheduled('weekly-16', line('reply', 'Weekly report ready.'));
    await cloudConnection.start();
    await showServerConversations(session());
    const stopped: Array<{ id: string; listed: boolean }> = [];
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command !== 'background_command_stop_conversation') return;
      const id = (args as { conversationId: string }).conversationId;
      stopped.push({ id, listed: sidebar()[id] !== undefined });
    });
    cloud.cut();
    await offline();
    // Another computer deletes one; the server holds no record of another any more.
    const laptop = await cloud.otherComputer('Laptop');
    await laptop.client.call('conversations.delete', { id: 'weekly-14', clientRequestId: '00000000-0000-4000-8000-0000000000d1' });
    cloud.store.db.prepare("DELETE FROM conversations WHERE id='weekly-15'").run();
    await vi.advanceTimersByTimeAsync(1_000);
    await connected();
    await showServerConversations(session());
    expect(sidebar()['weekly-14']).toBeUndefined();
    expect(sidebar()['weekly-15']).toBeUndefined();
    expect(sidebar()['weekly-16']).toMatchObject({ readOnly: true });
    expect(stopped).toEqual([{ id: 'weekly-14', listed: true }, { id: 'weekly-15', listed: true }]);
    expect(Object.keys(readServerStarted(cloud.paired)!.conversations)).toEqual(['weekly-16']);
  });

  it('reads the new lines of a copy from the events the connection follows, and removes the copy once the server no longer gives it', async () => {
    await cloud.close();
    cloud = await startCloudDesk(desk, NOW, { followEvents: true });
    cloud.scheduled('weekly-10',line('reply', 'Weekly report ready.'));
    await cloudConnection.start();
    await showServerConversations(session());
    expect(sidebar()['weekly-10']).toMatchObject({ messageCount: 1 });
    cloud.write('weekly-10', line('more', 'Numbers checked.'));
    cloud.events.publishEvent('conversation.lines', 'weekly-10', { conversationId: 'weekly-10', fromLine: 1, lines: [
      { id: 'more', role: 'assistant', content: 'Numbers checked.', timestamp: NOW },
    ] });
    await vi.waitFor(() => expect(sidebar()['weekly-10']).toMatchObject({ messageCount: 2 }));
    // Another computer deletes it; the next change the server tells of finds no copy to give.
    const laptop = await cloud.otherComputer('Laptop');
    await laptop.client.call('conversations.delete', { id: 'weekly-10', clientRequestId: '00000000-0000-4000-8000-0000000000d2' });
    cloud.events.publishEvent('conversation.mirrorChanged', 'weekly-10', { conversationId: 'weekly-10', receivedLines: 2 });
    await vi.waitFor(() => expect(sidebar()['weekly-10']).toBeUndefined());
    expect(useCloudTaskStore.getState().links['weekly-10']).toBeUndefined();
  });

  it('takes every copy out of the cloud on unpairing, one whose reading under the server\'s new data failed included', async () => {
    cloud.scheduled('weekly-7', line('reply', 'Weekly report ready.'));
    await cloudConnection.start();
    await showServerConversations(session());
    // A backup is restored on the server: its data changes.
    setSetting(cloud.store, 'dataEpoch', 'restored');
    await reconnect();
    desk.fullDisk.add(ledgerOf('weekly-7'));
    await expect(showServerConversations(session())).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(useCloudTaskStore.getState().links['weekly-7']).toEqual({ cloudId: 'weekly-7', serverId: cloud.paired.serverId });
    await cloudConnection.removeDevice(cloudConnection.currentLine(), cloud.paired.deviceId);
    expect(cloudConnection.getSnapshot().status).toBe('unpaired');
    expect(useCloudTaskStore.getState().links['weekly-7']).toBeUndefined();
    expect(useHandoffStore.getState().conversations['weekly-7']).toBeUndefined();
    expect(sidebar()['weekly-7']).toMatchObject({ readOnly: true });
  });

  it('says the connection ended for a lost connection, and the next connection shows the conversations', async () => {
    cloud.scheduled('weekly-8', line('reply', 'Weekly report ready.'));
    await cloudConnection.start();
    const release = cloud.hold('conversations.snapshot');
    const showing = showServerConversations(session()).then(() => undefined, (error: unknown) => error);
    await vi.waitFor(() => expect(cloud.sent('conversations.snapshot')).toHaveLength(1));
    cloud.cut();
    release();
    expect(await showing).toBeInstanceOf(CloudDisconnectedError);
    await vi.advanceTimersByTimeAsync(1_000);
    await connected();
    await showServerConversations(session());
    expect(sidebar()['weekly-8']).toMatchObject({ readOnly: true });
  });
});
