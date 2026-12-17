// Executable model of the cloud conversation rules. Every value is plain JSON, so a state
// is copied and compared by its JSON text.

export type DeviceId = 'A' | 'B';
export const DEVICES: readonly DeviceId[] = ['A', 'B'];
// What the server keeps under the identity a computer had before it was paired again.
export type Holder = DeviceId | 'Z';

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const WEEK = 7 * DAY;

// ---- Input lifecycle ----

export type InputState =
  | 'queued'
  | 'preparing'
  | 'started'
  | 'done'
  | 'offered'
  | 'handed'
  | 'withdrawn'
  | 'unstarted';

export type InputSource = 'user' | 'handoff' | 'goal';
export type SourceKind = 'create' | 'send' | 'toCloud' | 'goalSet' | 'server';

export interface Launch {
  runId: number;
  mode: 'new' | 'resume';
  // The number of committed writes of the input when the worker was launched.
  at: number;
}

export interface Input {
  messageId: string;
  source: InputSource;
  hidden: boolean;
  sender: Holder | null;
  sourceKind: SourceKind;
  sourceRequestId: string | null;
  position: number;
  state: InputState;
  holder: Holder | null;
  // The handover that gave the input to its holder. Every handover has an id of its own.
  handoff: string | null;
  received: boolean;
  inLedger: boolean;
  // The text and the attachment files of the message, as long as the server keeps them.
  hasBody: boolean;
  attachments: boolean;
  // Larger than one part of a snapshot can carry.
  large: boolean;
  // The computer that handed it to the cloud held it for the user to send on: it stays unstarted until a
  // user continues the conversation.
  waits: boolean;
  // Frozen by a data-line change or device removal until a user decides on the conversation or input.
  frozen: boolean;
  // Whether the input was unstarted before it was handed to a computer.
  wasUnstarted: boolean;
  // The committed writes of the input's run, and every launch of a worker for it on this data line.
  steps: number;
  launches: Launch[];
}

export interface Run {
  runId: number;
  messageId: string;
  phase: 'queued' | 'slot' | 'running' | 'held';
}

// ---- Write permission ----

export type Writer =
  | { at: 'none' }
  | { at: 'device'; device: Holder; valid: boolean; fromBackup: boolean }
  | { at: 'cloud'; fromBackup: boolean }
  | { at: 'deleted' };

export type MoveEnd = 'completed' | 'cancelled' | 'superseded' | 'failed';
export type MoveStage = MoveEnd | 'preparing' | 'ready' | 'refused' | 'none';

/** An input a computer is given: by a package, or by a snapshot that shows it handed. */
export interface GivenInput {
  messageId: string;
  attachments: boolean;
  // The input waits for the user wherever it goes: the cloud did not run it and ran a later input, the
  // conversation was paused, or the computer that hands it over held it for the user.
  skipped: boolean;
}

/** An input handed to a computer and not received yet, with its body, attachment flag and handover id. */
export interface HandedInput {
  messageId: string;
  content: boolean;
  attachments: boolean;
  handoff: string;
}

export interface Move {
  requestId: string;
  device: Holder;
  stage: 'preparing' | 'ready';
  packageVersion: number | null;
  manifest: GivenInput[];
  // The inputs of the manifest that were unstarted or frozen; a move that does not complete restores those flags.
  unstarted: string[];
  frozen: string[];
  ledger: string[];
  // The inputs outside the message file that the copy keeps showing, and the goal.
  inputs: SnapshotInput[];
  goal: boolean;
  readyAt: number | null;
}

export interface ClosedMove {
  device: Holder;
  requestId: string;
  end: MoveEnd;
  packageVersion: number | null;
  manifest: GivenInput[];
}

// ---- Commands ----

export type RevokeMode = 'ifNotCommitted' | 'always';

export type Command =
  | { kind: 'create'; requestId: string; messageId: string; digest: string; attachments: boolean }
  | { kind: 'send'; requestId: string; messageId: string; digest: string; attachments: boolean; large: boolean }
  | {
      kind: 'toCloud';
      requestId: string;
      locationRevision: number;
      packageDigest: string;
      queued: GivenInput[];
      ledger: string[];
      goal: boolean;
      beginRequestId: string | null;
    }
  | { kind: 'mirrorFirst'; requestId: string }
  | { kind: 'moveBackRequest'; requestId: string; locationRevision: number }
  | { kind: 'moveBackComplete'; requestId: string; moveRequestId: string; packageVersion: number }
  | {
      kind: 'revokeInput';
      requestId: string;
      messageId: string;
      sourceKind: SourceKind;
      sourceRequestId: string;
      mode: RevokeMode;
    }
  | { kind: 'revokeHandoff'; requestId: string; targetRequestId: string }
  | { kind: 'revokeMove'; requestId: string; targetRequestId: string }
  // `seen`: the run the copy showed when the user stopped it.
  | { kind: 'stop'; requestId: string; seen: string | null }
  | { kind: 'delete'; requestId: string }
  | { kind: 'goalSet'; requestId: string; messageId: string }
  | { kind: 'pause'; requestId: string }
  | { kind: 'continue'; requestId: string }
  | { kind: 'reclaim'; requestId: string; version?: { seq: number; contentRevision: number } | null }
  | { kind: 'release'; requestId: string };

export type CommandKind = Command['kind'];

// Requests that append no command.
export type PlainRequest =
  | { kind: 'inputsReceived'; handoff: string; messageIds: string[] }
  | { kind: 'attachmentsGet'; handoff: string; messageId: string }
  | { kind: 'result'; requestId: string; messageId: string | null }
  | { kind: 'pending'; moveRequestId: string }
  | { kind: 'uploadBegin'; beginRequestId: string; messageId: string | null }
  | { kind: 'uploadRelease'; beginRequestId: string }
  | { kind: 'backupSaved'; backupId: string }
  | { kind: 'mirror'; ledger: string[] }
  | { kind: 'list' }
  | { kind: 'snapshot'; offset: number };

export type Request = Command | PlainRequest;

export interface Outcome {
  result: 'accepted' | 'refused';
  reason: string | null;
  stopped: boolean | null;
  deletion: 'deleted' | 'alreadyDeleted' | 'notHeld' | 'refused' | null;
  revoke: 'neverReceived' | 'withdrawn' | 'committed' | null;
  conversation: 'none' | 'removed' | 'kept' | null;
  target: 'neverReceived' | 'accepted' | 'refused' | null;
  move: MoveStage | null;
  place: 'taken' | 'released' | 'elsewhere' | null;
  // reclaim, taken: the inputs handed to the computer that holds the conversation now and not received yet.
  handed: HandedInput[] | null;
}

export interface Now {
  seq: number;
  contentRevision: number;
  locationRevision: number;
  // `callerStale` and `stale`: the position is on a device and no longer valid there.
  writer: 'caller' | 'cloud' | 'other' | 'callerStale' | 'stale' | 'none';
  fromBackup: boolean;
  deleted: boolean;
}

export type ErrorCode =
  | 'requestConflict'
  | 'requestTerminated'
  | 'busy'
  | 'attachmentsGone'
  | 'uploadGone'
  | 'tooManyUploads'
  | 'noSpace'
  | 'dataEpochChanged'
  | 'maintenance'
  | 'notPaired'
  | 'snapshotExpired'
  | 'deleted';

export interface SnapshotInput {
  messageId: string;
  state: InputState;
  position: number;
  mine: boolean;
  sourceKind: SourceKind | null;
  sourceRequestId: string | null;
  holder: Holder | null;
  handoff: string | null;
  received: boolean;
  content: boolean;
  attachments: boolean;
  large: boolean;
}

export interface Snapshot {
  version: { seq: number; contentRevision: number };
  now: Now;
  ledger: string[];
  toolRevision: number;
  stream: number;
  inputs: SnapshotInput[];
  // The input of the conversation's run, whatever the message file already holds of it.
  run: string | null;
  goal: boolean;
  chunks: number;
}

export interface PackageContent {
  packageVersion: number;
  handoff: string;
  manifest: GivenInput[];
  ledger: string[];
  inputs: SnapshotInput[];
  goal: boolean;
}

export type Answer =
  | { type: 'error'; code: ErrorCode }
  | {
      type: 'ok';
      replayed: boolean;
      outcome: Outcome;
      now: Now;
      input: InputState | null;
      packageVersion: number | null;
    }
  | {
      type: 'result';
      known: boolean;
      revoked: boolean;
      outcome: Outcome | null;
      input: InputState | null;
      move: MoveStage;
      now: Now;
    }
  | { type: 'pending'; stage: MoveStage; content: PackageContent | null }
  | { type: 'upload'; result: 'ok' | 'alreadyHandled' | 'released' | 'taken' }
  | { type: 'ack'; accepted: boolean }
  | { type: 'file'; found: boolean }
  | { type: 'list'; exists: boolean; now: Now }
  | { type: 'chunk'; snapshot: Snapshot; last: boolean };

export interface Recorded {
  device: Holder;
  requestId: string;
  kind: CommandKind;
  digest: string;
  outcome: Outcome;
  messageId: string | null;
  seq: number;
}

export interface RevokedInput {
  device: Holder;
  messageId: string;
  revoke: 'neverReceived' | 'withdrawn' | 'committed';
  conversation: 'none' | 'removed' | 'kept';
}

export interface Conversation {
  seq: number;
  contentRevision: number;
  locationRevision: number;
  writer: Writer;
  move: Move | null;
  foreignSeq: number | null;
  inputs: Input[];
  nextPosition: number;
  run: Run | null;
  nextRun: number;
  requests: Recorded[];
  tombstones: Array<{ device: Holder; requestId: string }>;
  revokedInputs: RevokedInput[];
  closedMoves: ClosedMove[];
  // `met`: the goal's turn ran to its end.
  goal: 'none' | 'set' | 'met';
  goalTurns: number;
  paused: boolean;
  // The verified content of the files a worker writes: the message file, tool results, the streaming snapshot.
  ledger: string[];
  toolRevision: number;
  stream: number;
  // The messages the message file on disk holds, verified or not.
  disk: string[];
  // The input whose worker has registered a write that is not committed yet, and whether its file is written.
  writing: string | null;
  written: boolean;
}

export interface Upload {
  beginRequestId: string;
  device: Holder;
  // The conversation the upload belongs to; `other` shares the cloud folder and the upload quota.
  conversation: 'this' | 'other';
  messageId: string | null;
  used: boolean;
  at: number;
}

/** A file in the shared cloud folder, with the upload that put it there. */
export interface FolderFile {
  conversation: 'this' | 'other';
  put: string;
}

export interface Revocation {
  device: Holder;
  messageId: string;
  sourceKind: SourceKind;
  sourceRequestId: string;
  mode: RevokeMode;
}

/** The stored answer of a request that goes through no command, kept for a day. */
export interface Receipt {
  device: Holder;
  key: string;
  answer: Answer;
  at: number;
}

export interface Saved {
  conv: Conversation;
  uploads: Upload[];
  folder: FolderFile[];
}

export interface Server {
  epoch: number;
  up: boolean;
  full: boolean;
  clock: number;
  paired: Record<DeviceId, boolean>;
  // How often each computer was paired; a computer paired again is a new device to the server.
  pairing: Record<DeviceId, number>;
  conv: Conversation;
  uploads: Upload[];
  folder: FolderFile[];
  releasedUploads: Array<{ device: Holder; beginRequestId: string }>;
  revocations: Revocation[];
  receipts: Receipt[];
  snapshots: Record<DeviceId, Snapshot | null>;
  backup: Saved | null;
  // What the server held before the last restore, for undoing it.
  beforeRestore: Saved | null;
}

export type ServerEvent =
  | { type: 'takeSlot' }
  | { type: 'prepFail' }
  | { type: 'prepAbort' }
  | { type: 'grant' }
  | { type: 'writeBegin' }
  | { type: 'writeFile' }
  | { type: 'writeCommit' }
  | { type: 'crash' }
  | { type: 'runEnd' }
  | { type: 'goalNext' }
  | { type: 'moveReady' }
  | { type: 'moveFail' }
  | { type: 'advance'; by: number }
  | { type: 'down' }
  | { type: 'restart' }
  | { type: 'fill' }
  | { type: 'free' }
  | { type: 'backup' }
  | { type: 'restore' }
  | { type: 'undoRestore' }
  | { type: 'removeDevice'; device: DeviceId }
  | { type: 'pair'; device: DeviceId }
  | { type: 'otherPut'; device: DeviceId }
  | { type: 'otherDone' };

// ---- Desktop operation records ----

export type OpKind =
  | 'createTask'
  | 'followUp'
  | 'toCloud'
  | 'toDevice'
  | 'stopTask'
  | 'revoke'
  | 'deleteConversation'
  | 'backupSaved'
  | 'releaseUpload'
  | 'localRun';

export type Then = 'runHere' | 'replace' | 'return' | 'dropLocal' | 'none';

export type OpState =
  | 'prepared'
  | 'uploading'
  | 'blocked'
  | 'packed'
  | 'asked'
  | 'refused'
  | 'requested'
  | 'receiving'
  | 'received'
  | 'needsFolder'
  | 'completing'
  | 'concluded'
  | 'saving'
  | 'permit'
  | 'running';

export interface Held {
  messageId: string;
  state: 'held' | 'dispatching';
  auto: boolean;
  frozen: boolean;
  // Whether receipt of a handed input has been confirmed to the server; true from the start for a local message.
  acknowledged: boolean;
  registered: boolean;
  // The executor saved the final state of the run and marked it as its own.
  finalized: boolean;
  // The handover that gave the input to this computer, or null for a message written here.
  handoff: string | null;
  attachments: boolean;
  // Whether the attachment files are in this computer's own attachment folder.
  files: boolean;
  // The data line and pairing of the handover, on which alone its attachments can be fetched; null for a
  // message written here.
  line: { epoch: number; pairing: number } | null;
}

export interface Package {
  digest: string;
  rows: Held[];
  ledger: string[];
  goal: boolean;
  locationRevision: number;
  wasLinked: boolean;
}

export interface Op {
  id: string;
  kind: OpKind;
  epoch: number;
  pairing: number;
  requestId: string;
  messageId: string | null;
  state: OpState;
  asked: boolean;
  published: boolean;
  closed: boolean;
  // The answer saved by the write that concluded the record, until the record is closed.
  conclusion: { request: Request; answer: Answer } | null;
  // Frozen by a data-line or pairing change until the user decides on this record.
  frozen: boolean;
  // Read-only status fetched on the record's original data line while frozen.
  knownResult: Extract<Answer, { type: 'result' }> | null;
  // revoke
  targetOp: string | null;
  targetKind: 'input' | 'toCloud' | 'toDevice' | null;
  targetRequestId: string | null;
  sourceKind: SourceKind | null;
  mode: RevokeMode | null;
  then: Then | null;
  // For releaseUpload: the record whose upload is being released.
  cause: string | null;
  // createTask, followUp, toCloud
  attach: boolean;
  large: boolean;
  folder: boolean;
  beginRequestId: string | null;
  uploaded: boolean;
  pkg: Package | null;
  // toDevice
  completeRequestId: string | null;
  content: PackageContent | null;
  // stopTask, toDevice
  seen: string | null;
  handoff: string | null;
  ids: string[];
  // localRun
  finalized: boolean;
  // what the user chose while the record was off its data line
  resolved: string | null;
  // Earlier post-freeze resolution remembered if a follow-up revoke itself freezes on a second data-line change.
  priorResolved: string | null;
  // Ghost: the data line of the copy the user acted on.
  basis: number | null;
}

export interface Returned {
  messageId: string;
  attachments: boolean;
  attachmentsComplete: boolean;
}

export type MessageMark =
  | 'sending'
  | 'cloud'
  | 'local'
  | 'notSent'
  | 'notRun'
  | 'unknown'
  | 'interrupted'
  | 'elsewhere';

/** How the conversation shows a message: as written, or with one of the notes of design §4.9 and §6.2. */
export type ShownLabel = 'message' | 'sending' | 'waiting' | 'notRun' | 'interrupted' | 'handed' | 'unknown' | 'notSent' | 'local' | 'elsewhere';

export interface LocalMessage {
  messageId: string;
  mark: MessageMark;
  attachments: boolean;
  large: boolean;
}

export interface Copy {
  linked: boolean;
  // The copy goes on as a conversation of this computer alone, under an id of its own.
  detached: boolean;
  // The data line and the pairing under which the server last confirmed what this copy says.
  epoch: number | null;
  pairing: number;
  writable: boolean;
  // A writable state based on an earlier data line or pairing, frozen until the user decides.
  frozenWritable: boolean;
  version: { seq: number; contentRevision: number } | null;
  locationRevision: number;
  ledger: string[];
  inputs: SnapshotInput[];
  // The run the cloud conversation had when the copy was read, and whether a goal is set.
  run: string | null;
  goal: boolean;
  installedPackage: number | null;
  // A first mirror of this copy has been sent: the server may hold the conversation without this computer having heard so.
  mirrorSent: boolean;
  // Messages this computer gave the cloud conversation, with the version at which the server accepted them, that
  // the copy keeps showing until it has read a version at least as new.
  sent: SentMessage[];
}

export interface SentMessage {
  messageId: string;
  at: number;
  label: 'message' | 'waiting';
}

export interface PendingCheck {
  requestId: string;
  messageId: string;
  kind: 'createTask' | 'followUp';
  epoch: number;
  pairing: number;
}

export interface DecisionEntry {
  kind: 'op' | 'held' | 'returned' | 'copy' | 'server';
  id: string;
  choices: string[];
}

export interface Device {
  id: DeviceId;
  conn: 'home' | 'away' | 'off';
  epoch: number | null;
  // The pairing this computer holds, and whether the server told it that the pairing is gone.
  pairing: number;
  unpaired: boolean;
  // The connection this computer is on; an answer arrives only over the connection of its request.
  session: number;
  counter: number;
  ops: Op[];
  held: Held[];
  returned: Returned[];
  frozenReturned: string[];
  pendingChecks: PendingCheck[];
  messages: LocalMessage[];
  copy: Copy | null;
  // What this computer last read of the cloud conversation listed beside an unlinked local conversation.
  otherCopy: Copy | null;
  reading: { snapshot: Snapshot; received: number } | null;
  listed: { exists: boolean; now: Now } | null;
  // The newest state of the conversation any answer on this data line has shown.
  newest: { seq: number; contentRevision: number } | null;
  knownDeleted: boolean;
  // The folder the conversation's files are installed into is missing on this computer.
  folderMissing: boolean;
  // Attachment copies kept for messages that can still be returned, each with the data line the message was
  // sent on, and originals the user moved.
  attachmentCopies: Array<{ messageId: string; epoch: number }>;
  movedOriginals: string[];
  // Handovers whose inputs this computer has stored, as `<handoff>/<messageId>`.
  took: string[];
  // What the application showed the user outside the conversation.
  notices: string[];
  // The sidebar lists the cloud conversation as one of its own, beside this computer's copy that is not linked
  // to it (design §6.3, titled `{title}（云端）`).
  otherConversation: boolean;
  // Ghost: how often this computer began executing each message and how often with the user's consent to
  // a possible repeat; every message the user wrote here and those the user gave up knowingly; whether
  // the user's own delete of the conversation was confirmed.
  execs: Record<string, number>;
  consented: Record<string, number>;
  wrote: string[];
  gone: string[];
  erased: boolean;
  // Ghost: the data line and pairing the user deleted the conversation on; kept when the computer visits another line.
  erasedOn: { epoch: number; pairing: number } | null;
  // Ghost: the inputs the last snapshot this computer installed showed taken by the other computer.
  away: string[];
  // Ghost: every message in the message file of a conversation this computer wrote, on its present data line.
  own: string[];
  // Ghost: the inputs the user took back as text after their attachments could no longer be fetched.
  cutOff: string[];
}

export interface Envelope {
  from: DeviceId;
  epoch: number;
  // The pairing whose credentials the request carries.
  pairing: number;
  session: number;
  opId: string;
  body: Request;
}

export interface Reply {
  to: DeviceId;
  epoch: number;
  session: number;
  opId: string;
  request: Request;
  answer: Answer;
}

/** What a copy has to hold once it has installed a snapshot or a package, read from the server by the invariants. */
export interface Truth {
  version: { seq: number; contentRevision: number } | null;
  packageVersion: number | null;
  ledger: string[];
  inputs: Array<{ messageId: string; state: InputState }>;
  given: Array<{ messageId: string; attachments: boolean; handoff: string }>;
  run: string | null;
  goal: boolean;
  // Inputs the other computer had taken when the snapshot was made.
  away: string[];
}

export type FrozenKind = 'op' | 'held' | 'returned' | 'consent' | 'copy' | 'serverInput' | 'serverConv';

export interface FrozenItem {
  id: string;
  kind: FrozenKind;
  device: DeviceId | null;
  targetId: string;
  messageId: string | null;
  handoff: string | null;
  frozenAtEpoch: number;
  frozenAtPairing: number;
  launchesAtFreeze: number;
  execsAtFreeze: number;
  ledgerAtFreeze: string[];
  opKind: OpKind | null;
  opEpoch: number | null;
  opPairing: number | null;
  opAsked: boolean;
  decision: string | null;
  revokedAfterDecision: boolean;
}

export interface World {
  server: Server;
  devices: Record<DeviceId, Device>;
  requests: Envelope[];
  replies: Reply[];
  // Ghost state read only by the invariants.
  stable: Record<string, string>;
  deletedEpoch: number | null;
  violations: string[];
  lastAnswer: Answer | null;
  // Ghost: every message written with attachments, every request a computer ever sent, what the snapshot
  // each computer is reading has to give it, and what each package made has to give, by `${device}:${move request}:${package version}`.
  attached: string[];
  history: Envelope[];
  truths: Record<DeviceId, Truth | null>;
  packages: Record<string, Truth>;
  // Ghost: every message the server answered a revoke of with `withdrawn` or `neverReceived`. The answer holds
  // across restores, so the record is kept outside the server's data.
  promised: string[];
  // Ghost: the goal waits for the user. Set when a stop is accepted while the goal is set, and when the message
  // that set the goal is withdrawn, handed over or ends unstarted; cleared by an accepted send, goal or continue.
  goalWaits: boolean;
  // Ghost: messages that wait for the user to send them on. `waitHeld`: held on a computer not to run by
  // themselves, released by the user's dispatch of the message or an accepted continue. `waitPaused`: queued
  // while the cloud conversation is paused, released by an accepted send, goal, continue or handoff to the cloud.
  waitHeld: string[];
  waitPaused: string[];
  // Ghost (I13): every item frozen by a data-line or pairing change, when it froze, and the user's decision since.
  frozen: FrozenItem[];
  totalExecs: Record<DeviceId, Record<string, number>>;
}

export type SyncKind = 'list' | 'read' | 'mirror' | 'reclaim';

export type Action =
  // user
  | { t: 'create'; d: DeviceId; attach?: boolean }
  | { t: 'followUp'; d: DeviceId; attach: boolean; large?: boolean }
  | { t: 'runHere'; d: DeviceId }
  | { t: 'returnOp'; d: DeviceId }
  // the user changes the attached files of a new task that has no answer yet and sends it again
  | { t: 'replaceTask'; d: DeviceId }
  | { t: 'returnInput'; d: DeviceId; messageId: string }
  | { t: 'deleteConversation'; d: DeviceId }
  | { t: 'toCloud'; d: DeviceId; folder: boolean }
  | { t: 'cancelToCloud'; d: DeviceId }
  | { t: 'moveBack'; d: DeviceId }
  | { t: 'cancelMove'; d: DeviceId }
  | { t: 'chooseFolder'; d: DeviceId }
  | { t: 'loseFolder'; d: DeviceId }
  | { t: 'stop'; d: DeviceId }
  | { t: 'heldToReturned'; d: DeviceId }
  | { t: 'sendReturned'; d: DeviceId }
  | { t: 'dropReturned'; d: DeviceId }
  | { t: 'moveOriginal'; d: DeviceId; messageId: string }
  | { t: 'retryUpload'; d: DeviceId }
  | { t: 'saveBackup'; d: DeviceId }
  | { t: 'backupWritten'; d: DeviceId }
  | { t: 'resolve'; d: DeviceId; opId: string; choice: string }
  | { t: 'resolveCopy'; d: DeviceId; choice: 'keepLocal' | 'useCloud' }
  | { t: 'dispatchHeld'; d: DeviceId }
  | { t: 'localStart'; d: DeviceId }
  | { t: 'localFinish'; d: DeviceId }
  | { t: 'localClose'; d: DeviceId }
  | { t: 'quit'; d: DeviceId }
  | { t: 'connect'; d: DeviceId; to: 'home' | 'away' | 'off' }
  // reads and syncs of a computer: the request is written and travels like every other
  | { t: 'list'; d: DeviceId }
  | { t: 'read'; d: DeviceId }
  | { t: 'mirror'; d: DeviceId }
  | { t: 'reclaim'; d: DeviceId }
  // the user takes a conversation whose writer is a computer no longer valid to this computer (design Q8)
  | { t: 'reclaimHere'; d: DeviceId }
  // driver and network
  | { t: 'drive'; d: DeviceId }
  | { t: 'driveUpload'; d: DeviceId }
  | { t: 'serve'; n: number }
  | { t: 'loseRequest'; n: number }
  | { t: 'reply'; n: number }
  // the answer arrives, its conclusion is saved, and the application closes before anything else is written
  | { t: 'replyQuit'; n: number }
  | { t: 'loseReply'; n: number }
  // a request of the past reaches the server once more
  | { t: 'replay'; n: number }
  // a request written straight to the server, with no record on the computer
  | { t: 'raw'; d: DeviceId; body: Request }
  | { t: 'event'; event: ServerEvent };
