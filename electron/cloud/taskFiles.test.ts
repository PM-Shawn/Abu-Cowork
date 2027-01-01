import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { attachmentsDigestSource, inputDigestSource, manifestDigestSource, RpcErrorCode } from '../../protocol/src/index.ts';
import type { NewOperation, Operation, StepResult } from '../../src/core/cloud/operations';
import type { UploadRecord } from '../../src/core/cloud/uploadRecords';
import { answerTo, LINE, newOperation, nowOf, uuid } from '../../src/test/cloudOperations';
import { readHello, serverReads } from '../../src/test/operationDesk';
import { createAttachmentCopies } from './attachmentCopies.cjs';
import { createPickedLocations } from './pickedLocations.cjs';
import { createTemporaryNames } from './temporaryNames.cjs';
import { createTransferHost } from './transfer.cjs';
import { createUploadRecords } from './uploadRecords.cjs';
import { createWriteBackCopies } from './writeBackCopies.cjs';

const scratch = path.join(process.cwd(), '.agent', 'cloud-task-files-tests');
const server = { serverId: LINE.serverId, deviceId: LINE.deviceId, serverEndpointId: 'endpoint', serverName: 'Office' };
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const noWrites = { select: async () => { throw new Error('No write expected'); } };

describe('the files of a new task', () => {
  let home: string;
  let dataDir: string;
  let folder: string;
  let picture: string;
  let records: ReturnType<typeof createUploadRecords>;
  let host: ReturnType<typeof createTransferHost>;
  let copies: ReturnType<typeof createAttachmentCopies>;
  let reads: ReturnType<typeof serverReads>;
  const window = {};

  function start() {
    reads = serverReads();
    readHello(reads, LINE, 1);
    records = createUploadRecords(dataDir);
    copies = createAttachmentCopies(dataDir, () => records.attachmentFolders());
    const picked = createPickedLocations(dataDir);
    host = createTransferHost({
      dataDir, appDataDir: dataDir, records, publisher: noWrites, copiesOfAttachments: copies,
      openBulk: async () => { throw new Error('No connection expected'); },
      pairedServerId: () => server.serverId,
      chooseFolder: async () => { throw new Error('No dialog expected'); },
      copies: createWriteBackCopies({
        appDataDir: dataDir, publisher: noWrites, temporaryNames: createTemporaryNames(records), picked,
        trash: async () => { throw new Error('No undo expected'); },
      }),
      picked,
    });
  }

  beforeEach(async () => {
    await fs.mkdir(scratch, { recursive: true });
    home = await fs.realpath(await fs.mkdtemp(path.join(scratch, 'task-')));
    dataDir = path.join(home, 'app');
    folder = path.join(home, 'Quarterly report');
    picture = path.join(home, 'chart.png');
    await fs.mkdir(folder);
    await fs.writeFile(path.join(folder, 'notes.txt'), 'numbers');
    await fs.writeFile(picture, 'pixels');
    start();
  });

  afterEach(async () => {
    await host.dispose();
    records.close();
    await fs.rm(home, { recursive: true, force: true });
  });

  /** A task as the window asks for it: without what only the files tell. */
  function task(workspace: object, n = 1): NewOperation {
    const op = newOperation('createTask', n, { conversation: `notes-${n}` });
    const { attachmentsDigest: _digest, origin: _origin, ...params } = op.params;
    return { ...op, params: { ...params, workspace } as NewOperation['params'] };
  }
  const prepare = (operation: NewOperation, root: string | null, sources: string[] = [], then: NewOperation[] = []) =>
    host.dispatch('upload.prepareTask', {
      operation, then, root, attachments: sources.map(source => ({ source, name: path.basename(source) })),
    }, server) as Promise<Operation[]>;
  const act = <T,>(action: string, request: object = {}) => records.operations.dispatch(action, request, { sender: window, server, reads }) as T;
  const filesOf = (op: Operation): UploadRecord | null => records.get('upload', op.upload?.key ?? op.opId);
  const send = (op: Operation, method: string, params: object): Operation => {
    act('operations.lease', { opId: op.opId });
    const result = records.operations.markSent({ opId: op.opId, version: op.version, linkId: 1 }, { method, params, dataEpoch: LINE.dataEpoch }, {
      sender: window, server, reads,
    });
    expect(result).toMatchObject({ sent: true });
    reads.asked(1, { id: 2, method, params }, op);
    return result.record;
  };
  const step = (action: string, op: Operation, more: object = {}): Operation => {
    const { done, record } = act<StepResult>(action, { opId: op.opId, version: op.version, ...more });
    expect(done).toBe(true);
    return record!;
  };
  /** The task with its folder on the server and its request written. */
  function asked(op: Operation, uploadId = 'upload-1'): Operation {
    const kept = filesOf(op)!;
    const files = [...(kept.scan?.files ?? []), ...(kept.attachments?.files ?? [])]
      .map(({ localPath: _local, dev: _dev, ino: _ino, ...file }) => file);
    let now = send(op, 'uploads.begin', { files, clientRequestId: op.upload!.key });
    now = step('operations.uploadBegun', now, { uploadId });
    now = step('operations.advance', now, { change: { event: 'uploadDone' } });
    return send(now, 'tasks.create', { ...now.params, workspace: { ...(now.params.workspace as object), uploadId } });
  }

  it('opens the record with its folder and attachments, and the digests the server will compute', async () => {
    const [op] = await prepare(task({ kind: 'upload' }), folder, [picture]);
    const kept = filesOf(op)!;
    const files = [...kept.scan!.files, ...kept.attachments!.files];
    expect(files.map(file => file.path).sort()).toEqual(['.abu-attachments/chart.png', 'notes.txt']);
    expect(op).toMatchObject({
      state: 'prepared', upload: { key: kept.clientRequestId, done: false },
      params: {
        origin: { deviceId: LINE.deviceId, path: kept.scan!.root },
        workspace: { kind: 'upload', manifestDigest: sha256(manifestDigestSource(files)) },
        attachmentsDigest: sha256(attachmentsDigestSource([{ name: 'chart.png', size: 6, sha256: sha256('pixels') }])),
      },
    });
    expect(kept).toMatchObject({ opId: op.opId, attachments: { root: copies.root(op.opId) } });
    expect(await host.dispatch('upload.get', { clientRequestId: op.upload!.key }, server)).toEqual(kept);
  });

  it('leaves the copies of a record alone when another request comes under its id', async () => {
    const [op] = await prepare(task({ kind: 'upload' }), folder, [picture]);
    const again = { ...task({ kind: 'upload' }, 2), opId: op.opId };
    await expect(prepare(again, folder, [picture])).rejects.toThrow();
    const attachment = { clientRequestId: op.upload!.key, path: '.abu-attachments/chart.png' };
    expect(await host.dispatch('upload.attachment', attachment, server)).toMatchObject({ size: 6, sha256: sha256('pixels') });
  });

  it('puts the attachments of a task in a cloud folder into the folder of its message', async () => {
    const [op] = await prepare(task({ kind: 'cloudFolder', cloudFolderId: 'shared' }), null, [picture]);
    const file = { name: 'chart.png', size: 6, sha256: sha256('pixels') };
    expect(op).toMatchObject({ upload: { done: false }, params: { attachmentsDigest: sha256(attachmentsDigestSource([file])) } });
    expect(op.upload).not.toHaveProperty('key');
    // The person may change or delete the picture after sending.
    await fs.rm(picture);
    const attachment = { clientRequestId: op.opId, path: '.abu-attachments/P/chart.png' };
    expect(await host.dispatch('upload.attachment', attachment, server)).toMatchObject({ ...file, token: expect.any(String) });
    await expect(host.dispatch('upload.attachment', { ...attachment, path: '../../server.json' }, server)).rejects.toMatchObject({ code: 'invalid' });
  });

  it('names the files of a later message as the server will find them', async () => {
    const table = path.join(home, 'a.csv');
    await fs.writeFile(table, 'a,b');
    const [op] = await prepare(newOperation('followUp', 1), null, [picture, table]);
    const files = [{ name: 'a.csv', size: 3, sha256: sha256('a,b') }, { name: 'chart.png', size: 6, sha256: sha256('pixels') }];
    expect(op).toMatchObject({
      state: 'prepared', upload: { key: expect.any(String), done: false },
      params: {
        attachments: ['.abu-attachments/P/a.csv', '.abu-attachments/P/chart.png'],
        record: { messageId: 'P', attachments: files, digest: sha256(inputDigestSource('Words of P', files)) },
      },
    });
    const kept = filesOf(op)!;
    expect(kept).toMatchObject({ opId: op.opId, scan: null });
    expect(kept.attachments!.files.map(file => file.path).sort()).toEqual(['.abu-attachments/P/a.csv', '.abu-attachments/P/chart.png']);
  });

  it('keeps no files for a message or a goal of words alone, and takes no folder for either', async () => {
    const [message] = await prepare(newOperation('followUp', 1), null);
    const [goal] = await prepare(newOperation('setGoal', 2), null);
    for (const op of [message, goal]) {
      expect(op.upload).toBeUndefined();
      expect(op.params).toMatchObject({ record: { attachments: [], digest: sha256(inputDigestSource('Words of P', [])) } });
      expect(op.params).not.toHaveProperty('attachments');
      expect(filesOf(op)).toBeNull();
    }
    await expect(prepare(newOperation('followUp', 3), folder)).rejects.toMatchObject({ code: 'invalid' });
    await expect(prepare(newOperation('setGoal', 4), null, [picture])).rejects.toMatchObject({ code: 'invalid' });
    await expect(prepare(newOperation('stopTask', 5), null)).rejects.toMatchObject({ code: 'invalid' });
  });

  it('keeps no files for a task that sends none', async () => {
    const [op] = await prepare(task({ kind: 'empty' }), null);
    expect(op.upload).toBeUndefined();
    expect(op.params).toMatchObject({ origin: { deviceId: LINE.deviceId }, attachmentsDigest: sha256(attachmentsDigestSource([])) });
    expect(filesOf(op)).toBeNull();
  });

  it('opens nothing and keeps no copy when the files cannot be read or the task belongs elsewhere', async () => {
    await expect(prepare(task({ kind: 'upload' }), folder, [picture, path.join(home, 'gone.png')])).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(prepare(task({ kind: 'empty' }), folder)).rejects.toMatchObject({ code: 'invalid' });
    await expect(prepare(task({ kind: 'upload' }), null)).rejects.toMatchObject({ code: 'invalid' });
    await expect(prepare({ ...task({ kind: 'upload' }), line: { ...LINE, deviceId: 'paired-before' } }, folder)).rejects.toMatchObject({ code: 'invalid' });
    // A record that cannot be opened takes its files with it.
    const unknown = newOperation('revoke', 5, { targetOpId: uuid(999) });
    await expect(prepare(task({ kind: 'upload' }), folder, [picture], [unknown])).rejects.toThrow('A revoke names a record that is open');
    expect(act('operations.list')).toEqual([]);
    expect(records.list('upload', server.serverId)).toEqual([]);
    expect(await fs.readdir(copies.home)).toEqual([]);
  });

  it('sends the same files again under new requests, after a restart as well', async () => {
    const [op] = await prepare(task({ kind: 'upload' }), folder, [picture]);
    const before = asked(op);
    await host.dispatch('upload.update', { clientRequestId: op.upload!.key, patch: { uploadId: 'upload-1', confirmed: [sha256('numbers')] } }, server);
    const first = filesOf(op)!;
    const again = () => step('operations.newUpload', before);
    expect(again).toThrow('The server still has the files');
    reads.received(1, [JSON.stringify({ jsonrpc: '2.0', id: 2, error: { code: RpcErrorCode.uploadGone, message: 'The upload is gone' } })]);
    const renewed = again();
    records.close();
    start();
    const kept = filesOf(renewed)!;
    expect(records.get('upload', op.upload!.key!)).toBeNull();
    expect(kept).toMatchObject({ clientRequestId: renewed.upload!.key, scan: first.scan, attachments: first.attachments, uploadId: null, confirmed: [], putRequestIds: {} });
    expect(kept.commitRequestId).not.toBe(first.commitRequestId);
    expect(renewed.params).toEqual(op.params);
    await copies.dropUnused();
    expect(await fs.readFile(path.join(kept.attachments!.root, '.abu-attachments/chart.png'), 'utf8')).toBe('pixels');
  });

  describe('when the record ends', () => {
    /** The server answers the request of the record. */
    const conclude = (op: Operation, more: object = {}) => {
      const method = op.kind === 'revoke' ? op.method : 'tasks.create';
      reads.received(1, [JSON.stringify({ jsonrpc: '2.0', id: 2, result: answerTo(method, more) })]);
      return step('operations.advance', op, { change: { event: 'conclude' } });
    };
    const finish = async (op: Operation) => {
      expect(act<StepResult>('operations.finish', { opId: op.opId, version: op.version })).toMatchObject({ done: true });
      await copies.dropUnused();
    };

    it('registers the folder of a task that exists for its results, and lets the files go', async () => {
      const [op] = await prepare(task({ kind: 'upload' }), folder, [picture]);
      const { scan } = filesOf(op)!;
      await finish(conclude(asked(op)));
      expect(records.folder(LINE.serverId, op.subject)).toEqual({ root: scan!.root, ...scan!.identity });
      expect(filesOf(op)).toBeNull();
      expect(await fs.readdir(copies.home)).toEqual([]);
    });

    it('registers the directory it read, also when another one has its path by the time the task exists', async () => {
      const [op] = await prepare(task({ kind: 'upload' }), folder);
      const { identity } = filesOf(op)!.scan!;
      const taken = conclude(asked(op));
      await fs.rename(folder, path.join(home, 'original'));
      await fs.mkdir(folder);
      await finish(taken);
      expect(records.folder(LINE.serverId, op.subject)).toEqual({ root: folder, ...identity });
      expect(await host.dispatch('writeBack.inspect', { root: folder, conversationId: op.subject, paths: [] }, server)).toMatchObject({ rootExists: false });
    });

    it('registers no folder for a task that sent only attachments', async () => {
      const [op] = await prepare(task({ kind: 'upload' }), null, [picture]);
      await finish(conclude(asked(op)));
      expect(records.folder(LINE.serverId, op.subject)).toBeNull();
      expect(await fs.readdir(copies.home)).toEqual([]);
    });

    it('registers no folder for a task that was deleted meanwhile', async () => {
      const [op] = await prepare(task({ kind: 'upload' }), folder);
      await finish(conclude(asked(op), { now: nowOf({ deleted: true }) }));
      expect(records.folder(LINE.serverId, op.subject)).toBeNull();
    });

    it.each([
      ['committed', 'kept', true], ['committed', 'removed', false], ['withdrawn', 'removed', false], ['withdrawn', 'kept', false], ['neverReceived', 'none', false],
    ])('goes by the answer of the revoke: %s, %s', async (input, conversation, there) => {
      const [op] = await prepare(task({ kind: 'upload' }), folder, [picture]);
      asked(op);
      const { params, method } = newOperation('revoke', 2, { conversation: op.subject });
      const [revoke] = act<Operation[]>('operations.open', { operations: [{
        ...newOperation('revoke', 2, { conversation: op.subject }), method, targetOpId: op.opId, then: 'runHere',
        params: { ...params, sourceKind: 'create', sourceRequestId: op.params.clientRequestId },
      }] });
      await finish(conclude(send(revoke, method, revoke.params), { input, conversation }));
      expect(records.folder(LINE.serverId, op.subject) !== null).toBe(there);
      expect(filesOf(op)).toBeNull();
      expect(await fs.readdir(copies.home)).toEqual([]);
    });
  });

  describe('of a conversation that goes to the cloud', () => {
    const place = { ...LINE, conversationId: 'notes', localConversationId: 'here' };
    const move = (n = 1) => newOperation('toCloud', n, { handOver: { localId: 'here' } });
    const prepareMove = (root: string | null, messageIds: string[] = [], operation = move(), resultNames: string[] = []) =>
      host.dispatch('upload.prepareMove', { operation, root, messageIds, resultNames }, server) as Promise<Operation[]>;
    /** A message that came back from the cloud with the file `chart.png`, which is at `source` here. */
    function broughtBack(messageId: string, source = picture) {
      const attachments = [{ name: 'chart.png', size: 6, sha256: sha256('pixels') }];
      const brought = {
        conversationId: 'notes', messageId, origin: [], source: 'user', hidden: false, digest: sha256(inputDigestSource('Look', attachments)),
        body: { content: 'Look', timestamp: 1 }, attachments, fact: 'never',
      };
      records.pending('inputs.receive', { ...place, handoffId: messageId, saved: [], inputs: {
        hold: 'none', records: [brought], positions: [{ messageId, state: 'queued', position: 0 }],
      } });
      records.pending('inputs.keepFiles', { ...place, messageId, files: { 'chart.png': source } });
      records.pending('inputs.confirm', { ...place, handoffId: messageId });
    }

    it('sends the folder and the files of the messages that wait, each in the folder of its message', async () => {
      broughtBack('P');
      broughtBack('Q');
      const [op] = await prepareMove(folder, ['P', 'Q']);
      const kept = filesOf(op)!;
      expect(op).toMatchObject({ state: 'prepared', upload: { key: kept.clientRequestId, done: false }, params: move().params, handOver: { localId: 'here' } });
      expect(kept).toMatchObject({ opId: op.opId, scan: { root: folder }, attachments: { root: copies.root(op.opId) } });
      expect(kept.attachments!.files.map(file => file.path).sort()).toEqual(['.abu-attachments/P/chart.png', '.abu-attachments/Q/chart.png']);
    });

    it('sends only the files of the messages from a conversation without a folder, and nothing without either', async () => {
      broughtBack('P');
      const [op] = await prepareMove(null, ['P']);
      expect(filesOf(op)).toMatchObject({ scan: null, attachments: { files: [{ path: '.abu-attachments/P/chart.png' }] } });
      const [bare] = await prepareMove(null, [], { ...move(2), params: { ...move(2).params, conversationId: 'other' } });
      expect(bare.upload).toBeUndefined();
      expect(filesOf(bare)).toBeNull();
    });

    it('sends the saved results that are still here, those of earlier versions included', async () => {
      for (const [home, name] of [['conversations', 'one.txt'], ['sessions', 'old.txt'], ['conversations', 'unnamed.txt']]) {
        await fs.mkdir(path.join(dataDir, home, 'here', 'results'), { recursive: true });
        await fs.writeFile(path.join(dataDir, home, 'here', 'results', name), `All of ${name}`);
      }
      const [op] = await prepareMove(null, [], move(), ['one.txt', 'old.txt', 'gone.txt']);
      const { attachments } = filesOf(op)!;
      expect(attachments!.files.map(file => file.path).sort()).toEqual(['.abu-attachments/saved-results/old.txt', '.abu-attachments/saved-results/one.txt']);
      expect(await fs.readFile(path.join(attachments!.root, '.abu-attachments/saved-results/old.txt'), 'utf8')).toBe('All of old.txt');
    });

    it.each(['../one.txt', 'a/b.txt', 'one.json', ''])('opens nothing for a saved result named %j', async (name) => {
      await expect(prepareMove(null, [], move(), [name])).rejects.toMatchObject({ code: 'invalid' });
      expect(act('operations.list')).toEqual([]);
    });

    it('opens nothing when a file of a message changed, is not here, or its message does not wait', async () => {
      broughtBack('P');
      await fs.writeFile(picture, 'others');
      await expect(prepareMove(folder, ['P'])).rejects.toMatchObject({ code: 'sourceChanged' });
      records.pending('inputs.keepFiles', { ...place, messageId: 'P', files: {} });
      await expect(prepareMove(folder, ['P'])).rejects.toMatchObject({ code: 'notFound' });
      await expect(prepareMove(folder, ['unknown'])).rejects.toThrow('does not wait on this computer');
      await expect(prepareMove(folder, [], { ...move(), line: { ...LINE, deviceId: 'paired-before' } })).rejects.toMatchObject({ code: 'invalid' });
      expect(act('operations.list')).toEqual([]);
      expect(records.list('upload', server.serverId)).toEqual([]);
      expect(await fs.readdir(copies.home)).toEqual([]);
    });
  });

  it('leaves the copies being made for another task alone', async () => {
    await copies.holding('being-made', async () => {
      await fs.mkdir(copies.root('being-made'), { recursive: true });
      await fs.mkdir(copies.root('left-behind'));
      await copies.dropUnused();
      expect(await fs.readdir(copies.home)).toEqual(['being-made']);
    });
  });
});
