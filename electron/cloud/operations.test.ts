import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { attachmentsDigestSource, inputDigestSource, packageDigestSource, RpcErrorCode, type ConversationNow } from '../../protocol/src/index.ts';
import { GOVERNED_METHODS, OPERATION_KINDS, type LocalOffer, type Operation, type OperationChange, type OperationKind, type SendResult, type StepResult } from '../../src/core/cloud/operations';
import type { LocalInput } from '../../src/core/cloud/pendingOps';
import { answerTo, LINE, newOperation, nowOf, PACKAGE, uuid } from '../../src/test/cloudOperations';
import { createCloudHost } from './linkHost.cjs';
import { createPickedLocations } from './pickedLocations.cjs';

const scratch = path.join(process.cwd(), '.agent', 'cloud-operation-tests');
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const SHA = 'a'.repeat(64);
const FILES = [{ path: 'notes.txt', kind: 'file', size: 5, sha256: SHA, mtime: 1, executable: false, chunks: [SHA] }];

/** What the server prepared for the move `uuid(1)`. */
const payload = (packageVersion: number) => ({
  conversationId: 'notes', deviceId: LINE.deviceId, requestId: uuid(1), handoffId: uuid(1), packageVersion, package: PACKAGE, changes: [],
});

/** One connection of the computer: what was written to it, and what it reads next. */
function connection() {
  const written: { id: number; method: string; params: Record<string, unknown> }[] = [];
  const answers: Buffer[] = [];
  let broken = false;
  return {
    written,
    answers,
    /** From now on nothing reaches the server. */
    fail: () => { broken = true; },
    link: {
      openBi: async () => ({
        write: async (bytes: Buffer) => {
          if (broken) throw new Error('ConnectionLost');
          written.push(JSON.parse(bytes.toString('utf8')));
        },
        read: async () => answers.shift() ?? null,
        finish: async () => {},
      }),
      closed: async () => null,
      close: () => {},
    },
  };
}

type Connection = ReturnType<typeof connection>;
type Window = { isDestroyed(): boolean };

/** The main process of a paired computer, over connections of the test's own. */
function computer(dataDir: string) {
  let next: Connection;
  const native = { LinkEndpoint: { bind: async () => ({ connect: async () => next.link, close: async () => {} }) } };
  const host = createCloudHost({
    dataDir, appDataDir: dataDir, native, appVersion: '1.0.0', picked: createPickedLocations(dataDir),
    secrets: { get: () => Buffer.alloc(32).toString('base64') },
  } as never);
  const window: Window = { isDestroyed: () => false };
  const act = <T,>(action: string, request: object = {}, sender: Window = window) => host.dispatch(action, request, sender) as Promise<T>;
  const lineOf = (id: number, method: string, params: object, dataEpoch?: string) =>
    `${JSON.stringify({ jsonrpc: '2.0', id, method, ...(dataEpoch && { dataEpoch }), params })}\n`;
  return {
    host, window, act,
    async connect(dataEpoch = LINE.dataEpoch) {
      next = connection();
      const mine = next;
      const linkId = await act<number>('link.open', { serverId: LINE.serverId });
      await act('link.send', { linkId, line: lineOf(1, 'session.hello', {
        deviceId: LINE.deviceId, appVersion: '1.0.0', protocolVersion: 1, minServerProtocol: 1, platform: 'darwin', capabilities: [],
      }) });
      const told = async (id: number, answer: object) => {
        mine.answers.push(Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id, ...answer })}\n`));
        return act('link.read', { linkId });
      };
      const hear = (id: number, result: object) => told(id, { result });
      const conclude = (op: Operation) => act<StepResult>('operations.advance', { opId: op.opId, version: op.version, change: { event: 'conclude' } });
      let requests = 100;
      await hear(1, { serverId: LINE.serverId, serverVersion: '1.0.0', protocolVersion: 1, minClientProtocol: 1, capabilities: [], serverTime: 1, dataEpoch });
      mine.written.length = 0;
      return {
        ...mine, linkId, told,
        /** Reads the conversation as the server has it at `now`, in `parts` parts. */
        async read(conversationId: string, now: ConversationNow, parts = 1) {
          for (let part = 0; part < parts; part += 1) {
            const id = 50 + part;
            await act('link.send', { linkId, line: lineOf(id, 'conversations.snapshot', part === 0
              ? { conversationId, offset: 0 } : { conversationId, snapshotId: 'snapshot', offset: part }, dataEpoch) });
            await hear(id, { snapshotId: 'snapshot', data: 'YWJj', nextOffset: part === parts - 1 ? null : part + 1,
              now: part === 0 ? now : { ...now, contentRevision: now.contentRevision + 1 } });
          }
          mine.written.length = 0;
        },
        send: (op: Operation, method = op.method, params: object = op.params, more: { sender?: Window; dataEpoch?: string } = {}) =>
          act<SendResult>('operations.send', { opId: op.opId, version: op.version, linkId, line: lineOf(requests += 1, method, params, more.dataEpoch ?? dataEpoch) }, more.sender),
        /** The server answers the request written last. */
        hear: (more?: object) => hear(mine.written.at(-1)!.id, answerTo(mine.written.at(-1)!.method, more)),
        /** The server answers the request written last, which is one of `op`, and the page says that the record can end. */
        async answer(op: Operation, more?: object) {
          await this.hear(more);
          return conclude(op);
        },
        async refuse(op: Operation, code: number) {
          await told(mine.written.at(-1)!.id, { error: { code, message: 'Refused' } });
          return conclude(op);
        },
        /** What the server recorded of the request of `op`, as this connection reads it. */
        async recorded(op: Operation, answer: object, requestId = op.params.clientRequestId) {
          const id = requests += 1;
          await act('link.send', { linkId, line: lineOf(id, 'commands.result', { conversationId: op.subject, requestId }, dataEpoch) });
          mine.written.pop();
          return hear(id, answer);
        },
      };
    },
    async open(...operations: ReturnType<typeof newOperation>[]) {
      const records = await act<Operation[]>('operations.open', { operations });
      for (const { opId } of records) expect(await act('operations.lease', { opId })).toBe(true);
      return records;
    },
    get: (opId: string) => act<Operation | null>('operations.get', { opId }),
    list: () => act<Operation[]>('operations.list'),
    advance: (op: Operation, change: OperationChange) => act<StepResult>('operations.advance', { opId: op.opId, version: op.version, change }),
    finish: (op: Operation, open?: ReturnType<typeof newOperation>[]) => act<StepResult>('operations.finish', { opId: op.opId, version: op.version, ...(open && { open }) }),
  };
}

const sent = (result: SendResult): Operation => {
  expect(result).toMatchObject({ sent: true });
  return result.record!;
};
const done = ({ done: ok, record }: StepResult): Operation => {
  expect(ok).toBe(true);
  return record!;
};

describe('what this computer asks of the server', () => {
  let dataDir: string;
  let main: ReturnType<typeof computer>;

  beforeEach(async () => {
    await fs.mkdir(scratch, { recursive: true });
    dataDir = await fs.mkdtemp(path.join(scratch, 'host-'));
    await fs.writeFile(path.join(dataDir, 'server.json'), JSON.stringify({
      deviceId: LINE.deviceId, serverId: LINE.serverId, serverName: 'Office', serverEndpointId: 'endpoint',
    }));
    main = computer(dataDir);
  });

  afterEach(async () => {
    await main.host.dispose();
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  const restart = async () => {
    await main.host.dispose();
    main = computer(dataDir);
  };
  /** This computer is paired as in `line` from now on, or not at all, and has read which data the server holds when `line` names it. */
  const pairedWith = async (line: { deviceId: string; dataEpoch?: string } | null) => {
    await restart();
    const file = path.join(dataDir, 'server.json');
    if (!line) return fs.rm(file);
    await fs.writeFile(file, JSON.stringify({ deviceId: line.deviceId, serverId: LINE.serverId, serverName: 'Office', serverEndpointId: 'endpoint' }));
    if (line.dataEpoch) await main.connect(line.dataEpoch);
  };

  describe('every governed method is refused by the plain send', () => {
    const kinds = (Object.keys(OPERATION_KINDS) as OperationKind[]).filter(kind => kind !== 'releaseUpload');
    const requests: [method: string, params: object][] = [
      ...kinds.map((kind): [string, object] => {
        const { method, params } = newOperation(kind, 1);
        return [method, {
          ...params, ...(kind === 'createTask' && { workspace: { kind: 'empty' } }),
          ...(kind === 'toCloud' && { package: PACKAGE, packageSha256: 'a'.repeat(64), origin: { deviceId: LINE.deviceId, path: '/workspace' } }),
        }];
      }),
      ['goals.resume', { conversationId: 'notes', goalId: 'goal', clientRequestId: uuid(1) }],
      ['tasks.rerun', {
        conversationId: 'notes', fromMessageId: 'asked', version: { seq: 1, contentRevision: 1 }, seenFact: 'finished', clientRequestId: uuid(1),
        record: {
          conversationId: 'notes', messageId: uuid(2), origin: [{ conversationId: 'notes', messageId: 'asked' }], source: 'user', hidden: false,
          digest: 'a'.repeat(64), body: { content: 'Write it again', timestamp: 1 }, fact: 'never', attachments: [],
        },
      }],
      ...['handoff.toCloud.revoke', 'handoff.toDevice.revoke'].map(method => [method, { conversationId: 'notes', targetRequestId: uuid(2), clientRequestId: uuid(1) }] as [string, object]),
      ['handoff.toDevice.complete', { conversationId: 'notes', requestId: uuid(2), packageVersion: 4, clientRequestId: uuid(1) }],
    ];

    it('names each of them', () => {
      expect(new Set(requests.map(([method]) => method))).toEqual(GOVERNED_METHODS);
    });

    const lineOf = (method: string, params: object) => `${JSON.stringify({ jsonrpc: '2.0', id: 9, method, dataEpoch: LINE.dataEpoch, params })}\n`;

    it.each(requests)('%s', async (method, params) => {
      await main.open(newOperation('toDevice', 2));
      const link = await main.connect();
      await expect(main.act('link.send', { linkId: link.linkId, line: lineOf(method, params) })).rejects.toMatchObject({ code: 'invalid' });
      expect(link.written).toEqual([]);
    });

    it('and no request goes out without an id of its own', async () => {
      const [op] = await main.open(newOperation('stopTask', 1));
      const link = await main.connect();
      const line = (method: string, params: object) => `${JSON.stringify({ jsonrpc: '2.0', id: null, method, dataEpoch: LINE.dataEpoch, params })}\n`;
      await expect(main.act('link.send', { linkId: link.linkId, line: line('conversations.list', {}) })).rejects.toMatchObject({ code: 'invalid' });
      await expect(main.act('operations.send', { opId: op.opId, version: op.version, linkId: link.linkId, line: line(op.method, op.params) }))
        .rejects.toMatchObject({ code: 'invalid' });
      expect(link.written).toEqual([]);
      expect(await main.get(op.opId)).toMatchObject({ state: 'prepared' });
    });

    it('and no window tells of a saved backup', async () => {
      const backup = newOperation('backupSaved', 1);
      await expect(main.open(backup)).rejects.toThrow('Only the main process tells of a saved backup');
      const [op] = await main.open(newOperation('stopTask', 2));
      await expect(main.advance(op, { event: 'fileSaved' })).rejects.toThrow('Invalid');
      const link = await main.connect();
      const concluded = done(await link.answer(sent(await link.send(op))));
      await expect(main.finish(concluded, [backup])).rejects.toThrow('Only the main process tells of a saved backup');
      expect(await main.list()).toEqual([concluded]);
    });

    it('but the end of a move to this computer that no record here asked for', async () => {
      const link = await main.connect();
      const params = { conversationId: 'notes', targetRequestId: uuid(2), clientRequestId: uuid(1) };
      await main.act('link.send', { linkId: link.linkId, line: lineOf('handoff.toDevice.revoke', params) });
      expect(link.written).toMatchObject([{ method: 'handoff.toDevice.revoke', params }]);
    });
  });

  describe('writing a request out', () => {
    it('saves the record as sent and writes the request, and does both again for the same record', async () => {
      const [op] = await main.open(newOperation('stopTask', 1));
      const link = await main.connect();
      const first = sent(await link.send(op));
      expect(first).toMatchObject({ state: 'asked', version: 2, askedAt: expect.any(Number) });
      expect(await main.get(op.opId)).toEqual(first);
      const again = sent(await link.send(first));
      expect(again).toEqual({ ...first, version: 3 });
      expect(link.written.map(({ method, params }) => [method, params])).toEqual([['tasks.stop', op.params], ['tasks.stop', op.params]]);
    });

    it('writes nothing for a record changed since it was read, another request, or another line', async () => {
      const [op] = await main.open(newOperation('stopTask', 1));
      const link = await main.connect();
      const refused = async (result: Promise<SendResult>, reason: string) => {
        expect(await result).toEqual({ sent: false, record: op, reason });
        expect(link.written).toEqual([]);
        expect(await main.get(op.opId)).toEqual(op);
      };
      await refused(link.send({ ...op, version: 2 }), 'changed');
      await refused(link.send(op, 'tasks.stop', { ...op.params, seen: 'P' }), 'otherRequest');
      await refused(link.send(op, 'tasks.stop', { ...op.params, clientRequestId: uuid(9) }), 'otherRequest');
      await refused(link.send(op, 'goals.pause', { conversationId: 'notes', goalId: 'goal', expectNow: true, clientRequestId: uuid(1) }), 'notAllowed');
      await refused(link.send(op, 'tasks.stop', op.params, { dataEpoch: 'data-2' }), 'otherLine');
      await refused(link.send(op, 'tasks.stop', op.params, { sender: { isDestroyed: () => false } }), 'notHeld');
      expect(await link.send({ ...op, opId: uuid(999) })).toEqual({ sent: false, record: null, reason: 'changed' });
      sent(await link.send(op));
    });

    it('writes nothing to a server that holds other data, for another pairing, or on a closed connection', async () => {
      const [op, paired] = await main.open(newOperation('stopTask', 1),
        newOperation('stopTask', 2, { conversation: 'other', line: { ...LINE, deviceId: 'paired-before' } }));
      const restored = await main.connect('data-2');
      expect(await restored.send(op)).toMatchObject({ sent: false, reason: 'otherLine' });
      const link = await main.connect();
      expect(await link.send(paired)).toMatchObject({ sent: false, reason: 'otherLine' });
      await main.act('link.close', { linkId: link.linkId });
      await expect(link.send(op)).rejects.toMatchObject({ code: 'closed' });
      expect([...restored.written, ...link.written]).toEqual([]);
      expect(await main.list()).toEqual([op, paired]);
    });

    it('keeps the record as sent when the connection ends under the request', async () => {
      const [op] = await main.open(newOperation('stopTask', 1));
      const link = await main.connect();
      link.fail();
      await expect(link.send(op)).rejects.toMatchObject({ code: 'closed' });
      expect(await main.get(op.opId)).toMatchObject({ state: 'asked', version: 2, askedAt: expect.any(Number) });
    });

    it('takes a conversation back only in the version this connection has read to its end', async () => {
      const [op] = await main.open(newOperation('reclaim', 1));
      let link = await main.connect();
      expect(await link.send(op)).toMatchObject({ sent: false, reason: 'notRead' });
      await link.read('other', nowOf());
      await link.read('notes', nowOf({ contentRevision: 22 }));
      expect(await link.send(op)).toMatchObject({ sent: false, reason: 'notRead' });
      await link.read('notes', nowOf(), 3);
      const asked = sent(await link.send(op));
      // The answer was lost: the same request goes out on the next connection.
      link = await main.connect();
      sent(await link.send(asked));
    });
  });

  it('drives the records of each conversation on their own, one after the other (RV8-4)', async () => {
    const [first, second, other] = await main.open(newOperation('stopTask', 1), newOperation('deleteConversation', 2),
      newOperation('stopTask', 3, { conversation: 'other' }));
    const link = await main.connect();
    expect(await link.send(second)).toMatchObject({ sent: false, reason: 'notNext' });
    sent(await link.send(other));
    const asked = sent(await link.send(first));
    expect(await link.send(second)).toMatchObject({ sent: false, reason: 'notNext' });
    const concluded = done(await link.answer(asked));
    expect(await link.send(second)).toMatchObject({ sent: false, reason: 'notNext' });
    done(await main.finish(concluded));
    sent(await link.send(second));
    expect(link.written.map(({ params }) => params.conversationId ?? params.id)).toEqual(['other', 'notes', 'notes']);
  });

  it('has an answer it saved again after a restart, and works on it only under a new lease (R8M-2)', async () => {
    const [op] = await main.open(newOperation('stopTask', 1));
    let link = await main.connect();
    const asked = sent(await link.send(op));
    const concluded = done(await link.answer(asked));
    await restart();
    expect(await main.get(op.opId)).toEqual(concluded);
    link = await main.connect();
    const [next] = await main.act<Operation[]>('operations.open', { operations: [newOperation('stopTask', 2, { conversation: 'other' })] });
    expect(await link.send(next)).toMatchObject({ sent: false, reason: 'notHeld' });
    expect(done(await main.finish(concluded))).toBeNull();
    expect(await main.list()).toEqual([next]);
  });

  it('gives a record to one window at a time, until that window has gone', async () => {
    const [op] = await main.open(newOperation('stopTask', 1));
    const other: Window = { isDestroyed: () => false };
    expect(await main.act('operations.lease', { opId: op.opId }, other)).toBe(false);
    main.window.isDestroyed = () => true;
    expect(await main.act('operations.lease', { opId: op.opId }, other)).toBe(true);
    const link = await main.connect();
    expect(await link.send(op)).toMatchObject({ sent: false, reason: 'notHeld' });
    sent(await link.send(op, op.method, op.params, { sender: other }));
    expect(await main.act('operations.lease', { opId: uuid(999) })).toBe(false);
  });

  it('opens a group of records together or not at all', async () => {
    const good = newOperation('stopTask', 1);
    await expect(main.act('operations.open', { operations: [good, { ...good, opId: uuid(5), method: 'tasks.send' }] })).rejects.toThrow('does not ask for');
    await expect(main.act('operations.open', { operations: [good, good] })).rejects.toThrow('UNIQUE');
    expect(await main.list()).toEqual([]);
  });

  describe('files of a request', () => {
    const KEY = uuid(50);
    const begin = (key: string, more: object = {}) => ({ files: FILES, clientRequestId: key, ...more });

    it('uploads the folder of a task first, and names the upload in the request', async () => {
      const [op] = await main.open(newOperation('createTask', 1, { upload: { key: KEY } }));
      const link = await main.connect();
      const workspace = op.params.workspace as object;
      expect(await link.send(op, op.method, { ...op.params, workspace: { ...workspace, uploadId: 'upload-1' } })).toMatchObject({ reason: 'notAllowed' });
      expect(await link.send(op, 'uploads.begin', begin(uuid(51)))).toMatchObject({ reason: 'otherRequest' });
      const uploading = sent(await link.send(op, 'uploads.begin', begin(KEY)));
      expect(uploading).toMatchObject({ state: 'uploading', publishedAt: expect.any(Number) });
      expect(uploading.askedAt).toBeUndefined();
      const begun = done(await main.act('operations.uploadBegun', { opId: op.opId, version: uploading.version, uploadId: 'upload-1' }));
      const ready = done(await main.advance(begun, { event: 'uploadDone' }));
      expect(await link.send(ready, op.method, { ...op.params, workspace: { ...workspace, uploadId: 'upload-2' } })).toMatchObject({ reason: 'otherRequest' });
      sent(await link.send(ready, op.method, { ...op.params, workspace: { ...workspace, uploadId: 'upload-1' } }));
    });

    it('keeps the files of a request that left until the server says that they are gone', async () => {
      const [op] = await main.open(newOperation('followUp', 1, { upload: { key: KEY } }));
      const link = await main.connect();
      const uploading = sent(await link.send(op, 'uploads.begin', begin(KEY, { conversationId: 'notes' })));
      const asked = sent(await link.send(done(await main.advance(uploading, { event: 'uploadDone' }))));
      // The server refuses the files only now, after the message left.
      const [first, last] = link.written.map(({ id }) => id);
      await link.told(first, { error: { code: RpcErrorCode.invalidParams, message: 'Refused' } });
      await expect(main.advance(asked, { event: 'conclude' })).rejects.toThrow('has given no answer');
      const renew = () => main.act<StepResult>('operations.newUpload', { opId: op.opId, version: asked.version });
      await expect(renew()).rejects.toThrow('The server still has the files');
      await link.told(last, { error: { code: RpcErrorCode.attachmentsGone, message: 'Gone' } });
      expect(done(await renew())).toMatchObject({ state: 'prepared', upload: { done: false } });
    });

    it('uploads again under another request once the server has answered the release of the lost upload', async () => {
      const [op] = await main.open(newOperation('createTask', 1, { upload: { key: KEY } }));
      const link = await main.connect();
      const uploading = sent(await link.send(op, 'uploads.begin', begin(KEY)));
      const renewed = done(await main.act('operations.newUpload', { opId: op.opId, version: uploading.version }));
      expect(renewed).toMatchObject({ state: 'prepared', publishedAt: uploading.publishedAt, upload: { done: false } });
      const key = renewed.upload!.key!;
      expect(key).not.toBe(KEY);
      const release = (await main.list()).find(({ kind }) => kind === 'releaseUpload')!;
      expect(release).toMatchObject({ causeOpId: op.opId, params: { beginRequestId: KEY } });
      expect(await link.send(renewed, 'uploads.begin', begin(key))).toMatchObject({ reason: 'notAllowed' });
      expect(await main.act('operations.lease', { opId: release.opId })).toBe(true);
      const released = sent(await link.send(release));
      await main.finish(done(await link.answer(released)));
      sent(await link.send(renewed, 'uploads.begin', begin(key)));
    });

    it('takes back a follow-up whose files find no space, and lets the server drop them (RV8-11)', async () => {
      const [op, waiting] = await main.open(newOperation('followUp', 1, { upload: { key: KEY } }), newOperation('stopTask', 3));
      const link = await main.connect();
      const uploading = sent(await link.send(op, 'uploads.begin', begin(KEY, { conversationId: 'notes' })));
      done(await main.advance(uploading, { event: 'uploadBlocked', problem: 'noSpace' }));
      const [revoke] = await main.open(newOperation('revoke', 2, { targetOpId: op.opId, then: 'return' }));
      const asked = sent(await link.send(revoke));
      const answer = done(await link.answer(asked, { input: 'neverReceived' }));
      done(await main.finish(answer));
      expect(await main.list()).toMatchObject([{ opId: waiting.opId }, { kind: 'releaseUpload', params: { beginRequestId: KEY }, causeOpId: op.opId }]);
      sent(await link.send(waiting));
    });

    it('sends the files of a message where its conversation keeps them, whichever way was prepared', async () => {
      const [op] = await main.open(newOperation('followUp', 1, { upload: { key: KEY } }));
      const link = await main.connect();
      const file = { folderId: 'folder', path: '.abu-attachments/P/notes.txt', size: 5, sha256: SHA, mtime: 1, executable: false, clientRequestId: uuid(60) };
      const putting = sent(await link.send(op, 'cloudFolders.files.put', { ...file, conversationId: 'notes', messageId: 'P' }));
      sent(await link.send(done(await main.advance(putting, { event: 'uploadDone' }))));
    });

    it('puts the files of a message into the cloud folder for that message only', async () => {
      const [op] = await main.open(newOperation('followUp', 1, { upload: {} }));
      const link = await main.connect();
      const file = { folderId: 'folder', path: '.abu-attachments/P/notes.txt', size: 5, sha256: SHA, mtime: 1, executable: false, clientRequestId: uuid(60) };
      expect(await link.send(op, 'uploads.begin', begin(KEY, { conversationId: 'notes' }))).toMatchObject({ sent: false });
      expect(await link.send(op, 'cloudFolders.files.put', { ...file, conversationId: 'notes', messageId: 'Q' })).toMatchObject({ reason: 'otherRequest' });
      const putting = sent(await link.send(op, 'cloudFolders.files.put', { ...file, conversationId: 'notes', messageId: 'P' }));
      sent(await link.send(done(await main.advance(putting, { event: 'uploadDone' }))));
    });
  });

  describe('the end of a record', () => {
    const conclude = { event: 'conclude' } as const;

    it('comes from what this computer read, and carries nothing the page says', async () => {
      const [op] = await main.open(newOperation('stopTask', 1));
      const link = await main.connect();
      const asked = sent(await link.send(op));
      await expect(main.advance(asked, conclude)).rejects.toThrow('no answer that ends');
      const outcome = { accepted: true, answer: { ok: true }, now: nowOf() };
      await expect(main.advance(asked, { ...conclude, outcome } as never)).rejects.toThrow();
      expect(await main.get(op.opId)).toEqual(asked);
      const { answer, ...end } = done(await link.answer(asked, { stopped: false })).outcome!;
      expect(end).toEqual({ accepted: true, now: nowOf() });
      expect(answer).toMatchObject({ stopped: false });
    });

    it('needs the answer to its own request, and to the last one', async () => {
      const [first, other] = await main.open(newOperation('stopTask', 1), newOperation('stopTask', 2, { conversation: 'other' }));
      const link = await main.connect();
      const waiting = sent(await link.send(first));
      const answered = sent(await link.send(other));
      await link.hear();
      await expect(main.advance(waiting, conclude)).rejects.toThrow('no answer that ends');
      const again = sent(await link.send(answered));
      await expect(main.advance(again, conclude)).rejects.toThrow('no answer that ends');
      done(await link.answer(again));
    });

    it('does not come from a refusal that says nothing lasting', async () => {
      const [op] = await main.open(newOperation('stopTask', 1));
      const link = await main.connect();
      let asked = sent(await link.send(op));
      for (const code of [RpcErrorCode.conversationBusy, RpcErrorCode.maintenance, RpcErrorCode.dataEpochChanged, RpcErrorCode.requestConflict]) {
        await expect(link.refuse(asked, code)).rejects.toThrow('no answer that ends');
        asked = sent(await link.send(asked));
      }
      expect(done(await link.refuse(asked, RpcErrorCode.notFound))).toMatchObject({ outcome: { accepted: false, answer: { code: RpcErrorCode.notFound } } });
    });

    it('is read of a move to this computer from what the server recorded of its own request', async () => {
      const [op] = await main.open(newOperation('toDevice', 1));
      const link = await main.connect();
      const receiving = await taken(link, op);
      const recorded = (move: string) => ({ known: true, seq: 9, now: nowOf(), kind: 'moveBack.request', outcome: 'accepted', result: { move, ...(move === 'ready' && { packageVersion: 4 }) } });
      await link.recorded(op, recorded('cancelled'), uuid(9));
      await expect(main.advance(receiving, conclude)).rejects.toThrow('no answer that ends');
      for (const move of ['preparing', 'ready']) {
        await link.recorded(op, recorded(move));
        await expect(main.advance(receiving, conclude)).rejects.toThrow('no answer that ends');
      }
      await link.recorded(op, recorded('cancelled'));
      expect(done(await main.advance(receiving, conclude))).toMatchObject({ outcome: { accepted: true, answer: { move: 'cancelled' } } });
    });

    it('goes to no second request under the id of one that waits', async () => {
      const [op] = await main.open(newOperation('stopTask', 1));
      const link = await main.connect();
      const line = (id: number, method: string, params: object) => `${JSON.stringify({ jsonrpc: '2.0', id, method, dataEpoch: LINE.dataEpoch, params })}\n`;
      const list = (id: number) => main.act('link.send', { linkId: link.linkId, line: line(id, 'conversations.list', {}) });
      await list(7);
      await expect(main.act('operations.send', { opId: op.opId, version: op.version, linkId: link.linkId, line: line(7, op.method, op.params) })).rejects.toMatchObject({ code: 'invalid' });
      sent(await link.send(op));
      await expect(list(link.written.at(-1)!.id)).rejects.toMatchObject({ code: 'invalid' });
      expect(link.written.map(({ method }) => method)).toEqual(['conversations.list', 'tasks.stop']);
    });
  });

  describe('a record being taken back', () => {
    it('leaves the end of the record to the revoke, whatever arrives for the record', async () => {
      const [op] = await main.open(newOperation('followUp', 1));
      const link = await main.connect();
      const asked = sent(await link.send(op));
      const [revoke] = await main.open(newOperation('revoke', 2, { targetOpId: op.opId, then: 'return' }));
      expect(await link.answer(asked)).toEqual({ done: false, record: asked });
      expect(await link.send(asked)).toMatchObject({ sent: false, reason: 'notNext' });
      expect(await main.finish(revoke)).toEqual({ done: false, record: revoke });
      const answered = done(await link.answer(sent(await link.send(revoke))));
      expect(await main.finish(asked)).toEqual({ done: false, record: asked });
      await main.finish(answered);
      expect(await main.list()).toEqual([]);
    });

    it('ends without a request when the record never left, together with what follows it', async () => {
      const [op] = await main.open(newOperation('followUp', 1));
      const [revoke] = await main.open(newOperation('revoke', 2, { targetOpId: op.opId, then: 'replace' }));
      const link = await main.connect();
      expect(await link.send(revoke)).toMatchObject({ sent: false, reason: 'notAllowed' });
      expect(await main.finish(revoke, [newOperation('followUp', 3)])).toEqual({ done: true, record: null });
      expect(await main.list()).toMatchObject([{ opId: uuid(103), state: 'prepared' }]);
      expect(link.written).toEqual([]);
    });
  });

  it.each(['deleteConversation', 'reclaim'] as const)('withdraws a request to delete or take back a conversation until it is sent (%s)', async kind => {
    const [first] = await main.open(newOperation(kind, 1));
    expect(await main.act('operations.withdraw', { opId: first.opId })).toBe(true);
    expect(await main.act('operations.withdraw', { opId: first.opId })).toBe(false);
    const [second] = await main.open(newOperation(kind, 2));
    const link = await main.connect();
    await link.read('notes', nowOf());
    const asked = sent(await link.send(second));
    expect(await main.act('operations.withdraw', { opId: second.opId })).toBe(false);
    expect(await main.get(second.opId)).toEqual(asked);
  });

  it('withdraws no other request', async () => {
    const [op] = await main.open(newOperation('stopTask', 1));
    await expect(main.act('operations.withdraw', { opId: op.opId })).rejects.toThrow('ends with an answer');
    expect(await main.get(op.opId)).toEqual(op);
  });

  describe('a later message', () => {
    const local = { conversationId: 'here', content: 'Words of P', timestamp: 1, text: 'Words of P', imagePaths: [], filePaths: [], folderPath: null };
    const offered = (n: number) => ({ opId: uuid(100 + n), messageId: 'P', task: local, origin: { line: LINE, conversationId: 'notes' } });
    /** The message as it waits here after the person took it back. */
    async function offer(n: number) {
      const [op] = await main.open(newOperation('followUp', n, { local }));
      const taking = newOperation('revoke', n + 1, { targetOpId: op.opId, then: 'return' });
      const [revoke] = await main.open({ ...taking, params: { ...taking.params, sourceRequestId: op.params.clientRequestId } });
      expect(await main.act('operations.finish', { opId: revoke.opId, version: revoke.version, offer: true })).toMatchObject({ done: true });
    }

    describe('that the server took', () => {
      const RAN = { messageId: 'P', fact: 'mayHaveRun', ranIn: 'notes' };
      /** Message `n` as the server took it at `seq`, still kept here. */
      async function taken(n: number, seq: number) {
        const operation = newOperation('followUp', n, { local });
        const messageId = `P${n}`;
        const [op] = await main.open({ ...operation, params: { ...operation.params, record: { ...operation.params.record as object, messageId } } });
        const link = await main.connect();
        const answer = done(await link.answer(sent(await link.send(op)), { now: nowOf({ seq }) }));
        expect(await main.act('operations.finish', { opId: answer.opId, version: answer.version, accepted: true })).toMatchObject({ done: true });
        return { opId: op.opId, messageId };
      }
      const shown = (more: object) => main.act('operations.shown', { localConversationId: 'here', line: LINE, conversationId: 'notes', messageIds: [], ...more });
      const kept = async () => (await main.act<{ messageId: string }[]>('operations.offers')).map(({ messageId }) => messageId);

      it('is kept, after a restart as well, until the copy on this computer has it', async () => {
        await taken(1, 9);
        await taken(2, 11);
        await restart();
        expect(await main.act('operations.offers')).toMatchObject([1, 2].map(n => ({
          messageId: `P${n}`, accepted: { line: LINE, conversationId: 'notes', seq: n === 1 ? 9 : 11 }, task: { record: { ...RAN, messageId: `P${n}` } },
        })));
        // Another conversation of this computer, and a copy read before the server had the second one.
        expect(await shown({ localConversationId: 'other', messageIds: ['P1', 'P2'] })).toEqual({ over: [], offered: false });
        expect(await shown({ messageIds: ['P1'], held: [], seq: 10 })).toMatchObject({ over: [{ messageId: 'P1' }], offered: false });
        expect(await kept()).toEqual(['P2']);
        // It is neither in the conversation nor waiting: another device decided about it.
        expect(await shown({ held: [], seq: 11 })).toMatchObject({ over: [{ messageId: 'P2' }] });
        expect(await kept()).toEqual([]);
      });

      it('is offered to the person once the server has other data', async () => {
        await taken(1, 9);
        expect(await shown({ line: { ...LINE, dataEpoch: 'data-2' }, held: [], seq: 99 })).toEqual({ over: [], offered: true });
        const [offer] = await main.act<object[]>('operations.offers');
        expect(offer).toMatchObject({ messageId: 'P1', task: { record: { fact: 'mayHaveRun', ranIn: 'notes' } } });
        expect(offer).not.toHaveProperty('accepted');
      });

      it('is kept by no record whose message the server did not take', async () => {
        const [op] = await main.open(newOperation('followUp', 1, { local }));
        const link = await main.connect();
        const refused = done(await link.refuse(sent(await link.send(op)), RpcErrorCode.notFound));
        await expect(main.act('operations.finish', { opId: op.opId, version: refused.version, accepted: true })).rejects.toThrow('did not take the message');
        expect(await main.get(op.opId)).toEqual(refused);
      });

      it('goes with the conversation the person deletes, and leaves those of others', async () => {
        await taken(1, 9);
        await main.act('operations.keepOffer', { offer: { opId: uuid(300), messageId: 'theirs', aside: true, task: { ...local, conversationId: 'other' } } });
        await main.act('operations.forget', { localConversationId: 'here' });
        await restart();
        expect(await kept()).toEqual(['theirs']);
      });
    });

    it('waits here with the conversation it was for, several of one conversation as well', async () => {
      await offer(1);
      await offer(5);
      await restart();
      expect(await main.act('operations.offers')).toEqual([offered(1), offered(5)]);
    });

    it('is edited one at a time, and what the message field held before waits as a message of its own', async () => {
      await offer(1);
      await offer(5);
      expect(await main.act('operations.editOffer', { opId: uuid(101), messageId: uuid(201) }))
        .toEqual({ ...offered(1), messageId: uuid(201), aside: true, editing: true });
      const draft = { opId: uuid(300), messageId: uuid(301), aside: true, task: { ...local, text: 'Draft', content: 'Draft' } };
      expect(await main.act('operations.editOffer', { opId: uuid(105), messageId: uuid(205), draft })).toMatchObject({ editing: true });
      await restart();
      expect(await main.act('operations.offers')).toEqual([
        { ...offered(1), messageId: uuid(201), aside: true }, { ...offered(5), messageId: uuid(205), aside: true, editing: true }, draft,
      ]);
    });

    it('changes nothing for a message that was decided about already', async () => {
      await offer(1);
      const draft = { opId: uuid(300), messageId: uuid(301), aside: true, task: local };
      expect(await main.act('operations.editOffer', { opId: uuid(999), messageId: uuid(201), draft })).toBeNull();
      expect(await main.act('operations.saveOffer', { opId: uuid(999), task: local })).toBe(false);
      expect(await main.act('operations.offers')).toEqual([offered(1)]);
    });

    it('keeps where it came from and whether it may have run while its words change', async () => {
      const record = {
        conversationId: 'notes', messageId: 'P', origin: [], source: 'user', hidden: false, digest: SHA,
        body: { content: 'Words of P', timestamp: 1 }, attachments: [], fact: 'mayHaveRun', ranIn: 'notes',
      };
      await main.act('operations.keepOffer', { offer: { ...offered(1), aside: true, task: { ...local, record } } });
      await main.act('operations.editOffer', { opId: uuid(101), messageId: uuid(201) });
      const task = { ...local, text: 'Other words', content: 'Other words', filePaths: ['/files/notes.pdf'] };
      expect(await main.act('operations.saveOffer', { opId: uuid(101), task })).toBe(true);
      await restart();
      expect(await main.act('operations.offers')).toEqual([
        { ...offered(1), messageId: uuid(201), aside: true, editing: true, task: { ...task, record } },
      ]);
      await expect(main.act('operations.saveOffer', { opId: uuid(101), task: { ...task, record } })).rejects.toThrow();
      await expect(main.act('operations.saveOffer', { opId: uuid(101), task: { ...task, conversationId: 'other' } })).rejects.toThrow('another conversation');
    });

    it('takes the place of the offer it is sent again for, once', async () => {
      await offer(1);
      const { record, ...params } = newOperation('followUp', 3).params;
      const again = (n: number) => main.act<Operation[]>('upload.prepareTask', {
        serverId: LINE.serverId, root: null, attachments: [], replaces: uuid(101),
        operation: { ...newOperation('followUp', n, { local }), params: { ...params, clientRequestId: uuid(n), record: { ...record as object, messageId: `P${n}` } } },
      });
      expect(await again(3)).toMatchObject([{ opId: uuid(103), state: 'prepared' }]);
      expect(await main.act('operations.offers')).toEqual([]);
      await expect(again(4)).rejects.toThrow('decided about already');
      expect(await main.list()).toMatchObject([{ opId: uuid(103) }]);
    });
  });

  describe('a new task', () => {
    const local = { conversationId: 'here', content: 'Hello', timestamp: 1, text: 'Hello', imagePaths: [], filePaths: [], folderPath: null };
    const task = (n: number) => {
      const operation = newOperation('createTask', n, { local });
      return { ...operation, params: { ...operation.params, workspace: { kind: 'empty' } } };
    };
    const revokeOf = (op: Operation, n: number) => {
      const revoke = newOperation('revoke', n, { targetOpId: op.opId, then: 'runHere' });
      return { ...revoke, params: {
        ...revoke.params, conversationId: op.subject, messageId: op.params.messageId, sourceKind: 'create', sourceRequestId: op.params.clientRequestId,
      } };
    };

    it('is created by its record alone', async () => {
      const [op] = await main.open(task(1));
      const link = await main.connect();
      const line = `${JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tasks.create', dataEpoch: LINE.dataEpoch, params: op.params })}\n`;
      await expect(main.act('link.send', { linkId: link.linkId, line })).rejects.toMatchObject({ code: 'invalid' });
      expect(link.written).toEqual([]);
      expect(await main.get(op.opId)).toMatchObject({ state: 'prepared' });
    });

    it('is offered to this computer once taken back, after a restart as well, until it is answered', async () => {
      const [op] = await main.open(task(1));
      const link = await main.connect();
      sent(await link.send(op));
      const [revoke] = await main.open(revokeOf(op, 2));
      const answer = done(await link.answer(sent(await link.send(revoke)), { input: 'neverReceived' }));
      expect(await main.act('operations.offers')).toEqual([]);
      expect(await main.act('operations.finish', { opId: answer.opId, version: answer.version, offer: true })).toMatchObject({ done: true });
      expect(await main.list()).toEqual([]);
      await restart();
      const offered = { opId: op.opId, messageId: op.params.messageId, task: local };
      expect(await main.act('operations.offers')).toEqual([offered]);
      expect(await main.act('operations.closeOffer', { opId: op.opId })).toBe(true);
      expect(await main.act('operations.closeOffer', { opId: op.opId })).toBe(false);
      expect(await main.act('operations.offers')).toEqual([]);
    });

    it('offers nothing of a record that holds no message', async () => {
      const [op] = await main.open(newOperation('stopTask', 1));
      const link = await main.connect();
      const concluded = done(await link.answer(sent(await link.send(op))));
      await expect(main.act('operations.finish', { opId: concluded.opId, version: concluded.version, offer: true })).rejects.toThrow('No message ends with the record');
      expect(await main.get(op.opId)).toEqual(concluded);
    });

    it('has its files listed while its record is there, and its copies deleted with it', async () => {
      const folder = path.join(dataDir, 'Desktop');
      await fs.mkdir(folder);
      await fs.writeFile(path.join(folder, 'table.txt'), 'a,b');
      const { local: kept, ...operation } = task(1);
      const { attachmentsDigest: _digest, origin: _origin, ...params } = operation.params;
      const [op] = await main.act<Operation[]>('upload.prepareTask', {
        serverId: LINE.serverId, root: null, attachments: [{ source: path.join(folder, 'table.txt'), name: 'table.txt' }],
        operation: { ...operation, params: { ...params, workspace: { kind: 'upload' } }, local: { ...kept!, filePaths: [path.join(folder, 'table.txt')] } },
      });
      expect(await main.act('operations.files', { opId: op.opId })).toMatchObject({ opId: op.opId });
      const copies = path.join(dataDir, 'cloud-attachments');
      expect(await fs.readdir(copies)).toHaveLength(1);
      await main.finish((await main.open(revokeOf(op, 2)))[0]);
      expect(await main.list()).toEqual([]);
      expect(await main.act('operations.files', { opId: op.opId })).toBeNull();
      expect(await fs.readdir(copies)).toEqual([]);
    });
  });

  describe('a move to the cloud', () => {
    const params = {
      conversationId: 'notes', clientRequestId: uuid(1), locationRevision: 2, packageSha256: sha256(packageDigestSource(PACKAGE)),
      origin: { deviceId: LINE.deviceId, path: '/workspace' },
    };
    const pack = (op: Operation, more: object = {}, content: object = PACKAGE) =>
      main.act<StepResult>('operations.packed', { opId: op.opId, version: op.version, params: { ...params, ...more }, package: content });

    it('sends the package it saved, also after a restart', async () => {
      const [op] = await main.open(newOperation('toCloud', 1));
      let link = await main.connect();
      expect(await link.send(op, op.method, { ...params, package: PACKAGE })).toMatchObject({ reason: 'notAllowed' });
      const packed = done(await pack(op));
      expect(packed).toMatchObject({ state: 'packed', params });
      await restart();
      const content = await main.act<object>('operations.package', { opId: op.opId });
      expect(content).toEqual(PACKAGE);
      expect(await main.act('operations.lease', { opId: op.opId })).toBe(true);
      link = await main.connect();
      const other = sha256(attachmentsDigestSource([]));
      expect(await link.send(packed, op.method, { ...params, packageSha256: other, package: content })).toMatchObject({ reason: 'otherRequest' });
      const asked = sent(await link.send(packed, op.method, { ...params, package: content }));
      await main.finish(done(await link.answer(asked)));
      expect(await main.act('operations.package', { opId: op.opId })).toBeNull();
    });

    it('saves no package of another request or with another digest', async () => {
      const [op] = await main.open(newOperation('toCloud', 1));
      await expect(pack(op, { clientRequestId: uuid(9) })).rejects.toThrow('another request');
      await expect(pack(op, {}, { ...PACKAGE, permissionMode: 'smart' })).rejects.toThrow('differs from its digest');
      expect(await main.get(op.opId)).toEqual(op);
      expect(await main.act('operations.package', { opId: op.opId })).toBeNull();
    });

    describe('with the messages that wait in it', () => {
      const place = { ...LINE, conversationId: 'notes', localConversationId: 'notes' };
      const save = (...ids: string[]) => main.act('inputs.save', { ...place, inputs: ids.map((id, n) => ({ id, text: `Words of ${id}`, timestamp: n })) });
      const rows = (...messageIds: string[]) => main.act<LocalInput[]>('inputs.list', { localConversationId: 'notes', messageIds });
      const waiting = async () => (await main.act<LocalInput[]>('inputs.list')).map(({ record }) => record.messageId);
      /** The move with its package, which takes `ids` along. */
      async function packed(...ids: string[]) {
        const kept = await rows(...ids);
        const content = { ...PACKAGE, inputs: {
          hold: 'none', records: kept.map(({ record }) => record), positions: kept.map(({ record }, position) => ({ messageId: record.messageId, state: 'queued', position })),
        } };
        const [op] = await main.open(newOperation('toCloud', 1));
        const more = { packageSha256: sha256(packageDigestSource(content)) };
        return { op: done(await pack(op, more, content)), params: { ...params, ...more, package: content } };
      }
      const drafts = (...ids: string[]) => ids.map((messageId, n) => ({ messageId, opId: uuid(200 + n), task: {
        conversationId: 'notes', content: messageId, timestamp: n, text: messageId, imagePaths: [], filePaths: [], folderPath: null,
      } }));

      it('decides nothing about them until the server has answered', async () => {
        await save('P', 'Q', 'later');
        const { op, params: request } = await packed('P', 'Q');
        expect(await waiting()).toEqual(['P', 'Q', 'later']);
        expect(await main.act('inputs.decide', { ...place, messageId: 'P', decision: 'drop' })).toBe(false);
        expect(await main.act('inputs.dispatch', { ...place, messageId: 'P', action: 'beginHere' })).toBe(false);
        await save('P');
        await main.act('inputs.save', { ...place, inputs: [], installed: ['P'] });
        expect(await rows('P')).toMatchObject([{ opId: op.opId, state: 'waiting', accepted: false }]);
        const asked = sent(await (await main.connect()).send(op, op.method, request));
        await restart();
        expect(await rows('P', 'Q')).toMatchObject([{ opId: op.opId }, { opId: op.opId }]);
        await main.act('operations.lease', { opId: op.opId });
        const link = await main.connect();
        await main.finish(done(await link.answer(sent(await link.send(asked, op.method, request)))));
        expect(await rows('P', 'Q')).toMatchObject([{ opId: null, accepted: true, record: { fact: 'never' } }, { opId: null, accepted: true }]);
        expect(await waiting()).toEqual(['later']);
      });

      it('gives them their places back when the server did not take the conversation', async () => {
        await save('P', 'Q');
        const before = await rows('P', 'Q');
        const { op, params: request } = await packed('P', 'Q');
        const link = await main.connect();
        const asked = sent(await link.send(op, op.method, request));
        await expect(link.refuse(asked, RpcErrorCode.alreadyHandled)).rejects.toThrow('no answer that ends');
        await link.recorded(asked, { known: false, revoked: false, now: nowOf({ writer: 'caller' }) });
        await main.finish(done(await main.advance(asked, { event: 'conclude' })));
        expect(await rows('P', 'Q')).toEqual(before);
        expect(await waiting()).toEqual(['P', 'Q']);
      });

      it('gives them back when the move is taken back before the server had it, and hands them over when it came too late', async () => {
        await save('P');
        const before = await rows('P');
        for (const target of ['neverReceived', 'accepted']) {
          const { op, params: request } = await packed('P');
          const link = await main.connect();
          sent(await link.send(op, op.method, request));
          const [revoke] = await main.open(newOperation('revoke', 2, {
            method: 'handoff.toCloud.revoke', targetOpId: op.opId, params: { conversationId: 'notes', targetRequestId: uuid(1), clientRequestId: uuid(2) },
          }));
          await main.finish(done(await link.answer(sent(await link.send(revoke)), { target })));
          expect(await main.list()).toEqual([]);
          if (target === 'neverReceived') expect(await rows('P')).toEqual(before);
          else expect(await rows('P')).toMatchObject([{ opId: null, accepted: true }]);
        }
      });

      it('gives them back when this computer is connected to other server data, as ones that may have run once the request had left', async () => {
        await save('P');
        const before = await rows('P');
        const RESTORED = { ...LINE, dataEpoch: 'data-2' };
        const unsent = await packed('P');
        await expect(main.advance(unsent.op, { event: 'lineLeft' })).rejects.toThrow('still has the server data');
        await main.connect(RESTORED.dataEpoch);
        await main.finish(done(await main.advance(unsent.op, { event: 'lineLeft' })));
        expect(await rows('P')).toEqual(before);
        const { op, params: request } = await packed('P');
        const asked = sent(await (await main.connect()).send(op, op.method, request));
        await expect(main.advance(asked, { event: 'lineLeft' })).rejects.toThrow('still has the server data');
        await main.connect(RESTORED.dataEpoch);
        await main.finish(done(await main.advance(asked, { event: 'lineLeft' })));
        expect(await main.list()).toEqual([]);
        expect(await rows('P')).toMatchObject([{ opId: null, accepted: false, state: 'waiting', record: { fact: 'mayHaveRun', ranIn: 'notes' } }]);
      });

      it('offers them to the person when the server took the conversation and deleted it', async () => {
        await save('P', 'Q');
        const { op, params: request } = await packed('P', 'Q');
        const link = await main.connect();
        const asked = sent(await link.send(op, op.method, request));
        const concluded = done(await link.answer(asked, { now: nowOf({ writer: 'none', deleted: true }) }));
        const finish = (more: object) => main.act<StepResult>('operations.finish', { opId: op.opId, version: concluded.version, ...more });
        await expect(finish({ drafts: drafts('P') })).rejects.toThrow('has no draft');
        expect(await main.get(op.opId)).toEqual(concluded);
        expect(await finish({ drafts: drafts('Q', 'P') })).toMatchObject({ done: true });
        expect(await main.act('operations.offers')).toMatchObject(['P', 'Q'].map(messageId => ({
          messageId: expect.not.stringMatching(`^${messageId}$`), aside: true, origin: { line: LINE, conversationId: 'notes' },
          task: { text: messageId, record: { messageId, fact: 'mayHaveRun', ranIn: 'notes' } },
        })));
        expect(await waiting()).toEqual([]);
      });

      /** The move with `ids` that the server accepted; the copy here shows none of them yet. */
      async function moved(...ids: string[]) {
        await save(...ids);
        const { op, params: request } = await packed(...ids);
        const link = await main.connect();
        await main.finish(done(await link.answer(sent(await link.send(op, op.method, request)))));
      }
      const unseen = async () => (await main.act<LocalInput[]>('inputs.list', { localConversationId: 'notes' })).map(({ record }) => record.messageId);

      it('offers those the copy never showed, in their order, when the conversation is deleted there later', async () => {
        await moved('P', 'Q');
        await restart();
        expect(await unseen()).toEqual(['P', 'Q']);
        await expect(main.act('operations.keepAside', { localConversationId: 'notes', drafts: drafts('P') })).rejects.toThrow('has no draft');
        expect(await main.act('operations.offers')).toEqual([]);
        await main.act('operations.keepAside', { localConversationId: 'notes', drafts: drafts('Q', 'P') });
        expect(await main.act('operations.offers')).toMatchObject(['P', 'Q'].map(messageId => ({
          aside: true, origin: { line: LINE, conversationId: 'notes' }, task: { text: messageId, record: { messageId, fact: 'mayHaveRun', ranIn: 'notes' } },
        })));
        expect(await unseen()).toEqual([]);
      });

      describe('once this computer has other server data', () => {
        const leave = async (line: { deviceId: string; dataEpoch?: string } | null, ...ids: string[]) => {
          await pairedWith(line);
          await main.act('operations.leaveLine', { localConversationId: 'notes', drafts: drafts(...ids) });
        };
        const left = async (leftFor: object | null) => (await main.act<LocalInput[]>('inputs.list', { leftFor })).map(({ record }) => record.messageId);
        const { dataEpoch: _dataEpoch, ...paired } = LINE;

        it.each([
          ['without a server', null, true], ['with a restored one', { ...LINE, dataEpoch: 'data-2' }, true],
          ['paired again', { ...LINE, deviceId: 'desktop-2' }, true], ['with the same one', LINE, false],
          ['before the server told its data', paired, false],
        ])('names what it left (%s)', async (_name, line, isLeft) => {
          await moved('P');
          await save('Q');
          expect(await left(line)).toEqual(isLeft ? ['P', 'Q'] : []);
          await leave(line, 'P', 'Q');
          expect(await main.act('operations.offers')).toHaveLength(isLeft ? 2 : 0);
        });

        it('offers what the server has as messages that may have run, and one that waited here alone as it was', async () => {
          await moved('P');
          await save('Q');
          await restart();
          await leave(null, 'P', 'Q');
          expect(await main.act('operations.offers')).toMatchObject([
            { aside: true, origin: { line: LINE, conversationId: 'notes' }, task: { text: 'P', record: { fact: 'mayHaveRun', ranIn: 'notes' } } },
            { aside: true, origin: { line: LINE, conversationId: 'notes' }, task: { text: 'Q', record: { messageId: 'Q', fact: 'never' } } },
          ]);
          expect(await left(null)).toEqual([]);
          expect(await waiting()).toEqual([]);
        });

        it('leaves a message to the move that holds it, and one that was changed meanwhile', async () => {
          await save('P', 'Q');
          await packed('P');
          expect(await left(null)).toEqual(['Q']);
          await leave(null);
          expect(await main.act('operations.offers')).toEqual([]);
          expect(await waiting()).toEqual(['P', 'Q']);
        });

        it('names the attachments that never arrived', async () => {
          const file = { name: 'table.txt', size: 3, sha256: sha256('abc') };
          const digest = sha256(inputDigestSource('Read it', [file]));
          const record = { ...(newOperation('followUp', 1).params.record as object), digest, body: { content: 'Read it', timestamp: 1 }, attachments: [file] };
          await main.act('inputs.receive', {
            ...place, handoffId: uuid(7), inputs: { hold: 'user', records: [record], positions: [{ messageId: 'P', state: 'waiting', position: 1 }] }, saved: [],
          });
          await leave(null, 'P');
          const [offer] = await main.act<LocalOffer[]>('operations.offers');
          expect(offer.task).toMatchObject({ missing: ['table.txt'], record: { fact: 'mayHaveRun', ranIn: 'notes' } });
          const { record: _record, missing: _missing, ...task } = offer.task;
          await main.act('operations.saveOffer', { opId: offer.opId, task: { ...task, text: 'Read it again' } });
          expect(await main.act('operations.offers')).toMatchObject([{ task: { text: 'Read it again', missing: ['table.txt'] } }]);
        });
      });

      describe('in a copy of the conversation', () => {
        const FOLDERS = { from: '/data/conversations/notes', to: '/data/conversations/copy' };
        const openCopy = (copyId = 'copy') => main.act<string>('operations.openCopy', { conversationId: 'notes', copyId });
        const close = (line: object | null | undefined, more: object = {}) =>
          main.act<boolean>('operations.closeCopy', { conversationId: 'notes', copyId: 'copy', ...(line !== undefined && { line }), drafts: [], folders: FOLDERS, ...more });
        const inside = async () => (await main.act<LocalOffer[]>('operations.offers')).map(({ task }) => [task.conversationId, task.text]);
        const RESTORED = { ...LINE, dataEpoch: 'data-2' };

        it('keeps the id it began with, after a restart as well, until it is finished once', async () => {
          expect(await openCopy()).toBe('copy');
          await restart();
          expect(await openCopy('another')).toBe('copy');
          expect(await main.act('operations.copies')).toEqual([{ conversationId: 'notes', copyId: 'copy' }]);
          expect(await close(null)).toBe(true);
          expect(await main.act('operations.copies')).toEqual([]);
          expect(await close(null, { drafts: drafts('P') })).toBe(false);
          expect(await inside()).toEqual([]);
        });

        it('takes along what other server data left, under new message ids and with the files of the copy', async () => {
          await moved('P');
          const picture = `${FOLDERS.from}/outputs/cloud/a.png`;
          await main.connect(RESTORED.dataEpoch);
          await main.act('operations.leaveLine', { localConversationId: 'notes', drafts: drafts('P').map(draft => ({ ...draft, task: { ...draft.task, imagePaths: [picture] } })) });
          const [before] = await main.act<LocalOffer[]>('operations.offers');
          await openCopy();
          await close(RESTORED);
          const [after, ...more] = await main.act<LocalOffer[]>('operations.offers');
          expect(more).toEqual([]);
          expect(after).toEqual({ ...before, messageId: after.messageId, task: { ...before.task, conversationId: 'copy', imagePaths: [`${FOLDERS.to}/outputs/cloud/a.png`] } });
          expect(after.messageId).not.toBe(before.messageId);
        });

        it('leaves the messages of the present data where they are, and takes them when the conversation leaves', async () => {
          await moved('P');
          await pairedWith(null);
          await main.act('operations.leaveLine', { localConversationId: 'notes', drafts: drafts('P') });
          await openCopy();
          await close(LINE);
          expect(await inside()).toEqual([['notes', 'P']]);
          await openCopy();
          await close(undefined);
          expect(await inside()).toEqual([['copy', 'P']]);
        });

        it('takes a message of the queue out of it, with its record, and one the page describes', async () => {
          await save('Q');
          await openCopy();
          const own = { opId: uuid(60), messageId: 'field', task: { ...drafts('Q')[0].task, text: 'In the field', content: 'In the field' } };
          await close(RESTORED, { drafts: [...drafts('Q'), own] });
          expect(await waiting()).toEqual([]);
          expect(await main.act('operations.offers')).toMatchObject([
            { aside: true, origin: { line: LINE }, task: { conversationId: 'copy', text: 'Q', record: { messageId: 'Q', fact: 'never' } } },
            { aside: true, task: { conversationId: 'copy', text: 'In the field' } },
          ]);
        });

        it('is forgotten with the conversation, or with the copy', async () => {
          for (const localConversationId of ['notes', 'copy']) {
            await openCopy();
            await main.act('operations.forget', { localConversationId });
            expect(await main.act('operations.copies')).toEqual([]);
          }
        });

        it('knows whether the conversation ever had messages of other server data', async () => {
          const had = (line: object | null, more: object = {}) => main.act<boolean>('operations.hadOther', { localConversationId: 'notes', line, ...more });
          expect(await had(RESTORED)).toBe(false);
          await moved('P');
          expect([await had(LINE), await had(RESTORED), await had(RESTORED, { waiting: true })]).toEqual([false, true, false]);
          await main.connect(RESTORED.dataEpoch);
          await main.act('operations.leaveLine', { localConversationId: 'notes', drafts: drafts('P') });
          expect([await had(RESTORED), await had(RESTORED, { waiting: true })]).toEqual([true, true]);
        });
      });

      it('forgets them with the conversation, but none a move still holds', async () => {
        await moved('P');
        await save('Q');
        await packed('Q');
        expect(await main.act('inputs.owners')).toEqual(['notes']);
        await main.act('operations.forget', { localConversationId: 'notes' });
        expect(await rows('P', 'Q')).toMatchObject([{ record: { messageId: 'Q' } }]);
      });

      it('names no conversation once nothing is kept for it', async () => {
        await moved('P');
        await main.act('operations.forget', { localConversationId: 'notes' });
        expect(await main.act('inputs.owners')).toEqual([]);
      });

      it('takes no message that was decided about, and saves no package then', async () => {
        await save('P', 'Q');
        const [p, q] = await rows('P', 'Q');
        await main.act('inputs.decide', { ...place, messageId: 'Q', decision: 'drop' });
        const content = { ...PACKAGE, inputs: { hold: 'none', records: [p.record, q.record], positions: ['P', 'Q'].map((messageId, position) => ({ messageId, state: 'queued', position })) } };
        const [op] = await main.open(newOperation('toCloud', 1));
        await expect(pack(op, { packageSha256: sha256(packageDigestSource(content)) }, content)).rejects.toThrow('does not wait on this computer');
        expect(await main.get(op.opId)).toEqual(op);
        expect(await waiting()).toEqual(['P']);
      });

      describe('when another message of the same origin has run', () => {
        const ROOT = { conversationId: 'notes', messageId: 'P' };
        const local = { conversationId: 'here', content: 'Words of P', timestamp: 1, text: 'Words of P', imagePaths: [], filePaths: [], folderPath: null };
        const HELD = { fact: 'mayHaveRun', ranIn: 'elsewhere' };
        /** `messageId` made from P, in the conversation `conversationId`. */
        const made = (messageId: string, conversationId = 'notes') => ({
          ...newOperation('followUp', 1).params.record as object, conversationId, messageId, origin: [ROOT],
        });
        const ran = (messageId = 'X', ranIn = 'elsewhere') => main.act<boolean>('operations.ran', { runs: [{ root: ROOT, messageId, ranIn }] });
        const keep = (n: number, messageId: string) => main.act('operations.keepOffer', { offer: {
          opId: uuid(n), messageId, aside: true, origin: { line: LINE, conversationId: 'notes' }, task: { ...local, record: made(messageId) },
        } });
        const offers = () => main.act<LocalOffer[]>('operations.offers');
        const followUp = (n: number, messageId: string) => {
          const operation = newOperation('followUp', n, { local, conversation: 'other' });
          return { ...operation, params: { ...operation.params, record: made(messageId, 'other') } };
        };

        it('holds those that wait, are offered or have not left, and leaves other messages alone', async () => {
          await save('P', 'other');
          await keep(301, 'offered');
          const [unsent] = await main.open(followUp(3, 'unsent'));
          expect(await ran()).toBe(true);
          expect(await ran()).toBe(false);
          await restart();
          expect(await rows('P', 'other')).toMatchObject([{ record: HELD }, { record: { fact: 'never' } }]);
          expect(await offers()).toMatchObject([{ messageId: 'offered', task: { record: HELD } }]);
          const [message, revoke] = await main.list();
          expect(message).toEqual({ ...unsent, version: message.version, local: { ...unsent.local, record: { ...made('unsent', 'other'), ...HELD } } });
          expect(revoke).toMatchObject({ kind: 'revoke', targetOpId: unsent.opId, causeOpId: unsent.opId, then: 'return', params: { mode: 'ifNotCommitted' } });
          expect(await main.act('operations.finish', { opId: revoke.opId, version: revoke.version, offer: true })).toMatchObject({ done: true });
          expect((await offers()).map(({ messageId, task }) => [messageId, task.record?.fact])).toEqual([['offered', 'mayHaveRun'], ['unsent', 'mayHaveRun']]);
        });

        it('repeats a request on its way as it was sent, and only counts its message as one that may have run', async () => {
          const [op] = await main.open(followUp(3, 'sent'));
          const asked = sent(await (await main.connect()).send(op));
          await ran();
          const [now, ...others] = await main.list();
          expect(others).toEqual([]);
          expect(now).toMatchObject({ params: asked.params, askedAt: asked.askedAt, local: { record: HELD } });
        });

        it('holds nothing of the message that ran itself', async () => {
          await save('P');
          expect(await ran('P')).toBe(false);
          expect(await rows('P')).toMatchObject([{ record: { fact: 'never' } }]);
        });

        it('takes one that came with the conversation out of the queue, whether the run is known before it or after it', async () => {
          const receive = (handoffId: string, messageId: string) => main.act('inputs.receive', { ...place, handoffId, saved: [], inputs: {
            hold: 'none', records: [made(messageId)], positions: [{ messageId, state: 'queued', position: 0 }],
          } });
          await receive('move-1', 'before');
          expect(await rows('before')).toMatchObject([{ state: 'queued', record: { fact: 'never' } }]);
          await ran();
          await receive('move-2', 'after');
          expect(await rows('before', 'after')).toMatchObject([{ state: 'waiting', record: HELD }, { state: 'waiting', record: HELD }]);
        });

        it('holds one that comes later: a draft, a message of the queue, and one the page still counts as never run', async () => {
          await ran();
          await keep(301, 'offered');
          expect(await offers()).toMatchObject([{ task: { record: HELD } }]);
          await save('P');
          expect(await rows('P')).toMatchObject([{ state: 'waiting', record: HELD }]);
          expect(await main.act('inputs.dispatch', { ...place, messageId: 'P', action: 'beginHere' })).toBe(false);
          await expect(main.open(followUp(3, 'new'))).rejects.toThrow('same origin has run');
          expect(await main.list()).toEqual([]);
        });

        it('takes one the person confirmed', async () => {
          await ran();
          const operation = followUp(3, 'confirmed');
          const [op] = await main.open({
            ...operation, params: { ...operation.params, seenFact: 'mayHaveRun' }, local: { ...local, record: { ...made('offered'), ...HELD } } as never,
          });
          expect(op.state).toBe('prepared');
          expect(await main.list()).toHaveLength(1);
        });

        it('holds them with the word of the person that one goes again, whatever the server answers', async () => {
          await save('P');
          await keep(301, 'offered');
          const [op] = await main.open(newOperation('decideInput', 3, { params: {
            conversationId: 'notes', clientRequestId: uuid(3), messageId: 'P', seenFact: 'mayHaveRun', decision: 'send', newMessageId: 'again',
          } }));
          expect(await offers()).toMatchObject([{ task: { record: { fact: 'mayHaveRun', ranIn: 'notes' } } }]);
          const link = await main.connect();
          await main.finish(done(await link.refuse(sent(await link.send(op)), RpcErrorCode.alreadyHandled)));
          await restart();
          expect(await offers()).toMatchObject([{ task: { record: { fact: 'mayHaveRun', ranIn: 'notes' } } }]);
          expect(await rows('P')).toMatchObject([{ state: 'waiting', record: { fact: 'mayHaveRun', ranIn: 'notes' } }]);
        });

        it('holds them when one starts here or is sent from the message field, and lets them go again when nothing started', async () => {
          await save('P');
          expect(await main.act('inputs.dispatch', { ...place, messageId: 'P', action: 'beginHere' })).toBe(true);
          await main.act('inputs.dispatch', { ...place, messageId: 'P', action: 'release' });
          await keep(301, 'offered');
          expect(await offers()).toMatchObject([{ task: { record: { fact: 'never' } } }]);
          expect(await main.act('operations.closeOffer', { opId: uuid(301), startedIn: 'here' })).toBe(true);
          expect(await rows('P')).toMatchObject([{ state: 'waiting', record: { fact: 'mayHaveRun', ranIn: 'here' } }]);
        });

        it('takes back a move that has not left, and gives each message its place with what is known of it', async () => {
          await save('P', 'other');
          const { op } = await packed('P', 'other');
          expect(await ran()).toBe(true);
          const revoke = (await main.list()).find(({ kind }) => kind === 'revoke')!;
          expect(revoke).toMatchObject({ method: 'handoff.toCloud.revoke', targetOpId: op.opId, causeOpId: op.opId });
          await main.finish(revoke);
          expect(await main.list()).toEqual([]);
          expect(await rows('P', 'other')).toMatchObject([
            { opId: null, accepted: false, record: HELD }, { opId: null, accepted: false, record: { fact: 'never' } },
          ]);
        });

        it('leaves a move on its way as it was sent', async () => {
          await save('P');
          const { op, params: request } = await packed('P');
          sent(await (await main.connect()).send(op, op.method, request));
          await ran();
          expect(await main.list()).toMatchObject([{ opId: op.opId, state: 'asked' }]);
        });

        it('packs the conversation again when a message of the package was held meanwhile', async () => {
          await save('P');
          const [{ record }] = await rows('P');
          const [op] = await main.open(newOperation('toCloud', 1));
          const content = { ...PACKAGE, inputs: { hold: 'none', records: [record], positions: [{ messageId: 'P', state: 'queued', position: 0 }] } };
          await ran();
          expect(await pack(op, { packageSha256: sha256(packageDigestSource(content)) }, content)).toMatchObject({ done: false, record: { opId: op.opId, state: 'prepared' } });
        });
      });
    });
  });

  /** The move to this computer once the server has taken its request. */
  async function taken(link: Awaited<ReturnType<typeof main.connect>>, op: Operation): Promise<Operation> {
    const asked = sent(await link.send(op));
    await expect(main.advance(asked, { event: 'moveAccepted' })).rejects.toThrow('has not taken the move');
    await link.hear();
    await expect(main.advance(asked, { event: 'conclude' })).rejects.toThrow('no answer that ends');
    return done(await main.advance(asked, { event: 'moveAccepted' }));
  }

  it('installs the package of a move to this computer before it completes the move', async () => {
    const [op] = await main.open(newOperation('toDevice', 1));
    const link = await main.connect();
    const completion = (packageVersion: number) => ({
      conversationId: 'notes', requestId: uuid(1), packageVersion, clientRequestId: op.moveBack!.completeRequestId,
    });
    expect(await link.send(op, 'handoff.toDevice.complete', completion(4))).toMatchObject({ reason: 'notAllowed' });
    const receiving = await taken(link, op);
    const received = done(await main.act('operations.received', { opId: op.opId, version: receiving.version, package: payload(4) }));
    expect(received).toMatchObject({ state: 'received', moveBack: { handoffId: uuid(1), packageVersion: 4 } });
    expect(await link.send(received, 'handoff.toDevice.complete', completion(3))).toMatchObject({ reason: 'otherRequest' });
    const completing = sent(await link.send(received, 'handoff.toDevice.complete', completion(4)));
    const concluded = done(await link.answer(completing));
    expect(await main.act('operations.package', { opId: op.opId })).toEqual(payload(4));
    const installed = done(await main.advance(concluded, { event: 'filesInstalled' }));
    expect(installed).toMatchObject({ state: 'concluded', installed: true });
    done(await main.finish(installed));
    expect(await main.act('operations.package', { opId: op.opId })).toBeNull();
  });

  it('takes a later version of a package in place of the earlier one, and only what this move asked for', async () => {
    const [op] = await main.open(newOperation('toDevice', 1));
    const link = await main.connect();
    const receiving = await taken(link, op);
    const receive = (at: Operation, content: object) => main.act('operations.received', { opId: op.opId, version: at.version, package: content });
    await expect(receive(receiving, { ...payload(4), requestId: uuid(9) })).rejects.toThrow('another request');
    await expect(receive(receiving, { ...payload(4), conversationId: 'other' })).rejects.toThrow('another request');
    await expect(receive(receiving, { ...payload(4), deviceId: 'other' })).rejects.toThrow('another request');
    expect(await main.act('operations.package', { opId: op.opId })).toBeNull();

    const received = done(await receive(receiving, payload(4)));
    const completing = sent(await link.send(received, 'handoff.toDevice.complete', {
      conversationId: 'notes', requestId: uuid(1), packageVersion: 4, clientRequestId: op.moveBack!.completeRequestId,
    }));
    const again = done(await main.advance(completing, { event: 'packageChanged' }));
    // The team of the conversation, which this computer does not have, is kept with it.
    const withTeam = { ...payload(5), team: { id: 'reports', name: 'Reports', leader: 'lead', members: ['reader'], missingMembers: 0, requirePlanApproval: true } };
    expect(done(await receive(again, withTeam))).toMatchObject({ state: 'received', moveBack: { packageVersion: 5 } });
    expect(await main.act('operations.package', { opId: op.opId })).toEqual(withTeam);
  });

  it('keeps what was installed of a move that was completed before it was taken back', async () => {
    const [op] = await main.open(newOperation('toDevice', 1));
    const link = await main.connect();
    const receiving = await taken(link, op);
    const received = done(await main.act('operations.received', { opId: op.opId, version: receiving.version, package: payload(4) }));
    const completing = sent(await link.send(received, 'handoff.toDevice.complete', {
      conversationId: 'notes', requestId: uuid(1), packageVersion: 4, clientRequestId: op.moveBack!.completeRequestId,
    }));
    await main.open(newOperation('revoke', 2, {
      targetOpId: op.opId, method: 'handoff.toDevice.revoke', params: { conversationId: 'notes', targetRequestId: uuid(1), clientRequestId: uuid(2) },
    }));
    expect(await main.advance(completing, { event: 'packageChanged' })).toMatchObject({ done: false });
    expect(done(await main.advance(completing, { event: 'filesInstalled' }))).toMatchObject({ state: 'completing', installed: true });
  });
});
