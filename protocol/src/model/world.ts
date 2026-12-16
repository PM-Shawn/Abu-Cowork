import { act, detach, drive, driveUpload, emptyDevice, headOp, nextId, onAnswer, onChunk, onLine, onList, queueOps, unacknowledged, wantsRead } from './desktop.ts';
import { canRun, clone, emptyServer, handle, isCommand, serverEvent } from './server.ts';
import { DAY, DEVICES, HOUR, WEEK } from './types.ts';
import type { Action, Answer, Device, DeviceId, Request, Server, ServerEvent, World } from './types.ts';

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
  };
}

function without<T>(list: T[], index: number): T[] {
  return list.filter((_, i) => i !== index);
}

function withDevice(w: World, dev: Device): World {
  return { ...w, devices: { ...w.devices, [dev.id]: dev } };
}

const FINAL_MOVES = new Set(['completed', 'cancelled', 'superseded', 'failed']);

/** Checks what one answer of the server has to keep, and records what later answers are compared with. */
function audit(w: World, before: Server, device: DeviceId, request: Request, answer: Answer): World {
  const after = w.server;
  const violations = [...w.violations];
  let stable = w.stable;
  if (answer.type === 'ok' && isCommand(request)) {
    const final = request.kind !== 'moveBackComplete' || FINAL_MOVES.has(answer.outcome.move ?? '');
    if (final) {
      const key = `${after.epoch}:${device}:${request.requestId}`;
      const text = JSON.stringify(answer.outcome);
      if (stable[key] === undefined) stable = { ...stable, [key]: text };
      else if (stable[key] !== text) violations.push(`I3: ${request.kind} ${request.requestId} answered ${text} after ${stable[key]}`);
    }
    if (request.kind === 'revokeInput' && before.conv.foreignSeq !== null && before.conv.writer.at !== 'deleted' && after.conv.writer.at === 'deleted') {
      violations.push('I4: a revoke removed a conversation that holds more than its create request');
    }
    if (request.kind === 'moveBackComplete' && answer.outcome.move === 'completed' && !answer.replayed && before.conv.move) {
      const handed = after.conv.inputs
        .filter((i) => i.state === 'handed' && before.conv.inputs.find((b) => b.messageId === i.messageId)?.state !== 'handed')
        .map((i) => i.messageId);
      if (JSON.stringify(handed.sort()) !== JSON.stringify([...before.conv.move.manifest].sort())) {
        violations.push(`I6: handed ${handed.join(',')} with the manifest ${before.conv.move.manifest.join(',')}`);
      }
    }
  }
  return noteDeletion({ ...w, stable, violations });
}

function noteDeletion(w: World): World {
  if (w.server.conv.writer.at === 'deleted' && w.deletedEpoch !== w.server.epoch) return { ...w, deletedEpoch: w.server.epoch };
  return w;
}

function call(w: World, dev: Device, request: Request): { world: World; answer: Answer } {
  const before = w.server;
  const { server, answer } = handle(before, dev.id, dev.epoch ?? -1, request);
  return { world: audit({ ...w, server }, before, dev.id, request, answer), answer };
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
      next = { ...next, violations: [...next.violations, `I7: ${input.messageId} started before an earlier input`] };
    }
  }
  if (event.type === 'restore') {
    // Executions are counted per data line.
    const devices = { ...next.devices };
    for (const id of DEVICES) devices[id] = { ...devices[id], execs: {}, consented: {} };
    next = { ...next, devices };
  }
  return noteDeletion(next);
}

function sync(w: World, d: DeviceId, kind: 'list' | 'read' | 'mirror' | 'reclaim'): World | null {
  if (w.devices[d].conn !== 'home') return null;
  const dev = clone(w.devices[d]);
  const copy = dev.copy;
  switch (kind) {
    case 'list': {
      const { world, answer } = call(w, dev, { kind: 'list' });
      if (answer.type !== 'list') return null;
      onList(dev, answer.exists, answer.now, world.server.epoch);
      return withDevice(world, dev);
    }
    case 'read': {
      if (wantsRead(dev)) {
        const { world, answer } = call(w, dev, { kind: 'snapshot', offset: dev.reading?.received ?? 0 });
        if (answer.type === 'chunk' && answer.last && !dev.knownDeleted) {
          const problems: string[] = [];
          if (!answer.snapshot.consistent) problems.push('I9: the snapshot holds files of a write that was not committed');
          if (!answer.snapshot.complete) problems.push('I9: an accepted input is in neither the message file nor the input list');
          onChunk(dev, answer);
          return withDevice({ ...world, violations: [...world.violations, ...problems] }, dev);
        }
        onChunk(dev, answer);
        return withDevice(world, dev);
      }
      const ids = unacknowledged(dev);
      if (ids.length === 0) return null;
      const { world, answer } = call(w, dev, { kind: 'inputsReceived', messageIds: ids });
      if (answer.type !== 'ack') return null;
      if (dev.copy) dev.copy = { ...dev.copy, inputs: dev.copy.inputs.map((i) => (ids.includes(i.messageId) ? { ...i, received: true } : i)) };
      return withDevice(world, dev);
    }
    case 'mirror': {
      if (!copy || !copy.writable || copy.detached || queueOps(dev).length > 0) return null;
      if (!copy.linked) {
        const { world, answer } = call(w, dev, { kind: 'mirrorFirst', requestId: nextId(dev, 'f') });
        if (answer.type !== 'ok') return null;
        if (answer.outcome.result === 'accepted') dev.copy = { ...copy, linked: true, epoch: dev.epoch, locationRevision: answer.now.locationRevision };
        else dev.copy = detach(copy);
        return withDevice(world, dev);
      }
      const { world, answer } = call(w, dev, { kind: 'mirror', ledger: copy.ledger });
      return answer.type === 'ack' && answer.accepted ? world : null;
    }
    case 'reclaim': {
      const now = dev.listed?.now;
      if (!copy || !copy.linked || !now || queueOps(dev).length > 0) return null;
      const open = now.fromBackup || now.writer === 'stale' || now.writer === 'callerStale';
      if (copy.writable && open) {
        const { world, answer } = call(w, dev, { kind: 'reclaim', requestId: nextId(dev, 'q') });
        if (answer.type !== 'ok') return null;
        dev.listed = null;
        if (answer.outcome.place === 'taken') dev.copy = { ...copy, epoch: dev.epoch, locationRevision: answer.now.locationRevision, installedPackage: null };
        else if (answer.outcome.place === 'elsewhere') dev.copy = { ...copy, writable: false, epoch: dev.epoch };
        // The conversation went on in the cloud, or is gone: what this computer has stays here.
        else dev.copy = detach(copy);
        return withDevice(world, dev);
      }
      if (!copy.writable && now.writer === 'callerStale' && now.fromBackup) {
        // This computer handed the conversation to the cloud after the backup was taken.
        const { world, answer } = call(w, dev, { kind: 'release', requestId: nextId(dev, 'q') });
        if (answer.type !== 'ok') return null;
        dev.listed = null;
        return withDevice(world, dev);
      }
      return null;
    }
  }
}

/** One step of the world. Returns null when the action is not available or changes nothing. */
export function step(w: World, a: Action): World | null {
  switch (a.t) {
    case 'serve': {
      const env = w.requests[a.n];
      if (!env) return null;
      const before = w.server;
      const { server, answer } = handle(before, env.from, env.epoch, env.body);
      const next = audit({ ...w, server, requests: without(w.requests, a.n) }, before, env.from, env.body, answer);
      return { ...next, replies: [...next.replies, { to: env.from, epoch: env.epoch, opId: env.opId, request: env.body, answer }], lastAnswer: answer };
    }
    case 'loseRequest':
      return w.requests[a.n] ? { ...w, requests: without(w.requests, a.n) } : null;
    case 'loseReply':
      return w.replies[a.n] ? { ...w, replies: without(w.replies, a.n) } : null;
    case 'reply': {
      const reply = w.replies[a.n];
      if (!reply) return null;
      const next = { ...w, replies: without(w.replies, a.n) };
      const current = w.devices[reply.to];
      // An answer reaches the computer only over the connection that carried its request.
      if (current.conn !== 'home' || current.epoch !== reply.epoch) return next;
      const dev = clone(current);
      if (reply.answer.type === 'error' && reply.answer.code === 'dataEpochChanged') {
        dev.conn = 'off';
        return withDevice(next, dev);
      }
      const problem = onAnswer(dev, reply.opId, reply.request, reply.answer);
      const problems = problem ? [`I10: ${problem}`] : [];
      const installed = dev.copy?.installedPackage ?? null;
      if (installed !== null && installed !== (current.copy?.installedPackage ?? null) && reply.epoch === w.server.epoch) {
        const completed = w.server.conv.closedMoves.some((m) => m.device === dev.id && m.end === 'completed' && m.packageVersion === installed);
        if (!completed) problems.push(`I5: ${dev.id} installed a package that was not the completed one`);
      }
      const world = withDevice(next, dev);
      return problems.length > 0 ? { ...world, violations: [...world.violations, ...problems] } : world;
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
      }
      dev.epoch = epoch;
      return withDevice(w, dev);
    }
    case 'list':
    case 'read':
    case 'mirror':
    case 'reclaim':
      return sync(w, a.d, a.t);
    case 'drive':
    case 'driveUpload': {
      const dev = clone(w.devices[a.d]);
      const result = a.t === 'drive' ? drive(dev) : driveUpload(dev);
      if (!result.changed) return null;
      const next = withDevice(w, dev);
      if (!result.request || result.opId === null) return next;
      return { ...next, requests: [...next.requests, { from: a.d, epoch: dev.epoch ?? -1, opId: result.opId, body: result.request }] };
    }
    default: {
      const dev = clone(w.devices[a.d]);
      const mayCreate = w.server.conv.writer.at === 'none' && DEVICES.every((id) => w.devices[id].copy === null && w.devices[id].ops.length === 0);
      return act(dev, a, mayCreate) ? withDevice(w, dev) : null;
    }
  }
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
    let starts = input?.freshStarts ?? 0;
    for (const id of DEVICES) starts += (w.devices[id].execs[messageId] ?? 0) - (w.devices[id].consented[messageId] ?? 0);
    if (starts > 1) problems.push(`I1: ${messageId} started ${starts} times`);
  }
  for (const r of c.revokedInputs) {
    const input = c.inputs.find((i) => i.messageId === r.messageId);
    if (r.revoke !== 'committed' && input && input.freshStarts > 0) problems.push(`I1: ${r.messageId} ran in the cloud after the answer ${r.revoke}`);
  }
  for (const i of c.inputs) {
    const returnable = i.state === 'queued' || i.state === 'preparing' || i.state === 'unstarted' || i.state === 'offered';
    const kept = i.hasBody || c.ledger.includes(i.messageId);
    if ((returnable || (i.state === 'handed' && !i.received)) && !kept) problems.push(`I2: the content of ${i.messageId} (${i.state}) is gone`);
    if (i.state === 'offered' && c.move?.stage !== 'ready') problems.push(`I6: ${i.messageId} is offered with no package`);
    if ((i.state === 'preparing' || i.state === 'started') && c.run?.messageId !== i.messageId) problems.push(`${i.messageId} is ${i.state} with no run`);
  }
  if (c.run) {
    const input = c.inputs.find((i) => i.messageId === c.run!.messageId);
    const allowed = { queued: ['queued', 'started'], slot: ['preparing', 'started'], running: ['started'], held: ['started'] }[c.run.phase];
    if (!input || !allowed.includes(input.state)) problems.push(`a ${c.run.phase} run on the ${input?.state ?? 'missing'} input ${c.run.messageId}`);
    if (c.run.phase === 'held' && !c.move) problems.push('a run is held with no move back');
  }
  if (canRun(s) && c.run === null && c.inputs.some((i) => i.state === 'queued')) problems.push('I7: a queued input has no run while the queue can run');
  if (c.writer.at === 'deleted' && (c.run !== null || c.move !== null)) problems.push('I8: a deleted conversation has a run or a move back');
  if (w.deletedEpoch === s.epoch && c.writer.at !== 'deleted') problems.push('I8: a deleted conversation is back on the server');
  if (s.sharedFolderOtherFiles !== 1) problems.push('a file of another conversation was removed');
  for (const id of DEVICES) {
    const dev = w.devices[id];
    const copy = dev.copy;
    if (copy && copy.linked && copy.writable && copy.epoch === s.epoch && s.paired[id]) {
      const writer = c.writer;
      const here = writer.at === 'device' && writer.device === id && writer.valid;
      const open = (writer.at === 'cloud' || writer.at === 'device') && writer.fromBackup;
      const stale = writer.at === 'device' && !writer.valid;
      if (!here && !open && !stale && writer.at !== 'deleted' && writer.at !== 'none') problems.push(`I5: ${id} writes a conversation the server has elsewhere`);
    }
    if (dev.knownDeleted && dev.epoch === s.epoch && copy?.linked) problems.push(`I8: ${id} lists a conversation it knows is deleted`);
    for (const m of dev.messages) {
      if (m.mark === 'sending' && !dev.ops.some((o) => !o.closed && o.messageId === m.messageId)) problems.push(`I10: ${m.messageId} on ${id} shows as sending with no record`);
    }
    for (const r of dev.returned) {
      if (!r.attachmentsComplete) problems.push(`the returned message ${r.messageId} on ${id} lost attachments`);
      if (dev.held.some((h) => h.messageId === r.messageId)) problems.push(`${r.messageId} on ${id} is both held and returned`);
    }
    for (const o of dev.ops) {
      if (!o.closed && o.kind === 'revoke' && o.targetOp !== null && dev.ops.find((t) => t.id === o.targetOp)?.closed) problems.push(`I10: a revoke on ${id} outlived its target`);
    }
  }
  return problems;
}

function attempt(w: World, a: Action): World {
  return step(w, a) ?? w;
}

function key(w: World): string {
  return JSON.stringify({ ...w, lastAnswer: null });
}

/**
 * Brings back the connection of both computers and lets every pending step happen, until nothing changes.
 * Returns the state reached and what is still wrong there: an input that never gets its run (I7) or a record
 * that neither closes nor waits for the user (I10).
 */
export function settle(start: World): { world: World; problems: string[] } {
  let w = start;
  for (const d of DEVICES) w = attempt(w, { t: 'connect', d, to: 'home' });
  let quiet = false;
  for (let round = 0; round < 80 && !quiet; round += 1) {
    const before = key(w);
    while (w.requests.length > 0) w = attempt(w, { t: 'serve', n: 0 });
    while (w.replies.length > 0) w = attempt(w, { t: 'reply', n: 0 });
    for (const type of ['writeCommit', 'takeSlot', 'grant', 'writeBegin', 'writeCommit', 'runEnd', 'moveReady'] as const) {
      w = attempt(w, { t: 'event', event: { type } });
    }
    for (const d of DEVICES) {
      if (!w.server.paired[d]) continue;
      w = attempt(w, { t: 'list', d });
      for (let i = 0; i < 3; i += 1) w = attempt(w, { t: 'read', d });
      w = attempt(w, { t: 'reclaim', d });
      w = attempt(w, { t: 'mirror', d });
      for (const t of ['drive', 'driveUpload'] as const) {
        w = attempt(w, { t, d });
        while (w.requests.length > 0) w = attempt(w, { t: 'serve', n: 0 });
        while (w.replies.length > 0) w = attempt(w, { t: 'reply', n: 0 });
      }
      w = attempt(w, { t: 'localStart', d });
      w = attempt(w, { t: 'localFinish', d });
      if (w.devices[d].held.find((h) => h.state === 'held')?.auto) w = attempt(w, { t: 'dispatchHeld', d });
    }
    quiet = key(w) === before;
  }
  const problems = check(w);
  if (!quiet) problems.push('I10: the world never comes to rest');
  const c = w.server.conv;
  if (canRun(w.server) && (c.run !== null || c.inputs.some((i) => i.state === 'queued' || i.state === 'preparing'))) {
    problems.push('I7: an input is left without a finished run while the queue can run');
  }
  for (const d of DEVICES) {
    const dev = w.devices[d];
    if (!w.server.paired[d]) continue;
    if (dev.reading) problems.push(`I10: ${d} never finishes reading`);
    for (const o of dev.ops) {
      if (!o.closed && (o.kind === 'releaseUpload' || o.kind === 'localRun')) problems.push(`I10: the ${o.kind} record of ${d} stays open`);
    }
    const head = headOp(dev);
    if (!head) continue;
    const first = queueOps(dev)[0];
    const needsChoice = !onLine(dev, first) && first.resolved === null;
    const waitsForUser = head.kind === 'followUp' && (head.state === 'refused' || c.paused);
    if (!needsChoice && !waitsForUser) problems.push(`I10: the ${head.kind} record of ${d} (${head.state}) neither closes nor waits for the user`);
  }
  return { world: w, problems };
}

export interface ExploreOptions {
  maxInFlight: number;
  // Whether backups, restores, device removal and the user's choices off the data line are explored.
  lines: boolean;
}

/** Every action worth trying in a state. An action that is not available there is dropped by `step`. */
export function candidates(w: World, options: ExploreOptions): Action[] {
  const list: Action[] = [];
  const s = w.server;
  const c = s.conv;
  for (const d of DEVICES) {
    const dev = w.devices[d];
    for (const t of ['create', 'runHere', 'returnOp', 'deleteConversation', 'cancelToCloud', 'moveBack', 'cancelMove', 'stop', 'giveBack', 'heldToReturned', 'sendReturned', 'dropReturned', 'dispatchHeld', 'localStart', 'localFinish', 'quit', 'list', 'read', 'mirror', 'reclaim', 'driveUpload'] as const) {
      list.push({ t, d });
    }
    list.push({ t: 'followUp', d, attach: false }, { t: 'followUp', d, attach: true });
    list.push({ t: 'toCloud', d, folder: false }, { t: 'toCloud', d, folder: true });
    for (const i of dev.copy?.inputs ?? []) if (i.mine) list.push({ t: 'returnInput', d, messageId: i.messageId });
    for (const m of dev.messages) if (m.attachments) list.push({ t: 'moveOriginal', d, messageId: m.messageId });
    if (w.requests.length + w.replies.length < options.maxInFlight) list.push({ t: 'drive', d });
    if (options.lines) {
      for (const to of ['home', 'away', 'off'] as const) list.push({ t: 'connect', d, to });
      for (const o of dev.ops) {
        if (o.closed || o.resolved !== null) continue;
        for (const choice of ['runHere', 'return', 'abandon', 'keep', 'localOnly', 'continueHere']) list.push({ t: 'resolve', d, opId: o.id, choice });
      }
      list.push({ t: 'event', event: { type: 'removeDevice', device: d } });
    }
  }
  w.requests.forEach((_, n) => list.push({ t: 'serve', n }, { t: 'loseRequest', n }));
  w.replies.forEach((_, n) => list.push({ t: 'reply', n }, { t: 'loseReply', n }));
  for (const type of ['takeSlot', 'prepFail', 'prepAbort', 'grant', 'writeBegin', 'writeCommit', 'runEnd', 'goalNext', 'moveReady', 'moveFail'] as const) {
    list.push({ t: 'event', event: { type } });
  }
  if (c.run !== null || c.writing) list.push({ t: 'event', event: { type: 'restart' } });
  if (c.move?.stage === 'ready' && s.clock < DAY + HOUR) list.push({ t: 'event', event: { type: 'advance', by: DAY + HOUR } });
  if (s.uploads.some((u) => !u.used) && s.clock < WEEK) list.push({ t: 'event', event: { type: 'advance', by: WEEK } });
  if (c.writer.at === 'cloud') {
    list.push({ t: 'raw', d: 'B', body: { kind: 'pause', requestId: 'Bpause' } }, { t: 'raw', d: 'B', body: { kind: 'continue', requestId: 'Bcontinue' } });
    if (c.goal === 'none') list.push({ t: 'raw', d: 'B', body: { kind: 'goalSet', requestId: 'Bgoal', messageId: 'Bg' } });
  }
  if (options.lines) {
    if (s.backup === null) list.push({ t: 'event', event: { type: 'backup' } });
    if (s.epoch < 2) list.push({ t: 'event', event: { type: 'restore' } });
  }
  return list;
}

// A 53-bit hash of a state's text (cyrb53). The states of one search are told apart by it.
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
}

/** One line per failure, for a test's assertion message. */
export function describeFailures(result: Exploration): string[] {
  return result.failures.map((f) => `${f.problems.join('; ')} <= start ${f.start}: ${f.path.map((a) => JSON.stringify(a)).join(' ')}`);
}

export interface Exploration {
  states: number;
  transitions: number;
  failures: Failure[];
}

/**
 * Tries every sequence of at most `depth` actions from each start, merging states that are equal in full.
 * Each new state is checked; a state reached in at most `settleDepth` steps is also brought to rest and checked there.
 */
export function explore(starts: World[], depth: number, options: ExploreOptions & { settleDepth: number; maxFailures?: number }): Exploration {
  const seen = new Set<number>();
  const failures: Failure[] = [];
  const limit = options.maxFailures ?? 5;
  let transitions = 0;
  let frontier: Array<{ world: World; start: number; path: Action[] }> = [];
  const visit = (world: World, start: number, path: Action[]): void => {
    const h = hash(key(world));
    if (seen.has(h)) return;
    seen.add(h);
    const problems = check(world);
    if (problems.length === 0 && path.length <= options.settleDepth) problems.push(...settle(world).problems);
    if (problems.length > 0) {
      if (failures.length < limit) failures.push({ start, path, problems });
      return;
    }
    frontier.push({ world, start, path });
  };
  starts.forEach((world, start) => visit(world, start, []));
  for (let level = 0; level < depth && failures.length < limit; level += 1) {
    const current = frontier;
    frontier = [];
    for (const { world, start, path } of current) {
      for (const action of candidates(world, options)) {
        const next = step(world, action);
        if (!next) continue;
        transitions += 1;
        visit(next, start, [...path, action]);
      }
    }
  }
  return { states: seen.size, transitions, failures };
}
