import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import begin from '../../../protocol/fixtures/v1/uploads.begin.request.json';
import { newOperation } from '@/test/cloudOperations';
import { operationDesk } from '@/test/operationDesk';
import { ID, openConversation } from '../../../server/src/daemon/testing/conversationFixture';
import { fileTransport } from '../../../server/src/daemon/testing/fileServer';
import { createUploads, registerUploadMethods } from '../../../server/src/daemon/uploads';
import { TransferRegistry } from '../../../server/src/link/transfers';
import { getSetting } from '../../../server/src/store/settings';
import { CloudClient } from './client';
import type { DataLine } from './dataLine';
import { OperationRound, releaseUpload, type OperationEnd, type OperationHandler, type OperationHandlers } from './operationRounds';

let cloud: Awaited<ReturnType<typeof openConversation>>;
let served: ReturnType<typeof fileTransport>;
let line: DataLine;
let desk: ReturnType<typeof operationDesk>;
let client: CloudClient;

beforeEach(async () => {
  cloud = await openConversation();
  const space = () => 64 * 1024 ** 3;
  registerUploadMethods(cloud.router, createUploads(cloud.store, new TransferRegistry(cloud.clock, space), space));
  served = fileTransport(cloud.store, { router: cloud.router, registry: cloud.registry, events: cloud.events, name: 'Laptop' });
  line = { serverId: served.identity.serverId, deviceId: served.device.deviceId, dataEpoch: getSetting(cloud.store, 'dataEpoch')! };
  desk = operationDesk(line);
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
    appVersion: '1', platform: 'darwin', onReset: () => {}, cursor: { load: () => null, save: () => {} }, transport: desk.transport(served.transport),
  });
  expect(await client.connect()).toBe('connected');
}

it('lets the server drop an upload and closes the record with the answer', async () => {
  const beginRequestId = randomUUID();
  await client.call('uploads.begin', { files: begin.params.files as never, clientRequestId: beginRequestId });
  const uploads = () => cloud.store.db.prepare('SELECT client_request_id FROM uploads').all();
  expect(uploads()).toHaveLength(1);
  desk.open({ ...newOperation('releaseUpload', 1), line, params: { beginRequestId } });
  await new OperationRound(client, line, { releaseUpload }).drive(`upload:${beginRequestId}`);
  expect(desk.list()).toEqual([]);
  expect(uploads()).toEqual([]);
});

it('reads the answer of a request again after the application closed before applying it', async () => {
  const [op] = desk.open({ ...newOperation('deleteConversation', 1, { conversation: ID }), line });
  const applied: OperationEnd[] = [];
  const handler = (settle: OperationHandler['settle']): OperationHandlers => ({
    deleteConversation: {
      async step(record, round) {
        const reply = await round.ask(record, 'conversations.delete');
        if ('refusal' in reply) throw reply.refusal;
        const { now } = reply.result as { now: NonNullable<NonNullable<OperationEnd['outcome']>['now']> };
        await round.conclude(reply.record, { accepted: true, answer: reply.result, now });
        return true;
      },
      settle,
    },
  });
  const interrupted = new OperationRound(client, line, handler(() => new Promise(() => {})));
  void interrupted.drive(ID);
  await vi.waitFor(() => expect(desk.list()).toMatchObject([{ opId: op.opId, state: 'concluded' }]));
  interrupted.end();
  client.close();
  await desk.restart();

  await connect();
  await new OperationRound(client, line, handler(async end => { applied.push(end); return undefined; })).drive(ID);
  expect(applied).toMatchObject([{ op: { opId: op.opId }, outcome: { accepted: true, now: { deleted: true } } }]);
  expect(desk.list()).toEqual([]);
});
