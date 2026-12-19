import { ownCopy } from './desktop.ts';
import { clone } from './server.ts';
import type { Action, DeviceId, Request, ServerEvent, World } from './types.ts';
import { emptyWorld, step } from './world.ts';

let recorder: World[] | null = null;

/** Every state `play` reaches from now on is added to the list; null ends the recording. */
export function recordInto(list: World[] | null): void {
  recorder = list;
}

/** Takes the steps in order. A step that is not available is an error of the sequence. */
export function play(start: World, ...actions: Action[]): World {
  let w = start;
  actions.forEach((action, n) => {
    const next = step(w, action);
    if (!next) throw new Error(`step ${n + 1} is not available: ${JSON.stringify(action)}`);
    w = next;
    recorder?.push(w);
  });
  return w;
}

export function ev(type: Exclude<ServerEvent['type'], 'advance' | 'removeDevice' | 'pair' | 'otherPut'>): Action {
  return { t: 'event', event: { type } };
}

export function advance(by: number): Action {
  return { t: 'event', event: { type: 'advance', by } };
}

export function raw(d: DeviceId, body: Request): Action {
  return { t: 'raw', d, body };
}

/** The computer writes its next request and the server receives it. The answer stays on its way. */
export function ask(w: World, d: DeviceId): World {
  const sent = play(w, { t: 'drive', d });
  if (sent.requests.length === w.requests.length) throw new Error(`${d} had nothing to send`);
  return play(sent, { t: 'serve', n: sent.requests.length - 1 });
}

/** A whole exchange: request, answer, and the computer's handling of the answer. */
export function rpc(w: World, d: DeviceId): World {
  const asked = ask(w, d);
  return play(asked, { t: 'reply', n: asked.replies.length - 1 });
}

/** The computer releases an upload, or reports a backup, and handles the answer. */
export function rpcUpload(w: World, d: DeviceId): World {
  const sent = play(w, { t: 'driveUpload', d });
  if (sent.requests.length === w.requests.length) throw new Error(`${d} had no upload request to send`);
  const served = play(sent, { t: 'serve', n: sent.requests.length - 1 });
  return play(served, { t: 'reply', n: served.replies.length - 1 });
}

/** A request whose answer is lost. */
export function askLost(w: World, d: DeviceId): World {
  const asked = ask(w, d);
  return play(asked, { t: 'loseReply', n: asked.replies.length - 1 });
}

/** One read or sync of a computer as a whole exchange. The world is returned as it is when the computer has nothing to ask. */
export function sync(w: World, d: DeviceId, t: 'list' | 'read' | 'mirror' | 'reclaim', conversationId?: string): World {
  const act: Action = conversationId !== undefined && t !== 'list' ? { t, d, conversationId } : { t, d };
  const sent = step(w, act);
  if (!sent) return w;
  recorder?.push(sent);
  const served = play(sent, { t: 'serve', n: sent.requests.length - 1 });
  return served.replies.length > sent.replies.length ? play(served, { t: 'reply', n: served.replies.length - 1 }) : served;
}

/** The computer lists the conversations and reads them to the end. */
export function look(w: World, d: DeviceId, conversationId?: string): World {
  let next = sync(w, d, 'list');
  if (conversationId !== undefined) {
    for (let i = 0; i < 3; i += 1) next = sync(next, d, 'read', conversationId);
    return next;
  }
  for (let i = 0; i < 3; i += 1) next = sync(next, d, 'read');
  for (const cid of Object.keys(next.devices[d].extra).sort()) {
    for (let i = 0; i < 3; i += 1) next = sync(next, d, 'read', cid);
  }
  return next;
}

/** The worker registers a write, writes the file and commits it. */
export function write(w: World): World {
  return play(w, ev('writeBegin'), ev('writeFile'), ev('writeCommit'));
}

/** The active input gets its slot and its permit, the worker writes, and the run ends. */
export function runToEnd(w: World): World {
  return play(write(play(w, ev('takeSlot'), ev('grant'))), ev('runEnd'));
}

/** A created a cloud task whose run has its permit. */
export function cloudTaskRunning(): World {
  const created = rpc(play(emptyWorld(), { t: 'create', d: 'A' }), 'A');
  return play(created, ev('takeSlot'), ev('grant'));
}

/** A conversation of A with the given messages waiting to run on this computer; those in `attached` carry attachment files. */
export function localWithHeld(messageIds: string[], attached: string[] = []): World {
  const w = clone(emptyWorld());
  w.attached = [...attached];
  w.originals.A = [...attached];
  w.deviceFiles.A = [...attached];
  w.devices.A.localOriginals = [...attached];
  w.devices.A.seenOrder = [...messageIds];
  w.devices.A.copy = ownCopy();
  w.devices.A.held = messageIds.map((messageId) => ({
    messageId,
    state: 'held',
    auto: true,
    acknowledged: true,
    registered: false,
    finalized: false,
    handoff: null,
    attachments: attached.includes(messageId),
    files: true,
    line: null,
  }));
  return w;
}

/** A conversation of A with two messages waiting to run on this computer, the first with attachment files. */
export function heldWithAttachments(): World {
  return localWithHeld(['M1', 'M2'], ['M1']);
}

/** A handed a conversation with two waiting messages to the cloud; the first has a run and no slot. */
export function twoQueued(): World {
  return rpc(play(localWithHeld(['M1', 'M2']), { t: 'toCloud', d: 'A', folder: false }), 'A');
}

/** A's cloud task has finished its first run; B asked to move it back and the package is ready. */
export function moveReady(): World {
  const done = runToEnd(rpc(play(emptyWorld(), { t: 'create', d: 'A' }), 'A'));
  const asked = rpc(play(look(done, 'B'), { t: 'moveBack', d: 'B' }), 'B');
  return play(asked, ev('moveReady'));
}

/** A cloud conversation was backed up while idle in the cloud and then moved back to B. */
export function backedUpMovedToB(): World {
  const done = play(runToEnd(rpc(play(emptyWorld(), { t: 'create', d: 'A' }), 'A')), ev('backup'));
  const ready = play(rpc(play(look(done, 'B'), { t: 'moveBack', d: 'B' }), 'B'), ev('moveReady'));
  return rpc(rpc(ready, 'B'), 'B');
}

/** A cloud conversation with a queued follow-up moved back to B before receipt confirmation, with a backup taken. */
export function backedUpUnconfirmedMove(): World {
  let w = runToEnd(rpc(play(emptyWorld(), { t: 'create', d: 'A' }), 'A'));
  w = rpc(play(w, raw('A', { kind: 'pause', requestId: 'p0' }), { t: 'followUp', d: 'A', attach: false }), 'A');
  w = look(w, 'B');
  w = play(rpc(play(w, { t: 'moveBack', d: 'B' }), 'B'), ev('moveReady'));
  w = rpc(rpc(w, 'B'), 'B');
  return play(w, ev('backup'));
}

/** A cloud conversation with an active goal that finished its initial turn and was backed up. */
export function backedUpActiveGoal(): World {
  let w = runToEnd(rpc(play(emptyWorld(), { t: 'create', d: 'A' }), 'A'));
  w = runToEnd(play(w, raw('A', { kind: 'goalSet', requestId: 'g0', messageId: 'Gm0' })));
  return play(w, ev('backup'));
}

/** A cloud conversation with an attached queued follow-up backed up on the server. */
export function backedUpAttachedQueued(): World {
  let w = runToEnd(rpc(play(emptyWorld(), { t: 'create', d: 'A' }), 'A'));
  w = play(w, raw('A', { kind: 'pause', requestId: 'p0' }), { t: 'followUp', d: 'A', attach: true });
  w = rpc(rpc(w, 'A'), 'A');
  return play(w, ev('backup'));
}

/** An empty server backup followed by a handed-off cloud run that got its permit and was read by A. */
export function emptyBackupToCloudRunning(): World {
  let w = play(localWithHeld(['M1']), ev('backup'), { t: 'toCloud', d: 'A', folder: false });
  w = rpc(w, 'A');
  w = play(w, ev('takeSlot'), ev('grant'));
  return look(w, 'A');
}

/** A cloud conversation with a queued follow-up and active goal moved back to B with receipt acknowledged. */
export function writableMovedWithHeldAndGoal(): World {
  let w = runToEnd(rpc(play(emptyWorld(), { t: 'create', d: 'A' }), 'A'));
  w = look(w, 'A');
  w = rpc(play(w, { t: 'followUp', d: 'A', attach: false }), 'A');
  w = play(w, raw('A', { kind: 'goalSet', requestId: 'g0', messageId: 'AG0' }), raw('A', { kind: 'pause', requestId: 'p0' }));
  w = look(w, 'B');
  w = play(rpc(play(w, { t: 'moveBack', d: 'B' }), 'B'), ev('moveReady'));
  w = rpc(rpc(rpc(w, 'B'), 'B'), 'B');
  return w;
}

/** A conversation moved to B while A holds a local draft and a deleteConversation record with a persisted refused conclusion. */
export function persistedRefusedDelete(): World {
  let w = runToEnd(rpc(play(emptyWorld(), { t: 'create', d: 'A' }), 'A'));
  w = look(w, 'A');
  w = play(w, { t: 'followUp', d: 'A', attach: false }, { t: 'returnOp', d: 'A' });
  w = look(w, 'B');
  w = play(rpc(play(w, { t: 'moveBack', d: 'B' }), 'B'), ev('moveReady'));
  w = rpc(rpc(w, 'B'), 'B');
  const asked = ask(play(w, { t: 'deleteConversation', d: 'A' }), 'A');
  return play(asked, { t: 'replyQuit', n: asked.replies.length - 1 });
}

/** An earlier empty server backup while A holds a detached local copy and a beside-listed cloud conversation (`otherCopy`). */
export function emptyBackupWithOtherCopy(): World {
  let w = play(emptyWorld(), ev('backup'));
  w = askLost(play(w, { t: 'create', d: 'A' }), 'A');
  w = runToEnd(w);
  w = look(w, 'B');
  w = runToEnd(rpc(play(w, { t: 'followUp', d: 'B', attach: false }), 'B'));
  w = play(
    w,
    { t: 'connect', d: 'A', to: 'off' },
    { t: 'runHere', d: 'A' },
    { t: 'localStart', d: 'A' },
    { t: 'localFinish', d: 'A' },
    { t: 'connect', d: 'A', to: 'home' },
  );
  w = rpc(w, 'A');
  return look(w, 'A');
}

/** A cloud run that committed its write to the message file before reaching `runEnd`. */
export function committedBeforeRunEnd(): World {
  return write(cloudTaskRunning());
}

/** An attached follow-up whose original file was moved on A and whose cloud run became `interrupted`, read by A and B. */
export function crossDeviceInterruptedAttachment(): World {
  let w = runToEnd(rpc(play(emptyWorld(), { t: 'create', d: 'A' }), 'A'));
  w = look(w, 'A');
  w = play(w, { t: 'followUp', d: 'A', attach: true });
  w = rpc(rpc(w, 'A'), 'A');
  w = play(
    w,
    { t: 'moveOriginal', d: 'A', messageId: 'Am4' },
    ev('takeSlot'),
    ev('grant'),
    ev('crash'),
    ev('takeSlot'),
    ev('prepFail'),
  );
  return look(look(w, 'A'), 'B');
}

/** A already generated a saved local copy with history and a pending draft after a backup restore. */
export function savedCopyOnA(): World {
  let w = runToEnd(rpc(play(emptyWorld(), { t: 'create', d: 'A' }), 'A'));
  w = play(w, ev('backup'));
  w = look(w, 'A');
  w = play(w, { t: 'followUp', d: 'A', attach: false }, ev('restore'), { t: 'connect', d: 'A', to: 'home' });
  return look(w, 'A');
}

/** A handed a saved local copy over to the cloud via normal toCloud, with the new cloud conversation active and an earlier backup on the server. */
export function handedOverSavedCopy(): World {
  let w = savedCopyOnA();
  const cpId = w.devices.A.copies[0].id;
  w = rpc(play(w, { t: 'toCloud', d: 'A', folder: false, conversationId: cpId }), 'A');
  return look(w, 'A');
}

/** A holds a read-only cloud copy displaying a server queued input alongside a local unsent follow-up, with an earlier backup on the server. */
export function readOnlyCopyWithServerInputAndUnsentFollowUp(): World {
  let w = runToEnd(rpc(play(emptyWorld(), { t: 'create', d: 'A' }), 'A'));
  w = play(w, ev('backup'), raw('B', { kind: 'pause', requestId: 'p0' }));
  w = look(w, 'B');
  w = rpc(play(w, { t: 'followUp', d: 'B', attach: false }), 'B');
  w = look(w, 'A');
  return play(w, { t: 'followUp', d: 'A', attach: false });
}
