/**
 * What the person asked of the server and this computer has not finished: one record per request,
 * kept until its answer has been applied. The Electron main process stores the records
 * (`electron/cloud/operations.cjs`) and writes their requests out; the rules here decide which
 * record is next, what a record may send and how it moves on. Relative imports only: the main
 * process loads this file directly.
 */
import { z } from 'zod';
import {
  conversationNow, handoffPayload, inputIdentity, inputRecord, methods, moveStage, RpcErrorCode, rootOf, teamDefinition,
  type ConversationNow, type InputRecord, type MoveStage,
} from '../../../protocol/src/index.ts';

const id = z.string().min(1);
const uint = z.int().nonnegative();
const jsonObject = z.record(z.string(), z.json());

const operationState = z.enum([
  'prepared', 'uploading', 'blocked', 'packed', 'asked', 'concluded', 'refused',
  'requested', 'receiving', 'received', 'needsFolder', 'completing', 'saving', 'restoring',
]);
export type OperationState = z.infer<typeof operationState>;

/** What happens to a record. `publish`, `ask` and `complete` are requests written to the server. */
export type OperationEvent =
  | 'publish' | 'uploadDone' | 'uploadBlocked' | 'retryUpload' | 'newUpload' | 'pack' | 'ask' | 'conclude' | 'refuse'
  | 'moveAccepted' | 'packageSaved' | 'folderMissing' | 'folderChosen' | 'complete' | 'packageChanged' | 'filesInstalled' | 'fileSaved' | 'filesRestored' | 'lineLeft';
type Change = readonly [event: OperationEvent, from: OperationState, to: OperationState];

const ASK: Change[] = [['ask', 'prepared', 'asked'], ['ask', 'asked', 'asked'], ['conclude', 'asked', 'concluded']];
/** This computer has other server data now, or none: no answer comes any more. */
const leftFrom = (...states: OperationState[]): Change[] => states.map(from => ['lineLeft', from, 'concluded']);
const ASK_OR_LEAVE: Change[] = [...ASK, ...leftFrom('prepared', 'asked')];
const UPLOAD: Change[] = [
  ['publish', 'prepared', 'uploading'], ['publish', 'uploading', 'uploading'],
  ['uploadDone', 'uploading', 'prepared'], ['uploadBlocked', 'uploading', 'blocked'], ['retryUpload', 'blocked', 'prepared'],
  ['newUpload', 'uploading', 'prepared'], ['newUpload', 'blocked', 'prepared'], ['newUpload', 'asked', 'prepared'],
];

interface KindRules {
  /** The methods of its original request. */
  methods: readonly (keyof typeof methods)[];
  /** Parameters without which no record is opened. */
  required: readonly string[];
  changes: readonly Change[];
}

export const OPERATION_KINDS = {
  createTask: { methods: ['tasks.create'], required: ['conversationId'], changes: [...UPLOAD, ...ASK] },
  followUp: {
    methods: ['tasks.send', 'tasks.rerun'], required: ['record'],
    changes: [...UPLOAD, ...ASK_OR_LEAVE, ...leftFrom('uploading', 'blocked'), ['refuse', 'concluded', 'refused']],
  },
  setGoal: { methods: ['goals.set'], required: ['record'], changes: ASK_OR_LEAVE },
  pause: { methods: ['goals.pause'], required: ['expectNow'], changes: ASK_OR_LEAVE },
  continue: { methods: ['tasks.continue', 'goals.resume'], required: [], changes: ASK_OR_LEAVE },
  retryNow: { methods: ['tasks.retryNow'], required: [], changes: ASK_OR_LEAVE },
  decideInput: { methods: ['inputs.decide'], required: [], changes: ASK_OR_LEAVE },
  stopTask: { methods: ['tasks.stop'], required: ['seen'], changes: ASK_OR_LEAVE },
  toCloud: {
    methods: ['handoff.toCloud'], required: [],
    changes: [
      ...UPLOAD.filter(([event]) => event !== 'newUpload'), ['newUpload', 'uploading', 'prepared'], ['newUpload', 'blocked', 'prepared'],
      // Once the package is saved the conversation is read-only here, and a repeated upload leaves it so.
      ['pack', 'prepared', 'packed'], ['publish', 'packed', 'uploading'],
      ['uploadDone', 'uploading', 'packed'], ['retryUpload', 'blocked', 'packed'],
      ['newUpload', 'uploading', 'packed'], ['newUpload', 'blocked', 'packed'], ['newUpload', 'asked', 'packed'],
      ['ask', 'packed', 'asked'], ['ask', 'asked', 'asked'], ['conclude', 'asked', 'concluded'],
      ...leftFrom('prepared', 'uploading', 'blocked', 'packed', 'asked'),
    ],
  },
  toDevice: {
    methods: ['handoff.toDevice.request'], required: [],
    changes: [
      ['ask', 'requested', 'requested'], ['moveAccepted', 'requested', 'receiving'], ['packageSaved', 'receiving', 'received'],
      ['folderMissing', 'received', 'needsFolder'], ['folderChosen', 'needsFolder', 'received'],
      ['complete', 'received', 'completing'], ['complete', 'completing', 'completing'], ['packageChanged', 'completing', 'receiving'],
      ['conclude', 'requested', 'concluded'], ['conclude', 'receiving', 'concluded'], ['conclude', 'received', 'concluded'],
      ['conclude', 'needsFolder', 'concluded'], ['conclude', 'completing', 'concluded'],
      ...leftFrom('requested', 'receiving', 'received', 'needsFolder', 'completing'),
      // A move that was completed before it could be taken back ends with the answer of the revoke.
      ['filesInstalled', 'concluded', 'concluded'], ['filesInstalled', 'completing', 'completing'],
    ],
  },
  reclaim: {
    methods: ['handoff.reclaim'], required: ['version'], changes: [...ASK_OR_LEAVE, ['filesInstalled', 'concluded', 'concluded']],
  },
  deleteConversation: { methods: ['conversations.delete'], required: ['expectNow'], changes: ASK_OR_LEAVE },
  revoke: { methods: ['inputs.revoke', 'handoff.toCloud.revoke', 'handoff.toDevice.revoke'], required: [], changes: ASK_OR_LEAVE },
  releaseUpload: { methods: ['uploads.release'], required: [], changes: ASK_OR_LEAVE },
  /** Gives files of the folder on this computer back what the server gave its own, and tells the server which. */
  restoreFiles: {
    methods: ['rerun.restored'], required: [],
    changes: [['filesRestored', 'restoring', 'prepared'], ...leftFrom('restoring'), ...ASK_OR_LEAVE],
  },
  /** Tells the server that a backup is in the file the person chose. It ends without a request when the file never got there. */
  backupSaved: {
    methods: ['backup.saved'], required: [],
    changes: [['fileSaved', 'saving', 'prepared'], ...leftFrom('saving'), ...ASK_OR_LEAVE],
  },
} as const satisfies Record<string, KindRules>;
export type OperationKind = keyof typeof OPERATION_KINDS;
const rulesOf = (kind: OperationKind): KindRules => OPERATION_KINDS[kind];

/** The methods only a record may send. */
export const GOVERNED_METHODS: ReadonlySet<string> = new Set([
  ...Object.entries(OPERATION_KINDS).flatMap(([kind, rules]) => (kind === 'releaseUpload' ? [] : rules.methods)),
  'handoff.toDevice.complete',
]);

const operationKind = z.enum(Object.keys(OPERATION_KINDS) as [OperationKind, ...OperationKind[]]);
const line = z.strictObject({ serverId: id, deviceId: id, dataEpoch: id });
const problem = z.enum(['noSpace', 'tooManyUploads', 'sourceChanged', 'nameConflict']);
/**
 * `accepted`: the server carried the request out. `answer`: what it answered, or the code of its
 * refusal. `left`: this computer left the data of the server before any answer came.
 */
const outcome = z.strictObject({ accepted: z.boolean(), answer: z.json(), now: conversationNow.optional(), left: z.literal(true).optional() });
type Outcome = z.infer<typeof outcome>;
/** What the computer does once a revoke has its answer. */
const then = z.enum(['runHere', 'replace', 'return', 'dropLocal', 'none']);

/**
 * What this computer shows of a message it sends, and what it needs to run the message itself or
 * to ask again. None of it goes to the server.
 */
export const localTask = z.strictObject({
  conversationId: id,
  /** The message as the conversation holds it. */
  content: z.json(),
  timestamp: uint,
  /** The words of the person, without the lines that name the attachments. */
  text: z.string(),
  goalObjective: z.string().min(1).optional(),
  imagePaths: z.array(id),
  filePaths: z.array(id),
  folderPath: id.nullable(),
  /** The image edit the message submits; its pictures are among `imagePaths`. */
  imageEdit: jsonObject.optional(),
  /** The names of the attachments this computer never got from the server. */
  missing: z.array(id).min(1).optional(),
  /** The failed run the person tries again with this message. */
  retryOf: id.optional(),
  /** The conversation runs again from an earlier message: with words the person has edited, or with the same ones. */
  again: z.enum(['edit', 'same']).optional(),
  /** What the server said of the message when the person took it back from there. */
  record: inputRecord.optional(),
});
export type LocalTask = z.infer<typeof localTask>;
/** The kinds that bring a message of the person. */
export const MESSAGE_KINDS: readonly string[] = ['createTask', 'followUp', 'setGoal'];

/**
 * A message the cloud does not run: it waits here until the person decides about it. With
 * `accepted` the server has it, and it is kept until the copy on this computer has it as well.
 */
export const localOffer = z.strictObject({
  opId: z.uuidv4(), messageId: id, task: localTask,
  /** The conversation of the server a later message was for; the message of a new task has none. */
  origin: z.strictObject({ line, conversationId: id }).optional(),
  /** It has been in the message field, so no conversation shows it in its place. */
  aside: z.literal(true).optional(),
  /** The message field of its conversation holds it now; one message of a conversation at most. */
  editing: z.literal(true).optional(),
  /** Where the server has it, and the `seq` of the conversation in the answer that said so. */
  accepted: z.strictObject({ line, conversationId: id, seq: uint }).optional(),
});
export type LocalOffer = z.infer<typeof localOffer>;
/** Whether it is the message of a new task, which stands in its conversation. */
export const isTaskOffer = ({ origin, aside }: LocalOffer): boolean => origin === undefined && !aside;

/** What a move to the cloud keeps of this computer: it goes on from it, and goes back to it when the server does not take the conversation. */
const handOver = z.strictObject({
  /** The conversation here. */
  localId: id,
  /** The last turn stopped before its end, for the cloud to go on with. */
  unfinishedTurn: z.literal(true).optional(),
  /** The goal that was going on here by itself. */
  armedGoalId: id.optional(),
  /** The queue waited for the person, and goes on waiting in the cloud. */
  queuePaused: z.literal(true).optional(),
});

const backupFile = z.strictObject({ path: id, sha256: z.hash('sha256') });

/** What a path of a folder holds. */
const folderSide = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('absent') }),
  z.strictObject({ kind: z.literal('file'), sha256: z.hash('sha256') }),
]);
export type FolderSide = z.infer<typeof folderSide>;
/** What running a conversation again takes back on this computer. */
const ownFiles = z.strictObject({
  /** The conversation here. */
  conversationId: id,
  /** The runs that leave the conversation. */
  runs: z.array(id),
  /** The folder of the task here. Without one the files are the server's alone. */
  root: id.optional(),
  /** The files that go back: what each holds as the person was asked, and what it is given. `path` is relative to the folder. */
  files: z.array(z.strictObject({ path: id, now: folderSide, target: folderSide })),
});
export type OwnFiles = z.infer<typeof ownFiles>;
const restoredFiles = z.array(z.strictObject({ path: id, outcome: z.enum(['restored', 'kept']) }));
export type RestoredFiles = z.infer<typeof restoredFiles>;

export const operation = z.strictObject({
  opId: z.uuidv4(),
  /** The order in which the records were made. */
  position: z.int().positive(),
  version: z.int().positive(),
  kind: operationKind,
  line,
  /** The conversation on the server; records of one conversation go one after the other. */
  subject: id,
  method: id,
  /** The parameters of the original request, sent again as they are. An upload and a package join them once they exist. */
  params: jsonObject,
  /** `key`: the `uploads.begin` request in use; files of a cloud folder have none. `id`: the server's upload. */
  upload: z.strictObject({ key: z.uuidv4().optional(), id: id.optional(), done: z.boolean() }).optional(),
  moveBack: z.strictObject({
    completeRequestId: z.uuidv4(), handoffId: id.optional(), packageVersion: uint.optional(),
    /** The folder the person chose for the files the cloud changed. */
    folder: id.optional(),
  }).optional(),
  /** The conversation of the move is this computer's: its files are never written from the server's a second time. */
  installed: z.literal(true).optional(),
  handOver: handOver.optional(),
  /** Where a backup is saved on this computer, and what the file holds then. */
  backupFile: backupFile.optional(),
  ownFiles: ownFiles.optional(),
  /** The record a revoke takes back. */
  targetOpId: z.uuidv4().optional(),
  then: then.optional(),
  /** The record the main process opened this one for: the release its next upload waits for, or the revoke of a message that waits for the person now. */
  causeOpId: z.uuidv4().optional(),
  state: operationState,
  /** When the original request, and when files, were first written to the server. Never cleared. */
  askedAt: uint.optional(),
  publishedAt: uint.optional(),
  problem: problem.optional(),
  outcome: outcome.optional(),
  local: localTask.optional(),
});
export type Operation = z.infer<typeof operation>;

export const newOperation = z.strictObject({
  opId: z.uuidv4(), kind: operationKind, line, method: id, params: jsonObject,
  /** The record has files to send first: into an upload begun with `key`, or into its cloud folder. */
  upload: z.strictObject({ key: z.uuidv4().optional() }).optional(),
  targetOpId: z.uuidv4().optional(), then: then.optional(), local: localTask.optional(), handOver: handOver.optional(),
  backupFile: backupFile.optional(), ownFiles: ownFiles.optional(),
});
export type NewOperation = z.infer<typeof newOperation>;

const step = z.strictObject({ opId: z.uuidv4(), version: z.int().positive() });
export const operationChange = z.discriminatedUnion('event', [
  z.strictObject({
    event: z.enum(['uploadDone', 'retryUpload', 'conclude', 'refuse', 'moveAccepted', 'folderMissing', 'packageChanged', 'filesInstalled', 'lineLeft']),
  }),
  z.strictObject({ event: z.literal('uploadBlocked'), problem }),
  z.strictObject({ event: z.literal('folderChosen'), folder: id }),
  z.strictObject({ event: z.literal('filesRestored'), files: restoredFiles }),
]);
/** What a window may tell of a record, and `fileSaved`, which the main process finds out itself. */
export type OperationChange = z.infer<typeof operationChange> | { event: 'fileSaved' };

/** The server data this computer has now: without `dataEpoch` while the connection has not told it, null without a server. */
export const presentLine = line.partial({ dataEpoch: true }).nullable();
export type PresentLine = z.infer<typeof presentLine>;
export const isOnLine = (present: PresentLine, { serverId, deviceId, dataEpoch }: Operation['line']): boolean =>
  present !== null && present.serverId === serverId && present.deviceId === deviceId
  && (present.dataEpoch === undefined || present.dataEpoch === dataEpoch);

/** A message that came from the queue of a conversation, as this computer shows it. */
const messageDraft = z.strictObject({ messageId: id, opId: z.uuidv4(), task: localTask.omit({ record: true }) });
/** One that goes into a copy. The server data that held it is named with its record. */
const copyDraft = localOffer.pick({ messageId: true, opId: true, origin: true, task: true });
export type CopyDraft = z.infer<typeof copyDraft>;

/** A message that ran, may have run, or goes out although the person knows that an earlier one of the same origin may have. */
const knownRun = z.strictObject({
  /** The message it was first made from (`rootOf`), or itself. */
  root: inputIdentity, messageId: id,
  /** The conversation that shows it. */
  ranIn: id,
});
export type KnownRun = z.infer<typeof knownRun>;

export const operationRequests = {
  'operations.list': z.strictObject({}),
  'operations.get': z.strictObject({ opId: z.uuidv4() }),
  'operations.open': z.strictObject({ operations: z.array(newOperation).min(1) }),
  'operations.lease': z.strictObject({ opId: z.uuidv4() }),
  'operations.send': step.extend({ linkId: z.int().positive(), line: z.string() }),
  'operations.advance': step.extend({ change: operationChange }),
  'operations.uploadBegun': step.extend({ uploadId: id }),
  'operations.newUpload': step,
  'operations.packed': step.extend({ params: jsonObject, package: jsonObject }),
  /** Keeps what the server prepared for a move to this computer, in place of an earlier version of it. */
  'operations.received': step.extend({ package: jsonObject }),
  'operations.package': z.strictObject({ opId: z.uuidv4() }),
  /** The upload row with the files of the record; null without files, and once the record is closed. */
  'operations.files': z.strictObject({ opId: z.uuidv4() }),
  /**
   * `offer`: the message waits here until the person decides about it. `accepted`: the server has
   * it, and this computer keeps it until its copy does. `drafts`: the messages of a move to the
   * cloud whose conversation the server took and then deleted wait here too, each as shown here.
   */
  'operations.finish': step.extend({
    open: z.array(newOperation).optional(), offer: z.boolean().optional(), accepted: z.boolean().optional(), drafts: z.array(messageDraft).optional(),
  }),
  /** Closes a request to delete or to take back a conversation, unless it was sent. */
  'operations.withdraw': z.strictObject({ opId: z.uuidv4() }),
  'operations.offers': z.strictObject({}),
  /**
   * The copy of the conversation on this computer holds the messages `messageIds`. `held` are those
   * the server still had waiting at `seq`. Answers with the accepted messages that are kept no
   * longer (`over`), and whether some wait for the person now (`offered`): the server had them in
   * other data.
   */
  'operations.shown': z.strictObject({
    localConversationId: id, line, conversationId: id, messageIds: z.array(id), held: z.array(id).optional(), seq: uint.optional(),
  }),
  /**
   * The conversation was deleted on the server, and the accepted messages its copy never showed
   * wait for the person. `drafts` are those a move had taken along, each as shown here.
   */
  'operations.keepAside': z.strictObject({ localConversationId: id, drafts: z.array(messageDraft) }),
  /**
   * The messages of the conversation that belong to other server data than this computer has now
   * wait for the person: the accepted ones, and those of `drafts`, each as shown here.
   */
  'operations.leaveLine': z.strictObject({ localConversationId: id, drafts: z.array(messageDraft) }),
  /** The conversation was deleted on this computer, with every message kept here for it. */
  'operations.forget': z.strictObject({ localConversationId: id }),
  /** `startedIn`: the message starts in this conversation of this computer. Answers whether the offer was still there. */
  'operations.closeOffer': z.strictObject({ opId: z.uuidv4(), startedIn: id.optional() }),
  /**
   * What a copy of the server's conversation shows to have run. The messages of the same origins
   * that wait on this computer wait for the person from here on. Answers whether there were any.
   */
  'operations.ran': z.strictObject({ runs: z.array(knownRun).min(1) }),
  /** Keeps a message the person has not sent. */
  'operations.keepOffer': z.strictObject({ offer: localOffer.extend({ aside: z.literal(true) }).omit({ editing: true }) }),
  /**
   * The message field takes the offer. `messageId` is the one the edited message goes out under;
   * `draft` is what the field held before.
   */
  'operations.editOffer': z.strictObject({
    opId: z.uuidv4(), messageId: z.uuidv4(), draft: localOffer.extend({ aside: z.literal(true) }).omit({ editing: true }).optional(),
  }),
  /** The words and the files as the person left them. */
  'operations.saveOffer': z.strictObject({ opId: z.uuidv4(), task: localTask.omit({ record: true }) }),
  /**
   * The conversation is being saved as another one of this computer, whose id it answers: the
   * first `copyId` named for it, until `operations.closeCopy`.
   */
  'operations.openCopy': z.strictObject({ conversationId: id, copyId: id }),
  /** The copies that `operations.closeCopy` has not finished. */
  'operations.copies': z.strictObject({}),
  /**
   * The copy is written. The messages that wait in the conversation wait in the copy from here on,
   * `drafts` after them, and the paths under `from` are under `to`. A message of the server data
   * `line` stays; without `line` all of them go.
   */
  'operations.closeCopy': z.strictObject({
    conversationId: id, copyId: id, line: presentLine.optional(), drafts: z.array(copyDraft), folders: z.strictObject({ from: id, to: id }),
  }),
  /** Whether the conversation has, or has had, messages of other server data than `line`; with `waiting`, whether one waits for the person. */
  'operations.hadOther': z.strictObject({ localConversationId: id, line: presentLine, waiting: z.literal(true).optional() }),
};

/** A copy of a conversation this computer is writing. */
export interface OpenCopy {
  conversationId: string;
  copyId: string;
}

/** `value` with each path in its texts that is inside the folder `from` naming the same place inside `to`. */
export function movedPaths<T>(value: T, folders: { from: string; to: string }): T {
  const written = (path: string, separator: string) => path.replace(/[\\/]/g, separator) + separator;
  const forms = ['/', '\\'].map(separator => [written(folders.from, separator), written(folders.to, separator)] as const);
  const moved = (item: unknown): unknown => {
    if (typeof item === 'string') return forms.reduce((text, [from, to]) => text.replaceAll(from, () => to), item);
    if (Array.isArray(item)) return item.map(moved);
    if (item === null || typeof item !== 'object') return item;
    return Object.fromEntries(Object.entries(item).map(([key, field]) => [key, moved(field)]));
  };
  return moved(value) as T;
}

/** Whether the message waits in its conversation for the person and goes with a copy made of it (`operations.closeCopy`). */
export const goesWithCopy = (offer: LocalOffer, line: PresentLine | undefined): boolean =>
  !offer.accepted && !isTaskOffer(offer) && !(line !== undefined && offer.origin && isOnLine(line, offer.origin.line));

/** The message as it waits in the copy `copyId`, under a message id of its own. */
export function copiedOffer({ editing: _editing, ...offer }: LocalOffer, copyId: string, messageId: string, folders: { from: string; to: string }): LocalOffer {
  const { record, ...task } = offer.task;
  const { imageEdit, ...words } = movedPaths(task, folders);
  return {
    ...offer, messageId, aside: true,
    task: {
      ...words, conversationId: copyId,
      ...(imageEdit && { imageEdit: { ...imageEdit, id: messageId, messageId } }),
      ...(record && { record }),
    },
  };
}

/**
 * What `operations.send` answers. `changed`: the record is no longer the one the caller read;
 * `notHeld`: the caller has no lease on it; `notNext`: another record of the conversation goes
 * first; `notAllowed`: the record cannot send this method now; `otherRequest`: the parameters are
 * not the ones it keeps; `otherLine`: the connection is to other server data; `notRead`: this
 * connection has not read the version the request names.
 */
export type SendResult =
  | { sent: true; record: Operation }
  | { sent: false; record: Operation | null; reason: 'changed' | 'notHeld' | 'notNext' | 'notAllowed' | 'otherRequest' | 'otherLine' | 'notRead' };
/** What the other steps answer: `done` is false when the record is no longer the one the caller read. */
export type StepResult = { done: boolean; record: Operation | null };

function parseParams(method: string, params: unknown): Record<string, unknown> {
  return methods[method as keyof typeof methods].params.parse(params) as Record<string, unknown>;
}

const without = (params: Record<string, unknown>, ...names: string[]) =>
  Object.fromEntries(Object.entries(params).filter(([name]) => !names.includes(name)));

/** The parameters with the upload the task works in, once the server has named it. */
function withUpload(kind: OperationKind, params: Operation['params'], uploadId: string | undefined): Operation['params'] {
  if (uploadId === undefined) return params;
  if (kind === 'toCloud') return { ...params, uploadId };
  const workspace = params.workspace;
  const uploads = kind === 'createTask' && typeof workspace === 'object' && workspace !== null && !Array.isArray(workspace) && workspace.kind === 'upload';
  return uploads ? { ...params, workspace: { ...workspace, uploadId } } : params;
}

/** The parameters as the server has to receive them; those of a move to the cloud leave out the package itself. */
export function requestParams(op: Pick<Operation, 'kind' | 'params' | 'upload'>): Operation['params'] {
  return withUpload(op.kind, op.params, op.upload?.id);
}

/** The message a record carries, or decides about. */
export function messageOf({ kind, params }: Pick<Operation, 'kind' | 'params'>): string | undefined {
  return kind === 'createTask' || kind === 'decideInput' ? params.messageId as string : (params.record as { messageId: string } | undefined)?.messageId;
}

/** The message of `op` as it waits here once the cloud does not run it. */
export function offerOf(op: Operation): LocalOffer {
  if (!op.local) throw new Error(`A record of ${op.kind} keeps no message`);
  const { again: _again, ...task } = op.local;
  return {
    opId: op.opId, messageId: messageOf(op)!, task,
    ...(op.kind !== 'createTask' && { origin: { line: op.line, conversationId: op.subject } }),
  };
}

/** A record at its start. */
export function openedOperation(value: NewOperation, position: number, completeRequestId: string): Operation {
  const { kind, method, upload, ...rest } = value;
  const rules = rulesOf(kind);
  if (!(rules.methods as readonly string[]).includes(method)) throw new Error(`A record of ${kind} does not ask for ${method}`);
  for (const name of rules.required) if (rest.params[name] === undefined) throw new Error(`A record of ${kind} names ${name}`);
  if (upload && !rules.changes.some(([event]) => event === 'publish')) throw new Error(`A record of ${kind} has no files`);
  // A message taken back from the queue of the server is kept until the person has it.
  const takesBack = kind === 'decideInput' && rest.params.decision === 'return';
  if (rest.local ? !takesBack && !MESSAGE_KINDS.includes(kind) : takesBack) {
    throw new Error(`A record of ${kind} ${rest.local ? 'keeps no message' : 'keeps the message it takes back'}`);
  }
  if ((kind === 'backupSaved') !== (rest.backupFile !== undefined)) throw new Error('A record of a saved backup, and no other record, names its file');
  if (kind === 'restoreFiles' ? !rest.ownFiles?.files.length : rest.ownFiles !== undefined && method !== 'tasks.rerun') {
    throw new Error('A record that restores files, and none but the request that led to it, names them');
  }
  if ((kind === 'toCloud') !== (rest.handOver !== undefined)) throw new Error('A move to the cloud, and no other record, names the conversation it takes along');
  if (kind === 'toCloud') {
    // The rest of its parameters comes with the package.
    z.strictObject({ conversationId: id, clientRequestId: z.uuidv4() }).parse(rest.params);
  } else {
    // The upload has no id yet; the request it began with stands for it in this check.
    parseParams(method, withUpload(kind, rest.params, upload?.key));
  }
  const { conversationId, id: named, beginRequestId } = rest.params;
  const subjects: Partial<Record<OperationKind, unknown>> = {
    releaseUpload: `upload:${String(beginRequestId)}`, backupSaved: `backup:${String(named)}`, deleteConversation: named,
  };
  const starts: Partial<Record<OperationKind, OperationState>> = { toDevice: 'requested', backupSaved: 'saving', restoreFiles: 'restoring' };
  return operation.parse({
    ...rest, kind, method, position, version: 1,
    subject: subjects[kind] ?? conversationId,
    state: starts[kind] ?? 'prepared',
    ...(upload && { upload: { ...upload, done: false } }),
    ...(kind === 'toDevice' && { moveBack: { completeRequestId } }),
  });
}

/** Whether something of the record may be on the server. */
export const wasSent = (op: Operation) => op.askedAt !== undefined || op.publishedAt !== undefined;
export const revokeOf = (all: readonly Operation[], op: Operation) => all.find(({ targetOpId }) => targetOpId === op.opId);

/** What `inputs.revoke` calls the request of a record that brings a message; undefined for any other record. */
export function sourceKindOf({ kind, method }: Pick<Operation, 'kind' | 'method'>): string | undefined {
  if (kind === 'createTask') return 'create';
  if (kind === 'setGoal') return 'goalSet';
  if (kind === 'followUp') return method === 'tasks.rerun' ? 'rerun' : 'send';
  return undefined;
}

/** Asks the server to give the message of `op` back. */
export const revokeFor = (op: Operation, mode: 'ifNotCommitted' | 'always', then: NonNullable<NewOperation['then']>): NewOperation => ({
  opId: crypto.randomUUID(), kind: 'revoke', line: op.line, method: 'inputs.revoke', targetOpId: op.opId, then,
  params: {
    conversationId: op.subject, messageId: messageOf(op)!, sourceKind: sourceKindOf(op)!, sourceRequestId: op.params.clientRequestId,
    mode, clientRequestId: crypto.randomUUID(),
  },
});

/** Takes the move `op` between this computer and the cloud back. */
export const revokeOfMove = (op: Operation): NewOperation => ({
  opId: crypto.randomUUID(), kind: 'revoke', line: op.line, targetOpId: op.opId, then: 'none',
  method: op.kind === 'toCloud' ? 'handoff.toCloud.revoke' : 'handoff.toDevice.revoke',
  params: { conversationId: op.subject, targetRequestId: String(op.params.clientRequestId), clientRequestId: crypto.randomUUID() },
});

/** The person had the server's conversation deleted. */
export const deletionOf = (conversationId: string, { serverId, deviceId, dataEpoch }: Operation['line']): NewOperation => ({
  opId: crypto.randomUUID(), kind: 'deleteConversation', line: { serverId, deviceId, dataEpoch }, method: 'conversations.delete',
  params: { id: conversationId, expectNow: true, clientRequestId: crypto.randomUUID() },
});

/** Fails for a revoke that does not name the request of the record it takes back, or whose record has its answer. */
export function checkTarget(all: readonly Operation[], op: Operation): void {
  if (op.targetOpId === undefined) return;
  const target = all.find(({ opId }) => opId === op.targetOpId);
  if (op.kind !== 'revoke' || !target) throw new Error('A revoke names a record that is open');
  if (target.state === 'concluded' || target.state === 'refused') throw new Error('The record already has its answer');
  if (revokeOf(all, target)) throw new Error('The record is being taken back already');
  const { params, method } = op;
  const sourceKind = sourceKindOf(target);
  const names = method === 'inputs.revoke'
    ? sourceKind !== undefined && params.sourceKind === sourceKind && params.sourceRequestId === target.params.clientRequestId && params.messageId === messageOf(target)
    : params.targetRequestId === target.params.clientRequestId && method === `handoff.${target.kind}.revoke`;
  if (!names || op.subject !== target.subject || !sameLine(op.line, target.line)) throw new Error('A revoke names the request of its record');
}

export function sameLine(a: Operation['line'], b: Operation['line']): boolean {
  return a.serverId === b.serverId && a.deviceId === b.deviceId && a.dataEpoch === b.dataEpoch;
}

/**
 * The record its conversation goes on with: the earliest, or the revoke that takes it back. `all` is in order.
 * A message whose files cannot be sent waits for the person, and holds back only the messages after it.
 * Files of this computer that the server has restored with its own go first: nothing else is asked about the folder until then.
 */
export function nextOperation(all: readonly Operation[], subject: string): Operation | undefined {
  const own = all.filter((op) => op.subject === subject);
  const restoring = own.find(({ kind }) => kind === 'restoreFiles');
  if (restoring) return restoring;
  const head = own.at(0);
  const revoke = head && revokeOf(all, head);
  if (revoke || head?.state !== 'blocked' || !MESSAGE_KINDS.includes(head.kind)) return revoke ?? head;
  return own.find(({ kind }) => kind !== 'revoke' && !MESSAGE_KINDS.includes(kind)) ?? head;
}

function changeFor(op: Operation, event: OperationEvent): Change | undefined {
  const rows = rulesOf(op.kind).changes.filter(([name, from]) => name === event && from === op.state);
  // Two rows differ in whether the package of a move is saved.
  return rows.length === 2 ? rows.find(([, , to]) => (to === 'packed') === (op.params.packageSha256 !== undefined)) : rows[0];
}

/** The record after `event`. An event it cannot meet in its state is an error of the program. */
export function movedOn(op: Operation, event: OperationEvent, values: Partial<Operation> = {}): Operation {
  const change = changeFor(op, event);
  if (!change) throw new Error(`A record of ${op.kind} in ${op.state} takes no ${event}`);
  return { ...op, ...values, state: change[2], version: op.version + 1 };
}

const FILE_METHODS = ['uploads.begin', 'cloudFolders.files.put'];

/** What is compared of a request: its parameters without the parts the record cannot hold. */
export function comparable(op: Operation, method: string, params: Record<string, unknown>): { sent: unknown; kept: unknown } {
  const sent = parseParams(method, params);
  const conversationId = op.subject;
  switch (method) {
    case 'uploads.begin':
      return {
        sent: without(sent, 'files'),
        kept: { ...(op.kind === 'followUp' && { conversationId }), clientRequestId: op.upload?.key },
      };
    case 'cloudFolders.files.put':
      return { sent: { conversationId: sent.conversationId, messageId: sent.messageId }, kept: { conversationId, messageId: messageOf(op) } };
    case 'handoff.toDevice.complete':
      return {
        sent,
        kept: {
          conversationId, requestId: op.params.clientRequestId, packageVersion: op.moveBack?.packageVersion,
          clientRequestId: op.moveBack?.completeRequestId,
        },
      };
    case 'handoff.toCloud': return { sent: without(sent, 'package'), kept: requestParams(op) };
    default: return { sent, kept: parseParams(method, requestParams(op)) };
  }
}

/** The event that writing `method` is for the record; undefined when the record may not write it now. */
export function requestEvent(all: readonly Operation[], op: Operation, method: string): OperationEvent | undefined {
  let event: OperationEvent;
  if (FILE_METHODS.includes(method)) {
    event = 'publish';
    // The folder of the conversation decides where the files of a later message go.
    const place = op.kind === 'followUp' || (op.upload?.key !== undefined) === (method === 'uploads.begin');
    const kept = op.upload !== undefined && !op.upload.done && place;
    if (!kept || all.some(({ causeOpId }) => causeOpId === op.opId)) return undefined;
  } else if (method === 'handoff.toDevice.complete') event = 'complete';
  else if (method === op.method) {
    event = 'ask';
    if (op.upload && !op.upload.done) return undefined;
    const target = op.targetOpId === undefined ? undefined : all.find(({ opId }) => opId === op.targetOpId);
    // Nothing of the target ever left this computer: it ends without a request.
    if (target && !wasSent(target)) return undefined;
  } else return undefined;
  return changeFor(op, event) && event;
}

/** The record once its request is written. */
export function writtenOperation(op: Operation, event: OperationEvent, now: number): Operation {
  if (event === 'publish') return movedOn(op, event, { publishedAt: op.publishedAt ?? now });
  return movedOn(op, event, event === 'ask' ? { askedAt: op.askedAt ?? now } : {});
}

/** An answer to a request of a record, as the main process read it from the connection. */
export type OwnAnswer = { method: string; result: unknown } | { method: string; refusal: { code: number; message: string } };
/** What the server recorded of the original request of a record, and the conversation then (`commands.result`). */
export type RecordedAnswer = Extract<z.output<(typeof methods)['commands.result']['result']>, { now: unknown }>;
/** What the server said to a record: its last answer, and what it recorded. */
export interface Answers { own?: OwnAnswer; recorded?: RecordedAnswer }

/** The refusals that say nothing lasting about a request, whatever it asks. */
const PASSING: readonly number[] = [RpcErrorCode.conversationBusy, RpcErrorCode.maintenance, RpcErrorCode.dataEpochChanged];
/** The refusals that say the server has not the files a request names. */
const FILES_GONE: readonly number[] = [RpcErrorCode.uploadGone, RpcErrorCode.attachmentsGone];
/** The refusals that end a record. A request that is not listed ends with any that lasts. */
const FINAL_REFUSALS: Readonly<Record<string, readonly number[]>> = {
  'tasks.create': [RpcErrorCode.createAbandoned],
  'tasks.send': [RpcErrorCode.createAbandoned, RpcErrorCode.notFound],
  'tasks.rerun': [RpcErrorCode.createAbandoned, RpcErrorCode.notFound, RpcErrorCode.requestConflict, RpcErrorCode.attachmentsGone],
  'inputs.revoke': [], 'handoff.toCloud.revoke': [], 'handoff.toDevice.revoke': [], 'handoff.toDevice.complete': [],
  'uploads.release': [RpcErrorCode.alreadyHandled, RpcErrorCode.notFound],
  'rerun.restored': [RpcErrorCode.notFound],
  'backup.saved': [RpcErrorCode.notFound],
};
/** The answers that tell nothing of a conversation. */
const WITHOUT_STATE: readonly string[] = ['uploads.release', 'rerun.restored', 'backup.saved', 'goals.resume'];

function endsWith(op: Operation, method: string, code: number): boolean {
  if (PASSING.includes(code)) return false;
  // The files go to the server again.
  if (op.upload && FILES_GONE.includes(code)) return false;
  return FINAL_REFUSALS[method]?.includes(code) ?? code !== RpcErrorCode.requestConflict;
}

/** The end of a move to this computer, or undefined while the server still holds the conversation for it. */
const endOfMove = (answer: MoveStage, now?: ConversationNow): Outcome | undefined =>
  answer.move === 'preparing' || answer.move === 'ready' ? undefined : { accepted: answer.move !== 'refused', answer, ...(now && { now }) };

/** What an answer to a request of the record means; undefined when the record goes on. */
function fromOwn(op: Operation, own: OwnAnswer, recorded: RecordedAnswer | undefined): Outcome | undefined {
  const { method } = own;
  if ('refusal' in own) {
    const { code, message } = own.refusal;
    if (!endsWith(op, method, code)) return undefined;
    if (op.kind === 'toDevice') return endOfMove({ move: 'refused', moveCode: code });
    if (op.kind !== 'toCloud') return { accepted: false, answer: { code, message } };
    // Whether the conversation goes on here depends on where it is now.
    return recorded && { accepted: false, answer: { code, message }, now: recorded.now };
  }
  const result = methods[method as keyof typeof methods].result.parse(own.result) as Record<string, unknown> & { now?: ConversationNow };
  const { now } = result;
  if (method === 'handoff.toDevice.request') return undefined;
  if (now === undefined && !WITHOUT_STATE.includes(method)) throw new Error(`The server answered ${method} without the state of the conversation`);
  if (method === 'handoff.toDevice.complete') {
    if ('ok' in result) return endOfMove({ move: 'completed' }, now);
    const { state, replayed: _replayed, now: _now, ...details } = result;
    return endOfMove(moveStage.parse({ move: state, ...details }), now);
  }
  if (method === 'uploads.release' ? result.state === 'busy' : method === 'inputs.revoke' && result.outcome === 'refused') return undefined;
  const accepted: Partial<Record<string, boolean>> = {
    'tasks.rerun': result.outcome === 'accepted', 'conversations.delete': result.result !== 'refused',
    'handoff.toCloud': 'ok' in result, 'handoff.reclaim': result.place === 'taken',
  };
  return { accepted: accepted[method] ?? result.ok !== false, answer: result as Outcome['answer'], ...(now && { now }) };
}

/** What the server recorded of a request whose answer never arrived; undefined when that ends no record. */
function fromRecorded(op: Operation, recorded: RecordedAnswer): Outcome | undefined {
  const { now } = recorded;
  if (op.kind === 'toDevice') {
    // Until the server has taken the request it knows nothing of the move.
    if (op.state === 'requested') return undefined;
    // The server keeps a request for as long as a move can take.
    if (!recorded.known) return endOfMove({ move: 'superseded', endedBy: 'expired' }, now);
    return endOfMove(recorded.outcome === 'refused' ? { move: 'refused', moveCode: recorded.refusalCode } : moveStage.parse(recorded.result), now);
  }
  if (op.kind !== 'reclaim') return undefined;
  if (recorded.known) {
    if (recorded.outcome === 'refused') return { accepted: false, answer: { code: recorded.refusalCode }, now };
    return { accepted: (recorded.result as { place: string }).place === 'taken', answer: recorded.result, now };
  }
  // A request still on its way is refused once the conversation is another one than the person saw.
  const { seq, contentRevision } = op.params.version as { seq: number; contentRevision: number };
  const passed = now.deleted || !['cloud', 'stale', 'callerStale'].includes(now.writer) || now.seq !== seq || now.contentRevision !== contentRevision;
  return passed ? { accepted: false, answer: {}, now } : undefined;
}

/** The record with the last word of the server, which follows from `answers` alone. */
export function concludedOperation(op: Operation, { own, recorded }: Answers): Operation {
  const end = (own && fromOwn(op, own, recorded)) ?? (recorded && fromRecorded(op, recorded));
  if (!end) throw new Error(`The server has given no answer that ends a record of ${op.kind}`);
  const { now } = end;
  if (now && (now.dataEpoch !== op.line.dataEpoch || now.pairing.deviceId !== op.line.deviceId)) {
    throw new Error('The answer belongs to another data line');
  }
  return movedOn(op, 'conclude', { outcome: end });
}

/** The record after a step of this computer. `answers` and `present` are what the main process has read of the server. */
export function changedOperation(op: Operation, change: OperationChange, answers: Answers, present: PresentLine): Operation {
  switch (change.event) {
    case 'uploadDone':
      if (op.kind !== 'followUp' && op.upload?.key !== undefined && op.upload.id === undefined) throw new Error('The server has not named the upload');
      return movedOn(op, change.event, { upload: { ...op.upload, done: true } });
    case 'uploadBlocked': return movedOn(op, change.event, { problem: change.problem });
    case 'retryUpload': return movedOn(op, change.event, { problem: undefined });
    case 'folderChosen': return movedOn(op, change.event, { moveBack: { ...op.moveBack!, folder: change.folder } });
    case 'filesInstalled': return movedOn(op, change.event, { installed: true });
    case 'filesRestored': return movedOn(op, change.event, { params: { ...op.params, files: change.files } });
    case 'conclude': return concludedOperation(op, answers);
    case 'moveAccepted':
      if (!answers.own || 'refusal' in answers.own) throw new Error('The server has not taken the move');
      return movedOn(op, change.event);
    case 'lineLeft':
      if (isOnLine(present, op.line)) throw new Error('This computer still has the server data of the record');
      return movedOn(op, change.event, { outcome: { accepted: false, answer: {}, left: true } });
    default: return movedOn(op, change.event);
  }
}

/** The record once the server has named the upload its `uploads.begin` opened. */
export function begunUpload(op: Operation, uploadId: string): Operation {
  if (op.state !== 'uploading' || op.upload?.key === undefined) throw new Error('The record has no upload on its way');
  return { ...op, upload: { ...op.upload, id: uploadId }, version: op.version + 1 };
}

/**
 * The record with its files to send again, under another `uploads.begin` request where it uses one.
 * Once its own request has left, only the word of the server that the files are gone leads there.
 */
export function renewedUpload(op: Operation, key: string, { own }: Answers): Operation {
  if (!op.upload) throw new Error('The record has no files');
  if (op.state === 'asked' && !(own && 'refusal' in own && FILES_GONE.includes(own.refusal.code))) throw new Error('The server still has the files');
  return movedOn(op, 'newUpload', { upload: { ...(op.upload.key !== undefined && { key }), done: false }, problem: undefined });
}

/** The move to the cloud with its package, which is kept as it goes out. `params` are those of its request, without the package. */
export function packedOperation(op: Operation, params: Operation['params'], value: Operation['params']): { record: Operation; content: Operation['params'] } {
  if (op.kind !== 'toCloud' || (op.upload && !op.upload.done)) throw new Error('The record takes no package now');
  const { package: content, ...checked } = jsonObject.parse(parseParams(op.method, { ...params, package: value }));
  if (checked.conversationId !== op.subject || checked.clientRequestId !== op.params.clientRequestId
    || checked.packageSha256 === undefined || checked.uploadId !== undefined) throw new Error('The package belongs to another request');
  return { record: movedOn(op, 'pack', { params: checked }), content: jsonObject.parse(content) };
}

/**
 * What is kept of a move to this computer: the content of `handoff.pending.read`, and the team of
 * the conversation when this computer does not have it (null when the server has none either).
 */
export const receivedPackage = handoffPayload.extend({ team: teamDefinition.nullable().optional() });

/** The move to this computer with what the server prepared for it. */
export function receivedOperation(op: Operation, value: Operation['params']): Operation {
  const { conversationId, requestId, deviceId, handoffId, packageVersion } = receivedPackage.parse(value);
  if (op.kind !== 'toDevice' || conversationId !== op.subject || requestId !== op.params.clientRequestId || deviceId !== op.line.deviceId) {
    throw new Error('The package belongs to another request');
  }
  if (handoffId === undefined || packageVersion === undefined) throw new Error('The package names no version');
  return movedOn(op, 'packageSaved', { moveBack: { ...op.moveBack!, handoffId, packageVersion } });
}

/** The request that lets the server drop what `op` uploaded. */
export function releaseOf(op: Operation, opId: string): NewOperation {
  return { opId, kind: 'releaseUpload', line: op.line, method: 'uploads.release', params: { beginRequestId: op.upload!.key! } };
}

/** Restores the files of this computer that go back with those the server restored for `rerun`. */
export function restoreOf(rerun: Operation): NewOperation {
  return {
    opId: crypto.randomUUID(), kind: 'restoreFiles', line: rerun.line, method: 'rerun.restored', ownFiles: rerun.ownFiles!,
    params: { conversationId: rerun.subject, rerunRequestId: String(rerun.params.clientRequestId), files: [], clientRequestId: crypto.randomUUID() },
  };
}

/** The name the main process keeps the files of a record under. */
export const filesKey = (op: Pick<Operation, 'opId' | 'upload'>) => op.upload?.key ?? op.opId;

/** Whether the server took the conversation of a move to the cloud, as its answer or that of the revoke says. */
export function handedOver(op: Operation, revoke: Operation | undefined): boolean {
  if (op.kind !== 'toCloud') return false;
  if (!revoke) return op.outcome?.accepted === true;
  return (revoke.outcome?.answer as { target?: string } | undefined)?.target === 'accepted';
}

/** Whether the server may have taken the conversation of a move to the cloud, and its answer never came. */
export const mayHaveTaken = (op: Operation, revoke: Operation | undefined): boolean =>
  op.kind === 'toCloud' && op.askedAt !== undefined && (revoke ?? op).outcome?.now === undefined;

/** Whether the server deleted the conversation, as the state it answered with says. */
export const deletedThere = (op: Operation, revoke: Operation | undefined): boolean => (revoke ?? op).outcome?.now?.deleted === true;

/** Whether the task of `op` is on the server, as its answer or that of the revoke says. */
export function taskIsThere(op: Operation, revoke: Operation | undefined): boolean {
  if (deletedThere(op, revoke)) return false;
  if (op.kind === 'toCloud') return handedOver(op, revoke);
  if (op.kind !== 'createTask') return false;
  const said = (revoke ?? op).outcome;
  if (!said?.accepted) return false;
  if (!revoke) return true;
  const answer = said.answer as { input?: string; conversation?: string };
  return answer.input === 'committed' && answer.conversation === 'kept';
}

/** Whether the server has the message `op` brings, as its answer or that of the revoke says. One deleted before a run had it counts as never taken. */
export function messageTaken(op: Operation, revoke: Operation | undefined): boolean {
  if (!MESSAGE_KINDS.includes(op.kind)) return false;
  const answer = (revoke ?? op).outcome?.answer as { input?: string; record?: { fact?: string } } | undefined;
  if (revoke) return answer?.input === 'committed';
  return op.outcome?.accepted === true && !(deletedThere(op, revoke) && answer?.record?.fact === 'never');
}

/**
 * The message of `op` once the server took it. It may have run there, which `record` says from
 * then on. It is kept for the copy on this computer, or, with `gone`, offered to the person
 * because the conversation was deleted.
 */
export function takenOffer(op: Operation, revoke: Operation | undefined, record: InputRecord, gone: boolean): LocalOffer {
  const offer = offerOf(op);
  const { now } = (revoke ?? op).outcome!;
  return {
    ...offer, task: { ...offer.task, record: mayHaveRunIn(record, op.subject) },
    ...(!gone && { accepted: { line: op.line, conversationId: op.subject, seq: now!.seq } }),
  };
}

/**
 * The message of `op` the server did not take. When this computer left the data of the server
 * without its word, a message that had gone out, or that waits there, may have run. `record` reads
 * what the server knows of it.
 */
export function untakenOffer(op: Operation, revoke: Operation | undefined, record: (op: Operation) => InputRecord): LocalOffer {
  const offer = offerOf(op);
  if (!(revoke ?? op).outcome?.left) return offer;
  const known = op.kind === 'decideInput' ? op.local!.record : op.askedAt === undefined ? undefined : record(op);
  return known ? { ...offer, task: { ...offer.task, record: mayHaveRunIn(known, op.subject) } } : offer;
}

/** The record of a message the conversation `conversationId` may have run. */
export const mayHaveRunIn = (record: InputRecord, conversationId: string): InputRecord =>
  ({ ...record, fact: 'mayHaveRun', ranIn: record.ranIn ?? conversationId });

/**
 * The run a record of the server gives evidence of; undefined when it gives none. A message of its
 * own that may have run is no evidence: a restored backup says so of messages that never did.
 */
export function runOf(record: InputRecord, running = false): KnownRun | undefined {
  if (!running && record.fact !== 'finished' && !(record.fact === 'mayHaveRun' && record.origin.length > 0)) return undefined;
  return { root: rootOf(record), messageId: record.messageId, ranIn: record.ranIn ?? record.conversationId };
}

/**
 * The run the person has agreed to with `op`: it sends a message again that may have run. The
 * others made from the same message count as ones that may have run from then on, whatever the
 * server answers.
 */
export function confirmedRun(
  { kind, method, subject, params, local }: Pick<NewOperation, 'kind' | 'method' | 'params' | 'local'> & { subject: string },
): KnownRun | undefined {
  if (kind === 'decideInput') {
    const { decision, seenFact, messageId, newMessageId } = params as { decision: string; seenFact: string; messageId: string; newMessageId?: string };
    if (decision !== 'send' || seenFact === 'never') return undefined;
    return { root: { conversationId: subject, messageId }, messageId: newMessageId ?? messageId, ranIn: subject };
  }
  if (method === 'tasks.rerun') {
    const record = params.record as InputRecord;
    return { root: rootOf(record), messageId: record.messageId, ranIn: subject };
  }
  const record = MESSAGE_KINDS.includes(kind) ? local?.record : undefined;
  return record && record.fact !== 'never' ? { root: rootOf(record), messageId: messageOf({ kind, params })!, ranIn: subject } : undefined;
}

const sameInput = (a: KnownRun['root'], b: KnownRun['root']): boolean => a.conversationId === b.conversationId && a.messageId === b.messageId;

/** The record of the waiting message `messageId` after `run`, when that was another one made from the same message and this one counted as never run. */
export const heldBy = ({ root, messageId: ran, ranIn }: KnownRun, record: InputRecord | undefined, messageId = record?.messageId): InputRecord | undefined =>
  (record?.fact === 'never' && messageId !== ran && sameInput(rootOf(record), root) ? mayHaveRunIn(record, ranIn) : undefined);

/** `op` after `run`, when it still brings another message of the same origin to the server without the person's word on an earlier run. */
export function heldOperation(op: Operation, run: KnownRun): Operation | undefined {
  const { kind, state, params, local } = op;
  if (!local || !params.record || !MESSAGE_KINDS.includes(kind) || params.seenFact !== undefined || state === 'concluded' || state === 'refused') return undefined;
  const record = heldBy(run, local.record ?? (params.record as InputRecord), messageOf(op));
  return record && { ...op, local: { ...local, record } };
}

/** What becomes of an accepted message once the copy on this computer was written from the server. */
export function acceptedAfter({ accepted, messageId }: LocalOffer, { line: shownLine, conversationId, messageIds, held, seq }: {
  line: Operation['line']; conversationId: string; messageIds: readonly string[]; held?: readonly string[]; seq?: number;
}): 'kept' | 'shown' | 'offered' {
  if (messageIds.includes(messageId) || messageIds.includes(`steer-${messageId}`)) return 'shown';
  // Other server data: a restored backup never had it.
  if (accepted!.conversationId !== conversationId || !sameLine(accepted!.line, shownLine)) return 'offered';
  // The server was past the message and has it neither in the conversation nor waiting: another device decided about it.
  return seq !== undefined && seq >= accepted!.seq && held && !held.includes(messageId) ? 'shown' : 'kept';
}

/** Whether the server has no use for what the record uploaded, as its answer or that of the revoke says. */
function uploadIsLeft(op: Operation, revoke: Operation | undefined): boolean {
  if (op.upload?.key === undefined || op.publishedAt === undefined) return false;
  // The server that has the upload is not the one this computer is connected to.
  if ((revoke ?? op).outcome?.left || (op.kind === 'toCloud' && (revoke ?? op).outcome?.now === undefined)) return false;
  if (!revoke) return op.outcome?.accepted !== true;
  const answer = revoke.outcome?.answer as { input?: string; target?: string } | undefined;
  return answer?.input !== 'committed' && answer?.target !== 'accepted';
}

/**
 * The records that end with `op`, and the uploads the server can let go of. Undefined while `op`
 * has no answer, or while a revoke takes it back: the answer of the revoke then ends both.
 */
export function endedWith(all: readonly Operation[], op: Operation): { ended: Operation[]; left: Operation[] } | undefined {
  if (revokeOf(all, op)) return undefined;
  const target = all.find(({ opId }) => opId === op.targetOpId);
  const neverSent = target !== undefined && !wasSent(target);
  if (op.state !== 'concluded' && op.state !== 'refused' && !neverSent) return undefined;
  const ended = target ? [target, op] : [op];
  return { ended, left: ended.filter((record) => uploadIsLeft(record, record === target ? op : undefined)) };
}
