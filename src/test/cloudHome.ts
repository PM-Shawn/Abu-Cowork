import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, vi } from 'vitest';
import { drainQueuedInputs, getQueuedInputs } from '@/core/agent/userInputQueue';
import { CloudHostError } from '@/core/cloud/bridge';
import type { CloudTransport } from '@/core/cloud/client';
import { watchSends } from '@/core/cloud/cloudSend';
import type { DataLine } from '@/core/cloud/dataLine';
import { useHandoffStore } from '@/core/cloud/handoffStore';
import { holdUntilSendsRead } from '@/core/cloud/localDispatchHandoff';
import { operationHandlers } from '@/core/cloud/operationHandlers';
import { startRound } from '@/core/cloud/operationRounds';
import { restorePendingInputs } from '@/core/cloud/opRunner';
import { clearGoalActivation } from '@/core/goal/goalActivation';
import { flushIndex, removeIndexEntry, updateIndexEntry } from '@/core/session/conversationStorage';
import { useChatStore, waitForConversationPersistence } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';
import { addInput, findInput, holdAfter, type NewInput } from '../../server/src/daemon/inputs';
import { conversationDirectory } from '../../server/src/daemon/runState';
import { ID, openConversation } from '../../server/src/daemon/testing/conversationFixture';
import { fileTransport, memoryBulk, openFileSession } from '../../server/src/daemon/testing/fileServer';
import { registerTeamMethods } from '../../server/src/daemon/teams';
import { createUploads, registerUploadMethods } from '../../server/src/daemon/uploads';
import { registerCoreMethods } from '../../server/src/link/coreMethods';
import { TransferRegistry } from '../../server/src/link/transfers';
import { getSetting, setSetting } from '../../server/src/store/settings';
import { testStore } from '../../server/src/testing/fixtures';
import type { Desk } from './cloudDeskFiles';
import { scriptedConnection } from './cloudLink';
import { createMemoryConversationFs } from './conversationWriterMemoryFs';
import { operationDesk } from './operationDesk';

export { ID };

/**
 * A computer with a read-only copy of the server's conversation `ID`, connected to the real
 * methods of the server and with the main process's own records. The test file mocks the modules
 * `disk` stands for (see `cloudDeskFiles`) and the agent loop.
 */
export async function openCloudHome(disk: Desk) {
  disk.fs = createMemoryConversationFs();
  const cloud = await openConversation(testStore());
  registerTeamMethods(cloud.router, cloud.store);
  const space = () => 64 * 1024 ** 3;
  const transfers = new TransferRegistry(cloud.clock, space);
  registerCoreMethods(cloud.router, { store: cloud.store, registry: cloud.registry, transfers, gate: () => undefined });
  registerUploadMethods(cloud.router, createUploads(cloud.store, transfers, space));
  const served = fileTransport(cloud.store, {
    router: cloud.router, registry: cloud.registry, events: cloud.events, name: 'Laptop', capabilities: ['inputs', 'rerun'],
  });
  cloud.store.db.prepare('UPDATE conversations SET origin_device_id = ? WHERE id = ?').run(served.device.deviceId, ID);
  const office = await openFileSession(cloud.store, { router: cloud.router, events: cloud.events, registry: cloud.registry, name: 'Office' });
  const line: DataLine = { serverId: served.identity.serverId, deviceId: served.device.deviceId, dataEpoch: getSetting(cloud.store, 'dataEpoch')! };
  const desk = operationDesk(line, () => memoryBulk(transfers, line.deviceId));
  const network = {
    /** While set, the connection ends with the answer to this method, which nobody reads. */
    lost: null as string | null,
    reachable: true,
    /** The methods this computer has sent, in order. */
    asked: [] as string[],
    /** What the next request of a method waits for before it reaches the server. */
    before: {} as Record<string, () => void | Promise<void>>,
    cut: () => {},
  };

  const transport: CloudTransport = {
    async open(server) {
      if (!network.reachable) throw new CloudHostError('unreachable', 'The server cannot be reached');
      const link = await served.transport.open(server);
      const methods = new Map<unknown, string>();
      let closed = false;
      network.cut = () => {
        closed = true;
        link.close();
      };
      return {
        ...link,
        async send(text) {
          const { id, method } = JSON.parse(text) as { id: unknown; method: string };
          methods.set(id, method);
          network.asked.push(method);
          const act = network.before[method];
          delete network.before[method];
          if (!act) return link.send(text);
          // It has left this computer, and is on its way for as long as the test holds it.
          void Promise.resolve(act()).then(() => (closed ? undefined : link.send(text)));
        },
        close() {
          closed = true;
          link.close();
        },
        async read() {
          const lines = await link.read();
          if (!Array.isArray(lines) || !lines.some(text => network.lost && methods.get((JSON.parse(text) as { id: unknown }).id) === network.lost)) return lines;
          network.lost = null;
          link.close();
          return { closeCode: null };
        },
      };
    },
  };

  let sends: ReturnType<typeof watchSends>;
  function open() {
    const connection = scriptedConnection({
      serverId: line.serverId, deviceId: line.deviceId, serverName: 'Cloud', serverEndpointId: served.identity.endpointId,
    }, desk.transport(transport), {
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

  /** This computer's copy of the conversation, on disk and in the sidebar. */
  async function hasCopy() {
    const meta = { id: ID, title: 'Notes', createdAt: 1, updatedAt: 2, messageCount: 0, readOnly: true, workspacePath: '/work' } as never;
    await updateIndexEntry(meta);
    await flushIndex();
    useChatStore.setState({ conversations: {}, activeConversationId: null, conversationIndex: { [ID]: meta } });
  }

  await hasCopy();
  // This computer gave it to the cloud.
  const sent = { [ID]: { serverId: line.serverId, deviceId: line.deviceId, requestId: randomUUID(), queuedInputs: [], messageCount: 0 } };
  useHandoffStore.setState({ conversations: { [ID]: 'cloud' }, moveBacks: {}, sent, epochs: {}, serverConversations: {}, writableOn: {}, handOvers: {} });
  useCloudTaskStore.setState({
    links: {}, conversations: {}, goals: {}, sends: {}, offers: {}, messages: {},
    needsFolder: {}, uploadRequests: {}, copies: {}, deletions: {}, deletedHere: {},
  });
  useToastStore.setState({ toasts: [] });
  open();
  await connected();

  return {
    cloud, office, desk, line, network, connected,
    entry: () => useChatStore.getState().conversationIndex[ID],
    notices: () => useToastStore.getState().toasts.map(({ title, message }) => message ?? title),
    queue: () => getQueuedInputs(ID),
    place: () => cloud.store.db.prepare('SELECT location, device_id AS device, deleted_at IS NOT NULL AS deleted FROM conversations WHERE id = ?').get(ID),
    onServer: (messageId: string) => findInput(cloud.store, ID, messageId),
    noRecords: () => vi.waitFor(() => expect(desk.list()).toEqual([]), { timeout: 15_000 }),
    /** The connection ends, and no other can be made until `online`. */
    offline() {
      network.reachable = false;
      network.cut();
    },
    async online() {
      network.reachable = true;
      void disk.connection.connect();
      await connected();
    },
    /** The application quits and is opened again. */
    async reopen() {
      sends.stop();
      disk.connection.stop();
      drainQueuedInputs(ID);
      useHandoffStore.setState({ moveBacks: {}, handOvers: {} });
      useCloudTaskStore.setState({ messages: {}, offers: {}, copies: {}, deletions: {}, deletedHere: {} });
      await desk.restart();
      open();
      await sends.ready;
      await restorePendingInputs();
    },
    /** What the conversation says on the server. */
    said(...messages: { id: string; role: string; content: string }[]) {
      writeFileSync(join(conversationDirectory(cloud.store.dataDir, ID), 'messages.jsonl'),
        messages.map((message, index) => `${JSON.stringify({ timestamp: index + 1, ...message })}\n`).join(''));
    },
    /** A message that waits on the server, its queue on hold. */
    waiting(more: Partial<NewInput> = {}) {
      const messageId = randomUUID();
      addInput(cloud.store, ID, {
        messageId, source: 'user', hidden: false, content: `Words of ${messageId}`, timestamp: 1,
        broughtBy: { deviceId: line.deviceId, requestId: randomUUID(), kind: 'send' }, ...more,
      });
      cloud.store.db.prepare('INSERT OR IGNORE INTO conversation_heads(conversation_id, seq) VALUES(?, 0)').run(ID);
      holdAfter(cloud.store, ID, 'stop');
      return messageId;
    },
    /** The server took a restored backup: its data have another number from the next connection on. */
    replaceData() {
      setSetting(cloud.store, 'dataEpoch', randomUUID());
    },
    async close() {
      sends.stop();
      disk.connection.stop();
      await waitForConversationPersistence(ID);
      drainQueuedInputs(ID);
      clearGoalActivation(ID);
      await removeIndexEntry(ID);
      await office.close();
      await Promise.all(served.serving);
      await cloud.close();
      vi.restoreAllMocks();
    },
  };
}
