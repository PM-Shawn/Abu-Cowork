import { DAY, WEEK } from './types.ts';
import type {
  Answer,
  Command,
  Conversation,
  DeviceId,
  ErrorCode,
  Input,
  InputSource,
  InputState,
  MoveEnd,
  Now,
  Outcome,
  PlainRequest,
  Request,
  Server,
  ServerEvent,
  Snapshot,
  SnapshotInput,
  SourceKind,
} from './types.ts';

export function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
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
    requests: [],
    tombstones: [],
    revokedInputs: [],
    closedMoves: [],
    goal: 'none',
    paused: false,
    ledger: [],
    toolRevision: 0,
    stream: 0,
    writing: null,
  };
}

export function emptyServer(): Server {
  return {
    epoch: 1,
    up: true,
    clock: 0,
    paired: { A: true, B: true },
    conv: emptyConversation(),
    uploads: [],
    releasedUploads: [],
    revocations: [],
    snapshots: { A: null, B: null },
    backup: null,
    sharedFolderOtherFiles: 1,
  };
}

const BLANK: Outcome = {
  result: 'accepted',
  reason: null,
  inputs: [],
  stopped: null,
  deletion: null,
  revoke: null,
  conversation: null,
  target: null,
  move: null,
  place: null,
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
    deleted: w.at === 'deleted',
  };
}

export function hasPermit(state: InputState): boolean {
  return state === 'started' || state === 'done' || state === 'handed';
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
  part: { messageId: string; source: InputSource; sender: DeviceId | null; sourceKind: SourceKind; sourceRequestId: string | null; state?: InputState; hidden?: boolean },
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
    received: false,
    inLedger: false,
    hasBody: true,
    freshStarts: 0,
  });
  c.nextPosition += 1;
}

function deliverable(i: Input): boolean {
  return i.state === 'queued' && !i.hidden && (i.source === 'user' || i.source === 'handoff');
}

/** The one list of inputs a computer receives: the package manifest and the answer of a stop. */
export function deliverableInputs(c: Conversation): Input[] {
  return c.inputs.filter(deliverable).sort((a, b) => a.position - b.position);
}

export function canRun(s: Server): boolean {
  const c = s.conv;
  return s.up && c.writer.at === 'cloud' && c.move === null && !c.paused;
}

/** The one scheduler: the queued input with the lowest position gets the conversation's run. */
export function startNextInput(s: Server): void {
  const c = s.conv;
  if (!canRun(s) || c.run !== null) return;
  const next = c.inputs.filter((i) => i.state === 'queued').sort((a, b) => a.position - b.position)[0];
  if (next) c.run = { messageId: next.messageId, phase: 'queued' };
}

function serverAppend(c: Conversation): void {
  c.seq += 1;
  c.contentRevision += 1;
}

function dropRun(c: Conversation, messageId: string): void {
  if (c.run?.messageId === messageId) c.run = null;
}

// Ends the active run of an input that has no permit yet by returning the input to the queue,
// and stops a started one.
function endActiveRun(c: Conversation): void {
  const run = c.run;
  if (!run) return;
  const input = inputOf(c, run.messageId);
  if (input?.state === 'preparing') input.state = 'queued';
  else if (input?.state === 'started') input.state = 'done';
  c.run = null;
}

/** The only way an unfinished move back ends without completing. */
export function closeMove(s: Server, end: Exclude<MoveEnd, 'completed'>): void {
  const c = s.conv;
  const move = c.move;
  if (!move) return;
  for (const i of c.inputs) if (i.state === 'offered') i.state = 'queued';
  if (c.run?.phase === 'held') c.run.phase = 'queued';
  c.closedMoves.push({ device: move.device, requestId: move.requestId, end, packageVersion: move.packageVersion, manifest: move.manifest });
  c.move = null;
  serverAppend(c);
}

function removeUnsentUploads(s: Server, messageId: string): void {
  s.uploads = s.uploads.filter((u) => !(u.messageId === messageId && !u.used));
}

function deleteConversation(s: Server): void {
  const c = s.conv;
  closeMove(s, 'superseded');
  for (const i of c.inputs) {
    if (i.state === 'started') i.state = 'done';
    else if (!hasPermit(i.state)) i.state = 'withdrawn';
  }
  c.run = null;
  c.writer = { at: 'deleted' };
}

function writerRefusal(c: Conversation): string {
  return c.writer.at === 'deleted' ? 'deleted' : 'notInCloud';
}

function hasOpenWork(c: Conversation): boolean {
  return c.move !== null || c.run !== null || c.inputs.some((i) => i.state === 'queued' || i.state === 'preparing' || i.state === 'offered');
}

function applyRevokeInput(s: Server, device: DeviceId, cmd: Extract<Command, { kind: 'revokeInput' }>): Outcome {
  const c = s.conv;
  const earlier = c.revokedInputs.find((r) => r.device === device && r.messageId === cmd.messageId);
  if (earlier) return outcome({ revoke: earlier.revoke, conversation: earlier.conversation });
  const input = inputOf(c, cmd.messageId);
  if (input && (input.sender !== device || input.sourceRequestId !== cmd.sourceRequestId)) {
    return outcome({ result: 'refused', reason: 'notYours' });
  }
  let revoke: 'neverReceived' | 'withdrawn' | 'committed';
  let appended = true;
  if (!input) {
    if (cmd.sourceKind === 'toCloud') return outcome({ revoke: 'neverReceived', conversation: 'none' });
    // A late original request and a late publication of its attachments are refused from now on.
    if (!c.requests.some((r) => r.device === device && r.requestId === cmd.sourceRequestId)) {
      c.tombstones.push({ device, requestId: cmd.sourceRequestId });
    }
    addInput(c, { messageId: cmd.messageId, source: 'user', sender: device, sourceKind: cmd.sourceKind, sourceRequestId: cmd.sourceRequestId, state: 'withdrawn' });
    revoke = 'neverReceived';
  } else if (input.state === 'queued' || input.state === 'preparing' || input.state === 'unstarted' || input.state === 'offered') {
    if (input.state === 'offered') closeMove(s, 'superseded');
    dropRun(c, input.messageId);
    input.state = 'withdrawn';
    revoke = 'withdrawn';
  } else if (input.state === 'withdrawn') {
    revoke = 'withdrawn';
  } else if (cmd.mode === 'ifNotCommitted') {
    revoke = 'committed';
    appended = false;
  } else {
    if (input.state === 'started') {
      if (c.run?.phase === 'held') closeMove(s, 'superseded');
      dropRun(c, input.messageId);
      input.state = 'done';
    }
    revoke = 'committed';
  }
  if (!appended) return outcome({ revoke, conversation: c.writer.at === 'deleted' ? 'removed' : 'kept' });
  removeUnsentUploads(s, cmd.messageId);
  serverAppend(c);
  let conversation: 'none' | 'removed' | 'kept' = 'kept';
  if (c.writer.at === 'none') conversation = 'none';
  else if (c.writer.at === 'deleted') conversation = 'removed';
  else if (cmd.sourceKind === 'create' && c.writer.at === 'cloud' && c.foreignSeq === null) {
    deleteConversation(s);
    conversation = 'removed';
  }
  c.revokedInputs.push({ device, messageId: cmd.messageId, revoke, conversation });
  if (!s.revocations.some((r) => r.device === device && r.messageId === cmd.messageId)) {
    s.revocations.push({ device, messageId: cmd.messageId, sourceKind: cmd.sourceKind, sourceRequestId: cmd.sourceRequestId, mode: cmd.mode });
  }
  return outcome({ revoke, conversation });
}

function applyCommand(s: Server, device: DeviceId, cmd: Command): Answer {
  if (!s.paired[device]) return err('notPaired');
  const c = s.conv;
  const messageId = messageOf(cmd);
  const digest = digestOf(cmd);
  const prior = c.requests.find((r) => r.device === device && r.requestId === cmd.requestId);
  if (prior) {
    if (prior.kind !== cmd.kind || prior.digest !== digest) return err('requestConflict');
    return ok(c, device, prior.outcome, true, messageId);
  }
  if (c.tombstones.some((t) => t.device === device && t.requestId === cmd.requestId)) return err('requestTerminated');

  const record = (result: Outcome, foreign: boolean): Answer => {
    serverAppend(c);
    c.requests.push({ device, requestId: cmd.requestId, kind: cmd.kind, digest, outcome: result, messageId, seq: c.seq });
    if (foreign && result.result === 'accepted' && c.foreignSeq === null) c.foreignSeq = c.seq;
    startNextInput(s);
    return ok(c, device, result, false, messageId);
  };
  const refuse = (reason: string): Answer => record(outcome({ result: 'refused', reason }), false);
  const plain = (result: Outcome): Answer => {
    startNextInput(s);
    return ok(c, device, result, false, messageId);
  };

  switch (cmd.kind) {
    case 'create': {
      if (c.writer.at === 'deleted') return refuse('deleted');
      if (c.writer.at !== 'none') return err('requestConflict');
      c.writer = { at: 'cloud', fromBackup: false };
      addInput(c, { messageId: cmd.messageId, source: 'user', sender: device, sourceKind: 'create', sourceRequestId: cmd.requestId });
      return record(outcome({}), false);
    }
    case 'send': {
      if (c.writer.at !== 'cloud') return refuse(writerRefusal(c));
      if (hasOpenWork(c)) return err('busy');
      if (cmd.attachments) {
        const upload = s.uploads.find((u) => u.messageId === cmd.messageId && u.device === device && !u.used);
        if (!upload) return err('attachmentsGone');
        upload.used = true;
      }
      c.writer.fromBackup = false;
      c.paused = false;
      addInput(c, { messageId: cmd.messageId, source: 'user', sender: device, sourceKind: 'send', sourceRequestId: cmd.requestId });
      return record(outcome({}), true);
    }
    case 'toCloud': {
      const w = c.writer;
      const first = w.at === 'none' && cmd.locationRevision === 0;
      const holder = w.at === 'device' && w.device === device && w.valid && cmd.locationRevision === c.locationRevision;
      if (!first && !holder) return refuse(w.at === 'deleted' ? 'deleted' : 'place');
      if (cmd.beginRequestId !== null) {
        const upload = s.uploads.find((u) => u.beginRequestId === cmd.beginRequestId && u.device === device && !u.used);
        if (!upload) return err('uploadGone');
        upload.used = true;
      }
      c.writer = { at: 'cloud', fromBackup: false };
      c.locationRevision += 1;
      c.ledger = [...cmd.ledger];
      for (const i of c.inputs) {
        if (i.state !== 'handed' || i.holder !== device) continue;
        // The holder gives the permit back with the conversation, or has used it.
        if (cmd.queued.includes(i.messageId)) {
          i.state = 'queued';
          i.holder = null;
          i.received = false;
          i.hasBody = true;
          i.position = c.nextPosition;
          c.nextPosition += 1;
        } else if (cmd.ledger.includes(i.messageId)) {
          i.state = 'done';
        } else if (i.received) {
          // The holder took the message out of the conversation; the user has it on that computer.
          i.state = 'withdrawn';
        }
      }
      for (const id of cmd.queued) {
        if (!inputOf(c, id)) addInput(c, { messageId: id, source: 'handoff', sender: device, sourceKind: 'toCloud', sourceRequestId: cmd.requestId });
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
      c.move = { requestId: cmd.requestId, device, stage: 'preparing', packageVersion: null, manifest: [], ledger: [], readyAt: null };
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
      for (const i of c.inputs) {
        if (i.state === 'offered') {
          i.state = 'handed';
          i.holder = device;
          i.received = false;
        } else if (i.state === 'queued') {
          i.state = 'withdrawn';
        } else if (i.state === 'started') {
          i.state = 'done';
        }
      }
      c.run = null;
      c.writer = { at: 'device', device, valid: true, fromBackup: false };
      c.locationRevision += 1;
      c.closedMoves.push({ device, requestId: move.requestId, end: 'completed', packageVersion: move.packageVersion, manifest: move.manifest });
      c.move = null;
      return record(outcome({ move: 'completed' }), true);
    }
    case 'revokeInput':
      // Recorded like every command, so a late copy of the request repeats this answer.
      return record(applyRevokeInput(s, device, cmd), false);
    case 'revokeHandoff': {
      const asked = c.requests.find((r) => r.device === device && r.requestId === cmd.targetRequestId);
      if (asked) return plain(outcome({ target: asked.outcome.result }));
      if (!c.tombstones.some((t) => t.device === device && t.requestId === cmd.targetRequestId)) {
        c.tombstones.push({ device, requestId: cmd.targetRequestId });
        serverAppend(c);
      }
      return plain(outcome({ target: 'neverReceived' }));
    }
    case 'revokeMove': {
      const closed = c.closedMoves.find((m) => m.device === device && m.requestId === cmd.targetRequestId);
      if (closed) return plain(outcome({ move: closed.end }));
      if (c.move && c.move.device === device && c.move.requestId === cmd.targetRequestId) {
        closeMove(s, 'cancelled');
        return plain(outcome({ move: 'cancelled' }));
      }
      const asked = c.requests.find((r) => r.device === device && r.requestId === cmd.targetRequestId);
      if (asked) return plain(outcome({ move: 'refused', reason: asked.outcome.reason }));
      if (!c.tombstones.some((t) => t.device === device && t.requestId === cmd.targetRequestId)) {
        c.tombstones.push({ device, requestId: cmd.targetRequestId });
        serverAppend(c);
      }
      return plain(outcome({ move: 'cancelled' }));
    }
    case 'stop': {
      if (c.writer.at !== 'cloud') return refuse(writerRefusal(c));
      if (c.move) return err('busy');
      const active = c.run?.messageId ?? null;
      if (cmd.seen !== null && active !== null && active !== cmd.seen) {
        return record(outcome({ stopped: false }), true);
      }
      // A preparation without a permit ends first, so its input is handed over with the rest.
      endActiveRun(c);
      const handed = deliverableInputs(c);
      for (const i of handed) {
        i.state = 'handed';
        i.holder = device;
        i.received = false;
      }
      for (const i of c.inputs) if (i.state === 'queued') i.state = 'withdrawn';
      c.writer.fromBackup = false;
      return record(outcome({ stopped: active !== null, inputs: handed.map((i) => i.messageId) }), true);
    }
    case 'delete': {
      const w = c.writer;
      if (w.at === 'deleted') return plain(outcome({ deletion: 'alreadyDeleted' }));
      if (w.at === 'none') {
        c.writer = { at: 'deleted' };
        return record(outcome({ deletion: 'notHeld' }), false);
      }
      if (w.at === 'device' && !(w.device === device && w.valid)) {
        return record(outcome({ result: 'refused', reason: 'place', deletion: 'refused' }), false);
      }
      deleteConversation(s);
      return record(outcome({ deletion: 'deleted' }), false);
    }
    case 'goalSet': {
      if (c.writer.at !== 'cloud') return refuse(writerRefusal(c));
      if (c.move) return err('busy');
      c.goal = 'set';
      c.writer.fromBackup = false;
      c.paused = false;
      addInput(c, { messageId: cmd.messageId, source: 'user', sender: device, sourceKind: 'goalSet', sourceRequestId: cmd.requestId });
      return record(outcome({}), true);
    }
    case 'pause': {
      if (c.writer.at !== 'cloud') return refuse(writerRefusal(c));
      if (c.move) return err('busy');
      // The queue waits until the user continues. What the goal queued by itself ends with the pause.
      c.paused = true;
      c.writer.fromBackup = false;
      endActiveRun(c);
      for (const i of c.inputs) if (i.source === 'goal' && i.state === 'queued') i.state = 'withdrawn';
      return record(outcome({}), true);
    }
    case 'continue': {
      if (c.writer.at !== 'cloud') return refuse(writerRefusal(c));
      c.paused = false;
      c.writer.fromBackup = false;
      return record(outcome({}), true);
    }
    case 'reclaim': {
      const w = c.writer;
      if (w.at === 'none' || w.at === 'deleted') return refuse(w.at);
      if (w.at === 'device' && w.valid) return record(outcome({ place: w.device === device ? 'taken' : 'elsewhere' }), false);
      if (w.at === 'cloud' && !w.fromBackup) return refuse('inCloud');
      // The position came from a restored backup or from a removed device.
      closeMove(s, 'superseded');
      for (const i of c.inputs) {
        if (i.state === 'started') i.state = 'done';
        else if (!hasPermit(i.state)) i.state = 'withdrawn';
      }
      c.run = null;
      c.writer = { at: 'device', device, valid: true, fromBackup: false };
      c.locationRevision += 1;
      return record(outcome({ place: 'taken' }), false);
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
    case 'giveBack': {
      if (c.writer.at !== 'cloud') return refuse(writerRefusal(c));
      if (c.move) return err('busy');
      for (const id of cmd.messageIds) {
        const input = inputOf(c, id);
        if (!input || input.state !== 'handed' || input.holder !== device) continue;
        // The request carries the content, which the server may have dropped after the acknowledgement.
        input.state = 'queued';
        input.holder = null;
        input.received = false;
        input.hasBody = true;
        input.position = c.nextPosition;
        c.nextPosition += 1;
      }
      c.writer.fromBackup = false;
      return record(outcome({}), true);
    }
  }
}

function moveStateFor(c: Conversation, device: DeviceId, requestId: string): MoveEnd | 'preparing' | 'ready' | 'refused' | 'none' {
  const closed = c.closedMoves.find((m) => m.device === device && m.requestId === requestId);
  if (closed) return closed.end;
  if (c.move && c.move.device === device && c.move.requestId === requestId) return c.move.stage;
  const asked = c.requests.find((r) => r.device === device && r.requestId === requestId);
  if (asked && asked.outcome.result === 'refused') return 'refused';
  return 'none';
}

/** One read of the files and of the input list, taken at one version. */
function buildSnapshot(s: Server, device: DeviceId): Snapshot {
  const c = s.conv;
  for (const i of c.inputs) {
    if (!c.ledger.includes(i.messageId)) continue;
    i.inLedger = true;
    // The start data stays until the run of the input has ended for good.
    if (c.run?.messageId !== i.messageId) i.hasBody = false;
  }
  const inputs: SnapshotInput[] = c.inputs
    .filter((i) => !i.inLedger && !i.hidden && i.state !== 'withdrawn' && !(i.state === 'handed' && i.received))
    .sort((a, b) => a.position - b.position)
    .map((i) => ({
      messageId: i.messageId,
      state: i.state,
      position: i.position,
      mine: i.sender === device,
      sourceKind: i.sender === device ? i.sourceKind : null,
      sourceRequestId: i.sender === device ? i.sourceRequestId : null,
      holder: i.holder,
      received: i.received,
      content: i.hasBody,
      runLive: c.run?.messageId === i.messageId,
    }));
  const complete = c.inputs.every(
    (i) => i.hidden || i.state === 'withdrawn' || (i.state === 'handed' && i.received) || c.ledger.includes(i.messageId) || inputs.some((x) => x.messageId === i.messageId && x.content),
  );
  return {
    version: { seq: c.seq, contentRevision: c.contentRevision },
    now: nowFor(c, device),
    ledger: [...c.ledger],
    toolRevision: c.toolRevision,
    stream: c.stream,
    inputs,
    chunks: inputs.filter((i) => i.content).length >= 2 ? 2 : 1,
    consistent: c.writing === null,
    complete,
  };
}

function applyPlain(s: Server, device: DeviceId, request: PlainRequest): Answer {
  if (!s.paired[device]) return err('notPaired');
  const c = s.conv;
  switch (request.kind) {
    case 'inputsReceived': {
      let changed = false;
      for (const i of c.inputs) {
        if (i.state === 'handed' && i.holder === device && request.messageIds.includes(i.messageId) && !i.received) {
          i.received = true;
          i.hasBody = false;
          changed = true;
        }
      }
      // What other copies show changes with the acknowledgement.
      if (changed) c.contentRevision += 1;
      return { type: 'ack', accepted: true };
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
      const ready = stage === 'ready' && c.move !== null;
      return {
        type: 'pending',
        stage,
        packageVersion: ready ? c.move!.packageVersion : null,
        manifest: ready ? [...c.move!.manifest] : [],
        ledger: ready ? [...c.move!.ledger] : [],
      };
    }
    case 'uploadBegin': {
      if (s.releasedUploads.some((r) => r.device === device && r.beginRequestId === request.beginRequestId)) {
        return { type: 'upload', result: 'alreadyHandled' };
      }
      if (request.messageId !== null && inputOf(c, request.messageId)?.state === 'withdrawn') return err('requestTerminated');
      if (s.uploads.some((u) => u.device === device && u.beginRequestId === request.beginRequestId)) return { type: 'upload', result: 'ok' };
      if (s.uploads.filter((u) => u.device === device && !u.used).length >= UPLOAD_LIMIT) return err('tooManyUploads');
      s.uploads.push({ beginRequestId: request.beginRequestId, device, messageId: request.messageId, used: false, at: s.clock });
      return { type: 'upload', result: 'ok' };
    }
    case 'uploadRelease': {
      const upload = s.uploads.find((u) => u.device === device && u.beginRequestId === request.beginRequestId);
      if (upload?.used) return { type: 'upload', result: 'taken' };
      if (!s.releasedUploads.some((r) => r.device === device && r.beginRequestId === request.beginRequestId)) {
        s.releasedUploads.push({ device, beginRequestId: request.beginRequestId });
      }
      s.uploads = s.uploads.filter((u) => u !== upload);
      return { type: 'upload', result: 'released' };
    }
    case 'mirror': {
      const w = c.writer;
      if (w.at !== 'device' || w.device !== device || !w.valid) return { type: 'ack', accepted: false };
      if (JSON.stringify(c.ledger) !== JSON.stringify(request.ledger)) {
        c.ledger = [...request.ledger];
        c.contentRevision += 1;
      }
      return { type: 'ack', accepted: true };
    }
    case 'list':
      return { type: 'list', exists: c.writer.at !== 'none' && c.writer.at !== 'deleted', now: nowFor(c, device) };
    case 'snapshot': {
      // A deleted conversation and an expired snapshot are told apart.
      if (c.writer.at === 'deleted' || c.writer.at === 'none') return err('deleted');
      if (request.offset === 0) {
        if (c.writing) return err('busy');
        s.snapshots[device] = buildSnapshot(s, device);
      }
      const snapshot = s.snapshots[device];
      if (!snapshot) return err('snapshotExpired');
      const last = request.offset + 1 >= snapshot.chunks;
      if (last) s.snapshots[device] = null;
      return { type: 'chunk', snapshot, last };
    }
  }
}

const COMMAND_KINDS = new Set<string>([
  'create',
  'send',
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
  'giveBack',
]);

export function isCommand(request: Request): request is Command {
  return COMMAND_KINDS.has(request.kind);
}

/** Decides one request of a device. The given server is left as it is. */
export function decide(server: Server, device: DeviceId, request: Request): { server: Server; answer: Answer } {
  const next = clone(server);
  const answer = isCommand(request) ? applyCommand(next, device, request) : applyPlain(next, device, request);
  settleWrite(next.conv);
  return { server: next, answer };
}

/** A request as a connection carries it: the data line and the service state are checked first. */
export function handle(server: Server, device: DeviceId, epoch: number, request: Request): { server: Server; answer: Answer } {
  if (epoch !== server.epoch) return { server, answer: err('dataEpochChanged') };
  if (!server.up) return { server, answer: err('maintenance') };
  return decide(server, device, request);
}

export function eventEnabled(s: Server, event: ServerEvent): boolean {
  const c = s.conv;
  const run = c.run;
  const input = run ? inputOf(c, run.messageId) : null;
  switch (event.type) {
    case 'takeSlot':
      return canRun(s) && run?.phase === 'queued';
    case 'prepFail':
      return s.up && run !== null && (run.phase === 'queued' || run.phase === 'slot');
    case 'prepAbort':
      return s.up && run?.phase === 'slot';
    case 'grant':
      return s.up && run?.phase === 'slot';
    case 'writeBegin':
      return s.up && run?.phase === 'running' && c.writing === null;
    case 'writeCommit':
      return s.up && c.writing !== null;
    case 'runEnd':
      return s.up && run?.phase === 'running' && !c.writing && input !== null;
    case 'goalNext':
      return canRun(s) && c.goal === 'set' && !hasOpenWork(c) && !c.inputs.some((i) => i.source === 'goal');
    case 'moveReady':
      // The package is built from committed files only.
      return s.up && c.move?.stage === 'preparing' && c.writing === null;
    case 'moveFail':
      return s.up && c.move !== null;
    case 'advance':
      return true;
    case 'restart':
      return true;
    case 'backup':
      return s.up;
    case 'restore':
      return s.backup !== null;
    case 'removeDevice':
      return s.paired[event.device];
  }
}

function commitWrite(c: Conversation): void {
  if (c.writing === null) return;
  if (!c.ledger.includes(c.writing)) c.ledger.push(c.writing);
  c.toolRevision += 1;
  c.writing = null;
  c.contentRevision += 1;
}

// A write whose run has ended is verified on disk and gets a version in the step that ended the run.
function settleWrite(c: Conversation): void {
  if (c.writing !== null && c.run?.messageId !== c.writing) commitWrite(c);
}

function applyEvent(s: Server, event: ServerEvent): void {
  const c = s.conv;
  const run = c.run;
  const input = run ? inputOf(c, run.messageId) : null;
  switch (event.type) {
    case 'takeSlot': {
      run!.phase = 'slot';
      if (input!.state === 'queued') input!.state = 'preparing';
      serverAppend(c);
      return;
    }
    case 'prepFail': {
      // Without a permit the input stays returnable; a run that had one cannot be resumed and ends.
      input!.state = input!.state === 'started' ? 'done' : 'unstarted';
      c.run = null;
      serverAppend(c);
      startNextInput(s);
      return;
    }
    case 'prepAbort': {
      run!.phase = 'queued';
      if (input!.state === 'preparing') input!.state = 'queued';
      serverAppend(c);
      return;
    }
    case 'grant': {
      // The first start grants the permit; the same run resumed keeps the one it has.
      if (input!.state === 'preparing') {
        input!.state = 'started';
        input!.freshStarts += 1;
      } else if (input!.state !== 'started') {
        c.run = null;
        startNextInput(s);
        return;
      }
      run!.phase = 'running';
      serverAppend(c);
      return;
    }
    case 'writeBegin': {
      // The worker has registered the write; the files on disk are between two versions.
      c.writing = run!.messageId;
      c.stream += 1;
      return;
    }
    case 'writeCommit': {
      commitWrite(c);
      return;
    }
    case 'runEnd': {
      input!.state = 'done';
      c.run = null;
      serverAppend(c);
      startNextInput(s);
      return;
    }
    case 'goalNext': {
      // The goal queues its next turn by itself; no user sent it and no copy shows it.
      addInput(c, { messageId: 'goal1', source: 'goal', sender: null, sourceKind: 'server', sourceRequestId: null, hidden: true });
      serverAppend(c);
      startNextInput(s);
      return;
    }
    case 'moveReady': {
      const move = c.move!;
      const manifest = deliverableInputs(c);
      for (const i of manifest) i.state = 'offered';
      serverAppend(c);
      move.stage = 'ready';
      move.packageVersion = c.seq;
      move.manifest = manifest.map((i) => i.messageId);
      move.ledger = [...c.ledger];
      move.readyAt = s.clock;
      return;
    }
    case 'moveFail': {
      closeMove(s, 'failed');
      startNextInput(s);
      return;
    }
    case 'advance': {
      s.clock += event.by;
      if (c.move?.stage === 'ready' && c.move.readyAt !== null && s.clock - c.move.readyAt >= DAY) {
        closeMove(s, 'superseded');
        startNextInput(s);
      }
      s.uploads = s.uploads.filter((u) => u.used || s.clock - u.at < WEEK);
      s.snapshots = { A: null, B: null };
      return;
    }
    case 'restart': {
      // The files of a write the worker did not finish are verified and get a version.
      commitWrite(c);
      if (run && run.phase !== 'held') {
        run.phase = 'queued';
        if (input!.state === 'preparing') input!.state = 'queued';
      }
      s.snapshots = { A: null, B: null };
      s.up = true;
      startNextInput(s);
      return;
    }
    case 'backup': {
      s.backup = { conv: clone(c), uploads: clone(s.uploads) };
      return;
    }
    case 'restore': {
      s.epoch += 1;
      s.conv = clone(s.backup!.conv);
      s.uploads = clone(s.backup!.uploads);
      s.snapshots = { A: null, B: null };
      const r = s.conv;
      commitWrite(r);
      if (r.writer.at === 'cloud') r.writer.fromBackup = true;
      if (r.writer.at === 'device') {
        r.writer.valid = false;
        r.writer.fromBackup = true;
      }
      closeMove(s, 'superseded');
      if (r.run) {
        const restored = inputOf(r, r.run.messageId);
        r.run.phase = 'queued';
        if (restored?.state === 'preparing') restored.state = 'queued';
      }
      s.uploads = s.uploads.filter((u) => !s.releasedUploads.some((x) => x.device === u.device && x.beginRequestId === u.beginRequestId) || u.used);
      // Every revocation is carried out again on the restored data before it is used.
      for (const revocation of s.revocations) {
        r.revokedInputs = r.revokedInputs.filter((x) => !(x.device === revocation.device && x.messageId === revocation.messageId));
        applyRevokeInput(s, revocation.device, { kind: 'revokeInput', requestId: '', ...revocation });
      }
      startNextInput(s);
      return;
    }
    case 'removeDevice': {
      s.paired[event.device] = false;
      if (c.move?.device === event.device) closeMove(s, 'superseded');
      if (c.writer.at === 'device' && c.writer.device === event.device) {
        // A position that came with a restored backup goes back to the cloud.
        if (c.writer.fromBackup) {
          c.writer = { at: 'cloud', fromBackup: true };
          c.locationRevision += 1;
        } else {
          c.writer.valid = false;
        }
        serverAppend(c);
      }
      startNextInput(s);
      return;
    }
  }
}

/** One step the server takes by itself. An event that is not enabled leaves the server as it is. */
export function serverEvent(server: Server, event: ServerEvent): Server {
  if (!eventEnabled(server, event)) return server;
  const next = clone(server);
  applyEvent(next, event);
  settleWrite(next.conv);
  return next;
}
