import { hasPermit } from './server.ts';
import type { Action, Answer, Copy, Device, DeviceId, GivenInput, HandedInput, Held, Now, Op, OpKind, Request, SentMessage, ShownLabel, Snapshot, SnapshotInput } from './types.ts';

export function emptyDevice(id: DeviceId): Device {
  return {
    id,
    conn: 'home',
    epoch: 1,
    pairing: 1,
    unpaired: false,
    session: 1,
    counter: 0,
    ops: [],
    held: [],
    returned: [],
    messages: [],
    copy: null,
    reading: null,
    listed: null,
    newest: null,
    knownDeleted: false,
    folderMissing: false,
    attachmentCopies: [],
    movedOriginals: [],
    took: [],
    notices: [],
    otherConversation: false,
    execs: {},
    consented: {},
    wrote: [],
    gone: [],
    erased: false,
    erasedOn: null,
    away: [],
    own: [],
    cutOff: [],
  };
}

export function ownCopy(): Copy {
  return {
    linked: false,
    detached: false,
    epoch: null,
    pairing: 0,
    writable: true,
    version: null,
    locationRevision: 0,
    ledger: [],
    inputs: [],
    run: null,
    goal: false,
    installedPackage: null,
    mirrorSent: false,
    sent: [],
  };
}

export function nextId(dev: Device, prefix: string): string {
  dev.counter += 1;
  return `${dev.id}${prefix}${dev.counter}`;
}

/** Whether the server confirmed what the copy shows on the data line and under the pairing this computer is on. */
export function copyCurrent(dev: Device): boolean {
  const copy = dev.copy;
  return copy !== null && copy.epoch === dev.epoch && copy.pairing === dev.pairing && !dev.unpaired;
}

function openOp(dev: Device, kind: OpKind, part: Partial<Op>): Op {
  // An action on a cloud copy belongs to the data line and the pairing the copy was confirmed on.
  const linked = dev.copy !== null && dev.copy.linked;
  const epoch = linked ? (dev.copy!.epoch ?? 0) : (dev.epoch ?? 0);
  const op: Op = {
    id: nextId(dev, 'o'),
    kind,
    epoch,
    pairing: linked ? dev.copy!.pairing : dev.pairing,
    requestId: nextId(dev, 'r'),
    messageId: null,
    state: 'prepared',
    asked: false,
    published: false,
    closed: false,
    conclusion: null,
    targetOp: null,
    targetKind: null,
    targetRequestId: null,
    sourceKind: null,
    mode: null,
    then: null,
    queryOnly: false,
    cause: null,
    attach: false,
    large: false,
    folder: false,
    beginRequestId: null,
    uploaded: false,
    pkg: null,
    completeRequestId: null,
    content: null,
    seen: null,
    handoff: null,
    ids: [],
    finalized: false,
    resolved: null,
    basis: epoch,
    ...part,
  };
  dev.ops.push(op);
  // A read in progress ends with the user's action; the copy is read again once the record has closed.
  dev.reading = null;
  return op;
}

export function openOps(dev: Device): Op[] {
  return dev.ops.filter((o) => !o.closed);
}

/** The records of the conversation, in the order the user made them. Uploads, backups and local runs are objects of their own. */
export function queueOps(dev: Device): Op[] {
  return dev.ops.filter((o) => !o.closed && o.kind !== 'releaseUpload' && o.kind !== 'localRun' && o.kind !== 'backupSaved');
}

/** The record the driver handles next: the first of the queue, or the revoke that points at it. */
export function headOp(dev: Device): Op | null {
  const queue = queueOps(dev);
  const head = queue[0];
  if (!head) return null;
  return queue.find((o) => o.kind === 'revoke' && o.targetOp === head.id) ?? head;
}

/** Whether the record belongs to the data line and the pairing of this computer, connected. */
export function onLine(dev: Device, op: Op): boolean {
  return dev.conn === 'home' && sameLine(dev, op);
}

function sameLine(dev: Device, op: Op): boolean {
  return dev.epoch !== null && op.epoch === dev.epoch && op.pairing === dev.pairing && !dev.unpaired;
}

function revokeOf(dev: Device, target: Op): Op | null {
  return dev.ops.find((o) => !o.closed && o.kind === 'revoke' && o.targetOp === target.id) ?? null;
}

function mark(dev: Device, messageId: string | null, value: Device['messages'][number]['mark']): void {
  const message = dev.messages.find((m) => m.messageId === messageId);
  if (message) message.mark = value;
}

function forget(dev: Device, messageId: string | null): void {
  dev.messages = dev.messages.filter((m) => m.messageId !== messageId);
}

export function tookKey(handoff: string, messageId: string): string {
  return `${handoff}/${messageId}`;
}

/** Stores the inputs one handover gave this computer, each with its attachments still to be fetched. */
function hold(dev: Device, given: GivenInput[], handoff: string, auto: boolean): void {
  for (const g of given) {
    const key = tookKey(handoff, g.messageId);
    if (dev.took.includes(key)) continue;
    dev.took.push(key);
    // A message this computer already ran, runs or took back is not held a second time; it is confirmed all the same.
    if (dev.copy?.ledger.includes(g.messageId) || dev.returned.some((r) => r.messageId === g.messageId) || dev.held.some((h) => h.messageId === g.messageId && h.state !== 'held')) continue;
    // The row of an earlier handover of the message gives way: the server handed it again.
    dev.held = dev.held.filter((h) => h.messageId !== g.messageId);
    const line = { epoch: dev.epoch!, pairing: dev.pairing };
    dev.held.push({ messageId: g.messageId, state: 'held', auto: auto && !g.skipped, registered: false, finalized: false, handoff, attachments: g.attachments, files: !g.attachments, line });
  }
}

function ready(row: Held): boolean {
  return !row.attachments || row.files;
}

/** An input whose attachments are still to be fetched, while this computer is on another data line or pairing. */
function cutOff(dev: Device, row: Held): boolean {
  return !ready(row) && row.line !== null && (row.line.epoch !== dev.epoch || row.line.pairing !== dev.pairing || dev.unpaired);
}

/**
 * An input a handover gave this computer under a pairing it no longer has. It does not run here: the server takes
 * back such an input this computer had not confirmed (design §3.3), and the user takes it back as a message.
 */
function offPairing(dev: Device, row: Held): boolean {
  return row.line !== null && (row.line.pairing !== dev.pairing || dev.unpaired);
}

/** The next request that acknowledges inputs of one handover: their attachment files first, then the receipt. */
function ackRequest(dev: Device, handoff: string, ids: string[]): Request {
  const missing = dev.held.find((h) => h.handoff === handoff && ids.includes(h.messageId) && !ready(h));
  if (missing) return { kind: 'attachmentsGet', handoff, messageId: missing.messageId };
  return { kind: 'inputsReceived', handoff, messageIds: ids };
}

/** The attachment files of an input are in this computer's own folder. Returns a program error, or null. */
export function takeFiles(dev: Device, handoff: string, messageId: string, found: boolean): string | null {
  const rows = dev.held.filter((h) => h.handoff === handoff && h.messageId === messageId && !h.files);
  if (rows.length === 0) return null;
  if (!found) return `the attachments of ${messageId} handed to ${dev.id} are gone before they were fetched`;
  for (const h of rows) h.files = true;
  return null;
}

/** Ends the link between a copy and the cloud conversation; the copy stays on this computer. */
export function detach(copy: Copy): Copy {
  return { ...copy, linked: false, detached: true, writable: true, version: null, inputs: [], run: null };
}

/** The server still holds the conversation, which the sidebar now lists beside this computer's own copy (design §6.3). */
export function listApart(dev: Device, now: Now | null): void {
  if (now !== null && !now.deleted && now.writer !== 'none') dev.otherConversation = true;
}

/** The user's agreement to one run here ends with that run, which never started (design §6.1). */
function dropConsent(dev: Device, messageId: string): void {
  const left = (dev.consented[messageId] ?? 0) - 1;
  dev.consented = Object.fromEntries(Object.entries({ ...dev.consented, [messageId]: left }).filter(([, n]) => n > 0));
}

function giveUpUpload(dev: Device, op: Op): void {
  if (op.beginRequestId !== null && op.published) {
    openOp(dev, 'releaseUpload', { beginRequestId: op.beginRequestId, epoch: op.epoch, pairing: op.pairing, basis: op.epoch, cause: op.id });
  }
}

// A new upload of a record starts only once the server has answered the release of its earlier one.
function releasing(dev: Device, op: Op): boolean {
  return dev.ops.some((o) => !o.closed && o.kind === 'releaseUpload' && o.cause === op.id);
}

function hasCopy(dev: Device, messageId: string): boolean {
  return dev.attachmentCopies.some((x) => x.messageId === messageId);
}

function keepCopy(dev: Device, messageId: string): void {
  dev.attachmentCopies.push({ messageId, epoch: dev.epoch! });
}

function toReturned(dev: Device, messageId: string, attached?: boolean): void {
  const attachments = attached ?? dev.messages.find((m) => m.messageId === messageId)?.attachments ?? hasCopy(dev, messageId);
  // The attachment copy kept for a returnable message is the source; the original may be gone.
  const attachmentsComplete = !attachments || hasCopy(dev, messageId) || !dev.movedOriginals.includes(messageId);
  dev.returned.push({ messageId, attachments, attachmentsComplete });
  dev.attachmentCopies = dev.attachmentCopies.filter((x) => x.messageId !== messageId);
  forget(dev, messageId);
}

/** A copy whose cloud conversation is deleted stays as this computer's own while it holds something of the user's. */
function dropCopyOfDeleted(dev: Device): void {
  dev.knownDeleted = true;
  dev.reading = null;
  if (!dev.copy) return;
  if (dev.held.length > 0 || dev.returned.length > 0 || queueOps(dev).length > 0 || dev.copy.writable) {
    dev.copy = detach(dev.copy);
  } else {
    dev.copy = null;
  }
}

/** The user deleted the conversation with everything in it. */
function erase(dev: Device): void {
  dev.knownDeleted = true;
  dev.reading = null;
  dev.copy = null;
  dev.messages = [];
  dev.held = [];
  dev.returned = [];
}

function linkCloudCopy(dev: Device, now: Now): void {
  dev.copy = {
    linked: true,
    detached: false,
    epoch: dev.epoch,
    pairing: dev.pairing,
    writable: now.writer === 'caller',
    version: null,
    locationRevision: now.locationRevision,
    ledger: dev.copy?.ledger ?? [],
    inputs: [],
    run: null,
    goal: false,
    installedPackage: dev.copy?.installedPackage ?? null,
    mirrorSent: false,
    sent: dev.copy?.sent ?? [],
  };
}

/** The server accepted these messages at version `at`: the copy shows them until it has read that version. */
function noteSent(dev: Device, messageIds: Array<string | null>, at: number, label: SentMessage['label']): void {
  if (!dev.copy) return;
  const sent = dev.copy.sent.filter((e) => !messageIds.includes(e.messageId));
  for (const messageId of messageIds) if (messageId !== null) sent.push({ messageId, at, label });
  dev.copy = { ...dev.copy, sent };
}

function packed(op: Op): string[] {
  return (op.pkg?.rows ?? []).map((r) => r.messageId);
}

/** The packed inputs of a handoff that did not happen stay with this computer. */
function unpack(dev: Device, op: Op): void {
  for (const row of op.pkg?.rows ?? []) {
    if (!dev.held.some((h) => h.messageId === row.messageId && h.handoff === row.handoff)) dev.held.push({ ...row, state: 'held' });
  }
}

/** A handoff that never left this computer: the copy is as it was before the package was saved. */
function undoPackage(dev: Device, op: Op): void {
  unpack(dev, op);
  if (dev.copy && op.pkg) dev.copy = { ...dev.copy, linked: op.pkg.wasLinked, writable: true };
  giveUpUpload(dev, op);
  op.closed = true;
}

function restoreAfterToCloud(dev: Device, op: Op, now: Now): void {
  unpack(dev, op);
  if (dev.copy) {
    // Before its package is saved a handover leaves the copy as it was.
    const wasLinked = op.pkg?.wasLinked ?? dev.copy.linked;
    if (now.deleted) dev.copy = detach(dev.copy);
    // A conversation that was not linked before the handover stays the computer's own, whoever writes the server's.
    else if (now.writer === 'none' || !wasLinked) dev.copy = { ...dev.copy, linked: wasLinked, writable: true };
    else dev.copy = { ...dev.copy, writable: now.writer === 'caller', locationRevision: now.locationRevision, epoch: dev.epoch, pairing: dev.pairing };
  }
  giveUpUpload(dev, op);
  op.closed = true;
}

/** The completed package becomes the copy: its message file, what it shows beside it, the goal and the handed inputs. */
function installPackage(dev: Device, op: Op, now: Now): void {
  const content = op.content!;
  const deleteQueued = queueOps(dev).some((o) => o.kind === 'deleteConversation');
  dev.copy = {
    linked: !now.deleted,
    detached: now.deleted,
    epoch: dev.epoch,
    pairing: dev.pairing,
    writable: now.writer === 'caller' || now.deleted,
    version: null,
    locationRevision: now.locationRevision,
    ledger: [...content.ledger],
    inputs: content.inputs.map((i) => ({ ...i })),
    run: null,
    goal: content.goal,
    installedPackage: content.packageVersion,
    mirrorSent: false,
    sent: [],
  };
  hold(dev, content.manifest, content.handoff, !deleteQueued && now.writer === 'caller');
  op.handoff = content.handoff;
  op.ids = content.manifest.map((g) => g.messageId);
  if (op.ids.length === 0) op.closed = true;
  else op.state = 'concluded';
}

function finishRevoke(dev: Device, op: Op, result: 'neverSent' | 'neverReceived' | 'withdrawn' | 'committed', now: Now | null): void {
  const target = dev.ops.find((o) => o.id === op.targetOp) ?? null;
  const messageId = op.messageId;
  const notRun = result !== 'committed';
  if (target) {
    if (notRun) giveUpUpload(dev, target);
    target.closed = true;
  }
  op.closed = true;
  if (messageId === null) return;
  // A message that stays in the cloud conversation shows until the copy has read the version of this answer.
  const stays = (): void => noteSent(dev, [messageId], now?.seq ?? 0, 'message');
  switch (op.then) {
    case 'runHere': {
      if (notRun) {
        dev.copy = dev.copy ?? ownCopy();
        mark(dev, messageId, 'local');
        openOp(dev, 'localRun', { messageId, state: 'permit', epoch: op.epoch, pairing: op.pairing, basis: op.epoch });
      } else if (now && !now.deleted && now.writer !== 'none') {
        linkCloudCopy(dev, now);
        mark(dev, messageId, now.writer === 'other' ? 'elsewhere' : 'cloud');
        stays();
      } else {
        dev.copy = dev.copy ?? ownCopy();
        mark(dev, messageId, 'cloud');
      }
      return;
    }
    case 'replace': {
      // The task never left (design §4.4), so the server cannot have run it.
      if (!notRun) throw new Error(`the replaced task ${messageId} was taken by the server`);
      // The task is sent again with the changed files, under ids none of the earlier one used.
      forget(dev, messageId);
      dev.attachmentCopies = dev.attachmentCopies.filter((x) => x.messageId !== messageId);
      const fresh = nextId(dev, 'm');
      dev.messages.push({ messageId: fresh, mark: 'sending', attachments: true, large: false });
      const task = openOp(dev, 'createTask', { messageId: fresh, attach: true });
      task.beginRequestId = nextId(dev, 'u');
      keepCopy(dev, fresh);
      return;
    }
    case 'return': {
      if (notRun) toReturned(dev, messageId);
      else {
        mark(dev, messageId, 'cloud');
        stays();
      }
      return;
    }
    case 'dropLocal': {
      if (now && !now.deleted && now.writer !== 'none') {
        // Others have written to the conversation, so the server kept it: it stays listed here.
        linkCloudCopy(dev, now);
        mark(dev, messageId, 'cloud');
        if (!notRun) stays();
      } else {
        dev.copy = null;
        dev.messages = [];
      }
      return;
    }
    case 'none':
    case null: {
      // A message the user chose to run here while its outcome was unknown.
      if (target?.resolved === 'runHere') {
        settleRunHere(dev, messageId, notRun, now);
        return;
      }
      if (notRun) forget(dev, messageId);
      else {
        mark(dev, messageId, 'cloud');
        stays();
      }
      return;
    }
  }
}

/**
 * The revoke of a new task the user chose to run here while the cloud's answer was unknown (design §6.1, §6.3).
 * The cloud that never runs it leaves the message to this computer. The cloud that ran it before the run here
 * started takes the message back to its conversation; once both ran, the user's own copy stays this computer's
 * conversation and the cloud one is listed beside it.
 */
function settleRunHere(dev: Device, messageId: string, notRun: boolean, now: Now | null): void {
  const started = (dev.execs[messageId] ?? 0) > 0;
  if (notRun) {
    // A run here that ended before it started may be started again: the cloud never runs the message.
    if (dev.messages.find((m) => m.messageId === messageId)?.mark === 'unknown') mark(dev, messageId, 'notRun');
    return;
  }
  if (started) {
    dev.copy = detach(dev.copy ?? ownCopy());
    listApart(dev, now);
    return;
  }
  // The run here has not started: it never will, and the user's agreement to it ends with it.
  for (const o of dev.ops) {
    if (o.closed || o.kind !== 'localRun' || o.messageId !== messageId || o.state !== 'permit') continue;
    o.closed = true;
    dropConsent(dev, messageId);
  }
  if (now && !now.deleted && now.writer !== 'none') {
    linkCloudCopy(dev, now);
    mark(dev, messageId, now.writer === 'other' ? 'elsewhere' : 'cloud');
    noteSent(dev, [messageId], now.seq, 'message');
  } else {
    dev.copy = dev.copy ?? ownCopy();
    mark(dev, messageId, 'cloud');
  }
}

/** The user goes on here with the package this computer saved: its files once, its inputs as messages not sent yet (design §6.3). */
function keepPackageHere(dev: Device, op: Op): void {
  const content = op.content!;
  dev.copy = {
    linked: false,
    detached: true,
    epoch: dev.epoch,
    pairing: dev.pairing,
    writable: true,
    version: null,
    locationRevision: 0,
    ledger: [...content.ledger],
    inputs: [],
    run: null,
    goal: content.goal,
    installedPackage: content.packageVersion,
    mirrorSent: false,
    sent: [],
  };
  for (const g of content.manifest) {
    const key = tookKey(content.handoff, g.messageId);
    if (dev.took.includes(key) || dev.returned.some((r) => r.messageId === g.messageId) || dev.held.some((h) => h.messageId === g.messageId)) continue;
    dev.took.push(key);
    // The attachment files stay on the server of the data line the package came on.
    dev.returned.push({ messageId: g.messageId, attachments: g.attachments, attachmentsComplete: !g.attachments });
    if (g.attachments) dev.cutOff.push(g.messageId);
  }
}

/** A record the user decided about while it was off its data line, once that line is back. */
function settleResolved(dev: Device, op: Op): void {
  const existing = revokeOf(dev, op);
  const sent = op.asked || op.published;
  const moving = (op.kind === 'toCloud' || (op.kind === 'toDevice' && op.state !== 'concluded')) && op.asked;
  const line = { epoch: op.epoch, pairing: op.pairing, basis: op.epoch };
  if (moving) {
    // The server may still carry the move: it is ended there like a move the user cancels.
    if (!existing) openOp(dev, 'revoke', { targetOp: op.id, targetKind: op.kind === 'toCloud' ? 'toCloud' : 'toDevice', targetRequestId: op.requestId, ...line });
    return;
  }
  // The inputs of a handover this computer holds are its own: back on their line it confirms them (§4.3).
  if (op.handoff !== null && op.state === 'concluded') {
    op.resolved = null;
    return;
  }
  if (!sent || (op.kind !== 'createTask' && op.kind !== 'followUp')) {
    op.closed = true;
    if (existing) existing.closed = true;
    return;
  }
  if (existing) return;
  if (op.resolved === 'keep' || op.resolved === 'localOnly') {
    // The user kept the conversation: only the result of the original request is read.
    openOp(dev, 'revoke', { targetOp: op.id, targetKind: 'input', messageId: op.messageId, queryOnly: true, then: 'none', ...line });
    return;
  }
  openOp(dev, 'revoke', {
    targetOp: op.id,
    targetKind: 'input',
    messageId: op.messageId,
    sourceKind: op.kind === 'createTask' ? 'create' : 'send',
    targetRequestId: op.requestId,
    mode: op.kind === 'createTask' && op.resolved === 'abandon' ? 'always' : 'ifNotCommitted',
    then: 'none',
    ...line,
  });
}

function heldGiven(row: Held): GivenInput {
  // A row held for the user to send on waits for the user in the cloud too.
  return { messageId: row.messageId, attachments: row.attachments, skipped: !row.auto };
}

type Driven = { changed: boolean; opId: string | null; request: Request | null };

/** Writes the next request of the head record, or completes a step that needs no request. Returns whether anything happened. */
export function drive(dev: Device): Driven {
  const nothing: Driven = { changed: false, opId: null, request: null };
  const first = queueOps(dev)[0];
  // On another data line or pairing nothing is left to do on the server for the revokes of a closing record;
  // a delete the user confirmed still removes what is here.
  const endRevokesOf = (target: Op): void => {
    for (const o of dev.ops) {
      if (o.closed || o.kind !== 'revoke' || o.targetOp !== target.id) continue;
      o.closed = true;
      if (o.then === 'dropLocal') {
        dev.copy = null;
        dev.messages = [];
      }
    }
  };
  if (first && first.resolved !== null && dev.conn === 'home' && dev.epoch !== null && !sameLine(dev, first)) {
    // The user has decided and this server is on another data line or pairing.
    endRevokesOf(first);
    first.closed = true;
    return { changed: true, opId: first.id, request: null };
  }
  const settled = first && dev.conn === 'home' && dev.epoch !== null && !sameLine(dev, first) ? settledMessage(first) : null;
  if (first && settled !== null) {
    // The saved conclusion of the other data line tells how the message ended; it is shown so and the record closes.
    // A task the cloud ran keeps its cloud conversation: the copy links to it and reads what it is now.
    const saved = first.conclusion!.answer;
    if (first.kind === 'createTask' && settled === 'cloud' && saved.type === 'ok' && !saved.now.deleted) {
      linkCloudCopy(dev, saved.now);
      noteSent(dev, [first.messageId], 0, 'message');
    } else if (first.kind === 'createTask') dev.copy = dev.copy ?? ownCopy();
    mark(dev, first.messageId, settled);
    first.conclusion = null;
    first.closed = true;
    endRevokesOf(first);
    return { changed: true, opId: first.id, request: null };
  }
  const op = headOp(dev);
  if (!op || !onLine(dev, op)) return nothing;
  const send = (request: Request): Driven => ({ changed: true, opId: op.id, request });
  const local: Driven = { changed: true, opId: op.id, request: null };
  if (op.resolved !== null && op.kind !== 'revoke') {
    settleResolved(dev, op);
    return local;
  }
  if (op.conclusion) {
    // The conclusion was saved and the application closed before the record's own steps (D16): what the
    // conversation is now is read first.
    const saved = op.conclusion.request;
    return send({ kind: 'result', requestId: 'requestId' in saved ? saved.requestId : '', messageId: 'messageId' in saved ? saved.messageId : null });
  }
  const upload = (messageId: string | null): Driven => {
    if (releasing(dev, op)) return nothing;
    op.state = 'uploading';
    op.published = true;
    return send({ kind: 'uploadBegin', beginRequestId: op.beginRequestId!, messageId });
  };
  switch (op.kind) {
    case 'createTask': {
      if (op.state === 'blocked') return nothing;
      if (op.attach && !op.uploaded) return upload(op.messageId);
      op.state = 'asked';
      op.asked = true;
      return send({ kind: 'create', requestId: op.requestId, messageId: op.messageId!, digest: op.messageId!, attachments: op.attach });
    }
    case 'followUp': {
      if (op.state === 'refused' || op.state === 'blocked') return nothing;
      if (op.attach && !op.uploaded) return upload(op.messageId);
      op.state = 'asked';
      op.asked = true;
      return send({ kind: 'send', requestId: op.requestId, messageId: op.messageId!, digest: op.messageId!, attachments: op.attach, large: op.large });
    }
    case 'toCloud': {
      if (op.state === 'blocked') return nothing;
      const uploads = op.folder || op.attach;
      if (uploads && !op.uploaded) return upload(null);
      if (op.pkg === null) {
        // One write: the package is saved, the held inputs move into the record, the copy turns read-only.
        const rows = dev.held.filter((h) => h.state === 'held');
        dev.held = dev.held.filter((h) => h.state !== 'held');
        op.pkg = {
          digest: `pkg:${op.id}`,
          rows: rows.map((h) => ({ ...h })),
          ledger: [...(dev.copy?.ledger ?? [])],
          goal: dev.copy?.goal ?? false,
          locationRevision: dev.copy?.locationRevision ?? 0,
          wasLinked: dev.copy?.linked ?? false,
        };
        if (dev.copy) dev.copy = { ...dev.copy, linked: true, writable: false, epoch: op.epoch, pairing: op.pairing };
      }
      op.state = 'asked';
      op.asked = true;
      return send({
        kind: 'toCloud',
        requestId: op.requestId,
        locationRevision: op.pkg.locationRevision,
        packageDigest: op.pkg.digest,
        queued: op.pkg.rows.map(heldGiven),
        ledger: op.pkg.ledger,
        goal: op.pkg.goal,
        beginRequestId: uploads ? op.beginRequestId : null,
      });
    }
    case 'toDevice': {
      switch (op.state) {
        case 'requested':
          op.asked = true;
          return send({ kind: 'moveBackRequest', requestId: op.requestId, locationRevision: dev.copy?.locationRevision ?? 0 });
        case 'receiving':
          return send({ kind: 'pending', moveRequestId: op.requestId });
        case 'received':
          if (dev.folderMissing) {
            // The files of the package go into the conversation's folder, which the user has to choose again.
            op.state = 'needsFolder';
            return local;
          }
          op.state = 'completing';
          return send({ kind: 'moveBackComplete', requestId: op.completeRequestId!, moveRequestId: op.requestId, packageVersion: op.content!.packageVersion });
        case 'completing':
          return send({ kind: 'moveBackComplete', requestId: op.completeRequestId!, moveRequestId: op.requestId, packageVersion: op.content!.packageVersion });
        case 'concluded':
          return send(ackRequest(dev, op.handoff!, op.ids));
        default:
          return nothing;
      }
    }
    case 'stopTask': {
      op.state = 'asked';
      op.asked = true;
      return send({ kind: 'stop', requestId: op.requestId, seen: op.seen });
    }
    case 'revoke': {
      const target = dev.ops.find((o) => o.id === op.targetOp) ?? null;
      if (op.queryOnly) return send({ kind: 'result', requestId: target?.requestId ?? op.targetRequestId ?? '', messageId: op.messageId });
      if (target && !target.asked && !target.published) {
        // Nothing of the target ever left this computer.
        if (op.targetKind === 'input') finishRevoke(dev, op, 'neverSent', null);
        else {
          if (target.kind === 'toCloud') undoPackage(dev, target);
          target.closed = true;
          op.closed = true;
        }
        return local;
      }
      op.asked = true;
      if (op.targetKind === 'input') {
        return send({ kind: 'revokeInput', requestId: op.requestId, messageId: op.messageId!, sourceKind: op.sourceKind!, sourceRequestId: op.targetRequestId!, mode: op.mode! });
      }
      if (op.targetKind === 'toCloud') return send({ kind: 'revokeHandoff', requestId: op.requestId, targetRequestId: op.targetRequestId! });
      return send({ kind: 'revokeMove', requestId: op.requestId, targetRequestId: op.targetRequestId! });
    }
    case 'deleteConversation': {
      op.state = 'asked';
      op.asked = true;
      return send({ kind: 'delete', requestId: op.requestId });
    }
    case 'releaseUpload':
    case 'backupSaved':
    case 'localRun':
      return nothing;
  }
}

/** Releases of uploads and receipts of backups are handled apart from the conversation's queue. Off their data line they close with no request. */
export function driveUpload(dev: Device): Driven {
  const op = dev.ops.find((o) => !o.closed && (o.kind === 'releaseUpload' || (o.kind === 'backupSaved' && o.state === 'asked')));
  if (!op || dev.conn !== 'home' || dev.epoch === null) return { changed: false, opId: null, request: null };
  if (!onLine(dev, op)) {
    op.closed = true;
    if (op.kind === 'backupSaved') dev.notices.push(`backupNotReported:${op.requestId}`);
    return { changed: true, opId: op.id, request: null };
  }
  op.asked = true;
  if (op.kind === 'backupSaved') return { changed: true, opId: op.id, request: { kind: 'backupSaved', backupId: op.requestId } };
  return { changed: true, opId: op.id, request: { kind: 'uploadRelease', beginRequestId: op.beginRequestId! } };
}

function newUpload(dev: Device, op: Op): void {
  giveUpUpload(dev, op);
  op.beginRequestId = nextId(dev, 'u');
  op.published = false;
  op.uploaded = false;
  op.state = op.kind === 'toCloud' && op.pkg !== null ? 'packed' : 'prepared';
}

function older(dev: Device, version: { seq: number; contentRevision: number }): boolean {
  const newest = dev.newest;
  return newest !== null && (version.seq < newest.seq || (version.seq === newest.seq && version.contentRevision < newest.contentRevision));
}

function noteNewest(dev: Device, version: { seq: number; contentRevision: number }): void {
  if (!older(dev, version)) dev.newest = { seq: version.seq, contentRevision: version.contentRevision };
}

/** The server no longer knows this computer: every record waits for the user, and what was read is of no use. */
export function noteUnpaired(dev: Device): void {
  dev.unpaired = true;
  dev.reading = null;
  dev.listed = null;
}

/** Handles the answer to a request of a record. Returns a description of a program error, or null. */
/**
 * The answer arrives, its conclusion is written, and the application closes before the record's own steps.
 * Returns false when the answer concludes nothing, and the answer is then handled as it arrives.
 */
export function saveConclusion(dev: Device, opId: string, request: Request, answer: Answer): boolean {
  const op = dev.ops.find((o) => o.id === opId);
  if (!op || op.closed || !onLine(dev, op) || answer.type !== 'ok' || op.conclusion) return false;
  if (op.kind !== 'revoke' && revokeOf(dev, op)) return false;
  noteNewest(dev, answer.now);
  op.conclusion = { request, answer };
  return true;
}

export function onAnswer(dev: Device, opId: string, request: Request, answer: Answer): string | null {
  const op = dev.ops.find((o) => o.id === opId);
  if (!op || op.closed || !onLine(dev, op)) return null;
  if (answer.type === 'error' && answer.code === 'notPaired') {
    noteUnpaired(dev);
    return null;
  }
  if (answer.type === 'ok' || answer.type === 'result') noteNewest(dev, answer.now);
  if (answer.type === 'result' && op.conclusion) {
    // The saved conclusion is handled as its answer, with the conversation as it is now.
    const saved = op.conclusion;
    op.conclusion = null;
    if (saved.answer.type !== 'ok') return `the saved conclusion of ${op.id} is no command answer`;
    return onAnswer(dev, opId, saved.request, { ...saved.answer, replayed: true, now: answer.now, input: answer.input });
  }
  // Once a revoke points at a record, the answer of the revoke decides how the record ends.
  if (op.kind !== 'revoke' && revokeOf(dev, op)) return null;
  if (answer.type === 'error') {
    switch (answer.code) {
      case 'busy':
      case 'maintenance':
      case 'dataEpochChanged':
      case 'snapshotExpired':
      case 'deleted':
        return null;
      case 'noSpace':
      case 'tooManyUploads':
        // The upload waits until the user tries it again.
        if (request.kind === 'uploadBegin' && op.state === 'uploading') op.state = 'blocked';
        return null;
      case 'requestConflict':
        return `requestConflict for ${op.kind} ${op.requestId}`;
      case 'attachmentsGone':
      case 'uploadGone':
        newUpload(dev, op);
        return null;
      case 'requestTerminated': {
        // The request was revoked and never received: the same end as that revoke's answer.
        if (op.kind === 'createTask') {
          mark(dev, op.messageId, 'notRun');
          dev.copy = dev.copy ?? ownCopy();
          op.closed = true;
        } else if (op.kind === 'followUp' && op.messageId) {
          toReturned(dev, op.messageId);
          op.closed = true;
        } else if (op.kind === 'toCloud') {
          undoPackage(dev, op);
        } else {
          op.closed = true;
        }
        return null;
      }
      case 'notPaired':
        return null;
    }
  }
  if (answer.type === 'upload') {
    if (op.kind === 'releaseUpload') {
      op.closed = true;
      return null;
    }
    if (request.kind !== 'uploadBegin' || op.state !== 'uploading' || request.beginRequestId !== op.beginRequestId) return null;
    if (answer.result === 'alreadyHandled') {
      newUpload(dev, op);
      return null;
    }
    op.uploaded = true;
    op.state = op.kind === 'toCloud' && op.pkg !== null ? 'packed' : 'prepared';
    return null;
  }
  if (answer.type === 'file') {
    if (request.kind !== 'attachmentsGet') return null;
    return takeFiles(dev, request.handoff, request.messageId, answer.found);
  }
  if (answer.type === 'ack') {
    if (op.kind === 'backupSaved' && request.kind === 'backupSaved') {
      op.closed = true;
      return null;
    }
    if (request.kind !== 'inputsReceived' || op.state !== 'concluded' || request.handoff !== op.handoff) return null;
    if (!answer.accepted) return `the server did not take the receipt of the handover ${request.handoff}`;
    op.closed = true;
    return null;
  }
  if (answer.type === 'pending') {
    if (op.kind !== 'toDevice' || op.state !== 'receiving') return null;
    if (answer.stage === 'preparing') return null;
    if (answer.stage === 'ready' && answer.content !== null) {
      op.content = answer.content;
      op.state = 'received';
      return null;
    }
    op.closed = true;
    return null;
  }
  if (answer.type === 'result') {
    if (op.kind !== 'revoke' || !op.queryOnly) return null;
    const target = dev.ops.find((o) => o.id === op.targetOp);
    if (target) target.closed = true;
    op.closed = true;
    const accepted = answer.known && answer.outcome?.result === 'accepted';
    // An accepted input that was withdrawn or ended unstarted never ran and never will.
    const dropped = accepted && (answer.input === 'withdrawn' || answer.input === 'unstarted');
    if (target?.kind === 'createTask' && target.resolved === 'keep' && accepted && !answer.now.deleted && answer.now.writer !== 'none') {
      linkCloudCopy(dev, answer.now);
      mark(dev, op.messageId, dropped ? 'notRun' : answer.now.writer === 'other' ? 'elsewhere' : 'cloud');
    } else {
      // A task whose cloud conversation is gone stays here as this computer's own conversation.
      if (target?.kind === 'createTask') dev.copy = dev.copy ?? ownCopy();
      mark(dev, op.messageId, dropped ? 'notRun' : accepted ? 'cloud' : 'unknown');
    }
    if (accepted && !dropped) noteSent(dev, [op.messageId], answer.now.seq, 'message');
    return null;
  }
  if (answer.type !== 'ok') return null;
  const { outcome, now } = answer;
  switch (op.kind) {
    case 'createTask': {
      if (request.kind !== 'create' || op.state !== 'asked') return null;
      const ran = answer.input !== null && hasPermit(answer.input);
      if (outcome.result === 'accepted' && !now.deleted) {
        linkCloudCopy(dev, now);
        mark(dev, op.messageId, now.writer === 'other' ? 'elsewhere' : 'cloud');
        noteSent(dev, [op.messageId], now.seq, 'message');
      } else {
        dev.copy = dev.copy ?? ownCopy();
        mark(dev, op.messageId, ran ? 'cloud' : 'notRun');
      }
      op.closed = true;
      return null;
    }
    case 'followUp': {
      if (request.kind !== 'send' || op.state !== 'asked') return null;
      if (outcome.result === 'accepted') {
        // Accepting and closing are one write; the attachment copy stays while the message can be returned.
        mark(dev, op.messageId, 'cloud');
        noteSent(dev, [op.messageId], now.seq, 'message');
        op.closed = true;
      } else {
        op.state = 'refused';
      }
      return null;
    }
    case 'toCloud': {
      if (request.kind !== 'toCloud' || op.state !== 'asked') return null;
      if (outcome.result === 'accepted') {
        if (now.deleted) dropCopyOfDeleted(dev);
        else if (dev.copy) dev.copy = { ...dev.copy, linked: true, writable: now.writer === 'caller', locationRevision: now.locationRevision };
        if (!now.deleted) noteSent(dev, packed(op), now.seq, 'waiting');
        op.closed = true;
      } else {
        restoreAfterToCloud(dev, op, now);
      }
      return null;
    }
    case 'toDevice': {
      if (request.kind === 'moveBackRequest' && op.state === 'requested') {
        if (outcome.result === 'accepted') op.state = 'receiving';
        else op.closed = true;
        return null;
      }
      if (request.kind !== 'moveBackComplete' || op.state !== 'completing') return null;
      if (outcome.move === 'completed') installPackage(dev, op, now);
      else if (outcome.move === 'ready') op.state = 'receiving';
      else if (outcome.move !== 'preparing') op.closed = true;
      return null;
    }
    case 'stopTask': {
      if (request.kind !== 'stop' || op.state !== 'asked') return null;
      op.closed = true;
      return null;
    }
    case 'revoke': {
      const target = dev.ops.find((o) => o.id === op.targetOp) ?? null;
      if (request.kind === 'revokeInput') {
        if (outcome.result === 'refused' || outcome.revoke === null) return `a revoke of ${op.messageId} was refused`;
        finishRevoke(dev, op, outcome.revoke, now);
        return null;
      }
      if (request.kind === 'revokeHandoff') {
        if (target && !target.closed && target.resolved !== null) {
          // The user went on with the copy on this computer while the record was off its data line.
          giveUpUpload(dev, target);
          target.closed = true;
          // The cloud took the conversation as well: it is listed beside this computer's own copy.
          if (outcome.target === 'accepted') listApart(dev, now);
        } else if (target && !target.closed) {
          if (outcome.target === 'accepted') {
            if (now.deleted) dropCopyOfDeleted(dev);
            else if (dev.copy) dev.copy = { ...dev.copy, linked: true, writable: now.writer === 'caller', locationRevision: now.locationRevision };
            if (!now.deleted) noteSent(dev, packed(target), now.seq, 'waiting');
            target.closed = true;
          } else {
            restoreAfterToCloud(dev, target, now);
          }
        }
        op.closed = true;
        return null;
      }
      if (request.kind === 'revokeMove') {
        if (target && !target.closed) {
          if (outcome.move === 'completed' && target.content !== null) installPackage(dev, target, now);
          else target.closed = true;
        }
        op.closed = true;
      }
      return null;
    }
    case 'deleteConversation': {
      if (request.kind !== 'delete') return null;
      if (outcome.deletion === 'refused') {
        // The conversation is on another computer: the copy stays and shows where it is, with the messages
        // the delete gave back to the user.
        if (dev.copy) dev.copy = { ...dev.copy, writable: now.writer === 'caller', locationRevision: now.locationRevision };
      } else {
        erase(dev);
      }
      op.closed = true;
      return null;
    }
    case 'releaseUpload':
    case 'backupSaved':
    case 'localRun':
      return null;
  }
}

function blocksSending(dev: Device): boolean {
  return queueOps(dev).some((o) => o.kind !== 'followUp' && o.kind !== 'revoke');
}

function inCloudCopy(dev: Device): boolean {
  return dev.copy !== null && dev.copy.linked && !dev.copy.writable && copyCurrent(dev);
}

function localWorkOpen(dev: Device): boolean {
  return dev.held.some((h) => h.state !== 'held') || dev.ops.some((o) => !o.closed && o.kind === 'localRun');
}

/** What the user chooses for a record that is off its data line. */
/** A saved conclusion of a message that tells how the message ends: refused, or given its permit. */
function settledMessage(op: Op): 'cloud' | 'notRun' | null {
  const answer = op.conclusion?.answer;
  if ((op.kind !== 'createTask' && op.kind !== 'followUp') || answer?.type !== 'ok') return null;
  if (answer.outcome.result !== 'accepted') return 'notRun';
  return answer.input !== null && hasPermit(answer.input) ? 'cloud' : null;
}

function resolve(dev: Device, op: Op, choice: string): boolean {
  // Without a connection the record waits; a choice exists only once the computer has seen another data line or lost its pairing.
  if (op.closed || op.resolved !== null || sameLine(dev, op) || op.kind === 'releaseUpload' || op.kind === 'localRun' || op.kind === 'backupSaved') return false;
  // A message whose saved conclusion tells how it ended leaves the user nothing to choose.
  if (settledMessage(op) !== null) return false;
  const sent = op.asked || op.published;
  const messageId = op.messageId;
  switch (op.kind) {
    case 'createTask': {
      if (choice === 'runHere' && messageId) {
        dev.copy = dev.copy ?? ownCopy();
        mark(dev, messageId, 'local');
        openOp(dev, 'localRun', { messageId, state: 'permit', epoch: dev.epoch ?? 0, pairing: dev.pairing, basis: dev.epoch });
        if (sent) dev.consented[messageId] = (dev.consented[messageId] ?? 0) + 1;
      } else if (choice === 'abandon' || choice === 'keep') {
        mark(dev, messageId, sent ? 'unknown' : 'notSent');
      } else if (choice === 'localOnly') {
        dev.copy = null;
        dev.messages = [];
      } else return false;
      break;
    }
    case 'followUp': {
      // Design §6.3 offers a follow-up two choices; a message the server refused stays marked as not sent.
      if (choice === 'return' && messageId) toReturned(dev, messageId);
      else if (choice === 'abandon') mark(dev, messageId, sent && op.state !== 'refused' ? 'unknown' : 'notSent');
      else return false;
      break;
    }
    case 'toCloud': {
      if (choice !== 'continueHere') return false;
      // A handoff that was sent may have been accepted; the user goes on here knowing that.
      if (op.asked) for (const row of op.pkg?.rows ?? []) dev.consented[row.messageId] = (dev.consented[row.messageId] ?? 0) + 1;
      unpack(dev, op);
      if (dev.copy) dev.copy = detach(dev.copy);
      listApart(dev, dev.listed?.exists ? dev.listed.now : null);
      break;
    }
    case 'revoke': {
      // A revoke with no target record: the message was accepted earlier and its record is closed.
      if (op.targetOp !== null) return false;
      if (choice === 'return' && messageId) {
        // The message may have run in the cloud; the user takes it back knowing that.
        toReturned(dev, messageId);
        if (op.asked) dev.consented[messageId] = (dev.consented[messageId] ?? 0) + 1;
      } else if (choice !== 'abandon') return false;
      // Back on its line the revoke still withdraws the message there; what is here the user has decided already.
      op.then = 'none';
      break;
    }
    case 'toDevice': {
      // With the package saved here, the user may go on with it on this computer (design §6.3).
      if (choice === 'continueHere' && op.content !== null && op.state !== 'concluded') {
        keepPackageHere(dev, op);
        // The conversation the package came from stays on the server until a list says otherwise.
        if (dev.listed === null) dev.otherConversation = true;
        else listApart(dev, dev.listed.exists ? dev.listed.now : null);
      } else if (choice !== 'abandon') return false;
      break;
    }
    case 'stopTask': {
      if (choice !== 'abandon') return false;
      break;
    }
    case 'deleteConversation': {
      if (choice === 'localOnly') {
        dev.copy = null;
        dev.messages = [];
      } else if (choice !== 'keep') return false;
      break;
    }
  }
  op.resolved = choice;
  // The choice covers the revoke the user's earlier action made for this record: one that
  // never left is not sent any more. One that left changes nothing here: when the user keeps the
  // conversation it only asks what became of the original request, otherwise it is sent again on its data line.
  const keeps = choice === 'keep' || choice === 'localOnly';
  const pending = revokeOf(dev, op);
  if (pending) {
    if (!pending.asked) pending.closed = true;
    else {
      pending.queryOnly = keeps;
      pending.then = 'none';
    }
  }
  if (keeps) {
    for (const other of queueOps(dev)) {
      if (other.kind === 'deleteConversation' && !other.asked) other.closed = true;
      if (other.kind === 'revoke' && other.mode === 'always' && !other.asked) other.closed = true;
      // The revokes the delete made, and that never left, end with it.
      if (other.kind === 'revoke' && other.cause !== null && !other.asked && (op.kind !== 'deleteConversation' || other.cause === op.id)) other.closed = true;
      // Those that left only read what became of their message (design §6.3).
      if (op.kind === 'deleteConversation' && other.kind === 'revoke' && other.cause === op.id && other.asked) {
        other.queryOnly = true;
        other.then = 'none';
      }
    }
  }
  // On the same server the old data line does not come back, nor does a pairing that ended: nothing is left to do for the record.
  if (dev.conn === 'home' && dev.epoch !== null && !sameLine(dev, op)) {
    op.closed = true;
    if (pending) pending.closed = true;
  }
  return true;
}

/** An action of the user or of this computer alone. Returns false, with the device untouched, when it is not available. */
export function act(dev: Device, action: Action, mayCreate: boolean): boolean {
  return actOn(dev, action, mayCreate);
}

function actOn(dev: Device, action: Action, mayCreate: boolean): boolean {
  const queue = queueOps(dev);
  // The model follows one server: connected to another one, the user only decides about what is here.
  const here = ['resolve', 'quit', 'localStart', 'localClose', 'localFinish', 'dispatchHeld', 'heldToReturned', 'dropReturned', 'moveOriginal', 'chooseFolder', 'loseFolder', 'saveBackup', 'backupWritten', 'retryUpload'];
  if (dev.conn === 'away' && !here.includes(action.t)) return false;
  // While disconnected, position changes, stops, deletes and server-side input revokes are disabled; new tasks,
  // follow-ups on a current cloud copy, local unsent returns and informed local runs remain available (design §4.4 rule 7, §6.1).
  const offline = [...here, 'create', 'followUp', 'sendReturned', 'runHere', 'returnOp'];
  if (dev.conn === 'off' && !offline.includes(action.t)) return false;
  switch (action.t) {
    case 'create': {
      if (!mayCreate || dev.copy !== null || dev.ops.length > 0 || dev.messages.length > 0 || dev.epoch === null || dev.unpaired) return false;
      const attach = action.attach ?? false;
      const messageId = nextId(dev, 'm');
      dev.messages.push({ messageId, mark: 'sending', attachments: attach, large: false });
      const op = openOp(dev, 'createTask', { messageId, attach });
      if (attach) {
        op.beginRequestId = nextId(dev, 'u');
        keepCopy(dev, messageId);
      }
      return true;
    }
    case 'followUp': {
      if (!inCloudCopy(dev) || blocksSending(dev)) return false;
      const large = action.large ?? false;
      const messageId = nextId(dev, 'm');
      dev.messages.push({ messageId, mark: 'sending', attachments: action.attach, large });
      const op = openOp(dev, 'followUp', { messageId, attach: action.attach, large });
      if (action.attach) {
        op.beginRequestId = nextId(dev, 'u');
        keepCopy(dev, messageId);
      }
      return true;
    }
    case 'runHere': {
      const target = queue.find((o) => o.kind === 'createTask');
      if (target) {
        if (revokeOf(dev, target) || target.resolved !== null || !sameLine(dev, target)) return false;
        if (dev.conn === 'home') {
          openOp(dev, 'revoke', { targetOp: target.id, targetKind: 'input', targetRequestId: target.requestId, sourceKind: 'create', messageId: target.messageId, mode: 'ifNotCommitted', then: 'runHere', epoch: target.epoch, pairing: target.pairing, basis: target.epoch });
          return true;
        }
        // Disconnected while the new task is unconfirmed (design §6.1): an unsent record closes locally, while one
        // that already left runs here with the user's informed consent and queues a revoke for reconnect.
        if (dev.conn !== 'off' || target.conclusion !== null || !target.messageId || dev.ops.some((o) => !o.closed && o.kind === 'localRun')) return false;
        if (!target.asked && !target.published) target.closed = true;
        else {
          target.resolved = 'runHere';
          if (target.asked) dev.consented[target.messageId] = (dev.consented[target.messageId] ?? 0) + 1;
        }
        dev.copy = dev.copy ?? ownCopy();
        mark(dev, target.messageId, 'local');
        openOp(dev, 'localRun', { messageId: target.messageId, state: 'permit', epoch: dev.epoch ?? 0, pairing: dev.pairing, basis: dev.epoch });
        return true;
      }
      // A message still in a linked cloud conversation stays there as an input the server may hand over: it is taken back with returnInput.
      const offered = dev.messages.find((m) => m.mark === 'notRun');
      if (!offered || dev.copy?.linked || dev.ops.some((o) => !o.closed && o.kind === 'localRun')) return false;
      dev.copy = dev.copy ?? ownCopy();
      offered.mark = 'local';
      openOp(dev, 'localRun', { messageId: offered.messageId, state: 'permit', epoch: dev.epoch ?? 0, pairing: dev.pairing, basis: dev.epoch });
      return true;
    }
    case 'replaceTask': {
      // Changed files replace a task only while its request has not left: the server then holds at most its upload.
      const target = queue.find((o) => o.kind === 'createTask' && o.attach);
      if (!target || target.asked || revokeOf(dev, target) || target.resolved !== null || target.conclusion || !onLine(dev, target)) return false;
      openOp(dev, 'revoke', { targetOp: target.id, targetKind: 'input', targetRequestId: target.requestId, sourceKind: 'create', messageId: target.messageId, mode: 'ifNotCommitted', then: 'replace', epoch: target.epoch, pairing: target.pairing, basis: target.epoch });
      return true;
    }
    case 'returnOp': {
      const target = queue.find((o) => o.kind === 'followUp' && !revokeOf(dev, o) && o.resolved === null);
      if (!target || !target.messageId || !sameLine(dev, target)) return false;
      if ((!target.asked && !target.published) || (target.state === 'refused' && !target.published)) {
        toReturned(dev, target.messageId);
        target.closed = true;
        return true;
      }
      if (dev.conn !== 'home') return false;
      // Published attachments are cleared by the server, also after a refusal.
      openOp(dev, 'revoke', { targetOp: target.id, targetKind: 'input', targetRequestId: target.requestId, sourceKind: 'send', messageId: target.messageId, mode: 'ifNotCommitted', then: 'return', epoch: target.epoch, pairing: target.pairing, basis: target.epoch });
      return true;
    }
    case 'returnInput': {
      // A message is taken back from a copy with no record open, and only once.
      if (queue.length > 0 || dev.knownDeleted || !copyCurrent(dev) || !dev.copy!.linked) return false;
      const shown = dev.copy!.inputs.find((i) => i.messageId === action.messageId);
      if (!shown || !shown.mine || !shown.content || shown.sourceRequestId === null || shown.sourceKind === null) return false;
      if (!['queued', 'preparing', 'offered', 'unstarted'].includes(shown.state)) return false;
      if (dev.returned.some((r) => r.messageId === action.messageId)) return false;
      // The files of a returned message come from this computer: one whose files are gone here is not taken back.
      if (shown.attachments && !hasCopy(dev, action.messageId) && dev.movedOriginals.includes(action.messageId)) return false;
      if (!dev.messages.some((m) => m.messageId === action.messageId)) {
        dev.messages.push({ messageId: action.messageId, mark: 'cloud', attachments: shown.attachments, large: shown.large });
      }
      openOp(dev, 'revoke', { targetKind: 'input', targetRequestId: shown.sourceRequestId, sourceKind: shown.sourceKind, messageId: action.messageId, mode: 'ifNotCommitted', then: 'return' });
      return true;
    }
    case 'deleteConversation': {
      if (queue.some((o) => o.kind === 'deleteConversation' || (o.kind === 'revoke' && o.mode === 'always'))) return false;
      if (queue.some((o) => !onLine(dev, o))) return false;
      const creating = queue.find((o) => o.kind === 'createTask');
      if (creating) {
        if (revokeOf(dev, creating) || creating.resolved !== null) return false;
        openOp(dev, 'revoke', { targetOp: creating.id, targetKind: 'input', targetRequestId: creating.requestId, sourceKind: 'create', messageId: creating.messageId, mode: 'always', then: 'dropLocal', epoch: creating.epoch, pairing: creating.pairing, basis: creating.epoch });
        return true;
      }
      if (!dev.copy || localWorkOpen(dev)) return false;
      // A copy whose first mirror may have reached the server is deleted there too.
      if (!dev.copy.linked && !(dev.copy.mirrorSent && dev.copy.writable && !dev.copy.detached)) {
        if (queue.length > 0) return false;
        dev.copy = null;
        dev.messages = [];
        dev.held = [];
        dev.returned = [];
        return true;
      }
      if (dev.copy.linked && !copyCurrent(dev)) return false;
      if (!dev.copy.linked && (dev.epoch === null || dev.unpaired)) return false;
      // Nothing the user sent earlier may still be accepted once the delete is confirmed. A message that
      // never ran comes back to the user, and goes with the conversation only once the delete is done.
      const made: Op[] = [];
      for (const o of queue) {
        if (revokeOf(dev, o)) continue;
        if (o.kind === 'followUp') made.push(openOp(dev, 'revoke', { targetOp: o.id, targetKind: 'input', targetRequestId: o.requestId, sourceKind: 'send', messageId: o.messageId, mode: 'ifNotCommitted', then: 'return' }));
        if (o.kind === 'toCloud') made.push(openOp(dev, 'revoke', { targetOp: o.id, targetKind: 'toCloud', targetRequestId: o.requestId }));
        if (o.kind === 'toDevice' && o.state !== 'concluded') made.push(openOp(dev, 'revoke', { targetOp: o.id, targetKind: 'toDevice', targetRequestId: o.requestId }));
      }
      const deletion = openOp(dev, 'deleteConversation', {});
      for (const r of made) r.cause = deletion.id;
      return true;
    }
    case 'toCloud': {
      // A detached copy is another conversation, which this model does not follow.
      const copy = dev.copy;
      if (!copy || !copy.writable || copy.detached || queue.length > 0 || localWorkOpen(dev) || dev.epoch === null || dev.unpaired) return false;
      if (copy.linked && !copyCurrent(dev)) return false;
      const rows = dev.held.filter((h) => h.state === 'held');
      if (!rows.every(ready)) return false;
      const attach = rows.some((h) => h.attachments);
      const op = openOp(dev, 'toCloud', { folder: action.folder, attach });
      if (action.folder || attach) op.beginRequestId = nextId(dev, 'u');
      return true;
    }
    case 'cancelToCloud': {
      const target = queue.find((o) => o.kind === 'toCloud');
      if (!target || revokeOf(dev, target) || target.resolved !== null || !onLine(dev, target)) return false;
      if (!target.asked) {
        giveUpUpload(dev, target);
        target.closed = true;
        return true;
      }
      openOp(dev, 'revoke', { targetOp: target.id, targetKind: 'toCloud', targetRequestId: target.requestId, epoch: target.epoch, pairing: target.pairing, basis: target.epoch });
      return true;
    }
    case 'moveBack': {
      if (!inCloudCopy(dev) || queue.length > 0) return false;
      openOp(dev, 'toDevice', { state: 'requested', completeRequestId: nextId(dev, 'c') });
      return true;
    }
    case 'cancelMove': {
      const target = queue.find((o) => o.kind === 'toDevice');
      if (!target || target.state === 'concluded' || revokeOf(dev, target) || target.resolved !== null || !onLine(dev, target)) return false;
      if (!target.asked) {
        target.closed = true;
        return true;
      }
      openOp(dev, 'revoke', { targetOp: target.id, targetKind: 'toDevice', targetRequestId: target.requestId, epoch: target.epoch, pairing: target.pairing, basis: target.epoch });
      return true;
    }
    case 'chooseFolder': {
      if (!dev.folderMissing) return false;
      dev.folderMissing = false;
      for (const o of dev.ops) if (!o.closed && o.state === 'needsFolder') o.state = 'received';
      return true;
    }
    case 'loseFolder': {
      if (dev.folderMissing || !queue.some((o) => o.kind === 'toDevice')) return false;
      dev.folderMissing = true;
      return true;
    }
    case 'stop': {
      if (!inCloudCopy(dev) || blocksSending(dev)) return false;
      if (queue.some((o) => !onLine(dev, o))) return false;
      // Messages still waiting to be sent come back to the user before the stop is asked.
      for (const o of queue) {
        if (o.kind !== 'followUp' || revokeOf(dev, o)) continue;
        openOp(dev, 'revoke', { targetOp: o.id, targetKind: 'input', targetRequestId: o.requestId, sourceKind: 'send', messageId: o.messageId, mode: 'ifNotCommitted', then: 'return' });
      }
      // The stop names the run the copy shows, also when it shows none.
      openOp(dev, 'stopTask', { seen: dev.copy!.run });
      return true;
    }
    case 'heldToReturned': {
      // An input whose attachments can no longer be fetched goes back as its text, marked as missing them.
      const row = dev.held.find((h) => h.state === 'held' && (ready(h) || cutOff(dev, h)));
      if (!row) return false;
      dev.held = dev.held.filter((h) => h !== row);
      dev.returned.push({ messageId: row.messageId, attachments: row.attachments, attachmentsComplete: ready(row) });
      if (!ready(row)) dev.cutOff.push(row.messageId);
      return true;
    }
    case 'sendReturned': {
      const row = dev.returned[0];
      if (!row || !inCloudCopy(dev) || blocksSending(dev)) return false;
      // The new record and the removal of the returned row are one write.
      dev.returned = dev.returned.slice(1);
      const messageId = nextId(dev, 'm');
      dev.messages.push({ messageId, mark: 'sending', attachments: row.attachments, large: false });
      const op = openOp(dev, 'followUp', { messageId, attach: row.attachments });
      if (row.attachments) {
        op.beginRequestId = nextId(dev, 'u');
        keepCopy(dev, messageId);
      }
      return true;
    }
    case 'dropReturned': {
      if (dev.returned.length === 0) return false;
      dev.returned = dev.returned.slice(1);
      return true;
    }
    case 'moveOriginal': {
      const message = dev.messages.find((m) => m.messageId === action.messageId);
      if (!message || !message.attachments || dev.movedOriginals.includes(action.messageId)) return false;
      dev.movedOriginals.push(action.messageId);
      return true;
    }
    case 'retryUpload': {
      const op = dev.ops.find((o) => !o.closed && o.state === 'blocked');
      if (!op) return false;
      op.state = op.kind === 'toCloud' && op.pkg !== null ? 'packed' : 'prepared';
      return true;
    }
    case 'saveBackup': {
      if (!dev.copy || dev.ops.some((o) => !o.closed && o.kind === 'backupSaved')) return false;
      openOp(dev, 'backupSaved', { state: 'saving' });
      return true;
    }
    case 'backupWritten': {
      const op = dev.ops.find((o) => !o.closed && o.kind === 'backupSaved' && o.state === 'saving');
      if (!op) return false;
      op.state = 'asked';
      return true;
    }
    case 'resolve': {
      const op = dev.ops.find((o) => o.id === action.opId);
      return op ? resolve(dev, op, action.choice) : false;
    }
    case 'dispatchHeld': {
      // Held messages run in the order they were sent: one still fetching its files holds back those after it.
      const row = dev.held.find((h) => h.state === 'held');
      if (!row || !ready(row) || offPairing(dev, row) || !dev.copy?.writable || localWorkOpen(dev) || queue.some((o) => o.kind === 'toCloud' || o.kind === 'deleteConversation')) return false;
      // The permit is written before anything runs.
      row.state = 'dispatching';
      return true;
    }
    case 'localStart': {
      const op = dev.ops.find((o) => !o.closed && o.kind === 'localRun' && o.state === 'permit');
      const row = dev.held.find((h) => h.state === 'dispatching' && !h.registered);
      const messageId = op?.messageId ?? row?.messageId;
      if (!messageId) return false;
      if (op) op.state = 'running';
      else if (row) row.registered = true;
      dev.execs[messageId] = (dev.execs[messageId] ?? 0) + 1;
      // The run writes its message into the conversation when it registers.
      if (dev.copy && !dev.copy.ledger.includes(messageId)) dev.copy = { ...dev.copy, ledger: [...dev.copy.ledger, messageId] };
      return true;
    }
    case 'localClose': {
      // The executor saves the final state of the run and marks it as its own, before the record closes.
      const op = dev.ops.find((o) => !o.closed && o.kind === 'localRun' && o.state === 'running' && !o.finalized);
      const row = dev.held.find((h) => h.state === 'dispatching' && h.registered && !h.finalized);
      if (op) op.finalized = true;
      else if (row) row.finalized = true;
      else return false;
      return true;
    }
    case 'localFinish': {
      const op = dev.ops.find((o) => !o.closed && o.kind === 'localRun' && o.state === 'running');
      const row = dev.held.find((h) => h.state === 'dispatching' && h.registered);
      if (op) {
        op.finalized = true;
        op.closed = true;
      } else if (row) dev.held = dev.held.filter((h) => h !== row);
      else return false;
      return true;
    }
    case 'quit': {
      let changed = dev.reading !== null;
      let interrupted = false;
      dev.reading = null;
      for (const op of dev.ops) {
        if (op.closed) continue;
        if (op.kind === 'backupSaved' && op.state === 'saving') {
          // The backup file was not written: the record ends and the user is told.
          changed = true;
          op.closed = true;
          dev.notices.push(`backupNotSaved:${op.requestId}`);
          continue;
        }
        if (op.kind !== 'localRun') continue;
        changed = true;
        op.closed = true;
        // No effect happened before the run id reached the message. The user agreed to that one run, which
        // never started: the agreement ends, and a message whose cloud outcome is unknown is shown so until the
        // answer comes. Without such an agreement the user can start it again. A run whose executor saved
        // its final state ended normally.
        if (op.state === 'permit') {
          const agreed = op.messageId !== null && (dev.consented[op.messageId] ?? 0) > 0;
          if (agreed) dropConsent(dev, op.messageId!);
          mark(dev, op.messageId, agreed ? 'unknown' : 'notRun');
          interrupted = true;
        } else if (!op.finalized) {
          mark(dev, op.messageId, 'interrupted');
          interrupted = true;
        }
      }
      for (const h of dev.held) {
        if (h.state !== 'dispatching') continue;
        changed = true;
        if (!h.registered) h.state = 'held';
        if (!h.finalized) interrupted = true;
      }
      dev.held = dev.held.filter((h) => !(h.state === 'dispatching' && h.registered));
      // After an interruption nothing continues by itself.
      if (interrupted) for (const h of dev.held) h.auto = false;
      return changed;
    }
    default:
      return false;
  }
}

/** What a computer does with the list entry of the conversation. */
export function onList(dev: Device, exists: boolean, now: Now): void {
  // An answer older than one already seen on this data line tells nothing new.
  if (older(dev, now)) return;
  noteNewest(dev, now);
  dev.listed = { exists, now };
  followList(dev, now);
  // A conversation the server holds while the copy here is not linked to it is listed as one of its own (§6.3).
  const copy = dev.copy;
  dev.otherConversation = exists && copy !== null && !copy.linked && now.writer !== 'caller';
}

function followList(dev: Device, now: Now): void {
  // While records are open, their answers decide what becomes of the conversation here.
  if (queueOps(dev).length > 0) return;
  if (now.deleted) {
    dropCopyOfDeleted(dev);
    return;
  }
  const copy = dev.copy;
  if (!copy || !copy.linked || !copy.writable) return;
  // A position that a restored backup or a removed device left open is settled by reclaim.
  if (now.fromBackup || now.writer === 'stale' || now.writer === 'callerStale') return;
  if (now.writer === 'caller') dev.copy = { ...copy, epoch: dev.epoch, pairing: dev.pairing };
  else if (now.writer === 'none') dev.copy = { ...copy, linked: false };
  // On another data line or pairing the conversation went on without this computer: what is here stays here.
  else if (copy.epoch !== dev.epoch || copy.pairing !== dev.pairing) dev.copy = detach(copy);
  // The server no longer has the conversation on this computer.
  else dev.copy = { ...copy, writable: false, epoch: dev.epoch, pairing: dev.pairing };
}

export function wantsRead(dev: Device): boolean {
  if (dev.conn !== 'home' || dev.unpaired || dev.knownDeleted || !dev.listed || !dev.listed.exists) return false;
  if (queueOps(dev).length > 0 || localWorkOpen(dev)) return false;
  const copy = dev.copy;
  if (copy && (copy.writable || !copy.linked)) return false;
  if (dev.reading) return true;
  if (!copy || copy.epoch !== dev.epoch || copy.pairing !== dev.pairing || !copy.version) return true;
  return copy.version.seq !== dev.listed.now.seq || copy.version.contentRevision !== dev.listed.now.contentRevision;
}

/** Handles one answer of the snapshot read of the part at `offset`. Returns whether a snapshot was installed. */
export function onChunk(dev: Device, offset: number, answer: Answer): boolean {
  const queued = queueOps(dev).length > 0;
  if (answer.type === 'error') {
    if (answer.code === 'notPaired') noteUnpaired(dev);
    if (answer.code === 'deleted' && !queued) dropCopyOfDeleted(dev);
    if (answer.code === 'snapshotExpired' || answer.code === 'deleted') dev.reading = null;
    return false;
  }
  if (answer.type !== 'chunk') return false;
  // A part that is not the next one of the read in progress belongs to a read that ended.
  if (offset !== (dev.reading?.received ?? 0)) return false;
  if (queued || older(dev, answer.snapshot.version)) {
    dev.reading = null;
    return false;
  }
  dev.reading = { snapshot: answer.snapshot, received: offset + 1 };
  if (!answer.last) return false;
  const snapshot = answer.snapshot;
  dev.reading = null;
  // A deletion learnt while the parts were on their way wins over the snapshot.
  if (dev.knownDeleted) return false;
  noteNewest(dev, snapshot.version);
  install(dev, snapshot);
  return true;
}

function install(dev: Device, snapshot: Snapshot): void {
  const now = snapshot.now;
  dev.copy = {
    linked: true,
    detached: false,
    epoch: dev.epoch,
    pairing: dev.pairing,
    writable: now.writer === 'caller',
    version: snapshot.version,
    locationRevision: now.locationRevision,
    ledger: [...snapshot.ledger],
    inputs: snapshot.inputs,
    run: snapshot.run,
    goal: snapshot.goal,
    installedPackage: dev.copy?.installedPackage ?? null,
    mirrorSent: false,
    // A message the server accepted after the version read is not in it yet.
    sent: (dev.copy?.sent ?? []).filter((e) => e.at > snapshot.version.seq),
  };
  // Inputs handed to this computer whose answer never arrived are taken from the snapshot.
  for (const i of snapshot.inputs) {
    if (i.state === 'handed' && i.holder === dev.id && !i.received && i.content && i.handoff !== null) {
      hold(dev, [{ messageId: i.messageId, attachments: i.attachments, skipped: false }], i.handoff, false);
    }
  }
  // An attachment copy is kept while its message can still be returned. A snapshot that shows the message ran
  // releases it; one that shows it waiting keeps it for the data line of the snapshot. A snapshot that does not
  // show the message releases a copy of its own data line; a copy of another line stays, as the message may
  // come back with a later restore or undo.
  dev.attachmentCopies = dev.attachmentCopies.flatMap(({ messageId, epoch }) => {
    if (dev.ops.some((o) => !o.closed && o.messageId === messageId)) return [{ messageId, epoch }];
    if (snapshot.ledger.includes(messageId)) return [];
    const shown = snapshot.inputs.find((i) => i.messageId === messageId);
    if (shown !== undefined) return hasPermit(shown.state) ? [] : [{ messageId, epoch: dev.epoch! }];
    return epoch === dev.epoch ? [] : [{ messageId, epoch }];
  });
}

/** The server gave this computer the conversation, with the inputs handed to it and not received yet (design §3.5, Q8). */
export function takeReclaimed(dev: Device, now: Now, handed: HandedInput[]): void {
  dev.copy = {
    ...dev.copy!,
    writable: true,
    epoch: dev.epoch,
    pairing: dev.pairing,
    locationRevision: now.locationRevision,
    installedPackage: null,
    // What it shows beside the message file: the inputs it still has to confirm.
    inputs: handed.map((h, n) => ({
      messageId: h.messageId,
      state: 'handed',
      position: n,
      mine: false,
      sourceKind: null,
      sourceRequestId: null,
      holder: dev.id,
      handoff: h.handoff,
      received: false,
      content: true,
      attachments: h.attachments,
      large: false,
    })),
  };
  // A paused queue waits here for the user, as it waited in the cloud.
  for (const h of handed) hold(dev, [{ messageId: h.messageId, attachments: h.attachments, skipped: true }], h.handoff, false);
}

/**
 * The conversation as this computer shows it (design §4.9, `mergeCopy`): the message file of the copy, the
 * inputs of the snapshot, the messages the server accepted after the version the copy read, the messages of
 * this computer's records, and the inputs waiting on this computer.
 */
export function shownMessages(dev: Device): Array<{ messageId: string; label: ShownLabel }> {
  const copy = dev.copy;
  const shown: Array<{ messageId: string; label: ShownLabel }> = (copy?.ledger ?? []).map((messageId) => ({ messageId, label: 'message' }));
  const has = (id: string): boolean => shown.some((s) => s.messageId === id);
  for (const i of copy?.inputs ?? []) {
    if (has(i.messageId)) continue;
    let label: ShownLabel | null = null;
    if (i.state === 'queued' || i.state === 'preparing' || i.state === 'offered') label = 'waiting';
    else if (i.state === 'started' && copy!.run === i.messageId) label = 'message';
    else if (i.state === 'started' || i.state === 'done') label = 'interrupted';
    else if (i.state === 'unstarted') label = 'notRun';
    else if (i.state === 'handed' && !i.received) label = 'handed';
    if (label !== null) shown.push({ messageId: i.messageId, label });
  }
  for (const e of copy?.sent ?? []) if (!has(e.messageId)) shown.push({ messageId: e.messageId, label: e.label });
  for (const m of dev.messages) {
    if (has(m.messageId)) continue;
    if (m.mark === 'sending') shown.push({ messageId: m.messageId, label: 'sending' });
    else if (m.mark !== 'cloud') shown.push({ messageId: m.messageId, label: m.mark });
    else if (dev.ops.some((o) => !o.closed && o.messageId === m.messageId)) shown.push({ messageId: m.messageId, label: 'message' });
    // A message of the cloud conversation listed beside a copy here that is not linked shows in that conversation.
    else if (dev.otherConversation && !copy?.linked) shown.push({ messageId: m.messageId, label: 'message' });
  }
  const waiting = [...dev.held.map((h) => h.messageId), ...dev.ops.filter((o) => !o.closed).flatMap(packed)];
  for (const id of waiting) if (!has(id)) shown.push({ messageId: id, label: 'waiting' });
  return shown;
}

/**
 * Whether the sidebar lists the conversation: a copy linked to a cloud conversation always, any other
 * conversation of this computer once it shows a message.
 */
export function inSidebar(dev: Device): boolean {
  if (dev.copy?.linked) return true;
  return shownMessages(dev).length > 0;
}

/** Inputs a snapshot handed over that this computer stored and still has to acknowledge. */
export function unacknowledged(dev: Device): SnapshotInput[] {
  const shown = dev.copy?.inputs ?? [];
  return shown.filter((i) => i.state === 'handed' && i.holder === dev.id && !i.received && i.handoff !== null && dev.took.includes(tookKey(i.handoff, i.messageId)));
}

/** The next request that acknowledges what a snapshot handed over, or null when nothing is left. */
export function acknowledgement(dev: Device): Request | null {
  const pending = unacknowledged(dev);
  if (pending.length === 0) return null;
  const handoff = pending[0].handoff!;
  return ackRequest(dev, handoff, pending.filter((i) => i.handoff === handoff).map((i) => i.messageId));
}
