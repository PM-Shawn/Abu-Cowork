// The shared form of the named cases: a sequence of protocol requests, answers and observations that the
// model, the real server with its database, and Electron main each run. A sequence names no structure of
// the model; what it checks is the view below, which every runner reads from its own state.
import type {
  Action,
  Answer,
  CommandKind,
  DeviceId,
  GivenInput,
  InputState,
  MessageMark,
  MoveEnd,
  OpKind,
  OpState,
  Returned,
  SavedCopy,
  ServerEvent,
  ShownLabel,
  SourceKind,
  SyncKind,
  Then,
  Writer,
} from './types.ts';

export type { Answer, DeviceId, OpKind, ServerEvent };

/**
 * One action of a user, of a computer's driver, of the network or of the server. Message and request ids
 * that a step learnt earlier are written as labels (`$name`); the runner puts in the ids it bound to them.
 */
export type Act = Action;

/** What the server and the computers hold before the first step. */
export type Start =
  | { conversation: 'none' }
  // A conversation of A alone, with these messages waiting to run on A; those in `attached` carry attachment files.
  | { conversation: 'localOnA'; held: string[]; attached?: string[] };

export type Step =
  | { do: Act }
  // The computer sends its next request and the server decides it; the answer arrives, is lost, or stays on its way.
  | { exchange: DeviceId; answer: 'arrives' | 'lost' | 'inFlight' }
  // The same for the computer's next upload release or backup report.
  | { upload: DeviceId }
  // One read or sync as a whole exchange; nothing happens when the computer has nothing to ask.
  | { sync: DeviceId; kind: SyncKind }
  // The computer lists the conversation and reads it to the end.
  | { look: DeviceId }
  // One more exchange while the computer still has an open record of this kind.
  | { exchangeIfOpen: DeviceId; op: OpKind }
  // A label for the value the view shows at the path, from now on.
  | { bind: string; at: string }
  | { expect: Expectation }
  // Steps taken from the current state; the sequence goes on from the state before them.
  | { branch: Step[] }
  // The service and both connections come back and everything pending happens; I7 and I10 hold at rest.
  | { settle: true };

export type Expectation =
  // The view matches the given parts.
  | { view: DeepPartial<WorldView> }
  | { notView: DeepPartial<WorldView> }
  // The value at the path is exactly this.
  | { at: string; equals: unknown }
  | { unavailable: Act }
  // Keeps the current view under a name, for comparisons later.
  | { save: string }
  | { compare: string; at: string; savedAt?: string; is: 'greater' | 'same' | 'different' };

export interface Sequence {
  group: string;
  name: string;
  start: Start;
  steps: Step[];
}

export type DeepPartial<T> = T extends Array<infer U> ? Array<DeepPartial<U>> : T extends object ? { [K in keyof T]?: DeepPartial<T[K]> } : T;

// ---- The view: what a runner reads after a step ----

export interface InputView {
  state: InputState;
  holder: string | null;
  handoff: string | null;
  received: boolean;
  hasBody: boolean;
  attachments: boolean;
  waits: boolean;
  sourceKind: SourceKind;
  // Every launch of a worker for the input on this data line, and how many began from the original message.
  launches: Array<'new' | 'resume'>;
  freshStarts: number;
}

export interface ServerView {
  writer: Writer;
  seq: number;
  contentRevision: number;
  locationRevision: number;
  inputs: Record<string, InputView>;
  // The input ids in queue order, and the input the server took in last.
  inputOrder: string[];
  lastInput: string | null;
  run: { messageId: string; phase: 'queued' | 'slot' | 'running' | 'held' } | null;
  move: { device: string; stage: 'preparing' | 'ready'; packageVersion: number | null; manifest: GivenInput[]; ledger: string[] } | null;
  closedMoves: Array<{ device: string; end: MoveEnd; packageVersion: number | null }>;
  // The messages the verified message file holds.
  ledger: string[];
  goal: 'none' | 'set' | 'met';
  goalTurns: number;
  paused: boolean;
  // Cloud conversations created from saved local copies, keyed by their conversation id, and their ledgers in creation order.
  spawned: Record<
    string,
    {
      writer: Writer;
      ledger: string[];
      inputs: Record<string, InputView>;
      inputOrder: string[];
      run: { messageId: string; phase: 'queued' | 'slot' | 'running' | 'held' } | null;
      goal: 'none' | 'set' | 'met';
      paused: boolean;
    }
  >;
  spawnedLedgers: string[][];
  // The kinds of the commands the server recorded, in order.
  commands: CommandKind[];
  uploads: Array<{ conversation: string; messageId: string | null; used: boolean }>;
  // The files of another conversation in the shared cloud folder, by the upload that put each there.
  otherFiles: string[];
  // The input whose registered write is not committed yet.
  writing: string | null;
  // A rerun that is putting files back, the reruns whose files are back, and the computers that have
  // not told yet what they did with their own files.
  restoring: { written: boolean } | null;
  restored: string[];
  awaiting: DeviceId[];
  // The computers whose snapshot read the server still keeps.
  snapshotsKept: DeviceId[];
}

export interface OpView {
  kind: OpKind;
  state: OpState;
  closed: boolean;
  asked: boolean;
  then: Then | null;
  requestId: string;
  beginRequestId: string | null;
  seen: string | null;
  uploaded: boolean;
  // toDevice: the package the record received.
  packageVersion: number | null;
  manifest: GivenInput[] | null;
  // toCloud: the package the record made.
  pkg: { digest: string; rows: string[] } | null;
}

export interface DeviceView {
  // The first open record of each kind, and the first record of each kind, open or closed.
  open: Partial<Record<OpKind, OpView>>;
  first: Partial<Record<OpKind, OpView>>;
  openList: Array<{ kind: OpKind; then: Then | null }>;
  allClosed: boolean;
  held: Array<{ messageId: string; state: 'held' | 'dispatching'; auto: boolean; acknowledged: boolean; attachments: boolean; files: boolean; handoff: string | null }>;
  returned: Returned[];
  messages: Array<{ messageId: string; mark: MessageMark }>;
  lastMessage: string | null;
  copies: SavedCopy[];
  // The conversation as the computer shows it, in order, and whether the sidebar lists it.
  shown: Array<{ messageId: string; label: ShownLabel }>;
  otherShown: Array<{ messageId: string; label: ShownLabel }>;
  inSidebar: boolean;
  copy: {
    linked: boolean;
    detached: boolean;
    writable: boolean;
    version: { seq: number; contentRevision: number } | null;
    ledger: string[];
    inputs: Array<{ messageId: string; state: InputState; content: boolean; sourceKind: SourceKind | null }>;
    run: string | null;
    goal: boolean;
    paused: boolean;
    installedPackage: number | null;
  } | null;
  reading: { received: number; chunks: number; version: { seq: number; contentRevision: number } } | null;
  listed: { exists: boolean; contentRevision: number } | null;
  knownDeleted: boolean;
  // How often the computer began executing each message.
  execs: Record<string, number>;
  attachmentCopies: string[];
  notices: string[];
  // How many reruns the computer put back its own files for.
  restoredHere: number;
  // The sidebar lists the cloud conversation beside this computer's copy, which is not linked to it.
  otherConversation: boolean;
  // Additional cloud conversations (such as saved local copies handed over to the cloud), keyed by conversation id.
  extra: Record<
    string,
    {
      shown: Array<{ messageId: string; label: ShownLabel }>;
      copy: DeviceView['copy'];
      returned: Returned[];
      held: DeviceView['held'];
    }
  >;
}

export interface WorldView {
  // The answer to the request the server decided last.
  answer: Answer | null;
  // The requests and answers on their way, oldest first.
  network: { requests: Array<{ from: DeviceId; kind: string }>; replies: Array<{ to: DeviceId; kind: string }> };
  server: ServerView;
  A: DeviceView;
  B: DeviceView;
  // How often each message began to run from its original message, on the server and on both computers.
  starts: Record<string, number>;
}

/** The value at a dotted path of a view; a path through a missing value is an error of the sequence. */
export function valueAt(view: unknown, path: string): unknown {
  let value = view;
  let walked = '';
  for (const part of path.split('.')) {
    if (value === null || typeof value !== 'object') throw new Error(`the view has no ${path}: ${walked || 'the view'} is ${JSON.stringify(value)}`);
    value = (value as Record<string, unknown>)[part];
    walked = walked ? `${walked}.${part}` : part;
  }
  return value;
}
