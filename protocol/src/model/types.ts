// Executable model of the cloud conversation rules. Every value is plain JSON, so a state
// is copied and compared by its JSON text.

export type DeviceId = 'A' | 'B';
export const DEVICES: readonly DeviceId[] = ['A', 'B'];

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

export interface Input {
  messageId: string;
  source: InputSource;
  hidden: boolean;
  sender: DeviceId | null;
  sourceKind: SourceKind;
  sourceRequestId: string | null;
  position: number;
  state: InputState;
  holder: DeviceId | null;
  received: boolean;
  inLedger: boolean;
  hasBody: boolean;
  // How often a worker began this input from its original message on the current data line.
  freshStarts: number;
}

export interface Run {
  messageId: string;
  phase: 'queued' | 'slot' | 'running' | 'held';
}

// ---- Write permission ----

export type Writer =
  | { at: 'none' }
  | { at: 'device'; device: DeviceId; valid: boolean; fromBackup: boolean }
  | { at: 'cloud'; fromBackup: boolean }
  | { at: 'deleted' };

export type MoveEnd = 'completed' | 'cancelled' | 'superseded' | 'failed';

export interface Move {
  requestId: string;
  device: DeviceId;
  stage: 'preparing' | 'ready';
  packageVersion: number | null;
  manifest: string[];
  ledger: string[];
  readyAt: number | null;
}

export interface ClosedMove {
  device: DeviceId;
  requestId: string;
  end: MoveEnd;
  packageVersion: number | null;
  manifest: string[];
}

// ---- Commands ----

export type RevokeMode = 'ifNotCommitted' | 'always';

export type Command =
  | { kind: 'create'; requestId: string; messageId: string; digest: string }
  | { kind: 'send'; requestId: string; messageId: string; digest: string; attachments: boolean }
  | {
      kind: 'toCloud';
      requestId: string;
      locationRevision: number;
      packageDigest: string;
      queued: string[];
      ledger: string[];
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
  | { kind: 'stop'; requestId: string; seen: string | null }
  | { kind: 'delete'; requestId: string }
  | { kind: 'goalSet'; requestId: string; messageId: string }
  | { kind: 'pause'; requestId: string }
  | { kind: 'continue'; requestId: string }
  | { kind: 'reclaim'; requestId: string }
  | { kind: 'release'; requestId: string }
  | { kind: 'giveBack'; requestId: string; messageIds: string[] };

export type CommandKind = Command['kind'];

// Requests that append no command.
export type PlainRequest =
  | { kind: 'inputsReceived'; messageIds: string[] }
  | { kind: 'result'; requestId: string; messageId: string | null }
  | { kind: 'pending'; moveRequestId: string }
  | { kind: 'uploadBegin'; beginRequestId: string; messageId: string | null }
  | { kind: 'uploadRelease'; beginRequestId: string }
  | { kind: 'mirror'; ledger: string[] }
  | { kind: 'list' }
  | { kind: 'snapshot'; offset: number };

export type Request = Command | PlainRequest;

export interface Outcome {
  result: 'accepted' | 'refused';
  reason: string | null;
  // stop: the inputs handed to the caller
  inputs: string[];
  stopped: boolean | null;
  deletion: 'deleted' | 'alreadyDeleted' | 'notHeld' | 'refused' | null;
  revoke: 'neverReceived' | 'withdrawn' | 'committed' | null;
  conversation: 'none' | 'removed' | 'kept' | null;
  target: 'neverReceived' | 'accepted' | 'refused' | null;
  move: MoveEnd | 'preparing' | 'ready' | 'refused' | 'none' | null;
  place: 'taken' | 'released' | 'elsewhere' | null;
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
  holder: DeviceId | null;
  received: boolean;
  content: boolean;
  runLive: boolean;
}

export interface Snapshot {
  version: { seq: number; contentRevision: number };
  now: Now;
  ledger: string[];
  toolRevision: number;
  stream: number;
  inputs: SnapshotInput[];
  chunks: number;
  // Ghost fields read only by the invariants.
  consistent: boolean;
  complete: boolean;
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
      move: MoveEnd | 'preparing' | 'ready' | 'refused' | 'none';
      now: Now;
    }
  | {
      type: 'pending';
      stage: MoveEnd | 'preparing' | 'ready' | 'refused' | 'none';
      packageVersion: number | null;
      manifest: string[];
      ledger: string[];
    }
  | { type: 'upload'; result: 'ok' | 'alreadyHandled' | 'released' | 'taken' }
  | { type: 'ack'; accepted: boolean }
  | { type: 'list'; exists: boolean; now: Now }
  | { type: 'chunk'; snapshot: Snapshot; last: boolean };

export interface Recorded {
  device: DeviceId;
  requestId: string;
  kind: CommandKind;
  digest: string;
  outcome: Outcome;
  messageId: string | null;
  seq: number;
}

export interface RevokedInput {
  device: DeviceId;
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
  requests: Recorded[];
  tombstones: Array<{ device: DeviceId; requestId: string }>;
  revokedInputs: RevokedInput[];
  closedMoves: ClosedMove[];
  goal: 'none' | 'set';
  paused: boolean;
  // Files a worker writes: the message file, tool results and the streaming snapshot.
  ledger: string[];
  toolRevision: number;
  stream: number;
  // The input whose worker has registered a write that is not committed yet.
  writing: string | null;
}

export interface Upload {
  beginRequestId: string;
  device: DeviceId;
  messageId: string | null;
  used: boolean;
  at: number;
}

export interface Revocation {
  device: DeviceId;
  messageId: string;
  sourceKind: SourceKind;
  sourceRequestId: string;
  mode: RevokeMode;
}

export interface Server {
  epoch: number;
  up: boolean;
  clock: number;
  paired: Record<DeviceId, boolean>;
  conv: Conversation;
  uploads: Upload[];
  releasedUploads: Array<{ device: DeviceId; beginRequestId: string }>;
  revocations: Revocation[];
  snapshots: Record<DeviceId, Snapshot | null>;
  backup: { conv: Conversation; uploads: Upload[] } | null;
  // A file in a cloud folder that belongs to another conversation. No rule may touch it.
  sharedFolderOtherFiles: number;
}

export type ServerEvent =
  | { type: 'takeSlot' }
  | { type: 'prepFail' }
  | { type: 'prepAbort' }
  | { type: 'grant' }
  | { type: 'writeBegin' }
  | { type: 'writeCommit' }
  | { type: 'runEnd' }
  | { type: 'goalNext' }
  | { type: 'moveReady' }
  | { type: 'moveFail' }
  | { type: 'advance'; by: number }
  | { type: 'restart' }
  | { type: 'backup' }
  | { type: 'restore' }
  | { type: 'removeDevice'; device: DeviceId };

// ---- Desktop operation records ----

export type OpKind =
  | 'createTask'
  | 'followUp'
  | 'toCloud'
  | 'toDevice'
  | 'stopTask'
  | 'revoke'
  | 'deleteConversation'
  | 'giveBack'
  | 'releaseUpload'
  | 'localRun';

export type Then = 'runHere' | 'return' | 'dropLocal' | 'none';

export type OpState =
  | 'prepared'
  | 'uploaded'
  | 'asked'
  | 'refused'
  | 'notRun'
  | 'requested'
  | 'receiving'
  | 'received'
  | 'completing'
  | 'acking'
  | 'permit'
  | 'running';

export interface Package {
  digest: string;
  queued: string[];
  ledger: string[];
  locationRevision: number;
  wasLinked: boolean;
}

export interface Op {
  id: string;
  kind: OpKind;
  epoch: number;
  requestId: string;
  messageId: string | null;
  state: OpState;
  asked: boolean;
  published: boolean;
  closed: boolean;
  // revoke
  targetOp: string | null;
  targetKind: 'input' | 'toCloud' | 'toDevice' | null;
  targetRequestId: string | null;
  sourceKind: SourceKind | null;
  mode: RevokeMode | null;
  then: Then | null;
  queryOnly: boolean;
  // followUp, toCloud
  attach: boolean;
  folder: boolean;
  beginRequestId: string | null;
  pkg: Package | null;
  // toDevice
  completeRequestId: string | null;
  packageVersion: number | null;
  manifest: string[];
  pkgLedger: string[];
  // stopTask, giveBack
  seen: string | null;
  ids: string[];
  // what the user chose while the record was off its data line
  resolved: string | null;
}

export interface Held {
  messageId: string;
  state: 'held' | 'dispatching' | 'returning';
  auto: boolean;
  registered: boolean;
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

export interface LocalMessage {
  messageId: string;
  mark: MessageMark;
  attachments: boolean;
}

export interface Copy {
  linked: boolean;
  // The copy goes on as a conversation of this computer alone, under an id of its own.
  detached: boolean;
  // The data line on which the server last confirmed what `writable` says.
  epoch: number | null;
  writable: boolean;
  writableOn: boolean;
  version: { seq: number; contentRevision: number } | null;
  locationRevision: number;
  ledger: string[];
  inputs: SnapshotInput[];
  installedPackage: number | null;
}

export interface Device {
  id: DeviceId;
  conn: 'home' | 'away' | 'off';
  epoch: number | null;
  syncedEpoch: number | null;
  counter: number;
  ops: Op[];
  held: Held[];
  returned: Returned[];
  messages: LocalMessage[];
  copy: Copy | null;
  reading: { snapshot: Snapshot; received: number } | null;
  listed: { exists: boolean; now: Now } | null;
  knownDeleted: boolean;
  // Attachment copies kept for messages that can still be returned, and originals the user moved.
  attachmentCopies: string[];
  movedOriginals: string[];
  // Ghost: how often this computer began executing each message, how often with the user's
  // consent to a possible repeat, and every input this computer has stored as held.
  execs: Record<string, number>;
  consented: Record<string, number>;
  took: string[];
}

export interface Envelope {
  from: DeviceId;
  epoch: number;
  opId: string;
  body: Request;
}

export interface Reply {
  to: DeviceId;
  epoch: number;
  opId: string;
  request: Request;
  answer: Answer;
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
}

export type Action =
  // user
  | { t: 'create'; d: DeviceId }
  | { t: 'followUp'; d: DeviceId; attach: boolean }
  | { t: 'runHere'; d: DeviceId }
  | { t: 'returnOp'; d: DeviceId }
  | { t: 'returnInput'; d: DeviceId; messageId: string }
  | { t: 'deleteConversation'; d: DeviceId }
  | { t: 'toCloud'; d: DeviceId; folder: boolean }
  | { t: 'cancelToCloud'; d: DeviceId }
  | { t: 'moveBack'; d: DeviceId }
  | { t: 'cancelMove'; d: DeviceId }
  | { t: 'stop'; d: DeviceId }
  | { t: 'giveBack'; d: DeviceId }
  | { t: 'heldToReturned'; d: DeviceId }
  | { t: 'sendReturned'; d: DeviceId }
  | { t: 'dropReturned'; d: DeviceId }
  | { t: 'moveOriginal'; d: DeviceId; messageId: string }
  | { t: 'resolve'; d: DeviceId; opId: string; choice: string }
  | { t: 'dispatchHeld'; d: DeviceId }
  | { t: 'localStart'; d: DeviceId }
  | { t: 'localFinish'; d: DeviceId }
  | { t: 'quit'; d: DeviceId }
  | { t: 'connect'; d: DeviceId; to: 'home' | 'away' | 'off' }
  // synchronous reads and syncs of a computer
  | { t: 'list'; d: DeviceId }
  | { t: 'read'; d: DeviceId }
  | { t: 'mirror'; d: DeviceId }
  | { t: 'reclaim'; d: DeviceId }
  // driver and network
  | { t: 'drive'; d: DeviceId }
  | { t: 'driveUpload'; d: DeviceId }
  | { t: 'serve'; n: number }
  | { t: 'loseRequest'; n: number }
  | { t: 'reply'; n: number }
  | { t: 'loseReply'; n: number }
  // a request written straight to the server, used by the named cases
  | { t: 'raw'; d: DeviceId; body: Request }
  | { t: 'event'; event: ServerEvent };
