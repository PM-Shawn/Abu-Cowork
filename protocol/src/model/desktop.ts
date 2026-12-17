import { clone, hasPermit } from './server.ts';
import type {
  Action,
  Answer,
  Copy,
  DecisionEntry,
  Device,
  DeviceId,
  GivenInput,
  HandedInput,
  Held,
  Now,
  Op,
  OpKind,
  Request,
  SentMessage,
  ShownLabel,
  Snapshot,
  SnapshotInput,
} from './types.ts';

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
    frozenReturned: [],
    pendingChecks: [],
    messages: [],
    copy: null,
    otherCopy: null,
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
    frozenWritable: false,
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
    frozen: false,
    knownResult: null,
    targetOp: null,
    targetKind: null,
    targetRequestId: null,
    sourceKind: null,
    mode: null,
    then: null,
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
    priorResolved: null,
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
function hold(dev: Device, given: GivenInput[], handoff: string, auto: boolean, frozen = false): void {
  for (const g of given) {
    const key = tookKey(handoff, g.messageId);
    if (dev.took.includes(key)) continue;
    dev.took.push(key);
    if (g.attachments && dev.returned.some((r) => r.messageId === g.messageId && !r.attachmentsComplete)) {
      dev.returned = dev.returned.filter((r) => r.messageId !== g.messageId);
      dev.frozenReturned = dev.frozenReturned.filter((m) => m !== g.messageId);
      dev.cutOff = dev.cutOff.filter((m) => m !== g.messageId);
    }
    // A message this computer already ran, runs or took back is not held a second time; it is confirmed all the same.
    if (dev.copy?.ledger.includes(g.messageId) || dev.returned.some((r) => r.messageId === g.messageId) || dev.held.some((h) => h.messageId === g.messageId && h.state !== 'held')) continue;
    // The row of an earlier handover of the message gives way: the server handed it again.
    dev.held = dev.held.filter((h) => h.messageId !== g.messageId);
    dev.cutOff = dev.cutOff.filter((m) => m !== g.messageId);
    const line = { epoch: dev.epoch!, pairing: dev.pairing };
    dev.held.push({
      messageId: g.messageId,
      state: 'held',
      auto: !frozen && auto && !g.skipped,
      frozen,
      acknowledged: false,
      registered: false,
      finalized: false,
      handoff,
      attachments: g.attachments,
      files: !g.attachments,
      line,
    });
  }
}

function ready(row: Held): boolean {
  return !row.attachments || row.files;
}

function offHandoverLine(dev: Device, row: Held): boolean {
  return row.line !== null && (row.line.epoch !== dev.epoch || row.line.pairing !== dev.pairing || dev.unpaired);
}

/** An input a handover gave this computer under a pairing it no longer has. */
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
  return { ...copy, linked: false, detached: true, writable: true, frozenWritable: false, version: null, inputs: [], run: null };
}

/** The server still holds the conversation, which the sidebar now lists beside this computer's own copy (design §6.3). */
export function listApart(dev: Device, now: Now | null): void {
  if (now !== null && !now.deleted && now.writer !== 'none' && now.writer !== 'caller') {
    dev.otherConversation = true;
  }
}

function refreshOtherConversation(dev: Device): void {
  const copy = dev.copy;
  if (!copy || copy.linked || !copy.detached) {
    dev.otherConversation = false;
    dev.otherCopy = null;
    return;
  }
  if (dev.listed === null) return;
  const { exists, now } = dev.listed;
  dev.otherConversation = exists && !now.deleted && now.writer !== 'caller';
  if (!dev.otherConversation) dev.otherCopy = null;
}

/** Keeps a new task that already ran in the cloud before the conversation was deleted elsewhere as a detached local conversation. */
function keepDeletedCloudTask(dev: Device, messageId: string): void {
  const base = detach(dev.copy ?? ownCopy());
  dev.copy = base.ledger.includes(messageId) ? base : { ...base, ledger: [...base.ledger, messageId] };
  mark(dev, messageId, 'cloud');
  dev.notices.push(`cloudRanThenDeleted:${messageId}`);
}

/**
 * Freezes every unfinished operation record, held or returned input, unstarted local-execution consent and
 * writable copy from an earlier data line or pairing, awaiting the user's decision (§2.1.1).
 */
export function freezeDevice(dev: Device): void {
  dev.execs = {};
  dev.consented = {};
  for (const lr of dev.ops) {
    if (lr.closed || lr.kind !== 'localRun' || lr.state !== 'permit') continue;
    lr.closed = true;
    const openCreate = dev.ops.find((o) => !o.closed && o.kind === 'createTask' && o.messageId === lr.messageId);
    if (openCreate) {
      openCreate.frozen = true;
      openCreate.resolved = null;
      mark(dev, lr.messageId, openCreate.asked ? 'unknown' : 'sending');
      continue;
    }
    const lastCreate = [...dev.ops].reverse().find((o) => o.kind === 'createTask' && o.messageId === lr.messageId);
    if (lastCreate && (lastCreate.asked || lastCreate.published)) {
      lastCreate.closed = false;
      lastCreate.frozen = true;
      lastCreate.resolved = null;
      mark(dev, lr.messageId, lastCreate.asked ? 'unknown' : 'sending');
    } else {
      mark(dev, lr.messageId, 'notRun');
    }
  }
  for (const o of dev.ops) {
    if (o.closed || o.kind !== 'revoke') continue;
    if (o.targetOp !== null) {
      const target = dev.ops.find((t) => t.id === o.targetOp);
      if (target && !target.closed) {
        if (o.asked) target.asked = true;
        o.closed = true;
        continue;
      }
    }
    if (o.resolved !== null && dev.conn === 'home' && dev.epoch !== null && !sameLine(dev, o)) {
      o.closed = true;
    }
  }
  for (const o of dev.ops) {
    if (o.closed || o.kind === 'releaseUpload' || o.kind === 'backupSaved' || o.kind === 'localRun') continue;
    if (o.kind === 'revoke' && o.resolved !== null && onLine(dev, o)) continue;
    if (o.kind === 'revoke' && o.resolved !== null) o.priorResolved = o.resolved;
    o.frozen = true;
    o.resolved = null;
  }
  if (dev.conn === 'home' && dev.epoch !== null) {
    dev.pendingChecks = dev.pendingChecks.filter((p) => p.epoch === dev.epoch && p.pairing === dev.pairing && !dev.unpaired);
  }
  for (const h of dev.held) {
    if (h.state === 'dispatching' && !h.registered) h.state = 'held';
    if (h.state === 'held') {
      h.frozen = true;
      h.auto = false;
    }
  }
  for (const r of dev.returned) {
    if (!dev.frozenReturned.includes(r.messageId)) dev.frozenReturned.push(r.messageId);
  }
  if (dev.copy && dev.copy.linked && dev.copy.writable && (dev.copy.epoch !== dev.epoch || dev.copy.pairing !== dev.pairing || dev.unpaired)) {
    dev.copy = { ...dev.copy, frozenWritable: true };
  }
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
  const existing = dev.returned.find((r) => r.messageId === messageId);
  if (existing) {
    existing.attachments = existing.attachments || attachments;
    existing.attachmentsComplete = existing.attachmentsComplete || attachmentsComplete;
  } else {
    dev.returned.push({ messageId, attachments, attachmentsComplete });
  }
  dev.attachmentCopies = dev.attachmentCopies.filter((x) => x.messageId !== messageId);
  forget(dev, messageId);
}

/** A copy whose cloud conversation is deleted stays as this computer's own while it holds something of the user's. */
function dropCopyOfDeleted(dev: Device): void {
  dev.knownDeleted = true;
  dev.reading = null;
  dev.otherConversation = false;
  dev.otherCopy = null;
  if (!dev.copy || dev.copy.frozenWritable) return;
  if (dev.held.length > 0 || dev.returned.length > 0 || dev.frozenReturned.length > 0 || queueOps(dev).length > 0 || dev.copy.writable) {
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
  dev.otherCopy = null;
  dev.otherConversation = false;
  dev.messages = [];
  dev.held = [];
  dev.returned = [];
  dev.frozenReturned = [];
  dev.attachmentCopies = [];
}

function linkCloudCopy(dev: Device, now: Now): void {
  dev.copy = {
    linked: true,
    detached: false,
    epoch: dev.epoch,
    pairing: dev.pairing,
    writable: now.writer === 'caller',
    frozenWritable: false,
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
function unpack(dev: Device, op: Op, frozen = false): void {
  for (const row of op.pkg?.rows ?? []) {
    if (!dev.held.some((h) => h.messageId === row.messageId && h.handoff === row.handoff)) {
      dev.held.push({ ...row, state: 'held', frozen, auto: frozen ? false : row.auto });
    }
  }
}

/** A handoff that never left this computer: the copy is as it was before the package was saved. */
function undoPackage(dev: Device, op: Op): void {
  unpack(dev, op);
  if (dev.copy && op.pkg) dev.copy = { ...dev.copy, linked: op.pkg.wasLinked, writable: true, frozenWritable: false };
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
    else if (now.writer === 'none' || !wasLinked) dev.copy = { ...dev.copy, linked: wasLinked, writable: true, frozenWritable: false };
    else dev.copy = { ...dev.copy, writable: now.writer === 'caller', frozenWritable: false, locationRevision: now.locationRevision, epoch: dev.epoch, pairing: dev.pairing };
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
    frozenWritable: false,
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
        const base = dev.copy ?? ownCopy();
        dev.copy = now?.deleted || dev.knownDeleted ? detach(base) : base;
        mark(dev, messageId, 'local');
        openOp(dev, 'localRun', { messageId, state: 'permit', epoch: op.epoch, pairing: op.pairing, basis: op.epoch });
      } else if (now && !now.deleted && now.writer !== 'none') {
        linkCloudCopy(dev, now);
        mark(dev, messageId, now.writer === 'other' ? 'elsewhere' : 'cloud');
        stays();
      } else {
        keepDeletedCloudTask(dev, messageId);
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
        dev.attachmentCopies = dev.attachmentCopies.filter((x) => x.messageId !== messageId);
      }
      return;
    }
    case 'none':
    case null: {
      // A message the user chose to run here while its outcome was unknown.
      if (op.resolved === 'runHere' || op.resolved === 'offlineRunHere' || target?.resolved === 'runHere') {
        settleRunHere(dev, messageId, notRun, now);
        return;
      }
      if (op.resolved === 'return') {
        if (!notRun && dev.copy?.linked) stays();
        return;
      }
      if (notRun) {
        forget(dev, messageId);
        dev.attachmentCopies = dev.attachmentCopies.filter((x) => x.messageId !== messageId);
      } else if (op.sourceKind === 'create') {
        if (now && !now.deleted && now.writer !== 'none') {
          linkCloudCopy(dev, now);
          mark(dev, messageId, now.writer === 'other' ? 'elsewhere' : 'cloud');
          stays();
        } else {
          keepDeletedCloudTask(dev, messageId);
        }
      } else {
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
    keepDeletedCloudTask(dev, messageId);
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
    frozenWritable: false,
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
    if (!g.attachments) dev.took.push(key);
    // The attachment files stay on the server of the data line the package came on.
    dev.returned.push({ messageId: g.messageId, attachments: g.attachments, attachmentsComplete: !g.attachments });
    if (g.attachments) dev.cutOff.push(g.messageId);
  }
}

/** Holds inputs of a move back that completed on the server after this computer had already detached or given up the move (§2.1.1). */
function freezeCompletedMoveInputs(dev: Device, content: NonNullable<Op['content']>): void {
  const line = { epoch: dev.epoch!, pairing: dev.pairing };
  for (const g of content.manifest) {
    if (g.attachments && dev.returned.some((r) => r.messageId === g.messageId && !r.attachmentsComplete)) {
      dev.returned = dev.returned.filter((r) => r.messageId !== g.messageId);
      dev.frozenReturned = dev.frozenReturned.filter((m) => m !== g.messageId);
      dev.cutOff = dev.cutOff.filter((m) => m !== g.messageId);
    }
    const key = tookKey(content.handoff, g.messageId);
    if (!dev.took.includes(key)) dev.took.push(key);
    if (dev.copy?.ledger.includes(g.messageId) || dev.returned.some((r) => r.messageId === g.messageId) || dev.held.some((h) => h.messageId === g.messageId)) {
      continue;
    }
    dev.held = dev.held.filter((h) => h.messageId !== g.messageId);
    dev.cutOff = dev.cutOff.filter((m) => m !== g.messageId);
    dev.held.push({
      messageId: g.messageId,
      state: 'held',
      auto: false,
      frozen: true,
      acknowledged: false,
      registered: false,
      finalized: false,
      handoff: content.handoff,
      attachments: g.attachments,
      files: !g.attachments,
      line,
    });
  }
}

function heldGiven(row: Held): GivenInput {
  // A row held for the user to send on waits for the user in the cloud too.
  return { messageId: row.messageId, attachments: row.attachments, skipped: !row.auto };
}

type Driven = { changed: boolean; opId: string | null; request: Request | null };

/** Writes the next request of the head record, or completes a step that needs no request. Returns whether anything happened. */
export function drive(dev: Device): Driven {
  const nothing: Driven = { changed: false, opId: null, request: null };
  const op = headOp(dev);
  if (!op || op.frozen || !onLine(dev, op)) return nothing;
  const send = (request: Request): Driven => ({ changed: true, opId: op.id, request });
  const local: Driven = { changed: true, opId: op.id, request: null };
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
        if (dev.copy) dev.copy = { ...dev.copy, linked: true, detached: false, writable: false, frozenWritable: false, epoch: op.epoch, pairing: op.pairing };
        refreshOtherConversation(dev);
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

/** The server no longer knows this computer: every record freezes for the user, and what was read is of no use. */
export function noteUnpaired(dev: Device): void {
  const wasUnpaired = dev.unpaired;
  dev.unpaired = true;
  dev.reading = null;
  dev.listed = null;
  if (!wasUnpaired) freezeDevice(dev);
}

/** Handles the answer to a request of a record. Returns a description of a program error, or null. */
/**
 * The answer arrives, its conclusion is written, and the application closes before the record's own steps.
 * Returns false when the answer concludes nothing, and the answer is then handled as it arrives.
 */
export function saveConclusion(dev: Device, opId: string, request: Request, answer: Answer): boolean {
  const op = dev.ops.find((o) => o.id === opId);
  if (!op || op.closed || op.frozen || !onLine(dev, op) || answer.type !== 'ok' || op.conclusion) return false;
  if (op.kind !== 'revoke' && revokeOf(dev, op)) return false;
  noteNewest(dev, answer.now);
  op.conclusion = { request, answer };
  return true;
}

export function onAnswer(dev: Device, opId: string, request: Request, answer: Answer): string | null {
  const op = dev.ops.find((o) => o.id === opId);
  if (!op || op.closed || op.frozen || !onLine(dev, op)) return null;
  if (answer.type === 'error' && answer.code === 'notPaired') {
    noteUnpaired(dev);
    return null;
  }
  const result = onAnswerInner(dev, op, opId, request, answer);
  refreshOtherConversation(dev);
  return result;
}

function onAnswerInner(dev: Device, op: Op, opId: string, request: Request, answer: Answer): string | null {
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
    for (const h of dev.held) {
      if (h.handoff === request.handoff && request.messageIds.includes(h.messageId)) h.acknowledged = true;
    }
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
      } else if (ran && op.messageId) {
        keepDeletedCloudTask(dev, op.messageId);
      } else {
        const base = dev.copy ?? ownCopy();
        dev.copy = now.deleted || dev.knownDeleted ? detach(base) : base;
        mark(dev, op.messageId, 'notRun');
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
        else if (dev.copy) dev.copy = { ...dev.copy, linked: true, writable: now.writer === 'caller', frozenWritable: false, locationRevision: now.locationRevision };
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
        if (op.resolved !== null) {
          if (outcome.target === 'accepted') listApart(dev, now);
        } else if (target && !target.closed) {
          if (outcome.target === 'accepted') {
            if (now.deleted) dropCopyOfDeleted(dev);
            else if (dev.copy) dev.copy = { ...dev.copy, linked: true, writable: now.writer === 'caller', frozenWritable: false, locationRevision: now.locationRevision };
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
        if (op.resolved !== null) {
          // The user already made a post-freeze decision on toDevice: never overwrite the computer's own copy (§2.1.1).
          dev.notices.push(`moveOutcome:${outcome.move ?? 'unknown'}`);
          if (outcome.move === 'completed' && op.content !== null) {
            freezeCompletedMoveInputs(dev, op.content);
          }
        } else if (target && !target.closed) {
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
        if (dev.copy) dev.copy = { ...dev.copy, writable: now.writer === 'caller', frozenWritable: false, locationRevision: now.locationRevision };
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
  return Boolean(dev.copy?.frozenWritable) || queueOps(dev).some((o) => o.frozen || (o.kind !== 'followUp' && o.kind !== 'revoke'));
}

function inCloudCopy(dev: Device): boolean {
  return dev.copy !== null && dev.copy.linked && !dev.copy.writable && !dev.copy.frozenWritable && copyCurrent(dev);
}

function localWorkOpen(dev: Device): boolean {
  return dev.held.some((h) => h.state !== 'held') || dev.ops.some((o) => !o.closed && o.kind === 'localRun');
}

const FINAL_OR_REFUSED_MOVES = new Set(['completed', 'cancelled', 'superseded', 'failed', 'refused']);

function applyKnownTaskResult(dev: Device, kind: 'createTask' | 'followUp', messageId: string, answer: Extract<Answer, { type: 'result' }>): void {
  const accepted = answer.known && answer.outcome?.result === 'accepted';
  const dropped = answer.input === 'withdrawn' || answer.input === 'unstarted' || (answer.revoked && !accepted);
  if (kind === 'createTask') {
    if (accepted && !answer.now.deleted && answer.now.writer !== 'none') {
      linkCloudCopy(dev, answer.now);
      mark(dev, messageId, dropped ? 'notRun' : answer.now.writer === 'other' ? 'elsewhere' : 'cloud');
      if (!dropped) noteSent(dev, [messageId], answer.now.seq, 'message');
    } else if (accepted && !dropped) {
      keepDeletedCloudTask(dev, messageId);
    } else {
      const base = dev.copy ?? ownCopy();
      dev.copy = answer.now.deleted || dev.knownDeleted ? detach(base) : base;
      mark(dev, messageId, 'notRun');
    }
    return;
  }
  mark(dev, messageId, dropped ? 'notRun' : accepted ? 'cloud' : 'notSent');
  if (accepted && !dropped) noteSent(dev, [messageId], answer.now.seq, 'message');
}

function canReachTargetLine(dev: Device, op: Op): boolean {
  return !dev.unpaired && op.pairing === dev.pairing && (dev.epoch === -1 || op.epoch === dev.epoch);
}

function resolve(dev: Device, op: Op, choice: string): boolean {
  if (op.closed || !op.frozen || op.resolved !== null || op.kind === 'releaseUpload' || op.kind === 'localRun' || op.kind === 'backupSaved') {
    return false;
  }
  const sent = op.asked || op.published;
  const messageId = op.messageId;
  const line = { epoch: op.epoch, pairing: op.pairing, basis: op.epoch };
  switch (op.kind) {
    case 'createTask': {
      if (!messageId) return false;
      const known = op.knownResult;
      const cloudRan =
        (op.conclusion?.answer.type === 'ok' && op.conclusion.answer.input !== null && hasPermit(op.conclusion.answer.input)) ||
        (known !== null && known.input !== null && hasPermit(known.input));
      if (cloudRan) {
        if (choice === 'localOnly') {
          giveUpUpload(dev, op);
          dev.copy = null;
          dev.messages = [];
          dev.attachmentCopies = dev.attachmentCopies.filter((x) => x.messageId !== messageId);
          op.conclusion = null;
          op.closed = true;
          return true;
        }
        if (choice !== 'keep') return false;
        const now = op.conclusion?.answer.type === 'ok' ? op.conclusion.answer.now : known!.now;
        if (!now.deleted && now.writer !== 'none') {
          linkCloudCopy(dev, now);
          mark(dev, messageId, now.writer === 'other' ? 'elsewhere' : 'cloud');
          noteSent(dev, [messageId], now.seq, 'message');
        } else {
          keepDeletedCloudTask(dev, messageId);
        }
        op.conclusion = null;
        op.closed = true;
        return true;
      }
      const savedRefused = op.conclusion?.answer.type === 'ok' && op.conclusion.answer.outcome.result !== 'accepted';
      const neverAccepted =
        !op.asked ||
        savedRefused ||
        (known !== null && ((known.known && known.outcome?.result === 'refused') || known.revoked || known.input === 'withdrawn'));
      if (choice === 'resend') {
        if (!neverAccepted || dev.copy !== null || dev.epoch === null || dev.unpaired || dev.conn === 'away') return false;
        giveUpUpload(dev, op);
        const hadAttach = op.attach;
        forget(dev, messageId);
        dev.attachmentCopies = dev.attachmentCopies.filter((x) => x.messageId !== messageId);
        op.conclusion = null;
        op.closed = true;
        const fresh = nextId(dev, 'm');
        dev.messages.push({ messageId: fresh, mark: 'sending', attachments: hadAttach, large: false });
        const task = openOp(dev, 'createTask', { messageId: fresh, attach: hadAttach });
        if (hadAttach) {
          task.beginRequestId = nextId(dev, 'u');
          keepCopy(dev, fresh);
        }
        return true;
      }
      if (choice === 'runHere') {
        if (dev.ops.some((o) => !o.closed && o.kind === 'localRun')) return false;
        const base = dev.copy ?? ownCopy();
        dev.copy = dev.knownDeleted ? detach(base) : base;
        mark(dev, messageId, 'local');
        openOp(dev, 'localRun', { messageId, state: 'permit', epoch: dev.epoch ?? 0, pairing: dev.pairing, basis: dev.epoch });
        if (op.asked && !neverAccepted) dev.consented[messageId] = (dev.consented[messageId] ?? 0) + 1;
        if ((!neverAccepted || op.published) && canReachTargetLine(dev, op)) {
          openOp(dev, 'revoke', {
            targetOp: op.id,
            targetKind: 'input',
            targetRequestId: op.requestId,
            sourceKind: 'create',
            messageId,
            mode: 'ifNotCommitted',
            then: 'none',
            resolved: 'runHere',
            ...line,
          });
        } else {
          giveUpUpload(dev, op);
        }
        op.conclusion = null;
        op.closed = true;
        return true;
      }
      if (choice === 'abandon') {
        mark(dev, messageId, op.asked && !neverAccepted ? 'unknown' : 'notSent');
        if ((!neverAccepted || op.published) && canReachTargetLine(dev, op)) {
          openOp(dev, 'revoke', {
            targetOp: op.id,
            targetKind: 'input',
            targetRequestId: op.requestId,
            sourceKind: 'create',
            messageId,
            mode: 'always',
            then: 'none',
            resolved: 'abandon',
            ...line,
          });
        } else {
          giveUpUpload(dev, op);
        }
        op.conclusion = null;
        op.closed = true;
        return true;
      }
      if (choice === 'keep') {
        if (!op.asked || savedRefused) return false;
        if (sameLine(dev, op) && known !== null) {
          applyKnownTaskResult(dev, 'createTask', messageId, known);
        } else {
          mark(dev, messageId, 'unknown');
          if (canReachTargetLine(dev, op)) {
            dev.pendingChecks.push({ requestId: op.requestId, messageId, kind: 'createTask', epoch: op.epoch, pairing: op.pairing });
          }
        }
        op.conclusion = null;
        op.closed = true;
        return true;
      }
      if (choice === 'localOnly') {
        giveUpUpload(dev, op);
        dev.copy = null;
        dev.otherCopy = null;
        dev.otherConversation = false;
        dev.messages = [];
        dev.attachmentCopies = dev.attachmentCopies.filter((x) => x.messageId !== messageId);
        op.conclusion = null;
        op.closed = true;
        return true;
      }
      return false;
    }
    case 'followUp': {
      if (!messageId) return false;
      const savedRefused = op.conclusion?.answer.type === 'ok' && op.conclusion.answer.outcome.result !== 'accepted';
      const knownRefused =
        op.knownResult !== null && ((op.knownResult.known && op.knownResult.outcome?.result === 'refused') || op.knownResult.revoked || op.knownResult.input === 'withdrawn');
      const notAccepted = !op.asked || op.state === 'refused' || savedRefused || knownRefused;
      if (choice === 'return') {
        toReturned(dev, messageId);
        if (sent) {
          if (op.asked && !notAccepted) dev.consented[messageId] = (dev.consented[messageId] ?? 0) + 1;
          if ((!notAccepted || op.published) && canReachTargetLine(dev, op)) {
            openOp(dev, 'revoke', {
              targetOp: op.id,
              targetKind: 'input',
              targetRequestId: op.requestId,
              sourceKind: 'send',
              messageId,
              mode: 'ifNotCommitted',
              then: 'none',
              resolved: 'return',
              ...line,
            });
          } else {
            giveUpUpload(dev, op);
          }
        }
        op.conclusion = null;
        op.closed = true;
        return true;
      }
      if (choice === 'abandon') {
        mark(dev, messageId, notAccepted ? 'notSent' : 'unknown');
        if ((!notAccepted || op.published) && canReachTargetLine(dev, op)) {
          openOp(dev, 'revoke', {
            targetOp: op.id,
            targetKind: 'input',
            targetRequestId: op.requestId,
            sourceKind: 'send',
            messageId,
            mode: 'ifNotCommitted',
            then: 'none',
            resolved: 'abandon',
            ...line,
          });
        } else {
          giveUpUpload(dev, op);
        }
        op.conclusion = null;
        op.closed = true;
        return true;
      }
      if (choice === 'keep') {
        if (notAccepted) return false;
        if (sameLine(dev, op) && op.knownResult !== null) {
          applyKnownTaskResult(dev, 'followUp', messageId, op.knownResult);
        } else {
          mark(dev, messageId, 'unknown');
          if (canReachTargetLine(dev, op)) {
            dev.pendingChecks.push({ requestId: op.requestId, messageId, kind: 'followUp', epoch: op.epoch, pairing: op.pairing });
          }
        }
        op.conclusion = null;
        op.closed = true;
        return true;
      }
      return false;
    }
    case 'toCloud': {
      const savedOk = op.conclusion?.answer.type === 'ok' ? op.conclusion.answer : null;
      const knownOutcome = op.knownResult?.known ? op.knownResult.outcome : null;
      const accepted = (savedOk !== null && savedOk.outcome.result === 'accepted') || (knownOutcome !== null && knownOutcome.result === 'accepted');
      const refused = (savedOk !== null && savedOk.outcome.result !== 'accepted') || (knownOutcome !== null && knownOutcome.result !== 'accepted');
      if (accepted) {
        if (choice !== 'keep') return false;
        const now = savedOk !== null ? savedOk.now : op.knownResult!.now;
        if (sameLine(dev, op) && now.deleted) dropCopyOfDeleted(dev);
        else if (dev.copy) dev.copy = { ...dev.copy, linked: sameLine(dev, op) ? !now.deleted : dev.copy.linked, writable: false, frozenWritable: false };
        op.closed = true;
        return true;
      }
      if (choice !== 'continueHere') return false;
      if (op.asked && !refused) {
        for (const row of op.pkg?.rows ?? []) dev.consented[row.messageId] = (dev.consented[row.messageId] ?? 0) + 1;
      }
      unpack(dev, op, false);
      if (dev.copy) dev.copy = detach(dev.copy);
      listApart(dev, dev.listed?.exists ? dev.listed.now : null);
      giveUpUpload(dev, op);
      if (op.asked && !refused && canReachTargetLine(dev, op)) {
        openOp(dev, 'revoke', { targetOp: op.id, targetKind: 'toCloud', targetRequestId: op.requestId, resolved: 'continueHere', ...line });
      }
      op.closed = true;
      return true;
    }
    case 'revoke': {
      if (op.targetOp !== null && dev.ops.some((t) => !t.closed && t.id === op.targetOp)) return false;
      if (op.conclusion?.answer.type === 'ok') {
        if (choice !== 'keep') return false;
        const saved = op.conclusion;
        op.conclusion = null;
        if (sameLine(dev, op)) onAnswerInner(dev, op, op.id, saved.request, saved.answer);
        op.closed = true;
        return true;
      }
      if (choice === 'return') {
        if (op.targetOp !== null || op.targetKind !== 'input' || !messageId || dev.returned.some((r) => r.messageId === messageId)) {
          return false;
        }
        toReturned(dev, messageId);
        dev.consented[messageId] = (dev.consented[messageId] ?? 0) + 1;
        if (canReachTargetLine(dev, op)) {
          op.then = 'none';
          op.frozen = false;
          op.resolved = 'return';
        } else {
          op.closed = true;
        }
        return true;
      }
      if (choice === 'keep') {
        if (op.targetKind !== 'input') return false;
        if (op.priorResolved === 'runHere') {
          dev.copy = detach(dev.copy ?? ownCopy());
          if (dev.listed === null) dev.otherConversation = true;
          else listApart(dev, dev.listed.exists ? dev.listed.now : null);
        } else if (op.targetKind === 'input' && messageId) {
          const msg = dev.messages.find((m) => m.messageId === messageId);
          if (msg?.mark === 'unknown' && canReachTargetLine(dev, op)) {
            dev.pendingChecks.push({
              requestId: op.targetRequestId ?? op.requestId,
              messageId,
              kind: op.sourceKind === 'create' ? 'createTask' : 'followUp',
              epoch: op.epoch,
              pairing: op.pairing,
            });
          }
        }
        op.closed = true;
        return true;
      }
      if (choice === 'abandon') {
        if ((op.asked || op.targetOp !== null || op.targetKind === 'input') && canReachTargetLine(dev, op)) {
          if (op.targetOp === null) op.then = 'none';
          op.frozen = false;
          op.resolved = op.priorResolved ?? 'abandon';
        } else {
          if (op.targetKind === 'input' && messageId && dev.messages.find((m) => m.messageId === messageId)?.mark === 'sending') {
            mark(dev, messageId, 'notSent');
          }
          op.closed = true;
        }
        return true;
      }
      return false;
    }
    case 'toDevice': {
      const savedMove = op.conclusion?.answer.type === 'ok' ? op.conclusion.answer.outcome.move : null;
      const knownMove = op.knownResult !== null && op.knownResult.move !== 'none' ? op.knownResult.move : null;
      const moveOutcome = savedMove ?? knownMove;
      if (moveOutcome === 'completed') {
        if (choice !== 'continueHere' || op.content === null) return false;
        if (sameLine(dev, op) && !dev.copy?.detached) {
          const now = op.conclusion?.answer.type === 'ok' ? op.conclusion.answer.now : op.knownResult!.now;
          installPackage(dev, op, now);
          for (const h of dev.held) if (h.handoff === op.content.handoff) h.auto = false;
          op.frozen = false;
        } else {
          keepPackageHere(dev, op);
          if (sameLine(dev, op)) freezeCompletedMoveInputs(dev, op.content);
          op.closed = true;
        }
        return true;
      }
      if (moveOutcome !== null && FINAL_OR_REFUSED_MOVES.has(moveOutcome)) {
        if (choice !== 'abandon') return false;
        op.closed = true;
        return true;
      }
      if (choice === 'continueHere' && op.content !== null && op.state !== 'concluded') {
        keepPackageHere(dev, op);
        if (dev.listed === null) dev.otherConversation = true;
        else listApart(dev, dev.listed.exists ? dev.listed.now : null);
        if (op.asked && canReachTargetLine(dev, op)) {
          openOp(dev, 'revoke', {
            targetOp: op.id,
            targetKind: 'toDevice',
            targetRequestId: op.requestId,
            content: op.content,
            resolved: 'continueHere',
            ...line,
          });
        }
        op.closed = true;
        return true;
      }
      if (choice === 'abandon') {
        if (op.asked && op.state !== 'concluded' && canReachTargetLine(dev, op)) {
          openOp(dev, 'revoke', {
            targetOp: op.id,
            targetKind: 'toDevice',
            targetRequestId: op.requestId,
            content: op.content,
            resolved: 'abandon',
            ...line,
          });
        }
        op.closed = true;
        return true;
      }
      return false;
    }
    case 'stopTask': {
      if (choice !== 'abandon' && choice !== 'keep') return false;
      op.closed = true;
      return true;
    }
    case 'deleteConversation': {
      if (choice === 'localOnly') {
        dev.copy = null;
        dev.otherCopy = null;
        dev.otherConversation = false;
        dev.messages = [];
        dev.held = [];
        dev.returned = [];
        dev.frozenReturned = [];
        dev.attachmentCopies = [];
        op.closed = true;
        return true;
      }
      if (choice === 'keep') {
        op.closed = true;
        return true;
      }
      return false;
    }
  }
}

function resolveCopy(dev: Device, choice: 'keepLocal' | 'useCloud'): boolean {
  const copy = dev.copy;
  if (!copy || !copy.frozenWritable || queueOps(dev).some((o) => !o.frozen) || localWorkOpen(dev)) return false;
  if (choice === 'keepLocal') {
    dev.copy = detach(copy);
    if (dev.listed === null) dev.otherConversation = true;
    else listApart(dev, dev.listed.exists ? dev.listed.now : null);
    return true;
  }
  if (queueOps(dev).length > 0 || dev.held.length > 0 || dev.conn === 'away' || dev.unpaired || dev.epoch === null) return false;
  if (dev.knownDeleted || (dev.listed !== null && (!dev.listed.exists || dev.listed.now.deleted))) {
    dev.copy = { ...copy, writable: false, frozenWritable: false };
    dropCopyOfDeleted(dev);
    return true;
  }
  dev.copy = {
    ...copy,
    linked: true,
    detached: false,
    writable: false,
    frozenWritable: false,
    version: null,
    epoch: dev.epoch,
    pairing: dev.pairing,
  };
  dev.otherConversation = false;
  dev.otherCopy = null;
  return true;
}

/** An action of the user or of this computer alone. Returns false, with the device untouched, when it is not available. */
export function act(dev: Device, action: Action, mayCreate: boolean): boolean {
  return actOn(dev, action, mayCreate);
}

function actOn(dev: Device, action: Action, mayCreate: boolean): boolean {
  const queue = queueOps(dev);
  // The model follows one server: connected to another one, the user only decides about what is here.
  const here = [
    'resolve',
    'resolveCopy',
    'quit',
    'localStart',
    'localClose',
    'localFinish',
    'dispatchHeld',
    'heldToReturned',
    'sendReturned',
    'dropReturned',
    'moveOriginal',
    'chooseFolder',
    'loseFolder',
    'saveBackup',
    'backupWritten',
    'retryUpload',
  ];
  if (dev.conn === 'away' && !here.includes(action.t)) return false;
  // While disconnected, position changes, stops, deletes and server-side input revokes are disabled; new tasks,
  // follow-ups on a current cloud copy, local unsent returns and informed local runs remain available (design §4.4 rule 7, §6.1).
  const offline = [...here, 'create', 'followUp', 'runHere', 'returnOp'];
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
        if (target.frozen || revokeOf(dev, target) || target.resolved !== null || !sameLine(dev, target)) return false;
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
          openOp(dev, 'revoke', {
            targetOp: target.id,
            targetKind: 'input',
            targetRequestId: target.requestId,
            sourceKind: 'create',
            messageId: target.messageId,
            mode: 'ifNotCommitted',
            then: 'none',
            resolved: 'offlineRunHere',
            epoch: target.epoch,
            pairing: target.pairing,
            basis: target.epoch,
          });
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
      if (!target || target.frozen || target.asked || revokeOf(dev, target) || target.resolved !== null || target.conclusion || !onLine(dev, target)) return false;
      openOp(dev, 'revoke', { targetOp: target.id, targetKind: 'input', targetRequestId: target.requestId, sourceKind: 'create', messageId: target.messageId, mode: 'ifNotCommitted', then: 'replace', epoch: target.epoch, pairing: target.pairing, basis: target.epoch });
      return true;
    }
    case 'returnOp': {
      const target = queue.find((o) => o.kind === 'followUp' && !o.frozen && !revokeOf(dev, o) && o.resolved === null);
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
      const canWithdrawOnRestoredLine =
        dev.frozenReturned.includes(action.messageId) &&
        dev.copy!.version !== null &&
        (dev.newest === null || dev.copy!.version.seq >= dev.newest.seq);
      if (dev.returned.some((r) => r.messageId === action.messageId) && !canWithdrawOnRestoredLine) return false;
      // The files of a returned message come from this computer: one whose files are gone here is not taken back.
      if (shown.attachments && !hasCopy(dev, action.messageId) && dev.movedOriginals.includes(action.messageId)) return false;
      if (!dev.messages.some((m) => m.messageId === action.messageId)) {
        dev.messages.push({ messageId: action.messageId, mark: 'cloud', attachments: shown.attachments, large: shown.large });
      }
      openOp(dev, 'revoke', { targetKind: 'input', targetRequestId: shown.sourceRequestId, sourceKind: shown.sourceKind, messageId: action.messageId, mode: 'ifNotCommitted', then: 'return' });
      return true;
    }
    case 'deleteConversation': {
      if (queue.some((o) => o.frozen || o.kind === 'deleteConversation' || (o.kind === 'revoke' && o.mode === 'always'))) return false;
      if (queue.some((o) => !onLine(dev, o))) return false;
      const creating = queue.find((o) => o.kind === 'createTask');
      if (creating) {
        if (revokeOf(dev, creating) || creating.resolved !== null) return false;
        openOp(dev, 'revoke', { targetOp: creating.id, targetKind: 'input', targetRequestId: creating.requestId, sourceKind: 'create', messageId: creating.messageId, mode: 'always', then: 'dropLocal', epoch: creating.epoch, pairing: creating.pairing, basis: creating.epoch });
        return true;
      }
      if (!dev.copy || dev.copy.frozenWritable || localWorkOpen(dev)) return false;
      // A copy whose first mirror may have reached the server is deleted there too.
      if (!dev.copy.linked && !(dev.copy.mirrorSent && dev.copy.writable && !dev.copy.detached)) {
        if (queue.length > 0) return false;
        dev.copy = null;
        dev.otherCopy = null;
        dev.otherConversation = false;
        dev.messages = [];
        dev.held = [];
        dev.returned = [];
        dev.frozenReturned = [];
        dev.attachmentCopies = [];
        return true;
      }
      if (dev.copy.linked && !copyCurrent(dev)) return false;
      if (!dev.copy.linked && (dev.epoch === null || dev.unpaired)) return false;
      // Nothing the user sent earlier may still be accepted once the delete is confirmed. A message that
      // never ran comes back to the user, and goes with the conversation only once the delete is done.
      for (const o of queue) {
        if (revokeOf(dev, o)) continue;
        if (o.kind === 'followUp') openOp(dev, 'revoke', { targetOp: o.id, targetKind: 'input', targetRequestId: o.requestId, sourceKind: 'send', messageId: o.messageId, mode: 'ifNotCommitted', then: 'return' });
        if (o.kind === 'toCloud') openOp(dev, 'revoke', { targetOp: o.id, targetKind: 'toCloud', targetRequestId: o.requestId });
        if (o.kind === 'toDevice' && o.state !== 'concluded') openOp(dev, 'revoke', { targetOp: o.id, targetKind: 'toDevice', targetRequestId: o.requestId });
      }
      openOp(dev, 'deleteConversation', {});
      return true;
    }
    case 'toCloud': {
      // A detached copy is another conversation, which this model does not follow.
      const copy = dev.copy;
      if (!copy || !copy.writable || copy.frozenWritable || copy.detached || dev.knownDeleted || queue.length > 0 || localWorkOpen(dev) || dev.epoch === null || dev.unpaired) return false;
      if (copy.linked && !copyCurrent(dev)) return false;
      const rows = dev.held.filter((h) => h.state === 'held');
      if (!rows.every((h) => ready(h) && (h.acknowledged || offHandoverLine(dev, h)))) return false;
      const attach = rows.some((h) => h.attachments);
      const op = openOp(dev, 'toCloud', { folder: action.folder, attach });
      if (action.folder || attach) op.beginRequestId = nextId(dev, 'u');
      return true;
    }
    case 'cancelToCloud': {
      const target = queue.find((o) => o.kind === 'toCloud');
      if (!target || target.frozen || revokeOf(dev, target) || target.resolved !== null || !onLine(dev, target)) return false;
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
      if (!target || target.frozen || target.state === 'concluded' || revokeOf(dev, target) || target.resolved !== null || !onLine(dev, target)) return false;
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
      // On the handover's live data line, receipt is confirmed to the server before an input is returned or dropped (§2.1.1).
      // Off that data line or pairing, an input whose attachments can no longer be fetched goes back as text.
      const row = dev.held.find((h) => h.state === 'held' && ((ready(h) && h.acknowledged) || offHandoverLine(dev, h)));
      if (!row) return false;
      dev.held = dev.held.filter((h) => h !== row);
      dev.frozenReturned = dev.frozenReturned.filter((m) => m !== row.messageId);
      dev.returned.push({ messageId: row.messageId, attachments: row.attachments, attachmentsComplete: ready(row) });
      if (!ready(row)) dev.cutOff.push(row.messageId);
      return true;
    }
    case 'sendReturned': {
      const row = dev.returned[0];
      if (!row) return false;
      if (inCloudCopy(dev) && !blocksSending(dev) && dev.conn !== 'away') {
        dev.returned = dev.returned.slice(1);
        dev.frozenReturned = dev.frozenReturned.filter((m) => m !== row.messageId);
        const messageId = nextId(dev, 'm');
        dev.messages.push({ messageId, mark: 'sending', attachments: row.attachments && row.attachmentsComplete, large: false });
        const attach = row.attachments && row.attachmentsComplete;
        const op = openOp(dev, 'followUp', { messageId, attach });
        if (attach) {
          op.beginRequestId = nextId(dev, 'u');
          keepCopy(dev, messageId);
        }
        return true;
      }
      const copy = dev.copy;
      if (
        copy !== null &&
        copy.writable &&
        !copy.frozenWritable &&
        (!copy.linked || copyCurrent(dev)) &&
        !queue.some((o) => o.frozen || o.kind === 'toCloud' || o.kind === 'deleteConversation')
      ) {
        dev.returned = dev.returned.slice(1);
        dev.frozenReturned = dev.frozenReturned.filter((m) => m !== row.messageId);
        const messageId = nextId(dev, 'm');
        const attach = row.attachments && row.attachmentsComplete;
        dev.messages.push({ messageId, mark: 'local', attachments: attach, large: false });
        dev.held.push({
          messageId,
          state: 'held',
          auto: true,
          frozen: false,
          acknowledged: true,
          registered: false,
          finalized: false,
          handoff: null,
          attachments: attach,
          files: true,
          line: null,
        });
        return true;
      }
      return false;
    }
    case 'dropReturned': {
      if (dev.returned.length === 0) return false;
      const dropped = dev.returned[0].messageId;
      dev.returned = dev.returned.slice(1);
      dev.frozenReturned = dev.frozenReturned.filter((m) => m !== dropped);
      return true;
    }
    case 'moveOriginal': {
      const message = dev.messages.find((m) => m.messageId === action.messageId);
      if (!message || !message.attachments || dev.movedOriginals.includes(action.messageId)) return false;
      dev.movedOriginals.push(action.messageId);
      return true;
    }
    case 'retryUpload': {
      const op = dev.ops.find((o) => !o.closed && !o.frozen && o.state === 'blocked');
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
      const ok = op ? resolve(dev, op, action.choice) : false;
      if (ok) refreshOtherConversation(dev);
      return ok;
    }
    case 'resolveCopy': {
      const ok = resolveCopy(dev, action.choice);
      if (ok) refreshOtherConversation(dev);
      return ok;
    }
    case 'dispatchHeld': {
      // Held messages run in the order they were sent: one still fetching its files holds back those after it.
      const row = dev.held.find((h) => h.state === 'held');
      if (
        !row ||
        !ready(row) ||
        !dev.copy?.writable ||
        dev.copy.frozenWritable ||
        localWorkOpen(dev) ||
        queue.some((o) => o.frozen || o.kind === 'toCloud' || o.kind === 'deleteConversation')
      ) {
        return false;
      }
      if (offPairing(dev, row) && !row.acknowledged) return false;
      if (row.frozen) {
        row.frozen = false;
        dev.consented[row.messageId] = (dev.consented[row.messageId] ?? 0) + 1;
      }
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
          const lastCreate = [...dev.ops].reverse().find((o) => o.kind === 'createTask' && o.messageId === op.messageId);
          if (agreed && lastCreate && lastCreate.frozen && lastCreate.closed) {
            for (const r of dev.ops) {
              if (!r.closed && r.kind === 'revoke' && r.targetOp === lastCreate.id && !r.asked) r.closed = true;
            }
            if (!dev.ops.some((o) => !o.closed && o !== op && o.messageId === op.messageId)) {
              lastCreate.closed = false;
              lastCreate.frozen = true;
              lastCreate.resolved = null;
            }
          }
          mark(dev, op.messageId, agreed && lastCreate?.asked ? 'unknown' : agreed ? 'sending' : 'notRun');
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
  // A conversation the server holds while the copy here is detached from it is listed as one of its own (§6.3).
  refreshOtherConversation(dev);
}

function followList(dev: Device, now: Now): void {
  // While records are open, their answers decide what becomes of the conversation here.
  if (queueOps(dev).length > 0) return;
  const copy = dev.copy;
  if (copy?.frozenWritable) {
    if (now.deleted) {
      dev.knownDeleted = true;
      dev.reading = null;
    }
    return;
  }
  if (now.deleted) {
    dropCopyOfDeleted(dev);
    return;
  }
  if (!copy || !copy.linked || !copy.writable) return;
  if (now.writer === 'caller') dev.copy = { ...copy, epoch: dev.epoch, pairing: dev.pairing };
  else if (now.writer === 'none') dev.copy = { ...copy, linked: false };
  else dev.copy = { ...copy, writable: false, epoch: dev.epoch, pairing: dev.pairing };
}

export function wantsRead(dev: Device): boolean {
  if (dev.conn !== 'home' || dev.unpaired || dev.knownDeleted || !dev.listed || !dev.listed.exists) return false;
  if (queueOps(dev).length > 0 || localWorkOpen(dev)) return false;
  const copy = dev.copy;
  if (copy?.frozenWritable) return false;
  if (copy && !copy.linked) {
    if (!dev.otherConversation) return false;
    if (dev.reading) return true;
    const other = dev.otherCopy;
    if (!other || other.epoch !== dev.epoch || other.pairing !== dev.pairing || !other.version) return true;
    return other.version.seq !== dev.listed.now.seq || other.version.contentRevision !== dev.listed.now.contentRevision;
  }
  if (copy?.writable) return false;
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
  const forOther = dev.copy !== null && !dev.copy.linked;
  const built: Copy = {
    linked: true,
    detached: false,
    epoch: dev.epoch,
    pairing: dev.pairing,
    writable: !forOther && now.writer === 'caller',
    frozenWritable: false,
    version: snapshot.version,
    locationRevision: now.locationRevision,
    ledger: [...snapshot.ledger],
    inputs: snapshot.inputs,
    run: snapshot.run,
    goal: snapshot.goal,
    installedPackage: forOther ? null : (dev.copy?.installedPackage ?? null),
    mirrorSent: false,
    // A message the server accepted after the version read is not in it yet.
    sent: forOther ? [] : (dev.copy?.sent ?? []).filter((e) => e.at > snapshot.version.seq),
  };
  if (forOther) dev.otherCopy = built;
  else dev.copy = built;
  // Inputs handed to this computer whose answer never arrived are taken from the snapshot.
  for (const i of snapshot.inputs) {
    if (i.state === 'handed' && i.holder === dev.id && !i.received && i.content && i.handoff !== null) {
      hold(dev, [{ messageId: i.messageId, attachments: i.attachments, skipped: false }], i.handoff, false, forOther);
    }
  }
  // An attachment copy stays until its message is in the server's message file or the user returns or deletes it (§2.1.1).
  dev.attachmentCopies = dev.attachmentCopies.filter(({ messageId }) => {
    if (dev.ops.some((o) => !o.closed && o.messageId === messageId)) return true;
    if (snapshot.ledger.includes(messageId)) return false;
    return dev.messages.find((m) => m.messageId === messageId)?.mark !== 'notSent';
  });
}

/** The server gave this computer the conversation, with the inputs handed to it and not received yet (design §3.5, Q8). */
export function takeReclaimed(dev: Device, now: Now, handed: HandedInput[]): string | null {
  for (const h of handed) {
    if (!h.content) return `reclaim handed ${h.messageId} without its body`;
  }
  dev.copy = {
    ...dev.copy!,
    writable: true,
    frozenWritable: false,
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
      content: h.content,
      attachments: h.attachments,
      large: false,
    })),
  };
  // Reclaimed inputs wait here for the user.
  for (const h of handed) hold(dev, [{ messageId: h.messageId, attachments: h.attachments, skipped: true }], h.handoff, false);
  return null;
}

function shownFromCopy(copy: Copy | null): Array<{ messageId: string; label: ShownLabel }> {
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
  return shown;
}

/**
 * The conversation as this computer shows it (design §4.9, `mergeCopy`): the message file of the copy, the
 * inputs of the snapshot, the messages the server accepted after the version the copy read, the messages of
 * this computer's records, and the inputs waiting on this computer.
 */
export function shownMessages(dev: Device): Array<{ messageId: string; label: ShownLabel }> {
  const shown = shownFromCopy(dev.copy);
  const has = (id: string): boolean => shown.some((s) => s.messageId === id);
  for (const m of dev.messages) {
    if (has(m.messageId)) continue;
    if (m.mark === 'sending') shown.push({ messageId: m.messageId, label: 'sending' });
    else if (m.mark !== 'cloud') shown.push({ messageId: m.messageId, label: m.mark });
    else if (dev.ops.some((o) => !o.closed && o.messageId === m.messageId)) shown.push({ messageId: m.messageId, label: 'message' });
  }
  const waiting = [...dev.held.map((h) => h.messageId), ...dev.ops.filter((o) => !o.closed).flatMap(packed)];
  for (const id of waiting) if (!has(id)) shown.push({ messageId: id, label: 'waiting' });
  return shown;
}

/** What the beside-listed cloud conversation (`{title}（云端）`) shows, from the snapshot this computer last read. */
export function otherShownMessages(dev: Device): Array<{ messageId: string; label: ShownLabel }> {
  if (!dev.otherConversation) return [];
  return shownFromCopy(dev.otherCopy);
}

/**
 * Whether the sidebar lists the conversation: a copy linked to a cloud conversation or a beside-listed cloud
 * conversation always, any other conversation of this computer once it shows a message.
 */
export function inSidebar(dev: Device): boolean {
  if (dev.copy?.linked || dev.otherConversation) return true;
  return shownMessages(dev).length > 0;
}

/** Read-only `commands.result` query for a frozen record back on its line or a kept check, requiring no op record. */
export function readResultRequest(dev: Device): Request | null {
  if (dev.conn !== 'home' || dev.unpaired || dev.epoch === null) return null;
  const check = dev.pendingChecks.find((p) => p.epoch === dev.epoch && p.pairing === dev.pairing);
  if (check) return { kind: 'result', requestId: check.requestId, messageId: check.messageId };
  const frozenOp = dev.ops.find(
    (o) => !o.closed && o.frozen && o.resolved === null && sameLine(dev, o) && o.conclusion === null && o.knownResult === null && (o.asked || o.kind === 'toDevice'),
  );
  if (frozenOp) return { kind: 'result', requestId: frozenOp.requestId, messageId: frozenOp.messageId };
  return null;
}

export function onReadResult(dev: Device, request: Extract<Request, { kind: 'result' }>, answer: Extract<Answer, { type: 'result' }>): void {
  noteNewest(dev, answer.now);
  for (const o of dev.ops) {
    if (!o.closed && o.frozen && sameLine(dev, o) && o.requestId === request.requestId) {
      o.knownResult = answer;
    }
  }
  const idx = dev.pendingChecks.findIndex((p) => p.requestId === request.requestId && p.epoch === dev.epoch && p.pairing === dev.pairing);
  if (idx !== -1) {
    const check = dev.pendingChecks[idx];
    dev.pendingChecks = dev.pendingChecks.filter((_, n) => n !== idx);
    applyKnownTaskResult(dev, check.kind, check.messageId, answer);
  }
}

/** Inputs a snapshot handed over that this computer stored and still has to acknowledge. */
export function unacknowledged(dev: Device): SnapshotInput[] {
  const shown = [...(dev.copy?.inputs ?? []), ...(dev.otherCopy?.inputs ?? [])];
  return shown.filter((i) => i.state === 'handed' && i.holder === dev.id && !i.received && i.handoff !== null && dev.took.includes(tookKey(i.handoff, i.messageId)));
}

/** The next request that acknowledges what a handover gave this computer, fetching attachments first, or null. */
export function acknowledgement(dev: Device): Request | null {
  const pending = unacknowledged(dev);
  if (pending.length > 0) {
    const handoff = pending[0].handoff!;
    return ackRequest(dev, handoff, pending.filter((i) => i.handoff === handoff).map((i) => i.messageId));
  }
  if (dev.conn !== 'home' || dev.unpaired || dev.epoch === null) return null;
  const heldPending = dev.held.filter(
    (h) =>
      h.handoff !== null &&
      !h.acknowledged &&
      h.line !== null &&
      h.line.epoch === dev.epoch &&
      h.line.pairing === dev.pairing &&
      !dev.ops.some((o) => !o.closed && !o.frozen && o.kind === 'toDevice' && o.state === 'concluded' && o.handoff === h.handoff),
  );
  if (heldPending.length === 0) return null;
  const handoff = heldPending[0].handoff!;
  return ackRequest(dev, handoff, heldPending.filter((h) => h.handoff === handoff).map((h) => h.messageId));
}

const ALL_RESOLVE_CHOICES = ['abandon', 'keep', 'localOnly', 'return', 'runHere', 'continueHere', 'resend'] as const;

/** The unified "需要你决定" list of every frozen item on this computer and its available user choices (§2.1.1, §6.3). */
export function decisionsOf(dev: Device): DecisionEntry[] {
  const entries: DecisionEntry[] = [];
  for (const o of dev.ops) {
    if (o.closed || !o.frozen || o.resolved !== null) continue;
    const choices = ALL_RESOLVE_CHOICES.filter((c) => {
      const probe = clone(dev);
      const target = probe.ops.find((x) => x.id === o.id)!;
      return resolve(probe, target, c);
    });
    entries.push({ kind: 'op', id: o.id, choices: [...choices] });
  }
  if (dev.copy?.frozenWritable) {
    const choices = (['keepLocal', 'useCloud'] as const).filter((c) => resolveCopy(clone(dev), c));
    entries.push({ kind: 'copy', id: 'copy', choices: [...choices] });
  }
  for (const h of dev.held) {
    if (h.state !== 'held' || !h.frozen) continue;
    const choices: string[] = [];
    if (act(clone(dev), { t: 'dispatchHeld', d: dev.id }, false)) choices.push('dispatchHeld');
    if (act(clone(dev), { t: 'heldToReturned', d: dev.id }, false)) choices.push('heldToReturned');
    if (choices.length === 0 && dev.copy?.frozenWritable) choices.push('resolveCopy');
    entries.push({ kind: 'held', id: h.messageId, choices });
  }
  for (const r of dev.returned) {
    if (!dev.frozenReturned.includes(r.messageId)) continue;
    const choices: string[] = ['dropReturned'];
    if (act(clone(dev), { t: 'sendReturned', d: dev.id }, false)) choices.unshift('sendReturned');
    entries.push({ kind: 'returned', id: r.messageId, choices });
  }
  return entries;
}
