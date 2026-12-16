import { acknowledgement, act, copyCurrent, detach, drive, driveUpload, emptyDevice, headOp, inSidebar, listApart, nextId, noteUnpaired, onAnswer, onChunk, onLine, onList, queueOps, saveConclusion, shownMessages, takeFiles, takeReclaimed, tookKey, wantsRead } from './desktop.ts';
import { canRun, clone, emptyServer, handle, isCommand, serverEvent } from './server.ts';
import { DAY, DEVICES, HOUR, WEEK } from './types.ts';
import type { Action, Answer, Conversation, Device, DeviceId, Envelope, Input, Now, Request, Server, ServerEvent, SyncKind, Truth, World } from './types.ts';

export function emptyWorld(): World {
  return {
    server: emptyServer(),
    devices: { A: emptyDevice('A'), B: emptyDevice('B') },
    requests: [],
    replies: [],
    stable: {},
    deletedEpoch: null,
    violations: [],
    lastAnswer: null,
    attached: [],
    history: [],
    truths: { A: null, B: null },
    packages: {},
    promised: [],
    goalWaits: false,
    waitHeld: [],
    waitPaused: [],
  };
}

function without<T>(list: T[], index: number): T[] {
  return list.filter((_, i) => i !== index);
}

function withDevice(w: World, dev: Device): World {
  return { ...w, devices: { ...w.devices, [dev.id]: dev } };
}

function withViolations(w: World, found: string[]): World {
  return found.length > 0 ? { ...w, violations: [...w.violations, ...found] } : w;
}

const FINAL_MOVES = new Set(['completed', 'cancelled', 'superseded', 'failed']);

/** What an answer has to say about the conversation, read from the server by this file alone. */
function truthNow(s: Server, device: DeviceId): Now {
  const c = s.conv;
  const w = c.writer;
  let writer: Now['writer'] = 'none';
  if (w.at === 'cloud') writer = 'cloud';
  if (w.at === 'device') writer = w.valid ? (w.device === device ? 'caller' : 'other') : w.device === device ? 'callerStale' : 'stale';
  return {
    seq: c.seq,
    contentRevision: c.contentRevision,
    locationRevision: c.locationRevision,
    writer,
    fromBackup: (w.at === 'cloud' || w.at === 'device') && w.fromBackup,
    deleted: w.at === 'deleted',
  };
}

/** The inputs a copy has to show beside the message file: every one the conversation accepted and still waits on. */
function shownTruth(c: Conversation, leave: (i: Input) => boolean): Truth['inputs'] {
  return c.inputs
    .filter((i) => !c.ledger.includes(i.messageId) && !i.hidden && i.state !== 'withdrawn' && !(i.state === 'handed' && i.received) && !leave(i))
    .sort((a, b) => a.position - b.position)
    .map((i) => ({ messageId: i.messageId, state: i.state }));
}

/** What a snapshot built now for the device has to hold. */
function snapshotTruth(s: Server, device: DeviceId): Truth {
  const c = s.conv;
  return {
    version: { seq: c.seq, contentRevision: c.contentRevision },
    packageVersion: null,
    ledger: [...c.ledger],
    inputs: shownTruth(c, () => false),
    given: c.inputs
      .filter((i) => i.state === 'handed' && i.holder === device && !i.received && i.hasBody && i.handoff !== null && !c.ledger.includes(i.messageId))
      .map((i) => ({ messageId: i.messageId, attachments: i.attachments, handoff: i.handoff! })),
    run: c.run?.messageId ?? null,
    goal: c.goal === 'set',
    away: c.inputs.filter((i) => i.state === 'handed' && i.received && i.holder !== device).map((i) => i.messageId),
  };
}

function packageKey(device: DeviceId, requestId: string, packageVersion: number | null): string {
  return `${device}:${requestId}:${packageVersion}`;
}

/** What the package of the move that is now ready has to hold. Who gets which input is known once the move completes. */
function packageTruth(s: Server): Truth {
  const c = s.conv;
  return {
    version: null,
    packageVersion: c.move!.packageVersion,
    ledger: [...c.ledger],
    // The copy shows the conversation as it is once the move is complete: the held run has ended there.
    inputs: shownTruth(c, (i) => i.state === 'offered').map((i) => (i.state === 'started' ? { ...i, state: 'done' } : i)),
    given: [],
    run: null,
    goal: c.goal === 'set',
    away: [],
  };
}

/** Compares what a computer installed with what the server held when the snapshot or the package was made. */
function compareTruth(dev: Device, truth: Truth | null, what: string): string[] {
  const copy = dev.copy;
  if (!truth) return [`I9: ${dev.id} installed a ${what} no server made for it`];
  if (!copy) return [];
  const problems: string[] = [];
  if (truth.packageVersion !== null && copy.installedPackage !== truth.packageVersion) problems.push(`I9: ${dev.id} installed the package ${copy.installedPackage} and the completed one is ${truth.packageVersion}`);
  if (truth.version !== null && JSON.stringify(copy.version) !== JSON.stringify(truth.version)) problems.push(`I9: the ${what} ${dev.id} installed is of the version ${JSON.stringify(copy.version)}, made at ${JSON.stringify(truth.version)}`);
  if (JSON.stringify(copy.ledger) !== JSON.stringify(truth.ledger)) problems.push(`I9: the ${what} ${dev.id} installed has the messages ${copy.ledger.join(',')} and the server had ${truth.ledger.join(',')}`);
  const shown = copy.inputs.map((i) => ({ messageId: i.messageId, state: i.state }));
  if (JSON.stringify(shown) !== JSON.stringify(truth.inputs)) problems.push(`I9: the ${what} ${dev.id} installed shows the inputs ${JSON.stringify(shown)} and the server had ${JSON.stringify(truth.inputs)}`);
  if (truth.version !== null && copy.run !== truth.run) problems.push(`I9: the ${what} ${dev.id} installed shows the run of ${copy.run ?? 'nothing'} and the server ran ${truth.run ?? 'nothing'}`);
  if (copy.goal !== truth.goal) problems.push(`I9: the ${what} ${dev.id} installed shows the goal as ${copy.goal} and the server had ${truth.goal}`);
  for (const g of truth.given) {
    if (!dev.took.includes(tookKey(g.handoff, g.messageId))) problems.push(`I9: ${g.messageId} was handed to ${dev.id} and the ${what} did not give it`);
  }
  return problems;
}

/** Checks what one answer of the server has to keep, and records what later answers are compared with. */
function audit(w: World, before: Server, device: DeviceId, request: Request, answer: Answer): World {
  const after = w.server;
  const violations = [...w.violations];
  let stable = w.stable;
  let truths = w.truths;
  let packages = w.packages;
  let promised = w.promised;
  let goalWaits = w.goalWaits;
  let waitHeld = w.waitHeld;
  let waitPaused = w.waitPaused;
  if (answer.type === 'ok' && !answer.replayed && answer.outcome.result === 'accepted') {
    // A stop acts only when the run the user saw is still the active one (design §3.7).
    const acted = request.kind === 'stop' && request.seen === (before.conv.run?.messageId ?? null);
    if (acted && before.conv.goal === 'set') goalWaits = true;
    // The user's own send, goal, continue or handoff to the cloud ends the pause (design §3.3).
    if (request.kind === 'goalSet' || request.kind === 'continue' || request.kind === 'send' || request.kind === 'toCloud') {
      goalWaits = false;
      waitPaused = [];
    }
    // Continuing sends on what waits unstarted for the user in the cloud (design §4.5).
    if (request.kind === 'continue') {
      const unstarted = before.conv.inputs.filter((i) => i.state === 'unstarted').map((i) => i.messageId);
      waitHeld = waitHeld.filter((m) => !unstarted.includes(m));
    }
  }
  if (answer.type === 'ok' || answer.type === 'result' || answer.type === 'list') {
    const truth = JSON.stringify(truthNow(after, device));
    if (JSON.stringify(answer.now) !== truth) violations.push(`I3: a ${request.kind} answer says ${JSON.stringify(answer.now)} while the conversation is ${truth}`);
  }
  if (answer.type === 'chunk' && request.kind === 'snapshot' && request.offset === 0) {
    truths = { ...truths, [device]: snapshotTruth(after, device) };
  }
  if (answer.type === 'result' && request.kind === 'result') {
    // A later read of a recorded command's result gives the outcome its first answer gave, and the input as it is.
    const key = `recorded:${after.epoch}:${device}:${request.requestId}`;
    if (stable[key] !== undefined && (!answer.known || JSON.stringify(answer.outcome) !== stable[key])) {
      violations.push(`I3: the result of ${request.requestId} reads ${answer.known ? JSON.stringify(answer.outcome) : 'unknown'} after ${stable[key]}`);
    }
    const state = after.conv.inputs.find((i) => i.messageId === request.messageId)?.state ?? null;
    if (answer.input !== state) violations.push(`I3: the result of ${request.requestId} says its input is ${answer.input} while it is ${state}`);
  }
  if (answer.type === 'ok' && isCommand(request)) {
    const messageId = 'messageId' in request ? request.messageId : null;
    const state = after.conv.inputs.find((i) => i.messageId === messageId)?.state ?? null;
    if (answer.input !== state) violations.push(`I3: a ${request.kind} answer says its input is ${answer.input} while it is ${state}`);
    const packageVersion = after.conv.move?.packageVersion ?? null;
    if (answer.packageVersion !== packageVersion) violations.push(`I3: a ${request.kind} answer gives the package ${answer.packageVersion} while it is ${packageVersion}`);
    const final = request.kind !== 'moveBackComplete' || FINAL_MOVES.has(answer.outcome.move ?? '');
    if (final) {
      const key = `${after.epoch}:${device}:${request.requestId}`;
      const text = JSON.stringify(answer.outcome);
      if (stable[key] === undefined) stable = { ...stable, [key]: text };
      else if (stable[key] !== text) violations.push(`I3: ${request.kind} ${request.requestId} answered ${text} after ${stable[key]}`);
      // A completion that does not finish the move is answered and not appended (design §3.8): its result reads unknown.
      const recorded = `recorded:${key}`;
      if (stable[recorded] === undefined && after.conv.requests.some((r) => r.device === device && r.requestId === request.requestId)) stable = { ...stable, [recorded]: text };
    }
    if (request.kind === 'revokeInput' && (answer.outcome.revoke === 'withdrawn' || answer.outcome.revoke === 'neverReceived') && !promised.includes(request.messageId)) {
      promised = [...promised, request.messageId];
    }
    const created = before.conv.inputs.filter((i) => i.sourceKind === 'create').map((i) => i.messageId);
    const more = before.conv.inputs.some((i) => i.sourceKind !== 'create') || before.conv.ledger.some((m) => !created.includes(m)) || before.conv.goal === 'set';
    if (request.kind === 'revokeInput' && more && before.conv.writer.at !== 'deleted' && after.conv.writer.at === 'deleted') {
      violations.push('I4: a revoke removed a conversation that holds more than its create request');
    }
    if (request.kind === 'moveBackComplete' && answer.outcome.move === 'completed' && !answer.replayed && before.conv.move) {
      const move = before.conv.move;
      const handoff = `${device}:${move.requestId}`;
      const handed = after.conv.inputs
        .filter((i) => i.state === 'handed' && before.conv.inputs.find((b) => b.messageId === i.messageId)?.state !== 'handed')
        .map((i) => i.messageId);
      const manifest = move.manifest.map((g) => g.messageId);
      if (JSON.stringify([...handed].sort()) !== JSON.stringify([...manifest].sort())) violations.push(`I6: handed ${handed.join(',')} with the manifest ${manifest.join(',')}`);
      const given = after.conv.inputs.filter((i) => i.state === 'handed' && i.holder === device && i.handoff === handoff && !i.received);
      const key = packageKey(device, move.requestId, move.packageVersion);
      const made = packages[key];
      if (made) packages = { ...packages, [key]: { ...made, given: given.map((i) => ({ messageId: i.messageId, attachments: i.attachments, handoff })) } };
    }
    const op = w.devices[device].ops.find((o) => o.requestId === request.requestId || o.completeRequestId === request.requestId);
    const changed = !answer.replayed && answer.outcome.result === 'accepted' && JSON.stringify(before.conv) !== JSON.stringify(after.conv);
    if (op && changed && op.basis !== null && op.basis !== after.epoch) {
      violations.push(`I5: the server accepted a ${request.kind} the user made on a copy of data line ${op.basis}`);
    }
    if (request.kind === 'stop' && !answer.replayed && answer.outcome.stopped === true && op && op.seen !== (before.conv.run?.messageId ?? null)) {
      violations.push(`I7: a stop ended the run of ${before.conv.run?.messageId}; the copy the user stopped showed ${op.seen ?? 'no run'}`);
    }
  }
  return noteDeletion({ ...w, stable, violations, truths, packages, promised, goalWaits, waitHeld, waitPaused });
}

function noteDeletion(w: World): World {
  if (w.server.conv.writer.at === 'deleted' && w.deletedEpoch !== w.server.epoch) return { ...w, deletedEpoch: w.server.epoch };
  return w;
}

function call(w: World, dev: Device, request: Request): { world: World; answer: Answer } {
  const before = w.server;
  const { server, answer } = handle(before, dev.id, dev.epoch ?? -1, dev.pairing, request);
  return { world: audit({ ...w, server }, before, dev.id, request, answer), answer };
}

/** The consents whose local run has not started yet: on a new data line each covers that one run. */
function pendingConsents(dev: Device): Record<string, number> {
  const consented: Record<string, number> = {};
  for (const o of dev.ops) if (!o.closed && o.kind === 'localRun' && o.state === 'permit' && o.messageId && (dev.consented[o.messageId] ?? 0) > 0) consented[o.messageId] = 1;
  return consented;
}

function applyEvent(w: World, event: ServerEvent): World | null {
  const before = w.server;
  const server = serverEvent(before, event);
  if (server === before) return null;
  let next: World = { ...w, server };
  if (event.type === 'grant') {
    const run = before.conv.run;
    const input = before.conv.inputs.find((i) => i.messageId === run?.messageId);
    if (input?.state === 'preparing' && before.conv.inputs.some((i) => i.state === 'queued' && i.position < input.position)) {
      next = withViolations(next, [`I7: ${input.messageId} started before an earlier input`]);
    }
    // A launch starts a run from the beginning, or resumes the same run from every write it committed.
    for (const was of before.conv.inputs) {
      const now = server.conv.inputs.find((i) => i.messageId === was.messageId);
      const added = now?.launches.slice(was.launches.length) ?? [];
      for (const l of added) {
        const last = was.launches.at(-1);
        const fresh = l.mode === 'new' && last === undefined && l.at === 0;
        const resumed = l.mode === 'resume' && last !== undefined && l.runId === last.runId && l.at === was.steps;
        if (!fresh && !resumed) next = withViolations(next, [`I1: ${was.messageId} was launched as ${l.mode} from ${l.at} after ${was.steps} committed writes`]);
        if (l.mode === 'new' && (w.waitHeld.includes(was.messageId) || w.waitPaused.includes(was.messageId))) {
          next = withViolations(next, [`I7: ${was.messageId} waits for the user and started in the cloud without the user sending it on`]);
        }
      }
    }
  }
  if (event.type === 'moveReady') {
    // A package goes with the backups taken while it is ready, so what it has to give is kept by its key.
    const move = server.conv.move!;
    if (move.device !== 'Z') next = { ...next, packages: { ...next.packages, [packageKey(move.device, move.requestId, move.packageVersion)]: packageTruth(server) } };
  }
  if (event.type === 'goalNext' && w.goalWaits) next = withViolations(next, ['I7: the goal queued a turn while it waits for the user']);
  if (event.type === 'restore' || event.type === 'undoRestore') {
    // Executions are counted per data line. A consent whose local run has not started yet covers that run on the new line.
    const devices = { ...next.devices };
    for (const id of DEVICES) devices[id] = { ...devices[id], execs: {}, consented: pendingConsents(devices[id]) };
    // What waits for the user is read again from the data the server now holds.
    next = { ...next, devices, goalWaits: false, waitHeld: [], waitPaused: [] };
  }
  if (event.type === 'pair') {
    // The user pairs the computer again: it is a new device to the server, on a connection made with the new credentials.
    const dev = clone(next.devices[event.device]);
    dev.pairing = server.pairing[event.device];
    dev.unpaired = false;
    dev.listed = null;
    dev.reading = null;
    // Runs are counted per data line, and the new identity is a new one.
    dev.execs = {};
    dev.consented = pendingConsents(dev);
    next = withDevice(closeConnection(next, dev), dev);
  }
  return noteDeletion(next);
}

/** The request a computer writes for one of its reads and syncs, or null when it has none to write. */
function syncRequest(dev: Device, kind: SyncKind): Request | null {
  if (dev.conn !== 'home' || dev.unpaired) return null;
  const copy = dev.copy;
  switch (kind) {
    case 'list':
      return { kind: 'list' };
    case 'read': {
      if (wantsRead(dev)) return { kind: 'snapshot', offset: dev.reading?.received ?? 0 };
      return acknowledgement(dev);
    }
    case 'mirror': {
      if (!copy || !copy.writable || copy.detached || queueOps(dev).length > 0) return null;
      if (!copy.linked) {
        dev.copy = { ...copy, mirrorSent: true };
        return { kind: 'mirrorFirst', requestId: nextId(dev, 'f') };
      }
      return { kind: 'mirror', ledger: copy.ledger };
    }
    case 'reclaim': {
      const now = dev.listed?.now;
      if (!copy || !copy.linked || !now || queueOps(dev).length > 0) return null;
      const open = now.fromBackup || now.writer === 'stale' || now.writer === 'callerStale';
      if (copy.writable && open) return { kind: 'reclaim', requestId: nextId(dev, 'q') };
      // This computer handed the conversation to the cloud after the backup was taken.
      if (!copy.writable && now.writer === 'callerStale' && now.fromBackup) return { kind: 'release', requestId: nextId(dev, 'q') };
      return null;
    }
  }
}

/** What a computer does with the answer to one of its reads and syncs. Returns what the invariants found. */
function syncAnswer(w: World, dev: Device, request: Request, answer: Answer): { found: string[]; truths: World['truths'] } {
  const copy = dev.copy;
  let truths = w.truths;
  if (answer.type === 'error' && answer.code === 'notPaired') noteUnpaired(dev);
  switch (request.kind) {
    case 'list':
      if (answer.type === 'list') onList(dev, answer.exists, answer.now);
      return { found: [], truths };
    case 'snapshot': {
      if (!onChunk(dev, request.offset, answer)) return { found: [], truths };
      const found = compareTruth(dev, truths[dev.id], 'snapshot');
      dev.away = truths[dev.id]?.away ?? [];
      truths = { ...truths, [dev.id]: null };
      return { found, truths };
    }
    case 'inputsReceived':
      if (answer.type === 'ack' && answer.accepted && copy) {
        dev.copy = { ...copy, inputs: copy.inputs.map((i) => (request.messageIds.includes(i.messageId) && i.handoff === request.handoff ? { ...i, received: true } : i)) };
      }
      return { found: [], truths };
    case 'attachmentsGet': {
      if (answer.type !== 'file') return { found: [], truths };
      const problem = takeFiles(dev, request.handoff, request.messageId, answer.found);
      return { found: problem ? [`I2: ${problem}`] : [], truths };
    }
    case 'mirrorFirst':
      if (answer.type !== 'ok' || !copy) return { found: [], truths };
      if (answer.outcome.result === 'accepted') dev.copy = { ...copy, linked: true, epoch: dev.epoch, pairing: dev.pairing, locationRevision: answer.now.locationRevision };
      else {
        dev.copy = detach(copy);
        listApart(dev, answer.now);
      }
      return { found: [], truths };
    case 'reclaim':
      if (answer.type !== 'ok' || !copy) return { found: [], truths };
      dev.listed = null;
      if (answer.outcome.place === 'taken') takeReclaimed(dev, answer.now, answer.outcome.handed ?? []);
      else if (answer.outcome.place === 'elsewhere') dev.copy = { ...copy, writable: false, epoch: dev.epoch, pairing: dev.pairing };
      // The conversation went on in the cloud, or is gone: what this computer wrote stays here. A copy that only
      // shows the conversation stays as it is.
      else if (copy.writable) {
        dev.copy = detach(copy);
        listApart(dev, answer.now);
      }
      return { found: [], truths };
    case 'release':
      if (answer.type === 'ok') dev.listed = null;
      return { found: [], truths };
    default:
      return { found: [], truths };
  }
}

function inFlight(w: World, d: DeviceId, opId: string): boolean {
  return w.requests.some((r) => r.from === d && r.opId === opId) || w.replies.some((r) => r.to === d && r.opId === opId);
}

function sameEnvelope(a: Envelope, b: Envelope): boolean {
  return a.from === b.from && a.epoch === b.epoch && a.pairing === b.pairing && JSON.stringify(a.body) === JSON.stringify(b.body);
}

function remember(w: World, env: Envelope): World {
  return w.history.some((h) => sameEnvelope(h, env)) ? w : { ...w, history: [...w.history, env] };
}

/** The server decides a request; its answer travels back when the connection of the request is still open. */
function serve(w: World, env: Envelope): World {
  const before = w.server;
  const { server, answer } = handle(before, env.from, env.epoch, env.pairing, env.body);
  const next = audit({ ...w, server }, before, env.from, env.body, answer);
  const dev = next.devices[env.from];
  const open = dev.conn === 'home' && dev.session === env.session;
  const replies = open ? [...next.replies, { to: env.from, epoch: env.epoch, session: env.session, opId: env.opId, request: env.body, answer }] : next.replies;
  return { ...next, replies, lastAnswer: answer };
}

/** A connection that ends takes the answers on their way to this computer with it. */
function closeConnection(w: World, dev: Device): World {
  dev.session += 1;
  return { ...w, replies: w.replies.filter((r) => r.to !== dev.id) };
}

function idsOf(dev: Device): Set<string> {
  const ids = new Set<string>();
  for (const h of dev.held) ids.add(h.messageId);
  for (const r of dev.returned) ids.add(r.messageId);
  for (const m of dev.messages) ids.add(m.messageId);
  // A record that acknowledges inputs holds no content of them: the rows do.
  for (const o of dev.ops) if (!o.closed) for (const row of o.pkg?.rows ?? []) ids.add(row.messageId);
  return ids;
}

/** A user's action: what it creates is remembered as written here, what it removes as given up knowingly. */
function userAct(w: World, d: DeviceId, a: Action): World | null {
  const before = w.devices[d];
  const dev = clone(before);
  const mayCreate = w.server.conv.writer.at === 'none' && DEVICES.every((id) => w.devices[id].copy === null && w.devices[id].ops.length === 0);
  let changed = act(dev, a, mayCreate);
  let next = w;
  if (a.t === 'quit') {
    // Closing the application ends its connection and forgets what was only in memory.
    const pending = w.replies.some((r) => r.to === d) || w.requests.some((r) => r.from === d && r.session === dev.session);
    if (pending || dev.listed !== null) {
      dev.listed = null;
      next = closeConnection(next, dev);
      changed = true;
    }
  }
  if (!changed) return null;
  const had = idsOf(before);
  const has = idsOf(dev);
  let attached = next.attached;
  for (const m of dev.messages) {
    if (had.has(m.messageId)) continue;
    dev.wrote.push(m.messageId);
    if (m.attachments && !attached.includes(m.messageId)) attached = [...attached, m.messageId];
  }
  for (const id of had) if (!has.has(id) && !dev.gone.includes(id) && !(dev.execs[id] > 0)) dev.gone.push(id);
  // A task the user sends again with changed files gives up the message it replaces.
  for (const o of dev.ops) {
    if (o.kind === 'revoke' && o.then === 'replace' && o.messageId && !before.ops.some((b) => b.id === o.id) && !dev.gone.includes(o.messageId)) dev.gone.push(o.messageId);
  }
  // What the user's own action takes out of the message file is given up knowingly as well.
  for (const id of before.copy?.ledger ?? []) if (!dev.copy?.ledger.includes(id) && !dev.gone.includes(id)) dev.gone.push(id);
  if (a.t === 'resolve' && a.choice === 'abandon') {
    const messageId = dev.ops.find((o) => o.id === a.opId)?.messageId;
    if (messageId && !dev.gone.includes(messageId)) dev.gone.push(messageId);
  }
  // The user sends on a held message: it waits for the user no more.
  let { waitHeld, waitPaused } = next;
  if (a.t === 'dispatchHeld') {
    const sent = dev.held.find((h) => h.state === 'dispatching' && before.held.some((b) => b.messageId === h.messageId && b.state === 'held'));
    if (sent) {
      waitHeld = waitHeld.filter((m) => m !== sent.messageId);
      waitPaused = waitPaused.filter((m) => m !== sent.messageId);
    }
  }
  // A returned message the user drops, or sends again under a new id, is no longer held under its old id,
  // also when the message list still shows that it was sent earlier.
  if (a.t === 'dropReturned' || a.t === 'sendReturned') {
    for (const r of before.returned) if (!dev.returned.some((x) => x.messageId === r.messageId) && !dev.gone.includes(r.messageId)) dev.gone.push(r.messageId);
  }
  // A copy the server does not share is deleted here at once; the server's conversation, if any, stays.
  if (a.t === 'deleteConversation' && before.copy !== null && dev.copy === null) giveUpWritten(dev);
  return withDevice({ ...next, attached, waitHeld, waitPaused }, dev);
}

/** The user deleted the conversation here, and with it every message written in it. */
function giveUpWritten(dev: Device): void {
  for (const m of dev.wrote) if (!dev.gone.includes(m)) dev.gone.push(m);
}

/** The deletion the user confirmed has removed the conversation on the server and here. */
function markErased(dev: Device): void {
  dev.erased = true;
  dev.erasedOn = { epoch: dev.epoch!, pairing: dev.pairing };
  giveUpWritten(dev);
}

/** Whether a record that closed in this step ended in the deletion the user confirmed. */
function erasedBy(before: Device, dev: Device, answer: Answer | null): boolean {
  for (const op of dev.ops) {
    const was = before.ops.find((o) => o.id === op.id);
    if (!was || was.closed || !op.closed) continue;
    if (op.kind === 'revoke' && op.then === 'dropLocal' && dev.copy === null) {
      // Closed off its own line, the delete removed only what is here: the server keeps the conversation.
      if (op.epoch === dev.epoch && op.pairing === dev.pairing) return true;
      giveUpWritten(dev);
      continue;
    }
    // After a restart the record ends with the conclusion it saved before the application closed.
    const ended = was.conclusion?.answer ?? answer;
    if (op.kind === 'deleteConversation' && ended?.type === 'ok' && ended.outcome.deletion !== null && ended.outcome.deletion !== 'refused') return true;
  }
  return false;
}

function reply(w: World, n: number): World | null {
  const r = w.replies[n];
  if (!r) return null;
  const next = { ...w, replies: without(w.replies, n) };
  const current = w.devices[r.to];
  // An answer reaches the computer only over the connection that carried its request.
  if (current.conn !== 'home' || current.epoch !== r.epoch || current.session !== r.session) return next;
  const lost = r.answer.type === 'error' && r.answer.code === 'dataEpochChanged';
  if (r.opId === 'sync:list' && !lost) {
    // A list answer sets fields of the computer itself; one that changes none leaves the computer as it was.
    const listed = { ...current };
    syncAnswer(next, listed, r.request, r.answer);
    const fields = Object.keys(listed) as Array<keyof Device>;
    const same = fields.every((k) => listed[k] === current[k] || JSON.stringify(listed[k]) === JSON.stringify(current[k]));
    return withDevice(next, same ? current : listed);
  }
  const dev = clone(current);
  if (r.answer.type === 'error' && r.answer.code === 'dataEpochChanged') {
    dev.conn = 'off';
    return withDevice(closeConnection(next, dev), dev);
  }
  if (r.opId.startsWith('sync:')) {
    const { found, truths } = syncAnswer(next, dev, r.request, r.answer);
    return withViolations({ ...withDevice(next, dev), truths }, found);
  }
  const problem = onAnswer(dev, r.opId, r.request, r.answer);
  const problems = problem ? [`I10: ${problem}`] : [];
  // A task sent again with changed files is a message the user wrote.
  if (current.ops.find((o) => o.id === r.opId)?.then === 'replace') {
    for (const m of dev.messages) if (!current.messages.some((x) => x.messageId === m.messageId) && !dev.wrote.includes(m.messageId)) dev.wrote.push(m.messageId);
  }
  if (erasedBy(current, dev, r.answer)) markErased(dev);
  const installed = dev.copy?.installedPackage ?? null;
  if (installed !== null && installed !== (current.copy?.installedPackage ?? null) && r.epoch === w.server.epoch) {
    dev.away = [];
    const completed = w.server.conv.closedMoves.find((m) => m.device === dev.id && m.end === 'completed' && m.packageVersion === installed);
    if (!completed) problems.push(`I5: ${dev.id} installed a package that was not the completed one`);
    else problems.push(...compareTruth(dev, next.packages[packageKey(dev.id, completed.requestId, installed)] ?? null, 'package'));
  }
  return withViolations(withDevice(next, dev), problems);
}

/** One step of the world. Returns null when the action is not available or changes nothing. */
export function step(w: World, a: Action): World | null {
  const next = stepOnce(w, a);
  return next && noteWaits(noteGoal(w, noteOwn(w, next)));
}

/** Adds what waits for the user now: messages held on a computer not to run by themselves, and the paused queue. */
function noteWaits(w: World): World {
  let waitHeld = w.waitHeld;
  let waitPaused = w.waitPaused;
  for (const id of DEVICES) {
    for (const h of w.devices[id].held) if (!h.auto && !waitHeld.includes(h.messageId)) waitHeld = [...waitHeld, h.messageId];
  }
  const c = w.server.conv;
  if (c.paused) {
    for (const i of c.inputs) if (i.state === 'queued' && !i.hidden && !waitPaused.includes(i.messageId)) waitPaused = [...waitPaused, i.messageId];
  }
  return waitHeld === w.waitHeld && waitPaused === w.waitPaused ? w : { ...w, waitHeld, waitPaused };
}

/** The goal waits for the user once the message that set it will not run in the cloud. */
function noteGoal(before: World, w: World): World {
  if (w.server.conv.goal !== 'set' || w.goalWaits || w.server.epoch !== before.server.epoch) return w;
  const objective = (c: World): string | null => c.server.conv.inputs.filter((i) => i.sourceKind === 'goalSet').at(-1)?.state ?? null;
  const now = objective(w);
  const left = now === 'withdrawn' || now === 'handed' || now === 'unstarted';
  return left && objective(before) !== now ? { ...w, goalWaits: true } : w;
}

/** Remembers what the message file of a conversation each computer writes holds, per data line of the computer. */
function noteOwn(before: World, w: World): World {
  let devices = w.devices;
  for (const id of DEVICES) {
    const dev = devices[id];
    const own = dev.epoch !== before.devices[id].epoch || dev.erased ? [] : dev.own;
    const added = dev.copy?.writable ? dev.copy.ledger.filter((m) => !own.includes(m)) : [];
    if (own === dev.own && added.length === 0) continue;
    devices = { ...devices, [id]: { ...dev, own: [...own, ...added] } };
  }
  return devices === w.devices ? w : { ...w, devices };
}

function stepOnce(w: World, a: Action): World | null {
  switch (a.t) {
    case 'serve': {
      const env = w.requests[a.n];
      if (!env) return null;
      return serve({ ...w, requests: without(w.requests, a.n) }, env);
    }
    case 'replay': {
      const env = w.history[a.n];
      if (!env || w.requests.some((r) => sameEnvelope(r, env))) return null;
      return serve(w, env);
    }
    case 'loseRequest':
      return w.requests[a.n] ? { ...w, requests: without(w.requests, a.n) } : null;
    case 'loseReply':
      return w.replies[a.n] ? { ...w, replies: without(w.replies, a.n) } : null;
    case 'reply':
      return reply(w, a.n);
    case 'replyQuit': {
      const r = w.replies[a.n];
      if (!r) return null;
      const current = w.devices[r.to];
      const reaches = current.conn === 'home' && current.epoch === r.epoch && current.session === r.session;
      const dev = clone(current);
      const replied = reaches && saveConclusion(dev, r.opId, r.request, r.answer) ? withDevice({ ...w, replies: without(w.replies, a.n) }, dev) : reply(w, a.n)!;
      return userAct(replied, r.to, { t: 'quit', d: r.to }) ?? replied;
    }
    case 'event':
      return applyEvent(w, a.event);
    case 'raw': {
      const { world, answer } = call(w, { ...w.devices[a.d], epoch: w.server.epoch }, a.body);
      return { ...world, lastAnswer: answer };
    }
    case 'connect': {
      const current = w.devices[a.d];
      const epoch = a.to === 'home' ? w.server.epoch : a.to === 'away' ? -1 : current.epoch;
      if (current.conn === a.to && current.epoch === epoch) return null;
      const dev = clone(current);
      dev.conn = a.to;
      if (epoch !== dev.epoch) {
        // What this computer knew about the conversation belongs to the line it was read on.
        dev.knownDeleted = false;
        dev.listed = null;
        dev.reading = null;
        dev.newest = null;
        dev.erased = false;
      }
      dev.epoch = epoch;
      return withDevice(closeConnection(w, dev), dev);
    }
    case 'list':
    case 'read':
    case 'mirror':
    case 'reclaim': {
      const opId = `sync:${a.t}`;
      if (inFlight(w, a.d, opId)) return null;
      // Writing a read or a sync changes at most the counter of request ids and the copy, which it replaces.
      const before = w.devices[a.d];
      const dev = { ...before };
      const request = syncRequest(dev, a.t);
      if (!request) return null;
      const env: Envelope = { from: a.d, epoch: dev.epoch ?? -1, pairing: dev.pairing, session: dev.session, opId, body: request };
      const kept = dev.counter === before.counter && dev.copy === before.copy ? before : dev;
      return { ...withDevice(w, kept), requests: [...w.requests, env] };
    }
    case 'reclaimHere': {
      // The user takes a conversation the server shows on a computer that no longer holds it validly (design Q8).
      const opId = 'sync:reclaim';
      const before = w.devices[a.d];
      const copy = before.copy;
      const now = before.listed?.now;
      if (inFlight(w, a.d, opId) || before.conn !== 'home' || before.unpaired || !copy || !copy.linked || copy.writable || !copyCurrent(before)) return null;
      if (now?.writer !== 'stale' || queueOps(before).length > 0) return null;
      const dev = { ...before };
      const env: Envelope = { from: a.d, epoch: dev.epoch ?? -1, pairing: dev.pairing, session: dev.session, opId, body: { kind: 'reclaim', requestId: nextId(dev, 'q') } };
      return { ...withDevice(w, dev), requests: [...w.requests, env] };
    }
    case 'drive':
    case 'driveUpload': {
      const before = w.devices[a.d];
      // A computer with no record to drive has nothing to do.
      const idle = a.t === 'drive' ? queueOps(before).length === 0 : !before.ops.some((o) => !o.closed && (o.kind === 'releaseUpload' || (o.kind === 'backupSaved' && o.state === 'asked')));
      if (idle) return null;
      const dev = clone(before);
      const result = a.t === 'drive' ? drive(dev) : driveUpload(dev);
      if (!result.changed) return null;
      if (erasedBy(before, dev, null)) markErased(dev);
      const next = withDevice(w, dev);
      if (!result.request || result.opId === null) return next;
      const env: Envelope = { from: a.d, epoch: dev.epoch ?? -1, pairing: dev.pairing, session: dev.session, opId: result.opId, body: result.request };
      return remember({ ...next, requests: [...next.requests, env] }, env);
    }
    default:
      return userAct(w, a.d, a);
  }
}

/** Whether the computer still has the message an input handover gave it, or gave it up knowingly. */
function holds(dev: Device, messageId: string, handoff: string | null): boolean {
  if (dev.copy?.ledger.includes(messageId) || dev.gone.includes(messageId) || dev.execs[messageId] > 0) return true;
  if (dev.returned.some((r) => r.messageId === messageId)) return true;
  if (dev.held.some((h) => h.messageId === messageId && h.handoff === handoff)) return true;
  return dev.ops.some((o) => !o.closed && (o.pkg?.rows ?? []).some((h) => h.messageId === messageId && h.handoff === handoff));
}

/** The invariants every reachable state keeps. Returns a description of each one that is broken. */
export function check(w: World): string[] {
  const problems = [...w.violations];
  const s = w.server;
  const c = s.conv;
  const ids = new Set<string>(c.inputs.map((i) => i.messageId));
  for (const id of DEVICES) for (const m of Object.keys(w.devices[id].execs)) ids.add(m);
  for (const messageId of ids) {
    const input = c.inputs.find((i) => i.messageId === messageId);
    let starts = input?.launches.filter((l) => l.mode === 'new').length ?? 0;
    // A computer the server removed runs on a data line of its own, which the server's no longer is.
    for (const id of DEVICES) if (s.paired[id]) starts += (w.devices[id].execs[messageId] ?? 0) - (w.devices[id].consented[messageId] ?? 0);
    if (starts > 1) problems.push(`I1: ${messageId} started ${starts} times from its original message`);
    const launches = input?.launches ?? [];
    if (launches.length > 0 && launches[0].mode !== 'new') problems.push(`I1: ${messageId} resumed a run that never started`);
    launches.forEach((l, n) => {
      if (n > 0 && l.at < launches[n - 1].at) problems.push(`I1: ${messageId} resumed from before a write it had committed`);
    });
  }
  for (const r of c.revokedInputs) {
    const input = c.inputs.find((i) => i.messageId === r.messageId);
    if (r.revoke !== 'committed' && input && input.launches.length > 0) problems.push(`I1: ${r.messageId} ran in the cloud after the answer ${r.revoke}`);
  }
  for (const m of w.promised) {
    const input = c.inputs.find((i) => i.messageId === m);
    if (input && input.launches.length > 0) problems.push(`I1: ${m} ran in the cloud after a revoke was answered that it never would`);
  }
  for (const i of c.inputs) {
    const returnable = i.state === 'queued' || i.state === 'preparing' || i.state === 'unstarted' || i.state === 'offered';
    const kept = i.hasBody || c.ledger.includes(i.messageId);
    if ((returnable || (i.state === 'handed' && !i.received)) && !kept) problems.push(`I2: the content of ${i.messageId} (${i.state}) is gone`);
    if (i.state === 'handed' && i.received && !kept && (i.holder === 'A' || i.holder === 'B') && s.paired[i.holder]) {
      const holder = w.devices[i.holder];
      if (holder.epoch === s.epoch && holder.pairing === s.pairing[i.holder] && !holder.erased && !holds(holder, i.messageId, i.handoff)) {
        problems.push(`I2: ${i.messageId} is acknowledged by ${i.holder}, and neither the server nor ${i.holder} has its content`);
      }
    }
    if (i.state === 'offered' && c.move?.stage !== 'ready') problems.push(`I6: ${i.messageId} is offered with no package`);
    if ((i.state === 'preparing' || i.state === 'started') && c.run?.messageId !== i.messageId) problems.push(`${i.messageId} is ${i.state} with no run`);
    const waiting = (i.state === 'queued' && !i.hidden) || i.state === 'preparing' || i.state === 'unstarted';
    if (waiting && c.move?.stage === 'ready') problems.push(`I6: the package leaves out ${i.messageId} (${i.state})`);
    if ((waiting || i.state === 'offered') && c.writer.at === 'device' && c.writer.valid) problems.push(`I2: ${i.messageId} stays ${i.state} on the server while the conversation is on a computer`);
  }
  if (c.run) {
    const input = c.inputs.find((i) => i.messageId === c.run!.messageId);
    const allowed = { queued: ['queued', 'started'], slot: ['preparing', 'started'], running: ['started'], held: ['started'] }[c.run.phase];
    if (!input || !allowed.includes(input.state)) problems.push(`a ${c.run.phase} run on the ${input?.state ?? 'missing'} input ${c.run.messageId}`);
    if (c.run.phase === 'held' && !c.move) problems.push('a run is held with no move back');
  }
  for (const id of c.ledger) if (!c.disk.includes(id)) problems.push(`I9: the message file is listed with ${id}, which no worker wrote`);
  if (canRun(s) && c.run === null && c.inputs.some((i) => i.state === 'queued')) problems.push('I7: a queued input has no run while the queue can run');
  if (c.writer.at === 'deleted' && (c.run !== null || c.move !== null)) problems.push('I8: a deleted conversation has a run or a move back');
  if (w.deletedEpoch === s.epoch && c.writer.at !== 'deleted') problems.push('I8: a deleted conversation is back on the server');
  const otherFiles = s.folder.filter((f) => f.conversation === 'other').map((f) => f.put);
  const otherUploads = s.uploads.filter((u) => u.conversation === 'other').map((u) => u.beginRequestId);
  if (!otherFiles.includes('other0') || otherUploads.some((id) => !otherFiles.includes(id))) problems.push('I4: a file of another conversation was removed');
  for (const id of DEVICES) {
    const dev = w.devices[id];
    const copy = dev.copy;
    if (copy && copy.linked && copy.writable && copy.epoch === s.epoch && copy.pairing === s.pairing[id] && s.paired[id]) {
      const writer = c.writer;
      const here = writer.at === 'device' && writer.device === id && writer.valid;
      const open = (writer.at === 'cloud' || writer.at === 'device') && writer.fromBackup;
      const stale = writer.at === 'device' && !writer.valid;
      if (!here && !open && !stale && writer.at !== 'deleted' && writer.at !== 'none') problems.push(`I5: ${id} writes a conversation the server has elsewhere`);
    }
    if (dev.knownDeleted && dev.epoch === s.epoch && copy?.linked) problems.push(`I8: ${id} lists a conversation it knows is deleted`);
    if (dev.erased && (copy !== null || dev.held.length > 0 || dev.returned.length > 0 || dev.messages.length > 0)) {
      const left = [...dev.held, ...dev.returned, ...dev.messages].map((x) => x.messageId);
      problems.push(`I8: ${id} deleted the conversation and still shows ${left.join(',') || 'its copy'}`);
    }
    const on = dev.erasedOn;
    if (on && on.epoch === s.epoch && on.pairing === dev.pairing && copy?.linked && copy.epoch === on.epoch && copy.pairing === on.pairing) {
      problems.push(`I8: ${id} shows again the conversation it deleted on this data line`);
    }
    for (const m of dev.messages) {
      if (m.mark === 'sending' && !dev.ops.some((o) => !o.closed && o.messageId === m.messageId)) problems.push(`I10: ${m.messageId} on ${id} shows as sending with no record`);
    }
    if (!dev.erased) {
      for (const m of dev.wrote) {
        if (dev.gone.includes(m) || dev.messages.some((x) => x.messageId === m) || dev.returned.some((x) => x.messageId === m)) continue;
        problems.push(`I10: the message ${m} the user wrote on ${id} is gone, and the user did not give it up`);
      }
      if (dev.epoch === s.epoch && c.writer.at !== 'deleted') {
        for (const m of dev.own) {
          if (dev.gone.includes(m) || dev.copy?.ledger.includes(m) || c.ledger.includes(m)) continue;
          problems.push(`I10: ${m} left the conversation ${id} wrote, and the user did not give it up`);
        }
      }
    }
    dev.returned.forEach((r, n) => {
      const lost = w.attached.includes(r.messageId) && !r.attachments;
      // The user took back the text of an input whose attachments the data line it came on no longer gives.
      if ((!r.attachmentsComplete && !dev.cutOff.includes(r.messageId)) || lost) problems.push(`I2: the returned message ${r.messageId} on ${id} lost attachments`);
      if (dev.held.some((h) => h.messageId === r.messageId)) problems.push(`${r.messageId} on ${id} is both held and returned`);
      if (dev.returned.findIndex((x) => x.messageId === r.messageId) !== n) problems.push(`I10: ${r.messageId} is returned twice on ${id}`);
    });
    for (const o of dev.ops) {
      if (!o.closed && o.kind === 'revoke' && o.targetOp !== null && dev.ops.find((t) => t.id === o.targetOp)?.closed) problems.push(`I10: a revoke on ${id} outlived its target`);
    }
    problems.push(...shownProblems(w, id));
  }
  return problems;
}

/**
 * I11: a message the user wrote on a computer is shown there for as long as the server keeps it in the
 * conversation, and one still being sent shows as sending. I12: the sidebar lists a conversation that shows
 * a message the user wrote, and a copy of a conversation that runs in the cloud.
 */
function shownProblems(w: World, id: DeviceId): string[] {
  const s = w.server;
  const c = s.conv;
  const dev = w.devices[id];
  const problems: string[] = [];
  const shown = shownMessages(dev);
  const label = (m: string): string | null => shown.find((x) => x.messageId === m)?.label ?? null;
  for (const m of dev.messages) {
    if (m.mark === 'sending' && label(m.messageId) !== 'sending') problems.push(`I11: ${m.messageId} on ${id} is being sent and shows as ${label(m.messageId) ?? 'nothing'}`);
  }
  const current = dev.epoch === s.epoch && s.paired[id] && dev.pairing === s.pairing[id] && !dev.unpaired;
  // A copy of the cloud conversation that this data line has not given yet shows what it read until it reads again.
  if (!current || dev.erased || (dev.copy?.linked && !copyCurrent(dev))) return problems;
  let mustList = false;
  for (const m of dev.wrote) {
    if (dev.gone.includes(m) || dev.returned.some((r) => r.messageId === m)) continue;
    // An input that another computer took, or that was withdrawn, leaves the conversation of this one (§4.9).
    const input = c.inputs.find((i) => i.messageId === m);
    const kept = input === undefined ? c.ledger.includes(m) : input.state !== 'withdrawn' && !(input.state === 'handed' && input.received);
    if (!kept || c.writer.at === 'deleted') continue;
    // The last read of the copy said the other computer took it; it shows again with the next read.
    if (dev.copy?.linked && copyCurrent(dev) && dev.away.includes(m)) continue;
    mustList = true;
    if (label(m) === null) problems.push(`I11: the message ${m} the user wrote on ${id} is in the conversation on the server and ${id} does not show it`);
  }
  const running = c.run !== null && dev.copy !== null && dev.copy.linked && copyCurrent(dev) && !dev.knownDeleted;
  if ((mustList || running) && !inSidebar(dev)) problems.push(`I12: the sidebar of ${id} does not list the conversation`);
  // A message the user knowingly ran here that the cloud ran too: the cloud conversation is listed beside the
  // copy here once this computer has listed it and no record of it is open (design §6.3).
  const copy = dev.copy;
  const held = c.writer.at !== 'none' && c.writer.at !== 'deleted';
  if (held && !dev.otherConversation && copy !== null && !copy.linked && dev.listed?.exists && queueOps(dev).length === 0) {
    const both = Object.keys(dev.consented).find(
      (m) => (dev.consented[m] ?? 0) > 0 && (dev.execs[m] ?? 0) > 0 && (c.inputs.find((i) => i.messageId === m)?.launches.some((l) => l.mode === 'new') ?? false),
    );
    if (both !== undefined) problems.push(`I11: ${both} ran on ${id} and in the cloud, and ${id} does not list the cloud conversation`);
  }
  return problems;
}

// The hash of a part of a world, kept by the part: a step makes new parts and never changes one a world holds.
const partHashes = new WeakMap<object, number>();

function partHash(part: object): number {
  let h = partHashes.get(part);
  if (h === undefined) {
    h = hash(JSON.stringify(part));
    partHashes.set(part, h);
  }
  return h;
}

/** A 53-bit hash of the whole world but the last answer, made from the hashes of its large parts. */
function stateHash(w: World): number {
  const parts = `${partHash(w.server)} ${partHash(w.devices.A)} ${partHash(w.devices.B)} ${partHash(w.history)}`;
  return hash(`${parts} ${JSON.stringify({ ...w, server: null, devices: null, history: null, lastAnswer: null })}`);
}

/** Whether the first record of the computer waits for something only its user can do. */
function waitsForOwnUser(dev: Device, c: Conversation): boolean {
  const first = queueOps(dev)[0];
  const head = headOp(dev);
  if (!first || !head) return false;
  if (!onLine(dev, first) && first.resolved === null) return true;
  if (head.state === 'blocked' || head.state === 'needsFolder') return true;
  return head.kind === 'followUp' && (head.state === 'refused' || c.paused);
}

/**
 * Whether the record waits for a user: its own, or the user of the computer the conversation is moving to,
 * whose choice the server waits for before it answers anyone else.
 */
function waitsForUser(w: World, dev: Device): boolean {
  const c = w.server.conv;
  if (waitsForOwnUser(dev, c)) return true;
  const mover = c.move?.device;
  return mover !== undefined && mover !== 'Z' && mover !== dev.id && waitsForOwnUser(w.devices[mover], c);
}

/** What has to be true once nothing is pending any more: every input ran, every record ended, every copy is current. */
function atRest(w: World): string[] {
  const problems: string[] = [];
  const s = w.server;
  const c = s.conv;
  if (canRun(s) && (c.run !== null || c.inputs.some((i) => i.state === 'queued' || i.state === 'preparing'))) {
    problems.push('I7: an input is left without a finished run while the queue can run');
  }
  if (canRun(s) && c.goal === 'set') problems.push('I7: the goal is set, the queue can run, and the goal gets no turn');
  for (const d of DEVICES) {
    const dev = w.devices[d];
    if (dev.reading) problems.push(`I10: ${d} never finishes reading`);
    for (const o of dev.ops) {
      if (o.closed) continue;
      if (o.kind === 'releaseUpload' || o.kind === 'localRun' || (o.kind === 'backupSaved' && o.state !== 'saving')) problems.push(`I10: the ${o.kind} record of ${d} stays open`);
    }
    const head = headOp(dev);
    if (head) {
      if (!waitsForUser(w, dev)) problems.push(`I10: the ${head.kind} record of ${d} (${head.state}) neither closes nor waits for the user`);
      continue;
    }
    // An input whose attachments were not fetched by now is one the user can still take back.
    let taking: World | null = w;
    while (taking && taking.devices[d].held.some((h) => h.state === 'held' && h.attachments && !h.files)) taking = step(taking, { t: 'heldToReturned', d });
    if (!taking) problems.push(`I10: at rest ${d} holds an input whose attachments it neither fetches nor lets the user take back`);
    const copy = dev.copy;
    if (!s.paired[d] || dev.unpaired || dev.pairing !== s.pairing[d]) continue;
    if (dev.knownDeleted && dev.epoch === s.epoch && c.writer.at !== 'deleted') problems.push(`I9: at rest ${d} takes the conversation for deleted and the server holds it`);
    if (!copy || !copy.linked || copy.writable || dev.knownDeleted || c.writer.at === 'deleted' || c.writer.at === 'none') continue;
    if (dev.held.some((h) => h.state !== 'held')) continue;
    if (!copyCurrent(dev)) problems.push(`I9: at rest the copy of ${d} is of another data line or pairing`);
    if (JSON.stringify(copy.ledger) !== JSON.stringify(c.ledger)) problems.push(`I9: at rest the copy of ${d} has the messages ${copy.ledger.join(',')} and the server ${c.ledger.join(',')}`);
    for (const i of c.inputs) {
      if (i.hidden || i.state === 'withdrawn' || (i.state === 'handed' && i.received) || c.ledger.includes(i.messageId)) continue;
      const shown = copy.inputs.find((x) => x.messageId === i.messageId);
      if (!shown || shown.state !== i.state) problems.push(`I9: at rest the copy of ${d} shows ${i.messageId} as ${shown?.state ?? 'absent'} and the server has it ${i.state}`);
    }
    if (copy.run !== (c.run?.messageId ?? null)) problems.push(`I9: at rest the copy of ${d} shows the run of ${copy.run ?? 'nothing'} and the server has ${c.run?.messageId ?? 'none'}`);
    for (const i of copy.inputs) {
      if (i.mine && i.state === 'unstarted' && step(w, { t: 'returnInput', d, messageId: i.messageId }) === null) {
        problems.push(`I2: at rest ${d} cannot take back ${i.messageId}, which it sent and the cloud did not run`);
      }
    }
  }
  return problems;
}

/** A message in the conversation of the computer that was sent after the given input, or null. */
function laterRan(w: World, d: DeviceId, messageId: string): string | null {
  const inputs = w.server.conv.inputs;
  const position = inputs.find((i) => i.messageId === messageId)?.position;
  if (position === undefined) return null;
  return w.devices[d].copy?.ledger.find((m) => (inputs.find((i) => i.messageId === m)?.position ?? -1) > position) ?? null;
}

/**
 * Brings back the service and the connection of both computers and lets every pending step happen, until
 * nothing changes. Every state on the way is checked. Returns the state reached and what is wrong on the way
 * or at rest: an input that never gets its run (I7), a record that neither closes nor waits for the user (I10),
 * a copy that is not current (I9).
 *
 * Bringing a state to rest is a function of the state a round starts in. With `memo`, what was found from each
 * such state is kept, and a later call that reaches one of them takes that result; the world it returns is then
 * the state where it joined the earlier call.
 */
export function settle(start: World, memo?: Map<number, string[]>): { world: World; problems: string[] } {
  let w = start;
  const problems: string[] = [];
  const passed: number[] = [];
  const go = (a: Action): void => {
    const next = step(w, a);
    if (!next) return;
    w = next;
    if (problems.length === 0) problems.push(...check(w));
  };
  const flush = (): void => {
    while (w.requests.length > 0) go({ t: 'serve', n: 0 });
    while (w.replies.length > 0) go({ t: 'reply', n: 0 });
  };
  if (!w.server.up) go({ t: 'event', event: { type: 'restart' } });
  for (const d of DEVICES) go({ t: 'connect', d, to: 'home' });
  let quiet = false;
  let after = stateHash(w);
  for (let round = 0; round < 80 && !quiet && problems.length === 0; round += 1) {
    const before = after;
    if (memo) {
      const known = memo.get(before);
      if (known) return { world: w, problems: [...known] };
      passed.push(before);
    }
    flush();
    for (const type of ['writeFile', 'writeCommit', 'takeSlot', 'grant', 'writeBegin', 'writeFile', 'writeCommit', 'runEnd', 'goalNext', 'moveReady'] as const) {
      go({ t: 'event', event: { type } });
    }
    for (const d of DEVICES) {
      go({ t: 'list', d });
      flush();
      for (let i = 0; i < 3; i += 1) {
        go({ t: 'read', d });
        flush();
      }
      for (const t of ['reclaim', 'mirror', 'drive', 'driveUpload'] as const) {
        go({ t, d });
        flush();
      }
      // A run here starts and ends only with a run record or a message being dispatched.
      const dev = w.devices[d];
      if (dev.held.some((h) => h.state === 'dispatching') || dev.ops.some((o) => !o.closed && o.kind === 'localRun')) {
        go({ t: 'localStart', d });
        go({ t: 'localFinish', d });
      }
      const next = w.devices[d].held.find((h) => h.state === 'held');
      if (next?.auto) {
        const later = laterRan(w, d, next.messageId);
        if (later !== null && problems.length === 0) problems.push(`I7: ${d} runs ${next.messageId} by itself after ${later}, sent after it, ran`);
        const waits = w.waitHeld.includes(next.messageId) || w.waitPaused.includes(next.messageId);
        if (waits && problems.length === 0 && step(w, { t: 'dispatchHeld', d }) !== null) problems.push(`I7: ${d} runs ${next.messageId} by itself while it waits for the user`);
        go({ t: 'dispatchHeld', d });
      }
    }
    after = stateHash(w);
    quiet = after === before;
  }
  if (problems.length === 0) {
    if (!quiet) problems.push('I10: the world never comes to rest');
    problems.push(...atRest(w));
  }
  // A problem met in the round that a state started is found again from that state.
  if (memo) for (const h of passed) memo.set(h, problems);
  return { world: w, problems };
}

export interface ExploreOptions {
  maxInFlight: number;
  // Whether backups, restores, device removal, pairing and the user's choices off the data line are explored.
  lines: boolean;
}

// Whether some record of the computer is about to publish an upload.
function wantsUpload(dev: Device): boolean {
  return dev.ops.some((o) => !o.closed && o.beginRequestId !== null && !o.uploaded && (o.kind === 'followUp' || o.kind === 'toCloud'));
}

/** Every action worth trying in a state. An action that is not available there is dropped by `step`. */
export function candidates(w: World, options: ExploreOptions): Action[] {
  const list: Action[] = [];
  const s = w.server;
  const c = s.conv;
  const room = w.requests.length + w.replies.length < options.maxInFlight;
  for (const d of DEVICES) {
    const dev = w.devices[d];
    for (const t of [
      'create',
      'runHere',
      'returnOp',
      'replaceTask',
      'deleteConversation',
      'cancelToCloud',
      'moveBack',
      'cancelMove',
      'chooseFolder',
      'loseFolder',
      'stop',
      'heldToReturned',
      'sendReturned',
      'dropReturned',
      'retryUpload',
      'saveBackup',
      'backupWritten',
      'dispatchHeld',
      'localStart',
      'localClose',
      'localFinish',
      'quit',
    ] as const) {
      list.push({ t, d });
    }
    list.push({ t: 'create', d, attach: true });
    list.push({ t: 'followUp', d, attach: false }, { t: 'followUp', d, attach: true }, { t: 'followUp', d, attach: false, large: true });
    list.push({ t: 'toCloud', d, folder: false }, { t: 'toCloud', d, folder: true });
    for (const i of dev.copy?.inputs ?? []) if (i.mine) list.push({ t: 'returnInput', d, messageId: i.messageId });
    for (const m of dev.messages) if (m.attachments) list.push({ t: 'moveOriginal', d, messageId: m.messageId });
    if (room) for (const t of ['drive', 'driveUpload', 'list', 'read', 'mirror', 'reclaim', 'reclaimHere'] as const) list.push({ t, d });
    list.push({ t: 'connect', d, to: 'off' }, { t: 'connect', d, to: 'home' });
    if (c.writer.at === 'cloud' && s.up) {
      const count = (kind: string): number => c.requests.filter((r) => r.device === d && r.kind === kind).length;
      list.push({ t: 'raw', d, body: { kind: 'pause', requestId: `${d}pause${count('pause')}` } });
      list.push({ t: 'raw', d, body: { kind: 'continue', requestId: `${d}continue${count('continue')}` } });
      if (c.goal === 'none') list.push({ t: 'raw', d, body: { kind: 'goalSet', requestId: `${d}goal${count('goalSet')}`, messageId: `${d}G${count('goalSet')}` } });
    }
    // Another conversation takes a share of the computer's uploads while a record of this one wants one.
    if (wantsUpload(dev)) list.push({ t: 'event', event: { type: 'otherPut', device: d } });
    if (options.lines) {
      list.push({ t: 'connect', d, to: 'away' });
      for (const o of dev.ops) {
        if (o.closed || o.resolved !== null) continue;
        for (const choice of ['runHere', 'return', 'abandon', 'keep', 'localOnly', 'continueHere']) list.push({ t: 'resolve', d, opId: o.id, choice });
      }
      list.push({ t: 'event', event: { type: 'removeDevice', device: d } }, { t: 'event', event: { type: 'pair', device: d } });
    }
  }
  w.requests.forEach((_, n) => list.push({ t: 'serve', n }, { t: 'loseRequest', n }));
  w.replies.forEach((_, n) => list.push({ t: 'reply', n }, { t: 'replyQuit', n }, { t: 'loseReply', n }));
  if (room) w.history.forEach((_, n) => list.push({ t: 'replay', n }));
  for (const type of ['takeSlot', 'prepFail', 'prepAbort', 'grant', 'writeBegin', 'writeFile', 'writeCommit', 'crash', 'runEnd', 'goalNext', 'moveReady', 'moveFail', 'otherDone', 'free'] as const) {
    list.push({ t: 'event', event: { type } });
  }
  // The server runs out of space while a computer is about to upload.
  if (DEVICES.some((d) => wantsUpload(w.devices[d]))) list.push({ t: 'event', event: { type: 'fill' } });
  const busy = c.run !== null || c.writing !== null || c.move !== null;
  if (busy && s.up) list.push({ t: 'event', event: { type: 'down' } });
  if (busy || !s.up) list.push({ t: 'event', event: { type: 'restart' } });
  if (c.move?.stage === 'ready' && s.clock < DAY + HOUR) list.push({ t: 'event', event: { type: 'advance', by: DAY + HOUR } });
  if (s.uploads.some((u) => !u.used) && s.clock < WEEK) list.push({ t: 'event', event: { type: 'advance', by: WEEK } });
  if (options.lines) {
    // A backup is taken again once the conversation has changed; a restore may follow a restore, and be undone.
    if (s.backup === null || JSON.stringify(s.backup.conv) !== JSON.stringify(c)) list.push({ t: 'event', event: { type: 'backup' } });
    if (s.epoch < 3) list.push({ t: 'event', event: { type: 'restore' } }, { t: 'event', event: { type: 'undoRestore' } });
  }
  return list;
}

// A 53-bit hash of a text (cyrb53). The states of one search are told apart by the hash of their parts' hashes.
function hash(text: string): number {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

export interface Failure {
  // The index of the start state and the steps taken from it.
  start: number;
  path: Action[];
  problems: string[];
  // Whether the problem showed in the state itself or only while it was brought to rest.
  atRest: boolean;
}

/** One line per failure, for a test's assertion message. */
export function describeFailures(result: Exploration): string[] {
  return result.failures.map((f) => `${f.problems.join('; ')} <= start ${f.start}${f.atRest ? ', brought to rest after' : ''}: ${f.path.map((a) => JSON.stringify(a)).join(' ')}`);
}

export interface Exploration {
  states: number;
  // The states this search checked and brought to rest: all of them, or those of its shard.
  checked: number;
  transitions: number;
  failures: Failure[];
}

/** The kind of a problem: its text without the names of messages, requests and computers. */
export function problemKind(problem: string): string {
  return problem.replace(/\b[AB][a-zA-Z]*\d+\b|\bM\d+\b|\bgoal\d+\b/g, '#').replace(/\{.*\}|\[.*\]/g, '{…}').replace(/\b[AB]\b/g, '@');
}

/**
 * Tries every sequence of at most `depth` actions from each start, merging states that are equal in full.
 * Each new state is checked; a state reached in at most `settleDepth` steps is also brought to rest and checked
 * there. A state with a problem is not followed further. The shortest sequence of each kind of problem is kept,
 * up to `maxFailures` kinds.
 *
 * With `shard`, the search reaches the same states and checks only those whose hash falls to the shard; the
 * shards of one search together check every state once.
 */
export function explore(
  starts: World[],
  depth: number,
  options: ExploreOptions & { settleDepth: number; maxFailures?: number; shard?: { index: number; count: number } },
): Exploration {
  const seen = new Set<number>();
  // What bringing each state to rest found, by the state a round of it started in.
  const rests = new Map<number, string[]>();
  const failures: Failure[] = [];
  const kinds = new Set<string>();
  const limit = options.maxFailures ?? 5;
  const shard = options.shard;
  let checked = 0;
  let transitions = 0;
  let frontier: Array<{ world: World; start: number; path: Action[] }> = [];
  // The states of the last level are checked and not followed, so they are not kept.
  const visit = (world: World, start: number, path: Action[], keep = true): void => {
    const h = stateHash(world);
    if (seen.has(h)) return;
    seen.add(h);
    if (!shard || h % shard.count === shard.index) {
      checked += 1;
      let problems = check(world);
      let atRest = false;
      if (problems.length === 0 && path.length <= options.settleDepth) {
        problems = settle(world, rests).problems;
        atRest = true;
      }
      if (problems.length > 0) {
        const kind = problemKind(problems[0]);
        if (!kinds.has(kind) && kinds.size < limit) {
          kinds.add(kind);
          failures.push({ start, path, problems, atRest });
        }
        // A state that is sound in itself is followed further, so that the problems behind it are found too.
        if (!atRest) return;
      }
    }
    if (keep) frontier.push({ world, start, path });
  };
  starts.forEach((world, start) => visit(world, start, []));
  for (let level = 0; level < depth && kinds.size < limit; level += 1) {
    const current = frontier;
    frontier = [];
    const last = level + 1 === depth;
    while (current.length > 0) {
      // Each state is let go once its successors are made.
      const { world, start, path } = current.pop()!;
      for (const action of candidates(world, options)) {
        const next = step(world, action);
        if (!next) continue;
        transitions += 1;
        visit(next, start, [...path, action], !last);
      }
    }
  }
  return { states: seen.size, checked, transitions, failures };
}
