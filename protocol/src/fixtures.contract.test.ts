import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { ZodType } from 'zod';
import {
  CAPABILITIES, MIN_CLIENT_PROTOCOL, MIN_SERVER_PROTOCOL, PROTOCOL_VERSION, ProtocolError, RpcErrorCode, channelGroup, checkCompatibility, decodeLine,
  decodePairFrames, encodeLine, encodePairFrame, events, futureHttp, futureMethods, methods,
} from './index.ts';
import type { PairFrame } from './index.ts';
import completedWithoutConversation from '../fixtures/invalid/triggers.list.response.json' with { type: 'json' };
import created from '../fixtures/v1/tasks.create.response.json' with { type: 'json' };

// `worker/` holds the worker protocol, which `worker.contract.test.ts` checks.
const fixtures = import.meta.glob<string>(['../fixtures/v1/**/*.json', '!../fixtures/v1/worker/**', '../fixtures/v2/*.json'], {
  eager: true, query: '?raw', import: 'default',
});
type MethodSchemas = { params: ZodType; result: ZodType };
const rpcMethods = new Map<string, MethodSchemas>(Object.entries({ ...methods, ...futureMethods }));
const rpcEvents = new Map<string, ZodType>(Object.entries(events));
const httpEndpoints = new Map<string, MethodSchemas>(Object.entries(futureHttp));
const checkFixturesScript = fileURLToPath(new URL('../../scripts/check-protocol-fixtures.mjs', import.meta.url));

it('requires project migration support at both ends and identifies the older peer', () => {
  const current = { protocolVersion: PROTOCOL_VERSION, minClientProtocol: MIN_CLIENT_PROTOCOL, minServerProtocol: MIN_SERVER_PROTOCOL };
  expect(checkCompatibility(current, { protocolVersion: 1, minClientProtocol: 1 })).toBe('serverTooOld');
  expect(checkCompatibility({ protocolVersion: 1, minServerProtocol: 1 }, current)).toBe('clientTooOld');
  expect(checkCompatibility(current, current)).toBe('ok');
  expect(PROTOCOL_VERSION).toBe(2);
});

it('carries the original clock of an initial project copy', () => {
  const params = { clientRequestId: '00000000-0000-4000-8000-000000000001', memory: [{
    path: 'memory/a.md', sha256: 'a'.repeat(64), size: 1, transferId: 'transfer',
    hlc: { time: 0, counter: 0, deviceId: 'desktop' },
  }] };
  expect(methods['migration.apply'].params.parse(params)).toEqual(params);
});

describe('protocol fixtures', () => {
  it('discovers protocol fixtures', () => {
    expect(RpcErrorCode.nameTakenBySpelling).toBe(-32016);
    expect(RpcErrorCode.certificateFailed).toBe(-32017);
    expect(RpcErrorCode.dataEpochChanged).toBe(-32018);
    expect(RpcErrorCode).toMatchObject({ tooManyUploads: -32019, uploadGone: -32020, attachmentsGone: -32021,
      conversationBusy: -32022, snapshotExpired: -32023, notYours: -32024 });
    expect(Object.keys(fixtures).length).toBeGreaterThan(0);
  });

  it.each(Object.entries(fixtures))('validates and round trips %s', (file, source) => {
    const filename = file.slice(file.lastIndexOf('/') + 1, -'.json'.length);
    const name = filename.slice(0, filename.lastIndexOf('.'));
    const direction = filename.slice(filename.lastIndexOf('.') + 1);
    const raw: unknown = JSON.parse(source);
    const http = httpEndpoints.get(name);
    if (http && (direction === 'request' || direction === 'response')) {
      expect(http[direction === 'request' ? 'params' : 'result'].parse(raw)).toEqual(raw);
      return;
    }

    if (file === '../fixtures/v1/library.push.request.json') {
      expect(() => decodeLine(source)).toThrow('Invalid params for library.push');
      return;
    }
    const message = decodeLine(source);
    expect(encodeLine(message)).toBe(source.replace(/\r\n$/, '\n'));
    if (direction === 'event' && 'method' in message && message.method === 'event' && !('id' in message)) {
      expect(message.params.type).toBe(name);
      const schema = rpcEvents.get(name);
      expect(schema).toBeDefined();
      expect(schema?.parse(message.params.payload)).toEqual(message.params.payload);
    } else if (direction === 'request' && 'method' in message) {
      expect(message.method).toBe(name);
      expect(rpcMethods.get(name)?.params.parse(message.params)).toEqual(message.params);
    } else if (direction === 'response' && 'result' in message) {
      expect(rpcMethods.get(name)?.result.parse(message.result)).toEqual(message.result);
    } else if (direction === 'error' && 'error' in message) {
      expect(rpcMethods.has(name)).toBe(true);
      expect(Object.values(RpcErrorCode)).toContain(message.error.code);
    } else {
      throw new Error(`Unexpected fixture shape: ${file}`);
    }
  });

  it('covers every registered method and event', () => {
    const result = spawnSync(process.execPath, [checkFixturesScript], { encoding: 'utf8' });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  it('requires versioned library and project decision examples for both sides of pairing', () => {
    for (const rpc of ['library.push.request', 'library.push.response', 'library.pull.response',
      'migration.apply.request', 'migration.apply.response']) {
      expect.soft(fixtures['../fixtures/v2/' + rpc + '.json']).toBeDefined();
    }
  });

  it('reports missing request, response, and event fixtures with exit code 1', () => {
    const directory = fileURLToPath(new URL('.', import.meta.url));
    const result = spawnSync(process.execPath, [checkFixturesScript, directory], { encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('session.hello.request.json');
    expect(result.stderr).toContain('session.hello.response.json');
    expect(result.stderr).toContain('run.state.event.json');
  });
});

describe('protocol compatibility', () => {
  const v1 = { protocolVersion: 1, minServerProtocol: 1, minClientProtocol: 1 };

  it('accepts mutually compatible versions', () => {
    expect(checkCompatibility(v1, { ...v1, protocolVersion: 2 })).toBe('ok');
    expect(new Set(CAPABILITIES).size).toBe(24);
    expect(CAPABILITIES).toContain('liveOutput');
  });

  it('identifies which peer requires an update', () => {
    expect(checkCompatibility(v1, { ...v1, protocolVersion: 2, minClientProtocol: 2 })).toBe('clientTooOld');
    expect(checkCompatibility({ ...v1, protocolVersion: 2, minServerProtocol: 2 }, v1)).toBe('serverTooOld');
  });
});

describe('RPC validation', () => {
  it('requires waitingFor and pending together only for waiting cloud conversations', () => {
    const item = { id: 'notes', title: 'Notes', location: 'cloud', locationCurrent: true, status: 'waiting', updatedAt: 1, contentRevision: 1 };
    const wait = { waitingFor: 'approval', pending: { id: 'a', revision: 0, detail: { command: 'rm draft.txt' } } };
    const accepts = (entry: object) => methods['conversations.list'].result.safeParse({
      items: [entry], deletedIds: [], deletedCursor: 0,
    }).success;
    expect(accepts({ ...item, ...wait })).toBe(true);
    expect(accepts({ ...item, waitingFor: wait.waitingFor })).toBe(false);
    expect(accepts({ ...item, pending: wait.pending })).toBe(false);
    expect(accepts({ ...item, status: 'running', pending: wait.pending })).toBe(false);
    expect(accepts({ ...item, ...wait, status: 'running' })).toBe(false);
    expect(accepts({ ...item, location: 'device' })).toBe(true);
    expect(accepts({ ...item, location: 'device', pending: wait.pending })).toBe(false);
    expect(accepts({ ...item, ...wait, location: 'device' })).toBe(false);
  });

  it('reserves space for the envelope of an eight MiB mirror chunk', () => {
    const params = { conversationId: 'notes', transferId: '00000000-0000-4000-8000-000000000001',
      clientRequestId: '00000000-0000-4000-8000-000000000002', offset: 0, last: false, data: 'A'.repeat(8 * 1024 ** 2) };
    expect(methods['conversations.mirror.chunk'].params.safeParse(params).success).toBe(false);
    expect(methods['conversations.mirror.chunk'].params.safeParse({ ...params, data: 'AAAA' }).success).toBe(true);
  });
  it('round trips the backup key challenge and its proof', () => {
    const method = methods['backup.setKey'];
    const params = { clientRequestId: '00000000-0000-4000-8000-000000000222', recipient: 'age1example', identityFile: 'YWdl' };
    expect(method.params.parse({ ...params, stage: 'challenge' })).toEqual({ ...params, stage: 'challenge' });
    const offer = { challenge: 'YWdl', identityFile: 'YWdl' };
    expect(method.result.parse(offer)).toEqual(offer);
    const proof = Buffer.alloc(32, 1).toString('base64');
    expect(method.params.parse({ ...params, proof })).toEqual({ ...params, proof });
  });
  it('accepts migration device tools without accepting connector credentials in those entries', () => {
    const entry = {
      connectorId: 'local', name: 'Local files', reason: 'userExcluded',
      tools: [{ name: 'read', description: 'Read a file', inputSchema: { type: 'object' } }],
    };
    const params = { clientRequestId: '00000000-0000-4000-8000-000000000001', deviceTools: [entry] };
    expect(methods['migration.apply'].params.parse(params)).toEqual(params);
    expect(methods['migration.apply'].params.safeParse({
      ...params, deviceTools: [{ ...entry, env: {} }],
    }).success).toBe(false);
  });

  it('requires a conversation for a completed trigger run', () => {
    expect(methods['triggers.list'].result.safeParse(completedWithoutConversation.result).success).toBe(false);
  });

  it('accepts a run without a conversation only as a refused occurrence with its reason', () => {
    const refused = { id: 'r', startedAt: 1, completedAt: 1, conversationId: '', status: 'error', error: 'eventTooLarge' };
    const trigger = { ...refused, triggerId: 't' };
    const schedule = { ...refused, scheduledTaskId: 's' };
    const triggerRuns = (runs: unknown[]) => methods['triggers.list'].result.safeParse({
      items: [{ ...completedWithoutConversation.result.items[0], runs }],
    }).success;
    const scheduleRuns = (runs: unknown[]) => methods['schedules.list'].result.safeParse({ items: [{
      id: 's', name: 'Report', status: 'active', location: 'cloud', timezone: 'UTC', createdAt: 1, updatedAt: 1, totalRuns: 1,
      prompt: 'Report', schedule: { frequency: 'manual' }, runs,
    }] }).success;
    expect([triggerRuns([trigger]), scheduleRuns([schedule])]).toEqual([true, true]);
    for (const changed of [{ error: 'Model unavailable' }, { error: undefined }, { completedAt: undefined }]) {
      expect([triggerRuns([{ ...trigger, ...changed }]), scheduleRuns([{ ...schedule, ...changed }])]).toEqual([false, false]);
    }
  });

  it('accepts a failure reason on a failed run only', () => {
    const failed = { conversationId: 'c1', state: 'failed', reason: 'settingsNotSynced' };
    expect(events['run.state'].parse(failed)).toEqual(failed);
    expect(events['run.state'].parse({ ...failed, reason: 'environmentLost' })).toEqual({ ...failed, reason: 'environmentLost' });
    expect(events['run.state'].safeParse({ ...failed, state: 'finished' }).success).toBe(false);
    expect(events['run.state'].safeParse({ ...failed, reason: 'somethingElse' }).success).toBe(false);
  });

  it('lists the failure reason of a failed cloud task only', () => {
    const item = { id: 'c1', title: 'Report', location: 'cloud', locationCurrent: true, status: 'failed', updatedAt: 1, contentRevision: 1, reason: 'environmentLost' };
    const listed = (entry: Record<string, unknown>) => methods['conversations.list'].result.safeParse({ items: [entry], deletedIds: [], deletedCursor: 0 }).success;
    expect(listed(item)).toBe(true);
    expect(listed({ ...item, status: 'finished' })).toBe(false);
    expect(listed({ ...item, location: 'device' })).toBe(false);
    expect(listed({ ...item, reason: 'somethingElse' })).toBe(false);
  });

  it.each([
    '{',
    '[]',
    '{"jsonrpc":"1.0","id":1,"result":null}',
    '{"jsonrpc":"2.0","id":1,"result":null,"error":{"code":-32603,"message":"Error"}}',
    '{"jsonrpc":"2.0","id":1,"method":"constructor","params":{}}',
    '{"jsonrpc":"2.0","id":1,"method":"tasks.stop","params":{"conversationId":"c1"}}',
    '{"jsonrpc":"2.0","method":"event","params":{"seq":1,"type":"run.state","payload":{}}}',
    '{"jsonrpc":"2.0","id":1,"result":null}\n{"jsonrpc":"2.0","id":2,"result":null}',
  ])('rejects invalid wire data %s', (line) => {
    expect(() => decodeLine(line)).toThrow(ProtocolError);
  });

  it('applies pagination defaults and validates limits', () => {
    expect(methods['conversations.read'].params.parse({ id: 'c1' })).toMatchObject({ limit: 200 });
    expect(methods['conversations.read'].params.safeParse({ id: 'c1', limit: 1001 }).success).toBe(false);
    const line = '{"jsonrpc":"2.0","id":1,"method":"conversations.read","params":{"id":"c1"}}\n';
    expect(encodeLine(decodeLine(line))).toBe(line);
  });

  it('allows a peer to advertise a capability added within v1', () => {
    const params = {
      deviceId: 'desktop-1', appVersion: '0.63.0', protocolVersion: 1,
      minServerProtocol: 1, platform: 'darwin', capabilities: ['tasks', 'newCapability'],
    };
    expect(methods['session.hello'].params.parse(params)).toEqual(params);
  });

  it('accepts a request without params when the method takes no arguments', () => {
    const line = '{"jsonrpc":"2.0","id":1,"method":"devices.list"}\n';
    expect(encodeLine(decodeLine(line))).toBe(line);
  });

  it('retains the structure of a JSON-RPC error response', () => {
    const line = '{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}\n';
    expect(encodeLine(decodeLine(line))).toBe(line);
  });

  it('validates the commit phase of a backup restore', () => {
    const params = {
      stage: 'commit', transferId: 'restore-1', identity: 'AGE-SECRET-KEY-1EXAMPLE',
      clientRequestId: '00000000-0000-4000-8000-000000000001',
    };
    const result = { stage: 'commit', verified: true, restored: true, dataEpoch: 'epoch-2' };
    expect(methods['backup.restore'].params.parse(params)).toEqual(params);
    expect(methods['backup.restore'].result.parse(result)).toEqual(result);
  });

  it('carries the latest rollback with any update status, whatever happened since', () => {
    const status = methods['update.status'].result;
    const lastRollback = { fromVersion: '0.63.0', toVersion: '0.63.1', at: 5, seq: 2 };
    const later = { state: 'available', fromVersion: '0.63.0', toVersion: '0.63.2', lastRollback };
    expect(status.parse(later)).toEqual(later);
    expect(events['update.status'].parse({ state: 'idle', lastRollback })).toEqual({ state: 'idle', lastRollback });
    expect(status.safeParse({ state: 'idle' }).success).toBe(true);
    expect(status.safeParse({ state: 'idle', lastRollback: { fromVersion: '0.63.0', at: 5, seq: 2 } }).success).toBe(false);
    expect(status.safeParse({ state: 'idle', lastRollback: { ...lastRollback, seq: 0 } }).success).toBe(false);
  });

  it('names the computer and the kind of each backup setting change', () => {
    const list = methods['backup.changes.list'].result;
    const change = { id: 1, kind: 'passphrase', deviceId: 'desktop-2', deviceName: 'Home computer', changedAt: 5 };
    expect(list.parse({ items: [change] })).toEqual({ items: [change] });
    expect(list.safeParse({ items: [{ ...change, kind: 'restore' }] }).success).toBe(false);
    expect(list.safeParse({ items: [{ ...change, deviceName: '' }] }).success).toBe(false);
    expect(methods['backup.changes.seen'].params.safeParse({ through: -1, clientRequestId: '00000000-0000-4000-8000-000000000001' }).success).toBe(false);
  });

  it('rejects a write-back link that leaves its folder', () => {
    const result = methods['results.changes'].result.safeParse({
      revision: 1,
      excluded: [],
      changes: [{
        kind: 'created', path: 'links/current.txt', size: 20, executable: false,
        newSha256: 'a'.repeat(64), linkTarget: '../../outside.txt',
      }],
    });
    expect(result.success).toBe(false);
  });

  it('rejects a link reached through another link, in the results and in an upload', () => {
    const link = (path: string, linkTarget: string) => ({
      kind: 'created', path, size: linkTarget.length, executable: false, newSha256: 'a'.repeat(64), linkTarget,
    });
    const changes = (list: unknown[]) => methods['results.changes'].result.safeParse({ revision: 1, excluded: [], changes: list });
    // `a/p` leads to the folder itself, so `a/q` leads to the folder above it.
    expect(changes([link('a/p', '..'), link('a/q', 'p/..')]).success).toBe(false);
    expect(changes([link('a/p', '..'), link('a/q', './p/../x.txt')]).success).toBe(false);
    // A disk that does not tell case apart follows `P` through the link `p`.
    expect(changes([link('a/p', '..'), link('a/q', 'P/../x.txt')]).success).toBe(false);
    expect(changes([link('a/p', '..'), link('a/q', 'p')]).success).toBe(true);
    expect(changes([link('a/p', '..'), link('a/q', 'p/.')]).success).toBe(true);
    expect(changes([link('a/p', '..'), link('a/q', '../a/x.txt')]).success).toBe(true);

    const file = (path: string, linkTarget: string) => ({
      kind: 'symlink', path, size: linkTarget.length, sha256: 'a'.repeat(64), mtime: 1, executable: false, chunks: [], linkTarget,
    });
    const begin = (files: unknown[]) => methods['uploads.begin'].params.safeParse({ clientRequestId: '00000000-0000-4000-8000-000000000001', files });
    expect(begin([file('p', '.'), file('q', 'p/..')]).success).toBe(false);
    expect(begin([file('p', '.'), file('q', 'p')]).success).toBe(true);
  });

  it('takes a change of a cloud conversation that names a model, a permission mode or both, and none that names neither', () => {
    const { params } = methods['tasks.configure'];
    const change = { conversationId: 'c1', clientRequestId: '00000000-0000-4000-8000-000000000001' };
    expect(params.safeParse({ ...change, model: { providerId: 'p', modelId: 'm' } }).success).toBe(true);
    expect(params.safeParse({ ...change, permissionMode: 'smart' }).success).toBe(true);
    expect(params.safeParse(change).success).toBe(false);
    expect(params.safeParse({ ...change, permissionMode: 'unlimited' }).success).toBe(false);
  });

  it('takes the name a person gave a cloud conversation, in one line and without the blanks around it', () => {
    const { params } = methods['tasks.configure'];
    const change = { conversationId: 'c1', clientRequestId: '00000000-0000-4000-8000-000000000001' };
    expect(params.parse({ ...change, title: ' Weekly report ' })).toEqual({ ...change, title: 'Weekly report' });
    for (const title of ['', '  ', 'two\nlines', 'x'.repeat(1001)]) expect(params.safeParse({ ...change, title }).success, title).toBe(false);
  });

  it('tells how a compaction stands in its run state', () => {
    const compaction = { conversationId: 'c1', runId: 'run-1', state: 'finished' };
    for (const outcome of ['running', 'done', 'tooFew', 'failed', 'stopped']) {
      expect(events['run.state'].safeParse({ ...compaction, compaction: outcome }).success, outcome).toBe(true);
    }
    expect(events['run.state'].safeParse({ ...compaction, compaction: 'ended' }).success).toBe(false);
  });

  it('requires UUID v4 request IDs and nonnegative revisions', () => {
    const params = { approvalId: 'a1', revision: 0, allow: true };
    expect(methods['approvals.decide'].params.safeParse({ ...params, clientRequestId: '123' }).success).toBe(false);
    const clientRequestId = '00000000-0000-4000-8000-000000000001';
    expect(methods['approvals.decide'].params.safeParse({ ...params, clientRequestId, revision: -1 }).success).toBe(false);
    expect(methods['approvals.decide'].params.safeParse({ ...params, clientRequestId }).success).toBe(true);
  });

  it('validates tasks.send attachments and rejects traversal or empty messages without attachments', () => {
    const clientRequestId = '00000000-0000-4000-8000-000000000105';
    const attachment = `.abu-attachments/${clientRequestId}/photo.png`;
    const record = {
      conversationId: 'conversation-1', messageId: clientRequestId, origin: [], source: 'user', hidden: false, digest: 'a'.repeat(64),
      body: { content: 'words', timestamp: 1 }, attachments: [], fact: 'never',
    };
    const accepts = (more: object) => methods['tasks.send'].params.safeParse({ conversationId: 'conversation-1', record, clientRequestId, ...more }).success;
    expect(accepts({ message: 'Check this image.', attachments: [attachment] })).toBe(true);
    expect(accepts({ message: '', attachments: [attachment] })).toBe(true);
    expect(accepts({ message: '' })).toBe(false);
    expect(accepts({ message: '', attachments: [] })).toBe(false);
    for (const badPath of ['../secret.txt', `.abu-attachments/${clientRequestId}/../other.png`, '/etc/passwd', '.abu-attachments\\photo.png']) {
      expect(accepts({ message: 'Look', attachments: [badPath] })).toBe(false);
    }
  });

  it('names the cloud folder of a listed task that works in one, and of no other', () => {
    const task = { id: 'conversation-5', title: 'Shared', location: 'cloud', locationCurrent: true, status: 'finished', updatedAt: 1_796_860_800_000, contentRevision: 1, writeBackPending: false };
    const list = (item: Record<string, unknown>) => methods['conversations.list'].result.safeParse({ items: [{ ...task, ...item }], deletedIds: [], deletedCursor: 0 }).success;
    expect(list({ workspaceKind: 'cloudFolder', cloudFolderId: 'folder-1' })).toBe(true);
    expect(list({ workspaceKind: 'cloudFolder' })).toBe(false);
    expect(list({ workspaceKind: 'upload', cloudFolderId: 'folder-1' })).toBe(false);
  });

  it('accepts an optional goal on tasks.create params and result', () => {
    const params = {
      message: 'Prepare the weekly report.',
      permissionMode: 'standard',
      model: { providerId: 'provider-1', modelId: 'claude-sonnet-4-6' },
      workspace: { kind: 'empty' },
      origin: { deviceId: 'device-1' },
      goal: { objective: 'Prepare the weekly report.', goalId: 'goal-1' },
      conversationId: 'conversation-1', messageId: 'message-1', attachmentsDigest: 'a'.repeat(64),
      clientRequestId: '00000000-0000-4000-8000-000000000103',
    };
    const accepts = (goal: object) => methods['tasks.create'].params.safeParse({ ...params, goal: { ...params.goal, ...goal } }).success;
    expect(methods['tasks.create'].params.parse(params)).toEqual(params);
    expect(accepts({ objective: '' })).toBe(false);
    expect(accepts({ goalId: undefined })).toBe(false);
    const objective = 'a'.repeat(1999) + '🚀';
    expect(accepts({ objective })).toBe(true);
    expect(accepts({ objective: objective + 'a' })).toBe(false);
    const result = {
      ...created.result,
      queuePosition: 0,
      goal: {
        state: {
          id: 'goal-1', revision: 1, objective: 'Prepare the weekly report.', phase: 'active',
          maxRounds: 256, roundsStarted: 0, consecutiveIdleRounds: 0, elapsedMs: 0,
          createdAt: 1765324800000, updatedAt: 1765324800000,
        },
        activation: { goalId: 'goal-1', armed: true, armedAt: 1765324800000, armedRevision: 1 },
      },
    };
    expect(methods['tasks.create'].result.parse(result)).toEqual(result);
    const goal = { ...result.goal, state: { ...result.goal.state, objective } };
    expect(methods['tasks.create'].result.safeParse({ ...result, goal }).success).toBe(true);
  });
});

describe('pairing frames', () => {
  const frames: PairFrame[] = [
    { t: 'join', channel: 'K7M2' },
    { t: 'status', state: 'waiting' },
    { t: 'spake2', message: 'AQID' },
    { t: 'confirm', confirmation: 'AQID' },
    { t: 'sealed', nonce: 'AQID', ciphertext: 'BAUG' },
  ];
  const encoded = Buffer.concat(frames.map(encodePairFrame));

  it('decodes all five frame types from one buffer', () => {
    expect(decodePairFrames(encoded)).toEqual({ frames, rest: encoded.subarray(encoded.length) });
  });

  it('accepts exactly the three channel states', () => {
    for (const state of ['waiting', 'unavailable', 'offline'] as const) {
      expect(decodePairFrames(encodePairFrame({ t: 'status', state })).frames).toEqual([{ t: 'status', state }]);
    }
    const unknown = Buffer.from(JSON.stringify({ t: 'status', state: 'expired' }));
    const framed = Buffer.concat([Buffer.alloc(4), unknown]);
    framed.writeUInt32BE(unknown.length);
    expect(() => decodePairFrames(framed)).toThrow(ProtocolError);
  });

  it('preserves partial prefixes and payloads across reads', () => {
    const first = encodePairFrame(frames[0]);
    for (const split of [first.length + 2, first.length + 6]) {
      const { frames: complete, rest } = decodePairFrames(encoded.subarray(0, split));
      expect(complete).toEqual(frames.slice(0, 1));
      expect(rest).toEqual(encoded.subarray(first.length, split));
      expect(decodePairFrames(Buffer.concat([rest, encoded.subarray(split)])).frames).toEqual(frames.slice(1));
    }
  });

  it('rejects frames exceeding 16 KiB on either side', () => {
    const oversized = Buffer.alloc(4);
    oversized.writeUInt32BE(16 * 1024 + 1);
    expect(() => decodePairFrames(oversized)).toThrow(ProtocolError);
    expect(() => encodePairFrame({ t: 'spake2', message: 'AAAA'.repeat(4096) })).toThrow(ProtocolError);
  });

  it('routes all 32 Crockford Base32 initial characters', () => {
    const groups = { cn: '0123456789ABCDEF', global: 'GHJKMNPQRSTVWXYZ' } as const;
    for (const [group, alphabet] of Object.entries(groups)) {
      for (const first of alphabet) expect(channelGroup(`${first}7M2`)).toBe(group);
    }
    expect(() => channelGroup('I7M2')).toThrow(ProtocolError);
  });
});
