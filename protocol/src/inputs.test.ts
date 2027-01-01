import { describe, expect, it } from 'vitest';
import {
  actionsFor, attachmentsDigestSource, inputDigestSource, inputRecord, joinRecords, manifestDigestSource, methods, rootOf,
  type InputPlace, type InputRecord, type ManifestEntry,
} from './index.ts';

const DIGEST = 'a'.repeat(64);
const waiting: InputRecord = {
  conversationId: 'c1', messageId: 'm1', origin: [], source: 'user', hidden: false, digest: DIGEST,
  body: { content: 'words', timestamp: 1 }, attachments: [], fact: 'never',
};
const mayHaveRun: InputRecord = { ...waiting, fact: 'mayHaveRun', ranIn: 'c1' };

describe('input records', () => {
  it('name the conversation they may have run in, and only then', () => {
    expect(inputRecord.safeParse(waiting).success).toBe(true);
    expect(inputRecord.safeParse(mayHaveRun).success).toBe(true);
    expect(inputRecord.safeParse({ ...waiting, ranIn: 'c1' }).success).toBe(false);
    expect(inputRecord.safeParse({ ...waiting, fact: 'finished' }).success).toBe(false);
  });

  it('join to the later fact and keep the words that still exist', () => {
    const { body: _body, ...ended } = { ...waiting, fact: 'finished' as const, ranIn: 'c2' };
    const joined = { ...waiting, fact: 'finished', ranIn: 'c2' };
    expect(joinRecords(waiting, ended)).toEqual(joined);
    expect(joinRecords(ended, waiting)).toEqual(joined);
    expect(joinRecords(mayHaveRun, waiting)).toEqual(mayHaveRun);
    expect(joinRecords(waiting, { ...waiting, digest: DIGEST.toUpperCase() })).toEqual(waiting);
  });

  it.each<[string, Partial<InputRecord>]>([
    ['other words or files', { digest: 'b'.repeat(64) }],
    ['another origin', { origin: [{ conversationId: 'c0', messageId: 'm0' }] }],
    ['another source', { source: 'handoff' }],
    ['another goal', { goalId: 'g1' }],
    ['another visibility', { hidden: true }],
  ])('do not join with %s', (_name, change) => {
    expect(joinRecords(waiting, { ...waiting, ...change })).toBeUndefined();
  });

  it('share the first message of a line of resent and edited ones as their root', () => {
    expect(rootOf(waiting)).toEqual({ conversationId: 'c1', messageId: 'm1' });
    expect(rootOf({ ...waiting, origin: [{ conversationId: 'c0', messageId: 'm0' }, { conversationId: 'c1', messageId: 'm9' }] }))
      .toEqual({ conversationId: 'c0', messageId: 'm0' });
  });
});

describe('digests', () => {
  it('do not depend on how a digest is written, and tell the words from the files', () => {
    const file = { name: 'a.txt', size: 1, sha256: DIGEST };
    expect(attachmentsDigestSource([file])).toBe(attachmentsDigestSource([{ ...file, sha256: DIGEST.toUpperCase() }]));
    expect(inputDigestSource('words', [])).not.toBe(inputDigestSource('words', [file]));
  });

  it('of a folder follow what it holds, whatever the order of its files and how a name is composed', () => {
    const a: ManifestEntry = { kind: 'file', path: 'caf\u00e9.txt', size: 1, sha256: DIGEST, executable: false };
    const b: ManifestEntry = { kind: 'symlink', path: 'link', size: 0, sha256: DIGEST, executable: false, linkTarget: 'a' };
    expect(manifestDigestSource([b, { ...a, path: 'cafe\u0301.txt' }])).toBe(manifestDigestSource([a, b]));
    expect(manifestDigestSource([a, { ...b, linkTarget: 'c' }])).not.toBe(manifestDigestSource([a, b]));
    expect(manifestDigestSource([{ ...a, executable: true }])).not.toBe(manifestDigestSource([a]));
  });
});

describe('what the person can do with a message', () => {
  const cloud = (state: Extract<InputPlace, { at: 'cloud' }>['state'], more: object = {}): InputPlace => ({ at: 'cloud', state, canSend: true, ...more });
  const computer = (state: Extract<InputPlace, { at: 'computer' }>['state'], more: object = {}): InputPlace => ({ at: 'computer', state, canSend: true, ...more });

  it.each<[string, InputRecord, InputPlace, string[]]>([
    ['waits in the cloud', waiting, cloud('waiting'), ['send', 'return', 'drop']],
    ['waits in the cloud and may have run', mayHaveRun, cloud('waiting'), ['resend', 'return', 'drop']],
    ['is queued in the cloud', waiting, cloud('queued'), ['return', 'drop']],
    ['is being prepared', waiting, cloud('preparing'), ['return', 'drop']],
    ['is offered to a computer', waiting, cloud('offered'), ['return', 'drop']],
    ['is offered to a computer and may have run', mayHaveRun, cloud('offered'), ['resend', 'return', 'drop']],
    ['runs', mayHaveRun, cloud('running'), ['stop']],
    ['runs and is being stopped', mayHaveRun, cloud('running', { stopping: true }), []],
    ['was handed to a computer', waiting, cloud('handed'), []],
    ['has ended', waiting, cloud('ended'), []],
    ['is queued on the computer', waiting, computer('queued'), ['send', 'return', 'drop']],
    ['waits on the computer and may have run', mayHaveRun, computer('waiting'), ['resend', 'return', 'drop']],
    ['arrived on the computer without the server knowing', waiting, computer('queued', { unconfirmed: true }), ['send']],
    ['is in the message field', waiting, computer('box'), ['editSend', 'drop']],
    ['is on its way with a request', waiting, computer('queued', { requested: true }), ['cancelRequest']],
    ['was accepted by the server', waiting, computer('queued', { accepted: true }), []],
    ['is on a server that cannot be reached', waiting, { at: 'offline' }, []],
    ['cannot be sent now', waiting, cloud('waiting', { canSend: false }), ['return', 'drop']],
    ['cannot be sent now from the message field', waiting, computer('box', { canSend: false }), ['drop']],
    ['belongs to a round of a goal', { ...waiting, hidden: true, source: 'goal' }, cloud('waiting'), []],
  ])('that %s', (_name, record, place, actions) => {
    expect(actionsFor(record, place)).toEqual(actions);
  });
});

describe('requests about messages', () => {
  const clientRequestId = '00000000-0000-4000-8000-000000000001';

  it('name a new id for a message that may have run and is sent again, and for nothing else', () => {
    const decide = (change: object) => methods['inputs.decide'].params.safeParse(
      { conversationId: 'c1', messageId: 'm1', seenFact: 'never', decision: 'send', clientRequestId, ...change }).success;
    expect(decide({})).toBe(true);
    expect(decide({ seenFact: 'mayHaveRun' })).toBe(false);
    expect(decide({ seenFact: 'mayHaveRun', newMessageId: 'm2' })).toBe(true);
    expect(decide({ newMessageId: 'm2' })).toBe(false);
    expect(decide({ seenFact: 'mayHaveRun', decision: 'drop', newMessageId: 'm2' })).toBe(false);
  });

  it('bring a message of the person that never ran, for the conversation they name', () => {
    const send = (record: unknown, more: object = {}) => methods['tasks.send'].params.safeParse(
      { conversationId: 'c1', message: 'words', record, clientRequestId, ...more }).success;
    expect(send(waiting)).toBe(true);
    expect(send(undefined)).toBe(false);
    expect(send(mayHaveRun)).toBe(false);
    expect(send({ ...waiting, body: undefined })).toBe(false);
    expect(send({ ...waiting, conversationId: 'c2' })).toBe(false);
    expect(send({ ...waiting, goalId: 'g1' })).toBe(false);
    expect(send(waiting, { seenFact: 'mayHaveRun' })).toBe(false);
    expect(send({ ...waiting, origin: [{ conversationId: 'c0', messageId: 'm0' }] }, { seenFact: 'mayHaveRun' })).toBe(true);
    const goal = (record: unknown) => methods['goals.set'].params.safeParse({ conversationId: 'c1', objective: 'words', record, clientRequestId }).success;
    expect(goal(undefined)).toBe(false);
    expect(goal(waiting)).toBe(false);
    expect(goal({ ...waiting, goalId: 'g1' })).toBe(true);
  });

  it('stop what the person saw, and pause a goal with the state in the answer', () => {
    const stop = (change: object) => methods['tasks.stop'].params.safeParse({ conversationId: 'c1', clientRequestId, ...change }).success;
    expect(stop({})).toBe(false);
    expect(stop({ seen: null })).toBe(true);
    expect(stop({ seen: 'm1' })).toBe(true);
    const pause = (change: object) => methods['goals.pause'].params.safeParse({ conversationId: 'c1', goalId: 'g1', clientRequestId, ...change }).success;
    expect(pause({})).toBe(false);
    expect(pause({ expectNow: true })).toBe(true);
  });

  it('create a conversation with every name and digest', () => {
    const create = (change: object) => methods['tasks.create'].params.safeParse({
      message: 'words', permissionMode: 'standard', model: { providerId: 'p', modelId: 'm' }, workspace: { kind: 'empty' },
      origin: { deviceId: 'd1' }, clientRequestId, ...change,
    }).success;
    const named = { conversationId: 'c1', messageId: 'm1', attachmentsDigest: DIGEST };
    expect(create(named)).toBe(true);
    for (const name of Object.keys(named)) expect(create({ ...named, [name]: undefined }), name).toBe(false);
    expect(create({ ...named, workspace: { kind: 'upload', uploadId: 'u1' } })).toBe(false);
    expect(create({ ...named, workspace: { kind: 'upload', uploadId: 'u1', manifestDigest: DIGEST } })).toBe(true);
    expect(create({ ...named, goal: { objective: 'words' } })).toBe(false);
    expect(create({ ...named, goal: { objective: 'words', goalId: 'g1' } })).toBe(true);
  });
});
