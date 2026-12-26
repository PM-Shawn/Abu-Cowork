import { z } from 'zod';
import { id, jsonObject, name, sha256, timestamp, uint } from './methods/common.ts';
import { filePath } from './methods/files.ts';

/** Whether an input may have run. It only moves forward. */
export const INPUT_FACTS = ['never', 'mayHaveRun', 'finished'] as const;
export const inputFact = z.enum(INPUT_FACTS);
export type InputFact = z.output<typeof inputFact>;

/** A file directly in the folder of its message. */
const fileName = filePath.refine((path) => !path.includes('/'), { message: 'Expected the name of a file' });
export const inputAttachment = z.strictObject({ name: fileName, size: uint, sha256 });
export type InputAttachment = z.output<typeof inputAttachment>;

export const inputSource = z.enum(['user', 'goal', 'schedule', 'trigger', 'handoff']);
export type InputSource = z.output<typeof inputSource>;

/** The request a device brings an input with. */
export const inputSourceKind = z.enum(['create', 'send', 'toCloud', 'goalSet', 'rerun']);
export type InputSourceKind = z.output<typeof inputSourceKind>;

/** Where the server has an input. */
export const inputState = z.enum(['queued', 'waiting', 'preparing', 'running', 'offered', 'handed', 'ended']);
export type InputState = z.output<typeof inputState>;

/** Why a conversation starts nothing by itself: the person paused it, or has to decide about a message that may have run. */
export const inputHold = z.enum(['none', 'user', 'undecided']);
export type InputHold = z.output<typeof inputHold>;

export const inputIdentity = z.strictObject({ conversationId: id, messageId: id });
export type InputIdentity = z.output<typeof inputIdentity>;

/**
 * A message as the server and every computer keep it. It moves as a whole; where it is and whose
 * turn it is stand in its position. `ranIn` names the conversation it may have run in, and is there
 * exactly when it may have. The words can go once the message has ended.
 */
export const inputRecord = z.strictObject({
  ...inputIdentity.shape,
  /** The messages it was made from, the earliest first. */
  origin: z.array(inputIdentity),
  source: inputSource,
  hidden: z.boolean(),
  /** The goal the message sets, or whose round it is. */
  goalId: id.optional(),
  /** SHA-256 of `inputDigestSource`. */
  digest: sha256,
  /** `imageEdit`: the image edit the message submits, whose pictures are among its attachments. */
  body: z.strictObject({ content: z.string(), timestamp, imageEdit: jsonObject.optional() }).optional(),
  attachments: z.array(inputAttachment),
  fact: inputFact,
  ranIn: id.optional(),
}).refine(({ fact, ranIn }) => (fact === 'never') === (ranIn === undefined), {
  message: 'An input names the conversation it may have run in, and no other input does',
});
export type InputRecord = z.output<typeof inputRecord>;

/** Where the server has an input, as one device sees it. */
export const inputPosition = z.strictObject({
  messageId: id,
  state: inputState,
  position: uint,
  /** The device it was handed to, by which move, and when that device had it. */
  holder: id.optional(),
  handoffId: id.optional(),
  receivedAt: timestamp.optional(),
  runId: id.optional(),
  /** Its run is being stopped. */
  stopping: z.literal(true).optional(),
  /** The calling device brought it, with the request `requestId`. */
  mine: z.boolean(),
  sourceKind: inputSourceKind.optional(),
  requestId: id.optional(),
  /** The person sent this very message knowing that it may have run. */
  seenFact: z.enum(['mayHaveRun', 'finished']).optional(),
  prepReason: z.string().optional(),
  prepAttempt: uint.optional(),
  prepRetryAt: timestamp.optional(),
  /** The person ran the conversation again from this message or an earlier one, and it left the conversation. */
  removed: z.literal(true).optional(),
});
export type InputPosition = z.output<typeof inputPosition>;

/** What the server knows about a conversation at the moment of an answer, as the calling device sees it. */
export const conversationNow = z.strictObject({
  seq: uint,
  contentRevision: uint,
  locationRevision: uint,
  dataEpoch: id,
  /** The device under its present pairing: pairing again gives another id and another time. */
  pairing: z.strictObject({ deviceId: id, pairedAt: timestamp }),
  /** Who writes the conversation. A stale place was set before the data was restored. */
  writer: z.enum(['caller', 'cloud', 'other', 'callerStale', 'stale', 'none']),
  /** The conversation is in the cloud because a restored backup says so. */
  fromBackup: z.boolean(),
  deviceName: name.optional(),
  hold: inputHold,
  deleted: z.boolean(),
});
export type ConversationNow = z.output<typeof conversationNow>;

/** Without `retryAt` the failure is final. */
const attemptInfo = { attempt: uint, retryAt: timestamp.optional(), reason: z.string() };
/** What a conversation waits for before it can start again: its first message, its goal, or both. */
export const preparation = z.strictObject({
  message: z.strictObject({ messageId: id, ...attemptInfo }).optional(),
  goal: z.strictObject({ goalId: id, round: uint, ...attemptInfo }).optional(),
});
export type Preparation = z.output<typeof preparation>;

function attachmentList(attachments: readonly InputAttachment[]): unknown[] {
  return attachments.map(({ name: file, size, sha256: digest }) => [file, size, digest.toLowerCase()]);
}

/** The text both sides take the SHA-256 of, so the same words with the same files have one digest. */
export function inputDigestSource(content: string, attachments: readonly InputAttachment[]): string {
  return JSON.stringify([content, attachmentList(attachments)]);
}

/** The text both sides take the SHA-256 of for `attachmentsDigest`: the files of one message in their order. */
export function attachmentsDigestSource(attachments: readonly InputAttachment[]): string {
  return JSON.stringify(attachmentList(attachments));
}

/** An entry of an uploaded folder, as `uploads.begin` names it. */
export interface ManifestEntry {
  kind: 'file' | 'symlink';
  path: string;
  size: number;
  sha256: string;
  executable: boolean;
  linkTarget?: string;
}

/** The text both sides take the SHA-256 of for `manifestDigest`: what the folder holds, whatever the order and the times of its files. */
export function manifestDigestSource(files: readonly ManifestEntry[]): string {
  const entries = files.map(({ kind, path, size, sha256: digest, executable, linkTarget }) =>
    [path.normalize('NFC'), kind, size, digest.toLowerCase(), executable, linkTarget?.normalize('NFC') ?? null] as const);
  return JSON.stringify(entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** The message a line of resent, edited and copied messages began with. */
export function rootOf({ conversationId, messageId, origin }: InputIdentity & Pick<InputRecord, 'origin'>): InputIdentity {
  return origin[0] ?? { conversationId, messageId };
}

export function laterFact(a: InputFact, b: InputFact): boolean {
  return INPUT_FACTS.indexOf(a) > INPUT_FACTS.indexOf(b);
}

function sameMessage(a: InputRecord, b: InputRecord): boolean {
  return a.conversationId === b.conversationId && a.messageId === b.messageId && a.source === b.source && a.hidden === b.hidden
    && a.goalId === b.goalId && a.digest.toLowerCase() === b.digest.toLowerCase() && a.origin.length === b.origin.length
    && a.origin.every((origin, index) => origin.conversationId === b.origin[index].conversationId && origin.messageId === b.origin[index].messageId);
}

/** One record of the two a message has in two places: the later fact, and the words where they still are. Undefined when their contents differ. */
export function joinRecords(a: InputRecord, b: InputRecord): InputRecord | undefined {
  if (!sameMessage(a, b)) return undefined;
  const { fact, ranIn } = laterFact(b.fact, a.fact) ? b : a;
  const { fact: _fact, ranIn: _ranIn, body: _body, ...identity } = a;
  const body = a.body ?? b.body;
  return { ...identity, ...(body && { body }), fact, ...(ranIn !== undefined && { ranIn }) };
}

/**
 * `send` keeps the message, `resend` makes a new one of it, `editSend` sends the words of the
 * message field; `return` puts the words back into the field and `drop` deletes the message.
 */
export type InputAction = 'send' | 'resend' | 'editSend' | 'return' | 'drop' | 'stop' | 'cancelRequest';

/** Where an input is, for `actionsFor`. `canSend`: the conversation takes a message now, by the test of its message field. */
export type InputPlace =
  | { at: 'cloud'; state: InputState; stopping?: boolean; canSend: boolean }
  | {
    at: 'computer'; state: 'queued' | 'waiting' | 'running' | 'box' | 'ended'; canSend: boolean;
    /** It is on its way with a request that has no answer yet. */
    requested?: boolean;
    /** The server took it, and this computer keeps it until the conversation shows it. */
    accepted?: boolean;
    /** The server handed it over and does not know yet that it arrived. */
    unconfirmed?: boolean;
  }
  /** The server has it and cannot be reached. */
  | { at: 'offline' };

function actionsAt(fact: InputFact, place: InputPlace): InputAction[] {
  if (place.at === 'offline') return [];
  if (place.at === 'cloud') {
    switch (place.state) {
      case 'waiting': return [fact === 'never' ? 'send' : 'resend', 'return', 'drop'];
      case 'queued':
      case 'preparing': return ['return', 'drop'];
      case 'offered': return fact === 'never' ? ['return', 'drop'] : ['resend', 'return', 'drop'];
      case 'running': return place.stopping ? [] : ['stop'];
      case 'handed':
      case 'ended': return [];
    }
  }
  if (place.accepted) return [];
  if (place.requested) return ['cancelRequest'];
  switch (place.state) {
    case 'queued':
    case 'waiting': {
      const send = fact === 'never' ? 'send' : 'resend';
      return place.unconfirmed ? [send] : [send, 'return', 'drop'];
    }
    case 'box': return ['editSend', 'drop'];
    case 'running':
    case 'ended': return [];
  }
}

/**
 * What the person can do with one input. The server checks a request with it, the computer its own
 * operations, and the interface shows its buttons by it: each action it names can be carried out.
 */
export function actionsFor(record: Pick<InputRecord, 'fact' | 'hidden'>, place: InputPlace): InputAction[] {
  if (record.hidden) return [];
  const actions = actionsAt(record.fact, place);
  if (place.at === 'offline' || place.canSend) return actions;
  return actions.filter(action => action !== 'send' && action !== 'resend' && action !== 'editSend');
}
