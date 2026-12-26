import { DAY, WEEK } from './types.ts';
import type {
  Answer,
  Command,
  Conversation,
  DeviceId,
  ErrorCode,
  GivenInput,
  HandedInput,
  Holder,
  Input,
  InputSource,
  InputState,
  MoveEnd,
  MoveStage,
  Now,
  Outcome,
  PackageContent,
  PlainRequest,
  Request,
  Saved,
  Server,
  ServerEvent,
  Snapshot,
  SnapshotInput,
  SourceKind,
  Upload,
} from './types.ts';

/** A deep copy of plain data: objects, arrays, strings, numbers, booleans and null. A field holding undefined is left out, as JSON does. */
export function clone<T>(value: T): T {
  return copyValue(value) as T;
}

function copyValue(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value;
  if (Array.isArray(value)) {
    const out = new Array<unknown>(value.length);
    for (let i = 0; i < value.length; i += 1) out[i] = copyValue(value[i]);
    return out;
  }
  const out: Record<string, unknown> = {};
  const from = value as Record<string, unknown>;
  const keys = Object.keys(from);
  for (let i = 0; i < keys.length; i += 1) {
    const v = from[keys[i]];
    if (v !== undefined) out[keys[i]] = copyValue(v);
  }
  return out;
}

export const UPLOAD_LIMIT = 2;

export function emptyConversation(): Conversation {
  return {
    seq: 0,
    contentRevision: 0,
    locationRevision: 0,
    writer: { at: 'none' },
    move: null,
    foreignSeq: null,
    inputs: [],
    nextPosition: 1,
    run: null,
    nextRun: 1,
    requests: [],
    tombstones: [],
    revokedInputs: [],
    closedMoves: [],
    goal: 'none',
    goalOwner: null,
    goalTurns: 0,
    paused: false,
    ledger: [],
    toolRevision: 0,
    stream: 0,
    disk: [],
    writing: null,
    written: false,
    restoring: null,
    restored: [],
    awaiting: [],
  };
}

export function emptyServer(): Server {
  return {
    epoch: 1,
    up: true,
    full: false,
    clock: 0,
    paired: { A: true, B: true },
    pairing: { A: 1, B: 1 },
    conv: emptyConversation(),
    spawned: {},
    uploads: [],
    // The cloud folder is shared with another conversation, which has a file of its own in it.
    folder: [{ conversation: 'other', put: 'other0' }],
    releasedUploads: [],
    revocations: [],
    receipts: [],
    snapshots: { A: null, B: null },
    extraSnapshots: {},
    backup: null,
    beforeRestore: null,
  };
}

const BLANK: Outcome = {
  result: 'accepted',
  reason: null,
  stopped: null,
  deletion: null,
  revoke: null,
  conversation: null,
  target: null,
  move: null,
  place: null,
  handed: null,
};

function outcome(part: Partial<Outcome>): Outcome {
  return { ...BLANK, ...part };
}

export function nowFor(c: Conversation, device: DeviceId): Now {
  const w = c.writer;
  let writer: Now['writer'] = 'none';
  let fromBackup = false;
  if (w.at === 'cloud') {
    writer = 'cloud';
    fromBackup = w.fromBackup;
  } else if (w.at === 'device') {
    if (w.valid) writer = w.device === device ? 'caller' : 'other';
    else writer = w.device === device ? 'callerStale' : 'stale';
    fromBackup = w.fromBackup;
  }
  return {
    seq: c.seq,
    contentRevision: c.contentRevision,
    locationRevision: c.locationRevision,
    writer,
    fromBackup,
    paused: c.paused,
    deleted: w.at === 'deleted',
  };
}

export function hasPermit(state: InputState): boolean {
  return state === 'started' || state === 'interrupted' || state === 'done' || state === 'handed';
}

function conversationIdOf(request: Request): string {
  return 'conversationId' in request && request.conversationId !== undefined ? request.conversationId : 'this';
}

function convFor(s: Server, convId: string, createIfMissing = false): Conversation {
  if (convId === 'this') return s.conv;
  let found = s.spawned[convId];
  if (!found && createIfMissing) {
    found = emptyConversation();
    s.spawned[convId] = found;
  }
  return found ?? emptyConversation();
}

function inputOf(c: Conversation, messageId: string | null): Input | null {
  if (messageId === null) return null;
  return c.inputs.find((i) => i.messageId === messageId) ?? null;
}

function messageOf(request: Request): string | null {
  return 'messageId' in request ? request.messageId : null;
}

function digestOf(cmd: Command): string {
  // The request id and the upload instance are no part of the content.
  return JSON.stringify({ ...cmd, requestId: '', beginRequestId: '' });
}

function err(code: ErrorCode): Answer {
  return { type: 'error', code };
}

function ok(c: Conversation, device: DeviceId, result: Outcome, replayed: boolean, messageId: string | null): Answer {
  return {
    type: 'ok',
    replayed,
    outcome: result,
    now: nowFor(c, device),
    input: inputOf(c, messageId)?.state ?? null,
    packageVersion: c.move?.packageVersion ?? null,
  };
}

function addInput(
  c: Conversation,
  part: {
    messageId: string;
    source: InputSource;
    sender: DeviceId | null;
    sourceKind: SourceKind;
    sourceRequestId: string | null;
    state?: InputState;
    hidden?: boolean;
    attachments?: boolean;
    large?: boolean;
    waits?: boolean;
  },
): void {
  c.inputs.push({
    messageId: part.messageId,
    source: part.source,
    hidden: part.hidden ?? false,
    sender: part.sender,
    sourceKind: part.sourceKind,
    sourceRequestId: part.sourceRequestId,
    position: c.nextPosition,
    state: part.state ?? 'queued',
    holder: null,
    handoff: null,
    received: false,
    inLedger: false,
    hasBody: true,
    attachments: part.attachments ?? false,
    large: part.large ?? false,
    waits: part.waits ?? false,
    wasUnstarted: (part.state ?? 'queued') === 'unstarted',
    steps: 0,
    launches: [],
    requeuedAt: 0,
    consentedLaunches: 0,
  });
  c.nextPosition += 1;
}

function deliverable(i: Input): boolean {
  return (i.state === 'queued' || i.state === 'unstarted' || i.state === 'interrupted') && !i.hidden && (i.source === 'user' || i.source === 'handoff');
}

/** The one list of inputs a computer receives in the package manifest. */
export function deliverableInputs(c: Conversation): Input[] {
  return c.inputs.filter(deliverable).sort((a, b) => a.position - b.position);
}

function given(i: Input): GivenInput {
  return {
    messageId: i.messageId,
    attachments: i.attachments,
    skipped: false,
    ...(i.launches.length > 0 ? { wasInterrupted: true } : {}),
  };
}

/** An input the cloud did not run while it ran one sent after it. */
function skipped(c: Conversation, i: Input): boolean {
  return i.state === 'unstarted' && c.inputs.some((x) => x.position > i.position && (x.state === 'started' || x.state === 'done'));
}

/** One handover: the input belongs to the computer under an id no other handover has. */
function hand(i: Input, device: DeviceId, handoff: string, wasUnstarted = i.state === 'unstarted' || i.state === 'interrupted'): void {
  i.wasUnstarted = wasUnstarted;
  i.state = 'handed';
  i.holder = device;
  i.handoff = handoff;
  i.received = false;
}

/** The inputs handed to the computer and not received yet, in their order, carrying body and attachment flags. */
function handedTo(c: Conversation, device: Holder): HandedInput[] {
  return c.inputs
    .filter((i) => i.state === 'handed' && i.holder === device && !i.received && i.handoff !== null)
    .sort((a, b) => a.position - b.position)
    .map((i) => ({
      messageId: i.messageId,
      content: i.hasBody,
      attachments: i.attachments,
      handoff: i.handoff!,
      ...(i.launches.length > 0 ? { wasInterrupted: true } : {}),
    }));
}

/** The input comes back to the server at the end of the queue; one the user has to send on stays unstarted. */
function requeue(c: Conversation, i: Input, waits = false, authorizedByContinue = false): void {
  if (!waits && authorizedByContinue && i.launches.length > 0) {
    i.steps = 0;
    i.requeuedAt = i.launches.length;
    i.consentedLaunches += 1;
  }
  i.state = waits ? 'unstarted' : 'queued';
  i.waits = waits;
  i.wasUnstarted = waits;
  i.holder = null;
  i.handoff = null;
  i.received = false;
  i.hasBody = true;
  i.position = c.nextPosition;
  c.nextPosition += 1;
}

/**
 * Restoring or undoing a restore invalidates every device handover from the adopted backup: unreceived handed
 * inputs return to the paused server conversation waiting unstarted for a user decision (§2.1.1, §3.9).
 */
function returnUnreceivedOnAdopt(c: Conversation): boolean {
  if (c.writer.at === 'deleted') return false;
  const unreceived = c.inputs.filter((i) => i.state === 'handed' && !i.received);
  for (const i of unreceived) {
    i.state = 'unstarted';
    i.waits = true;
    i.wasUnstarted = true;
    i.holder = null;
    i.handoff = null;
    i.received = false;
    i.hasBody = true;
  }
  return unreceived.length > 0;
}

/**
 * Unreceived inputs handed to an unpaired computer return to the paused server conversation waiting unstarted for a
 * user decision (§2.1.1, §3.3).
 */
function returnUnreceivedOfRemoved(s: Server, c: Conversation): boolean {
  if (c.writer.at === 'deleted' || (c.writer.at === 'device' && c.writer.valid)) return false;
  const gone = c.inputs.filter((i) => i.state === 'handed' && !i.received && (i.holder === 'Z' || (i.holder !== null && !s.paired[i.holder])));
  for (const i of gone) {
    i.state = 'unstarted';
    i.waits = true;
    i.wasUnstarted = true;
    i.holder = null;
    i.handoff = null;
    i.received = false;
    i.hasBody = true;
  }
  if (gone.length > 0) c.paused = true;
  return gone.length > 0;
}

/** Marks every unexecuted input in `c` as waiting unstarted for a user decision after a data-line or device-removal pause. */
function holdUnexecutedForUser(c: Conversation): void {
  for (const i of c.inputs) {
    if (i.source === 'goal' && (i.state === 'queued' || i.state === 'preparing' || i.state === 'offered')) {
      i.state = 'withdrawn';
      i.hasBody = false;
      continue;
    }
    if (!i.hidden && (i.state === 'queued' || i.state === 'preparing' || i.state === 'offered' || i.state === 'unstarted')) {
      i.state = 'unstarted';
      i.waits = true;
      i.wasUnstarted = true;
    }
  }
}

function hasInterruptedInputs(c: Conversation): boolean {
  return c.inputs.some((i) => !i.hidden && i.state === 'interrupted');
}

function hasPendingPausedWork(c: Conversation): boolean {
  return (
    c.goal === 'set' ||
    c.run !== null ||
    c.inputs.some((i) => !i.hidden && (i.state === 'queued' || i.state === 'interrupted' || (i.state === 'unstarted' && i.waits)))
  );
}

export function canRunConv(s: Server, c: Conversation): boolean {
  return s.up && c.writer.at === 'cloud' && c.move === null && !c.paused;
}

export function canRun(s: Server): boolean {
  return canRunConv(s, s.conv);
}

export function startNextInputConv(s: Server, c: Conversation): void {
  if (!canRunConv(s, c) || c.run !== null) return;
  const next = c.inputs.filter((i) => i.state === 'queued').sort((a, b) => a.position - b.position)[0];
  if (!next) return;
  c.run = { runId: c.nextRun, messageId: next.messageId, phase: 'queued' };
  c.nextRun += 1;
}

/** The one scheduler: the queued input with the lowest position gets the conversation's run. */
export function startNextInput(s: Server): void {
  startNextInputConv(s, s.conv);
}

function serverAppend(c: Conversation): void {
  c.seq += 1;
  c.contentRevision += 1;
}

/** The message that set the goal will not run: the goal waits paused for the user, as after goals.pause. */
function pauseGoalWithout(c: Conversation, input: Input): void {
  if (input.sourceKind === 'goalSet' && c.goal === 'set') c.paused = true;
}

function dropRun(c: Conversation, messageId: string): void {
  if (c.run?.messageId === messageId) c.run = null;
}

// Ends the active run of an input that has no permit yet by returning the input to the queue;
// a started input with a committed write becomes done, while one without a result becomes interrupted.
function endActiveRun(c: Conversation): void {
  verifyWrite(c);
  const run = c.run;
  if (!run) return;
  const input = inputOf(c, run.messageId);
  if (input?.state === 'preparing') input.state = 'queued';
  else if (input?.state === 'started') {
    if (c.ledger.includes(input.messageId)) {
      input.state = 'done';
      input.hasBody = false;
      if (input.source === 'goal') {
        c.goalTurns += 1;
        c.goal = 'met';
      }
    } else {
      input.state = input.source === 'goal' ? 'withdrawn' : 'interrupted';
      if (input.state === 'withdrawn') input.hasBody = false;
    }
  }
  c.run = null;
}

/** The only way an unfinished move back ends without completing. */
export function closeMove(s: Server, end: Exclude<MoveEnd, 'completed'>, append = true, convId = 'this'): void {
  const c = convFor(s, convId);
  const move = c.move;
  if (!move) return;
  for (const i of c.inputs) {
    if (i.state === 'offered') {
      i.state = move.interrupted.includes(i.messageId)
        ? 'interrupted'
        : move.unstarted.includes(i.messageId)
          ? 'unstarted'
          : 'queued';
    }
  }
  if (c.run?.phase === 'held') c.run.phase = 'queued';
  c.closedMoves.push({ device: move.device, requestId: move.requestId, end, packageVersion: move.packageVersion, manifest: move.manifest });
  c.move = null;
  if (append) serverAppend(c);
}

/** Removes uploads together with the files they put into the cloud folder, and with nothing else. */
function removeUploads(s: Server, gone: (u: Upload) => boolean, convId = 'this'): void {
  const ids = s.uploads.filter((u) => u.conversation === convId && gone(u)).map((u) => u.beginRequestId);
  s.uploads = s.uploads.filter((u) => !(u.conversation === convId && ids.includes(u.beginRequestId)));
  s.folder = s.folder.filter((f) => !(f.conversation === convId && ids.includes(f.put)));
}

function addUploadRef(s: Server, targetId: string, newId: string, convId = 'this'): boolean {
  let matched = false;
  for (const u of s.uploads) {
    if (u.conversation !== convId) continue;
    if (!u.refs.includes(targetId) && u.messageId !== targetId) continue;
    matched = true;
    if (!u.refs.includes(targetId)) u.refs.push(targetId);
    if (!u.refs.includes(newId)) u.refs.push(newId);
  }
  return matched;
}

function releaseUploadRef(s: Server, c: Conversation, messageId: string, convId = 'this'): void {
  const dropIds: string[] = [];
  for (const u of s.uploads) {
    if (u.conversation !== convId) continue;
    const hadRef = u.refs.includes(messageId) || u.messageId === messageId;
    if (!hadRef) continue;
    u.refs = u.refs.filter((id) => id !== messageId);
    u.messageId = u.refs[0] ?? null;
    if (u.refs.length === 0 && !awaitingReceipt(c, messageId)) {
      dropIds.push(u.beginRequestId);
    }
  }
  if (dropIds.length > 0) {
    removeUploads(s, (u) => dropIds.includes(u.beginRequestId), convId);
  }
}

function deleteConversation(s: Server, convId = 'this'): void {
  const c = convFor(s, convId);
  verifyWrite(c);
  closeMove(s, 'superseded', true, convId);
  for (const i of c.inputs) {
    if (i.state === 'started') {
      i.state = 'done';
      i.hasBody = false;
    } else if (i.state === 'interrupted' || !hasPermit(i.state)) {
      i.state = 'withdrawn';
      i.hasBody = false;
    }
  }
  c.run = null;
  c.paused = false;
  c.awaiting = [];
  c.writer = { at: 'deleted' };
  // The attachments of an input handed to a computer stay until that computer has them.
  removeUploads(
    s,
    (u) => !u.refs.some((id) => awaitingReceipt(c, id)) && !awaitingReceipt(c, u.messageId),
    convId,
  );
}

function awaitingReceipt(c: Conversation, messageId: string | null): boolean {
  return messageId !== null && c.inputs.some((i) => i.messageId === messageId && i.state === 'handed' && !i.received);
}

function hasFiles(s: Server, messageId: string, convId = 'this'): boolean {
  return s.uploads.some((u) => u.conversation === convId && (u.refs.includes(messageId) || u.messageId === messageId));
}

function writerRefusal(c: Conversation): string {
  return c.writer.at === 'deleted' ? 'deleted' : 'notInCloud';
}

function hasOpenWork(c: Conversation): boolean {
  return c.move !== null || c.run !== null || c.inputs.some((i) => i.state === 'queued' || i.state === 'preparing' || i.state === 'offered');
}

function applyRevokeInput(s: Server, device: Holder, cmd: Extract<Command, { kind: 'revokeInput' }>, convId = 'this'): Outcome {
  const c = convFor(s, convId, true);
  verifyWrite(c);
  const earlier = c.revokedInputs.find((r) => r.device === device && r.messageId === cmd.messageId);
  if (earlier) return outcome({ revoke: earlier.revoke, conversation: earlier.conversation });
  const input = inputOf(c, cmd.messageId);
  if (input && (input.sender !== device || input.sourceRequestId !== cmd.sourceRequestId)) {
    return outcome({ result: 'refused', reason: 'notYours' });
  }
  const offeredInterrupted = Boolean(input?.state === 'offered' && c.move?.interrupted.includes(input.messageId));
  let revoke: 'neverReceived' | 'withdrawn' | 'committed';
  let appended = true;
  if (!input) {
    if (cmd.sourceKind === 'toCloud') return outcome({ revoke: 'neverReceived', conversation: 'none' });
    // A late original request and a late publication of its attachments are refused from now on.
    if (!c.requests.some((r) => r.device === device && r.requestId === cmd.sourceRequestId)) {
      c.tombstones.push({ device, requestId: cmd.sourceRequestId });
    }
    c.inputs.push({
      messageId: cmd.messageId,
      source: 'user',
      hidden: false,
      sender: device,
      sourceKind: cmd.sourceKind,
      sourceRequestId: cmd.sourceRequestId,
      position: c.nextPosition,
      state: 'withdrawn',
      holder: null,
      handoff: null,
      received: false,
      inLedger: false,
      hasBody: false,
      attachments: false,
      large: false,
      waits: false,
      wasUnstarted: false,
      steps: 0,
      launches: [],
      requeuedAt: 0,
      consentedLaunches: 0,
    });
    c.nextPosition += 1;
    revoke = 'neverReceived';
  } else if (cmd.mode === 'ifNotCommitted' && input.sourceKind === 'rerun' && input.state !== 'withdrawn') {
    // The messages this one replaced have left the conversation, so it stays there.
    revoke = 'committed';
    appended = false;
  } else if (
    !offeredInterrupted &&
    input.launches.length === 0 &&
    (input.state === 'queued' || input.state === 'preparing' || input.state === 'unstarted' || input.state === 'offered')
  ) {
    if (input.state === 'offered') closeMove(s, 'superseded', true, convId);
    dropRun(c, input.messageId);
    input.state = 'withdrawn';
    input.hasBody = false;
    revoke = 'withdrawn';
    pauseGoalWithout(c, input);
    if (!hasPendingPausedWork(c)) c.paused = false;
  } else if (input.state === 'withdrawn' && input.launches.length === 0) {
    input.hasBody = false;
    revoke = 'withdrawn';
  } else if (cmd.mode === 'ifNotCommitted') {
    revoke = 'committed';
    appended = false;
  } else {
    if (offeredInterrupted || input.state === 'offered') {
      closeMove(s, 'superseded', true, convId);
    }
    if (input.state === 'started' || input.state === 'queued' || input.state === 'preparing' || input.state === 'unstarted' || input.state === 'offered') {
      if (c.run?.phase === 'held' && c.run.messageId === input.messageId) closeMove(s, 'superseded', true, convId);
      dropRun(c, input.messageId);
      if (c.ledger.includes(input.messageId)) {
        input.state = 'done';
        input.hasBody = false;
      } else {
        input.state = input.source === 'goal' ? 'withdrawn' : 'interrupted';
        if (input.state === 'withdrawn') input.hasBody = false;
        else c.paused = true;
      }
    }
    revoke = 'committed';
  }
  if (!appended) return outcome({ revoke, conversation: c.writer.at === 'deleted' ? 'removed' : 'kept' });
  // A message that did not run releases its attachment reference; one that ran keeps it.
  if (revoke !== 'committed' && !c.ledger.includes(cmd.messageId)) {
    releaseUploadRef(s, c, cmd.messageId, convId);
  } else {
    removeUploads(s, (u) => !u.used && (u.messageId === cmd.messageId || u.refs.includes(cmd.messageId)), convId);
  }
  serverAppend(c);
  let conversation: 'none' | 'removed' | 'kept' = 'kept';
  if (c.writer.at === 'none') conversation = 'none';
  else if (c.writer.at === 'deleted') conversation = 'removed';
  else if (cmd.sourceKind === 'create' && c.writer.at === 'cloud' && c.foreignSeq === null) {
    deleteConversation(s, convId);
    conversation = 'removed';
  }
  c.revokedInputs.push({ device, messageId: cmd.messageId, revoke, conversation });
  if (!s.revocations.some((r) => r.device === device && (r.conversationId ?? 'this') === convId && r.messageId === cmd.messageId)) {
    s.revocations.push({
      device,
      ...(convId !== 'this' ? { conversationId: convId } : {}),
      messageId: cmd.messageId,
      sourceKind: cmd.sourceKind,
      sourceRequestId: cmd.sourceRequestId,
      mode: cmd.mode,
    });
  }
  return outcome({ revoke, conversation });
}

function applyCommand(s: Server, device: DeviceId, cmd: Command): Answer {
  if (!s.paired[device]) return err('notPaired');
  const convId = conversationIdOf(cmd);
  const c = convFor(
    s,
    convId,
    cmd.kind === 'create' ||
      cmd.kind === 'toCloud' ||
      cmd.kind === 'mirrorFirst' ||
      cmd.kind === 'revokeInput' ||
      cmd.kind === 'revokeHandoff' ||
      cmd.kind === 'revokeMove' ||
      cmd.kind === 'delete',
  );
  const messageId = messageOf(cmd);
  const digest = digestOf(cmd);
  // A command is answered from the record of its decision; the state of the conversation is read anew.
  const prior = c.requests.find((r) => r.device === device && r.requestId === cmd.requestId);
  if (prior) {
    if (prior.kind !== cmd.kind || prior.digest !== digest) return err('requestConflict');
    return ok(c, device, prior.outcome, true, messageId);
  }
  if (c.tombstones.some((t) => t.device === device && t.requestId === cmd.requestId)) return err('requestTerminated');
  // While files are put back, every command waits, the one that asked for it included.
  if (c.restoring !== null && !c.restoring.ready) return err('busy');

  // A write of a run the command ended is verified before the answer reads the conversation.
  const record = (result: Outcome, foreign: boolean): Answer => {
    serverAppend(c);
    c.requests.push({ device, requestId: cmd.requestId, kind: cmd.kind, digest, outcome: result, messageId, seq: c.seq });
    if (foreign && result.result === 'accepted' && c.foreignSeq === null) c.foreignSeq = c.seq;
    settleWrite(c);
    startNextInputConv(s, c);
    return ok(c, device, result, false, messageId);
  };
  const refuse = (reason: string): Answer => record(outcome({ result: 'refused', reason }), false);
  const plain = (result: Outcome): Answer => {
    settleWrite(c);
    startNextInputConv(s, c);
    return ok(c, device, result, false, messageId);
  };

  switch (cmd.kind) {
    case 'create': {
      if (c.writer.at === 'deleted') return refuse('deleted');
      if (c.writer.at !== 'none') return err('requestConflict');
      if (cmd.attachments) {
        const upload = s.uploads.find((u) => u.conversation === convId && (u.messageId === cmd.messageId || u.refs.includes(cmd.messageId)) && u.device === device && !u.used);
        if (!upload) return err('attachmentsGone');
        upload.used = true;
        if (!upload.refs.includes(cmd.messageId)) upload.refs.push(cmd.messageId);
      }
      c.writer = { at: 'cloud', fromBackup: false };
      addInput(c, { messageId: cmd.messageId, source: 'user', sender: device, sourceKind: 'create', sourceRequestId: cmd.requestId, attachments: cmd.attachments });
      return record(outcome({}), false);
    }
    case 'send': {
      if (c.writer.at !== 'cloud') return refuse(writerRefusal(c));
      if (c.move !== null || c.run !== null || (!c.paused && hasOpenWork(c))) return err('busy');
      if (cmd.attachments) {
        const upload = s.uploads.find((u) => u.conversation === convId && (u.messageId === cmd.messageId || u.refs.includes(cmd.messageId)) && u.device === device && !u.used);
        if (!upload) return err('attachmentsGone');
        upload.used = true;
        if (!upload.refs.includes(cmd.messageId)) upload.refs.push(cmd.messageId);
      }
      c.writer.fromBackup = false;
      if (!hasInterruptedInputs(c)) c.paused = false;
      addInput(c, { messageId: cmd.messageId, source: 'user', sender: device, sourceKind: 'send', sourceRequestId: cmd.requestId, attachments: cmd.attachments, large: cmd.large });
      return record(outcome({}), true);
    }
    case 'rerun': {
      if (c.writer.at !== 'cloud') return refuse(writerRefusal(c));
      const waiting = c.inputs.some((i) => !i.hidden && (i.state === 'unstarted' || i.state === 'interrupted'));
      if (hasOpenWork(c) || waiting || (c.goal === 'set' && !c.paused)) return refuse('busy');
      if (cmd.version.seq !== c.seq || cmd.version.contentRevision !== c.contentRevision) return refuse('changed');
      const from = c.ledger.indexOf(cmd.fromMessageId);
      if (from === -1 || inputOf(c, cmd.fromMessageId)?.hidden) return refuse('notShown');
      if (cmd.restore && c.restoring === null) {
        // Registered before the first file is written. `restoreCommit` carries the command out; until then nothing answers it.
        c.restoring = { device, request: cmd, written: false, ready: false };
        return err('busy');
      }
      c.restoring = null;
      // The new message has its files before the ones it replaces release theirs.
      if (cmd.attachments && !addUploadRef(s, cmd.fromMessageId, cmd.messageId, convId)) return err('attachmentsGone');
      // The folder came from the computer that asks, which puts back its own files next.
      if (cmd.restore) c.awaiting.push({ device, requestId: cmd.requestId });
      const removed = c.ledger.slice(from);
      c.ledger = c.ledger.slice(0, from);
      c.disk = [...c.ledger];
      for (const messageId of removed) {
        // A message the conversation brought from a computer has no row yet.
        if (!inputOf(c, messageId)) addInput(c, { messageId, source: 'user', sender: null, sourceKind: 'server', sourceRequestId: null, state: 'done' });
        const row = inputOf(c, messageId)!;
        row.removed = true;
        row.hasBody = false;
        releaseUploadRef(s, c, messageId, convId);
      }
      c.writer.fromBackup = false;
      c.paused = false;
      addInput(c, { messageId: cmd.messageId, source: 'user', sender: device, sourceKind: 'rerun', sourceRequestId: cmd.requestId, attachments: cmd.attachments });
      return record(outcome({}), true);
    }
    case 'resendInterrupted': {
      if (c.writer.at !== 'cloud') return refuse(writerRefusal(c));
      if (c.move !== null || c.run !== null || (!c.paused && hasOpenWork(c))) return err('busy');
      const target = inputOf(c, cmd.targetMessageId);
      if (!target || target.state !== 'interrupted' || !target.hasBody) return refuse('notInterrupted');
      if (target.attachments) {
        if (!addUploadRef(s, target.messageId, cmd.messageId, convId)) return err('attachmentsGone');
      }
      target.state = 'withdrawn';
      target.hasBody = false;
      if (target.attachments && !c.ledger.includes(target.messageId)) {
        releaseUploadRef(s, c, target.messageId, convId);
      }
      c.writer.fromBackup = false;
      if (!hasInterruptedInputs(c)) c.paused = false;
      addInput(c, {
        messageId: cmd.messageId,
        source: 'user',
        sender: device,
        sourceKind: 'send',
        sourceRequestId: cmd.requestId,
        attachments: target.attachments,
        large: target.large,
      });
      return record(outcome({}), true);
    }
    case 'dropInterrupted': {
      if (c.writer.at !== 'cloud') return refuse(writerRefusal(c));
      const target = inputOf(c, cmd.messageId);
      const canDropPrevInterrupted =
        target !== null &&
        target.launches.length > 0 &&
        (target.state === 'queued' || target.state === 'preparing' || target.state === 'offered' || target.state === 'unstarted');
      if (c.move !== null && !(canDropPrevInterrupted && target?.state === 'offered')) return err('busy');
      if (!target || (target.state !== 'interrupted' && !canDropPrevInterrupted)) {
        if (target?.state === 'withdrawn') return record(outcome({}), false);
        return refuse('notInterrupted');
      }
      if (target.state === 'offered') closeMove(s, 'superseded', true, convId);
      dropRun(c, target.messageId);
      target.state = 'withdrawn';
      target.hasBody = false;
      if (!c.ledger.includes(target.messageId)) {
        releaseUploadRef(s, c, target.messageId, convId);
      }
      c.writer.fromBackup = false;
      pauseGoalWithout(c, target);
      if (!hasPendingPausedWork(c)) c.paused = false;
      return record(outcome({}), true);
    }
    case 'toCloud': {
      const w = c.writer;
      const first = w.at === 'none' && cmd.locationRevision === 0;
      const holder = w.at === 'device' && w.device === device && w.valid && cmd.locationRevision === c.locationRevision;
      if (!first && !holder) return refuse(w.at === 'deleted' ? 'deleted' : 'place');
      if (cmd.beginRequestId !== null) {
        const upload = s.uploads.find((u) => u.conversation === convId && u.beginRequestId === cmd.beginRequestId && u.device === device && !u.used);
        if (!upload) return err('uploadGone');
        upload.used = true;
      }
      c.writer = { at: 'cloud', fromBackup: false };
      c.locationRevision += 1;
      c.paused = false;
      // The package brings the message file, the waiting inputs with their attachments, and the goal.
      c.ledger = [...cmd.ledger];
      c.disk = [...cmd.ledger];
      if (cmd.goal) {
        c.goal = 'set';
        c.goalOwner = device;
      }
      const queued = new Map(cmd.queued.map((q) => [q.messageId, q]));
      for (const i of c.inputs) {
        if (i.state !== 'handed' || i.holder !== device) continue;
        // The holder gives the permit back with the conversation, or has used it.
        const given = queued.get(i.messageId);
        if (given) {
          requeue(c, i, given.skipped);
          if (given.skipped) pauseGoalWithout(c, i);
        } else if (cmd.ledger.includes(i.messageId)) i.state = 'done';
        // The holder took the message out of the conversation; the user has it on that computer.
        else if (i.received) {
          i.state = 'withdrawn';
          i.hasBody = false;
          pauseGoalWithout(c, i);
        }
      }
      for (const q of cmd.queued) {
        // An input the computer held for the user to send on stays unstarted here, as it was there.
        if (!inputOf(c, q.messageId)) {
          addInput(c, { messageId: q.messageId, source: 'handoff', sender: device, sourceKind: 'toCloud', sourceRequestId: cmd.requestId, attachments: q.attachments, state: q.skipped ? 'unstarted' : 'queued', waits: q.skipped });
        }
        // The attachments of each input come with the package and are kept under the input's message id.
        if (q.attachments && !hasFiles(s, q.messageId, convId)) {
          s.uploads.push({
            beginRequestId: `${cmd.requestId}/${q.messageId}`,
            device,
            conversation: convId,
            messageId: q.messageId,
            refs: [q.messageId],
            used: true,
            at: s.clock,
          });
        }
      }
      return record(outcome({}), true);
    }
    case 'mirrorFirst': {
      const w = c.writer;
      if (w.at === 'none') {
        c.writer = { at: 'device', device, valid: true, fromBackup: false };
        return record(outcome({}), true);
      }
      if (w.at === 'device' && w.device === device && w.valid) return record(outcome({}), true);
      return refuse(w.at === 'deleted' ? 'deleted' : 'place');
    }
    case 'moveBackRequest': {
      if (c.writer.at !== 'cloud') return refuse(writerRefusal(c));
      if (c.move) return refuse('moving');
      if (cmd.locationRevision !== c.locationRevision) return refuse('stale');
      // A started run waits at its step boundary; a run without a permit goes back to the queue.
      const run = c.run;
      if (run) {
        const input = inputOf(c, run.messageId);
        if (input?.state === 'started') run.phase = 'held';
        else {
          if (input?.state === 'preparing') input.state = 'queued';
          c.run = null;
        }
      }
      c.move = {
        requestId: cmd.requestId,
        device,
        stage: 'preparing',
        packageVersion: null,
        manifest: [],
        unstarted: [],
        interrupted: [],
        ledger: [],
        inputs: [],
        goal: false,
        readyAt: null,
      };
      return record(outcome({ move: 'preparing' }), true);
    }
    case 'moveBackComplete': {
      const closed = c.closedMoves.find((m) => m.device === device && m.requestId === cmd.moveRequestId);
      if (closed) return plain(outcome({ move: closed.end }));
      const move = c.move;
      if (!move || move.device !== device || move.requestId !== cmd.moveRequestId) {
        const asked = c.requests.find((r) => r.device === device && r.requestId === cmd.moveRequestId);
        return plain(outcome({ result: 'refused', move: asked ? 'refused' : 'none' }));
      }
      if (move.stage !== 'ready') return plain(outcome({ result: 'refused', move: 'preparing' }));
      if (cmd.packageVersion !== move.packageVersion) return plain(outcome({ result: 'refused', move: 'ready' }));
      verifyWrite(c);
      const handoff = handoffOf(device, move.requestId);
      for (const i of c.inputs) {
        if (i.state === 'offered') {
          hand(i, device, handoff, move.unstarted.includes(i.messageId) || move.interrupted.includes(i.messageId));
        } else if (i.state === 'queued') {
          i.state = 'withdrawn';
          i.hasBody = false;
        } else if (i.state === 'started') {
          if (c.ledger.includes(i.messageId)) {
            i.state = 'done';
            i.hasBody = false;
          } else if (!i.hidden && i.source !== 'goal' && move.manifest.some((g) => g.messageId === i.messageId)) {
            hand(i, device, handoff, true);
          } else {
            i.state = 'withdrawn';
            i.hasBody = false;
          }
        }
      }
      c.run = null;
      c.writer = { at: 'device', device, valid: true, fromBackup: false };
      c.locationRevision += 1;
      c.paused = false;
      // The goal went to the computer with the package.
      if (c.goal === 'set') {
        c.goal = 'none';
        c.goalOwner = null;
      }
      c.closedMoves.push({ device, requestId: move.requestId, end: 'completed', packageVersion: move.packageVersion, manifest: move.manifest });
      c.move = null;
      return record(outcome({ move: 'completed' }), true);
    }
    case 'revokeInput':
      // Recorded like every command, so a late copy of the request repeats this answer.
      return record(applyRevokeInput(s, device, cmd, convId), false);
    case 'revokeHandoff': {
      const asked = c.requests.find((r) => r.device === device && r.requestId === cmd.targetRequestId);
      if (asked) return record(outcome({ target: asked.outcome.result }), false);
      if (!c.tombstones.some((t) => t.device === device && t.requestId === cmd.targetRequestId)) c.tombstones.push({ device, requestId: cmd.targetRequestId });
      return record(outcome({ target: 'neverReceived' }), false);
    }
    case 'revokeMove': {
      const closed = c.closedMoves.find((m) => m.device === device && m.requestId === cmd.targetRequestId);
      if (closed) return record(outcome({ move: closed.end }), false);
      if (c.move && c.move.device === device && c.move.requestId === cmd.targetRequestId) {
        closeMove(s, 'cancelled', true, convId);
        return record(outcome({ move: 'cancelled' }), false);
      }
      const asked = c.requests.find((r) => r.device === device && r.requestId === cmd.targetRequestId);
      if (asked) return record(outcome({ move: 'refused', reason: asked.outcome.reason }), false);
      if (!c.tombstones.some((t) => t.device === device && t.requestId === cmd.targetRequestId)) c.tombstones.push({ device, requestId: cmd.targetRequestId });
      return record(outcome({ move: 'cancelled' }), false);
    }
    case 'stop': {
      if (c.writer.at !== 'cloud') return refuse(writerRefusal(c));
      if (c.move) return err('busy');
      // Only the run the user saw is stopped: with another run, or none, the conversation stays as it is.
      const active = c.run?.messageId ?? null;
      if (cmd.seen !== active) return record(outcome({ stopped: false }), true);
      // A preparation without a permit ends first and returns to the server queue, which waits paused for any connected device.
      endActiveRun(c);
      for (const i of c.inputs) {
        if (i.source === 'goal' && i.state === 'queued') {
          i.state = 'withdrawn';
          i.hasBody = false;
        }
      }
      c.paused = hasPendingPausedWork(c);
      c.writer.fromBackup = false;
      return record(outcome({ stopped: active !== null }), true);
    }
    case 'delete': {
      const w = c.writer;
      if (w.at === 'deleted') return record(outcome({ deletion: 'alreadyDeleted' }), false);
      if (w.at === 'none') {
        c.writer = { at: 'deleted' };
        return record(outcome({ deletion: 'notHeld' }), false);
      }
      if (w.at === 'device' && !(w.device === device && w.valid)) {
        return record(outcome({ result: 'refused', reason: 'place', deletion: 'refused' }), false);
      }
      deleteConversation(s, convId);
      return record(outcome({ deletion: 'deleted' }), false);
    }
    case 'goalSet': {
      if (c.writer.at !== 'cloud') return refuse(writerRefusal(c));
      if (c.move || (c.paused && c.run !== null)) return err('busy');
      c.goal = 'set';
      c.goalOwner = device;
      c.goalTurns = 0;
      c.writer.fromBackup = false;
      if (!hasInterruptedInputs(c)) c.paused = false;
      addInput(c, { messageId: cmd.messageId, source: 'user', sender: device, sourceKind: 'goalSet', sourceRequestId: cmd.requestId });
      return record(outcome({}), true);
    }
    case 'pause': {
      if (c.writer.at !== 'cloud') return refuse(writerRefusal(c));
      if (c.move) return err('busy');
      if (c.paused) return record(outcome({}), true);
      // The queue waits until the user continues. What the goal queued by itself ends with the pause;
      // the goal queues its next turn once the user has continued.
      c.paused = true;
      c.writer.fromBackup = false;
      endActiveRun(c);
      for (const i of c.inputs) {
        if (i.source === 'goal' && i.state === 'queued') {
          i.state = 'withdrawn';
          i.hasBody = false;
        }
      }
      return record(outcome({}), true);
    }
    case 'continue': {
      if (c.writer.at !== 'cloud') return refuse(writerRefusal(c));
      if (c.move) return err('busy');
      c.paused = false;
      c.writer.fromBackup = false;
      // The user sends on what a computer handed over for its user to send on: it joins the end of the queue, in
      // the order it was sent.
      const waiting = c.inputs.filter((i) => i.state === 'unstarted' && i.waits).sort((a, b) => a.position - b.position);
      for (const i of waiting) requeue(c, i, false, true);
      return record(outcome({}), true);
    }
    case 'reclaim': {
      const w = c.writer;
      if (w.at === 'none' || w.at === 'deleted') return refuse(w.at);
      if (w.at === 'device' && w.valid) return record(outcome(w.device === device ? { place: 'taken', handed: handedTo(c, device) } : { place: 'elsewhere' }), false);
      if (w.at === 'cloud' && !w.fromBackup) return refuse('inCloud');
      if (cmd.version !== undefined && cmd.version !== null && (cmd.version.seq !== c.seq || cmd.version.contentRevision !== c.contentRevision)) {
        return err('busy');
      }
      // The position came from a restored backup or from a removed device.
      verifyWrite(c);
      closeMove(s, 'superseded', true, convId);
      const handoff = handoffOf(device, cmd.requestId);
      const handable = (i: Input): boolean =>
        !i.hidden &&
        (i.source === 'user' || i.source === 'handoff') &&
        (i.state === 'queued' || i.state === 'preparing' || i.state === 'unstarted' || i.state === 'interrupted');
      for (const i of c.inputs) {
        if (i.state === 'started') {
          if (c.ledger.includes(i.messageId)) {
            i.state = 'done';
            i.hasBody = false;
          } else if (!i.hidden && (i.source === 'user' || i.source === 'handoff')) {
            hand(i, device, handoff, true);
          } else {
            i.state = 'withdrawn';
            i.hasBody = false;
          }
        } else if (handable(i)) {
          hand(i, device, handoff, i.state === 'unstarted' || i.state === 'interrupted');
        } else if (!hasPermit(i.state)) {
          i.state = 'withdrawn';
          i.hasBody = false;
        }
      }
      c.run = null;
      c.writer = { at: 'device', device, valid: true, fromBackup: false };
      c.locationRevision += 1;
      c.paused = false;
      if (c.goal === 'set') {
        c.goal = 'none';
        c.goalOwner = null;
      }
      return record(outcome({ place: 'taken', handed: handedTo(c, device) }), false);
    }
    case 'release': {
      const w = c.writer;
      if (w.at === 'device' && !w.valid && w.fromBackup && w.device === device) {
        c.writer = { at: 'cloud', fromBackup: true };
        c.locationRevision += 1;
        return record(outcome({ place: 'released' }), false);
      }
      return record(outcome({ place: 'elsewhere' }), false);
    }
  }
}

function handoffOf(device: Holder, requestId: string): string {
  return `${device}:${requestId}`;
}

function moveStateFor(c: Conversation, device: DeviceId, requestId: string): MoveStage {
  const closed = c.closedMoves.find((m) => m.device === device && m.requestId === requestId);
  if (closed) return closed.end;
  if (c.move && c.move.device === device && c.move.requestId === requestId) return c.move.stage;
  const asked = c.requests.find((r) => r.device === device && r.requestId === requestId);
  if (asked && asked.outcome.result === 'refused') return 'refused';
  return 'none';
}

/** The inputs a copy shows beside the message file: everything accepted that the file does not hold yet, with bodyless markers for withdrawn and acknowledged handed rows. */
function shownInputs(c: Conversation, device: Holder): SnapshotInput[] {
  return c.inputs
    .filter((i) => !c.ledger.includes(i.messageId) && !i.hidden)
    .sort((a, b) => a.position - b.position)
    .map((i) => ({
      messageId: i.messageId,
      state: i.state,
      position: i.position,
      mine: i.sender === device,
      sourceKind: i.sender === device ? i.sourceKind : null,
      sourceRequestId: i.sender === device ? i.sourceRequestId : null,
      holder: i.holder,
      handoff: i.handoff,
      received: i.received,
      content: i.hasBody,
      attachments: i.attachments,
      large: i.large,
      waits: i.waits,
      ...(i.launches.length > 0 ? { wasInterrupted: true } : {}),
      ...(i.removed ? { removed: true as const } : {}),
    }));
}

/** One read of the files and of the input list, taken at one version. */
function buildSnapshot(s: Server, device: DeviceId, convId = 'this'): Snapshot {
  const c = convFor(s, convId);
  for (const i of c.inputs) {
    if (!c.ledger.includes(i.messageId)) continue;
    i.inLedger = true;
    // The start data stays until the run of the input has ended for good; interrupted inputs preserve body and attachments.
    if (c.run?.messageId !== i.messageId && i.state !== 'handed' && i.state !== 'interrupted') i.hasBody = false;
  }
  const inputs = shownInputs(c, device);
  return {
    version: { seq: c.seq, contentRevision: c.contentRevision },
    now: nowFor(c, device),
    ledger: [...c.ledger],
    toolRevision: c.toolRevision,
    stream: c.stream,
    inputs,
    run: c.run?.messageId ?? null,
    goal: c.goal === 'set',
    goalMine: c.goal === 'set' && c.goalOwner === device,
    // A message larger than one part travels in a part of its own.
    chunks: 1 + inputs.filter((i) => i.content && i.large).length,
  };
}

function packageContent(c: Conversation): PackageContent {
  const move = c.move!;
  return {
    packageVersion: move.packageVersion!,
    handoff: handoffOf(move.device, move.requestId),
    manifest: clone(move.manifest),
    ledger: [...move.ledger],
    inputs: clone(move.inputs),
    goal: move.goal,
    goalMine: move.goal,
  };
}

function receiptKey(request: PlainRequest): string | null {
  if (request.kind === 'uploadBegin' || request.kind === 'uploadRelease') return `${request.kind}:${request.beginRequestId}`;
  return null;
}

function applyPlain(s: Server, device: DeviceId, request: PlainRequest): Answer {
  if (!s.paired[device]) return err('notPaired');
  const convId = conversationIdOf(request);
  const c = convFor(s, convId, request.kind === 'uploadBegin');
  switch (request.kind) {
    case 'inputsReceived': {
      // Only the handover the request names is acknowledged; a late copy of an earlier one changes nothing.
      const named = c.inputs.filter((i) => request.messageIds.includes(i.messageId) && i.state === 'handed' && i.holder === device && i.handoff === request.handoff);
      if (named.length !== request.messageIds.length) return { type: 'ack', accepted: false };
      let changed = false;
      for (const i of named) {
        if (i.received) continue;
        i.received = true;
        i.hasBody = false;
        changed = true;
      }
      // What other copies show changes with the acknowledgement.
      if (changed) c.contentRevision += 1;
      // Acknowledge handover and release only these inputs' attachment references (design §2.1.1, §3.3).
      for (const m of request.messageIds) {
        if (!c.ledger.includes(m)) releaseUploadRef(s, c, m, convId);
      }
      return { type: 'ack', accepted: true, contentRevision: c.contentRevision };
    }
    case 'attachmentsGet': {
      const input = inputOf(c, request.messageId);
      if (!input || !input.hasBody) return { type: 'file', found: false };
      if (request.handoff === '') {
        const returnable =
          input.state === 'interrupted' ||
          ((input.state === 'queued' || input.state === 'preparing' || input.state === 'offered' || input.state === 'unstarted') &&
            input.sender === device);
        return { type: 'file', found: returnable && (!input.attachments || hasFiles(s, input.messageId, convId)) };
      }
      const found = input.state === 'handed' && input.holder === device && input.handoff === request.handoff;
      return { type: 'file', found: found && (!input.attachments || hasFiles(s, input.messageId, convId)) };
    }
    case 'result': {
      const asked = c.requests.find((r) => r.device === device && r.requestId === request.requestId);
      return {
        type: 'result',
        known: asked !== undefined,
        revoked: c.tombstones.some((t) => t.device === device && t.requestId === request.requestId),
        outcome: asked?.outcome ?? null,
        input: inputOf(c, request.messageId)?.state ?? null,
        move: moveStateFor(c, device, request.requestId),
        now: nowFor(c, device),
      };
    }
    case 'pending': {
      const stage = moveStateFor(c, device, request.moveRequestId);
      return { type: 'pending', stage, content: stage === 'ready' && c.move !== null ? packageContent(c) : null };
    }
    case 'uploadBegin': {
      if (s.releasedUploads.some((r) => r.device === device && r.beginRequestId === request.beginRequestId)) {
        return { type: 'upload', result: 'alreadyHandled' };
      }
      if (request.messageId !== null && inputOf(c, request.messageId)?.state === 'withdrawn') return err('requestTerminated');
      if (s.uploads.some((u) => u.device === device && u.beginRequestId === request.beginRequestId)) return { type: 'upload', result: 'ok' };
      if (s.full) return err('noSpace');
      if (s.uploads.filter((u) => u.device === device && !u.used).length >= UPLOAD_LIMIT) return err('tooManyUploads');
      s.uploads.push({
        beginRequestId: request.beginRequestId,
        device,
        conversation: convId,
        messageId: request.messageId,
        refs: request.messageId !== null ? [request.messageId] : [],
        used: false,
        at: s.clock,
      });
      s.folder.push({ conversation: convId, put: request.beginRequestId });
      return { type: 'upload', result: 'ok' };
    }
    case 'uploadRelease': {
      const upload = s.uploads.find((u) => u.conversation === convId && u.device === device && u.beginRequestId === request.beginRequestId);
      if (upload?.used) return { type: 'upload', result: 'taken' };
      if (!s.releasedUploads.some((r) => r.device === device && r.beginRequestId === request.beginRequestId)) {
        s.releasedUploads.push({ device, beginRequestId: request.beginRequestId });
      }
      removeUploads(s, (u) => u.device === device && u.beginRequestId === request.beginRequestId, convId);
      // The stored answers of this upload go with it, so a late begin finds the release.
      s.receipts = s.receipts.filter((r) => !(r.device === device && r.key === `uploadBegin:${request.beginRequestId}`));
      return { type: 'upload', result: 'released' };
    }
    case 'backupSaved':
      return { type: 'ack', accepted: true };
    case 'filesRestored':
      // Taken without effect when nothing waits for it.
      c.awaiting = c.awaiting.filter((a) => a.device !== device || a.requestId !== request.rerunRequestId);
      return { type: 'ack', accepted: true };
    case 'mirror': {
      const w = c.writer;
      if (w.at !== 'device' || w.device !== device || !w.valid) return { type: 'ack', accepted: false };
      if (JSON.stringify(c.ledger) !== JSON.stringify(request.ledger)) {
        c.ledger = [...request.ledger];
        c.disk = [...request.ledger];
        c.contentRevision += 1;
      }
      return { type: 'ack', accepted: true, contentRevision: c.contentRevision };
    }
    case 'list': {
      const exists = c.writer.at !== 'none' && c.writer.at !== 'deleted';
      if (convId !== 'this') {
        return { type: 'list', exists, now: nowFor(c, device) };
      }
      const extraKeys = Object.keys(s.spawned).sort();
      if (extraKeys.length === 0) {
        return { type: 'list', exists, now: nowFor(c, device) };
      }
      const extra: Record<string, { exists: boolean; now: Now }> = {};
      for (const k of extraKeys) {
        const sc = s.spawned[k];
        extra[k] = { exists: sc.writer.at !== 'none' && sc.writer.at !== 'deleted', now: nowFor(sc, device) };
      }
      return { type: 'list', exists, now: nowFor(c, device), extra };
    }
    case 'snapshot': {
      // A deleted conversation and an expired snapshot are told apart.
      if (c.writer.at === 'deleted' || c.writer.at === 'none') return err('deleted');
      const extraKey = `${device}:${convId}`;
      if (request.offset === 0) {
        if (c.writing) return err('busy');
        const built = buildSnapshot(s, device, convId);
        if (convId === 'this') s.snapshots[device] = built;
        else s.extraSnapshots[extraKey] = built;
      }
      const snapshot = convId === 'this' ? s.snapshots[device] : (s.extraSnapshots[extraKey] ?? null);
      if (!snapshot) return err('snapshotExpired');
      const last = request.offset + 1 >= snapshot.chunks;
      if (last) {
        if (convId === 'this') s.snapshots[device] = null;
        else delete s.extraSnapshots[extraKey];
      }
      return { type: 'chunk', snapshot, last };
    }
  }
}

const COMMAND_KINDS = new Set<string>([
  'create',
  'send',
  'rerun',
  'resendInterrupted',
  'dropInterrupted',
  'toCloud',
  'mirrorFirst',
  'moveBackRequest',
  'moveBackComplete',
  'revokeInput',
  'revokeHandoff',
  'revokeMove',
  'stop',
  'delete',
  'goalSet',
  'pause',
  'continue',
  'reclaim',
  'release',
]);

export function isCommand(request: Request): request is Command {
  return COMMAND_KINDS.has(request.kind);
}

/** Copies the live server state while sharing frozen backup archives (`forgetIdentity` clones them on write). */
function cloneServer(server: Server): Server {
  return {
    epoch: server.epoch,
    up: server.up,
    full: server.full,
    clock: server.clock,
    paired: { ...server.paired },
    pairing: { ...server.pairing },
    conv: clone(server.conv),
    spawned: Object.keys(server.spawned).length === 0 ? {} : clone(server.spawned),
    uploads: server.uploads.length === 0 ? [] : clone(server.uploads),
    folder: clone(server.folder),
    releasedUploads: server.releasedUploads.length === 0 ? [] : clone(server.releasedUploads),
    revocations: server.revocations.length === 0 ? [] : clone(server.revocations),
    receipts: server.receipts.length === 0 ? [] : clone(server.receipts),
    snapshots: server.snapshots.A === null && server.snapshots.B === null ? { A: null, B: null } : clone(server.snapshots),
    extraSnapshots: Object.keys(server.extraSnapshots).length === 0 ? {} : clone(server.extraSnapshots),
    backup: server.backup,
    beforeRestore: server.beforeRestore,
  };
}

/** Decides one request of a device. The given server is left as it is. */
export function decide(server: Server, device: DeviceId, request: Request): { server: Server; answer: Answer } {
  // A list only reads.
  if (request.kind === 'list') return { server, answer: applyPlain(server, device, request) };
  const next = cloneServer(server);
  if (isCommand(request)) {
    const answer = applyCommand(next, device, request);
    return { server: next, answer };
  }
  // A request outside the command sequence repeats its stored answer for a day.
  const key = receiptKey(request);
  const receipt = key === null ? undefined : next.receipts.find((r) => r.device === device && r.key === key && next.clock - r.at < DAY);
  if (receipt) return { server, answer: receipt.answer };
  const answer = applyPlain(next, device, request);
  if (key !== null && answer.type !== 'error' && next.paired[device]) {
    next.receipts = next.receipts.filter((r) => !(r.device === device && r.key === key));
    next.receipts.push({ device, key, answer, at: next.clock });
  }
  return { server: next, answer };
}

/** A request as a connection carries it: the data line and the service state are checked first. */
export function handle(server: Server, device: DeviceId, epoch: number, pairing: number, request: Request): { server: Server; answer: Answer } {
  if (epoch !== server.epoch) return { server, answer: err('dataEpochChanged') };
  if (!server.up) return { server, answer: err('maintenance') };
  // A request made with the credentials of an earlier pairing comes from an identity the server has forgotten.
  if (pairing !== server.pairing[device]) return { server, answer: err('notPaired') };
  return decide(server, device, request);
}

function allConversationEntries(s: Server): Array<[string, Conversation]> {
  return [['this', s.conv], ...Object.keys(s.spawned).sort().map((k): [string, Conversation] => [k, s.spawned[k]])];
}

function allConversations(s: Server): Conversation[] {
  return [s.conv, ...Object.keys(s.spawned).sort().map((k) => s.spawned[k])];
}

function workerTarget(s: Server, pred: (c: Conversation) => boolean): Conversation | null {
  return allConversations(s).find(pred) ?? null;
}

export function eventEnabled(s: Server, event: ServerEvent): boolean {
  switch (event.type) {
    case 'takeSlot':
      return workerTarget(s, (x) => canRunConv(s, x) && x.run?.phase === 'queued') !== null;
    case 'prepFail':
      return workerTarget(s, (x) => (canRunConv(s, x) && x.run?.phase === 'queued') || (s.up && x.run?.phase === 'slot')) !== null;
    case 'prepAbort':
      return workerTarget(s, (x) => s.up && x.run?.phase === 'slot') !== null;
    case 'grant':
      return workerTarget(s, (x) => s.up && x.run?.phase === 'slot') !== null;
    case 'writeBegin':
      return workerTarget(s, (x) => s.up && x.run?.phase === 'running' && x.writing === null) !== null;
    case 'writeFile':
      // A run held for a move back finishes the step it registered.
      return workerTarget(s, (x) => s.up && (x.run?.phase === 'running' || x.run?.phase === 'held') && x.run.messageId === x.writing && !x.written) !== null;
    case 'writeCommit':
      return workerTarget(s, (x) => s.up && x.writing !== null && x.written) !== null;
    case 'crash':
      return workerTarget(s, (x) => s.up && x.run?.phase === 'running') !== null;
    case 'restoreWrite':
      return workerTarget(s, (x) => s.up && x.restoring !== null && !x.restoring.written) !== null;
    case 'restoreCommit':
      return workerTarget(s, (x) => s.up && x.restoring !== null && x.restoring.written) !== null;
    case 'runEnd':
      return (
        workerTarget(s, (x) => {
          if (!s.up || x.run?.phase !== 'running' || x.writing !== null) return false;
          const xInput = inputOf(x, x.run.messageId);
          return xInput !== null && (xInput.hidden || x.ledger.includes(xInput.messageId));
        }) !== null
      );
    case 'goalNext':
      return (
        workerTarget(
          s,
          (x) =>
            canRunConv(s, x) &&
            x.goal === 'set' &&
            !x.paused &&
            !hasOpenWork(x) &&
            !x.inputs.some((i) => i.source === 'goal' && (i.state === 'queued' || i.state === 'preparing' || i.state === 'started')),
        ) !== null
      );
    case 'moveReady':
      // The package is built from committed files only.
      return workerTarget(s, (x) => s.up && x.move?.stage === 'preparing' && x.writing === null) !== null;
    case 'moveFail':
      return workerTarget(s, (x) => s.up && x.move !== null) !== null;
    case 'advance':
      return true;
    case 'down':
      return s.up;
    case 'restart':
      return true;
    case 'fill':
      return !s.full;
    case 'free':
      return s.full;
    case 'backup':
      return s.up;
    case 'restore':
      return s.backup !== null;
    case 'undoRestore':
      return s.beforeRestore !== null;
    case 'removeDevice':
      return s.paired[event.device];
    case 'pair':
      return !s.paired[event.device];
    case 'otherPut':
      return s.up && s.paired[event.device] && !s.uploads.some((u) => u.conversation === 'other' && !u.used) && s.uploads.filter((u) => u.device === event.device && !u.used).length < UPLOAD_LIMIT;
    case 'otherDone':
      return s.uploads.some((u) => u.conversation === 'other' && !u.used);
  }
}

function commitWrite(c: Conversation): void {
  if (c.writing === null) return;
  const input = inputOf(c, c.writing);
  if (!c.ledger.includes(c.writing)) c.ledger.push(c.writing);
  if (input) input.steps += 1;
  c.toolRevision += 1;
  c.writing = null;
  c.written = false;
  c.contentRevision += 1;
}

/** A registered write whose worker is gone: what the file on disk holds decides whether it gets a version. */
function verifyWrite(c: Conversation): void {
  if (c.writing === null) return;
  if (c.written && c.disk.includes(c.writing)) {
    commitWrite(c);
    return;
  }
  c.writing = null;
  c.written = false;
}

/** A rerun whose command was not recorded: its files hold again what they held before it. */
function undoRestoring(c: Conversation): void {
  const requestId = c.restoring?.request.requestId;
  c.restored = c.restored.filter((r) => r !== requestId);
  c.restoring = null;
}

// A write whose run has ended is verified on disk in the step that ended the run.
function settleWrite(c: Conversation): void {
  if (c.writing !== null && c.run?.messageId !== c.writing) verifyWrite(c);
}

function saved(s: Server): Saved {
  return { conv: clone(s.conv), spawned: clone(s.spawned), uploads: clone(s.uploads), folder: clone(s.folder) };
}

/** Puts saved data in place of the current data. The data line changes with it, pausing unfinished work and active goals (§2.1.1). */
function adopt(s: Server, data: Saved): void {
  s.epoch += 1;
  s.conv = clone(data.conv);
  s.spawned = clone(data.spawned ?? {});
  s.uploads = clone(data.uploads);
  s.folder = clone(data.folder);
  // Stored answers of uploads belong to the data they were given on.
  s.receipts = [];
  s.snapshots = { A: null, B: null };
  s.extraSnapshots = {};
  for (const [convId, r] of allConversationEntries(s)) {
    verifyWrite(r);
    undoRestoring(r);
    // The computers left the data of these requests.
    r.awaiting = [];
    if (r.writer.at === 'cloud') r.writer.fromBackup = true;
    if (r.writer.at === 'device') {
      r.writer.valid = false;
      r.writer.fromBackup = true;
      // A computer removed since the backup no longer holds it: the conversation goes back to the cloud (releaseToCloud).
      if (r.writer.device === 'Z' || !s.paired[r.writer.device]) {
        r.writer = { at: 'cloud', fromBackup: true };
        r.locationRevision += 1;
        serverAppend(r);
      }
    }
    closeMove(s, 'superseded', true, convId);
    if (r.run) {
      const restored = inputOf(r, r.run.messageId);
      if (restored?.state === 'preparing') {
        restored.state = 'queued';
      } else if (restored?.state === 'started') {
        if (r.ledger.includes(restored.messageId)) {
          restored.state = 'done';
          restored.hasBody = false;
        } else {
          restored.state = restored.source === 'goal' ? 'withdrawn' : 'interrupted';
          if (restored.state === 'withdrawn') restored.hasBody = false;
        }
      }
      r.run = null;
    }
    for (const i of r.inputs) {
      if (i.state === 'started') {
        if (r.ledger.includes(i.messageId)) {
          i.state = 'done';
          i.hasBody = false;
        } else {
          i.state = i.source === 'goal' ? 'withdrawn' : 'interrupted';
          if (i.state === 'withdrawn') i.hasBody = false;
        }
      }
    }
    removeUploads(s, (u) => !u.used && s.releasedUploads.some((x) => x.device === u.device && x.beginRequestId === u.beginRequestId), convId);
    // Unreceived handed inputs from the backup return to the server conversation first so recorded revocations apply to them too.
    if (returnUnreceivedOnAdopt(r)) serverAppend(r);
  }
  // Every revocation is carried out again on the adopted data before it is used.
  for (const revocation of s.revocations) {
    const revConvId = revocation.conversationId ?? 'this';
    const rc = convFor(s, revConvId, true);
    rc.revokedInputs = rc.revokedInputs.filter((x) => !(x.device === revocation.device && x.messageId === revocation.messageId));
    applyRevokeInput(s, revocation.device, { kind: 'revokeInput', requestId: '', ...revocation }, revConvId);
    // The server's own command: one more in the sequence, answered to no one.
    serverAppend(rc);
  }
  for (const [, r] of allConversationEntries(s)) {
    holdUnexecutedForUser(r);
    if (r.writer.at !== 'deleted' && r.writer.at !== 'none') {
      const hasUnfinished = r.inputs.some((i) => !i.hidden && (i.state === 'unstarted' || i.state === 'interrupted'));
      if (hasUnfinished || r.run !== null || r.goal === 'set') r.paused = true;
    }
  }
}

function renamed(device: Holder, gone: DeviceId): Holder {
  return device === gone ? 'Z' : device;
}

function forgetInConv(c: Conversation, d: DeviceId): void {
  for (const i of c.inputs) {
    if (i.sender !== null) i.sender = renamed(i.sender, d);
    if (i.holder !== null) i.holder = renamed(i.holder, d);
  }
  if (c.writer.at === 'device') c.writer.device = renamed(c.writer.device, d);
  if (c.goalOwner !== null) c.goalOwner = renamed(c.goalOwner, d);
  if (c.move) c.move.device = renamed(c.move.device, d);
  for (const m of c.closedMoves) m.device = renamed(m.device, d);
  for (const r of c.requests) r.device = renamed(r.device, d);
  for (const t of c.tombstones) t.device = renamed(t.device, d);
  for (const r of c.revokedInputs) r.device = renamed(r.device, d);
}

function forgetIn(data: Saved, d: DeviceId): void {
  forgetInConv(data.conv, d);
  for (const sc of Object.values(data.spawned ?? {})) forgetInConv(sc, d);
  for (const u of data.uploads) u.device = renamed(u.device, d);
}

/**
 * A computer paired again is a new device: what the server kept under its former identity stays under `Z`, in
 * the data in use, in the backup and in what a restore keeps for its undoing alike.
 */
function forgetIdentity(s: Server, d: DeviceId): void {
  forgetIn(s, d);
  if (s.backup) {
    s.backup = clone(s.backup);
    forgetIn(s.backup, d);
  }
  if (s.beforeRestore) {
    s.beforeRestore = clone(s.beforeRestore);
    forgetIn(s.beforeRestore, d);
  }
  for (const u of s.releasedUploads) u.device = renamed(u.device, d);
  for (const r of s.revocations) r.device = renamed(r.device, d);
  for (const r of s.receipts) r.device = renamed(r.device, d);
}

function applyEvent(s: Server, event: ServerEvent): void {
  switch (event.type) {
    case 'takeSlot': {
      const target = workerTarget(s, (x) => canRunConv(s, x) && x.run?.phase === 'queued')!;
      const tInput = inputOf(target, target.run!.messageId)!;
      target.run!.phase = 'slot';
      if (tInput.state === 'queued') tInput.state = 'preparing';
      serverAppend(target);
      return;
    }
    case 'prepFail': {
      const target = workerTarget(s, (x) => (canRunConv(s, x) && x.run?.phase === 'queued') || (s.up && x.run?.phase === 'slot'))!;
      verifyWrite(target);
      const tInput = inputOf(target, target.run!.messageId)!;
      // Without a permit the input stays returnable; a started run with a committed write becomes done, while one without a result becomes interrupted.
      if (tInput.state === 'started') {
        if (target.ledger.includes(tInput.messageId)) {
          tInput.state = 'done';
          tInput.hasBody = false;
          if (tInput.source === 'goal') {
            target.goalTurns += 1;
            target.goal = 'met';
          }
        } else {
          tInput.state = tInput.source === 'goal' ? 'withdrawn' : 'interrupted';
        }
      } else {
        tInput.state = tInput.source === 'goal' ? 'withdrawn' : 'unstarted';
      }
      if (tInput.state === 'withdrawn') tInput.hasBody = false;
      if (tInput.state === 'interrupted') target.paused = true;
      if (tInput.state === 'unstarted' || tInput.state === 'interrupted') pauseGoalWithout(target, tInput);
      target.run = null;
      serverAppend(target);
      startNextInputConv(s, target);
      return;
    }
    case 'prepAbort': {
      const target = workerTarget(s, (x) => s.up && x.run?.phase === 'slot')!;
      const tInput = inputOf(target, target.run!.messageId)!;
      target.run!.phase = 'queued';
      if (tInput.state === 'preparing') tInput.state = 'queued';
      serverAppend(target);
      return;
    }
    case 'grant': {
      const target = workerTarget(s, (x) => s.up && x.run?.phase === 'slot')!;
      const tRun = target.run!;
      const tInput = inputOf(target, tRun.messageId)!;
      // The first launch starts from the original message and grants the permit. Every later launch of the
      // same run resumes from its saved state and is given no original message.
      if (tInput.state === 'preparing') {
        tInput.state = 'started';
        tInput.launches.push({ runId: tRun.runId, mode: 'new', at: tInput.steps });
      } else if (tInput.state === 'started') {
        tInput.launches.push({ runId: tRun.runId, mode: 'resume', at: tInput.steps });
      } else {
        target.run = null;
        startNextInputConv(s, target);
        return;
      }
      tRun.phase = 'running';
      serverAppend(target);
      return;
    }
    case 'writeBegin': {
      const target = workerTarget(s, (x) => s.up && x.run?.phase === 'running' && x.writing === null)!;
      // The worker has registered the write; the files on disk are between two versions.
      target.writing = target.run!.messageId;
      target.written = false;
      target.stream += 1;
      return;
    }
    case 'writeFile': {
      const target = workerTarget(s, (x) => s.up && (x.run?.phase === 'running' || x.run?.phase === 'held') && x.run.messageId === x.writing && !x.written)!;
      if (!target.disk.includes(target.writing!)) target.disk.push(target.writing!);
      target.written = true;
      return;
    }
    case 'writeCommit': {
      const target = workerTarget(s, (x) => s.up && x.writing !== null && x.written)!;
      commitWrite(target);
      return;
    }
    case 'crash': {
      const target = workerTarget(s, (x) => s.up && x.run?.phase === 'running')!;
      // The worker is gone after it had its permit: the run waits to be resumed.
      verifyWrite(target);
      target.run!.phase = 'queued';
      return;
    }
    case 'restoreWrite': {
      const target = workerTarget(s, (x) => s.up && x.restoring !== null && !x.restoring.written)!;
      target.restoring!.written = true;
      target.restored.push(target.restoring!.request.requestId);
      return;
    }
    case 'restoreCommit': {
      const target = workerTarget(s, (x) => s.up && x.restoring !== null && x.restoring.written)!;
      target.restoring!.ready = true;
      return;
    }
    case 'runEnd': {
      const target = workerTarget(s, (x) => s.up && x.run?.phase === 'running' && !x.writing && inputOf(x, x.run.messageId) !== null)!;
      const tInput = inputOf(target, target.run!.messageId)!;
      tInput.state = 'done';
      target.run = null;
      if (tInput.source === 'goal') {
        target.goalTurns += 1;
        target.goal = 'met';
      }
      serverAppend(target);
      startNextInputConv(s, target);
      return;
    }
    case 'goalNext': {
      const target = workerTarget(
        s,
        (x) =>
          canRunConv(s, x) &&
          x.goal === 'set' &&
          !x.paused &&
          !hasOpenWork(x) &&
          !x.inputs.some((i) => i.source === 'goal' && (i.state === 'queued' || i.state === 'preparing' || i.state === 'started')),
      )!;
      // The goal queues its next turn by itself; no user sent it and no copy shows it.
      const turn = target.inputs.filter((i) => i.source === 'goal').length + 1;
      addInput(target, { messageId: `goal${turn}`, source: 'goal', sender: null, sourceKind: 'server', sourceRequestId: null, hidden: true });
      serverAppend(target);
      startNextInputConv(s, target);
      return;
    }
    case 'moveReady': {
      const target = workerTarget(s, (x) => s.up && x.move?.stage === 'preparing' && x.writing === null)!;
      const move = target.move!;
      const manifest = deliverableInputs(target);
      move.unstarted = manifest.filter((i) => i.state === 'unstarted').map((i) => i.messageId);
      move.interrupted = manifest.filter((i) => i.state === 'interrupted').map((i) => i.messageId);
      const rows: GivenInput[] = manifest.map((i) => ({
        ...given(i),
        skipped: target.paused || i.waits || i.state === 'interrupted' || skipped(target, i),
      }));
      for (const i of manifest) {
        i.state = 'offered';
      }
      const heldRunInput = target.run !== null ? inputOf(target, target.run.messageId) : null;
      const handActiveStarted =
        heldRunInput !== null &&
        heldRunInput.state === 'started' &&
        !target.ledger.includes(heldRunInput.messageId) &&
        !heldRunInput.hidden &&
        (heldRunInput.source === 'user' || heldRunInput.source === 'handoff');
      if (handActiveStarted && heldRunInput !== null) {
        rows.push({ ...given(heldRunInput), skipped: true });
      }
      serverAppend(target);
      move.stage = 'ready';
      move.packageVersion = target.seq;
      move.manifest = rows;
      move.ledger = [...target.ledger];
      // What the copy shows beside the message file goes with the package, as it will be once the move is complete.
      move.inputs = shownInputs(target, move.device)
        .filter((i) => i.state !== 'offered' && !(handActiveStarted && heldRunInput?.messageId === i.messageId))
        .map((i) => (i.state === 'started' ? { ...i, state: 'done' } : i));
      move.goal = target.goal === 'set';
      move.readyAt = s.clock;
      return;
    }
    case 'moveFail': {
      const entry = allConversationEntries(s).find(([, x]) => s.up && x.move !== null)!;
      closeMove(s, 'failed', true, entry[0]);
      startNextInputConv(s, entry[1]);
      return;
    }
    case 'advance': {
      s.clock += event.by;
      for (const [convId, x] of allConversationEntries(s)) {
        if (x.move?.stage === 'ready' && x.move.readyAt !== null && s.clock - x.move.readyAt >= DAY) {
          closeMove(s, 'superseded', true, convId);
          startNextInputConv(s, x);
        }
        removeUploads(s, (u) => !u.used && s.clock - u.at >= WEEK, convId);
      }
      s.receipts = s.receipts.filter((r) => s.clock - r.at < DAY);
      s.snapshots = { A: null, B: null };
      s.extraSnapshots = {};
      return;
    }
    case 'down': {
      s.up = false;
      return;
    }
    case 'restart': {
      // The files of a write the worker did not finish are verified before anything reads them.
      for (const x of allConversations(s)) {
        verifyWrite(x);
        undoRestoring(x);
        if (x.run && x.run.phase !== 'held') {
          const xInput = inputOf(x, x.run.messageId);
          x.run.phase = 'queued';
          if (xInput?.state === 'preparing') xInput.state = 'queued';
        }
      }
      s.snapshots = { A: null, B: null };
      s.extraSnapshots = {};
      s.up = true;
      for (const x of allConversations(s)) startNextInputConv(s, x);
      return;
    }
    case 'fill': {
      s.full = true;
      return;
    }
    case 'free': {
      s.full = false;
      return;
    }
    case 'backup': {
      s.backup = saved(s);
      return;
    }
    case 'restore': {
      s.beforeRestore = saved(s);
      adopt(s, s.backup!);
      return;
    }
    case 'undoRestore': {
      const data = s.beforeRestore!;
      s.beforeRestore = null;
      adopt(s, data);
      return;
    }
    case 'removeDevice': {
      s.paired[event.device] = false;
      s.snapshots[event.device] = null;
      for (const k of Object.keys(s.extraSnapshots)) {
        if (k.startsWith(`${event.device}:`)) delete s.extraSnapshots[k];
      }
      for (const [convId, conv] of allConversationEntries(s)) {
        // The command of a removed computer is not carried out.
        if (conv.restoring?.device === event.device) undoRestoring(conv);
        conv.awaiting = conv.awaiting.filter((a) => a.device !== event.device);
        const hadMove = conv.move?.device === event.device;
        const hadWriter = conv.writer.at === 'device' && conv.writer.device === event.device;
        if (hadMove) {
          closeMove(s, 'superseded', false, convId);
        }
        if (conv.writer.at === 'device' && conv.writer.device === event.device) {
          // A position that came with a restored backup goes back to the cloud.
          if (conv.writer.fromBackup) {
            conv.writer = { at: 'cloud', fromBackup: true };
            conv.locationRevision += 1;
          } else {
            conv.writer.valid = false;
          }
        }
        const hadUnreceived = returnUnreceivedOfRemoved(s, conv);
        const involved = hadMove || hadWriter || hadUnreceived;
        if (involved && conv.writer.at !== 'none' && conv.writer.at !== 'deleted') {
          // End any active run in the same transaction: started inputs with a committed result become done,
          // started inputs without a result become interrupted, and run clears to null (§2.1.1, §3.3).
          endActiveRun(conv);
          for (const i of conv.inputs) {
            if (i.state === 'started') {
              if (conv.ledger.includes(i.messageId)) {
                i.state = 'done';
                i.hasBody = false;
              } else {
                i.state = i.source === 'goal' ? 'withdrawn' : 'interrupted';
                if (i.state === 'withdrawn') i.hasBody = false;
              }
            }
          }
          holdUnexecutedForUser(conv);
          conv.paused = true;
          serverAppend(conv);
        }
      }
      return;
    }
    case 'pair': {
      forgetIdentity(s, event.device);
      s.paired[event.device] = true;
      s.pairing[event.device] += 1;
      return;
    }
    case 'otherPut': {
      const id = `other${s.folder.filter((f) => f.conversation === 'other').length}`;
      s.uploads.push({ beginRequestId: id, device: event.device, conversation: 'other', messageId: null, refs: [], used: false, at: s.clock });
      s.folder.push({ conversation: 'other', put: id });
      return;
    }
    case 'otherDone': {
      for (const u of s.uploads) if (u.conversation === 'other') u.used = true;
      return;
    }
  }
}

/** One step the server takes by itself. An event that is not enabled leaves the server as it is. */
export function serverEvent(server: Server, event: ServerEvent): Server {
  if (!eventEnabled(server, event)) return server;
  const next = cloneServer(server);
  applyEvent(next, event);
  for (const x of allConversations(next)) settleWrite(x);
  return next;
}
