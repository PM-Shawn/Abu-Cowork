// @vitest-environment happy-dom
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { RpcErrorCode } from '@abu/protocol';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getI18n } from '@/i18n';
import { useToastStore } from '@/stores/toastStore';
import { scriptedConnection, scriptedServer, type ScriptedReply } from '@/test/cloudLink';
import { LINE, newOperation } from '@/test/cloudOperations';
import { createMemoryConversationFs } from '@/test/conversationWriterMemoryFs';
import { operationDesk } from '@/test/operationDesk';
import { saveBackupToComputer } from './backupCopy';
import { leaveOtherLines } from './leftLine';
import { operationHandlers } from './operationHandlers';
import { RETRY_MS, startRound } from './operationRounds';

const disk = await vi.hoisted(async () => (await import('@/test/cloudDeskFiles')).newDesk());
vi.mock('@/core/session/conversationFsRenderer', async () => ({ rendererConversationFs: (await import('@/test/cloudDeskFiles')).deskFiles(disk) }));
vi.mock('@/core/agent/agentLoopRunner', () => ({ findHandoffRunSessions: () => [], runAgentLoopDispatched: vi.fn() }));

const realTimeout = setTimeout;
const SERVER = { serverId: LINE.serverId, deviceId: LINE.deviceId, serverName: 'Office', serverEndpointId: 'endpoint' };
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

let desk: ReturnType<typeof operationDesk>;
let server: ReturnType<typeof scriptedServer>;
let connection: ReturnType<typeof scriptedConnection>;
let answer: () => ScriptedReply;

async function until(check: () => unknown): Promise<void> {
  for (let turn = 0; turn < 600; turn += 1) {
    if (check()) return;
    await vi.advanceTimersByTimeAsync(5);
    await new Promise(resolve => { realTimeout(resolve, 1); });
  }
  throw new Error(`Never happened: ${check}; records ${JSON.stringify(desk.list())}; sent ${server.requests.map(({ method }) => method)}`);
}
const reports = () => server.sent('backup.saved');
const notices = () => useToastStore.getState().toasts.map(({ title }) => title);
const online = () => until(() => connection.getSnapshot().status === 'connected');

function open() {
  connection = scriptedConnection(SERVER, desk.transport(server.transport), {
    onConnected: (client, paired) => startRound(client, paired, {
      onEvent: listener => connection.onEvent(listener), handlers: operationHandlers, prepareRuns: async () => {},
    }),
  });
  connection.start();
}

async function save() {
  let saved: boolean | undefined;
  void saveBackupToComputer(connection.on(LINE), LINE, 'Save').then(result => { saved = result; });
  await until(() => saved !== undefined);
  return saved;
}

/** The record as the application left it when it closed while the file was put in its place. */
const interrupted = () => desk.open(newOperation('backupSaved', 1, { backupFile: { path: desk.backup.path, sha256: sha256(desk.backup.bytes) } }));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
  disk.fs = createMemoryConversationFs();
  useToastStore.setState({ toasts: [] });
  desk = operationDesk(LINE);
  server = scriptedServer(SERVER);
  server.restore(LINE.dataEpoch);
  answer = () => ({ result: { ok: true } });
  server.answerWith(method => {
    if (method === 'backup.saved') return answer();
    if (method !== 'backup.create') throw new Error(`Unexpected request ${method}`);
    const { bytes } = desk.backup;
    return { result: {
      id: 'backup', createdAt: 1, sequence: 1, size: bytes.length, sha256: sha256(bytes), transferId: 'transfer', kind: 'backup', offset: 0, fileName: 'Abu.abubackup',
    } };
  });
});

afterEach(() => {
  connection.stop();
  vi.useRealTimers();
  localStorage.clear();
});

it('tells the server once the file is in its place', async () => {
  open();
  await online();
  answer = () => {
    expect(readFileSync(desk.backup.path)).toEqual(desk.backup.bytes);
    return { result: { ok: true } };
  };
  expect(await save()).toBe(true);
  await until(() => reports().length === 1 && desk.list().length === 0);
  expect(reports()).toEqual([{ id: 'backup' }]);
  expect(notices()).toEqual([]);
});

it.each([
  ['the answer was lost', () => { server.drop(); return undefined; }],
  ['the server is in maintenance', () => ({ error: { code: RpcErrorCode.maintenance, message: 'In maintenance' } })],
])('tells it again when %s, also after a restart', async (_name, first) => {
  open();
  await online();
  answer = first;
  await save();
  await until(() => reports().length > 0);
  connection.stop();
  await desk.restart();
  answer = () => ({ result: { ok: true } });
  open();
  await online();
  await vi.advanceTimersByTimeAsync(RETRY_MS);
  await until(() => desk.list().length === 0);
  expect(notices()).toEqual([]);
});

it('ends without a notice when the server has no such backup any more', async () => {
  open();
  await online();
  answer = () => ({ error: { code: RpcErrorCode.notFound, message: 'Unknown backup' } });
  await save();
  await until(() => reports().length === 1 && desk.list().length === 0);
  expect(notices()).toEqual([]);
});

it('fails, and tells the server nothing, when the file cannot be put in its place', async () => {
  open();
  await online();
  mkdirSync(desk.backup.path);
  let failure: unknown;
  void saveBackupToComputer(connection.on(LINE), LINE, 'Save').catch((error: unknown) => { failure = error; });
  await until(() => failure !== undefined);
  expect(desk.list()).toEqual([]);
  await vi.advanceTimersByTimeAsync(RETRY_MS);
  expect(reports()).toEqual([]);
});

it('goes on after a restart with a file that was in its place already', async () => {
  interrupted();
  writeFileSync(desk.backup.path, desk.backup.bytes);
  open();
  await until(() => reports().length === 1 && desk.list().length === 0);
  expect(notices()).toEqual([]);
});

it.each(['missing', 'another one'])('tells the person after a restart that nothing was saved, and the server nothing (%s)', async file => {
  interrupted();
  if (file === 'another one') writeFileSync(desk.backup.path, 'an earlier backup');
  open();
  await until(() => notices().length === 1 && desk.list().length === 0);
  expect(notices()).toEqual([getI18n().cloud.management.backupNotSaved]);
  expect(reports()).toEqual([]);
  expect(existsSync(desk.backup.path)).toBe(file === 'another one');
});

it('is closed without a request when this computer is connected to other server data', async () => {
  const [{ opId, version }] = interrupted();
  desk.act('operations.advance', { opId, version, change: { event: 'fileSaved' } });
  desk.open(newOperation('backupSaved', 2, { params: { id: 'second' } }));
  server.restore('data-2');
  open();
  await online();
  await leaveOtherLines(() => connection.getSnapshot());
  expect(desk.list()).toEqual([]);
  expect(reports()).toEqual([]);
});
