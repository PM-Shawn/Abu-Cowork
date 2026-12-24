import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RpcErrorCode } from '@abu/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newOperation } from '@/test/cloudOperations';
import { operationDesk } from '@/test/operationDesk';
import { createCloudFolders, registerCloudFolderMethods } from '../../../server/src/daemon/cloudFolders';
import { openConversation } from '../../../server/src/daemon/testing/conversationFixture';
import { fileTransport, memoryBulk } from '../../../server/src/daemon/testing/fileServer';
import { createUploads, registerUploadMethods } from '../../../server/src/daemon/uploads';
import { workspaceDirectory } from '../../../server/src/daemon/workspaces';
import { TransferRegistry } from '../../../server/src/link/transfers';
import { getSetting } from '../../../server/src/store/settings';
import { messageWithAttachments, planCloudAttachments } from './attachments';
import { invokeCloud } from './bridge';
import { CloudClient, type CloudTransport } from './client';
import type { DataLine } from './dataLine';
import { operationHandlers } from './operationHandlers';
import { OperationRound, releaseUpload, type OperationEnd, type OperationHandlers } from './operationRounds';
import type { Operation } from './operations';

vi.mock('@/core/agent/agentLoopRunner', () => ({ findHandoffRunSessions: () => [], runAgentLoopDispatched: vi.fn() }));

/** A new task as the desktop sends it and the server takes it: the main process's files and records, the wire, the server's store. */
describe('a new cloud task on the server', () => {
  let cloud: Awaited<ReturnType<typeof openConversation>>;
  let served: ReturnType<typeof fileTransport>;
  let desk: ReturnType<typeof operationDesk>;
  let line: DataLine;
  let client: CloudClient;
  let ends: OperationEnd[];
  /** While a list, the requests of tasks that left this computer and have not arrived. */
  let onTheWay: string[] | null = null;
  const network: CloudTransport = {
    async open(server) {
      const link = await served.transport.open(server);
      return { ...link, async send(text) {
        if (onTheWay && JSON.parse(text).method === 'tasks.create') onTheWay.push(text);
        else await link.send(text);
      } };
    },
  };

  beforeEach(async () => {
    cloud = await openConversation();
    const space = () => 64 * 1024 ** 3;
    const transfers = new TransferRegistry(cloud.clock, space);
    registerUploadMethods(cloud.router, createUploads(cloud.store, transfers, space));
    registerCloudFolderMethods(cloud.router, createCloudFolders(cloud.store, transfers, id => cloud.service.hasLiveAttempt(id)));
    served = fileTransport(cloud.store, { router: cloud.router, registry: cloud.registry, events: cloud.events, name: 'Laptop' });
    line = { serverId: served.identity.serverId, deviceId: served.device.deviceId, dataEpoch: getSetting(cloud.store, 'dataEpoch')! };
    desk = operationDesk(line, () => memoryBulk(transfers, line.deviceId));
    ends = [];
    await connect();
  });

  afterEach(async () => {
    client.close();
    await Promise.all(served.serving);
    await cloud.close();
    vi.restoreAllMocks();
  });

  async function connect() {
    client = new CloudClient({
      server: { serverId: line.serverId, serverEndpointId: served.identity.endpointId, serverName: 'Cloud', deviceId: line.deviceId },
      appVersion: '1', platform: 'darwin', onReset: () => {}, cursor: { load: () => null, save: () => {} }, transport: desk.transport(network),
    });
    expect(await client.connect()).toBe('connected');
  }

  /** The app's own requests, without what an answer changes in the app. */
  function round() {
    const { createTask, revoke } = operationHandlers;
    const settle = async (end: OperationEnd) => { ends.push(end); return undefined; };
    const handlers: OperationHandlers = { releaseUpload, createTask: { step: createTask!.step, settle }, revoke: { step: revoke!.step, settle } };
    return new OperationRound(client, line, handlers);
  }

  async function prepare(more: { root?: string; files?: string[]; cloudFolderId?: string } = {}): Promise<Operation> {
    const { root = null, files = [], cloudFolderId } = more;
    const messageId = randomUUID();
    const plan = planCloudAttachments(files, root, cloudFolderId === undefined ? undefined : messageId);
    const kind = cloudFolderId !== undefined ? 'cloudFolder' : root !== null || files.length > 0 ? 'upload' : 'empty';
    const [op] = await invokeCloud<Operation[]>('upload.prepareTask', {
      serverId: line.serverId, root, attachments: plan.staged,
      operation: {
        opId: randomUUID(), kind: 'createTask', line, method: 'tasks.create',
        params: {
          conversationId: randomUUID(), messageId, clientRequestId: randomUUID(), message: messageWithAttachments('Sort the receipts', plan.paths),
          permissionMode: 'smart', model: { providerId: 'p', modelId: 'm' }, workspace: { kind, ...(cloudFolderId !== undefined && { cloudFolderId }) },
        },
        local: { conversationId: 'here', content: 'Sort the receipts', timestamp: 1, text: 'Sort the receipts', imagePaths: [], filePaths: files, folderPath: root },
      },
    });
    return op;
  }

  const conversations = () => cloud.store.db.prepare("SELECT id FROM conversations WHERE id != 'notes' AND deleted_at IS NULL").all().map(({ id }) => id);
  const workspaceOf = ({ subject }: Operation) => {
    const { workspace_kind: kind, workspace_id: id } = cloud.store.db.prepare('SELECT workspace_kind, workspace_id FROM conversations WHERE id = ?').get(subject)!;
    return workspaceDirectory(cloud.store.dataDir, kind as 'upload', String(id));
  };

  function filled(name: string, files: Record<string, string>) {
    const folder = desk.folder(name);
    for (const [path, content] of Object.entries(files)) writeFileSync(join(folder, path), content);
    return folder;
  }

  it('takes a folder with attachments, and the message names them as the server holds them', async () => {
    const root = filled('Receipts', { 'march.txt': '12 EUR', 'copy.txt': '12 EUR' });
    const table = join(filled('Desktop', { 'table.txt': 'a,b' }), 'table.txt');
    const op = await prepare({ root, files: [table] });
    await round().drive(op.subject);
    expect(ends).toMatchObject([{ op: { opId: op.opId }, outcome: { accepted: true, answer: { conversationId: op.subject, replayed: false }, now: { writer: 'cloud' } } }]);
    expect(desk.list()).toEqual([]);
    const folder = workspaceOf(op);
    expect(readFileSync(join(folder, 'march.txt'), 'utf8')).toBe('12 EUR');
    expect(readFileSync(join(folder, '.abu-attachments', 'table.txt'), 'utf8')).toBe('a,b');
    const { record } = ends[0].outcome!.answer as { record: { messageId: string; attachments: unknown[] } };
    expect(record.messageId).toBe(op.params.messageId);
    expect(record.attachments).toHaveLength(1);
  });

  it('takes a task with no files, and one whose files go into a cloud folder', async () => {
    const plain = await prepare();
    await round().drive(plain.subject);
    const { folderId } = await client.call('cloudFolders.create', { name: 'Shared', clientRequestId: randomUUID() });
    const table = join(filled('Desktop', { 'table.txt': 'a,b' }), 'table.txt');
    const shared = await prepare({ files: [table], cloudFolderId: folderId });
    await round().drive(shared.subject);
    expect(ends.map(({ outcome }) => outcome!.accepted)).toEqual([true, true]);
    expect(conversations().sort()).toEqual([plain.subject, shared.subject].sort());
    expect(readdirSync(join(workspaceOf(shared), '.abu-attachments', String(shared.params.messageId)))).toEqual(['table.txt']);
  });

  it('makes one task of a request that is sent again after its answer was lost', async () => {
    const op = await prepare({ root: filled('Receipts', { 'march.txt': '12 EUR' }) });
    const first = round();
    const ask = client.callRecorded.bind(client);
    vi.spyOn(client, 'callRecorded').mockImplementation(async (step, method, params, options) => {
      const reply = await ask(step, method, params, options);
      if (method !== 'tasks.create') return reply;
      // The server has worked it out, and the application closes before it hears.
      first.end();
      return new Promise(() => {});
    });
    void first.drive(op.subject);
    await vi.waitFor(() => expect(conversations()).toEqual([op.subject]));
    client.close();
    await desk.restart();
    await connect();
    await round().drive(op.subject);
    expect(ends).toMatchObject([{ outcome: { accepted: true, answer: { conversationId: op.subject, replayed: true } } }]);
    expect(conversations()).toEqual([op.subject]);
    expect(cloud.store.db.prepare('SELECT count(*) AS n FROM inputs WHERE conversation_id = ?').get(op.subject)!.n).toBe(1);
  });

  it('refuses the task once its message was taken back, whichever request arrives first', async () => {
    const op = await prepare();
    const revoke = (n: number, target: Operation) => ({
      ...newOperation('revoke', n), line, targetOpId: target.opId, then: 'none', params: {
        conversationId: target.subject, messageId: target.params.messageId, sourceKind: 'create', sourceRequestId: target.params.clientRequestId,
        mode: 'ifNotCommitted', clientRequestId: randomUUID(),
      },
    });
    const lost = round();
    onTheWay = [];
    void lost.drive(op.subject);
    await vi.waitFor(() => expect(onTheWay).toHaveLength(1));
    onTheWay = null;
    lost.end();
    client.close();
    await connect();
    desk.open(revoke(1, op));
    await round().drive(op.subject);
    expect(ends).toMatchObject([{ op: { kind: 'revoke' }, outcome: { answer: { input: 'neverReceived', conversation: 'none' } } }]);
    await expect(client.call('tasks.create', op.params as never)).rejects.toMatchObject({ code: RpcErrorCode.createAbandoned });
    expect(conversations()).toEqual([]);
    expect(desk.list()).toEqual([]);
  });
});
