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
  | 'interrupted'
  | 'done'
  | 'offered'
  | 'handed'
  | 'withdrawn'
  | 'unstarted';

export type InputSource = 'user' | 'handoff' | 'goal';
export type SourceKind = 'create' | 'send' | 'rerun' | 'toCloud' | 'goalSet' | 'server';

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
  // An accepted `rerun` took the message out of the message file; the row keeps its identity.
  removed?: true;
  // The text and the attachment files of the message, as long as the server keeps them.
  hasBody: boolean;
  attachments: boolean;
  // Larger than one part of a snapshot can carry.
  large: boolean;
  // The computer that handed it to the cloud held it for the user to send on: it stays unstarted until a
  // user continues the conversation.
  waits: boolean;
  // Whether the input was unstarted before it was handed to a computer.
  wasUnstarted: boolean;
  // The committed writes of the input's run, and every launch of a worker for it on this data line.
  steps: number;
  launches: Launch[];
  requeuedAt: number;
  consentedLaunches: number;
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
  wasInterrupted?: boolean;
}

/** An input handed to a computer and not received yet, with its body, attachment flag and handover id. */
export interface HandedInput {
  messageId: string;
  content: boolean;
  attachments: boolean;
  handoff: string;
  wasInterrupted?: boolean;
}

export interface Move {
  requestId: string;
  device: Holder;
  stage: 'preparing' | 'ready';
  packageVersion: number | null;
  manifest: GivenInput[];
  // The inputs of the manifest that were unstarted or interrupted; a move that does not complete restores those states.
  unstarted: string[];
  interrupted: string[];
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
  | { kind: 'create'; requestId: string; conversationId?: string; messageId: string; digest: string; attachments: boolean }
  | { kind: 'send'; requestId: string; conversationId?: string; messageId: string; digest: string; attachments: boolean; large: boolean }
  // `version`: the conversation the user saw when choosing to run it again from `fromMessageId`.
  | {
      kind: 'rerun';
      requestId: string;
      conversationId?: string;
      fromMessageId: string;
      version: { seq: number; contentRevision: number };
      messageId: string;
      digest: string;
      attachments: boolean;
      // The files the removed turns changed go back to what they held before.
      restore?: boolean;
    }
  | { kind: 'resendInterrupted'; requestId: string; conversationId?: string; targetMessageId: string; messageId: string }
  | { kind: 'dropInterrupted'; requestId: string; conversationId?: string; messageId: string }
  | {
      kind: 'toCloud';
      requestId: string;
      conversationId?: string;
      locationRevision: number;
      packageDigest: string;
      queued: GivenInput[];
      ledger: string[];
      goal: boolean;
      beginRequestId: string | null;
    }
  | { kind: 'mirrorFirst'; requestId: string; conversationId?: string }
  | { kind: 'moveBackRequest'; requestId: string; conversationId?: string; locationRevision: number }
  | { kind: 'moveBackComplete'; requestId: string; conversationId?: string; moveRequestId: string; packageVersion: number }
  | {
      kind: 'revokeInput';
      requestId: string;
      conversationId?: string;
      messageId: string;
      sourceKind: SourceKind;
      sourceRequestId: string;
      mode: RevokeMode;
    }
  | { kind: 'revokeHandoff'; requestId: string; conversationId?: string; targetRequestId: string }
  | { kind: 'revokeMove'; requestId: string; conversationId?: string; targetRequestId: string }
  // `seen`: the run the copy showed when the user stopped it.
  | { kind: 'stop'; requestId: string; conversationId?: string; seen: string | null }
  | { kind: 'delete'; requestId: string; conversationId?: string }
  | { kind: 'goalSet'; requestId: string; conversationId?: string; messageId: string }
  | { kind: 'pause'; requestId: string; conversationId?: string }
  | { kind: 'continue'; requestId: string; conversationId?: string }
  | { kind: 'reclaim'; requestId: string; conversationId?: string; version?: { seq: number; contentRevision: number } | null }
  | { kind: 'release'; requestId: string; conversationId?: string };

export type CommandKind = Command['kind'];

// Requests that append no command.
export type PlainRequest =
  | { kind: 'inputsReceived'; conversationId?: string; handoff: string; messageIds: string[] }
  | { kind: 'attachmentsGet'; conversationId?: string; handoff: string; messageId: string }
  | { kind: 'result'; requestId: string; conversationId?: string; messageId: string | null }
  | { kind: 'pending'; conversationId?: string; moveRequestId: string }
  | { kind: 'uploadBegin'; beginRequestId: string; conversationId?: string; messageId: string | null }
  | { kind: 'uploadRelease'; beginRequestId: string; conversationId?: string }
  | { kind: 'backupSaved'; backupId: string }
  | { kind: 'filesRestored'; conversationId?: string; rerunRequestId: string }
  | { kind: 'mirror'; conversationId?: string; ledger: string[] }
  | { kind: 'list'; conversationId?: string }
  | { kind: 'snapshot'; conversationId?: string; offset: number };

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
  paused: boolean;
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
  waits: boolean;
  wasInterrupted?: boolean;
  removed?: true;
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
  goalMine?: boolean;
  chunks: number;
}

export interface PackageContent {
  packageVersion: number;
  handoff: string;
  manifest: GivenInput[];
  ledger: string[];
  inputs: SnapshotInput[];
  goal: boolean;
  goalMine?: boolean;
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
  | { type: 'ack'; accepted: boolean; contentRevision?: number }
  | { type: 'file'; found: boolean }
  | { type: 'list'; exists: boolean; now: Now; extra?: Record<string, { exists: boolean; now: Now }> }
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
  goalOwner: Holder | null;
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
  // A rerun that has registered the files it puts back, until its command is recorded; `ready` while it is carried out.
  restoring: { device: DeviceId; request: Extract<Command, { kind: 'rerun' }>; written: boolean; ready: boolean } | null;
  // The reruns whose files are back in the folder.
  restored: string[];
  // The accepted reruns whose computer has not told yet what it did with its own files.
  awaiting: Array<{ device: DeviceId; requestId: string }>;
}

export interface Upload {
  beginRequestId: string;
  device: Holder;
  // The conversation the upload belongs to: `this`, `other`, or a newly spawned cloud conversation id.
  conversation: string;
  messageId: string | null;
  refs: string[];
  used: boolean;
  at: number;
}

/** A file in the shared cloud folder, with the upload that put it there. */
export interface FolderFile {
  conversation: string;
  put: string;
}

export interface Revocation {
  device: Holder;
  conversationId?: string;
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
  spawned: Record<string, Conversation>;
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
  // Cloud conversations created from saved local copies under distinct conversation ids (§2.1.1).
  spawned: Record<string, Conversation>;
  uploads: Upload[];
  folder: FolderFile[];
  releasedUploads: Array<{ device: Holder; beginRequestId: string }>;
  revocations: Revocation[];
  receipts: Receipt[];
  snapshots: Record<DeviceId, Snapshot | null>;
  extraSnapshots: Record<string, Snapshot | null>;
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
  | { type: 'restoreWrite' }
  | { type: 'restoreCommit' }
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
  | 'resendInterrupted'
  | 'dropInterrupted'
  | 'toCloud'
  | 'toDevice'
  | 'stopTask'
  | 'revoke'
  | 'deleteConversation'
  | 'backupSaved'
  | 'releaseUpload'
  | 'restoreFiles'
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
  wasInterrupted?: boolean;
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
  conversationId: string;
  copyId: string | null;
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
  // revoke
  targetOp: string | null;
  targetKind: 'input' | 'toCloud' | 'toDevice' | null;
  targetRequestId: string | null;
  sourceKind: SourceKind | null;
  mode: RevokeMode | null;
  then: Then | null;
  // For releaseUpload: the record whose upload is being released.
  cause: string | null;
  // followUp: the message runs the conversation again from an earlier one. It waits, repeats and is taken back as
  // every later message is.
  // `same`: its words are those of the message it runs again, which stays in the conversation when this one does not run.
  rerun?: { fromMessageId: string; version: { seq: number; contentRevision: number }; restore?: boolean; same?: boolean };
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
  // What the user chose when running here while disconnected on the same data line.
  resolved: string | null;
  // Ghost: the data line of the copy the user acted on.
  basis: number | null;
  hadIncompleteAttachments?: boolean;
  savedDrafts?: Returned[];
  notRunIds?: string[];
}

export interface Returned {
  messageId: string;
  attachments: boolean;
  attachmentsComplete: boolean;
  mayHaveRun: boolean;
  // The cloud conversation where this draft may already have executed (§2.1.1); defaults to 'this' when omitted.
  sourceConversationId?: string;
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

export interface SavedCopy {
  id: string;
  ledger: string[];
  returned: Returned[];
  running: { messageId: string; attachments: boolean; state: 'permit' | 'running'; finalized: boolean; hadIncompleteAttachments?: boolean } | null;
  goalPaused: boolean;
  consumedOrigins?: string[];
}

export interface Copy {
  linked: boolean;
  // The copy goes on as a conversation of this computer alone, under an id of its own.
  detached: boolean;
  // The data line and the pairing under which the server last confirmed what this copy says.
  epoch: number | null;
  pairing: number;
  writable: boolean;
  version: { seq: number; contentRevision: number } | null;
  locationRevision: number;
  ledger: string[];
  inputs: SnapshotInput[];
  // The run the cloud conversation had when the copy was read, whether a goal is set, and whether the cloud queue is paused.
  run: string | null;
  goal: boolean;
  goalMine?: boolean;
  paused: boolean;
  installedPackage: number | null;
  // A first mirror of this copy has been sent: the server may hold the conversation without this computer having heard so.
  mirrorSent: boolean;
  // Messages this computer gave the cloud conversation, with the version at which the server accepted them, that
  // the copy keeps showing until it has read a version at least as new.
  sent: SentMessage[];
  companionCopyId?: string | null;
  companionBaseLedger?: string[];
  staleAfterLineChange?: boolean;
}

export interface ConversationSlot {
  copy: Copy | null;
  otherCopy: Copy | null;
  otherConversation: boolean;
  held: Held[];
  returned: Returned[];
  messages: LocalMessage[];
  reading: { snapshot: Snapshot; received: number } | null;
  listed: { exists: boolean; now: Now } | null;
  newest: { seq: number; contentRevision: number } | null;
  knownDeleted: boolean;
  erased: boolean;
  erasedOn: { epoch: number; pairing: number } | null;
  away: string[];
  own: string[];
  seenOrder: string[];
  execs: Record<string, number>;
  consented: Record<string, number>;
}

export interface SentMessage {
  messageId: string;
  at: number;
  label: 'message' | 'waiting';
  attachments?: boolean;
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
  messages: LocalMessage[];
  lastMessageId: string | null;
  // Independent local conversations saved when a data-line or pairing change met unfinished work (§2.1.1).
  copies: SavedCopy[];
  consumedDrafts: string[];
  copy: Copy | null;
  // Additional conversation slots keyed by conversation id (such as saved copies handed over to the cloud via toCloud).
  extra: Record<string, ConversationSlot>;
  seenOrder: string[];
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
  // sent on, local originals chosen on this computer, and originals the user moved.
  attachmentCopies: Array<{ messageId: string; epoch: number }>;
  localOriginals: string[];
  movedOriginals: string[];
  // Handovers whose inputs this computer has stored, as `<handoff>/<messageId>`.
  took: string[];
  // The reruns for which this computer put back the files of its own folder, each time it did.
  restoredHere: string[];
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

export type GuardKind =
  | 'serverInput'
  | 'serverLedger'
  | 'serverGoal'
  | 'desktopOp'
  | 'desktopConsent'
  | 'desktopCopyMsg'
  | 'desktopDraft'
  | 'desktopWritableGoal';

export interface LineGuard {
  id: string;
  kind: GuardKind;
  // Which computer saw the data-line change, or null for a server-side change, and the step counter of the change.
  atDevice: DeviceId | null;
  // When a guarded server input is handed to a computer, that computer continues holding the guard until the user acts on it.
  holderDevice: DeviceId | null;
  changeAt: number;
  serverEpoch: number;
  conversationId?: string;
  locationRevision: number | null;
  copyId: string | null;
  targetId: string;
  messageId: string | null;
  hadAttachments: boolean;
  launchesAtChange: number;
  execsAtChange: number;
  goalInputsAtChange: number;
  goalTurnsAtChange: number;
  acted: boolean;
}

export interface PreChangeContent {
  id: string;
  changeAt: number;
  serverEpoch: number;
  ownerDevice: DeviceId | null;
  messageId: string;
  kind: 'unfinishedInput' | 'writtenMessage' | 'copyMessage';
  attachments: boolean;
  inCloudBefore: boolean;
  deletedByUser: boolean;
}

export interface PreChangeOrder {
  id: string;
  changeAt: number;
  device: DeviceId | null;
  items: string[];
  ledgerCount: number;
}

export interface SavedCopySend {
  messageId: string;
  copyId: string;
  originMessageId: string;
}

export interface World {
  server: Server;
  devices: Record<DeviceId, Device>;
  requests: Envelope[];
  replies: Reply[];
  // Ghost state read only by the invariants.
  stable: Record<string, string>;
  deletedEpoch: number | null;
  deletedExtraEpochs: Record<string, number>;
  violations: string[];
  lastAnswer: Answer | null;
  // Ghost: every message written with attachments, every message ever committed to a server message file, every
  // request a computer ever sent, what the snapshot each computer is reading has to give it, and what each
  // package made has to give, by `${device}:${move request}:${package version}`.
  attached: string[];
  everInLedger: string[];
  // Ghost: every message an accepted `rerun` took out of a server message file.
  rerunRemoved: string[];
  history: Envelope[];
  truths: Record<DeviceId, Truth | null>;
  extraTruths: Record<DeviceId, Record<string, Truth | null>>;
  packages: Record<string, Truth>;
  // Ghost: every message the server answered a revoke of with `withdrawn` or `neverReceived`. The answer holds
  // across restores, so the record is kept outside the server's data.
  promised: string[];
  // Ghost: the goal waits for the user. Set when a stop is accepted while the goal is set, when a backup with an
  // active goal is restored, and when the message that set the goal is withdrawn, handed over or ends unstarted;
  // cleared by an accepted send, goal or continue.
  goalWaits: boolean;
  // Ghost: messages that wait for the user to send them on. `waitHeld`: held on a computer not to run by
  // themselves, released by the user's dispatch of the message or an accepted continue. `waitPaused`: queued
  // while the cloud conversation is paused, released by an accepted send, goal, continue or handoff to the cloud.
  waitHeld: string[];
  waitPaused: string[];
  // Ghost (I13, I14): items started before each data-line change, and unfinished inputs or written messages to
  // account for at rest after each data-line change.
  changeSeq: number;
  lineGuards: LineGuard[];
  preChange: PreChangeContent[];
  preChangeOrders: PreChangeOrder[];
  totalExecs: Record<DeviceId, Record<string, number>>;
  fromSavedCopy: SavedCopySend[];
  originals: Record<DeviceId, string[]>;
  deviceFiles: Record<DeviceId, string[]>;
}

export type SyncKind = 'list' | 'read' | 'mirror' | 'reclaim';

export type Action =
  // user
  | { t: 'create'; d: DeviceId; attach?: boolean }
  | { t: 'followUp'; d: DeviceId; attach: boolean; large?: boolean; conversationId?: string }
  // the user edits an earlier message, or asks for its reply again; `attach`: with the files of that message;
  // `restore`: and has the files changed since then put back
  | { t: 'rerun'; d: DeviceId; fromMessageId: string; attach: boolean; restore?: boolean; same?: boolean; conversationId?: string }
  | { t: 'runHere'; d: DeviceId; conversationId?: string }
  | { t: 'returnOp'; d: DeviceId; conversationId?: string }
  // the user changes the attached files of a new task that has no answer yet and sends it again
  | { t: 'replaceTask'; d: DeviceId }
  | { t: 'returnInput'; d: DeviceId; messageId: string; conversationId?: string }
  | { t: 'resendInterrupted'; d: DeviceId; messageId: string; conversationId?: string }
  | { t: 'dropInterrupted'; d: DeviceId; messageId: string; conversationId?: string }
  | { t: 'deleteConversation'; d: DeviceId; conversationId?: string }
  | { t: 'toCloud'; d: DeviceId; folder: boolean; conversationId?: string }
  | { t: 'cancelToCloud'; d: DeviceId; conversationId?: string }
  | { t: 'moveBack'; d: DeviceId; conversationId?: string }
  | { t: 'cancelMove'; d: DeviceId; conversationId?: string }
  | { t: 'chooseFolder'; d: DeviceId }
  | { t: 'loseFolder'; d: DeviceId }
  | { t: 'stop'; d: DeviceId; conversationId?: string }
  | { t: 'heldToReturned'; d: DeviceId; conversationId?: string }
  | { t: 'sendReturned'; d: DeviceId; to?: 'local'; conversationId?: string }
  | { t: 'dropReturned'; d: DeviceId; conversationId?: string }
  | { t: 'deleteCopy'; d: DeviceId; copyId?: string }
  | { t: 'moveOriginal'; d: DeviceId; messageId: string }
  | { t: 'retryUpload'; d: DeviceId }
  | { t: 'saveBackup'; d: DeviceId }
  | { t: 'backupWritten'; d: DeviceId }
  | { t: 'dispatchHeld'; d: DeviceId; conversationId?: string }
  | { t: 'localStart'; d: DeviceId }
  | { t: 'localFinish'; d: DeviceId }
  | { t: 'localClose'; d: DeviceId }
  | { t: 'quit'; d: DeviceId }
  | { t: 'connect'; d: DeviceId; to: 'home' | 'away' | 'off' }
  // reads and syncs of a computer: the request is written and travels like every other
  | { t: 'list'; d: DeviceId }
  | { t: 'read'; d: DeviceId; conversationId?: string }
  | { t: 'mirror'; d: DeviceId; conversationId?: string }
  | { t: 'reclaim'; d: DeviceId; conversationId?: string }
  // the user takes a conversation whose writer is a computer no longer valid to this computer (design Q8)
  | { t: 'reclaimHere'; d: DeviceId; conversationId?: string }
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
