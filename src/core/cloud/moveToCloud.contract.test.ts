// @vitest-environment happy-dom
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { InputAttachment } from '@abu/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findHandoffRunSessions, runAgentLoopDispatched } from '@/core/agent/agentLoopRunner';
import { getConversationReader, setConversationReader } from '@/core/agent/ports/conversationReader';
import { installDesktopRunPorts } from '@/core/ports/desktopPorts';
import * as permissions from '@/core/agent/permissionBridge';
import * as approvals from '@/core/agent/ports/approvalBridge';
import {
  drainQueuedInputs, enqueueUserInput, enqueueUserInputWithId, getQueuedInputs, isUserInputQueuePaused, pauseUserInputQueue, setQueueReadOnly,
} from '@/core/agent/userInputQueue';
import { armGoal, clearGoalActivation, isGoalArmed } from '@/core/goal/goalActivation';
import { installDesktopGoalPorts } from '@/core/goal/desktopPorts';
import { publishPluginActivation } from '@/core/plugin/activationPolicy';
import { rendererConversationFs } from '@/core/session/conversationFsRenderer';
import { createConversationPaths } from '@/core/session/conversationPaths';
import { flushIndex, loadIndex, removeIndexEntry, updateIndexEntry } from '@/core/session/conversationStorage';
import { MISSING_NOTE, SPILL_NOTE_ENDING } from '@/core/session/toolResultFileReference';
import { getI18n } from '@/i18n';
import { useChatStore, waitForConversationPersistence } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useDiscoveryStore } from '@/stores/discoveryStore';
import { useTeamStore, type Team } from '@/stores/teamStore';
import { useToastStore } from '@/stores/toastStore';
import { cloudImageEdit } from '@/test/cloudImageEdit';
import { expert, hireExperts } from '@/test/teamExperts';
import { createMemoryConversationFs } from '@/test/conversationWriterMemoryFs';
import { scriptedConnection } from '@/test/cloudLink';
import { operationDesk } from '@/test/operationDesk';
import type { Message } from '@/types';
import { registerCoreMethods } from '../../../server/src/link/coreMethods';
import { imageEditOf, recordImageEdit } from '../../../server/src/daemon/imageEdits';
import { addInput, findInput } from '../../../server/src/daemon/inputs';
import { conversationDirectory } from '../../../server/src/daemon/runState';
import { ID, openConversation } from '../../../server/src/daemon/testing/conversationFixture';
import { fileTransport, memoryBulk } from '../../../server/src/daemon/testing/fileServer';
import { registerTeamMethods, syncTeams } from '../../../server/src/daemon/teams';
import { createUploads, registerUploadMethods } from '../../../server/src/daemon/uploads';
import { workspaceDirectory } from '../../../server/src/daemon/workspaces';
import { TransferRegistry } from '../../../server/src/link/transfers';
import { getSetting, locationRevisionKey, setSetting } from '../../../server/src/store/settings';
import { testStore } from '../../../server/src/testing/fixtures';
import { CloudHostError } from './bridge';
import type { CloudTransport } from './client';
import { watchSends } from './cloudSend';
import type { DataLine } from './dataLine';
import { useHandoffStore } from './handoffStore';
import { holdUntilSendsRead, isCloudSendUnfinished, trackLocalDispatch } from './localDispatchHandoff';
import { moveBackToThisComputer } from './moveBack';
import { leaveOtherLines } from './leftLine';
import { cancelMoveToCloud, moveToCloud } from './moveToCloud';
import { operationHandlers } from './operationHandlers';
import { startRound } from './operationRounds';
import { restorePendingInputs, savePausedInputs } from './opRunner';

const disk = await vi.hoisted(async () => (await import('@/test/cloudDeskFiles')).newDesk());
vi.mock('./connection', async (original) => {
  const actual = await original<typeof import('./connection')>();
  const { deskConnection } = await import('@/test/cloudDeskFiles');
  return { ...actual, cloudConnection: deskConnection(disk, actual.CloudConnection) };
});
vi.mock('@/core/session/conversationFsRenderer', async () => ({ rendererConversationFs: (await import('@/test/cloudDeskFiles')).deskFiles(disk) }));
vi.mock('@/core/agent/agentLoopRunner', () => ({ findHandoffRunSessions: vi.fn(() => []), runAgentLoopDispatched: vi.fn() }));
const sidecar = vi.hoisted(() => ({ request: vi.fn(async (_method: string, _params: object) => ({ accepted: true })) }));
vi.mock('@/core/sidecar/sidecarManager', () => sidecar);

const sha256 = (data: string) => createHash('sha256').update(data).digest('hex');
const deskReader = getConversationReader();
const FIRST: Message = { id: 'first', role: 'user', content: 'Collect the notes', timestamp: 1 };
const GOAL = {
  id: 'goal-1', revision: 1, objective: 'Audit reports', phase: 'active', maxRounds: 5, roundsStarted: 1,
  consecutiveIdleRounds: 0, elapsedMs: 0, createdAt: 1, updatedAt: 1,
} as const;

/** A conversation goes to the cloud, through the server's methods and this computer's records. Only the worker and the agent loop are stand-ins. */
describe('a conversation of this computer that moves to the cloud', { timeout: 60_000 }, () => {
  let cloud: Awaited<ReturnType<typeof openConversation>>;
  let served: ReturnType<typeof fileTransport>;
  let desk: ReturnType<typeof operationDesk>;
  let line: DataLine;
  let sends: ReturnType<typeof watchSends>;
  /** While set, the connection ends with the answer to this method, which nobody reads. */
  let lost: string | null;
  /** What happens on the server right before it gets the next request of a method. */
  let before: Record<string, () => void>;
  let reachable: boolean;
  /** The requests that left this computer. */
  let asked: { method: string; text: string }[];
  let freeBytes: number;
  let cut: () => void;
  let prepareRuns: () => Promise<void>;

  const network: CloudTransport = {
    async open(server) {
      if (!reachable) throw new CloudHostError('unreachable', 'The server cannot be reached');
      const link = await served.transport.open(server);
      const methods = new Map<unknown, string>();
      cut = () => link.close();
      return {
        ...link,
        async send(text) {
          const { id, method } = JSON.parse(text) as { id: unknown; method: string };
          methods.set(id, method);
          asked.push({ method, text });
          const act = before[method];
          delete before[method];
          act?.();
          await link.send(text);
        },
        async read() {
          const lines = await link.read();
          if (!Array.isArray(lines) || !lines.some(text => lost && methods.get((JSON.parse(text) as { id: unknown }).id) === lost)) return lines;
          lost = null;
          link.close();
          return { closeCode: null };
        },
      };
    },
  };

  const entry = () => useChatStore.getState().conversationIndex[ID];
  const phase = () => useHandoffStore.getState().conversations[ID];
  const move = () => useHandoffStore.getState().handOvers[ID];
  const notices = () => useToastStore.getState().toasts.map(({ message }) => message);
  const queue = () => getQueuedInputs(ID);
  const settled = (state: 'cloud' | 'device') => vi.waitFor(() => {
    expect(desk.list()).toEqual([]);
    expect(phase()).toBe(state);
  }, { timeout: 15_000 });
  const answerLost = () => vi.waitFor(() => expect(lost).toBeNull(), { timeout: 15_000 });
  const times = (method: string) => asked.filter(request => request.method === method).length;
  const place = () => cloud.store.db.prepare('SELECT location, device_id AS device FROM conversations WHERE id = ?').get(ID);
  const onServer = (messageId: string) => findInput(cloud.store, ID, messageId);
  const waitsOnServer = () => cloud.store.db.prepare("SELECT message_id AS id, state FROM inputs WHERE conversation_id = ? AND state != 'ended' ORDER BY position").all(ID);
  const hold = () => cloud.store.db.prepare('SELECT hold FROM conversation_heads WHERE conversation_id = ?').get(ID)?.hold;
  const workspace = () => {
    const { kind, id } = cloud.store.db.prepare('SELECT workspace_kind AS kind, workspace_id AS id FROM conversations WHERE id = ?').get(ID)!;
    return workspaceDirectory(cloud.store.dataDir, kind as 'upload', String(id));
  };

  function open() {
    const connection = scriptedConnection({
      serverId: line.serverId, deviceId: line.deviceId, serverName: 'Cloud', serverEndpointId: served.identity.endpointId,
    }, desk.transport(network), {
      onConnected: (client, paired) => startRound(client, paired, {
        onEvent: listener => connection.onEvent(listener), handlers: operationHandlers, prepareRuns: () => prepareRuns(),
      }),
    });
    disk.connection = connection;
    sends = watchSends();
    holdUntilSendsRead(sends.ready);
    connection.start();
  }
  const connected = () => vi.waitFor(() => expect(disk.connection.getSnapshot().status).toBe('connected'), { timeout: 15_000 });

  /** The application quits and is opened again, with no server in reach. */
  async function reopened() {
    reachable = false;
    cut();
    sends.stop();
    disk.connection.stop();
    drainQueuedInputs(ID);
    setQueueReadOnly(ID);
    clearGoalActivation(ID);
    useHandoffStore.setState({ conversations: {}, moveBacks: {}, handOvers: {} });
    await desk.restart();
    open();
    await sends.ready;
    await restorePendingInputs();
  }

  /** The conversation as this computer has it. */
  async function written(more: Record<string, unknown> = {}, messages: Message[] = [FIRST]) {
    const meta = { id: ID, title: 'Notes', createdAt: 1, updatedAt: 2, messageCount: messages.length, workspacePath: null, ...more };
    await rendererConversationFs.mkdir(`/Users/testuser/.abu/conversations/${ID}`, { recursive: true });
    await rendererConversationFs.atomicWriteText(createConversationPaths('/Users/testuser/.abu').messagesPath(ID),
      messages.map(message => `${JSON.stringify(message)}\n`).join(''));
    await updateIndexEntry(meta as never);
    await flushIndex();
    useChatStore.setState({ conversationIndex: { [ID]: meta as never }, conversations: { [ID]: { ...meta, messages, status: 'idle' } as never } });
  }
  const waiting = (...ids: string[]) => { for (const id of ids) enqueueUserInputWithId(ID, id, `Words of ${id}`); };

  function filled(files: Record<string, string>) {
    const folder = desk.folder('Notes');
    for (const [name, text] of Object.entries(files)) writeFileSync(join(folder, name), text);
    return folder;
  }

  beforeEach(async () => {
    installDesktopGoalPorts();
    vi.mocked(runAgentLoopDispatched).mockReset().mockResolvedValue({ reason: 'completed', messageTaken: true } as never);
    vi.mocked(findHandoffRunSessions).mockReset().mockReturnValue([]);
    sidecar.request.mockReset().mockResolvedValue({ accepted: true });
    lost = null;
    prepareRuns = async () => {};
    before = {};
    reachable = true;
    asked = [];
    freeBytes = 64 * 1024 ** 3;
    disk.fs = createMemoryConversationFs();
    cloud = await openConversation(testStore());
    const transfers = new TransferRegistry(cloud.clock, () => freeBytes);
    registerUploadMethods(cloud.router, createUploads(cloud.store, transfers, () => freeBytes));
    registerTeamMethods(cloud.router, cloud.store);
    registerCoreMethods(cloud.router, { store: cloud.store, registry: cloud.registry, transfers, gate: () => undefined });
    served = fileTransport(cloud.store, { router: cloud.router, registry: cloud.registry, events: cloud.events, name: 'Laptop', capabilities: ['inputs', 'teams'] });
    line = { serverId: served.identity.serverId, deviceId: served.device.deviceId, dataEpoch: getSetting(cloud.store, 'dataEpoch')! };
    cloud.store.db.prepare("UPDATE conversations SET location = 'device', device_id = ?, origin_device_id = ? WHERE id = ?").run(line.deviceId, line.deviceId, ID);
    desk = operationDesk(line, () => memoryBulk(transfers, line.deviceId));
    await written();
    useHandoffStore.setState({ conversations: {}, moveBacks: {}, sent: {}, serverConversations: {}, writableOn: {}, handOvers: {} });
    useCloudTaskStore.setState({ links: {}, conversations: {}, goals: {}, sends: {}, offers: {}, messages: {}, needsFolder: {}, deletions: {}, deletedHere: {} });
    useToastStore.setState({ toasts: [] });
    open();
    await connected();
  });

  afterEach(async () => {
    sends.stop();
    disk.connection.stop();
    await waitForConversationPersistence(ID);
    drainQueuedInputs(ID);
    setQueueReadOnly(ID);
    clearGoalActivation(ID);
    await Promise.all(served.serving);
    await cloud.close();
    vi.restoreAllMocks();
  });

  it('is in the cloud, and its queue goes on there in order', async () => {
    const [next, later] = [randomUUID(), randomUUID()];
    waiting(next, later);
    await moveToCloud(ID);
    await settled('cloud');
    expect(place()).toEqual({ location: 'cloud', device: null });
    expect(entry()).toMatchObject({ readOnly: true });
    expect(move()).toBeUndefined();
    expect(useHandoffStore.getState().sent[ID]).toMatchObject({ ...line, conversationId: ID, queuedInputs: [{ id: next }, { id: later }] });
    expect(queue()).toEqual([]);
    await vi.waitFor(() => expect(cloud.workers).toHaveLength(1));
    expect(waitsOnServer()).toMatchObject([{ id: next }, { id: later, state: 'queued' }]);
    expect(readFileSync(join(conversationDirectory(cloud.store.dataDir, ID), 'messages.jsonl'), 'utf8')).toContain('Collect the notes');
    expect(notices()).toEqual([]);
  });

  it('leaves a queue on hold to the person', async () => {
    const next = randomUUID();
    waiting(next);
    pauseUserInputQueue(ID);
    await moveToCloud(ID);
    await settled('cloud');
    expect(waitsOnServer()).toEqual([{ id: next, state: 'waiting' }]);
    expect(hold()).toBe('user');
    expect(cloud.workers).toEqual([]);
  });

  it('goes on with the turn that stopped for the move, and stays idle without one', async () => {
    await written({}, [{ ...FIRST, runState: 'stoppedForHandoff' } as Message]);
    await moveToCloud(ID);
    await settled('cloud');
    await vi.waitFor(() => expect(cloud.workers).toHaveLength(1));
  });

  it('takes an armed goal along', async () => {
    await written({ goal: GOAL });
    armGoal(ID, GOAL.id, 1);
    let armedHere = true;
    before['handoff.toCloud'] = () => { armedHere = isGoalArmed(ID, GOAL.id); };
    await moveToCloud(ID);
    await settled('cloud');
    expect(armedHere).toBe(false);
    await vi.waitFor(() => expect(cloud.workers).toHaveLength(1));
  });

  it('takes its folder along', async () => {
    await written({ workspacePath: filled({ 'plan.txt': 'Monday' }) });
    await moveToCloud(ID);
    await settled('cloud');
    expect(readFileSync(join(workspace(), 'plan.txt'), 'utf8')).toBe('Monday');
  });

  /** A reply here whose result `one.txt` is a file, beside one that is gone. */
  async function withResults(more: Record<string, unknown> = {}) {
    const results = join(desk.home, 'conversations', ID, 'results');
    mkdirSync(results, { recursive: true });
    writeFileSync(join(results, 'one.txt'), 'All of one');
    await written(more, [FIRST, { id: 'reply', role: 'assistant', content: 'Done', timestamp: 2, toolCalls: ['one.txt', 'gone.txt'].map(name => ({
      id: name, name: 'run_command', input: {}, fullResultRef: { relPath: `results/${name}` },
      result: `Preview\n\n[The full output (140000 characters) is saved at /Users/testuser/.abu/conversations/${ID}/results/${name}. ${SPILL_NOTE_ENDING}`,
    })) }]);
  }
  const resultsArrived = () => {
    const directory = conversationDirectory(cloud.store.dataDir, ID);
    const ledger = readFileSync(join(directory, 'messages.jsonl'), 'utf8');
    expect(readFileSync(join(directory, 'results', 'one.txt'), 'utf8')).toBe('All of one');
    expect(ledger).toContain(`is saved at ${directory}/results/one.txt.`);
    expect(ledger).toContain(MISSING_NOTE);
    expect(existsSync(join(workspace(), '.abu-attachments', 'saved-results'))).toBe(false);
  };

  it('takes its saved results along, and says which one is not available', async () => {
    await withResults({ workspacePath: filled({ 'plan.txt': 'Monday' }) });
    await moveToCloud(ID);
    await settled('cloud');
    resultsArrived();
    expect(readFileSync(join(workspace(), 'plan.txt'), 'utf8')).toBe('Monday');
  });

  it('takes its saved results along without a folder, and after a lost answer', async () => {
    await withResults();
    lost = 'handoff.toCloud';
    await moveToCloud(ID);
    await settled('cloud');
    expect(times('handoff.toCloud')).toBe(2);
    resultsArrived();
  });

  it('takes no message while it is on its way, and starts nothing here', async () => {
    lost = 'handoff.toCloud';
    before['handoff.toCloud'] = () => { reachable = false; };
    waiting(randomUUID());
    await moveToCloud(ID);
    await answerLost();
    expect(isCloudSendUnfinished(ID)).toBe(true);
    expect(() => enqueueUserInput(ID, 'One more')).toThrow(getI18n().cloudRun.localDispatchUnavailable);
    await vi.waitFor(() => expect(move()).toMatchObject({ asked: true }));
    expect(entry()!.readOnly).not.toBe(true);
    reachable = true;
    await settled('cloud');
  });

  it('carries the files of a message that came from the cloud back there', async () => {
    const next = randomUUID();
    const folder = join(workspaceDirectory(cloud.store.dataDir, 'empty', ID), '.abu-attachments', next);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'table.txt'), 'a,b');
    const attachments: InputAttachment[] = [{ name: 'table.txt', size: 3, sha256: sha256('a,b') }];
    cloud.store.db.prepare("UPDATE conversations SET location = 'cloud', device_id = NULL WHERE id = ?").run(ID);
    writeFileSync(join(conversationDirectory(cloud.store.dataDir, ID), 'messages.jsonl'), `${JSON.stringify(FIRST)}\n`);
    addInput(cloud.store, ID, {
      messageId: next, source: 'user', hidden: false, content: 'Read the table', timestamp: 1, attachments,
      broughtBy: { deviceId: line.deviceId, requestId: randomUUID(), kind: 'send' },
    });
    cloud.store.db.prepare("INSERT OR IGNORE INTO conversation_heads(conversation_id, seq) VALUES(?, 0)").run(ID);
    cloud.store.db.prepare("UPDATE conversation_heads SET hold = 'user' WHERE conversation_id = ?").run(ID);
    useChatStore.setState({ conversationIndex: { [ID]: { ...entry(), readOnly: true } } });
    useHandoffStore.setState({ conversations: { [ID]: 'cloud' } });
    await moveBackToThisComputer(ID);
    await settled('device');
    await vi.waitFor(() => expect(queue()).toMatchObject([{ id: next }]));

    await moveToCloud(ID);
    await settled('cloud');
    expect(waitsOnServer()).toEqual([{ id: next, state: 'waiting' }]);
    expect(JSON.parse(String(onServer(next)!.body))).toMatchObject({ content: 'Read the table' });
    expect(readFileSync(join(workspace(), '.abu-attachments', next, 'table.txt'), 'utf8')).toBe('a,b');
  });

  it('carries an image edit that came from the cloud back there, as one the server has not sent', async () => {
    const next = randomUUID();
    const folder = join(workspaceDirectory(cloud.store.dataDir, 'empty', ID), '.abu-attachments', next);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'image-edit-source.png'), 'png');
    cloud.store.db.prepare("UPDATE conversations SET location = 'cloud', device_id = NULL WHERE id = ?").run(ID);
    writeFileSync(join(conversationDirectory(cloud.store.dataDir, ID), 'messages.jsonl'), `${JSON.stringify(FIRST)}\n`);
    addInput(cloud.store, ID, {
      messageId: next, source: 'user', hidden: false, content: 'Make it green', timestamp: 1,
      attachments: [{ name: 'image-edit-source.png', size: 3, sha256: sha256('png') }],
      broughtBy: { deviceId: line.deviceId, requestId: randomUUID(), kind: 'send' },
    });
    recordImageEdit(cloud.store, cloudImageEdit(next, sha256('png'), { conversationId: ID }));
    cloud.store.db.prepare("INSERT OR IGNORE INTO conversation_heads(conversation_id, seq) VALUES(?, 0)").run(ID);
    cloud.store.db.prepare("UPDATE conversation_heads SET hold = 'user' WHERE conversation_id = ?").run(ID);
    useChatStore.setState({ conversationIndex: { [ID]: { ...entry(), readOnly: true } } });
    useHandoffStore.setState({ conversations: { [ID]: 'cloud' } });
    await moveBackToThisComputer(ID);
    await settled('device');
    await vi.waitFor(() => expect(queue()).toMatchObject([{ id: next, imageEditRequest: { id: next } }]));
    expect(queue()[0].missingFiles).toBeUndefined();

    await moveToCloud(ID);
    await settled('cloud');
    expect(waitsOnServer()).toEqual([{ id: next, state: 'waiting' }]);
    expect(imageEditOf(cloud.store, ID, next)).toEqual(cloudImageEdit(next, sha256('png'), { conversationId: ID }));
    expect(cloud.store.db.prepare('SELECT request_id AS id, state FROM image_edits').all()).toEqual([{ id: next, state: 'submitted' }]);
    expect(readFileSync(join(workspace(), '.abu-attachments', next, 'image-edit-source.png'), 'utf8')).toBe('png');
  });

  describe('after the application quit', () => {
    let next: string;
    beforeEach(async () => {
      next = randomUUID();
      await written({ workspacePath: filled({ 'plan.txt': 'Monday' }) });
      waiting(next);
    });
    const shown = async () => {
      await vi.waitFor(() => expect(move()).toBeDefined());
      expect(queue()).toMatchObject([{ id: next }]);
      expect(() => enqueueUserInput(ID, 'One more')).toThrow();
      expect(isCloudSendUnfinished(ID)).toBe(true);
    };

    it.each(['uploads.begin', 'uploads.commit'])('goes on with its files when the answer to %s was lost', async method => {
      lost = method;
      await moveToCloud(ID);
      await answerLost();
      await reopened();
      await shown();
      expect(phase()).toBe('uploading');
      reachable = true;
      await settled('cloud');
      expect(readFileSync(join(workspace(), 'plan.txt'), 'utf8')).toBe('Monday');
      expect(waitsOnServer()).toMatchObject([{ id: next }]);
    });

    it('sends the same bytes again, and the server carries them out once', async () => {
      lost = 'handoff.toCloud';
      await moveToCloud(ID);
      await answerLost();
      await reopened();
      await shown();
      expect(phase()).toBe('checkingLocation');
      reachable = true;
      await settled('cloud');
      const [one, two] = asked.filter(({ method }) => method === 'handoff.toCloud').map(({ text }) => JSON.parse(text).params);
      expect(two).toEqual(one);
      expect(cloud.store.db.prepare("SELECT count(*) AS moves FROM commands WHERE kind = 'toCloud'").get()).toEqual({ moves: 1 });
      expect(waitsOnServer()).toMatchObject([{ id: next }]);
      expect(queue()).toEqual([]);
    });
  });

  it('sends its files again when the server no longer has them, with the same package', async () => {
    await written({ workspacePath: filled({ 'plan.txt': 'Monday' }) });
    before['handoff.toCloud'] = () => { cloud.store.db.exec('DELETE FROM file_manifests; DELETE FROM uploads'); };
    await moveToCloud(ID);
    await settled('cloud');
    const digests = asked.filter(({ method }) => method === 'handoff.toCloud').map(({ text }) => JSON.parse(text).params);
    expect(digests).toHaveLength(2);
    expect(digests[1].packageSha256).toBe(digests[0].packageSha256);
    expect(digests[1].uploadId).not.toBe(digests[0].uploadId);
    expect(readFileSync(join(workspace(), 'plan.txt'), 'utf8')).toBe('Monday');
  });

  describe('that the server does not take', () => {
    beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); vi.spyOn(console, 'warn').mockImplementation(() => {}); });
    const outdated = () => { setSetting(cloud.store, locationRevisionKey(ID), '7'); };

    it('goes on here with its queue in place, and says why', async () => {
      const [next, later] = [randomUUID(), randomUUID()];
      waiting(next, later);
      before['handoff.toCloud'] = outdated;
      await moveToCloud(ID);
      await settled('device');
      await vi.waitFor(() => expect(queue().map(({ id }) => id)).toEqual([next, later]));
      expect(isUserInputQueuePaused(ID)).toBe(true);
      expect(entry()!.readOnly).not.toBe(true);
      expect(move()).toBeUndefined();
      expect(() => enqueueUserInput(ID, 'One more')).not.toThrow();
      expect(notices()).toEqual([getI18n().cloud.moveInProgress]);
      expect(waitsOnServer()).toEqual([]);
    });

    it('goes on here with its goal', async () => {
      await written({ goal: GOAL });
      armGoal(ID, GOAL.id, 1);
      before['handoff.toCloud'] = outdated;
      await moveToCloud(ID);
      await settled('device');
      await vi.waitFor(() => expect(isGoalArmed(ID, GOAL.id)).toBe(true));
    });

    it('goes on here when the server has no space for its files', async () => {
      await written({ workspacePath: filled({ 'plan.txt': 'Monday' }) });
      freeBytes = 1024;
      await moveToCloud(ID);
      await settled('device');
      expect(notices()).toHaveLength(1);
      expect(times('handoff.toCloud')).toBe(0);
    });

    it('is a read-only copy when another computer has taken it meanwhile', async () => {
      before['handoff.toCloud'] = () => {
        outdated();
        cloud.store.db.prepare('UPDATE conversations SET device_id = ? WHERE id = ?').run(cloud.desk.device.deviceId, ID);
      };
      await moveToCloud(ID);
      await vi.waitFor(() => expect(entry()!.readOnly).toBe(true), { timeout: 15_000 });
      await vi.waitFor(() => expect(desk.list()).toEqual([]));
    });
  });

  describe('taken back', () => {
    it('stays here once the server has said that it does not have it', async () => {
      const next = randomUUID();
      await written({ workspacePath: filled({ 'plan.txt': 'Monday' }) });
      waiting(next);
      lost = 'uploads.begin';
      before['uploads.begin'] = () => { reachable = false; };
      await moveToCloud(ID);
      await answerLost();
      await vi.waitFor(() => expect(disk.connection.getSnapshot().status).not.toBe('connected'));
      await cancelMoveToCloud(ID);
      expect(move()).toBeDefined();
      reachable = true;
      await settled('device');
      await vi.waitFor(() => expect(queue()).toMatchObject([{ id: next }]));
      expect(notices()).toEqual([]);
      expect(times('handoff.toCloud.revoke')).toBe(1);
      expect(times('handoff.toCloud')).toBe(0);
      expect(place()).toMatchObject({ location: 'device' });
    });

    it('is in the cloud when the server had taken it before', async () => {
      lost = 'handoff.toCloud';
      before['handoff.toCloud'] = () => { reachable = false; };
      await moveToCloud(ID);
      await answerLost();
      await cancelMoveToCloud(ID);
      expect(phase()).not.toBe('device');
      reachable = true;
      await settled('cloud');
      expect(times('handoff.toCloud.revoke')).toBe(1);
      expect(entry()!.readOnly).toBe(true);
    });
  });

  it('stays here with its messages as drafts when it was deleted in the cloud before the answer arrived', async () => {
    const next = randomUUID();
    waiting(next);
    pauseUserInputQueue(ID);
    lost = 'handoff.toCloud';
    before['handoff.toCloud'] = () => { reachable = false; };
    await moveToCloud(ID);
    await answerLost();
    await cloud.desk.client.call('conversations.delete', { id: ID, clientRequestId: randomUUID() });
    reachable = true;
    await settled('device');
    expect(entry()).toMatchObject({ id: ID });
    expect(entry()!.readOnly).not.toBe(true);
    expect(queue()).toEqual([]);
    expect(useHandoffStore.getState().serverConversations[ID]).toMatchObject({ serverId: line.serverId, conversationId: expect.not.stringMatching(ID) });
    await vi.waitFor(() => expect(useCloudTaskStore.getState().messages[ID]).toMatchObject([
      { messageId: expect.not.stringMatching(next), state: 'offered', task: { text: `Words of ${next}`, record: { messageId: next } } },
    ]));
    expect(notices()).toEqual([getI18n().cloud.handedOverThenDeleted]);
  });

  it('is deleted in the cloud as well when the person deleted it here meanwhile', async () => {
    lost = 'handoff.toCloud';
    before['handoff.toCloud'] = () => { reachable = false; };
    await moveToCloud(ID);
    await answerLost();
    useChatStore.setState({ conversationIndex: {}, conversations: {} });
    await removeIndexEntry(ID);
    reachable = true;
    await vi.waitFor(() => expect(desk.list()).toEqual([]), { timeout: 15_000 });
    expect(cloud.store.db.prepare('SELECT deleted_at AS at FROM conversations WHERE id = ?').get(ID)!.at).not.toBeNull();
    expect(entry()).toBeUndefined();
  });

  it('goes on here once this computer is paired with another server', async () => {
    const next = randomUUID();
    waiting(next);
    lost = 'handoff.toCloud';
    before['handoff.toCloud'] = () => { reachable = false; };
    await moveToCloud(ID);
    await answerLost();
    const snapshot = disk.connection.getSnapshot();
    const now = { ...snapshot, status: 'offline' as const, server: { ...snapshot.server!, serverId: 'another' } };
    vi.spyOn(disk.connection, 'getSnapshot').mockReturnValue(now);
    desk.pairedWith({ serverId: 'another', deviceId: now.server.deviceId, dataEpoch: randomUUID() });
    await leaveOtherLines(() => now);
    expect(phase()).toBe('device');
    expect(queue()).toEqual([]);
    expect(await desk.act('operations.offers')).toMatchObject([{
      aside: true, origin: { conversationId: ID }, task: { conversationId: ID, record: { fact: 'mayHaveRun', ranIn: ID } },
    }]);
    expect(desk.list().filter(({ kind }) => kind === 'toCloud')).toEqual([]);
  });

  it('is refused while a queued message needs this computer, and nothing of it is written', async () => {
    const edit = {
      schemaVersion: 1, id: 'edit', messageId: 'm', scope: 'local', conversationId: ID, sourceArtifactId: 'image',
      sourceCaptureId: 'capture', sourceDigest: 'a'.repeat(64), prompt: 'Change the title', comments: [], markup: [], region: [],
      attachmentRefs: [{ kind: 'source', fileRef: { originalPath: '/source.png', captureId: 'capture', contentDigest: 'a'.repeat(64) },
        mimeType: 'image/png', width: 100, height: 100, byteLength: 100 }], backendId: 'images', capabilityVersion: '1',
    } as const;
    for (const add of [
      () => enqueueUserInput(ID, 'Go on with the team', false, 'confirmation', true),
      () => enqueueUserInput(ID, 'Change the title', false, undefined, undefined, edit as never),
    ]) {
      drainQueuedInputs(ID);
      add();
      const kept = queue();
      await expect(moveToCloud(ID)).rejects.toMatchObject({ reason: 'queuedDeviceInput' });
      expect(desk.list()).toEqual([]);
      expect(phase()).toBe('device');
      expect(queue()).toEqual(kept);
    }
    expect(times('handoff.toCloud')).toBe(0);
  });

  it('is refused for a conversation that is in the cloud or gone, which stays as it was', async () => {
    const entryBefore = entry()!;
    useHandoffStore.setState({ conversations: { [ID]: 'cloud' } });
    for (const index of [{ [ID]: { ...entryBefore, readOnly: true } }, {}]) {
      useChatStore.setState({ conversationIndex: index });
      await expect(moveToCloud(ID)).rejects.toMatchObject({ reason: 'unavailable' });
      expect(phase()).toBe('cloud');
    }
    // No move is left claimed: the conversation moves as before once it is on this computer again.
    await vi.waitFor(async () => expect((await loadIndex()).entries[ID]).toBeUndefined());
    await written();
    useHandoffStore.setState({ conversations: { [ID]: 'device' } });
    await moveToCloud(ID);
    await settled('cloud');
  });

  it('leaves a message of another server where it is', async () => {
    const other = { serverId: 'previous', deviceId: line.deviceId, dataEpoch: line.dataEpoch, conversationId: ID };
    const [theirs, own] = [randomUUID(), randomUUID()];
    await savePausedInputs(ID, other, [{ id: theirs, text: 'private words', timestamp: 1 }], 'stop');
    waiting(own);
    await moveToCloud(ID);
    await settled('cloud');
    expect(asked.find(({ method }) => method === 'handoff.toCloud')!.text).not.toContain('private words');
    expect(waitsOnServer()).toMatchObject([{ id: own }]);
    expect(queue()).toMatchObject([{ id: theirs, cloudOrigin: other }]);
  });

  it('stays here, and says so, when it is too large for one request', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await written({}, [{ ...FIRST, content: '本'.repeat(6 * 1024 * 1024) }]);
    await moveToCloud(ID);
    await settled('device');
    expect(times('handoff.toCloud')).toBe(0);
    expect(entry()!.readOnly).not.toBe(true);
    expect(notices()).toEqual([getI18n().cloudRun.handoffConversationTooLarge]);
  });

  describe('while a step runs here', () => {
    let finish: () => void;
    let shell: AbortController;
    beforeEach(() => {
      const finished = Promise.withResolvers<void>();
      finish = finished.resolve;
      shell = new AbortController();
      trackLocalDispatch(ID, finished.promise)!();
      vi.mocked(findHandoffRunSessions).mockReturnValue([{ runId: 'active', shellAbortController: shell }] as never);
    });
    afterEach(() => finish());
    const stopping = () => vi.waitFor(() => expect(sidecar.request).toHaveBeenCalledWith('agent.stopAtStepBoundary', { runId: 'active' }));

    it('waits for the end of the step', async () => {
      const moving = moveToCloud(ID);
      await stopping();
      expect(phase()).toBe('waitingForCloudBoundary');
      expect(desk.list()).toEqual([]);
      finish();
      await moving;
      await settled('cloud');
    });

    it.each(['the person', 'the computer that asked for it'])('is taken back by %s, and the step goes on', async who => {
      const asking = new AbortController();
      const moving = moveToCloud(ID, asking.signal);
      await stopping();
      if (who === 'the person') await cancelMoveToCloud(ID);
      else asking.abort();
      await moving;
      expect(sidecar.request).toHaveBeenCalledWith('agent.cancelStopAtStepBoundary', { runId: 'active' });
      expect(phase()).toBe('device');
      expect(desk.list()).toEqual([]);
      expect(times('handoff.toCloud')).toBe(0);
    });

    it('starts the next round of the goal here when the round ended and the folder cannot be read', async () => {
      await written({ goal: GOAL, workspacePath: '/Users/testuser/gone' });
      armGoal(ID, GOAL.id, 1);
      // The server of this test runs in the same process and has put its own ports here.
      setConversationReader(deskReader);
      installDesktopGoalPorts();
      installDesktopRunPorts();
      const moving = moveToCloud(ID);
      await stopping();
      expect(runAgentLoopDispatched).not.toHaveBeenCalled();
      finish();
      await expect(moving).rejects.toThrow();
      expect(phase()).toBe('device');
      expect(isGoalArmed(ID, GOAL.id)).toBe(true);
      await vi.waitFor(() => expect(vi.mocked(runAgentLoopDispatched).mock.calls).toMatchObject([[ID, expect.any(String), { goalRound: { goalId: GOAL.id } }]]));
    });

    it('withdraws a permission the step asks for meanwhile', async () => {
      const watching = Promise.withResolvers<void>();
      const subscribe = permissions.subscribeUserQuestion;
      vi.spyOn(permissions, 'subscribeUserQuestion').mockImplementation(callback => {
        const stop = subscribe(callback);
        watching.resolve();
        return stop;
      });
      const moving = moveToCloud(ID);
      await watching.promise;
      const answer = approvals.request('file-permission', {
        id: 'read-note', conversationId: ID, payload: { path: '/Documents/note', capability: 'read', toolName: 'read_file' },
      });
      expect(shell.signal.aborted).toBe(true);
      approvals.resolve('file-permission', 'read-note', false);
      await answer;
      finish();
      await moving;
      await settled('cloud');
    });
  });

  describe('with an expert team', () => {
    const reports: Team = { id: 'reports', name: 'Reports', leaderRoleId: 'role-lead', memberRoleIds: ['role-lead', 'role-reader'], createdAt: 1 };
    const sentTeam = () => (JSON.parse(asked.find(({ method }) => method === 'handoff.toCloud')!.text).params.package.files['index.json'].entries[ID] as { teamId?: string }).teamId;

    beforeEach(() => {
      publishPluginActivation({}, [], true);
      hireExperts(expert('lead'), expert('reader'));
      useTeamStore.setState({ teams: [reports], managedTeamSources: {} });
    });
    afterEach(() => {
      useTeamStore.setState({ teams: [] });
      useDiscoveryStore.setState({ agents: [] });
    });

    it('takes the team along', async () => {
      syncTeams(cloud.store, line.deviceId, [{ id: 'reports', name: 'Reports', leader: 'lead', members: ['reader'], missingMembers: 0, requirePlanApproval: true }]);
      await written({ teamId: 'reports' });
      const requests: string[][] = [];
      prepareRuns = async () => { requests.push(asked.map(({ method }) => method)); };
      await moveToCloud(ID);
      await settled('cloud');
      expect(sentTeam()).toBe('reports');
      // The server has the present team before it gets the conversation.
      expect(requests).toHaveLength(1);
      expect(requests[0]).not.toContain('handoff.toCloud');
    });

    it('goes without a team that was deleted', async () => {
      await written({ teamId: 'gone' });
      await moveToCloud(ID);
      await settled('cloud');
      expect(sentTeam()).toBeUndefined();
    });

    it('stays here when its team works on this computer only, or may be one of a plugin that is not known yet', async () => {
      hireExperts(expert('lead', { managed: { source: 'organization' } as never }), expert('reader'));
      await written({ teamId: 'reports' });
      await expect(moveToCloud(ID)).rejects.toMatchObject({ name: 'MoveRefusedError', reason: 'organization' });
      publishPluginActivation({}, [], false);
      await written({ teamId: 'plugin-team:kit@market/reports' });
      await expect(moveToCloud(ID)).rejects.toMatchObject({ reason: 'unavailable' });
      expect(desk.list()).toEqual([]);
      expect(phase()).toBeUndefined();
    });
  });
});
