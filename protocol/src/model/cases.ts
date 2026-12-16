import { expect } from 'vitest';
import { advance, ask, askLost, cloudTaskRunning, ev, localWithHeld, look, play, raw, recordInto, rpc, runToEnd, twoQueued } from './scenarios.ts';
import { DAY, HOUR, WEEK } from './types.ts';
import type { Action, Answer, DeviceId, Input, Op, OpKind, World } from './types.ts';
import { check, emptyWorld, settle, step } from './world.ts';

// The named cases of the model: each is a sequence of steps with its own assertions. A test file runs them
// against the model; a test of an implementation can run the same sequences against the real server.
export interface NamedCase {
  group: string;
  name: string;
  run: () => void;
}

export const CASES: NamedCase[] = [];

let currentGroup = '';
let current: World[] = [];

function group(name: string, body: () => void): void {
  currentGroup = name;
  body();
}

function add(name: string, run: () => void): void {
  CASES.push({ group: currentGroup, name, run });
}

/** Runs one case and returns every state it passed through. */
export function runCase(named: NamedCase): World[] {
  const states: World[] = [];
  current = states;
  recordInto(states);
  try {
    named.run();
  } finally {
    recordInto(null);
  }
  return states;
}

/** Every state the named cases pass through, in order. */
export function namedTrail(): World[] {
  return CASES.flatMap(runCase);
}

/** Checks every state of the case, then restores the connections and lets everything pending happen (I7, I10). */
function finish(w: World): World {
  for (const state of current) expect(check(state)).toEqual([]);
  const settled = settle(w);
  expect(settled.problems).toEqual([]);
  return settled.world;
}

function okOf(w: World): Extract<Answer, { type: 'ok' }> {
  const answer = w.lastAnswer;
  if (answer?.type !== 'ok') throw new Error(`the last answer is ${JSON.stringify(answer)}`);
  return answer;
}

function input(w: World, messageId: string): Input {
  const found = w.server.conv.inputs.find((i) => i.messageId === messageId);
  if (!found) throw new Error(`the server has no input ${messageId}`);
  return found;
}

function openOp(w: World, d: DeviceId, kind: OpKind): Op {
  const found = w.devices[d].ops.find((o) => o.kind === kind && !o.closed);
  if (!found) throw new Error(`${d} has no open ${kind} record`);
  return found;
}

function anyOp(w: World, d: DeviceId, kind: OpKind): Op {
  const found = w.devices[d].ops.find((o) => o.kind === kind);
  if (!found) throw new Error(`${d} has no ${kind} record`);
  return found;
}

function lastMessage(w: World, d: DeviceId): string {
  const messages = w.devices[d].messages;
  return messages[messages.length - 1].messageId;
}

/** How often the input began to run, on the server and on both computers. */
function starts(w: World, messageId: string): number {
  const onServer = w.server.conv.inputs.find((i) => i.messageId === messageId)?.freshStarts ?? 0;
  return onServer + (w.devices.A.execs[messageId] ?? 0) + (w.devices.B.execs[messageId] ?? 0);
}

const M = 'Am1';
const create = (d: DeviceId): Action => ({ t: 'create', d });
const followUp = (d: DeviceId, attach = false): Action => ({ t: 'followUp', d, attach });
const removeDevice = (device: DeviceId): Action => ({ t: 'event', event: { type: 'removeDevice', device } });
const connect = (d: DeviceId, to: 'home' | 'away' | 'off'): Action => ({ t: 'connect', d, to });

/** A created a cloud task; the input waits and its run has no slot. */
const created = () => rpc(play(emptyWorld(), create('A')), 'A');
/** The same, with the answer to the create request lost. */
const createdLost = () => askLost(play(emptyWorld(), create('A')), 'A');
/** A cloud conversation whose first run has ended. */
const idle = () => runToEnd(created());

/** The computer asks to move the conversation back and receives the package. */
function downloadPackage(start: World, d: DeviceId): World {
  let w = rpc(play(start, { t: 'moveBack', d }), d);
  w = play(w, ev('moveReady'));
  return rpc(w, d);
}

/** A whole move back: request, package, completion and the acknowledgement of the inputs. */
function moveBack(start: World, d: DeviceId): World {
  return rpc(rpc(downloadPackage(start, d), d), d);
}

group('confirmed counterexamples C1–C35', () => {
  add('C1: a revoke after the input moved to another computer is committed', () => {
    let w = look(createdLost(), 'B');
    w = downloadPackage(w, 'B');
    const download = openOp(w, 'B', 'toDevice');
    expect(download.packageVersion).toBe(w.server.conv.move?.packageVersion);
    expect(download.manifest).toEqual([M]);
    w = rpc(rpc(w, 'B'), 'B');
    expect(w.devices.B.copy?.installedPackage).toBe(download.packageVersion);
    w = rpc(play(w, { t: 'runHere', d: 'A' }), 'A');
    expect(okOf(w).outcome.revoke).toBe('committed');
    expect(w.devices.A.execs).toEqual({});
    expect(w.devices.A.messages[0].mark).toBe('elsewhere');
    const end = finish(w);
    expect(starts(end, M)).toBe(1);
    expect(end.devices.A.execs).toEqual({});
  });

  add('C2: a stop repeated after its receipt expired hands over the same inputs', () => {
    let w = look(look(created(), 'A'), 'B');
    w = askLost(play(w, { t: 'stop', d: 'B' }), 'B');
    const first = okOf(w).outcome.inputs;
    expect(first).toEqual([M]);
    // The server keeps the content; the computer has stored nothing yet.
    expect(input(w, M)).toMatchObject({ state: 'handed', holder: 'B', received: false, hasBody: true });
    expect(w.devices.B.held).toEqual([]);
    w = ask(play(w, advance(25 * HOUR)), 'B');
    expect(okOf(w).replayed).toBe(true);
    expect(okOf(w).outcome.inputs).toEqual(first);
    w = play(w, { t: 'reply', n: 0 });
    expect(w.devices.B.held.map((h) => h.messageId)).toEqual([M]);
    expect(input(w, M).received).toBe(false);
    const revision = w.server.conv.contentRevision;
    w = rpc(w, 'B');
    expect(input(w, M)).toMatchObject({ received: true, hasBody: false });
    expect(w.server.conv.contentRevision).toBeGreaterThan(revision);
    w = rpc(play(w, { t: 'returnInput', d: 'A', messageId: M }), 'A');
    expect(okOf(w).outcome.revoke).toBe('committed');
    expect(w.devices.A.returned).toEqual([]);
    finish(w);
  });

  add('C3: a create repeated after another computer deleted the conversation does not bring it back', () => {
    let w = look(createdLost(), 'B');
    w = rpc(play(w, { t: 'deleteConversation', d: 'B' }), 'B');
    w = rpc(w, 'A');
    expect(okOf(w)).toMatchObject({ replayed: true, now: { deleted: true } });
    expect(w.server.conv.writer.at).toBe('deleted');
    expect(w.server.conv.inputs).toHaveLength(1);
    expect(w.devices.A.copy?.linked).toBe(false);
    finish(w);
  });

  add('C4: a send that arrives after its revoke is terminated', () => {
    let w = play(idle(), followUp('A'), { t: 'drive', d: 'A' }, { t: 'returnOp', d: 'A' }, { t: 'drive', d: 'A' }, { t: 'serve', n: 1 });
    expect(okOf(w).outcome.revoke).toBe('neverReceived');
    w = play(w, { t: 'serve', n: 0 });
    expect(w.lastAnswer).toEqual({ type: 'error', code: 'requestTerminated' });
    w = play(w, { t: 'reply', n: 0 }, { t: 'reply', n: 0 });
    expect(w.devices.A.returned).toHaveLength(1);
    expect(w.server.conv.run).toBeNull();
    const end = finish(w);
    expect(end.server.conv.inputs.filter((i) => i.freshStarts > 0).map((i) => i.messageId)).toEqual([M]);
  });

  add('C5: revoking a create that never started keeps a conversation another computer wrote to', () => {
    let w = play(created(), ev('takeSlot'), ev('prepFail'));
    expect(input(w, M).state).toBe('unstarted');
    w = rpc(play(look(w, 'B'), followUp('B')), 'B');
    const n = lastMessage(w, 'B');
    w = play(w, ev('takeSlot'), ev('grant'));
    w = rpc(play(look(w, 'A'), { t: 'returnInput', d: 'A', messageId: M }), 'A');
    expect(okOf(w).outcome).toMatchObject({ revoke: 'withdrawn', conversation: 'kept' });
    expect(w.server.conv.run).toEqual({ messageId: n, phase: 'running' });
    finish(w);
  });

  add('C6: a second revoke after a lost one repeats that the input was committed', () => {
    let w = play(createdLost(), ev('takeSlot'), ev('grant'));
    w = askLost(play(w, { t: 'deleteConversation', d: 'A' }), 'A');
    expect(okOf(w).outcome).toMatchObject({ revoke: 'committed', conversation: 'removed' });
    const source = anyOp(w, 'A', 'createTask').requestId;
    w = play(w, raw('A', { kind: 'revokeInput', requestId: 'second', messageId: M, sourceKind: 'create', sourceRequestId: source, mode: 'ifNotCommitted' }));
    expect(okOf(w).outcome.revoke).toBe('committed');
    const end = finish(w);
    expect(end.devices.A.execs).toEqual({});
    expect(end.devices.A.copy).toBeNull();
  });

  add('C7: cancelling a move back whose completion was lost finds it completed and installs the package', () => {
    let w = rpc(play(idle(), followUp('A')), 'A');
    const m2 = lastMessage(w, 'A');
    w = askLost(downloadPackage(w, 'A'), 'A');
    expect(w.server.conv.writer).toMatchObject({ at: 'device', device: 'A' });
    w = rpc(play(w, { t: 'cancelMove', d: 'A' }), 'A');
    expect(okOf(w).outcome.move).toBe('completed');
    const completed = w.server.conv.closedMoves.find((m) => m.end === 'completed');
    expect(w.devices.A.copy).toMatchObject({ writable: true, installedPackage: completed?.packageVersion });
    expect(w.devices.A.held.map((h) => h.messageId)).toEqual([m2]);
    finish(rpc(w, 'A'));
  });

  add('C8: a move request that arrives after its revoke is terminated', () => {
    let w = play(idle(), { t: 'moveBack', d: 'A' }, { t: 'drive', d: 'A' }, { t: 'cancelMove', d: 'A' }, { t: 'drive', d: 'A' }, { t: 'serve', n: 1 }, { t: 'serve', n: 0 });
    expect(w.lastAnswer).toEqual({ type: 'error', code: 'requestTerminated' });
    expect(w.server.conv.move).toBeNull();
    w = play(w, { t: 'reply', n: 0 }, { t: 'reply', n: 0 });
    expect(w.devices.A.ops.every((o) => o.closed)).toBe(true);
    finish(w);
  });

  add('C9: a handoff that arrives after its revoke and a delete creates nothing', () => {
    let w = play(localWithHeld(['M1']), { t: 'toCloud', d: 'A', folder: false }, { t: 'drive', d: 'A' }, { t: 'cancelToCloud', d: 'A' }, { t: 'deleteConversation', d: 'A' });
    w = play(w, { t: 'drive', d: 'A' }, { t: 'serve', n: 1 }, { t: 'reply', n: 0 });
    expect(w.devices.A.held.map((h) => h.messageId)).toEqual(['M1']);
    w = rpc(w, 'A');
    w = play(w, { t: 'serve', n: 0 });
    expect(w.lastAnswer).toEqual({ type: 'error', code: 'requestTerminated' });
    expect(w.server.conv.inputs).toEqual([]);
    expect(w.server.conv.run).toBeNull();
    expect(w.devices.A.copy).toBeNull();
    finish(w);
  });

  add('C10: removing the computer that asked for a move back frees the conversation', () => {
    let w = play(downloadPackage(idle(), 'A'), removeDevice('A'));
    expect(w.server.conv.move).toBeNull();
    expect(w.server.conv.closedMoves[0].end).toBe('superseded');
    w = rpc(play(look(w, 'B'), followUp('B')), 'B');
    expect(okOf(w).outcome.result).toBe('accepted');
    w = runToEnd(w);
    expect(input(w, lastMessage(w, 'B')).state).toBe('done');
    finish(w);
  });

  add('C11: revoking an offered input ends the move back, and the input runs once, on its sender', () => {
    let w = downloadPackage(look(createdLost(), 'B'), 'B');
    expect(input(w, M).state).toBe('offered');
    w = rpc(play(w, { t: 'runHere', d: 'A' }), 'A');
    expect(okOf(w).outcome.revoke).toBe('withdrawn');
    expect(openOp(w, 'A', 'localRun').state).toBe('permit');
    w = play(w, { t: 'localStart', d: 'A' }, { t: 'localFinish', d: 'A' });
    w = rpc(w, 'B');
    expect(okOf(w).outcome.move).toBe('superseded');
    expect(input(w, M).state).toBe('withdrawn');
    const end = finish(w);
    expect(starts(end, M)).toBe(1);
    expect(end.devices.A.execs[M]).toBe(1);
  });

  add('C12: a withdrawn input stays withdrawn when the move back is cancelled or expires', () => {
    const revoked = rpc(play(downloadPackage(look(createdLost(), 'B'), 'B'), { t: 'runHere', d: 'A' }), 'A');
    const cancelled = rpc(play(revoked, { t: 'cancelMove', d: 'B' }), 'B');
    expect(okOf(cancelled).outcome.move).toBe('superseded');
    expect(input(cancelled, M)).toMatchObject({ state: 'withdrawn', freshStarts: 0 });
    const expired = play(revoked, advance(DAY));
    expect(input(expired, M)).toMatchObject({ state: 'withdrawn', freshStarts: 0 });
    expect(input(finish(cancelled), M).freshStarts).toBe(0);
    expect(input(finish(expired), M).freshStarts).toBe(0);
  });

  add('C13: revoking a create with `always` keeps a conversation in which another computer set a goal', () => {
    let w = play(createdLost(), ev('takeSlot'), ev('grant'));
    w = play(w, raw('B', { kind: 'goalSet', requestId: 'g1', messageId: 'G' }));
    expect(okOf(w).outcome.result).toBe('accepted');
    w = rpc(play(w, { t: 'deleteConversation', d: 'A' }), 'A');
    expect(okOf(w).outcome).toMatchObject({ revoke: 'committed', conversation: 'kept' });
    expect(w.server.conv.goal).toBe('set');
    expect(w.server.conv.writer.at).toBe('cloud');
    expect(w.devices.A.copy?.linked).toBe(true);
    finish(w);
  });

  add('C14: a paused queue waits for the user and then starts every input once, in order', () => {
    let w = play(twoQueued(), raw('B', { kind: 'pause', requestId: 'p1' }));
    expect(w.server.conv.run).toBeNull();
    expect(step(w, ev('takeSlot'))).toBeNull();
    expect(input(w, 'M1').state).toBe('queued');
    expect(input(finish(w), 'M1').state).toBe('queued');
    w = play(w, raw('B', { kind: 'continue', requestId: 'c1' }));
    w = runToEnd(runToEnd(w));
    expect(w.server.conv.ledger).toEqual(['M1', 'M2']);
    expect([input(w, 'M1').freshStarts, input(w, 'M2').freshStarts]).toEqual([1, 1]);
    finish(w);
  });

  add('C15: revoking a send that never started leaves the run of a later message alone', () => {
    let w = rpc(play(idle(), followUp('A')), 'A');
    const m = lastMessage(w, 'A');
    w = play(w, ev('takeSlot'), ev('prepFail'));
    w = rpc(play(look(w, 'B'), followUp('B')), 'B');
    const n = lastMessage(w, 'B');
    w = look(play(w, ev('takeSlot'), ev('grant')), 'A');
    expect(w.devices.A.copy?.inputs.find((i) => i.runLive)?.messageId).toBe(n);
    w = rpc(play(w, { t: 'returnInput', d: 'A', messageId: m }), 'A');
    expect(okOf(w).outcome.revoke).toBe('withdrawn');
    expect(w.server.conv.run).toEqual({ messageId: n, phase: 'running' });
    finish(w);
  });

  add('C16: the second of two move requests gets a recorded refusal, also when repeated', () => {
    let w = play(look(idle(), 'B'), { t: 'moveBack', d: 'A' }, { t: 'moveBack', d: 'B' });
    w = askLost(rpc(w, 'A'), 'B');
    const refusal = okOf(w).outcome;
    expect(refusal).toMatchObject({ result: 'refused', reason: 'moving' });
    w = rpc(w, 'B');
    expect(okOf(w)).toMatchObject({ replayed: true, outcome: refusal });
    expect(anyOp(w, 'B', 'toDevice').closed).toBe(true);
    finish(w);
  });

  add('C17: a move back that fails resumes the held run and stays failed', () => {
    let w = rpc(play(cloudTaskRunning(), { t: 'moveBack', d: 'A' }), 'A');
    expect(w.server.conv.run?.phase).toBe('held');
    const request = openOp(w, 'A', 'toDevice').requestId;
    w = play(rpc(play(w, ev('moveReady')), 'A'), ev('moveFail'));
    expect(w.server.conv.run?.phase).toBe('queued');
    w = rpc(w, 'A');
    expect(okOf(w).outcome.move).toBe('failed');
    w = play(w, raw('A', { kind: 'revokeMove', requestId: 'again', targetRequestId: request }));
    expect(okOf(w).outcome.move).toBe('failed');
    w = play(w, ev('takeSlot'), ev('grant'), ev('runEnd'));
    expect(input(w, M)).toMatchObject({ state: 'done', freshStarts: 1 });
    finish(w);
  });

  add('C18: a send during a move back waits and is refused once the conversation has left the cloud', () => {
    let w = play(look(downloadPackage(idle(), 'A'), 'B'), followUp('B'));
    const m = lastMessage(w, 'B');
    w = ask(w, 'B');
    expect(w.lastAnswer).toEqual({ type: 'error', code: 'busy' });
    w = play(w, { t: 'reply', n: 0 });
    expect(openOp(w, 'B', 'followUp').state).toBe('asked');
    w = rpc(rpc(w, 'A'), 'A');
    w = rpc(w, 'B');
    expect(okOf(w).outcome).toMatchObject({ result: 'refused', reason: 'notInCloud' });
    expect(w.server.conv.inputs.some((i) => i.messageId === m)).toBe(false);
    expect(openOp(w, 'B', 'followUp').state).toBe('refused');
    finish(w);
  });

  add('C19: a stop and a move back both hand over every waiting input', () => {
    const stopped = rpc(play(twoQueued(), { t: 'stop', d: 'A' }), 'A');
    expect(okOf(stopped).outcome.inputs).toEqual(['M1', 'M2']);
    expect(stopped.server.conv.inputs.map((i) => [i.state, i.holder])).toEqual([['handed', 'A'], ['handed', 'A']]);
    const moving = downloadPackage(look(twoQueued(), 'B'), 'B');
    expect(moving.server.conv.move?.manifest).toEqual(['M1', 'M2']);
    expect(openOp(moving, 'B', 'toDevice').manifest).toEqual(['M1', 'M2']);
    finish(stopped);
    finish(moving);
  });

  add('C20: an input whose preparation failed stays readable and can be withdrawn', () => {
    let w = rpc(play(idle(), followUp('A')), 'A');
    const m = lastMessage(w, 'A');
    w = look(play(w, ev('takeSlot'), ev('prepFail')), 'A');
    expect(input(w, m).state).toBe('unstarted');
    expect(w.devices.A.copy?.inputs.find((i) => i.messageId === m)).toMatchObject({ state: 'unstarted', content: true });
    w = rpc(play(w, { t: 'returnInput', d: 'A', messageId: m }), 'A');
    expect(okOf(w).outcome.revoke).toBe('withdrawn');
    expect(w.devices.A.returned.map((r) => r.messageId)).toEqual([m]);
    finish(w);
  });

  add('C21: an input revoked while it was preparing never starts', () => {
    let w = rpc(play(idle(), followUp('A')), 'A');
    const m = lastMessage(w, 'A');
    w = look(play(w, ev('takeSlot')), 'A');
    expect(input(w, m).state).toBe('preparing');
    w = rpc(play(w, { t: 'returnInput', d: 'A', messageId: m }), 'A');
    expect(okOf(w).outcome.revoke).toBe('withdrawn');
    expect(step(w, ev('grant'))).toBeNull();
    expect(input(finish(w), m).freshStarts).toBe(0);
  });

  add('C22: a snapshot read in parts is one version, and a write in between makes the copy read again', () => {
    let w = play(twoQueued(), { t: 'list', d: 'A' }, { t: 'read', d: 'A' });
    expect(w.devices.A.reading?.received).toBe(1);
    const version = w.devices.A.reading?.snapshot.version;
    w = play(w, ev('takeSlot'), ev('grant'), ev('writeBegin'), ev('writeCommit'), { t: 'read', d: 'A' });
    expect(w.devices.A.copy?.version).toEqual(version);
    expect(w.devices.A.copy?.inputs.map((i) => i.messageId)).toEqual(['M1', 'M2']);
    w = play(w, { t: 'list', d: 'A' });
    expect(w.devices.A.listed?.now.contentRevision).toBeGreaterThan(version?.contentRevision ?? 0);
    w = play(w, { t: 'read', d: 'A' });
    expect(w.devices.A.copy?.ledger).toEqual(['M1']);
    finish(w);
  });

  add('C23: a tool result that changes no message count still changes the content version', () => {
    let w = look(play(cloudTaskRunning(), ev('writeBegin'), ev('writeCommit')), 'A');
    const version = w.devices.A.copy?.version;
    expect(version).toEqual({ seq: w.server.conv.seq, contentRevision: w.server.conv.contentRevision });
    w = play(w, ev('writeBegin'), ev('writeCommit'));
    expect(w.server.conv.ledger).toEqual([M]);
    expect(w.server.conv.contentRevision).toBeGreaterThan(version?.contentRevision ?? 0);
    w = play(w, { t: 'list', d: 'A' }, { t: 'read', d: 'A' });
    expect(w.devices.A.copy?.version?.contentRevision).toBe(w.server.conv.contentRevision);
    finish(w);
  });

  /** A moved the conversation back together with a message that had not started. */
  function movedBackWithMessage(): { world: World; m: string } {
    const sent = rpc(play(idle(), followUp('A')), 'A');
    const m = lastMessage(sent, 'A');
    const world = moveBack(sent, 'A');
    expect(openOpCount(world, 'A')).toBe(0);
    expect(world.devices.A.copy?.installedPackage).toBe(world.server.conv.closedMoves[0].packageVersion);
    expect(world.devices.A.held.map((h) => h.messageId)).toEqual([m]);
    return { world, m };
  }

  function openOpCount(w: World, d: DeviceId): number {
    return w.devices[d].ops.filter((o) => !o.closed).length;
  }

  add('C24: a handed input given back with the conversation runs once, in the cloud', () => {
    const { world, m } = movedBackWithMessage();
    let w = rpc(play(world, { t: 'toCloud', d: 'A', folder: false }), 'A');
    expect(input(w, m)).toMatchObject({ state: 'queued', holder: null, hasBody: true });
    w = runToEnd(w);
    const end = finish(w);
    expect(starts(end, m)).toBe(1);
    expect(end.devices.A.execs).toEqual({});
  });

  add('C25: a handed input that ran on the computer is done when the conversation goes back', () => {
    const { world, m } = movedBackWithMessage();
    let w = play(world, { t: 'dispatchHeld', d: 'A' }, { t: 'localStart', d: 'A' }, { t: 'localFinish', d: 'A' });
    w = rpc(play(w, { t: 'toCloud', d: 'A', folder: false }), 'A');
    expect(input(w, m).state).toBe('done');
    expect(starts(finish(w), m)).toBe(1);
  });

  add('C26: a create repeated before and after its receipt expired finds the conversation deleted', () => {
    let w = rpc(play(look(createdLost(), 'B'), { t: 'deleteConversation', d: 'B' }), 'B');
    const op = anyOp(w, 'A', 'createTask');
    w = rpc(w, 'A');
    expect(okOf(w).now.deleted).toBe(true);
    w = play(w, advance(25 * HOUR), raw('A', { kind: 'create', requestId: op.requestId, messageId: M, digest: M }));
    expect(okOf(w)).toMatchObject({ replayed: true, now: { deleted: true } });
    w = play(w, { t: 'list', d: 'A' });
    // The cloud list has no task; the message stays in a conversation of this computer alone.
    expect(w.devices.A.listed?.exists).toBe(false);
    expect(w.devices.A.copy).toMatchObject({ linked: false, writable: true });
    expect(w.devices.A.messages[0].mark).toBe('notRun');
    finish(w);
  });

  add('C27: a new conversation is synced, synced again and handed to the cloud', () => {
    let w = play(localWithHeld([]), { t: 'mirror', d: 'A' });
    expect(w.server.conv.writer).toMatchObject({ at: 'device', device: 'A', valid: true });
    w = play(w, { t: 'mirror', d: 'A' });
    expect(w.server.conv.writer).toMatchObject({ at: 'device', device: 'A', valid: true });
    w = rpc(play(w, { t: 'toCloud', d: 'A', folder: false }), 'A');
    expect(okOf(w).outcome.result).toBe('accepted');
    expect(w.server.conv.writer).toEqual({ at: 'cloud', fromBackup: false });
    finish(w);
  });

  /** A backup taken while the conversation was in the cloud is restored after A moved it back. */
  function restoredAfterMoveBack(): World {
    const w = moveBack(play(idle(), ev('backup')), 'A');
    return play(w, ev('restore'), connect('A', 'home'), connect('B', 'home'));
  }

  add('C28: after a restore, a reclaim and a move back of another computer exclude each other', () => {
    const packed = downloadPackage(look(restoredAfterMoveBack(), 'B'), 'B');
    expect(packed.server.conv.writer).toEqual({ at: 'cloud', fromBackup: true });

    let first = play(packed, { t: 'list', d: 'A' }, { t: 'reclaim', d: 'A' });
    expect(first.server.conv.closedMoves.map((m) => m.end)).toContain('superseded');
    first = rpc(first, 'B');
    expect(okOf(first).outcome.move).toBe('superseded');
    expect(first.server.conv.writer).toMatchObject({ at: 'device', device: 'A', valid: true });
    finish(first);

    let second = rpc(rpc(packed, 'B'), 'B');
    second = play(second, raw('A', { kind: 'reclaim', requestId: 'late' }));
    expect(okOf(second).outcome.place).toBe('elsewhere');
    expect(second.server.conv.writer).toMatchObject({ at: 'device', device: 'B', valid: true });
    finish(second);
  });

  add('C29: a create withdrawn after another computer deleted the conversation runs once, here', () => {
    let w = rpc(play(look(createdLost(), 'B'), { t: 'deleteConversation', d: 'B' }), 'B');
    w = rpc(play(w, { t: 'runHere', d: 'A' }), 'A');
    expect(okOf(w)).toMatchObject({ outcome: { revoke: 'withdrawn' }, now: { deleted: true } });
    w = play(w, { t: 'localStart', d: 'A' }, { t: 'localFinish', d: 'A' });
    const end = finish(w);
    expect(starts(end, M)).toBe(1);
    expect(end.devices.A.execs[M]).toBe(1);
  });

  add('C30: a delete that arrives after another computer took the conversation is refused', () => {
    let w = downloadPackage(look(idle(), 'B'), 'B');
    w = play(w, { t: 'deleteConversation', d: 'A' }, { t: 'drive', d: 'A' });
    w = rpc(rpc(w, 'B'), 'B');
    w = play(w, { t: 'serve', n: 0 });
    expect(okOf(w)).toMatchObject({ outcome: { deletion: 'refused' }, now: { writer: 'other', deleted: false } });
    w = play(w, { t: 'reply', n: 0 });
    expect(w.server.conv.writer).toMatchObject({ at: 'device', device: 'B' });
    expect(w.devices.A.copy).toMatchObject({ linked: true, writable: false });
    finish(w);
  });

  add('C31: removing the computer a restored backup placed the conversation on returns it to the cloud', () => {
    let w = play(moveBack(idle(), 'A'), ev('backup'), ev('restore'), connect('A', 'home'), connect('B', 'home'));
    expect(w.server.conv.writer).toEqual({ at: 'device', device: 'A', valid: false, fromBackup: true });
    w = look(w, 'B');
    const seq = w.server.conv.seq;
    w = play(w, removeDevice('A'));
    expect(w.server.conv.writer).toEqual({ at: 'cloud', fromBackup: true });
    expect(w.server.conv.seq).toBeGreaterThan(seq);
    w = play(w, { t: 'list', d: 'B' });
    expect(step(w, { t: 'read', d: 'B' })?.devices.B.copy?.version?.seq).toBe(w.server.conv.seq);
    finish(w);
  });

  add('C32: a send whose request never arrived uploads its attachments again after they expired', () => {
    let w = rpc(play(idle(), followUp('A', true)), 'A');
    const m = lastMessage(w, 'A');
    const request = openOp(w, 'A', 'followUp').requestId;
    const firstUpload = openOp(w, 'A', 'followUp').beginRequestId;
    w = play(w, { t: 'drive', d: 'A' }, { t: 'loseRequest', n: 0 }, advance(WEEK));
    expect(w.server.uploads).toEqual([]);
    w = ask(w, 'A');
    expect(w.lastAnswer).toEqual({ type: 'error', code: 'attachmentsGone' });
    w = play(w, { t: 'reply', n: 0 });
    expect(openOp(w, 'A', 'followUp')).toMatchObject({ requestId: request, state: 'prepared' });
    expect(openOp(w, 'A', 'followUp').beginRequestId).not.toBe(firstUpload);
    w = rpc(rpc(w, 'A'), 'A');
    expect(okOf(w).outcome.result).toBe('accepted');
    const end = finish(runToEnd(w));
    expect(starts(end, m)).toBe(1);
  });

  add('C32: an accepted send repeats its answer after its attachments would have expired', () => {
    let w = rpc(play(idle(), followUp('A', true)), 'A');
    w = askLost(w, 'A');
    expect(okOf(w).outcome.result).toBe('accepted');
    w = ask(play(w, advance(WEEK)), 'A');
    expect(okOf(w)).toMatchObject({ replayed: true, outcome: { result: 'accepted' } });
    expect(w.server.uploads.filter((u) => u.used)).toHaveLength(1);
    finish(w);
  });

  add('C33: attachments published for a message that is revoked unsent are removed, and only those', () => {
    let w = play(idle(), followUp('A', true), { t: 'drive', d: 'A' }, { t: 'returnOp', d: 'A' });
    w = rpc(w, 'A');
    expect(okOf(w).outcome.revoke).toBe('neverReceived');
    w = play(w, { t: 'serve', n: 0 });
    expect(w.lastAnswer).toEqual({ type: 'error', code: 'requestTerminated' });
    expect(w.server.uploads).toEqual([]);
    expect(w.server.sharedFolderOtherFiles).toBe(1);
    expect(w.devices.A.returned).toMatchObject([{ attachments: true, attachmentsComplete: true }]);
    finish(w);
  });

  add('C34: a revoke answered `withdrawn` is carried out again on a restored backup', () => {
    let w = play(createdLost(), ev('backup'));
    w = rpc(play(w, { t: 'runHere', d: 'A' }), 'A');
    expect(okOf(w).outcome.revoke).toBe('withdrawn');
    w = play(w, { t: 'localStart', d: 'A' }, { t: 'localFinish', d: 'A' }, ev('restore'));
    expect(input(w, M)).toMatchObject({ state: 'withdrawn', freshStarts: 0 });
    expect(w.server.conv.run).toBeNull();
    expect(input(finish(w), M).freshStarts).toBe(0);
  });

  add('C35: two large messages that never started are read whole, in several parts', () => {
    let w = rpc(play(idle(), followUp('A')), 'A');
    const m = lastMessage(w, 'A');
    w = rpc(play(play(w, ev('takeSlot'), ev('prepFail')), followUp('A')), 'A');
    const n = lastMessage(w, 'A');
    w = play(w, ev('takeSlot'), ev('prepFail'), { t: 'list', d: 'B' }, { t: 'read', d: 'B' });
    expect(w.devices.B.reading?.snapshot.chunks).toBe(2);
    expect(w.devices.B.copy).toBeNull();
    w = play(w, { t: 'read', d: 'B' });
    expect(w.devices.B.copy?.inputs.map((i) => [i.messageId, i.state, i.content])).toEqual([[m, 'unstarted', true], [n, 'unstarted', true]]);
    finish(w);
  });
});

group('counterexamples the fifth review found missing', () => {
  add('an input that ran before another computer deleted the conversation offers no second run', () => {
    let w = rpc(play(look(runToEnd(createdLost()), 'B'), { t: 'deleteConversation', d: 'B' }), 'B');
    w = rpc(play(w, { t: 'runHere', d: 'A' }), 'A');
    expect(okOf(w)).toMatchObject({ outcome: { revoke: 'committed', conversation: 'removed' }, now: { deleted: true } });
    expect(w.devices.A.messages[0].mark).toBe('cloud');
    expect(w.devices.A.ops.some((o) => o.kind === 'localRun')).toBe(false);
    expect(step(w, { t: 'runHere', d: 'A' })).toBeNull();
    expect(starts(finish(w), M)).toBe(1);
  });

  add('a create answered while its computer was closed links the conversation another computer took', () => {
    let w = moveBack(look(createdLost(), 'B'), 'B');
    w = step(w, { t: 'quit', d: 'A' }) ?? w;
    w = rpc(w, 'A');
    expect(okOf(w)).toMatchObject({ replayed: true, now: { writer: 'other' } });
    expect(w.devices.A.copy).toMatchObject({ linked: true, writable: false });
    expect(w.devices.A.messages[0].mark).toBe('elsewhere');
    expect(finish(w).devices.A.execs).toEqual({});
  });

  add('a handoff accepted before another computer deleted the conversation leaves no cloud copy', () => {
    let w = askLost(play(localWithHeld(['M1']), { t: 'toCloud', d: 'A', folder: false }), 'A');
    w = rpc(play(look(w, 'B'), { t: 'deleteConversation', d: 'B' }), 'B');
    w = rpc(w, 'A');
    expect(okOf(w)).toMatchObject({ replayed: true, outcome: { result: 'accepted' }, now: { deleted: true } });
    expect(w.devices.A.copy?.linked ?? false).toBe(false);
    expect(input(finish(w), 'M1').freshStarts).toBe(0);
  });

  add('a cancel repeated after its answer was lost gets the same answer', () => {
    let w = rpc(play(idle(), { t: 'moveBack', d: 'A' }), 'A');
    w = askLost(play(w, { t: 'cancelMove', d: 'A' }), 'A');
    expect(okOf(w).outcome.move).toBe('cancelled');
    w = rpc(w, 'A');
    expect(okOf(w).outcome.move).toBe('cancelled');
    expect(w.devices.A.ops.every((o) => o.closed)).toBe(true);
    finish(w);
  });

  add('a message sent while another runs waits and is submitted once that run has ended', () => {
    let w = ask(play(cloudTaskRunning(), followUp('A')), 'A');
    const m2 = lastMessage(w, 'A');
    expect(w.lastAnswer).toEqual({ type: 'error', code: 'busy' });
    w = play(w, { t: 'reply', n: 0 });
    expect(w.server.conv.inputs).toHaveLength(1);
    w = play(w, ev('runEnd'));
    w = runToEnd(rpc(w, 'A'));
    const end = finish(w);
    expect(starts(end, M)).toBe(1);
    expect(starts(end, m2)).toBe(1);
    expect(end.server.conv.ledger).toEqual([m2]);
  });

  add('a snapshot that was being read when the conversation was deleted is not installed', () => {
    let w = play(twoQueued(), { t: 'list', d: 'B' }, { t: 'read', d: 'B' });
    expect(w.devices.B.reading?.received).toBe(1);
    w = rpc(play(w, { t: 'deleteConversation', d: 'A' }), 'A');
    w = play(w, { t: 'read', d: 'B' });
    expect(w.devices.B).toMatchObject({ copy: null, reading: null, knownDeleted: true });
    expect(step(w, { t: 'read', d: 'B' })).toBeNull();
    finish(w);
  });

  add('messages waiting on a computer stay paused after an interruption and go on after a normal end', () => {
    const held = moveBack(twoQueued(), 'A');
    expect(held.devices.A.held.map((h) => [h.messageId, h.auto])).toEqual([['M1', true], ['M2', true]]);
    const started = play(held, { t: 'dispatchHeld', d: 'A' }, { t: 'localStart', d: 'A' });

    const interrupted = finish(play(started, { t: 'quit', d: 'A' }));
    expect(interrupted.devices.A.held).toMatchObject([{ messageId: 'M2', state: 'held', auto: false }]);
    expect(interrupted.devices.A.execs).toEqual({ M1: 1 });

    const ended = finish(play(started, { t: 'localFinish', d: 'A' }));
    expect(ended.devices.A.held).toEqual([]);
    expect(ended.devices.A.execs).toEqual({ M1: 1, M2: 1 });
  });

  add('a release of an upload and nothing else is closed unsent on another data line', () => {
    let w = play(idle(), followUp('A', true));
    w = rpc(w, 'A');
    w = play(w, { t: 'returnOp', d: 'A' });
    w = rpc(w, 'A');
    expect(openOp(w, 'A', 'releaseUpload').asked).toBe(false);
    w = play(w, ev('backup'), ev('restore'), connect('A', 'home'), { t: 'driveUpload', d: 'A' });
    expect(w.requests).toEqual([]);
    expect(w.devices.A.ops.every((o) => o.closed)).toBe(true);
    finish(w);
  });
});

group('the sixteen findings of the fifth review', () => {
  add('1: a run that had its permit resumes after a restart without a second start', () => {
    let w = play(cloudTaskRunning(), ev('restart'));
    expect(w.server.conv.run).toEqual({ messageId: M, phase: 'queued' });
    expect(input(w, M).state).toBe('started');
    w = play(w, ev('takeSlot'), ev('grant'));
    expect(w.server.conv.run?.phase).toBe('running');
    expect(input(w, M).freshStarts).toBe(1);
    finish(play(w, ev('runEnd')));

    const lost = play(cloudTaskRunning(), ev('restart'), ev('prepFail'));
    expect(input(lost, M)).toMatchObject({ state: 'done', freshStarts: 1 });
    finish(lost);

    const early = play(created(), ev('takeSlot'), ev('restart'));
    expect(input(early, M).state).toBe('queued');
    expect(input(play(early, ev('takeSlot'), ev('grant')), M).freshStarts).toBe(1);
  });

  add('2: a stop hands over the input that was preparing together with the waiting ones', () => {
    let w = play(twoQueued(), ev('takeSlot'));
    expect(input(w, 'M1').state).toBe('preparing');
    w = rpc(play(w, { t: 'stop', d: 'A' }), 'A');
    expect(okOf(w).outcome.inputs).toEqual(['M1', 'M2']);
    expect(step(w, ev('grant'))).toBeNull();
    const end = finish(w);
    expect(end.devices.A.held.map((h) => h.messageId)).toEqual(['M1', 'M2']);
    expect(input(end, 'M1').freshStarts).toBe(0);
  });

  add('3: each waiting message of one handoff is withdrawn by itself, as is a goal message', () => {
    let w = look(twoQueued(), 'A');
    expect(w.devices.A.copy?.inputs.map((i) => i.sourceKind)).toEqual(['toCloud', 'toCloud']);
    w = rpc(play(w, { t: 'returnInput', d: 'A', messageId: 'M2' }), 'A');
    expect(okOf(w).outcome.revoke).toBe('withdrawn');
    expect([input(w, 'M1').state, input(w, 'M2').state]).toEqual(['queued', 'withdrawn']);
    w = rpc(play(w, { t: 'returnInput', d: 'A', messageId: 'M1' }), 'A');
    expect(w.devices.A.returned.map((r) => r.messageId)).toEqual(['M2', 'M1']);
    expect(w.server.conv.writer.at).toBe('cloud');
    finish(w);

    let goal = play(cloudTaskRunning(), raw('B', { kind: 'goalSet', requestId: 'g1', messageId: 'G' }));
    goal = play(goal, raw('B', { kind: 'revokeInput', requestId: 'r1', messageId: 'G', sourceKind: 'goalSet', sourceRequestId: 'g1', mode: 'ifNotCommitted' }));
    expect(okOf(goal).outcome).toMatchObject({ revoke: 'withdrawn', conversation: 'kept' });
    expect(goal.server.conv.run?.messageId).toBe(M);
    finish(goal);
  });

  add('4: after the user kept the conversation on another data line, the old delete is never sent', () => {
    const pending = play(createdLost(), { t: 'deleteConversation', d: 'A' });
    const target = openOp(pending, 'A', 'createTask').id;

    let unsent = play(pending, connect('A', 'away'), { t: 'resolve', d: 'A', opId: target, choice: 'keep' });
    expect(anyOp(unsent, 'A', 'revoke').closed).toBe(true);
    unsent = finish(play(unsent, connect('A', 'home')));
    expect(unsent.server.conv.writer.at).toBe('cloud');
    expect(unsent.server.conv.requests.map((r) => r.kind)).toEqual(['create']);
    expect(unsent.devices.A.copy?.linked).toBe(true);

    let sent = play(pending, { t: 'drive', d: 'A' }, { t: 'loseRequest', n: 0 }, connect('A', 'away'), { t: 'resolve', d: 'A', opId: target, choice: 'keep' });
    expect(openOp(sent, 'A', 'revoke')).toMatchObject({ queryOnly: true });
    sent = finish(play(sent, connect('A', 'home')));
    expect(sent.server.conv.writer.at).toBe('cloud');
    expect(sent.server.conv.requests.map((r) => r.kind)).toEqual(['create']);
  });

  add('5: a message taken back after its record closed has all its attachments', () => {
    let w = rpc(rpc(play(idle(), followUp('A', true)), 'A'), 'A');
    const m = lastMessage(w, 'A');
    expect(w.devices.A.ops.filter((o) => !o.closed)).toEqual([]);
    expect(w.devices.A.attachmentCopies).toEqual([m]);
    w = play(w, { t: 'moveOriginal', d: 'A', messageId: m }, ev('takeSlot'), ev('prepFail'));
    w = look(w, 'A');
    expect(w.devices.A.attachmentCopies).toEqual([m]);
    w = rpc(play(w, { t: 'returnInput', d: 'A', messageId: m }), 'A');
    expect(w.devices.A.returned).toEqual([{ messageId: m, attachments: true, attachmentsComplete: true }]);
    finish(w);

    let ran = runToEnd(rpc(rpc(play(idle(), followUp('A', true)), 'A'), 'A'));
    ran = look(ran, 'A');
    expect(ran.devices.A.attachmentCopies).toEqual([]);
  });

  add('6: a handoff with a folder uploads first, packs in one write, and uploads again when the upload is gone', () => {
    let w = rpc(play(localWithHeld(['M1']), { t: 'toCloud', d: 'A', folder: true }), 'A');
    expect(openOp(w, 'A', 'toCloud')).toMatchObject({ state: 'uploaded', pkg: null });
    expect(w.devices.A.copy?.writable).toBe(true);

    const cancelled = play(w, { t: 'cancelToCloud', d: 'A' });
    expect(cancelled.devices.A.held.map((h) => h.messageId)).toEqual(['M1']);
    expect(cancelled.devices.A.copy?.writable).toBe(true);
    expect(finish(cancelled).server.uploads).toEqual([]);

    w = ask(play(w, advance(WEEK)), 'A');
    expect(w.lastAnswer).toEqual({ type: 'error', code: 'uploadGone' });
    w = play(w, { t: 'reply', n: 0 });
    const packed = openOp(w, 'A', 'toCloud');
    expect(packed).toMatchObject({ state: 'prepared', pkg: { queued: ['M1'] } });
    expect(w.devices.A.copy?.writable).toBe(false);
    expect(w.devices.A.held).toEqual([]);
    w = rpc(rpc(w, 'A'), 'A');
    expect(okOf(w).outcome.result).toBe('accepted');
    expect(anyOp(w, 'A', 'toCloud').pkg?.digest).toBe(packed.pkg?.digest);
    expect(input(w, 'M1').state).toBe('queued');
    finish(w);
  });

  add('7: a snapshot is taken from committed files only', () => {
    let w = play(cloudTaskRunning(), ev('writeBegin'), { t: 'list', d: 'B' }, { t: 'read', d: 'B' });
    expect(w.devices.B.copy).toBeNull();
    expect(w.devices.B.reading).toBeNull();
    w = play(w, ev('writeCommit'), { t: 'read', d: 'B' });
    expect(w.devices.B.copy?.ledger).toEqual([M]);
    finish(w);

    const before = play(cloudTaskRunning(), ev('writeBegin'));
    const crashed = play(before, ev('restart'));
    expect(crashed.server.conv.writing).toBeNull();
    expect(crashed.server.conv.ledger).toEqual([M]);
    expect(crashed.server.conv.contentRevision).toBeGreaterThan(before.server.conv.contentRevision);
    finish(crashed);

    const packing = rpc(play(before, { t: 'moveBack', d: 'A' }), 'A');
    expect(step(packing, ev('moveReady'))).toBeNull();
    expect(play(packing, ev('writeCommit'), ev('moveReady')).server.conv.move?.ledger).toEqual([M]);
  });

  add('8: a deletion learnt while a snapshot is read ends the read', () => {
    const reading = play(twoQueued(), { t: 'list', d: 'B' }, { t: 'read', d: 'B' });
    const deleted = rpc(play(reading, { t: 'deleteConversation', d: 'A' }), 'A');

    const byList = play(deleted, { t: 'list', d: 'B' });
    expect(byList.devices.B).toMatchObject({ copy: null, reading: null, knownDeleted: true });
    expect(step(byList, { t: 'read', d: 'B' })).toBeNull();
    finish(byList);

    const byChunk = play(deleted, { t: 'read', d: 'B' });
    expect(deleted.server.snapshots.B).not.toBeNull();
    expect(byChunk.devices.B).toMatchObject({ copy: null, reading: null, knownDeleted: true });
    finish(byChunk);
  });

  add('9: a run that fails before it gets a slot leaves its input returnable, and a pause ends what the goal queued', () => {
    const failed = play(twoQueued(), ev('prepFail'));
    expect(input(failed, 'M1')).toMatchObject({ state: 'unstarted', hasBody: true });
    expect(failed.server.conv.run).toEqual({ messageId: 'M2', phase: 'queued' });
    finish(failed);

    let goal = runToEnd(play(idle(), raw('B', { kind: 'goalSet', requestId: 'g1', messageId: 'G' })));
    goal = play(goal, ev('goalNext'), ev('takeSlot'));
    expect(input(goal, 'goal1').state).toBe('preparing');
    goal = play(goal, raw('B', { kind: 'pause', requestId: 'p1' }));
    expect(input(goal, 'goal1').state).toBe('withdrawn');
    expect(goal.server.conv.run).toBeNull();
    finish(goal);
  });

  add('10: a goal set on a restored conversation is not cleared by the computer that had moved it back', () => {
    let w = play(idle(), ev('backup'));
    w = play(moveBack(w, 'A'), ev('restore'), connect('A', 'home'), connect('B', 'home'));
    w = play(w, raw('B', { kind: 'goalSet', requestId: 'g1', messageId: 'G' }));
    expect(w.server.conv.writer).toEqual({ at: 'cloud', fromBackup: false });
    w = play(w, raw('A', { kind: 'reclaim', requestId: 'q1' }));
    expect(okOf(w).outcome).toMatchObject({ result: 'refused', reason: 'inCloud' });
    w = play(w, { t: 'list', d: 'A' });
    expect(w.devices.A.copy).toMatchObject({ linked: false, detached: true, writable: true });
    const end = finish(w);
    expect(end.server.conv.goal).toBe('set');
    expect(end.server.conv.writer.at).toBe('cloud');
    expect(input(end, 'G').state).toBe('done');
  });

  add('11: the start data of an input stays until its run has ended for good', () => {
    let w = look(play(cloudTaskRunning(), ev('writeBegin'), ev('writeCommit')), 'B');
    expect(input(w, M).hasBody).toBe(true);
    w = play(w, ev('restart'), ev('takeSlot'), ev('grant'));
    expect(input(w, M).hasBody).toBe(true);
    w = look(play(w, ev('runEnd')), 'B');
    expect(input(w, M).hasBody).toBe(false);
    finish(w);
  });

  add('12: messages a stop handed to a computer are given back to the read-only cloud conversation', () => {
    let w = rpc(rpc(play(twoQueued(), { t: 'stop', d: 'A' }), 'A'), 'A');
    expect(w.devices.A.held).toHaveLength(2);
    expect(w.devices.A.copy?.writable).toBe(false);
    expect(input(w, 'M1').hasBody).toBe(false);
    w = play(w, { t: 'giveBack', d: 'A' });
    expect(w.devices.A.held.map((h) => h.state)).toEqual(['returning', 'returning']);
    w = rpc(w, 'A');
    expect(w.devices.A.held).toEqual([]);
    expect(w.server.conv.inputs.map((i) => [i.state, i.hasBody])).toEqual([['queued', true], ['queued', true]]);
    const end = finish(w);
    expect([starts(end, 'M1'), starts(end, 'M2')]).toEqual([1, 1]);

    let refused = rpc(rpc(play(twoQueued(), { t: 'stop', d: 'A' }), 'A'), 'A');
    refused = rpc(play(look(refused, 'B'), { t: 'deleteConversation', d: 'B' }), 'B');
    refused = rpc(play(refused, { t: 'giveBack', d: 'A' }), 'A');
    expect(okOf(refused).outcome.result).toBe('refused');
    expect(refused.devices.A.held.map((h) => h.state)).toEqual(['held', 'held']);
    expect(refused.devices.A.copy).toMatchObject({ linked: false, writable: true });
    finish(refused);
  });

  add('13: cancelling a move request that was refused returns that refusal', () => {
    let w = play(look(idle(), 'B'), { t: 'moveBack', d: 'A' }, { t: 'moveBack', d: 'B' });
    w = askLost(rpc(w, 'A'), 'B');
    w = rpc(play(w, { t: 'cancelMove', d: 'B' }), 'B');
    expect(okOf(w)).toMatchObject({ outcome: { move: 'refused', reason: 'moving' }, now: { writer: 'cloud' } });
    expect(w.devices.B.ops.every((o) => o.closed)).toBe(true);
    expect(w.server.conv.move?.device).toBe('A');
    finish(w);
  });

  add('14: after the application closed during a local run, the other waiting messages do not start by themselves', () => {
    const held = moveBack(twoQueued(), 'A');
    const unregistered = play(held, { t: 'dispatchHeld', d: 'A' }, { t: 'quit', d: 'A' });
    expect(unregistered.devices.A.held.map((h) => [h.messageId, h.state, h.auto])).toEqual([['M1', 'held', false], ['M2', 'held', false]]);
    const end = finish(unregistered);
    expect(end.devices.A.execs).toEqual({});
    expect(end.devices.A.held).toHaveLength(2);
  });

  add('15: attachments published for a send the server refused are removed when the message is taken back', () => {
    let w = rpc(play(look(idle(), 'B'), followUp('A', true)), 'A');
    const m = lastMessage(w, 'A');
    w = moveBack(w, 'B');
    w = rpc(w, 'A');
    expect(okOf(w).outcome).toMatchObject({ result: 'refused', reason: 'notInCloud' });
    expect(w.server.uploads.map((u) => [u.messageId, u.used])).toEqual([[m, false]]);
    w = rpc(play(w, { t: 'returnOp', d: 'A' }), 'A');
    expect(w.server.uploads).toEqual([]);
    expect(w.server.sharedFolderOtherFiles).toBe(1);
    expect(w.devices.A.returned.map((r) => r.messageId)).toEqual([m]);
    finish(w);
  });

  add('16: a confirmed delete first ends the message that still waits to be sent', () => {
    let w = ask(play(cloudTaskRunning(), followUp('A')), 'A');
    const m2 = lastMessage(w, 'A');
    w = play(w, { t: 'reply', n: 0 }, { t: 'deleteConversation', d: 'A' });
    expect(w.devices.A.ops.filter((o) => !o.closed).map((o) => [o.kind, o.then])).toEqual([['followUp', null], ['revoke', 'none'], ['deleteConversation', null]]);
    w = play(w, ev('runEnd'));
    w = rpc(w, 'A');
    expect(okOf(w).outcome.revoke).toBe('neverReceived');
    w = rpc(w, 'A');
    expect(okOf(w).outcome.deletion).toBe('deleted');
    const end = finish(w);
    expect(input(end, m2)).toMatchObject({ state: 'withdrawn', freshStarts: 0 });
    expect(end.devices.A.copy).toBeNull();
  });

  add('16: a stop returns the message that waits to be sent, and stops only the run the user saw', () => {
    let w = ask(play(look(cloudTaskRunning(), 'A'), followUp('A')), 'A');
    const m2 = lastMessage(w, 'A');
    w = play(w, { t: 'reply', n: 0 }, { t: 'stop', d: 'A' });
    expect(openOp(w, 'A', 'stopTask').seen).toBe(M);
    w = rpc(w, 'A');
    expect(w.devices.A.returned.map((r) => r.messageId)).toEqual([m2]);
    w = rpc(w, 'A');
    expect(okOf(w).outcome).toMatchObject({ stopped: true, inputs: [] });
    expect(input(w, M).state).toBe('done');
    finish(w);

    let other = play(look(cloudTaskRunning(), 'A'), ev('runEnd'));
    other = rpc(play(look(other, 'B'), followUp('B')), 'B');
    const n = lastMessage(other, 'B');
    other = play(other, ev('takeSlot'), ev('grant'), { t: 'stop', d: 'A' });
    other = rpc(other, 'A');
    expect(okOf(other).outcome).toMatchObject({ stopped: false, inputs: [] });
    expect(other.server.conv.run).toEqual({ messageId: n, phase: 'running' });
    finish(other);
  });
});
