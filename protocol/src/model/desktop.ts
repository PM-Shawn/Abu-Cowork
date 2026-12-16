import { hasPermit } from './server.ts';
import type { Action, Answer, Copy, Device, DeviceId, Now, Op, OpKind, Request, Snapshot } from './types.ts';

export function emptyDevice(id: DeviceId): Device {
  return {
    id,
    conn: 'home',
    epoch: 1,
    syncedEpoch: 1,
    counter: 0,
    ops: [],
    held: [],
    returned: [],
    messages: [],
    copy: null,
    reading: null,
    listed: null,
    knownDeleted: false,
    attachmentCopies: [],
    movedOriginals: [],
    execs: {},
    consented: {},
    took: [],
  };
}

export function ownCopy(): Copy {
  return { linked: false, detached: false, epoch: null, writable: true, writableOn: false, version: null, locationRevision: 0, ledger: [], inputs: [], installedPackage: null };
}

export function nextId(dev: Device, prefix: string): string {
  dev.counter += 1;
  return `${dev.id}${prefix}${dev.counter}`;
}

function openOp(dev: Device, kind: OpKind, part: Partial<Op>): Op {
  const op: Op = {
    id: nextId(dev, 'o'),
    kind,
    epoch: dev.epoch ?? 0,
    requestId: nextId(dev, 'r'),
    messageId: null,
    state: 'prepared',
    asked: false,
    published: false,
    closed: false,
    targetOp: null,
    targetKind: null,
    targetRequestId: null,
    sourceKind: null,
    mode: null,
    then: null,
    queryOnly: false,
    attach: false,
    folder: false,
    beginRequestId: null,
    pkg: null,
    completeRequestId: null,
    packageVersion: null,
    manifest: [],
    pkgLedger: [],
    seen: null,
    ids: [],
    resolved: null,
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

/** The records of the conversation, in the order the user made them. Uploads and local runs are objects of their own. */
export function queueOps(dev: Device): Op[] {
  return dev.ops.filter((o) => !o.closed && o.kind !== 'releaseUpload' && o.kind !== 'localRun');
}

/** The record the driver handles next: the first of the queue, or the revoke that points at it. */
export function headOp(dev: Device): Op | null {
  const queue = queueOps(dev);
  const head = queue[0];
  if (!head) return null;
  return queue.find((o) => o.kind === 'revoke' && o.targetOp === head.id) ?? head;
}

export function onLine(dev: Device, op: Op): boolean {
  return dev.conn === 'home' && dev.epoch !== null && op.epoch === dev.epoch;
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

function hold(dev: Device, ids: string[], auto: boolean): void {
  for (const messageId of ids) {
    if (dev.took.includes(messageId)) continue;
    dev.held.push({ messageId, state: 'held', auto, registered: false });
    dev.took.push(messageId);
  }
}

/** Ends the link between a copy and the cloud conversation; the copy stays on this computer. */
export function detach(copy: Copy): Copy {
  return { ...copy, linked: false, detached: true, writable: true, version: null, inputs: [] };
}

function giveUpUpload(dev: Device, op: Op): void {
  if (op.beginRequestId !== null && op.published) {
    openOp(dev, 'releaseUpload', { beginRequestId: op.beginRequestId, epoch: op.epoch });
  }
}

function toReturned(dev: Device, messageId: string): void {
  const attachments = dev.messages.find((m) => m.messageId === messageId)?.attachments ?? dev.attachmentCopies.includes(messageId);
  // The attachment copy kept for a returnable message is the source; the original may be gone.
  const attachmentsComplete = !attachments || dev.attachmentCopies.includes(messageId) || !dev.movedOriginals.includes(messageId);
  dev.returned.push({ messageId, attachments, attachmentsComplete });
  dev.attachmentCopies = dev.attachmentCopies.filter((id) => id !== messageId);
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

function linkCloudCopy(dev: Device, now: Now): void {
  dev.copy = {
    linked: true,
    detached: false,
    epoch: dev.epoch,
    writable: now.writer === 'caller',
    writableOn: dev.copy?.writableOn ?? false,
    version: null,
    locationRevision: now.locationRevision,
    ledger: dev.copy?.ledger ?? [],
    inputs: [],
    installedPackage: dev.copy?.installedPackage ?? null,
  };
}

/** The packed inputs of a handoff that did not happen stay with this computer. */
function unpack(dev: Device, op: Op): void {
  hold(dev, op.pkg?.queued ?? [], false);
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
    if (now.deleted) dev.copy = detach(dev.copy);
    else if (now.writer === 'none') dev.copy = { ...dev.copy, linked: op.pkg?.wasLinked ?? false, writable: true };
    else dev.copy = { ...dev.copy, writable: now.writer === 'caller', locationRevision: now.locationRevision, epoch: dev.epoch };
  }
  giveUpUpload(dev, op);
  op.closed = true;
}

function installPackage(dev: Device, op: Op, now: Now): void {
  const deleteQueued = queueOps(dev).some((o) => o.kind === 'deleteConversation');
  dev.copy = {
    linked: !now.deleted,
    detached: now.deleted,
    epoch: dev.epoch,
    writable: now.writer === 'caller' || now.deleted,
    writableOn: now.writer === 'caller',
    version: null,
    locationRevision: now.locationRevision,
    ledger: [...op.pkgLedger],
    inputs: [],
    installedPackage: op.packageVersion,
  };
  hold(dev, op.manifest, !deleteQueued && now.writer === 'caller');
  op.state = 'acking';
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
  switch (op.then) {
    case 'runHere': {
      if (notRun) {
        dev.copy = dev.copy ?? ownCopy();
        mark(dev, messageId, 'local');
        openOp(dev, 'localRun', { messageId, state: 'permit', epoch: op.epoch });
      } else if (now && !now.deleted && now.writer !== 'none') {
        linkCloudCopy(dev, now);
        mark(dev, messageId, now.writer === 'other' ? 'elsewhere' : 'cloud');
      } else {
        dev.copy = dev.copy ?? ownCopy();
        mark(dev, messageId, 'cloud');
      }
      return;
    }
    case 'return': {
      if (notRun) toReturned(dev, messageId);
      else mark(dev, messageId, 'cloud');
      return;
    }
    case 'dropLocal': {
      if (now && !now.deleted && now.writer !== 'none') {
        // Others have written to the conversation, so the server kept it: it stays listed here.
        linkCloudCopy(dev, now);
        mark(dev, messageId, 'cloud');
      } else {
        dev.copy = null;
        dev.messages = [];
      }
      return;
    }
    case 'none':
    case null: {
      if (notRun) forget(dev, messageId);
      else mark(dev, messageId, 'cloud');
      return;
    }
  }
}

/** A record the user decided about while it was off its data line, once that line is back. */
function settleResolved(dev: Device, op: Op): void {
  const existing = revokeOf(dev, op);
  const sent = op.asked || op.published;
  const moving = (op.kind === 'toCloud' || (op.kind === 'toDevice' && op.state !== 'acking')) && op.asked;
  if (moving) {
    // The server may still carry the move: it is ended there like a move the user cancels.
    if (!existing) openOp(dev, 'revoke', { targetOp: op.id, targetKind: op.kind === 'toCloud' ? 'toCloud' : 'toDevice', targetRequestId: op.requestId, epoch: op.epoch });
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
    openOp(dev, 'revoke', { targetOp: op.id, targetKind: 'input', messageId: op.messageId, queryOnly: true, then: 'none', epoch: op.epoch });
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
    epoch: op.epoch,
  });
}

/** Writes the next request of the head record, or completes a step that needs no request. Returns whether anything happened. */
export function drive(dev: Device): { changed: boolean; opId: string | null; request: Request | null } {
  const nothing = { changed: false, opId: null, request: null };
  const first = queueOps(dev)[0];
  if (first && first.resolved !== null && dev.conn === 'home' && dev.epoch !== null && dev.epoch !== first.epoch) {
    // The user has decided and this server is on another data line: nothing is left to do.
    for (const o of dev.ops) if (o.kind === 'revoke' && o.targetOp === first.id) o.closed = true;
    first.closed = true;
    return { changed: true, opId: first.id, request: null };
  }
  const op = headOp(dev);
  if (!op || !onLine(dev, op)) return nothing;
  const send = (request: Request) => ({ changed: true, opId: op.id, request });
  const local = { changed: true, opId: op.id, request: null };
  if (op.resolved !== null && op.kind !== 'revoke') {
    settleResolved(dev, op);
    return local;
  }
  switch (op.kind) {
    case 'createTask': {
      op.state = 'asked';
      op.asked = true;
      return send({ kind: 'create', requestId: op.requestId, messageId: op.messageId!, digest: op.messageId! });
    }
    case 'followUp': {
      if (op.state === 'refused') return nothing;
      if (op.state === 'prepared' && op.attach) {
        op.published = true;
        return send({ kind: 'uploadBegin', beginRequestId: op.beginRequestId!, messageId: op.messageId });
      }
      op.state = 'asked';
      op.asked = true;
      return send({ kind: 'send', requestId: op.requestId, messageId: op.messageId!, digest: op.messageId!, attachments: op.attach });
    }
    case 'toCloud': {
      if (op.state === 'prepared' && op.folder) {
        op.published = true;
        return send({ kind: 'uploadBegin', beginRequestId: op.beginRequestId!, messageId: null });
      }
      if (op.pkg === null) {
        // One write: the package is saved, the held inputs move into the record, the copy turns read-only.
        const queued = dev.held.filter((h) => h.state === 'held').map((h) => h.messageId);
        dev.held = dev.held.filter((h) => h.state !== 'held');
        dev.took = dev.took.filter((id) => !queued.includes(id));
        op.pkg = {
          digest: `pkg:${op.id}`,
          queued,
          ledger: [...(dev.copy?.ledger ?? [])],
          locationRevision: dev.copy?.locationRevision ?? 0,
          wasLinked: dev.copy?.linked ?? false,
        };
        if (dev.copy) dev.copy = { ...dev.copy, linked: true, writable: false };
      }
      op.state = 'asked';
      op.asked = true;
      return send({
        kind: 'toCloud',
        requestId: op.requestId,
        locationRevision: op.pkg.locationRevision,
        packageDigest: op.pkg.digest,
        queued: op.pkg.queued,
        ledger: op.pkg.ledger,
        beginRequestId: op.folder ? op.beginRequestId : null,
      });
    }
    case 'toDevice': {
      if (op.state === 'requested') {
        op.asked = true;
        return send({ kind: 'moveBackRequest', requestId: op.requestId, locationRevision: dev.copy?.locationRevision ?? 0 });
      }
      if (op.state === 'receiving') return send({ kind: 'pending', moveRequestId: op.requestId });
      if (op.state === 'received' || op.state === 'completing') {
        op.state = 'completing';
        return send({ kind: 'moveBackComplete', requestId: op.completeRequestId!, moveRequestId: op.requestId, packageVersion: op.packageVersion! });
      }
      return send({ kind: 'inputsReceived', messageIds: op.manifest });
    }
    case 'stopTask': {
      if (op.state === 'acking') return send({ kind: 'inputsReceived', messageIds: op.ids });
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
    case 'giveBack': {
      op.state = 'asked';
      op.asked = true;
      return send({ kind: 'giveBack', requestId: op.requestId, messageIds: op.ids });
    }
    case 'releaseUpload':
    case 'localRun':
      return nothing;
  }
}

/** Releases of uploads are handled apart from the conversation's queue. Off their data line they close with no request. */
export function driveUpload(dev: Device): { changed: boolean; opId: string | null; request: Request | null } {
  const op = dev.ops.find((o) => !o.closed && o.kind === 'releaseUpload');
  if (!op || dev.conn !== 'home' || dev.epoch === null) return { changed: false, opId: null, request: null };
  if (op.epoch !== dev.epoch) {
    op.closed = true;
    return { changed: true, opId: op.id, request: null };
  }
  op.asked = true;
  return { changed: true, opId: op.id, request: { kind: 'uploadRelease', beginRequestId: op.beginRequestId! } };
}

function newUpload(dev: Device, op: Op): void {
  giveUpUpload(dev, op);
  op.beginRequestId = nextId(dev, 'u');
  op.published = false;
  op.state = 'prepared';
}

/** Handles the answer to a request of a record. Returns a description of a program error, or null. */
export function onAnswer(dev: Device, opId: string, request: Request, answer: Answer): string | null {
  const op = dev.ops.find((o) => o.id === opId);
  if (!op || op.closed || !onLine(dev, op)) return null;
  // Once a revoke points at a record, the answer of the revoke decides how the record ends.
  if (op.kind !== 'revoke' && revokeOf(dev, op)) return null;
  if (answer.type === 'error') {
    switch (answer.code) {
      case 'busy':
      case 'maintenance':
      case 'tooManyUploads':
      case 'dataEpochChanged':
      case 'notPaired':
      case 'snapshotExpired':
      case 'deleted':
        return null;
      case 'requestConflict':
        return `requestConflict for ${op.kind} ${op.requestId}`;
      case 'attachmentsGone':
      case 'uploadGone':
        newUpload(dev, op);
        return null;
      case 'requestTerminated': {
        if (revokeOf(dev, op)) return null;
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
    }
  }
  if (answer.type === 'upload') {
    if (op.kind === 'releaseUpload') {
      op.closed = true;
      return null;
    }
    if (request.kind !== 'uploadBegin' || op.state !== 'prepared' || request.beginRequestId !== op.beginRequestId) return null;
    if (answer.result === 'alreadyHandled') newUpload(dev, op);
    else op.state = 'uploaded';
    return null;
  }
  if (answer.type === 'ack') {
    if (request.kind === 'inputsReceived' && op.state === 'acking') op.closed = true;
    return null;
  }
  if (answer.type === 'pending') {
    if (op.kind !== 'toDevice' || op.state !== 'receiving') return null;
    if (answer.stage === 'preparing') return null;
    if (answer.stage === 'ready') {
      op.packageVersion = answer.packageVersion;
      op.manifest = answer.manifest;
      op.pkgLedger = answer.ledger;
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
    if (target?.kind === 'createTask' && target.resolved === 'keep' && accepted && !answer.now.deleted && answer.now.writer !== 'none') {
      linkCloudCopy(dev, answer.now);
      mark(dev, op.messageId, answer.now.writer === 'other' ? 'elsewhere' : 'cloud');
    } else {
      mark(dev, op.messageId, accepted ? 'cloud' : 'unknown');
    }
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
      if (outcome.result === 'accepted' && outcome.inputs.length > 0) {
        // The inputs are stored in the write that saves the answer, before they are acknowledged.
        hold(dev, outcome.inputs, false);
        op.ids = outcome.inputs;
        op.state = 'acking';
      } else {
        op.closed = true;
      }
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
        } else if (target && !target.closed) {
          if (outcome.target === 'accepted') {
            if (now.deleted) dropCopyOfDeleted(dev);
            else if (dev.copy) dev.copy = { ...dev.copy, linked: true, writable: now.writer === 'caller', locationRevision: now.locationRevision };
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
          if (outcome.move === 'completed' && target.packageVersion !== null) installPackage(dev, target, now);
          else target.closed = true;
        }
        op.closed = true;
      }
      return null;
    }
    case 'deleteConversation': {
      if (request.kind !== 'delete') return null;
      if (outcome.deletion === 'refused') {
        // The conversation is on another computer: the copy stays and shows where it is.
        if (dev.copy) dev.copy = { ...dev.copy, writable: now.writer === 'caller', locationRevision: now.locationRevision };
      } else {
        // The user deleted the conversation with everything in it.
        dev.knownDeleted = true;
        dev.reading = null;
        dev.copy = null;
        dev.messages = [];
        dev.held = [];
        dev.returned = [];
      }
      op.closed = true;
      return null;
    }
    case 'giveBack': {
      if (request.kind !== 'giveBack') return null;
      if (outcome.result === 'accepted') {
        // The held rows end only once the server has the inputs again.
        dev.held = dev.held.filter((h) => !(h.state === 'returning' && op.ids.includes(h.messageId)));
        dev.took = dev.took.filter((id) => !op.ids.includes(id));
      } else {
        for (const h of dev.held) if (h.state === 'returning') h.state = 'held';
        if (now.deleted) dropCopyOfDeleted(dev);
      }
      op.closed = true;
      return null;
    }
    case 'releaseUpload':
    case 'localRun':
      return null;
  }
}

function blocksSending(dev: Device): boolean {
  return queueOps(dev).some((o) => o.kind !== 'followUp' && o.kind !== 'revoke');
}

function inCloudCopy(dev: Device): boolean {
  return dev.copy !== null && dev.copy.linked && !dev.copy.writable;
}

function localWorkOpen(dev: Device): boolean {
  return dev.held.some((h) => h.state !== 'held') || dev.ops.some((o) => !o.closed && o.kind === 'localRun');
}

/** What the user chooses for a record that is off its data line. */
function resolve(dev: Device, op: Op, choice: string): boolean {
  // Without a connection the record waits; a choice exists only once the computer has seen another data line.
  if (op.closed || op.resolved !== null || dev.epoch === op.epoch || op.kind === 'releaseUpload' || op.kind === 'localRun') return false;
  const sent = op.asked || op.published;
  const messageId = op.messageId;
  switch (op.kind) {
    case 'createTask': {
      if (choice === 'runHere' && messageId) {
        dev.copy = dev.copy ?? ownCopy();
        mark(dev, messageId, 'local');
        openOp(dev, 'localRun', { messageId, state: 'permit' });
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
      if (choice === 'return' && messageId) toReturned(dev, messageId);
      else if (choice === 'abandon' || choice === 'keep') mark(dev, messageId, sent ? 'unknown' : 'notSent');
      else return false;
      break;
    }
    case 'toCloud': {
      if (choice !== 'continueHere') return false;
      // A handoff that was sent may have been accepted; the user goes on here knowing that.
      if (op.asked) for (const id of op.pkg?.queued ?? []) dev.consented[id] = (dev.consented[id] ?? 0) + 1;
      unpack(dev, op);
      if (dev.copy) dev.copy = detach(dev.copy);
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
      break;
    }
    case 'giveBack': {
      if (choice !== 'continueHere') return false;
      if (op.asked) for (const id of op.ids) dev.consented[id] = (dev.consented[id] ?? 0) + 1;
      for (const h of dev.held) if (h.state === 'returning') h.state = 'held';
      break;
    }
    case 'toDevice':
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
  // never left is not sent any more, one that left is only asked about.
  const pending = revokeOf(dev, op);
  if (pending) {
    if (!pending.asked) pending.closed = true;
    else {
      pending.queryOnly = true;
      pending.then = 'none';
    }
  }
  const keeps = choice === 'keep' || choice === 'localOnly';
  if (keeps) {
    for (const other of queueOps(dev)) {
      if (other.kind === 'deleteConversation' && !other.asked) other.closed = true;
      if (other.kind === 'revoke' && other.mode === 'always' && !other.asked) other.closed = true;
    }
  }
  // On the same server the old data line does not come back: nothing is left to do for the record.
  if (dev.conn === 'home' && dev.epoch !== null && dev.epoch !== op.epoch) {
    op.closed = true;
    if (pending) pending.closed = true;
  }
  return true;
}

/** An action of the user or of this computer alone. Returns false, with the device untouched, when it is not available. */
export function act(dev: Device, action: Action, mayCreate: boolean): boolean {
  const queue = queueOps(dev);
  // The model follows one server: connected to another one, the user only decides about what is here.
  const here = ['resolve', 'quit', 'localStart', 'localFinish', 'dispatchHeld', 'heldToReturned', 'dropReturned', 'moveOriginal'];
  if (dev.conn === 'away' && !here.includes(action.t)) return false;
  switch (action.t) {
    case 'create': {
      if (!mayCreate || dev.copy !== null || dev.ops.length > 0 || dev.messages.length > 0 || dev.epoch === null) return false;
      const messageId = nextId(dev, 'm');
      dev.messages.push({ messageId, mark: 'sending', attachments: false });
      openOp(dev, 'createTask', { messageId });
      return true;
    }
    case 'followUp': {
      if (!inCloudCopy(dev) || blocksSending(dev) || dev.epoch === null) return false;
      const messageId = nextId(dev, 'm');
      dev.messages.push({ messageId, mark: 'sending', attachments: action.attach });
      const op = openOp(dev, 'followUp', { messageId, attach: action.attach });
      if (action.attach) {
        op.beginRequestId = nextId(dev, 'u');
        dev.attachmentCopies.push(messageId);
      }
      return true;
    }
    case 'runHere': {
      const target = queue.find((o) => o.kind === 'createTask');
      if (target) {
        if (revokeOf(dev, target) || target.resolved !== null || !onLine(dev, target)) return false;
        openOp(dev, 'revoke', { targetOp: target.id, targetKind: 'input', targetRequestId: target.requestId, sourceKind: 'create', messageId: target.messageId, mode: 'ifNotCommitted', then: 'runHere' });
        return true;
      }
      const offered = dev.messages.find((m) => m.mark === 'notRun');
      if (!offered || dev.ops.some((o) => !o.closed && o.kind === 'localRun')) return false;
      dev.copy = dev.copy ?? ownCopy();
      offered.mark = 'local';
      openOp(dev, 'localRun', { messageId: offered.messageId, state: 'permit' });
      return true;
    }
    case 'returnOp': {
      const target = queue.find((o) => o.kind === 'followUp' && !revokeOf(dev, o) && o.resolved === null);
      if (!target || !target.messageId || !onLine(dev, target)) return false;
      if (!target.asked && !target.published || target.state === 'refused' && !target.published) {
        toReturned(dev, target.messageId);
        target.closed = true;
        return true;
      }
      // Published attachments are cleared by the server, also after a refusal.
      openOp(dev, 'revoke', { targetOp: target.id, targetKind: 'input', targetRequestId: target.requestId, sourceKind: 'send', messageId: target.messageId, mode: 'ifNotCommitted', then: 'return' });
      return true;
    }
    case 'returnInput': {
      const shown = dev.copy?.inputs.find((i) => i.messageId === action.messageId);
      if (!shown || !shown.mine || !shown.content || shown.sourceRequestId === null || shown.sourceKind === null) return false;
      if (!['queued', 'preparing', 'offered', 'unstarted'].includes(shown.state)) return false;
      if (dev.ops.some((o) => !o.closed && o.messageId === action.messageId) || dev.epoch === null) return false;
      if (!dev.messages.some((m) => m.messageId === action.messageId)) {
        dev.messages.push({ messageId: action.messageId, mark: 'cloud', attachments: dev.attachmentCopies.includes(action.messageId) });
      }
      openOp(dev, 'revoke', { targetKind: 'input', targetRequestId: shown.sourceRequestId, sourceKind: shown.sourceKind, messageId: action.messageId, mode: 'ifNotCommitted', then: 'return' });
      return true;
    }
    case 'deleteConversation': {
      if (queue.some((o) => o.kind === 'deleteConversation' || (o.kind === 'revoke' && o.mode === 'always'))) return false;
      if (queue.some((o) => !onLine(dev, o))) return false;
      const creating = queue.find((o) => o.kind === 'createTask');
      if (creating) {
        if (revokeOf(dev, creating)) return false;
        openOp(dev, 'revoke', { targetOp: creating.id, targetKind: 'input', targetRequestId: creating.requestId, sourceKind: 'create', messageId: creating.messageId, mode: 'always', then: 'dropLocal' });
        return true;
      }
      if (!dev.copy || localWorkOpen(dev)) return false;
      if (!dev.copy.linked) {
        if (queue.length > 0) return false;
        dev.copy = null;
        dev.messages = [];
        dev.held = [];
        dev.returned = [];
        return true;
      }
      if (dev.epoch === null) return false;
      // Nothing the user sent earlier may still be accepted once the delete is confirmed.
      for (const o of queue) {
        if (revokeOf(dev, o)) continue;
        if (o.kind === 'followUp') openOp(dev, 'revoke', { targetOp: o.id, targetKind: 'input', targetRequestId: o.requestId, sourceKind: 'send', messageId: o.messageId, mode: 'ifNotCommitted', then: 'none' });
        if (o.kind === 'toCloud') openOp(dev, 'revoke', { targetOp: o.id, targetKind: 'toCloud', targetRequestId: o.requestId });
        if (o.kind === 'toDevice' && o.state !== 'acking') openOp(dev, 'revoke', { targetOp: o.id, targetKind: 'toDevice', targetRequestId: o.requestId });
      }
      openOp(dev, 'deleteConversation', {});
      return true;
    }
    case 'toCloud': {
      // A detached copy is another conversation, which this model does not follow.
      if (!dev.copy || !dev.copy.writable || dev.copy.detached || queue.length > 0 || localWorkOpen(dev) || dev.epoch === null) return false;
      const op = openOp(dev, 'toCloud', { folder: action.folder });
      if (action.folder) op.beginRequestId = nextId(dev, 'u');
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
      openOp(dev, 'revoke', { targetOp: target.id, targetKind: 'toCloud', targetRequestId: target.requestId });
      return true;
    }
    case 'moveBack': {
      if (!inCloudCopy(dev) || queue.length > 0 || dev.epoch === null) return false;
      openOp(dev, 'toDevice', { state: 'requested', completeRequestId: nextId(dev, 'c') });
      return true;
    }
    case 'cancelMove': {
      const target = queue.find((o) => o.kind === 'toDevice');
      if (!target || target.state === 'acking' || revokeOf(dev, target) || target.resolved !== null || !onLine(dev, target)) return false;
      if (!target.asked) {
        target.closed = true;
        return true;
      }
      openOp(dev, 'revoke', { targetOp: target.id, targetKind: 'toDevice', targetRequestId: target.requestId });
      return true;
    }
    case 'stop': {
      if (!inCloudCopy(dev) || blocksSending(dev) || dev.epoch === null) return false;
      if (queue.some((o) => !onLine(dev, o))) return false;
      // Messages still waiting to be sent come back to the user before the stop is asked.
      for (const o of queue) {
        if (o.kind !== 'followUp' || revokeOf(dev, o)) continue;
        openOp(dev, 'revoke', { targetOp: o.id, targetKind: 'input', targetRequestId: o.requestId, sourceKind: 'send', messageId: o.messageId, mode: 'ifNotCommitted', then: 'return' });
      }
      openOp(dev, 'stopTask', { seen: dev.copy?.inputs.find((i) => i.runLive)?.messageId ?? null });
      return true;
    }
    case 'giveBack': {
      const rows = dev.held.filter((h) => h.state === 'held');
      if (rows.length === 0 || !inCloudCopy(dev) || queue.length > 0 || dev.epoch === null) return false;
      for (const h of rows) h.state = 'returning';
      openOp(dev, 'giveBack', { ids: rows.map((h) => h.messageId) });
      return true;
    }
    case 'heldToReturned': {
      const row = dev.held.find((h) => h.state === 'held');
      if (!row) return false;
      dev.held = dev.held.filter((h) => h !== row);
      dev.returned.push({ messageId: row.messageId, attachments: false, attachmentsComplete: true });
      return true;
    }
    case 'sendReturned': {
      const row = dev.returned[0];
      if (!row || !inCloudCopy(dev) || blocksSending(dev) || dev.epoch === null) return false;
      // The new record and the removal of the returned row are one write.
      dev.returned = dev.returned.slice(1);
      const messageId = nextId(dev, 'm');
      dev.messages.push({ messageId, mark: 'sending', attachments: row.attachments });
      const op = openOp(dev, 'followUp', { messageId, attach: row.attachments });
      if (row.attachments) {
        op.beginRequestId = nextId(dev, 'u');
        dev.attachmentCopies.push(messageId);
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
    case 'resolve': {
      const op = dev.ops.find((o) => o.id === action.opId);
      return op ? resolve(dev, op, action.choice) : false;
    }
    case 'dispatchHeld': {
      const row = dev.held.find((h) => h.state === 'held');
      if (!row || !dev.copy?.writable || localWorkOpen(dev) || queue.some((o) => o.kind === 'toCloud' || o.kind === 'deleteConversation')) return false;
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
    case 'localFinish': {
      const op = dev.ops.find((o) => !o.closed && o.kind === 'localRun' && o.state === 'running');
      const row = dev.held.find((h) => h.state === 'dispatching' && h.registered);
      const messageId = op?.messageId ?? row?.messageId;
      if (!messageId) return false;
      if (op) op.closed = true;
      else dev.held = dev.held.filter((h) => h !== row);
      return true;
    }
    case 'quit': {
      let changed = dev.reading !== null;
      dev.reading = null;
      for (const op of dev.ops) {
        if (op.closed || op.kind !== 'localRun') continue;
        changed = true;
        op.closed = true;
        // No effect happened before the run id reached the message: the user can start it again.
        if (op.state === 'permit') mark(dev, op.messageId, 'notRun');
        else mark(dev, op.messageId, 'interrupted');
      }
      const interrupted = dev.held.some((h) => h.state === 'dispatching' && h.registered);
      for (const h of dev.held) {
        if (h.state !== 'dispatching') continue;
        changed = true;
        if (!h.registered) h.state = 'held';
      }
      dev.held = dev.held.filter((h) => !(h.state === 'dispatching' && h.registered));
      // After an interruption, or an unfinished permit, nothing continues by itself.
      if (changed || interrupted) for (const h of dev.held) h.auto = false;
      return changed;
    }
    default:
      return false;
  }
}

/** What a computer does with the list entry of the conversation. */
export function onList(dev: Device, exists: boolean, now: Now, serverEpoch: number): void {
  dev.listed = { exists, now };
  dev.syncedEpoch = serverEpoch;
  if (now.deleted) {
    dropCopyOfDeleted(dev);
    return;
  }
  const copy = dev.copy;
  if (!copy || !copy.linked || !copy.writable || queueOps(dev).length > 0) return;
  // A position that a restored backup or a removed device left open is settled by reclaim.
  if (now.fromBackup || now.writer === 'stale' || now.writer === 'callerStale') return;
  if (now.writer === 'caller') dev.copy = { ...copy, epoch: dev.epoch };
  else if (now.writer === 'none') dev.copy = { ...copy, linked: false };
  // On another data line the conversation went on without this computer: what is here stays here.
  else if (copy.epoch !== null && copy.epoch !== dev.epoch) dev.copy = detach(copy);
  // The server no longer has the conversation on this computer.
  else dev.copy = { ...copy, writable: false, epoch: dev.epoch };
}

export function wantsRead(dev: Device): boolean {
  if (dev.conn !== 'home' || dev.knownDeleted || !dev.listed || !dev.listed.exists) return false;
  if (queueOps(dev).length > 0 || localWorkOpen(dev)) return false;
  if (dev.copy && (dev.copy.writable || !dev.copy.linked)) return false;
  if (dev.reading) return true;
  const version = dev.copy?.version;
  return !version || version.seq !== dev.listed.now.seq || version.contentRevision !== dev.listed.now.contentRevision;
}

/** Handles one answer of the snapshot read. */
export function onChunk(dev: Device, answer: Answer): void {
  if (answer.type === 'error') {
    if (answer.code === 'deleted') dropCopyOfDeleted(dev);
    if (answer.code === 'snapshotExpired') dev.reading = null;
    return;
  }
  if (answer.type !== 'chunk') return;
  const received = (dev.reading?.received ?? 0) + 1;
  dev.reading = { snapshot: answer.snapshot, received };
  if (!answer.last) return;
  const snapshot = answer.snapshot;
  dev.reading = null;
  // A deletion learnt while the chunks were on their way wins over the snapshot.
  if (dev.knownDeleted) return;
  install(dev, snapshot);
}

function install(dev: Device, snapshot: Snapshot): void {
  const now = snapshot.now;
  dev.copy = {
    linked: true,
    detached: false,
    epoch: dev.epoch,
    writable: now.writer === 'caller',
    writableOn: (dev.copy?.writableOn ?? false) || now.writer === 'caller',
    version: snapshot.version,
    locationRevision: now.locationRevision,
    ledger: [...snapshot.ledger],
    inputs: snapshot.inputs,
    installedPackage: dev.copy?.installedPackage ?? null,
  };
  // Inputs handed to this computer whose answer never arrived are taken from the snapshot.
  const mine = snapshot.inputs.filter((i) => i.state === 'handed' && i.holder === dev.id && !i.received && i.content).map((i) => i.messageId);
  hold(dev, mine, false);
  // An attachment copy is kept exactly while its message can still be returned.
  dev.attachmentCopies = dev.attachmentCopies.filter((id) => {
    if (dev.ops.some((o) => !o.closed && o.messageId === id)) return true;
    const shown = snapshot.inputs.find((i) => i.messageId === id);
    return shown !== undefined && !hasPermit(shown.state);
  });
}

/** Inputs a snapshot handed over still have to be acknowledged. */
export function unacknowledged(dev: Device): string[] {
  const shown = dev.copy?.inputs ?? [];
  return shown.filter((i) => i.state === 'handed' && i.holder === dev.id && !i.received && dev.took.includes(i.messageId)).map((i) => i.messageId);
}
