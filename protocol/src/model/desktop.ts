import { hasPermit } from './server.ts';
import type {
  Action,
  Answer,
  Copy,
  Device,
  DeviceId,
  GivenInput,
  HandedInput,
  Held,
  Now,
  Op,
  OpKind,
  Request,
  Returned,
  SavedCopy,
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
    messages: [],
    lastMessageId: null,
    copies: [],
    copy: null,
    staleCopy: null,
    retainedWritable: null,
    retainedHanded: [],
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
    version: null,
    locationRevision: 0,
    ledger: [],
    inputs: [],
    run: null,
    goal: false,
    paused: false,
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
  const conversationId = part.conversationId ?? 'this';
  const linked = conversationId === 'this' && dev.copy !== null && dev.copy.linked;
  const epoch = linked ? (dev.copy!.epoch ?? 0) : (dev.epoch ?? 0);
  const op: Op = {
    id: nextId(dev, 'o'),
    kind,
    conversationId,
    copyId: null,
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
  if (conversationId === 'this') dev.reading = null;
  return op;
}

export function openOps(dev: Device): Op[] {
  return dev.ops.filter((o) => !o.closed);
}

/** The records of the conversation, in the order the user made them. Uploads, backups, local runs and spawned copy tasks are objects of their own. */
export function queueOps(dev: Device): Op[] {
  return dev.ops.filter(
    (o) => !o.closed && o.conversationId === 'this' && o.kind !== 'releaseUpload' && o.kind !== 'localRun' && o.kind !== 'backupSaved',
  );
}

export function spawnedOps(dev: Device): Op[] {
  return dev.ops.filter(
    (o) => !o.closed && o.conversationId !== 'this' && o.kind !== 'releaseUpload' && o.kind !== 'localRun' && o.kind !== 'backupSaved',
  );
}

/** Whether a delete record already holds a server conclusion confirming the conversation was deleted (§2.1.1). */
export function isConfirmedDelete(op: Op): boolean {
  if (op.conclusion?.answer.type !== 'ok') return false;
  const { outcome, now } = op.conclusion.answer;
  if (op.kind === 'deleteConversation') {
    return outcome.deletion !== null && outcome.deletion !== 'refused';
  }
  if (op.kind === 'revoke' && op.then === 'dropLocal') {
    return outcome.conversation === 'removed' || outcome.conversation === 'none' || now.deleted;
  }
  return false;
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
    if (g.attachments && dev.returned.some((r) => r.messageId === g.messageId && !r.attachmentsComplete)) {
      dev.returned = dev.returned.filter((r) => r.messageId !== g.messageId);
      if (!dev.copies.some((cp) => cp.returned.some((r) => r.messageId === g.messageId && !r.attachmentsComplete))) {
        dev.cutOff = dev.cutOff.filter((m) => m !== g.messageId);
      }
    }
    // A message this computer already ran, runs or took back is not held a second time; it is confirmed all the same.
    if (dev.copy?.ledger.includes(g.messageId) || dev.returned.some((r) => r.messageId === g.messageId) || dev.held.some((h) => h.messageId === g.messageId && h.state !== 'held')) continue;
    // The row of an earlier handover of the message gives way: the server handed it again.
    dev.held = dev.held.filter((h) => h.messageId !== g.messageId);
    if (!dev.copies.some((cp) => cp.returned.some((r) => r.messageId === g.messageId && !r.attachmentsComplete))) {
      dev.cutOff = dev.cutOff.filter((m) => m !== g.messageId);
    }
    const line = { epoch: dev.epoch!, pairing: dev.pairing };
    dev.held.push({
      messageId: g.messageId,
      state: 'held',
      auto: auto && !g.skipped,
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

/** The server still holds the conversation, which the sidebar now lists beside this computer's own copy (design §6.1). */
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

export function inSavedCopy(dev: Device, messageId: string): boolean {
  return dev.copies.some(
    (cp) => cp.ledger.includes(messageId) || cp.returned.some((r) => r.messageId === messageId) || cp.running?.messageId === messageId,
  );
}

function saveToCopy(dev: Device, ledger: string[], returned: Returned[], running: SavedCopy['running'], goalPaused: boolean): string {
  const id = nextId(dev, 'cp');
  dev.copies.push({
    id,
    ledger,
    returned,
    running,
    goalPaused,
  });
  return id;
}

/**
 * Saves unfinished work of the conversation as an independent local copy when a data-line or pairing change is
 * observed, closes every pending operation record without sending requests, and resets the cloud conversation
 * slot until it is read on the current line (§2.1.1).
 */
export function onLineChange(dev: Device): void {
  for (const so of spawnedOps(dev)) {
    if (so.messageId !== null) {
      const att = so.attach;
      const complete = !att || hasCopy(dev, so.messageId) || !dev.movedOriginals.includes(so.messageId);
      if (att && !complete && !dev.cutOff.includes(so.messageId)) dev.cutOff.push(so.messageId);
      const draft: Returned = { messageId: so.messageId, attachments: att, attachmentsComplete: complete, mayHaveRun: so.asked };
      const cp = dev.copies.find((c) => c.id === so.copyId);
      if (cp) cp.returned = [draft, ...cp.returned];
      else saveToCopy(dev, [], [draft], null, false);
    }
    so.closed = true;
    so.conclusion = null;
  }

  if (dev.staleCopy !== null && (dev.unpaired || dev.staleCopy.copy.pairing !== dev.pairing)) {
    saveStaleLinkedCopy(dev, null);
  }
  if (
    dev.retainedWritable !== null &&
    (dev.unpaired ||
      dev.retainedWritable.pairing !== dev.pairing ||
      dev.epoch === null ||
      (dev.conn === 'home' && dev.epoch !== dev.retainedWritable.epoch))
  ) {
    dev.retainedWritable = null;
  }
  if (dev.unpaired || dev.epoch === null) {
    dev.retainedHanded = [];
  } else if (dev.conn === 'home') {
    dev.retainedHanded = dev.retainedHanded.filter(
      (h) => h.line !== null && h.line.epoch === dev.epoch && h.line.pairing === dev.pairing,
    );
  } else {
    dev.retainedHanded = dev.retainedHanded.filter((h) => h.line !== null && h.line.pairing === dev.pairing);
  }

  const qOps = queueOps(dev);
  const openLocalRuns = dev.ops.filter((o) => !o.closed && o.kind === 'localRun');

  if (qOps.length === 0 && openLocalRuns.length === 0 && dev.copy !== null && !dev.copy.linked && !dev.held.some((h) => h.handoff !== null)) {
    dev.execs = {};
    dev.consented = {};
    if (dev.copy.mirrorSent) dev.copy = { ...dev.copy, mirrorSent: false };
    if (dev.copy.detached) {
      dev.otherCopy = null;
      if (dev.conn === 'away' || dev.unpaired) dev.otherConversation = false;
    }
    return;
  }

  // A computer that holds a clean writable lease keeps its local state while away (and when reconnecting to that same data line) unless pairing or the server's data line changed (§2.1.1).
  if (
    (dev.conn === 'away' || (dev.conn === 'home' && dev.copy?.epoch === dev.epoch)) &&
    !dev.unpaired &&
    dev.copy !== null &&
    dev.copy.linked &&
    dev.copy.writable &&
    dev.copy.epoch !== null &&
    dev.copy.pairing === dev.pairing &&
    qOps.length === 0 &&
    openLocalRuns.length === 0 &&
    dev.held.every((h) => ready(h) && h.acknowledged)
  ) {
    for (const h of dev.held) {
      if (!(h.state === 'dispatching' && h.registered)) {
        h.state = 'held';
        h.auto = false;
      }
    }
    dev.otherCopy = null;
    dev.otherConversation = false;
    dev.reading = null;
    return;
  }

  dev.execs = {};
  dev.consented = {};

  const dropTook = (handoff: string | null, messageId: string): void => {
    if (handoff === null) return;
    const key = tookKey(handoff, messageId);
    dev.took = dev.took.filter((k) => k !== key);
  };

  const confirmedDelete = qOps.some(isConfirmedDelete);
  if (confirmedDelete) {
    for (const h of dev.held) if (!h.acknowledged) dropTook(h.handoff, h.messageId);
    for (const o of qOps) {
      if (o.kind === 'toDevice' && o.state === 'concluded' && o.handoff !== null) {
        for (const id of o.ids) dropTook(o.handoff, id);
      }
      if (o.kind === 'toCloud' && o.pkg !== null) {
        for (const row of o.pkg.rows) if (!row.acknowledged) dropTook(row.handoff, row.messageId);
      }
    }
    for (const o of dev.ops) {
      if (!o.closed && (o.kind === 'localRun' || qOps.includes(o))) {
        o.closed = true;
        o.conclusion = null;
      }
    }
    dev.copy = null;
    dev.staleCopy = null;
    dev.retainedWritable = null;
    dev.retainedHanded = [];
    dev.otherCopy = null;
    dev.otherConversation = false;
    dev.reading = null;
    dev.messages = [];
    dev.held = [];
    dev.returned = [];
    for (const m of [...dev.wrote, ...dev.own]) {
      if (!inSavedCopy(dev, m) && !dev.gone.includes(m)) dev.gone.push(m);
    }
    return;
  }

  const losingPairing =
    dev.unpaired || (dev.copy !== null && dev.copy.linked && dev.copy.pairing !== dev.pairing);
  const losingPairingCopy =
    dev.copy !== null &&
    dev.copy.linked &&
    losingPairing &&
    (dev.copy.ledger.length > 0 ||
      dev.copy.inputs.some((i) => i.content && i.state !== 'withdrawn' && !(i.state === 'handed' && i.received)));
  const hasUnfinishedMessages = dev.messages.some(
    (m) => m.mark === 'sending' || m.mark === 'unknown' || m.mark === 'notRun',
  );
  const hasUnfinishedCopy =
    dev.copy !== null &&
    (dev.copy.writable || dev.copy.mirrorSent || dev.copy.goal || (losingPairing && dev.copy.sent.length > 0) || losingPairingCopy);

  const hasUnfinished =
    qOps.length > 0 ||
    dev.held.length > 0 ||
    dev.returned.length > 0 ||
    openLocalRuns.length > 0 ||
    hasUnfinishedMessages ||
    hasUnfinishedCopy;

  if (!hasUnfinished) {
    if (dev.copy !== null && dev.copy.linked && !dev.copy.writable && !losingPairing) {
      dev.staleCopy = { copy: dev.copy, targetCopyId: null };
    }
    return;
  }

  // Remember a pre-existing writable lease across an `away` detour so a same-line reconnect does not overwrite local work with an older server mirror.
  const packedToCloud = qOps.find((o) => o.kind === 'toCloud' && o.pkg !== null && o.pkg.wasLinked);
  if (dev.conn === 'away' && !losingPairing) {
    if (
      dev.copy !== null &&
      dev.copy.linked &&
      dev.copy.writable &&
      dev.copy.epoch !== null &&
      (dev.copy.ledger.length > 0 || dev.copy.goal || dev.held.some((h) => h.acknowledged))
    ) {
      dev.retainedWritable = {
        epoch: dev.copy.epoch,
        pairing: dev.copy.pairing,
        locationRevision: dev.copy.locationRevision,
        version: dev.copy.version,
        ledger: [...dev.copy.ledger],
        held: dev.held.filter((h) => !(h.state === 'dispatching' && h.registered)).map((h) => ({ ...h, state: 'held', auto: false })),
        goal: dev.copy.goal,
      };
    } else if (
      packedToCloud &&
      packedToCloud.pkg &&
      (packedToCloud.pkg.ledger.length > 0 || packedToCloud.pkg.goal || packedToCloud.pkg.rows.some((h) => h.acknowledged))
    ) {
      dev.retainedWritable = {
        epoch: packedToCloud.epoch,
        pairing: packedToCloud.pairing,
        locationRevision: packedToCloud.pkg.locationRevision,
        version: dev.copy?.version ?? null,
        ledger: [...packedToCloud.pkg.ledger],
        held: packedToCloud.pkg.rows.map((h) => ({ ...h, state: 'held', auto: false })),
        goal: packedToCloud.pkg.goal,
      };
    }
    for (const h of [...dev.held, ...(packedToCloud?.pkg?.rows ?? [])]) {
      if (
        h.handoff !== null &&
        h.line !== null &&
        ready(h) &&
        !(h.state === 'dispatching' && h.registered) &&
        !dev.retainedHanded.some((x) => x.handoff === h.handoff && x.messageId === h.messageId)
      ) {
        dev.retainedHanded.push({ ...h, state: 'held', auto: false });
      }
    }
  }

  let running: SavedCopy['running'] = null;
  const permitRunMessages: string[] = [];
  for (const lr of openLocalRuns) {
    if (lr.state === 'running' && lr.messageId !== null) {
      const att = dev.messages.find((m) => m.messageId === lr.messageId)?.attachments ?? hasCopy(dev, lr.messageId);
      running = { messageId: lr.messageId, attachments: att, state: 'running', finalized: lr.finalized };
    } else if (lr.state === 'permit' && lr.messageId !== null) {
      permitRunMessages.push(lr.messageId);
    }
    lr.closed = true;
    lr.conclusion = null;
  }
  for (const h of dev.held) {
    if (h.state === 'dispatching' && h.registered && running === null) {
      running = { messageId: h.messageId, attachments: h.attachments && h.files, state: 'running', finalized: h.finalized };
    }
  }

  const isReadOnlyCloudCopy =
    dev.copy !== null &&
    dev.copy.linked &&
    !dev.copy.writable &&
    !qOps.some((o) => o.kind === 'toCloud' && o.pkg !== null);

  const ledger: string[] = [];
  const pushLedger = (id: string): void => {
    if (!ledger.includes(id)) ledger.push(id);
  };
  if (!isReadOnlyCloudCopy || losingPairing) {
    for (const id of dev.copy?.ledger ?? []) pushLedger(id);
    for (const m of dev.messages) {
      const isPendingDraft =
        dev.held.some((h) => h.messageId === m.messageId) ||
        dev.returned.some((r) => r.messageId === m.messageId) ||
        qOps.some(
          (o) =>
            o.messageId === m.messageId ||
            (o.pkg?.rows ?? []).some((r) => r.messageId === m.messageId) ||
            (o.content?.manifest ?? []).some((g) => g.messageId === m.messageId),
        );
      const snapInput = dev.copy?.inputs.find((i) => i.messageId === m.messageId);
      const notInCloudLedger =
        dev.away.includes(m.messageId) ||
        (snapInput !== undefined && snapInput.state !== 'done');
      if (m.mark === 'cloud' && !isPendingDraft && !notInCloudLedger) {
        pushLedger(m.messageId);
      }
    }
  }
  for (const o of qOps) {
    if (o.kind === 'toCloud' && o.pkg !== null) {
      for (const id of o.pkg.ledger) pushLedger(id);
    }
    if (o.kind === 'toDevice' && o.content !== null) {
      const savedMove = o.conclusion?.answer.type === 'ok' ? o.conclusion.answer.outcome.move : null;
      if (savedMove === null || savedMove === 'completed') {
        for (const id of o.content.ledger) pushLedger(id);
      }
    }
    if (
      o.kind === 'createTask' &&
      o.messageId !== null &&
      o.conclusion?.answer.type === 'ok' &&
      o.conclusion.answer.input === 'done'
    ) {
      pushLedger(o.messageId);
    }
  }
  if (running !== null) pushLedger(running.messageId);

  const drafts: Returned[] = [];
  const pushDraft = (messageId: string, attachments: boolean, attachmentsComplete: boolean, mayHaveRun: boolean): void => {
    if (ledger.includes(messageId) || running?.messageId === messageId) return;
    if (
      isReadOnlyCloudCopy &&
      !losingPairing &&
      (dev.copy?.ledger.includes(messageId) || dev.copy?.sent.some((s) => s.messageId === messageId))
    ) {
      return;
    }
    const existing = drafts.find((d) => d.messageId === messageId);
    if (existing) {
      existing.attachments = existing.attachments || attachments;
      existing.attachmentsComplete = existing.attachmentsComplete || attachmentsComplete;
      existing.mayHaveRun = existing.mayHaveRun || mayHaveRun;
      return;
    }
    drafts.push({ messageId, attachments, attachmentsComplete, mayHaveRun });
  };
  const localAttachInfo = (messageId: string, knownAttach?: boolean): { att: boolean; complete: boolean } => {
    const msg = dev.messages.find((m) => m.messageId === messageId);
    const att = knownAttach ?? msg?.attachments ?? hasCopy(dev, messageId);
    const hasLocalSource = Boolean(msg) || hasCopy(dev, messageId);
    const complete = !att || hasCopy(dev, messageId) || (hasLocalSource && !dev.movedOriginals.includes(messageId));
    return { att, complete };
  };

  for (const r of dev.returned) pushDraft(r.messageId, r.attachments, r.attachmentsComplete, r.mayHaveRun);
  for (const h of dev.held) {
    if (h.state === 'dispatching' && h.registered) continue;
    pushDraft(h.messageId, h.attachments, ready(h) || hasCopy(dev, h.messageId), false);
  }
  for (const o of qOps) {
    if (o.kind === 'toCloud' && o.pkg !== null) {
      for (const row of o.pkg.rows) pushDraft(row.messageId, row.attachments, ready(row) || hasCopy(dev, row.messageId), o.asked);
    }
    if (o.kind === 'toDevice' && o.content !== null && o.state !== 'concluded') {
      const savedMove = o.conclusion?.answer.type === 'ok' ? o.conclusion.answer.outcome.move : null;
      if (savedMove === null || savedMove === 'completed') {
        for (const g of o.content.manifest) {
          const complete = !g.attachments || hasCopy(dev, g.messageId);
          pushDraft(g.messageId, g.attachments, complete, false);
        }
      }
    }
    if ((o.kind === 'createTask' || o.kind === 'followUp') && o.messageId !== null) {
      const { att, complete } = localAttachInfo(o.messageId, o.attach);
      pushDraft(o.messageId, att, complete, o.asked);
    }
    if (o.kind === 'revoke' && o.targetKind === 'input' && o.messageId !== null) {
      const targetOp = o.targetOp === null ? null : (qOps.find((x) => x.id === o.targetOp) ?? null);
      const { att, complete } = localAttachInfo(o.messageId);
      pushDraft(o.messageId, att, complete, targetOp ? targetOp.asked : true);
    }
  }
  for (const id of permitRunMessages) {
    const { att, complete } = localAttachInfo(id);
    pushDraft(id, att, complete, false);
  }
  for (const m of dev.messages) {
    if (m.mark === 'sending' || m.mark === 'unknown' || m.mark === 'notRun' || m.mark === 'local') {
      const { att, complete } = localAttachInfo(m.messageId, m.attachments);
      const askedOp = qOps.some((o) => o.messageId === m.messageId && o.asked);
      pushDraft(m.messageId, att, complete, m.mark === 'unknown' || askedOp);
    }
  }
  if (!isReadOnlyCloudCopy || losingPairing) {
    for (const s of dev.copy?.sent ?? []) {
      const { att, complete } = localAttachInfo(s.messageId);
      pushDraft(s.messageId, att, complete, true);
    }
    for (const i of dev.copy?.inputs ?? []) {
      if (!i.content || i.state === 'withdrawn' || i.state === 'done' || (i.state === 'handed' && i.received)) continue;
      const { att, complete } = localAttachInfo(i.messageId, i.attachments);
      pushDraft(i.messageId, att, complete, true);
    }
  }
  for (const d of drafts) {
    if (d.attachments && !d.attachmentsComplete && !dev.cutOff.includes(d.messageId)) {
      dev.cutOff.push(d.messageId);
    }
  }

  const goalPaused = Boolean(dev.copy?.goal || qOps.some((o) => Boolean(o.pkg?.goal) || Boolean(o.content?.goal)));
  let savedCopyId: string | null = null;
  if (ledger.length > 0 || drafts.length > 0 || running !== null || goalPaused) {
    savedCopyId = saveToCopy(dev, ledger, drafts, running, goalPaused);
  }
  if (isReadOnlyCloudCopy && !losingPairing && dev.copy !== null) {
    dev.staleCopy = { copy: dev.copy, targetCopyId: savedCopyId };
  }

  if (dev.retainedWritable === null) {
    for (const h of dev.held) if (!h.acknowledged) dropTook(h.handoff, h.messageId);
  }
  for (const o of qOps) {
    if (dev.retainedWritable === null) {
      if (o.kind === 'toDevice' && o.state === 'concluded' && o.handoff !== null) {
        for (const id of o.ids) dropTook(o.handoff, id);
      }
      if (o.kind === 'toCloud' && o.pkg !== null) {
        for (const row of o.pkg.rows) if (!row.acknowledged) dropTook(row.handoff, row.messageId);
      }
    }
    o.closed = true;
    o.conclusion = null;
  }

  for (const m of dev.messages) {
    const snapInput = dev.copy?.inputs.find((i) => i.messageId === m.messageId);
    if (m.mark === 'elsewhere' || (snapInput?.state === 'handed' && snapInput.received)) {
      if (!dev.away.includes(m.messageId)) dev.away.push(m.messageId);
    } else if (snapInput?.state === 'withdrawn') {
      if (!dev.gone.includes(m.messageId)) dev.gone.push(m.messageId);
    }
  }

  dev.copy = null;
  dev.otherCopy = null;
  dev.otherConversation = false;
  dev.reading = null;
  dev.held = [];
  dev.returned = [];
  dev.messages = [];
}

/** The user's agreement to one run here ends with that run, which never started (design §6.1). */
function dropConsent(dev: Device, messageId: string): void {
  const left = (dev.consented[messageId] ?? 0) - 1;
  dev.consented = Object.fromEntries(Object.entries({ ...dev.consented, [messageId]: left }).filter(([, n]) => n > 0));
}

function giveUpUpload(dev: Device, op: Op): void {
  if (op.beginRequestId !== null && op.published) {
    openOp(dev, 'releaseUpload', {
      conversationId: op.conversationId,
      beginRequestId: op.beginRequestId,
      epoch: op.epoch,
      pairing: op.pairing,
      basis: op.epoch,
      cause: op.id,
    });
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
  const savedComplete = dev.copies.some((cp) => cp.returned.some((r) => r.messageId === messageId && r.attachmentsComplete));
  const attachments =
    attached ?? dev.messages.find((m) => m.messageId === messageId)?.attachments ?? (hasCopy(dev, messageId) || savedComplete);
  // The attachment copy or saved draft kept for a returnable message is the source; the original may be gone.
  const attachmentsComplete = !attachments || hasCopy(dev, messageId) || savedComplete || !dev.movedOriginals.includes(messageId);
  const existing = dev.returned.find((r) => r.messageId === messageId);
  if (existing) {
    existing.attachments = existing.attachments || attachments;
    existing.attachmentsComplete = existing.attachmentsComplete || attachmentsComplete;
  } else {
    dev.returned.push({ messageId, attachments, attachmentsComplete, mayHaveRun: false });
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
  dev.retainedWritable = null;
  if (dev.copy && (dev.held.length > 0 || dev.returned.length > 0 || queueOps(dev).length > 0 || dev.copy.writable)) {
    dev.copy = detach(dev.copy);
    return;
  }
  dev.copy = null;
  if (dev.held.length === 0 && dev.returned.length === 0 && queueOps(dev).length === 0) {
    dev.messages = [];
  }
}

/** The user deleted the conversation with everything in it. */
function erase(dev: Device): void {
  dev.knownDeleted = true;
  dev.reading = null;
  dev.copy = null;
  dev.staleCopy = null;
  dev.retainedWritable = null;
  dev.otherCopy = null;
  dev.otherConversation = false;
  dev.messages = [];
  dev.held = [];
  dev.returned = [];
  dev.attachmentCopies = [];
}

function linkCloudCopy(dev: Device, now: Now): void {
  dev.copy = {
    linked: true,
    detached: false,
    epoch: dev.epoch,
    pairing: dev.pairing,
    writable: now.writer === 'caller',
    version: now.writer === 'caller' ? { seq: now.seq, contentRevision: now.contentRevision } : null,
    locationRevision: now.locationRevision,
    ledger: dev.copy?.ledger ?? [],
    inputs: [],
    run: null,
    goal: false,
    paused: now.paused,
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
    if (!dev.held.some((h) => h.messageId === row.messageId && h.handoff === row.handoff)) {
      dev.held.push({ ...row, state: 'held' });
    }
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
    else {
      dev.copy = {
        ...dev.copy,
        writable: now.writer === 'caller',
        version: now.writer === 'caller' ? { seq: now.seq, contentRevision: now.contentRevision } : dev.copy.version,
        locationRevision: now.locationRevision,
        paused: now.paused,
        epoch: dev.epoch,
        pairing: dev.pairing,
      };
    }
  }
  giveUpUpload(dev, op);
  op.closed = true;
}

/** The completed package becomes the copy: its message file, what it shows beside it, the goal and the handed inputs. */
function installPackage(dev: Device, op: Op, now: Now): void {
  const content = op.content!;
  const deleteQueued = queueOps(dev).some((o) => o.kind === 'deleteConversation');
  dev.retainedWritable = null;
  dev.retainedHanded = [];
  dev.staleCopy = null;
  dev.copy = {
    linked: !now.deleted,
    detached: now.deleted,
    epoch: dev.epoch,
    pairing: dev.pairing,
    writable: now.writer === 'caller' || now.deleted,
    version: now.writer === 'caller' ? { seq: now.seq, contentRevision: now.contentRevision } : null,
    locationRevision: now.locationRevision,
    ledger: [...content.ledger],
    inputs: content.inputs.map((i) => ({ ...i })),
    run: null,
    goal: content.goal,
    paused: now.paused,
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
  if (notRun && dev.copy) {
    dev.copy = {
      ...dev.copy,
      inputs: dev.copy.inputs.map((i) => (i.messageId === messageId ? { ...i, state: 'withdrawn' } : i)),
    };
  }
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
      dev.lastMessageId = fresh;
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
      // A message the user chose to run here while disconnected on the same data line.
      if (op.resolved === 'offlineRunHere' || target?.resolved === 'runHere') {
        settleRunHere(dev, messageId, notRun, now);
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
 * The revoke of a new task the user chose to run here while disconnected on the same data line (design §6.1).
 * The cloud that never runs it leaves the message to this computer. The cloud that ran it before the run here
 * started takes the message back to its conversation; once both ran, the user's own copy stays this computer's
 * conversation and the cloud one is listed beside it.
 */
function settleRunHere(dev: Device, messageId: string, notRun: boolean, now: Now | null): void {
  const started =
    Boolean(dev.copy?.ledger.includes(messageId)) ||
    dev.ops.some((o) => !o.closed && o.kind === 'localRun' && o.messageId === messageId && o.state === 'running');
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

function heldGiven(row: Held): GivenInput {
  // A row held for the user to send on waits for the user in the cloud too.
  return { messageId: row.messageId, attachments: row.attachments, skipped: !row.auto };
}

type Driven = { changed: boolean; opId: string | null; request: Request | null };

/** Writes the next request of the head record of any conversation queue, or completes a step that needs no request. */
export function drive(dev: Device): Driven {
  const nothing: Driven = { changed: false, opId: null, request: null };
  const mainOp = headOp(dev);
  const candidates = [...(mainOp ? [mainOp] : []), ...spawnedOps(dev)];
  for (const op of candidates) {
    const res = driveOne(dev, op);
    if (res.changed) return res;
  }
  return nothing;
}

function driveOne(dev: Device, op: Op): Driven {
  const nothing: Driven = { changed: false, opId: null, request: null };
  if (!onLine(dev, op)) return nothing;
  const send = (request: Request): Driven => ({ changed: true, opId: op.id, request });
  const local: Driven = { changed: true, opId: op.id, request: null };
  if (op.conclusion) {
    // The conclusion was saved and the application closed before the record's own steps (D16): what the
    // conversation is now is read first.
    const saved = op.conclusion.request;
    return send({
      kind: 'result',
      requestId: 'requestId' in saved ? saved.requestId : '',
      ...(op.conversationId !== 'this' ? { conversationId: op.conversationId } : {}),
      messageId: 'messageId' in saved ? saved.messageId : null,
    });
  }
  const upload = (messageId: string | null): Driven => {
    if (releasing(dev, op)) return nothing;
    op.state = 'uploading';
    op.published = true;
    return send({
      kind: 'uploadBegin',
      beginRequestId: op.beginRequestId!,
      ...(op.conversationId !== 'this' ? { conversationId: op.conversationId } : {}),
      messageId,
    });
  };
  switch (op.kind) {
    case 'createTask': {
      if (op.state === 'blocked') return nothing;
      if (op.attach && !op.uploaded) return upload(op.messageId);
      op.state = 'asked';
      op.asked = true;
      return send({
        kind: 'create',
        requestId: op.requestId,
        ...(op.conversationId !== 'this' ? { conversationId: op.conversationId } : {}),
        messageId: op.messageId!,
        digest: op.messageId!,
        attachments: op.attach,
      });
    }
    case 'followUp': {
      if (op.state === 'refused' || op.state === 'blocked') return nothing;
      if (op.attach && !op.uploaded) return upload(op.messageId);
      op.state = 'asked';
      op.asked = true;
      return send({ kind: 'send', requestId: op.requestId, messageId: op.messageId!, digest: op.messageId!, attachments: op.attach, large: op.large });
    }
    case 'resendInterrupted': {
      op.state = 'asked';
      op.asked = true;
      return send({ kind: 'resendInterrupted', requestId: op.requestId, targetMessageId: op.targetRequestId!, messageId: op.messageId! });
    }
    case 'dropInterrupted': {
      op.state = 'asked';
      op.asked = true;
      return send({ kind: 'dropInterrupted', requestId: op.requestId, messageId: op.messageId! });
    }
    case 'toCloud': {
      if (op.state === 'blocked') return nothing;
      const uploads = op.folder || op.attach;
      if (uploads && !op.uploaded) return upload(null);
      if (op.pkg === null) {
        // One write: the package is saved, the held inputs move into the record, the copy turns read-only.
        const rows = dev.held.filter((h) => h.state === 'held');
        for (const h of rows) {
          if (h.attachments && h.files && !hasCopy(dev, h.messageId)) keepCopy(dev, h.messageId);
        }
        dev.held = dev.held.filter((h) => h.state !== 'held');
        op.pkg = {
          digest: `pkg:${op.id}`,
          rows: rows.map((h) => ({ ...h })),
          ledger: [...(dev.copy?.ledger ?? [])],
          goal: dev.copy?.goal ?? false,
          locationRevision: dev.copy?.locationRevision ?? 0,
          wasLinked: dev.copy?.linked ?? false,
        };
        if (dev.copy) dev.copy = { ...dev.copy, linked: true, detached: false, writable: false, epoch: op.epoch, pairing: op.pairing };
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
  return {
    changed: true,
    opId: op.id,
    request: {
      kind: 'uploadRelease',
      beginRequestId: op.beginRequestId!,
      ...(op.conversationId !== 'this' ? { conversationId: op.conversationId } : {}),
    },
  };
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

/** The server no longer knows this computer: unfinished work is saved to a local copy, and what was read is reset. */
export function noteUnpaired(dev: Device): void {
  const wasUnpaired = dev.unpaired;
  dev.unpaired = true;
  dev.reading = null;
  dev.listed = null;
  if (!wasUnpaired) onLineChange(dev);
}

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
  const result = onAnswerInner(dev, op, opId, request, answer);
  refreshOtherConversation(dev);
  return result;
}

function onAnswerInner(dev: Device, op: Op, opId: string, request: Request, answer: Answer): string | null {
  if (op.conversationId === 'this' && (answer.type === 'ok' || answer.type === 'result')) noteNewest(dev, answer.now);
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
    if (dev.copy && dev.copy.writable && answer.contentRevision !== undefined) {
      dev.copy = {
        ...dev.copy,
        version: { seq: dev.copy.version?.seq ?? dev.newest?.seq ?? 0, contentRevision: answer.contentRevision },
      };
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
      if (op.conversationId !== 'this') {
        if (outcome.result === 'accepted' && !now.deleted) {
          if (op.messageId) dev.attachmentCopies = dev.attachmentCopies.filter((x) => x.messageId !== op.messageId);
        } else if (op.messageId) {
          const att = op.attach;
          const complete = !att || hasCopy(dev, op.messageId) || !dev.movedOriginals.includes(op.messageId);
          const draft: Returned = { messageId: op.messageId, attachments: att, attachmentsComplete: complete, mayHaveRun: false };
          const cp = dev.copies.find((c) => c.id === op.copyId);
          if (cp) cp.returned = [draft, ...cp.returned];
          else saveToCopy(dev, [], [draft], null, false);
        }
        op.closed = true;
        return null;
      }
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
    case 'resendInterrupted': {
      if (request.kind !== 'resendInterrupted' || op.state !== 'asked') return null;
      if (outcome.result === 'accepted' && op.messageId) {
        forget(dev, op.targetRequestId);
        dev.attachmentCopies = dev.attachmentCopies.filter((x) => x.messageId !== op.targetRequestId);
        dev.messages.push({ messageId: op.messageId, mark: 'cloud', attachments: op.attach, large: op.large });
        if (dev.copy) {
          dev.copy = {
            ...dev.copy,
            paused: now.paused,
            inputs: dev.copy.inputs.map((i) => (i.messageId === op.targetRequestId ? { ...i, state: 'withdrawn', content: false } : i)),
          };
        }
        noteSent(dev, [op.messageId], now.seq, 'message');
      }
      op.closed = true;
      return null;
    }
    case 'dropInterrupted': {
      if (request.kind !== 'dropInterrupted' || op.state !== 'asked') return null;
      if (outcome.result === 'accepted' && op.messageId) {
        forget(dev, op.messageId);
        dev.attachmentCopies = dev.attachmentCopies.filter((x) => x.messageId !== op.messageId);
        if (dev.copy) {
          dev.copy = {
            ...dev.copy,
            paused: now.paused,
            inputs: dev.copy.inputs.map((i) => (i.messageId === op.messageId ? { ...i, state: 'withdrawn', content: false } : i)),
          };
        }
      }
      op.closed = true;
      return null;
    }
    case 'toCloud': {
      if (request.kind !== 'toCloud' || op.state !== 'asked') return null;
      if (outcome.result === 'accepted') {
        dev.retainedWritable = null;
        if (now.deleted) dropCopyOfDeleted(dev);
        else if (dev.copy) {
          dev.copy = {
            ...dev.copy,
            linked: true,
            writable: now.writer === 'caller',
            locationRevision: now.locationRevision,
            paused: now.paused,
          };
        }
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
        if (target && !target.closed) {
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
  return queueOps(dev).some(
    (o) => o.kind !== 'followUp' && o.kind !== 'revoke' && o.kind !== 'resendInterrupted' && o.kind !== 'dropInterrupted',
  );
}

function inCloudCopy(dev: Device): boolean {
  return dev.copy !== null && dev.copy.linked && !dev.copy.writable && copyCurrent(dev);
}

function localWorkOpen(dev: Device): boolean {
  return (
    dev.held.some((h) => h.state !== 'held') ||
    dev.ops.some((o) => !o.closed && o.kind === 'localRun') ||
    dev.copies.some((cp) => cp.running !== null)
  );
}

/** An action of the user or of this computer alone. Returns false, with the device untouched, when it is not available. */
export function act(dev: Device, action: Action, mayCreate: boolean): boolean {
  return actOn(dev, action, mayCreate);
}

function actOn(dev: Device, action: Action, mayCreate: boolean): boolean {
  const queue = queueOps(dev);
  // The model follows one server: connected to another one, the user acts on local state and saved copies.
  const here = [
    'quit',
    'localStart',
    'localClose',
    'localFinish',
    'dispatchHeld',
    'heldToReturned',
    'sendReturned',
    'dropReturned',
    'deleteCopy',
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
      if (!mayCreate || dev.copy !== null || queueOps(dev).length > 0 || openOps(dev).some((o) => o.conversationId === 'this') || dev.messages.length > 0 || dev.epoch === null || dev.unpaired) return false;
      const attach = action.attach ?? false;
      const messageId = nextId(dev, 'm');
      dev.lastMessageId = messageId;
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
      dev.lastMessageId = messageId;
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
        if (dev.conn !== 'off' || target.conclusion !== null || !target.messageId || localWorkOpen(dev)) return false;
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
      if (!offered || dev.copy?.linked || localWorkOpen(dev)) return false;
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
      const savedComplete = dev.copies.some((cp) => cp.returned.some((r) => r.messageId === action.messageId && r.attachmentsComplete));
      if (shown.attachments && !hasCopy(dev, action.messageId) && !savedComplete && dev.movedOriginals.includes(action.messageId)) return false;
      if (!dev.messages.some((m) => m.messageId === action.messageId)) {
        dev.messages.push({ messageId: action.messageId, mark: 'cloud', attachments: shown.attachments, large: shown.large });
      }
      openOp(dev, 'revoke', { targetKind: 'input', targetRequestId: shown.sourceRequestId, sourceKind: shown.sourceKind, messageId: action.messageId, mode: 'ifNotCommitted', then: 'return' });
      return true;
    }
    case 'resendInterrupted': {
      if (!inCloudCopy(dev) || blocksSending(dev) || dev.conn !== 'home' || dev.knownDeleted) return false;
      const shown = dev.copy!.inputs.find((i) => i.messageId === action.messageId && i.state === 'interrupted' && i.content);
      if (!shown) return false;
      if (queue.some((o) => o.targetRequestId === action.messageId || o.messageId === action.messageId)) return false;
      const messageId = nextId(dev, 'm');
      dev.lastMessageId = messageId;
      openOp(dev, 'resendInterrupted', {
        messageId,
        targetRequestId: action.messageId,
        attach: shown.attachments,
        large: shown.large,
      });
      if (shown.attachments && hasCopy(dev, action.messageId)) keepCopy(dev, messageId);
      return true;
    }
    case 'dropInterrupted': {
      if (!inCloudCopy(dev) || blocksSending(dev) || dev.conn !== 'home' || dev.knownDeleted) return false;
      const shown = dev.copy!.inputs.find((i) => i.messageId === action.messageId && i.state === 'interrupted');
      if (!shown) return false;
      if (queue.some((o) => o.targetRequestId === action.messageId || o.messageId === action.messageId)) return false;
      openOp(dev, 'dropInterrupted', { messageId: action.messageId });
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
        dev.otherCopy = null;
        dev.otherConversation = false;
        dev.messages = [];
        dev.held = [];
        dev.returned = [];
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
      if (!copy || !copy.writable || copy.detached || dev.knownDeleted || queue.length > 0 || localWorkOpen(dev) || dev.epoch === null || dev.unpaired) return false;
      if (copy.linked && !copyCurrent(dev)) return false;
      // Held inputs are handed to the cloud only after the server has confirmed receipt of every handover (§2.1.1).
      const rows = dev.held.filter((h) => h.state === 'held');
      if (!rows.every((h) => ready(h) && h.acknowledged) || unacknowledged(dev).length > 0) return false;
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
      // On the handover's live data line, receipt is confirmed to the server before an input is returned or dropped (§2.1.1).
      const row = dev.held.find((h) => h.state === 'held' && ready(h) && h.acknowledged);
      if (!row) return false;
      dev.held = dev.held.filter((h) => h !== row);
      dev.returned.push({ messageId: row.messageId, attachments: row.attachments, attachmentsComplete: ready(row), mayHaveRun: false });
      return true;
    }
    case 'sendReturned': {
      const row = dev.returned[0];
      if (row) {
        if (action.to !== 'local' && inCloudCopy(dev) && !blocksSending(dev) && dev.conn !== 'away') {
          dev.returned = dev.returned.slice(1);
          const messageId = nextId(dev, 'm');
          dev.lastMessageId = messageId;
          const attach = row.attachments && row.attachmentsComplete;
          dev.messages.push({ messageId, mark: 'sending', attachments: attach, large: false });
          const op = openOp(dev, 'followUp', { messageId, attach });
          if (attach) {
            op.beginRequestId = nextId(dev, 'u');
            keepCopy(dev, messageId);
          }
          return true;
        }
        const copy = dev.copy;
        if (
          action.to !== 'cloud' &&
          copy !== null &&
          copy.writable &&
          (!copy.linked || copyCurrent(dev)) &&
          !queue.some((o) => o.kind === 'toCloud' || o.kind === 'deleteConversation')
        ) {
          dev.returned = dev.returned.slice(1);
          const messageId = nextId(dev, 'm');
          dev.lastMessageId = messageId;
          const attach = row.attachments && row.attachmentsComplete;
          dev.messages.push({ messageId, mark: 'local', attachments: attach, large: false });
          dev.held.push({
            messageId,
            state: 'held',
            auto: true,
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
        if (action.to === undefined) return false;
      }

      if (action.to === 'cloud') {
        // Sending a saved-copy draft to the cloud always creates a brand-new cloud conversation under a fresh conversation id (§2.1.1).
        const cp = dev.copies.find((c) => c.returned.length > 0 && !spawnedOps(dev).some((o) => o.copyId === c.id));
        if (!cp || dev.conn !== 'home' || dev.unpaired || dev.epoch === null) return false;
        const draft = cp.returned[0];
        const attach = draft.attachments && draft.attachmentsComplete;
        cp.returned = cp.returned.slice(1);
        const conversationId = nextId(dev, 'conv');
        const messageId = nextId(dev, 'm');
        dev.lastMessageId = messageId;
        const op = openOp(dev, 'createTask', { conversationId, copyId: cp.id, messageId, attach });
        if (attach) {
          op.beginRequestId = nextId(dev, 'u');
          keepCopy(dev, messageId);
        }
        return true;
      }

      const cp = dev.copies.find((c) => c.returned.length > 0 && c.running === null);
      if (!cp || localWorkOpen(dev)) return false;
      const draft = cp.returned[0];
      cp.returned = cp.returned.slice(1);
      const messageId = nextId(dev, 'm');
      dev.lastMessageId = messageId;
      const attach = draft.attachments && draft.attachmentsComplete;
      cp.running = { messageId, attachments: attach, state: 'permit', finalized: false };
      return true;
    }
    case 'dropReturned': {
      if (dev.returned.length > 0) {
        dev.returned = dev.returned.slice(1);
        return true;
      }
      const cp = dev.copies.find((c) => c.returned.length > 0);
      if (!cp) return false;
      cp.returned = cp.returned.slice(1);
      return true;
    }
    case 'deleteCopy': {
      const idx = dev.copies.findIndex((c) => c.running === null && !spawnedOps(dev).some((o) => o.copyId === c.id));
      if (idx === -1) return false;
      dev.copies.splice(idx, 1);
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
    case 'dispatchHeld': {
      // Held messages run in the order they were sent: one still fetching its files holds back those after it.
      const row = dev.held.find((h) => h.state === 'held');
      if (
        !row ||
        !ready(row) ||
        !dev.copy?.writable ||
        localWorkOpen(dev) ||
        queue.some((o) => o.kind === 'toCloud' || o.kind === 'deleteConversation')
      ) {
        return false;
      }
      // The permit is written before anything runs.
      row.state = 'dispatching';
      return true;
    }
    case 'localStart': {
      const op = dev.ops.find((o) => !o.closed && o.kind === 'localRun' && o.state === 'permit');
      const row = dev.held.find((h) => h.state === 'dispatching' && !h.registered);
      const cp = op || row ? undefined : dev.copies.find((c) => c.running?.state === 'permit');
      const messageId = op?.messageId ?? row?.messageId ?? cp?.running?.messageId;
      if (!messageId) return false;
      if (op) op.state = 'running';
      else if (row) row.registered = true;
      else if (cp && cp.running) {
        cp.running = { ...cp.running, state: 'running' };
        if (!cp.ledger.includes(messageId)) cp.ledger = [...cp.ledger, messageId];
        dev.execs[messageId] = (dev.execs[messageId] ?? 0) + 1;
        return true;
      }
      dev.execs[messageId] = (dev.execs[messageId] ?? 0) + 1;
      // The run writes its message into the conversation when it registers.
      if (dev.copy && !dev.copy.ledger.includes(messageId)) dev.copy = { ...dev.copy, ledger: [...dev.copy.ledger, messageId] };
      return true;
    }
    case 'localClose': {
      // The executor saves the final state of the run and marks it as its own, before the record closes.
      const op = dev.ops.find((o) => !o.closed && o.kind === 'localRun' && o.state === 'running' && !o.finalized);
      const row = dev.held.find((h) => h.state === 'dispatching' && h.registered && !h.finalized);
      const cp = op || row ? undefined : dev.copies.find((c) => c.running?.state === 'running' && !c.running.finalized);
      if (op) op.finalized = true;
      else if (row) row.finalized = true;
      else if (cp && cp.running) cp.running = { ...cp.running, finalized: true };
      else return false;
      return true;
    }
    case 'localFinish': {
      const op = dev.ops.find((o) => !o.closed && o.kind === 'localRun' && o.state === 'running');
      const row = dev.held.find((h) => h.state === 'dispatching' && h.registered);
      const cp = op || row ? undefined : dev.copies.find((c) => c.running?.state === 'running');
      if (op) {
        op.finalized = true;
        op.closed = true;
      } else if (row) dev.held = dev.held.filter((h) => h !== row);
      else if (cp) cp.running = null;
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
      for (const cp of dev.copies) {
        if (!cp.running) continue;
        changed = true;
        if (cp.running.state === 'permit') {
          cp.returned = [{ messageId: cp.running.messageId, attachments: cp.running.attachments, attachmentsComplete: true, mayHaveRun: false }, ...cp.returned];
        }
        cp.running = null;
      }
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
  followList(dev, exists, now);
  // A conversation the server holds while the copy here is detached from it is listed as one of its own (§6.1).
  refreshOtherConversation(dev);
}

function saveStaleLinkedCopy(dev: Device, snapshot: Pick<Snapshot, 'ledger' | 'inputs'> | null): void {
  const source =
    dev.staleCopy ??
    (dev.copy && dev.copy.linked && !copyCurrent(dev) ? { copy: dev.copy, targetCopyId: null } : null);
  if (!source) return;
  dev.staleCopy = null;
  const copy = source.copy;
  const missingLedger =
    snapshot === null ? [...copy.ledger] : copy.ledger.filter((m) => !snapshot.ledger.includes(m));
  const drafts: Returned[] = [];
  for (const i of copy.inputs) {
    if (!i.content || i.state === 'withdrawn' || (i.state === 'handed' && i.received) || copy.ledger.includes(i.messageId)) continue;
    const stillOnServer =
      snapshot !== null &&
      (snapshot.ledger.includes(i.messageId) ||
        snapshot.inputs.some((x) => x.messageId === i.messageId && x.state !== 'withdrawn'));
    if (stillOnServer) continue;
    const hasLocal = i.mine || hasCopy(dev, i.messageId) || dev.messages.some((m) => m.messageId === i.messageId);
    const complete = !i.attachments || hasCopy(dev, i.messageId) || (hasLocal && !dev.movedOriginals.includes(i.messageId));
    if (i.attachments && !complete && !dev.cutOff.includes(i.messageId)) dev.cutOff.push(i.messageId);
    drafts.push({ messageId: i.messageId, attachments: i.attachments, attachmentsComplete: complete, mayHaveRun: true });
  }
  for (const s of copy.sent) {
    if (copy.ledger.includes(s.messageId) || drafts.some((d) => d.messageId === s.messageId)) continue;
    const stillOnServer =
      snapshot !== null &&
      (snapshot.ledger.includes(s.messageId) ||
        snapshot.inputs.some((x) => x.messageId === s.messageId && x.state !== 'withdrawn'));
    if (stillOnServer) continue;
    const att = hasCopy(dev, s.messageId) || dev.messages.some((m) => m.messageId === s.messageId && m.attachments);
    const hasLocal = hasCopy(dev, s.messageId) || dev.messages.some((m) => m.messageId === s.messageId) || dev.wrote.includes(s.messageId);
    const complete = !att || hasCopy(dev, s.messageId) || (hasLocal && !dev.movedOriginals.includes(s.messageId));
    if (att && !complete && !dev.cutOff.includes(s.messageId)) dev.cutOff.push(s.messageId);
    drafts.push({ messageId: s.messageId, attachments: att, attachmentsComplete: complete, mayHaveRun: true });
  }
  if (missingLedger.length > 0 || drafts.length > 0) {
    const target = source.targetCopyId !== null ? dev.copies.find((c) => c.id === source.targetCopyId) : undefined;
    if (target) {
      for (const m of missingLedger) {
        if (!target.ledger.includes(m)) target.ledger.push(m);
      }
      for (const d of drafts) {
        if (!target.ledger.includes(d.messageId) && !target.returned.some((r) => r.messageId === d.messageId)) {
          target.returned.push(d);
        }
      }
    } else {
      saveToCopy(dev, [...missingLedger], drafts, null, false);
    }
  }
}

function followList(dev: Device, exists: boolean, now: Now): void {
  // While records are open, their answers decide what becomes of the conversation here.
  if (queueOps(dev).length > 0) return;
  const copy = dev.copy;
  if (!exists || now.deleted) {
    if (dev.staleCopy !== null || (copy && copy.linked && !copyCurrent(dev))) {
      saveStaleLinkedCopy(dev, null);
      if (copy && !copy.writable) dev.copy = null;
    }
    dev.retainedWritable = null;
    if (now.deleted) {
      dropCopyOfDeleted(dev);
    } else {
      if (dev.copy?.linked) dev.copy = null;
      if (dev.copy === null && dev.held.length === 0 && dev.returned.length === 0) {
        dev.messages = [];
      }
    }
    return;
  }
  if (
    dev.retainedWritable !== null &&
    dev.epoch === dev.retainedWritable.epoch &&
    dev.pairing === dev.retainedWritable.pairing
  ) {
    const rw = dev.retainedWritable;
    const serverNewer =
      now.writer !== 'caller' ||
      now.locationRevision !== rw.locationRevision ||
      (rw.version !== null && now.contentRevision > rw.version.contentRevision && now.writer !== 'caller');
    if (!serverNewer && dev.copy === null) {
      dev.copy = {
        linked: true,
        detached: false,
        epoch: dev.epoch,
        pairing: dev.pairing,
        writable: true,
        version: rw.version ?? { seq: now.seq, contentRevision: now.contentRevision },
        locationRevision: rw.locationRevision,
        ledger: [...rw.ledger],
        inputs: [],
        run: null,
        goal: rw.goal,
        paused: now.paused,
        installedPackage: null,
        mirrorSent: false,
        sent: [],
      };
      for (const h of rw.held) {
        if (!dev.held.some((x) => x.messageId === h.messageId)) {
          dev.held.push({ ...h });
        }
      }
    }
    dev.retainedWritable = null;
  }
  const currentCopy = dev.copy;
  if (
    currentCopy &&
    currentCopy.linked &&
    !currentCopy.writable &&
    dev.staleCopy !== null &&
    copyCurrent(dev) &&
    currentCopy.version !== null &&
    currentCopy.version.seq === now.seq &&
    currentCopy.version.contentRevision === now.contentRevision
  ) {
    saveStaleLinkedCopy(dev, {
      ledger: currentCopy.ledger,
      inputs: currentCopy.inputs,
    });
  }
  if (!currentCopy || !currentCopy.linked || !currentCopy.writable) return;
  if (now.writer === 'caller') {
    dev.copy = { ...currentCopy, epoch: dev.epoch, pairing: dev.pairing, paused: now.paused };
  } else if (now.writer === 'none') {
    dev.copy = { ...currentCopy, linked: false };
  } else {
    // Another side now writes the cloud conversation; save any unsent local writable work before reading the server snapshot.
    if (currentCopy.ledger.length > 0 || dev.held.length > 0 || currentCopy.goal) {
      const drafts: Returned[] = dev.held.map((h) => ({
        messageId: h.messageId,
        attachments: h.attachments,
        attachmentsComplete: ready(h) || hasCopy(dev, h.messageId),
        mayHaveRun: false,
      }));
      saveToCopy(dev, [...currentCopy.ledger], drafts, null, currentCopy.goal);
      dev.held = [];
    }
    dev.copy = { ...currentCopy, writable: false, epoch: dev.epoch, pairing: dev.pairing, paused: now.paused };
  }
}

export function wantsRead(dev: Device): boolean {
  if (dev.conn !== 'home' || dev.unpaired || dev.knownDeleted || !dev.listed || !dev.listed.exists) return false;
  if (queueOps(dev).length > 0 || localWorkOpen(dev)) return false;
  const copy = dev.copy;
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
    if (answer.code === 'deleted' && !queued) {
      if (dev.staleCopy !== null || (dev.copy && dev.copy.linked && !copyCurrent(dev))) {
        saveStaleLinkedCopy(dev, null);
        if (dev.copy && !dev.copy.writable) dev.copy = null;
      }
      dropCopyOfDeleted(dev);
    }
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
  if (!forOther) {
    saveStaleLinkedCopy(dev, snapshot);
    // Keep local writable content when the server snapshot's contentRevision is not newer than this computer's writable version (§2.1.1).
    if (
      dev.copy !== null &&
      dev.copy.linked &&
      dev.copy.writable &&
      copyCurrent(dev) &&
      now.writer === 'caller' &&
      now.locationRevision === dev.copy.locationRevision &&
      (dev.copy.version === null || snapshot.version.contentRevision <= dev.copy.version.contentRevision)
    ) {
      return;
    }
  }
  const built: Copy = {
    linked: true,
    detached: false,
    epoch: dev.epoch,
    pairing: dev.pairing,
    writable: !forOther && now.writer === 'caller',
    version: snapshot.version,
    locationRevision: now.locationRevision,
    ledger: [...snapshot.ledger],
    inputs: snapshot.inputs,
    run: snapshot.run,
    goal: snapshot.goal,
    paused: now.paused,
    installedPackage: forOther ? null : (dev.copy?.installedPackage ?? null),
    mirrorSent: false,
    // A message the server accepted after the version read is not in it yet.
    sent: forOther ? [] : (dev.copy?.sent ?? []).filter((e) => e.at > snapshot.version.seq),
  };
  if (forOther) dev.otherCopy = built;
  else dev.copy = built;
  // Inputs handed to this computer whose answer never arrived are taken from the snapshot; those whose in-flight receipt arrived while away are restored from `retainedHanded`.
  if (!forOther && built.writable) {
    for (const i of snapshot.inputs) {
      if (i.state === 'handed' && i.holder === dev.id && !i.received && i.content && i.handoff !== null) {
        hold(dev, [{ messageId: i.messageId, attachments: i.attachments, skipped: false }], i.handoff, false);
      } else if (i.state === 'handed' && i.holder === dev.id && i.received && i.handoff !== null) {
        const rh = dev.retainedHanded.find(
          (h) =>
            h.handoff === i.handoff &&
            h.messageId === i.messageId &&
            h.line !== null &&
            h.line.epoch === dev.epoch &&
            h.line.pairing === dev.pairing,
        );
        if (
          rh &&
          !built.ledger.includes(i.messageId) &&
          !dev.held.some((h) => h.messageId === i.messageId) &&
          !dev.returned.some((r) => r.messageId === i.messageId)
        ) {
          const key = tookKey(i.handoff, i.messageId);
          if (!dev.took.includes(key)) dev.took.push(key);
          dev.held.push({ ...rh, state: 'held', auto: false, acknowledged: true });
        }
        dev.retainedHanded = dev.retainedHanded.filter((h) => !(h.handoff === i.handoff && h.messageId === i.messageId));
      }
    }
  }
  // An attachment copy stays until its message is in the server's message file, confirmed withdrawn, or returned or deleted by the user (§2.1.1).
  dev.attachmentCopies = dev.attachmentCopies.filter(({ messageId }) => {
    if (dev.ops.some((o) => !o.closed && o.messageId === messageId)) return true;
    if (snapshot.ledger.includes(messageId)) return false;
    if (snapshot.inputs.some((i) => i.messageId === messageId && i.state === 'withdrawn')) return false;
    return true;
  });
}

/** The server gave this computer the conversation, with the inputs handed to it and not received yet (design §3.5, Q8). */
export function takeReclaimed(dev: Device, now: Now, handed: HandedInput[]): string | null {
  for (const h of handed) {
    if (!h.content) return `reclaim handed ${h.messageId} without its body`;
  }
  dev.retainedWritable = null;
  dev.staleCopy = null;
  const finished = (dev.copy?.inputs ?? [])
    .filter((i) => (i.state === 'started' || i.state === 'interrupted' || i.state === 'done') && !handed.some((h) => h.messageId === i.messageId))
    .map((i) => (i.state === 'started' ? { ...i, state: 'interrupted' as const } : i));
  dev.copy = {
    ...dev.copy!,
    writable: true,
    epoch: dev.epoch,
    pairing: dev.pairing,
    version: { seq: now.seq, contentRevision: now.contentRevision },
    locationRevision: now.locationRevision,
    installedPackage: null,
    run: null,
    goal: false,
    paused: now.paused,
    // What it shows beside the message file: interrupted runs outside the ledger, and inputs it still has to confirm.
    inputs: [
      ...finished,
      ...handed.map((h, n) => ({
        messageId: h.messageId,
        state: 'handed' as const,
        position: finished.length + n,
        mine: false,
        sourceKind: null,
        sourceRequestId: null,
        holder: dev.id,
        handoff: h.handoff,
        received: false,
        content: h.content,
        attachments: h.attachments,
        large: false,
        waits: false,
      })),
    ],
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
    else if (i.state === 'started' || i.state === 'interrupted' || i.state === 'done') label = 'interrupted';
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
  const showCopy = dev.copy?.linked && (!dev.copy.writable || dev.unpaired) && (dev.conn === 'away' || dev.unpaired) ? null : dev.copy;
  const shown = shownFromCopy(showCopy);
  const has = (id: string): boolean => shown.some((s) => s.messageId === id);
  for (const m of dev.messages) {
    if (has(m.messageId)) continue;
    if (m.mark === 'sending') shown.push({ messageId: m.messageId, label: 'sending' });
    else if (m.mark !== 'cloud') shown.push({ messageId: m.messageId, label: m.mark });
    else if (dev.ops.some((o) => !o.closed && o.conversationId === 'this' && o.messageId === m.messageId)) shown.push({ messageId: m.messageId, label: 'message' });
  }
  const waiting = [...dev.held.map((h) => h.messageId), ...dev.ops.filter((o) => !o.closed && o.conversationId === 'this').flatMap(packed)];
  for (const id of waiting) if (!has(id)) shown.push({ messageId: id, label: 'waiting' });
  return shown;
}

/** What the beside-listed cloud conversation (`{title}（云端）`) shows, from the snapshot this computer last read. */
export function otherShownMessages(dev: Device): Array<{ messageId: string; label: ShownLabel }> {
  if (!dev.otherConversation || dev.conn === 'away' || dev.unpaired) return [];
  return shownFromCopy(dev.otherCopy);
}

/**
 * Whether the sidebar lists the conversation or a saved local copy: a copy linked to a connected cloud
 * conversation or a beside-listed cloud conversation, a saved local copy (including a goal-only copy), or any local conversation showing a message.
 */
export function inSidebar(dev: Device): boolean {
  if (dev.copies.some((cp) => cp.ledger.length > 0 || cp.returned.length > 0 || cp.running !== null || cp.goalPaused)) return true;
  if (!(dev.conn === 'away' || dev.unpaired) && (dev.copy?.linked || dev.otherConversation)) return true;
  if (!dev.unpaired && dev.copy?.writable && dev.copy.goal) return true;
  return shownMessages(dev).length > 0;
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
      !dev.ops.some((o) => !o.closed && o.kind === 'toDevice' && o.state === 'concluded' && o.handoff === h.handoff),
  );
  if (heldPending.length === 0) return null;
  const handoff = heldPending[0].handoff!;
  return ackRequest(dev, handoff, heldPending.filter((h) => h.handoff === handoff).map((h) => h.messageId));
}
