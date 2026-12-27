// @vitest-environment happy-dom
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { InputAttachment } from '@abu/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAgentLoopDispatched } from '@/core/agent/agentLoopRunner';
import { runQueuedInputs } from '@/core/agent/queuedInputRun';
import { drainQueuedInputs, getQueuedInputs } from '@/core/agent/userInputQueue';
import { clearGoalActivation, isGoalArmed } from '@/core/goal/goalActivation';
import { installDesktopGoalPorts } from '@/core/goal/desktopPorts';
import { publishPluginActivation } from '@/core/plugin/activationPolicy';
import { rendererConversationFs } from '@/core/session/conversationFsRenderer';
import { createConversationPaths } from '@/core/session/conversationPaths';
import { removeIndexEntry } from '@/core/session/conversationStorage';
import { MISSING_NOTE, SPILL_NOTE_ENDING } from '@/core/session/toolResultFileReference';
import { format, getI18n } from '@/i18n';
import { useChatStore, waitForConversationPersistence } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useDiscoveryStore } from '@/stores/discoveryStore';
import { useTeamStore, type Team } from '@/stores/teamStore';
import { useToastStore } from '@/stores/toastStore';
import { hasPicturesHere, type ImageEditRequest } from '@/types/media';
import { cloudImageEdit } from '@/test/cloudImageEdit';
import { expert, hireExperts } from '@/test/teamExperts';
import { createMemoryConversationFs } from '@/test/conversationWriterMemoryFs';
import { scriptedConnection } from '@/test/cloudLink';
import { operationDesk } from '@/test/operationDesk';
import { registerCoreMethods } from '../../../server/src/link/coreMethods';
import { recordImageEdit } from '../../../server/src/daemon/imageEdits';
import { addInput, findInput, holdAfter, type NewInput } from '../../../server/src/daemon/inputs';
import { conversationDirectory } from '../../../server/src/daemon/runState';
import { ID, openConversation } from '../../../server/src/daemon/testing/conversationFixture';
import { mayHaveRun } from '../../../server/src/daemon/testing/conversationMoves';
import { fileTransport, openFileSession, type FileSession } from '../../../server/src/daemon/testing/fileServer';
import { registerTeamMethods, syncTeams } from '../../../server/src/daemon/teams';
import { workspaceDirectory } from '../../../server/src/daemon/workspaces';
import { TransferRegistry } from '../../../server/src/link/transfers';
import { getSetting } from '../../../server/src/store/settings';
import { testStore } from '../../../server/src/testing/fixtures';
import { CloudHostError } from './bridge';
import type { CloudTransport } from './client';
import { watchSends } from './cloudSend';
import type { DataLine } from './dataLine';
import { useHandoffStore } from './handoffStore';
import { holdUntilSendsRead } from './localDispatchHandoff';
import { leaveOtherLines } from './leftLine';
import { cancelMoveBack, finishMoveBack, moveBackToThisComputer } from './moveBack';
import { operationHandlers } from './operationHandlers';
import { startRound } from './operationRounds';
import { queuedInputActions, restorePendingInputs } from './opRunner';
import { writeBack } from './writeBack';

const disk = await vi.hoisted(async () => (await import('@/test/cloudDeskFiles')).newDesk());
vi.mock('./connection', async (original) => {
  const actual = await original<typeof import('./connection')>();
  const { deskConnection } = await import('@/test/cloudDeskFiles');
  return { ...actual, cloudConnection: deskConnection(disk, actual.CloudConnection) };
});
vi.mock('@/core/session/conversationFsRenderer', async () => ({ rendererConversationFs: (await import('@/test/cloudDeskFiles')).deskFiles(disk) }));
vi.mock('@/core/agent/agentLoopRunner', () => ({ findHandoffRunSessions: () => [], runAgentLoopDispatched: vi.fn() }));
vi.mock('./writeBack', async (original) => ({ ...await original<typeof import('./writeBack')>(), writeBack: vi.fn() }));

const sha256 = (data: string) => createHash('sha256').update(data).digest('hex');
const CHANGE = { path: 'report.txt', kind: 'created', size: 3, newSha256: sha256('new'), executable: false };

/** A conversation comes home, through the server's methods and this computer's records. Only the worker and the agent loop are stand-ins. */
/** The answer `text`; the package in it, if any, names no version. */
function withoutVersion(text: string): string {
  const answer = JSON.parse(text) as { result?: { data?: string; packageVersion?: number } };
  if (answer.result?.data === undefined || answer.result.packageVersion === undefined) return text;
  const { packageVersion: _version, ...content } = JSON.parse(Buffer.from(answer.result.data, 'base64').toString('utf8')) as { packageVersion: number };
  return JSON.stringify({ ...answer, result: { ...answer.result, data: Buffer.from(JSON.stringify(content)).toString('base64') } });
}

describe('a conversation that moves back to this computer', { timeout: 60_000 }, () => {
  let cloud: Awaited<ReturnType<typeof openConversation>>;
  let office: FileSession;
  let served: ReturnType<typeof fileTransport>;
  let desk: ReturnType<typeof operationDesk>;
  let line: DataLine;
  let sends: ReturnType<typeof watchSends>;
  let changes: (typeof CHANGE)[];
  /** While set, the server fails with it when it reads what changed in the folder. */
  let unread: Error | null;
  /** While set, the connection ends with the answer to this method, which nobody reads. */
  let lost: string | null;
  /** While set, the saved package reads as one of a server that named no versions. */
  let unversioned: boolean;
  let reachable: boolean;
  let asked: string[];
  let cut: () => void;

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
          asked.push(method);
          await link.send(text);
        },
        async read() {
          const read = await link.read();
          const lines = unversioned && Array.isArray(read) ? read.map(withoutVersion) : read;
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
  const runs = () => vi.mocked(runAgentLoopDispatched).mock.calls.map(([, text, options]) => ({ text, ...options }));
  const notices = () => useToastStore.getState().toasts.map(({ message }) => message);
  const queue = () => getQueuedInputs(ID);
  const home = () => vi.waitFor(() => {
    expect(desk.list()).toEqual([]);
    expect(phase()).toBe('device');
  }, { timeout: 15_000 });
  const stays = () => vi.waitFor(() => {
    expect(desk.list()).toEqual([]);
    expect(phase()).toBe('cloud');
  }, { timeout: 15_000 });
  const reaches = (state: string) => vi.waitFor(() => expect(desk.list()[0]?.state).toBe(state), { timeout: 15_000, interval: 5 });

  function open() {
    const connection = scriptedConnection({
      serverId: line.serverId, deviceId: line.deviceId, serverName: 'Cloud', serverEndpointId: served.identity.endpointId,
    }, desk.transport(network), {
      onConnected: (client, paired) => startRound(client, paired, {
        onEvent: listener => connection.onEvent(listener), handlers: operationHandlers, prepareRuns: async () => {},
      }),
    });
    disk.connection = connection;
    sends = watchSends();
    holdUntilSendsRead(sends.ready);
    connection.start();
  }
  const connected = () => vi.waitFor(() => expect(disk.connection.getSnapshot().status).toBe('connected'), { timeout: 15_000 });

  /** The application quits; what it does next is opened by `open`. */
  async function quit() {
    sends.stop();
    disk.connection.stop();
    drainQueuedInputs(ID);
    clearGoalActivation(ID);
    useHandoffStore.setState({ conversations: {}, moveBacks: {} });
    useCloudTaskStore.setState({ needsFolder: {} });
    await desk.restart();
  }

  /** What the conversation says on the server. */
  function said(...messages: { id: string; role: string; content: string }[]) {
    writeFileSync(join(conversationDirectory(cloud.store.dataDir, ID), 'messages.jsonl'),
      messages.map((message, index) => `${JSON.stringify({ timestamp: index + 1, ...message })}\n`).join(''));
  }

  /** A message that waits on the server behind a queue on hold, or in line when `held` is false. */
  function waiting(messageId: string, more: Partial<NewInput> = {}, held = false) {
    addInput(cloud.store, ID, {
      messageId, source: 'user', hidden: false, content: `Words of ${messageId}`, timestamp: 1,
      broughtBy: { deviceId: line.deviceId, requestId: randomUUID(), kind: 'send' }, ...more,
    });
    cloud.store.db.prepare('INSERT OR IGNORE INTO conversation_heads(conversation_id, seq) VALUES(?, 0)').run(ID);
    if (held) holdAfter(cloud.store, ID, 'stop');
  }
  function withFile(messageId: string, name: string, text: string): InputAttachment[] {
    const folder = join(workspaceDirectory(cloud.store.dataDir, 'empty', ID), '.abu-attachments', messageId);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, name), text);
    return [{ name, size: text.length, sha256: sha256(text) }];
  }
  /** The run of a message waits for an answer. */
  function runOf(messageId: string) {
    cloud.store.db.prepare("INSERT INTO runs(id,conversation_id,source,state,waiting_for,started_at,input_id) VALUES('run',?,'user','waiting','question',1,?)").run(ID, messageId);
    cloud.store.db.prepare("UPDATE inputs SET state='running', fact='mayHaveRun', ran_in=?, run_id='run' WHERE message_id=?").run(ID, messageId);
    cloud.store.db.prepare("INSERT INTO questions(id,run_id,conversation_id,tool_use_id,prompt,revision,state,created_at) VALUES('q','run',?,'ask',?,0,'pending',1)")
      .run(ID, JSON.stringify({ payload: { questions: [{ header: 'Report', question: 'Where should it go?' }] } }));
  }
  const onServer = (messageId: string) => findInput(cloud.store, ID, messageId);
  const place = () => cloud.store.db.prepare('SELECT location, device_id AS device FROM conversations WHERE id = ?').get(ID);

  beforeEach(async () => {
    installDesktopGoalPorts();
    vi.mocked(runAgentLoopDispatched).mockReset().mockResolvedValue({ reason: 'completed', messageTaken: true } as never);
    vi.mocked(writeBack).mockReset();
    changes = [];
    lost = null;
    unversioned = false;
    reachable = true;
    asked = [];
    disk.fs = createMemoryConversationFs();
    unread = null;
    cloud = await openConversation(testStore(), async () => {
      if (unread) throw unread;
      return changes as never;
    });
    registerTeamMethods(cloud.router, cloud.store);
    registerCoreMethods(cloud.router, {
      store: cloud.store, registry: cloud.registry, transfers: new TransferRegistry(cloud.clock, () => 0), gate: () => undefined,
    });
    served = fileTransport(cloud.store, { router: cloud.router, registry: cloud.registry, events: cloud.events, name: 'Laptop' });
    cloud.store.db.prepare('UPDATE conversations SET origin_device_id = ? WHERE id = ?').run(served.device.deviceId, ID);
    office = await openFileSession(cloud.store, { router: cloud.router, events: cloud.events, registry: cloud.registry, name: 'Office' });
    line = { serverId: served.identity.serverId, deviceId: served.device.deviceId, dataEpoch: getSetting(cloud.store, 'dataEpoch')! };
    desk = operationDesk(line);
    useChatStore.setState({ conversations: {}, activeConversationId: null, conversationIndex: {
      [ID]: { id: ID, title: 'Notes', createdAt: 1, updatedAt: 2, messageCount: 0, readOnly: true, workspacePath: '/work' } as never,
    } });
    useHandoffStore.setState({
      conversations: { [ID]: 'cloud' }, moveBacks: {}, sent: {}, serverConversations: {}, writableOn: {}, handOvers: {},
    });
    useCloudTaskStore.setState({ links: {}, conversations: {}, goals: {}, sends: {}, offers: {}, messages: {}, needsFolder: {} });
    useToastStore.setState({ toasts: [] });
    open();
    await connected();
  });

  afterEach(async () => {
    sends.stop();
    disk.connection.stop();
    await waitForConversationPersistence(ID);
    drainQueuedInputs(ID);
    clearGoalActivation(ID);
    await office.close();
    await Promise.all(served.serving);
    await cloud.close();
    vi.restoreAllMocks();
  });

  it('is written here, and its waiting message goes on under its own id', async () => {
    const [asks, answers, next] = [randomUUID(), randomUUID(), randomUUID()];
    said({ id: asks, role: 'user', content: 'Collect the notes' }, { id: answers, role: 'assistant', content: 'Done' });
    waiting(next);
    await moveBackToThisComputer(ID);
    await home();
    expect(place()).toEqual({ location: 'device', device: line.deviceId });
    expect(entry()).toMatchObject({ title: 'Notes', readOnly: false, workspacePath: '/work' });
    expect(useChatStore.getState().conversations[ID].messages.map(({ id, role }) => [id, role]))
      .toEqual([[asks, 'user'], [answers, 'assistant'], [expect.any(String), 'system']]);
    expect(runs()).toMatchObject([{ text: `Words of ${next}`, handoffMessageId: next }]);
    // The server knows that the message arrived, and has nothing of it to give any more.
    expect(onServer(next)!.received_at).not.toBeNull();
    expect(useHandoffStore.getState().moveBacks).toEqual({});
  });

  it('leaves a queue on hold to the person', async () => {
    const [first, second] = [randomUUID(), randomUUID()];
    waiting(first);
    waiting(second, {}, true);
    await moveBackToThisComputer(ID);
    await home();
    expect(queue().map(({ id, unconfirmed }) => [id, unconfirmed])).toEqual([[first, undefined], [second, undefined]]);
    expect(runs()).toEqual([]);
  });

  it('goes on with the turn the cloud was in, and with the goal behind it', async () => {
    const asks = randomUUID();
    cloud.service.goals.setGoal(ID, { objective: 'Audit reports', goalId: 'goal-1' });
    waiting(asks);
    runOf(asks);
    said({ id: asks, role: 'user', content: `Words of ${asks}` });
    await moveBackToThisComputer(ID);
    await home();
    expect(runs()).toMatchObject([{ hiddenHandoffMessage: true, requireNewRun: true }]);
    expect(isGoalArmed(ID, 'goal-1')).toBe(true);
    expect(entry()!.goal).toMatchObject({ id: 'goal-1', phase: 'active' });
  });

  it('asks about a message the cloud may have run', async () => {
    const asks = randomUUID();
    waiting(asks);
    runOf(asks);
    await moveBackToThisComputer(ID);
    await home();
    expect(queue()).toMatchObject([{ id: asks, mayHaveRun: true }]);
    expect(runs()).toEqual([]);
  });

  it('fetches the files of a message before it runs, and confirms the message after that', async () => {
    const next = randomUUID();
    waiting(next, { attachments: withFile(next, 'table.txt', 'a,b') });
    await moveBackToThisComputer(ID);
    await home();
    await vi.waitFor(() => expect(runs()).toHaveLength(1));
    const path = /`([^`]+table\.txt)`/.exec(runs()[0].text)![1];
    expect(readFileSync(path, 'utf8')).toBe('a,b');
    expect(asked.lastIndexOf('inputs.attachments.get')).toBeLessThan(asked.indexOf('inputs.received'));
    expect(onServer(next)!.received_at).not.toBeNull();
  });

  describe('with the edit of an image', () => {
    let edits: string;
    beforeEach(() => { edits = randomUUID(); });

    /** The message `edits` submits an edit; its picture is on the server. */
    function submitted(state = 'submitted') {
      waiting(edits, { content: 'Make it green', attachments: withFile(edits, 'image-edit-source.png', 'png') });
      recordImageEdit(cloud.store, cloudImageEdit(edits, sha256('png'), { conversationId: ID }));
      cloud.store.db.prepare('UPDATE image_edits SET state = ?').run(state);
    }
    /** The turn that carries the edit out has begun. */
    function begun(state?: string) {
      submitted(state);
      runOf(edits);
      said({ id: edits, role: 'user', content: 'Make it green', imageEditRequest: cloudImageEdit(edits, sha256('png'), { conversationId: ID }) } as never);
    }
    const shownEdit = () => useChatStore.getState().conversations[ID].messages.find(({ id }) => id === edits)!.imageEditRequest!;
    const pictureOf = (edit: ImageEditRequest) => edit.attachmentRefs[0].fileRef.originalPath;

    it('runs a waiting one here, with its picture', async () => {
      submitted();
      await moveBackToThisComputer(ID);
      await home();
      await vi.waitFor(() => expect(runs()).toHaveLength(1));
      expect(runs()[0]).toMatchObject({ text: 'Make it green', handoffMessageId: edits, imageEditRequest: { id: edits, messageId: edits, prompt: 'Make it green' } });
      expect(runs()[0].images).toBeUndefined();
      expect(readFileSync(pictureOf(runs()[0].imageEditRequest!), 'utf8')).toBe('png');
    });

    it('runs one that may have run as an edit of its own, once the person said so', async () => {
      submitted();
      cloud.store.db.prepare("UPDATE inputs SET fact = 'mayHaveRun', ran_in = ?, state = 'waiting'").run(ID);
      await moveBackToThisComputer(ID);
      await home();
      expect(queue()).toMatchObject([{ id: edits, mayHaveRun: true, imageEditRequest: { id: edits } }]);
      expect(queuedInputActions(queue()[0])).toEqual(['drop']);
      await runQueuedInputs(ID, queue());
      const [{ handoffMessageId, imageEditRequest }] = runs();
      expect(handoffMessageId).not.toBe(edits);
      expect(imageEditRequest).toMatchObject({ id: handoffMessageId, messageId: handoffMessageId });
      expect(readFileSync(pictureOf(imageEditRequest!), 'utf8')).toBe('png');
    });

    it('can carry out the one of the turn it goes on with, whose picture it fetched before', async () => {
      begun();
      lost = 'inputs.attachments.get';
      await moveBackToThisComputer(ID);
      await home();
      expect(hasPicturesHere(shownEdit())).toBe(true);
      expect(readFileSync(pictureOf(shownEdit()), 'utf8')).toBe('png');
      expect(asked.lastIndexOf('inputs.attachments.get')).toBeLessThan(asked.indexOf('handoff.toDevice.complete'));
      expect(runs()).toMatchObject([{ hiddenHandoffMessage: true }]);
    });

    it('leaves one the service may have with the server', async () => {
      begun('started');
      await moveBackToThisComputer(ID);
      await home();
      expect(hasPicturesHere(shownEdit())).toBe(false);
      expect(asked).not.toContain('inputs.attachments.get');
    });

    it('comes home without a picture the server no longer has', async () => {
      begun();
      rmSync(join(workspaceDirectory(cloud.store.dataDir, 'empty', ID), '.abu-attachments', edits), { recursive: true });
      await moveBackToThisComputer(ID);
      await home();
      expect(hasPicturesHere(shownEdit())).toBe(false);
    });
  });

  /** A reply on the server whose result `one.txt` is a file, beside one that is gone. */
  function withResults(text = 'All of one') {
    const directory = conversationDirectory(cloud.store.dataDir, ID);
    mkdirSync(join(directory, 'results'), { recursive: true });
    writeFileSync(join(directory, 'results', 'one.txt'), text);
    said({ id: 'first', role: 'user', content: 'Collect the notes' }, { id: 'reply', role: 'assistant', content: 'Done', toolCalls: ['one.txt', 'gone.txt'].map(name => ({
      id: name, name: 'run_command', input: {}, fullResultRef: { relPath: `results/${name}` },
      result: `Preview\n\n[The full output (140000 characters) is saved at ${directory}/results/${name}. ${SPILL_NOTE_ENDING}`,
    })) } as never);
  }
  const resultHere = (id: string) => join(desk.home, 'conversations', id, 'results', 'one.txt');
  const ledgerHere = (id: string) => rendererConversationFs.readTextFile(createConversationPaths('/Users/testuser/.abu').messagesPath(id));

  it('brings its saved results along, and says which one is not available', async () => {
    withResults();
    await moveBackToThisComputer(ID);
    await home();
    expect(readFileSync(resultHere(ID), 'utf8')).toBe('All of one');
    expect(await ledgerHere(ID)).toContain(`is saved at /Users/testuser/.abu/conversations/${ID}/results/one.txt.`);
    expect(await ledgerHere(ID)).toContain(MISSING_NOTE);
    expect(asked.lastIndexOf('handoff.pending.readResult')).toBeLessThan(asked.indexOf('handoff.toDevice.complete'));
  });

  it('fetches a saved result again after its answer was lost, and once only when it is here', async () => {
    withResults();
    lost = 'handoff.pending.readResult';
    await moveBackToThisComputer(ID);
    await home();
    expect(asked.filter(method => method === 'handoff.pending.readResult')).toHaveLength(2);
    expect(readFileSync(resultHere(ID), 'utf8')).toBe('All of one');
  });

  it('stays in the cloud when a saved result is gone before it was fetched', async () => {
    withResults();
    lost = 'handoff.pending.readResult';
    await moveBackToThisComputer(ID);
    reachable = false;
    await vi.waitFor(() => expect(lost).toBeNull(), { timeout: 15_000 });
    rmSync(join(conversationDirectory(cloud.store.dataDir, ID), 'results', 'one.txt'));
    reachable = true;
    await stays();
    expect(place()).toEqual({ location: 'cloud', device: null });
    expect(notices()).toHaveLength(1);
  });

  describe('after the application quit', () => {
    const next =() => { const id = randomUUID(); waiting(id); return id; };

    it('asks for the same move again', async () => {
      const id = next();
      lost = 'handoff.toDevice.request';
      await moveBackToThisComputer(ID);
      await vi.waitFor(() => expect(lost).toBeNull());
      reachable = false;
      await quit();
      reachable = true;
      open();
      await home();
      expect(runs()).toMatchObject([{ handoffMessageId: id }]);
      expect(cloud.store.db.prepare("SELECT count(*) AS moves FROM commands WHERE kind = 'moveBack.request'").get()).toEqual({ moves: 1 });
    });

    it('goes on from the saved package', async () => {
      const id = next();
      lost = 'handoff.toDevice.complete';
      await moveBackToThisComputer(ID);
      await vi.waitFor(() => expect(lost).toBeNull(), { timeout: 15_000 });
      reachable = false;
      expect(desk.list()).toMatchObject([{ state: 'completing' }]);
      await quit();
      open();
      await vi.waitFor(() => expect(phase()).toBe('writingBack'));
      expect(runs()).toEqual([]);
      reachable = true;
      await home();
      expect(runs()).toMatchObject([{ handoffMessageId: id }]);
      expect(asked.filter(method => method === 'handoff.pending.read')).toHaveLength(1);
    });

    it('writes the conversation without a connection once the server has completed the move', async () => {
      const id = next();
      const index = `${disk.fs.home ?? '/Users/testuser/.abu'}/conversations/index.json`;
      const writes = Promise.withResolvers<void>();
      disk.heldWrites.set(index, writes.promise);
      await moveBackToThisComputer(ID);
      await reaches('concluded');
      reachable = false;
      cut();
      await quit();
      writes.resolve();
      open();
      await vi.waitFor(() => expect(entry()?.readOnly).toBe(false), { timeout: 15_000 });
      await vi.waitFor(() => expect(desk.list()).toMatchObject([{ state: 'concluded', installed: true }]));
      reachable = true;
      await home();
      expect(onServer(id)!.received_at).not.toBeNull();
    });

    it('writes the conversation and starts nothing when this computer has left the server meanwhile', async () => {
      next();
      const writes = Promise.withResolvers<void>();
      disk.heldWrites.set('/Users/testuser/.abu/conversations/index.json', writes.promise);
      await moveBackToThisComputer(ID);
      await reaches('concluded');
      reachable = false;
      cut();
      await quit();
      writes.resolve();
      const unpaired = { ...disk.connection.getSnapshot(), status: 'unpaired' as const, server: null, dataEpoch: undefined };
      vi.spyOn(disk.connection, 'getSnapshot').mockReturnValue(unpaired);
      desk.pairedWith(null);
      await leaveOtherLines(() => unpaired);
      expect(entry()).toMatchObject({ readOnly: false });
      expect(desk.list()).toEqual([]);
      expect(await desk.act('operations.offers')).toMatchObject([{ aside: true, task: { conversationId: ID, record: { fact: 'mayHaveRun', ranIn: ID } } }]);
      expect(runs()).toEqual([]);
      expect(notices()).toEqual([]);
    });

    it('leaves the conversation where it is when nobody can say any more whether it moved', async () => {
      next();
      lost = 'handoff.toDevice.complete';
      await moveBackToThisComputer(ID);
      await vi.waitFor(() => expect(lost).toBeNull(), { timeout: 15_000 });
      reachable = false;
      await quit();
      desk.pairedWith(null);
      await leaveOtherLines(() => ({ server: null }));
      expect(entry()).toMatchObject({ readOnly: true });
      expect(phase()).toBe('cloud');
      expect(desk.list()).toEqual([]);
      expect(runs()).toEqual([]);
      expect(notices()).toEqual([]);
    });
  });

  it('runs a message once when the application quits before the server knew that it arrived', async () => {
    const id = randomUUID();
    waiting(id);
    lost = 'inputs.received';
    await moveBackToThisComputer(ID);
    await vi.waitFor(() => expect(lost).toBeNull(), { timeout: 15_000 });
    reachable = false;
    expect(runs()).toHaveLength(1);
    await quit();
    await restorePendingInputs();
    reachable = true;
    open();
    await vi.waitFor(() => expect(desk.list()).toEqual([]), { timeout: 15_000 });
    expect(onServer(id)!.state).toBe('ended');
    expect(entry()!.readOnly).toBe(false);
    expect(runs()).toHaveLength(1);
    expect(queue()).toEqual([]);
  });

  describe('taken back', () => {
    /** The conversation works on a step, so the move waits. */
    const working = async () => {
      const id = randomUUID();
      waiting(id);
      cloud.service.inputsChanged(ID);
      await vi.waitFor(() => expect(cloud.workers).toHaveLength(1));
      await moveBackToThisComputer(ID);
      await reaches('receiving');
      return id;
    };

    it('stays in the cloud, without a notice', async () => {
      const id = await working();
      expect(phase()).toBe('waitingForDeviceBoundary');
      await cancelMoveBack(ID);
      await stays();
      expect(place()).toMatchObject({ location: 'cloud' });
      expect(onServer(id)!.state).toBe('running');
      expect(notices()).toEqual([]);
      expect(useHandoffStore.getState().moveBacks).toEqual({});
    });

    it('keeps the wish while the server cannot be reached', async () => {
      await working();
      reachable = false;
      cut();
      await vi.waitFor(() => expect(disk.connection.getSnapshot().status).not.toBe('connected'));
      await cancelMoveBack(ID);
      expect(useHandoffStore.getState().moveBacks[ID]).toMatchObject({ cancelling: true });
      await quit();
      open();
      await vi.waitFor(() => expect(useHandoffStore.getState().moveBacks[ID]).toMatchObject({ cancelling: true }));
      expect(phase()).toBe('waitingForDeviceBoundary');
      reachable = true;
      await stays();
      expect(place()).toMatchObject({ location: 'cloud' });
    });
  });

  it('says who ended the move, and why', async () => {
    const uncertain = randomUUID();
    waiting(uncertain, {}, true);
    mayHaveRun(cloud.store, ID, uncertain);
    changes = [CHANGE];
    vi.mocked(writeBack).mockResolvedValue({ status: 'needsFolder', conversationId: ID });
    await moveBackToThisComputer(ID);
    await reaches('needsFolder');
    await office.client.call('inputs.decide', {
      conversationId: ID, messageId: uncertain, seenFact: 'mayHaveRun', decision: 'drop', clientRequestId: randomUUID(),
    });
    await stays();
    expect(useCloudTaskStore.getState().needsFolder).toEqual({});
    const { cloud: texts } = getI18n();
    expect(notices()).toEqual([format(texts.moveBackMessageDecided, { device: format(texts.moveBackByDevice, { deviceName: 'Office' }) })]);
  });

  it('waits for a folder when the one of the task is gone, after a restart as well', async () => {
    changes = [CHANGE];
    vi.mocked(writeBack).mockResolvedValue({ status: 'needsFolder', conversationId: ID });
    await moveBackToThisComputer(ID);
    await reaches('needsFolder');
    await vi.waitFor(() => expect(phase()).toBe('needsFolder'));
    await quit();
    open();
    await vi.waitFor(() => expect(useCloudTaskStore.getState().needsFolder[ID]).toBe(true));
    expect(phase()).toBe('needsFolder');
    vi.mocked(writeBack).mockResolvedValue({
      status: 'done', conversationId: ID, root: '/elsewhere', applied: [], asideNames: {}, loopId: null, excluded: [],
    });
    await finishMoveBack(ID, '/elsewhere');
    await home();
    expect(vi.mocked(writeBack).mock.lastCall![2]).toBe('/elsewhere');
    expect(entry()!.workspacePath).toBe('/elsewhere');
    expect(useCloudTaskStore.getState().needsFolder).toEqual({});
  });

  it('stays in the cloud when what arrived cannot be written', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const next = randomUUID();
    waiting(next, {}, true);
    changes = [CHANGE];
    vi.mocked(writeBack).mockRejectedValue(new Error('The folder cannot be written'));
    await moveBackToThisComputer(ID);
    await stays();
    expect(writeBack).toHaveBeenCalledOnce();
    expect(place()).toMatchObject({ location: 'cloud' });
    expect(onServer(next)!.state).toBe('queued');
    expect(entry()!.readOnly).toBe(true);
    expect(notices()).toEqual([getI18n().cloud.moveFailed]);
  });

  it('ends with a package that names no version, and the conversation can move after that', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const next = randomUUID();
    waiting(next, {}, true);
    unversioned = true;
    await moveBackToThisComputer(ID);
    await stays();
    expect(place()).toMatchObject({ location: 'cloud' });
    expect(onServer(next)!.state).toBe('queued');
    expect(notices()).toEqual([getI18n().cloud.moveFailed]);
    unversioned = false;
    await moveBackToThisComputer(ID);
    await home();
    expect(entry()!.readOnly).toBeFalsy();
  });

  it('stays in the cloud when the server has no space for the package, and says so', async () => {
    unread = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    const next = randomUUID();
    waiting(next, {}, true);
    await moveBackToThisComputer(ID);
    await stays();
    expect(notices()).toEqual([getI18n().cloud.moveBackNoSpace]);
    expect(onServer(next)!.state).toBe('queued');
    expect(runs()).toEqual([]);
  });

  it.each(['sending', 'returning'] as const)('is not asked for while a message is %s', async state => {
    useCloudTaskStore.setState({ messages: { [ID]: [{
      opId: 'op', messageId: 'later', state, origin: { line, conversationId: ID },
      task: { conversationId: ID, content: 'Later', timestamp: 6, text: 'Later', imagePaths: [], filePaths: [], folderPath: null },
    }] } });
    await expect(moveBackToThisComputer(ID)).rejects.toMatchObject({ reason: 'unsentMessages' });
    expect(desk.list()).toEqual([]);
    expect(asked).not.toContain('handoff.toDevice.request');
  });

  it('is written here when the server had completed it before it was taken back', async () => {
    const next = randomUUID();
    waiting(next);
    lost = 'handoff.toDevice.complete';
    reachable = false;
    await moveBackToThisComputer(ID);
    await vi.waitFor(() => expect(lost).toBeNull(), { timeout: 15_000 });
    const [move] = desk.list();
    desk.open({
      opId: randomUUID(), kind: 'revoke', line, method: 'handoff.toDevice.revoke', targetOpId: move.opId, then: 'none',
      params: { conversationId: ID, targetRequestId: move.params.clientRequestId, clientRequestId: randomUUID() },
    });
    await quit();
    open();
    reachable = true;
    await home();
    expect(asked).toContain('handoff.toDevice.revoke');
    expect(entry()!.readOnly).toBe(false);
    expect(runs()).toMatchObject([{ handoffMessageId: next }]);
    expect(notices()).toEqual([]);
  });

  describe('under another id here', () => {
    const HERE = 'notes-here';
    beforeEach(() => {
      useChatStore.setState({ conversationIndex: { [HERE]: { ...entry()!, id: HERE } } });
      useHandoffStore.setState({ conversations: { [HERE]: 'cloud' }, serverConversations: { [HERE]: { serverId: line.serverId, conversationId: ID } } });
      useCloudTaskStore.setState({ links: { [HERE]: { cloudId: ID, serverId: line.serverId } } });
    });
    afterEach(async () => {
      await waitForConversationPersistence(HERE);
      drainQueuedInputs(HERE);
    });

    it('keeps that id, and is no cloud task any more', async () => {
      const next = randomUUID();
      waiting(next);
      withResults();
      await moveBackToThisComputer(HERE);
      await vi.waitFor(() => {
        expect(desk.list()).toEqual([]);
        expect(useHandoffStore.getState().conversations[HERE]).toBe('device');
      }, { timeout: 15_000 });
      expect(Object.keys(useChatStore.getState().conversationIndex)).toEqual([HERE]);
      expect(useChatStore.getState().conversationIndex[HERE]).toMatchObject({ id: HERE, readOnly: false });
      expect(vi.mocked(runAgentLoopDispatched).mock.calls.map(([id]) => id)).toEqual([HERE]);
      expect(useCloudTaskStore.getState().links).toEqual({});
      expect(useHandoffStore.getState().serverConversations[HERE]).toEqual({ serverId: line.serverId, conversationId: ID });
      expect(readFileSync(resultHere(HERE), 'utf8')).toBe('All of one');
      expect(await ledgerHere(HERE)).toContain(`/conversations/${HERE}/results/one.txt.`);
    });

    it('brings nothing back once the person has deleted it, and the server is told so', async () => {
      const next = randomUUID();
      waiting(next);
      lost = 'handoff.toDevice.complete';
      reachable = false;
      await moveBackToThisComputer(HERE);
      await vi.waitFor(() => expect(lost).toBeNull(), { timeout: 15_000 });
      useChatStore.setState({ conversationIndex: {} });
      await removeIndexEntry(HERE);
      reachable = true;
      await vi.waitFor(() => expect(desk.list()).toEqual([]), { timeout: 15_000 });
      expect(useChatStore.getState().conversationIndex).toEqual({});
      expect(onServer(next)!.state).toBe('ended');
      expect(runs()).toEqual([]);
    });
  });

  describe('with an expert team', () => {
    const reports: Team = { id: 'reports', name: 'Reports', leaderRoleId: 'role-lead', memberRoleIds: ['role-lead', 'role-reader'], createdAt: 1 };
    /** The team as another computer sent it. */
    const served = () => syncTeams(cloud.store, office.device.deviceId, [
      { id: 'reports', name: 'Reports', leader: 'lead', members: ['reader'], missingMembers: 0, requirePlanApproval: true },
    ]);

    beforeEach(() => {
      publishPluginActivation({}, [], true);
      hireExperts(expert('lead'), expert('reader'));
      useTeamStore.setState({ teams: [], managedTeamSources: {} });
      cloud.store.db.prepare("UPDATE conversations SET team_id = 'reports' WHERE id = ?").run(ID);
    });
    afterEach(() => {
      useTeamStore.setState({ teams: [] });
      useDiscoveryStore.setState({ agents: [] });
    });

    it('comes back with the team of this computer', async () => {
      served();
      useTeamStore.setState({ teams: [reports] });
      await moveBackToThisComputer(ID);
      await home();
      expect(entry()!.teamId).toBe('reports');
      expect(asked).not.toContain('teams.get');
      expect(useTeamStore.getState().teams).toEqual([reports]);
    });

    it('adds a team of another computer to this one', async () => {
      served();
      await moveBackToThisComputer(ID);
      await home();
      expect(entry()!.teamId).toBe('reports');
      expect(useTeamStore.getState().teams).toEqual([expect.objectContaining({
        id: 'reports', name: 'Reports', leaderRoleId: 'role-lead', memberRoleIds: ['role-lead', 'role-reader'], requirePlanApproval: true,
      })]);
    });

    it('comes back without a team the server lost as well', async () => {
      await moveBackToThisComputer(ID);
      await home();
      expect(entry()!.teamId).toBeUndefined();
      expect(useTeamStore.getState().teams).toEqual([]);
    });

    it('stays in the cloud when the leader is not on this computer', async () => {
      served();
      hireExperts(expert('reader'));
      await expect(moveBackToThisComputer(ID)).rejects.toMatchObject({ reason: 'teamLeaderNotHere' });
      expect(asked).not.toContain('handoff.toDevice.request');
      expect(desk.list()).toEqual([]);
      expect(phase()).toBe('cloud');
    });
  });
});
