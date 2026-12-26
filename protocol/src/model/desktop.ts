import { hasPermit } from './server.ts';
import type {
  Action,
  Answer,
  ConversationSlot,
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

export function emptySlot(): ConversationSlot {
  return {
    copy: null,
    otherCopy: null,
    otherConversation: false,
    held: [],
    returned: [],
    messages: [],
    reading: null,
    listed: null,
    newest: null,
    knownDeleted: false,
    erased: false,
    erasedOn: null,
    away: [],
    own: [],
    seenOrder: [],
    execs: {},
    consented: {},
  };
}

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
    consumedDrafts: [],
    copy: null,
    extra: {},
    seenOrder: [],
    otherCopy: null,
    reading: null,
    listed: null,
    newest: null,
    knownDeleted: false,
    folderMissing: false,
    attachmentCopies: [],
    localOriginals: [],
    movedOriginals: [],
    took: [],
    restoredHere: [],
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
    goalMine: false,
    paused: false,
    installedPackage: null,
    mirrorSent: false,
    sent: [],
  };
}

const deviceSlotState = new WeakMap<Device, { activeConvId: string; savedMainSlot: ConversationSlot | null }>();

function activeConvOf(dev: Device): string {
  return deviceSlotState.get(dev)?.activeConvId ?? 'this';
}

function savedMainSlotOf(dev: Device): ConversationSlot | null {
  return deviceSlotState.get(dev)?.savedMainSlot ?? null;
}

function slotFromDevice(dev: Device): ConversationSlot {
  return {
    copy: dev.copy,
    otherCopy: dev.otherCopy,
    otherConversation: dev.otherConversation,
    held: dev.held,
    returned: dev.returned,
    messages: dev.messages,
    reading: dev.reading,
    listed: dev.listed,
    newest: dev.newest,
    knownDeleted: dev.knownDeleted,
    erased: dev.erased,
    erasedOn: dev.erasedOn,
    away: dev.away,
    own: dev.own,
    seenOrder: dev.seenOrder,
    execs: dev.execs,
    consented: dev.consented,
  };
}

function applySlotToDevice(dev: Device, slot: ConversationSlot): void {
  dev.copy = slot.copy;
  dev.otherCopy = slot.otherCopy;
  dev.otherConversation = slot.otherConversation;
  dev.held = slot.held;
  dev.returned = slot.returned;
  dev.messages = slot.messages;
  dev.reading = slot.reading;
  dev.listed = slot.listed;
  dev.newest = slot.newest;
  dev.knownDeleted = slot.knownDeleted;
  dev.erased = slot.erased;
  dev.erasedOn = slot.erasedOn;
  dev.away = slot.away;
  dev.own = slot.own;
  dev.seenOrder = slot.seenOrder;
  dev.execs = slot.execs;
  dev.consented = slot.consented;
}

function isSlotEmpty(slot: ConversationSlot): boolean {
  return (
    slot.copy === null &&
    slot.otherCopy === null &&
    !slot.otherConversation &&
    slot.held.length === 0 &&
    slot.returned.length === 0 &&
    slot.messages.length === 0 &&
    slot.reading === null &&
    slot.listed === null &&
    slot.newest === null &&
    !slot.knownDeleted &&
    !slot.erased &&
    slot.erasedOn === null &&
    slot.away.length === 0 &&
    slot.own.length === 0 &&
    slot.seenOrder.length === 0 &&
    Object.keys(slot.execs).length === 0 &&
    Object.keys(slot.consented).length === 0
  );
}

export function withConversationSlot<R>(dev: Device, convId: string, fn: () => R): R {
  const curActive = activeConvOf(dev);
  if (convId === curActive) return fn();
  let st = deviceSlotState.get(dev);
  if (!st) {
    st = { activeConvId: 'this', savedMainSlot: null };
    deviceSlotState.set(dev, st);
  }
  const prevConvId = st.activeConvId;
  const prevSlot = slotFromDevice(dev);
  if (prevConvId === 'this') {
    st.savedMainSlot = prevSlot;
  } else {
    dev.extra[prevConvId] = prevSlot;
  }
  const targetSlot = convId === 'this' ? (st.savedMainSlot ?? emptySlot()) : (dev.extra[convId] ?? emptySlot());
  applySlotToDevice(dev, targetSlot);
  if (convId === 'this') st.savedMainSlot = null;
  st.activeConvId = convId;
  try {
    return fn();
  } finally {
    const updated = slotFromDevice(dev);
    if (convId === 'this') {
      st.savedMainSlot = updated;
    } else if (isSlotEmpty(updated) && !dev.ops.some((o) => !o.closed && o.conversationId === convId && o.copyId === null)) {
      delete dev.extra[convId];
    } else {
      dev.extra[convId] = updated;
    }
    const restoreSlot = prevConvId === 'this' ? st.savedMainSlot! : (dev.extra[prevConvId] ?? emptySlot());
    applySlotToDevice(dev, restoreSlot);
    if (prevConvId === 'this') st.savedMainSlot = null;
    st.activeConvId = prevConvId;
    if (st.activeConvId === 'this' && st.savedMainSlot === null) deviceSlotState.delete(dev);
  }
}

export function extraConversationIds(dev: Device): string[] {
  const ids = new Set<string>(Object.keys(dev.extra));
  for (const o of dev.ops) {
    if (!o.closed && o.conversationId !== 'this' && !dev.copies.some((cp) => cp.id === o.conversationId)) {
      ids.add(o.conversationId);
    }
  }
  return [...ids].sort();
}

function withConv<T extends Request>(convId: string, req: T): T {
  if (convId === 'this' || req.kind === 'backupSaved') return req;
  return { ...req, conversationId: convId };
}

function noteSeen(dev: Device, ...ids: Array<string | null | undefined>): void {
  for (const id of ids) {
    if (id && !dev.seenOrder.includes(id)) dev.seenOrder.push(id);
  }
}

function sortDraftsByOrder(drafts: Returned[], order: string[]): Returned[] {
  if (drafts.length < 2 || order.length === 0) return drafts;
  const indexed = drafts.map((d, idx) => ({ d, idx, pos: order.indexOf(d.messageId) }));
  indexed.sort((a, b) => {
    if (a.pos !== -1 && b.pos !== -1) return a.pos - b.pos;
    if (a.pos !== -1) return -1;
    if (b.pos !== -1) return 1;
    return a.idx - b.idx;
  });
  return indexed.map((x) => x.d);
}

export function nextId(dev: Device, prefix: string): string {
  dev.counter += 1;
  return `${dev.id}${prefix}${dev.counter}`;
}

/** Whether the server confirmed what the copy shows on the data line and under the pairing this computer is on. */
export function copyCurrent(dev: Device, convId = activeConvOf(dev)): boolean {
  const copy = convId === activeConvOf(dev) ? dev.copy : (dev.extra[convId]?.copy ?? null);
  return copy !== null && !copy.staleAfterLineChange && copy.epoch === dev.epoch && copy.pairing === dev.pairing && !dev.unpaired;
}

export function otherCurrent(dev: Device, convId = activeConvOf(dev)): boolean {
  const other = convId === activeConvOf(dev) ? dev.otherCopy : (dev.extra[convId]?.otherCopy ?? null);
  return other !== null && !other.staleAfterLineChange && other.epoch === dev.epoch && other.pairing === dev.pairing && !dev.unpaired;
}

function openOp(dev: Device, kind: OpKind, part: Partial<Op>): Op {
  // An action on a cloud copy belongs to the data line and the pairing the copy was confirmed on.
  const conversationId = part.conversationId ?? activeConvOf(dev);
  const slotCopy = conversationId === activeConvOf(dev) ? dev.copy : (dev.extra[conversationId]?.copy ?? null);
  const linked = slotCopy !== null && slotCopy.linked && !dev.copies.some((cp) => cp.id === conversationId);
  const epoch = linked ? (slotCopy!.epoch ?? 0) : (dev.epoch ?? 0);
  const op: Op = {
    id: nextId(dev, 'o'),
    kind,
    conversationId,
    copyId: null,
    epoch,
    pairing: linked ? slotCopy!.pairing : dev.pairing,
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
  if (conversationId === activeConvOf(dev)) dev.reading = null;
  else if (dev.extra[conversationId]) dev.extra[conversationId].reading = null;
  return op;
}

export function openOps(dev: Device): Op[] {
  return dev.ops.filter((o) => !o.closed);
}

const APART: ReadonlySet<OpKind> = new Set(['releaseUpload', 'restoreFiles', 'localRun', 'backupSaved']);

/** The records of a conversation slot, in the order the user made them. Uploads, files put back, backups and local runs are objects of their own. */
export function queueOps(dev: Device, convId = activeConvOf(dev)): Op[] {
  return dev.ops.filter((o) => !o.closed && o.conversationId === convId && !APART.has(o.kind));
}

export function allQueueOps(dev: Device): Op[] {
  return dev.ops.filter((o) => !o.closed && !APART.has(o.kind));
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
export function headOp(dev: Device, convId = activeConvOf(dev)): Op | null {
  const queue = queueOps(dev, convId);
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
    // A message this computer already ran, runs or took back in this conversation is not held a second time; it is confirmed all the same.
    if (
      dev.copy?.ledger.includes(g.messageId) ||
      dev.returned.some((r) => r.messageId === g.messageId) ||
      dev.held.some((h) => h.messageId === g.messageId && h.state !== 'held')
    ) {
      continue;
    }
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
      ...(g.wasInterrupted ? { wasInterrupted: true } : {}),
    });
  }
}

function ready(row: Held): boolean {
  return !row.attachments || row.files;
}

/** The next request that acknowledges inputs of one handover: their attachment files first, then the receipt. */
function ackRequest(dev: Device, handoff: string, ids: string[]): Request {
  const curConv = activeConvOf(dev);
  const missing = dev.held.find((h) => h.handoff === handoff && ids.includes(h.messageId) && !ready(h));
  if (missing) return withConv(curConv, { kind: 'attachmentsGet', handoff, messageId: missing.messageId });
  const missingCopyDraft = ids.find((id) =>
    dev.copies.some(
      (cp) =>
        cp.returned.some((r) => r.messageId === id && r.attachments && !r.attachmentsComplete) ||
        (Boolean(cp.consumedOrigins?.includes(id)) && cp.returned.some((r) => r.attachments && !r.attachmentsComplete)),
    ),
  );
  if (missingCopyDraft) return withConv(curConv, { kind: 'attachmentsGet', handoff, messageId: missingCopyDraft });
  return withConv(curConv, { kind: 'inputsReceived', handoff, messageIds: ids });
}

/** The attachment files of an input are in this computer's own folder. Returns a program error, or null. */
export function takeFiles(dev: Device, handoff: string, messageId: string, found: boolean): string | null {
  const rows = dev.held.filter((h) => h.handoff === handoff && h.messageId === messageId && !h.files);
  const copyDrafts = dev.copies.flatMap((cp) =>
    cp.returned.filter(
      (r) =>
        r.attachments &&
        !r.attachmentsComplete &&
        (r.messageId === messageId || Boolean(cp.consumedOrigins?.includes(messageId))),
    ),
  );
  if (rows.length === 0 && copyDrafts.length === 0) return null;
  if (!found) return `the attachments of ${messageId} handed to ${dev.id} are gone before they were fetched`;
  for (const h of rows) h.files = true;
  if (!hasCopy(dev, messageId)) keepCopy(dev, messageId);
  if (copyDrafts.length > 0) {
    for (const r of copyDrafts) {
      r.attachmentsComplete = true;
      if (!hasCopy(dev, r.messageId)) keepCopy(dev, r.messageId);
      dev.cutOff = dev.cutOff.filter((m) => m !== r.messageId);
    }
    if (!hasCopy(dev, messageId)) keepCopy(dev, messageId);
    if (!dev.copies.some((cp) => cp.returned.some((r) => r.messageId === messageId && r.attachments && !r.attachmentsComplete))) {
      dev.cutOff = dev.cutOff.filter((m) => m !== messageId);
    }
  }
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
    if (dev.otherCopy !== null && !otherCurrent(dev)) {
      reconcileReadOnlyCopy(dev, dev.otherCopy, copy?.linked && copyCurrent(dev) ? { ledger: copy.ledger, inputs: copy.inputs } : null);
      dev.otherCopy = null;
    } else if (copy?.linked && copyCurrent(dev) && dev.otherCopy !== null) {
      if (copy.version !== null) {
        reconcileReadOnlyCopy(dev, dev.otherCopy, { ledger: copy.ledger, inputs: copy.inputs });
        dev.otherCopy = null;
      }
    }
    return;
  }
  if (dev.listed === null) return;
  const { exists, now } = dev.listed;
  dev.otherConversation = exists && !now.deleted && now.writer !== 'caller';
  if (!dev.otherConversation) {
    if (dev.otherCopy !== null && (!otherCurrent(dev) || !exists || now.deleted)) {
      if (!otherCurrent(dev)) reconcileReadOnlyCopy(dev, dev.otherCopy, null);
    }
    dev.otherCopy = null;
  }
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
    (cp) =>
      cp.ledger.includes(messageId) ||
      cp.returned.some((r) => r.messageId === messageId) ||
      cp.running?.messageId === messageId,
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

function restoreSavedCopyHandoffDrafts(dev: Device, cp: SavedCopy | undefined, op: Op, markMayHaveRun: boolean): Returned[] {
  const srcDrafts: Returned[] =
    op.savedDrafts !== undefined
      ? op.savedDrafts.map((r) => ({ ...r }))
      : (op.pkg?.rows ?? []).map((row) => ({
          messageId: row.messageId,
          attachments: row.attachments,
          attachmentsComplete: ready(row) || hasLocalAttachment(dev, row.messageId),
          mayHaveRun: false,
        }));
  const restored: Returned[] = [];
  for (const r of srcDrafts) {
    const complete = !r.attachments || (r.attachmentsComplete && hasLocalAttachment(dev, r.messageId));
    if (r.attachments && !complete && !dev.cutOff.includes(r.messageId)) dev.cutOff.push(r.messageId);
    const mayRun = markMayHaveRun ? true : r.mayHaveRun;
    const sourceConv = markMayHaveRun
      ? op.conversationId
      : r.sourceConversationId;
    restored.push({
      messageId: r.messageId,
      attachments: r.attachments,
      attachmentsComplete: complete,
      mayHaveRun: mayRun,
      ...(mayRun && sourceConv !== undefined && sourceConv !== 'this' ? { sourceConversationId: sourceConv } : {}),
    });
  }
  if (cp) {
    const existingIds = new Set(cp.returned.map((x) => x.messageId));
    cp.returned = [...restored.filter((x) => !existingIds.has(x.messageId)), ...cp.returned];
  }
  return restored;
}

/**
 * Saves unfinished work of each conversation immediately as an independent local copy when a data-line or pairing
 * change is observed, closes every pending operation record without sending requests, and leaves read-only cloud
 * copies in place until their first replacement step compares and saves them (§2.1.1).
 */
export function onLineChange(dev: Device): void {
  // Handle in-progress handovers of saved local copies first.
  for (const so of allQueueOps(dev)) {
    const cp = dev.copies.find((c) => c.id === (so.copyId ?? so.conversationId));
    const isSavedCopyOp = cp !== undefined || so.copyId !== null;
    if (!isSavedCopyOp) continue;
    if (so.kind === 'toCloud' && so.resolved === null) {
      if (so.pkg !== null || so.savedDrafts !== undefined) {
        const restored = restoreSavedCopyHandoffDrafts(dev, cp, so, so.asked);
        if (!cp && (restored.length > 0 || (so.pkg?.ledger.length ?? 0) > 0 || Boolean(so.pkg?.goal))) {
          saveToCopy(dev, [...(so.pkg?.ledger ?? [])], restored, null, Boolean(so.pkg?.goal));
        }
      }
    } else if (
      so.kind === 'revoke' &&
      so.targetKind === 'toCloud' &&
      so.resolved === 'deleteCopyHandoff' &&
      !(so.conclusion?.answer.type === 'ok' && so.conclusion.answer.outcome.target !== 'accepted')
    ) {
      const restored = restoreSavedCopyHandoffDrafts(dev, cp, so, true);
      if (!cp && (restored.length > 0 || (so.pkg?.ledger.length ?? 0) > 0 || Boolean(so.pkg?.goal))) {
        saveToCopy(dev, [...(so.pkg?.ledger ?? [])], restored, null, Boolean(so.pkg?.goal));
      }
    }
    so.closed = true;
    so.conclusion = null;
  }

  if (dev.unpaired) dev.consumedDrafts = [];

  const slotIds = ['this', ...Object.keys(dev.extra).sort()];
  for (const convId of slotIds) {
    withConversationSlot(dev, convId, () => onLineChangeSlot(dev, convId));
  }
  pruneAttachmentCopies(dev);
}

function onLineChangeSlot(dev: Device, convId: string): void {
  dev.execs = {};
  dev.consented = {};
  dev.knownDeleted = false;
  dev.listed = null;
  dev.reading = null;
  dev.newest = null;
  dev.erased = false;
  if (dev.otherCopy !== null) {
    const losingOtherPairing = dev.unpaired || dev.otherCopy.pairing !== dev.pairing;
    if (losingOtherPairing) {
      reconcileReadOnlyCopy(dev, dev.otherCopy, null);
      dev.otherCopy = null;
      dev.otherConversation = false;
    } else {
      dev.otherCopy = { ...dev.otherCopy, staleAfterLineChange: true };
    }
  }

  const qOps = queueOps(dev, convId);
  const openLocalRuns = dev.ops.filter((o) => !o.closed && o.conversationId === convId && o.kind === 'localRun');

  if (qOps.length === 0 && openLocalRuns.length === 0 && dev.copy !== null && !dev.copy.linked && !dev.held.some((h) => h.handoff !== null)) {
    if (dev.copy.mirrorSent) dev.copy = { ...dev.copy, mirrorSent: false };
    if (dev.copy.detached && dev.unpaired) {
      dev.otherConversation = false;
    }
    return;
  }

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
      if (!o.closed && o.conversationId === convId && (o.kind === 'localRun' || qOps.includes(o))) {
        o.closed = true;
        o.conclusion = null;
      }
    }
    dev.copy = null;
    dev.otherCopy = null;
    dev.otherConversation = false;
    dev.reading = null;
    dev.messages = [];
    dev.held = [];
    dev.returned = [];
    for (const m of [...dev.wrote, ...dev.own]) {
      if (!inSavedCopy(dev, m) && !isHeldInAnySlot(dev, m) && !dev.gone.includes(m)) dev.gone.push(m);
    }
    return;
  }

  const losingPairing =
    dev.unpaired || (dev.copy !== null && dev.copy.linked && dev.copy.pairing !== dev.pairing);
  const hasUnfinishedMessages = dev.messages.some(
    (m) => m.mark === 'sending' || m.mark === 'unknown' || m.mark === 'notRun' || m.mark === 'local',
  );
  const ownActiveGoal = Boolean(dev.copy?.goal && (dev.copy.writable || dev.copy.goalMine));
  if (
    losingPairing &&
    dev.copy !== null &&
    dev.copy.linked &&
    !dev.copy.writable &&
    qOps.length === 0 &&
    dev.held.length === 0 &&
    dev.returned.length === 0 &&
    openLocalRuns.length === 0 &&
    !hasUnfinishedMessages &&
    !ownActiveGoal
  ) {
    for (const m of dev.messages) {
      const snapInput = dev.copy.inputs.find((i) => i.messageId === m.messageId);
      if (m.mark === 'elsewhere' || (snapInput?.state === 'handed' && snapInput.received)) {
        if (!dev.away.includes(m.messageId)) dev.away.push(m.messageId);
      } else if (snapInput?.state === 'withdrawn') {
        if (!dev.gone.includes(m.messageId)) dev.gone.push(m.messageId);
      }
    }
    reconcileReadOnlyCopy(dev, dev.copy, null);
    dev.copy = null;
    dev.reading = null;
    dev.messages = [];
    return;
  }
  const losingPairingCopy =
    dev.copy !== null &&
    dev.copy.linked &&
    losingPairing &&
    (dev.copy.ledger.length > 0 ||
      dev.copy.sent.length > 0 ||
      dev.copy.inputs.some((i) => i.content && i.state !== 'withdrawn' && !(i.state === 'handed' && i.received)));
  const hasUnfinishedCopy =
    dev.copy !== null &&
    (dev.copy.writable || dev.copy.mirrorSent || ownActiveGoal || losingPairingCopy);

  const hasUnfinished =
    qOps.length > 0 ||
    dev.held.length > 0 ||
    dev.returned.length > 0 ||
    openLocalRuns.length > 0 ||
    hasUnfinishedMessages ||
    hasUnfinishedCopy;

  if (!hasUnfinished) {
    if (dev.copy !== null && dev.copy.linked) {
      dev.copy = { ...dev.copy, staleAfterLineChange: true };
    }
    dev.reading = null;
    return;
  }

  let running: SavedCopy['running'] = null;
  const permitRunMessages: string[] = [];
  for (const lr of openLocalRuns) {
    if (lr.state === 'running' && lr.messageId !== null) {
      const att = dev.messages.find((m) => m.messageId === lr.messageId)?.attachments ?? hasLocalAttachment(dev, lr.messageId);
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
      (snapInput !== undefined && snapInput.state !== 'done') ||
      Boolean(isReadOnlyCloudCopy && !losingPairing && dev.copy?.sent.some((s) => s.messageId === m.messageId));
    if (m.mark === 'cloud' && !isPendingDraft && !notInCloudLedger) {
      pushLedger(m.messageId);
    }
  }
  for (const o of qOps) {
    if (o.kind === 'toCloud' && o.pkg !== null) {
      for (const id of o.pkg.ledger) pushLedger(id);
    }
    if (o.kind === 'toDevice' && o.content !== null) {
      const savedMove = o.conclusion?.answer.type === 'ok' ? o.conclusion.answer.outcome.move : null;
      if (savedMove === null || savedMove === 'completed') {
        syncAuthoritativeOrder(dev, [
          ...o.content.ledger,
          ...o.content.manifest.map((g) => g.messageId),
          ...[...o.content.inputs].sort((a, b) => a.position - b.position).map((i) => i.messageId),
        ]);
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

  const rawDrafts: Returned[] = [];
  const pushDraft = (
    messageId: string,
    attachments: boolean,
    attachmentsComplete: boolean,
    mayHaveRun: boolean,
    sourceConv?: string,
  ): void => {
    if (ledger.includes(messageId) || running?.messageId === messageId) return;
    const effectiveSource = sourceConv ?? (convId !== 'this' ? convId : undefined);
    const existing = rawDrafts.find((d) => d.messageId === messageId);
    if (existing) {
      existing.attachments = existing.attachments || attachments;
      existing.attachmentsComplete = existing.attachmentsComplete || attachmentsComplete;
      existing.mayHaveRun = existing.mayHaveRun || mayHaveRun;
      if (existing.mayHaveRun && effectiveSource !== undefined && effectiveSource !== 'this') {
        existing.sourceConversationId = effectiveSource;
      }
      return;
    }
    rawDrafts.push({
      messageId,
      attachments,
      attachmentsComplete,
      mayHaveRun,
      ...(mayHaveRun && effectiveSource !== undefined && effectiveSource !== 'this'
        ? { sourceConversationId: effectiveSource }
        : {}),
    });
  };
  const localAttachInfo = (messageId: string, knownAttach?: boolean): { att: boolean; complete: boolean } => {
    const msg = dev.messages.find((m) => m.messageId === messageId);
    const att = knownAttach ?? msg?.attachments ?? hasLocalAttachment(dev, messageId);
    const complete = !att || hasLocalAttachment(dev, messageId);
    return { att, complete };
  };

  for (const r of dev.returned) {
    pushDraft(r.messageId, r.attachments, r.attachmentsComplete, r.mayHaveRun, r.sourceConversationId);
  }
  for (const h of dev.held) {
    if (h.state === 'dispatching' && h.registered) continue;
    pushDraft(h.messageId, h.attachments, ready(h) || hasLocalAttachment(dev, h.messageId), Boolean(h.wasInterrupted));
  }
  for (const o of qOps) {
    if (o.kind === 'toCloud' && o.pkg !== null) {
      for (const row of o.pkg.rows) {
        const prev = o.savedDrafts?.find((sd) => sd.messageId === row.messageId);
        const mayRun = o.asked || Boolean(row.wasInterrupted) || Boolean(prev?.mayHaveRun);
        const srcConv = o.asked ? convId : prev?.sourceConversationId;
        pushDraft(row.messageId, row.attachments, ready(row) || hasLocalAttachment(dev, row.messageId), mayRun, srcConv);
      }
    }
    if (o.kind === 'toDevice' && o.content !== null && o.state !== 'concluded') {
      const savedMove = o.conclusion?.answer.type === 'ok' ? o.conclusion.answer.outcome.move : null;
      if (savedMove === null || savedMove === 'completed') {
        for (const g of o.content.manifest) {
          const complete = !g.attachments || hasLocalAttachment(dev, g.messageId);
          pushDraft(g.messageId, g.attachments, complete, Boolean(g.wasInterrupted));
          if (complete) {
            const key = tookKey(o.content.handoff, g.messageId);
            if (!dev.took.includes(key)) dev.took.push(key);
          }
        }
      }
    }
    if ((o.kind === 'createTask' || o.kind === 'followUp') && o.messageId !== null) {
      const { att, complete } = localAttachInfo(o.messageId, o.attach);
      pushDraft(o.messageId, att, complete, o.asked);
    }
    if (o.kind === 'revoke' && o.targetKind === 'input' && o.messageId !== null && (o.targetOp !== null || o.asked || losingPairing)) {
      const targetOp = o.targetOp === null ? null : (qOps.find((x) => x.id === o.targetOp) ?? null);
      const { att, complete } = localAttachInfo(o.messageId, o.attach || undefined);
      pushDraft(o.messageId, att, complete, targetOp ? targetOp.asked : o.asked);
    }
    if (o.kind === 'dropInterrupted' && o.then === 'return' && o.messageId !== null && (o.asked || losingPairing)) {
      const { att, complete } = localAttachInfo(o.messageId, o.attach || undefined);
      pushDraft(o.messageId, att, complete, o.asked);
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
      const { att, complete } = localAttachInfo(s.messageId, s.attachments || undefined);
      pushDraft(s.messageId, att, complete, true);
    }
    for (const i of dev.copy?.inputs ?? []) {
      if (!i.content || i.state === 'withdrawn' || i.state === 'done' || (i.state === 'handed' && i.received)) continue;
      const { att, complete } = localAttachInfo(i.messageId, i.attachments);
      pushDraft(i.messageId, att, complete, true);
    }
  }
  const drafts = sortDraftsByOrder(rawDrafts, dev.seenOrder);
  for (const d of drafts) {
    if (d.attachments && !d.attachmentsComplete && !dev.cutOff.includes(d.messageId)) {
      dev.cutOff.push(d.messageId);
    }
    if (d.attachments && d.attachmentsComplete && !hasCopy(dev, d.messageId) && hasOriginalFile(dev, d.messageId)) {
      keepCopy(dev, d.messageId);
    }
  }

  const goalPaused = Boolean(ownActiveGoal || qOps.some((o) => Boolean(o.pkg?.goal) || Boolean(o.content?.goal)));
  let savedId: string | null = null;
  if (ledger.length > 0 || drafts.length > 0 || running !== null || goalPaused) {
    savedId = saveToCopy(dev, ledger, drafts, running, goalPaused);
  }

  for (const h of dev.held) {
    if (!h.acknowledged && !ready(h) && !hasLocalAttachment(dev, h.messageId)) dropTook(h.handoff, h.messageId);
  }
  for (const o of qOps) {
    if (o.kind === 'toDevice' && o.state === 'concluded' && o.handoff !== null) {
      for (const id of o.ids) {
        const row = dev.held.find((h) => h.handoff === o.handoff && h.messageId === id);
        if (row && !ready(row) && !hasLocalAttachment(dev, id)) dropTook(o.handoff, id);
      }
    }
    if (o.kind === 'toCloud' && o.pkg !== null) {
      for (const row of o.pkg.rows) {
        if (!row.acknowledged && !ready(row) && !hasLocalAttachment(dev, row.messageId)) dropTook(row.handoff, row.messageId);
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

  const keepReadOnlyCopyInPlace =
    isReadOnlyCloudCopy &&
    !losingPairing &&
    dev.copy !== null &&
    (dev.copy.ledger.length > 0 ||
      dev.copy.sent.length > 0 ||
      dev.copy.goal ||
      dev.copy.inputs.some((i) => i.content && i.state !== 'withdrawn' && !(i.state === 'handed' && i.received)));

  if (keepReadOnlyCopyInPlace && dev.copy !== null) {
    dev.copy = {
      ...dev.copy,
      goalMine: false,
      sent: dev.copy.sent.filter((s) => !ledger.includes(s.messageId) && !drafts.some((d) => d.messageId === s.messageId)),
      companionCopyId: savedId,
      companionBaseLedger: [...ledger],
      staleAfterLineChange: true,
    };
  } else {
    dev.copy = null;
  }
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

function hasOriginalFile(dev: Device, messageId: string): boolean {
  return dev.localOriginals.includes(messageId) && !dev.movedOriginals.includes(messageId);
}

function hasLocalAttachment(dev: Device, messageId: string): boolean {
  return hasCopy(dev, messageId) || hasOriginalFile(dev, messageId);
}

function keepCopy(dev: Device, messageId: string): void {
  if (!hasCopy(dev, messageId)) {
    dev.attachmentCopies.push({ messageId, epoch: dev.epoch ?? 0 });
  }
}

function allSlotsOf(dev: Device): Array<[string, ConversationSlot]> {
  const curConv = activeConvOf(dev);
  const savedMain = savedMainSlotOf(dev);
  const out: Array<[string, ConversationSlot]> = [];
  out.push(['this', curConv === 'this' ? slotFromDevice(dev) : (savedMain ?? emptySlot())]);
  for (const [k, sl] of Object.entries(dev.extra)) {
    if (k !== curConv) out.push([k, sl]);
  }
  if (curConv !== 'this') {
    out.push([curConv, slotFromDevice(dev)]);
  }
  return out;
}

function isHeldInAnySlot(dev: Device, messageId: string): boolean {
  for (const [, sl] of allSlotsOf(dev)) {
    if (
      sl.copy?.ledger.includes(messageId) ||
      sl.otherCopy?.ledger.includes(messageId) ||
      sl.copy?.sent.some((s) => s.messageId === messageId) ||
      sl.copy?.inputs.some((i) => i.messageId === messageId && i.state !== 'withdrawn') ||
      sl.otherCopy?.inputs.some((i) => i.messageId === messageId && i.state !== 'withdrawn') ||
      sl.held.some((h) => h.messageId === messageId) ||
      sl.returned.some((r) => r.messageId === messageId) ||
      sl.messages.some((m) => m.messageId === messageId)
    ) {
      return true;
    }
  }
  return false;
}

function isAttachmentReferenced(dev: Device, messageId: string, confirmedFinalInConv?: string): boolean {
  if (
    dev.copies.some(
      (cp) =>
        cp.returned.some((r) => r.messageId === messageId && r.attachments && r.attachmentsComplete) ||
        (cp.running?.messageId === messageId && cp.running.attachments),
    )
  ) {
    return true;
  }
  if (
    dev.ops.some(
      (o) =>
        !o.closed &&
        (o.messageId === messageId ||
          o.targetRequestId === messageId ||
          (o.pkg?.rows ?? []).some((r) => r.messageId === messageId && r.attachments) ||
          (o.savedDrafts ?? []).some((r) => r.messageId === messageId && r.attachments && r.attachmentsComplete)),
    )
  ) {
    return true;
  }
  for (const [cid, sl] of allSlotsOf(dev)) {
    if (sl.returned.some((r) => r.messageId === messageId && r.attachments && r.attachmentsComplete)) return true;
    if (sl.held.some((h) => h.messageId === messageId && h.attachments)) return true;
    if (
      sl.messages.some(
        (m) =>
          m.messageId === messageId &&
          m.attachments &&
          (m.mark === 'sending' || m.mark === 'unknown' || m.mark === 'notRun' || (m.mark === 'local' && !sl.copy?.ledger.includes(messageId))),
      )
    ) {
      return true;
    }
    if (cid === confirmedFinalInConv) continue;
    const activeInCopy = (cp: Copy | null): boolean =>
      cp !== null &&
      cp.linked &&
      !cp.ledger.includes(messageId) &&
      (cp.inputs.some((i) => i.messageId === messageId && i.state !== 'withdrawn' && i.state !== 'done') ||
        cp.sent.some((s) => s.messageId === messageId));
    if (activeInCopy(sl.copy) || activeInCopy(sl.otherCopy)) return true;
  }
  return false;
}

function releaseAttachmentCopyIfUnused(dev: Device, messageId: string | null, confirmedFinalInConv?: string): void {
  if (messageId === null) return;
  if (!isAttachmentReferenced(dev, messageId, confirmedFinalInConv)) {
    dev.attachmentCopies = dev.attachmentCopies.filter((x) => x.messageId !== messageId);
  }
}

function pruneAttachmentCopies(dev: Device, confirmedFinalInConv?: string): void {
  dev.attachmentCopies = dev.attachmentCopies.filter((x) => isAttachmentReferenced(dev, x.messageId, confirmedFinalInConv));
}

/** A later message the cloud does not run waits for the user. One with the words of a message that is still there leaves nothing. */
function endUnsent(dev: Device, op: Op): void {
  const messageId = op.messageId!;
  if (op.rerun?.same) {
    forget(dev, messageId);
    if (!dev.gone.includes(messageId)) dev.gone.push(messageId);
    releaseAttachmentCopyIfUnused(dev, messageId);
  } else {
    toReturned(dev, messageId);
  }
  op.closed = true;
}

function toReturned(dev: Device, messageId: string, attached?: boolean): void {
  const attachments =
    attached ?? dev.messages.find((m) => m.messageId === messageId)?.attachments ?? hasLocalAttachment(dev, messageId);
  // The attachment copy or local original kept on this computer backs the draft.
  const attachmentsComplete = !attachments || hasLocalAttachment(dev, messageId);
  if (attachments && attachmentsComplete && !hasCopy(dev, messageId)) {
    keepCopy(dev, messageId);
  }
  const existing = dev.returned.find((r) => r.messageId === messageId);
  if (existing) {
    existing.attachments = existing.attachments || attachments;
    existing.attachmentsComplete = existing.attachmentsComplete || attachmentsComplete;
  } else {
    dev.returned.push({ messageId, attachments, attachmentsComplete, mayHaveRun: false });
  }
  dev.gone = dev.gone.filter((m) => m !== messageId);
  forget(dev, messageId);
}

/** A copy whose cloud conversation is deleted stays as this computer's own while it holds something of the user's. */
function dropCopyOfDeleted(dev: Device): void {
  dev.knownDeleted = true;
  dev.reading = null;
  dev.otherConversation = false;
  if (dev.otherCopy !== null && !otherCurrent(dev)) {
    reconcileReadOnlyCopy(dev, dev.otherCopy, null);
  }
  dev.otherCopy = null;
  if (dev.copy && (dev.held.length > 0 || dev.returned.length > 0 || queueOps(dev).length > 0 || dev.copy.writable)) {
    dev.copy = detach(dev.copy);
    return;
  }
  dev.copy = null;
  if (dev.held.length === 0 && dev.returned.length === 0 && queueOps(dev).length === 0) {
    dev.messages = [];
  }
  pruneAttachmentCopies(dev, activeConvOf(dev));
}

/** The user deleted the conversation with everything in it. */
function erase(dev: Device): void {
  dev.knownDeleted = true;
  dev.reading = null;
  if (dev.copy !== null && dev.copy.linked && !dev.copy.writable && !copyCurrent(dev)) {
    reconcileReadOnlyCopy(dev, dev.copy, null);
  }
  dev.copy = null;
  if (dev.otherCopy !== null && !otherCurrent(dev)) {
    reconcileReadOnlyCopy(dev, dev.otherCopy, null);
  }
  dev.otherCopy = null;
  dev.otherConversation = false;
  dev.messages = [];
  dev.held = [];
  dev.returned = [];
  pruneAttachmentCopies(dev, activeConvOf(dev));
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
    goalMine: false,
    paused: now.paused,
    installedPackage: dev.copy?.installedPackage ?? null,
    mirrorSent: false,
    sent: dev.copy?.sent ?? [],
  };
}

/** The server accepted these messages at version `at`: the copy shows them until it has read that version. */
function noteSent(
  dev: Device,
  messageIds: Array<string | null>,
  at: number,
  label: SentMessage['label'],
  attachedSet?: Set<string>,
): void {
  if (!dev.copy) return;
  const sent = dev.copy.sent.filter((e) => !messageIds.includes(e.messageId));
  for (const messageId of messageIds) {
    if (messageId === null) continue;
    const att =
      Boolean(attachedSet?.has(messageId)) ||
      dev.messages.some((m) => m.messageId === messageId && m.attachments) ||
      hasLocalAttachment(dev, messageId);
    sent.push({ messageId, at, label, ...(att ? { attachments: true } : {}) });
  }
  dev.copy = { ...dev.copy, sent };
}

function packed(op: Op): string[] {
  return (op.pkg?.rows ?? []).map((r) => r.messageId);
}

/** The packed inputs of a handoff that did not happen stay with this computer. */
function unpack(dev: Device, op: Op): void {
  if (op.copyId !== null) {
    const cp = dev.copies.find((c) => c.id === op.copyId);
    const restored = restoreSavedCopyHandoffDrafts(dev, cp, op, false);
    if (!cp && (restored.length > 0 || (op.pkg?.ledger.length ?? 0) > 0 || Boolean(op.pkg?.goal))) {
      saveToCopy(dev, [...(op.pkg?.ledger ?? [])], restored, null, Boolean(op.pkg?.goal));
    }
    return;
  }
  const notRunSet = new Set(op.notRunIds ?? []);
  const draftMap = new Map((op.savedDrafts ?? []).map((d) => [d.messageId, d]));
  for (const row of op.pkg?.rows ?? []) {
    if (notRunSet.has(row.messageId)) {
      mark(dev, row.messageId, 'notRun');
      continue;
    }
    const wasDraft = draftMap.get(row.messageId);
    if (wasDraft !== undefined) {
      if (!dev.returned.some((r) => r.messageId === row.messageId)) {
        dev.returned.push({ ...wasDraft });
      }
      continue;
    }
    if (!dev.held.some((h) => h.messageId === row.messageId && h.handoff === row.handoff)) {
      dev.held.push({ ...row, state: 'held' });
      if (!(dev.copy?.ledger ?? []).includes(row.messageId) && dev.messages.find((m) => m.messageId === row.messageId)?.mark === 'cloud') {
        mark(dev, row.messageId, 'local');
      }
    }
  }
}

/** A handoff that never left this computer: the copy is as it was before the package was saved. */
function undoPackage(dev: Device, op: Op): void {
  unpack(dev, op);
  if (op.copyId === null && dev.copy && op.pkg) {
    dev.copy = { ...dev.copy, linked: op.pkg.wasLinked, writable: true };
  }
  giveUpUpload(dev, op);
  op.closed = true;
}

function restoreAfterToCloud(dev: Device, op: Op, now: Now): void {
  if (op.copyId !== null) {
    unpack(dev, op);
    giveUpUpload(dev, op);
    op.closed = true;
    return;
  }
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

function promoteSavedCopyToCloudSlot(dev: Device, op: Op, now: Now, addAlreadyInCloudNotice: boolean): void {
  const convId = op.conversationId;
  const cpIdx = dev.copies.findIndex((c) => c.id === (op.copyId ?? convId));
  if (cpIdx !== -1) {
    const cp = dev.copies[cpIdx];
    const baseLedger = op.pkg?.ledger ?? [];
    const hasNewLocalRun = cp.running !== null || cp.ledger.some((m) => !baseLedger.includes(m));
    if (!hasNewLocalRun) {
      dev.copies.splice(cpIdx, 1);
    } else {
      cp.id = nextId(dev, 'cp');
    }
  }
  withConversationSlot(dev, convId, () => {
    if (now.deleted) {
      dropCopyOfDeleted(dev);
      return;
    }
    dev.knownDeleted = false;
    dev.erased = false;
    dev.copy = {
      linked: true,
      detached: false,
      epoch: dev.epoch,
      pairing: dev.pairing,
      writable: now.writer === 'caller',
      version: null,
      locationRevision: now.locationRevision,
      ledger: [...(op.pkg?.ledger ?? [])],
      inputs: [],
      run: null,
      goal: Boolean(op.pkg?.goal),
      goalMine: Boolean(op.pkg?.goal),
      paused: now.paused,
      installedPackage: null,
      mirrorSent: false,
      sent: [],
    };
    const attachedPacked = new Set(
      (op.pkg?.rows ?? []).filter((r) => r.attachments).map((r) => r.messageId),
    );
    noteSeen(dev, ...(op.pkg?.ledger ?? []), ...packed(op));
    noteSent(dev, packed(op), now.seq, 'waiting', attachedPacked);
  });
  if (addAlreadyInCloudNotice && !now.deleted) {
    dev.notices.push(`alreadyInCloud:${convId}`);
  }
  pruneAttachmentCopies(dev);
}

function syncAuthoritativeOrder(dev: Device, authIds: string[]): void {
  const dedupAuth = [...new Set(authIds)];
  const authSet = new Set(dedupAuth);
  dev.seenOrder = [...dedupAuth, ...dev.seenOrder.filter((id) => !authSet.has(id))];
}

/** The completed package becomes the copy: its message file, what it shows beside it, the goal and the handed inputs. */
function installPackage(dev: Device, op: Op, now: Now): void {
  const content = op.content!;
  const deleteQueued = queueOps(dev).some((o) => o.kind === 'deleteConversation');
  syncAuthoritativeOrder(dev, [
    ...content.ledger,
    ...content.manifest.map((g) => g.messageId),
    ...[...content.inputs].sort((a, b) => a.position - b.position).map((i) => i.messageId),
  ]);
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
    goalMine: content.goalMine ?? content.goal,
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

/** The server carried out the rerun `op` with its files: this computer puts back those of its own folder next. */
function restoreOwnFiles(dev: Device, op: Op): void {
  if (!op.rerun?.restore) return;
  openOp(dev, 'restoreFiles', { conversationId: op.conversationId, targetRequestId: op.requestId, epoch: op.epoch, pairing: op.pairing });
}

function finishRevoke(dev: Device, op: Op, result: 'neverSent' | 'neverReceived' | 'withdrawn' | 'committed', now: Now | null): void {
  const target = dev.ops.find((o) => o.id === op.targetOp) ?? null;
  const messageId = op.messageId;
  const notRun = result !== 'committed';
  if (target) {
    if (notRun) giveUpUpload(dev, target);
    // The server had the message, so it carried the rerun out.
    if (result === 'withdrawn' || result === 'committed') restoreOwnFiles(dev, target);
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
      releaseAttachmentCopyIfUnused(dev, messageId, activeConvOf(dev));
      const fresh = nextId(dev, 'm');
      dev.lastMessageId = fresh;
      noteSeen(dev, fresh);
      dev.localOriginals.push(fresh);
      dev.messages.push({ messageId: fresh, mark: 'sending', attachments: true, large: false });
      const task = openOp(dev, 'createTask', { messageId: fresh, attach: true });
      task.beginRequestId = nextId(dev, 'u');
      keepCopy(dev, fresh);
      return;
    }
    case 'return': {
      if (notRun && target?.rerun?.same) endUnsent(dev, target);
      else if (notRun) toReturned(dev, messageId, op.attach || undefined);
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
        releaseAttachmentCopyIfUnused(dev, messageId, activeConvOf(dev));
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
        releaseAttachmentCopyIfUnused(dev, messageId, activeConvOf(dev));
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
  const convIds: string[] = ['this'];
  for (const o of dev.ops) {
    if (!o.closed && o.conversationId !== 'this' && !convIds.includes(o.conversationId)) {
      convIds.push(o.conversationId);
    }
  }
  for (const cid of convIds) {
    const op = headOp(dev, cid);
    if (!op) continue;
    const res = withConversationSlot(dev, cid, () => driveOne(dev, op));
    if (res.changed) return res;
  }
  return nothing;
}

function driveOne(dev: Device, op: Op): Driven {
  const nothing: Driven = { changed: false, opId: null, request: null };
  if (!onLine(dev, op)) return nothing;
  const cid = op.conversationId;
  const send = (request: Request): Driven => ({ changed: true, opId: op.id, request: withConv(cid, request) });
  const local: Driven = { changed: true, opId: op.id, request: null };
  if (op.conclusion) {
    // The conclusion was saved and the application closed before the record's own steps (D16): what the
    // conversation is now is read first.
    const saved = op.conclusion.request;
    return send({
      kind: 'result',
      requestId: 'requestId' in saved ? saved.requestId : '',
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
      if (op.rerun) return send({ kind: 'rerun', requestId: op.requestId, ...op.rerun, messageId: op.messageId!, digest: op.messageId!, attachments: op.attach });
      return send({ kind: 'send', requestId: op.requestId, messageId: op.messageId!, digest: op.messageId!, attachments: op.attach, large: op.large });
    }
    case 'resendInterrupted': {
      op.state = 'asked';
      op.asked = true;
      return send({ kind: 'resendInterrupted', requestId: op.requestId, targetMessageId: op.targetRequestId!, messageId: op.messageId! });
    }
    case 'dropInterrupted': {
      if (op.then === 'return' && op.attach && !op.uploaded) {
        op.state = 'uploading';
        return send({ kind: 'attachmentsGet', handoff: '', messageId: op.messageId! });
      }
      op.state = 'asked';
      op.asked = true;
      return send({ kind: 'dropInterrupted', requestId: op.requestId, messageId: op.messageId! });
    }
    case 'toCloud': {
      if (op.state === 'blocked') return nothing;
      const uploads = op.folder || op.attach;
      if (uploads && !op.uploaded) return upload(null);
      if (op.pkg === null) {
        if (op.copyId !== null) {
          const cp = dev.copies.find((c) => c.id === op.copyId);
          if (!cp) return nothing;
          op.savedDrafts = cp.returned.map((r) => ({ ...r }));
          const rows: Held[] = cp.returned.map((r) => {
            const attach = r.attachments && r.attachmentsComplete && hasLocalAttachment(dev, r.messageId);
            if (attach && !hasCopy(dev, r.messageId)) keepCopy(dev, r.messageId);
            return {
              messageId: r.messageId,
              state: 'held',
              auto: true,
              acknowledged: true,
              registered: false,
              finalized: false,
              handoff: null,
              attachments: attach,
              files: true,
              line: null,
            };
          });
          cp.returned = [];
          op.pkg = {
            digest: `pkg:${op.id}`,
            rows,
            ledger: [...cp.ledger],
            goal: cp.goalPaused,
            locationRevision: 0,
            wasLinked: false,
          };
        } else {
          // One write: the package is saved, local drafts and held inputs move into the record, the copy turns read-only.
          const unlinked = !dev.copy?.linked;
          const heldRows = dev.held.filter((h) => h.state === 'held');
          const extraRows: Held[] = [];
          if (unlinked) {
            const notRunMsgs = dev.messages.filter((m) => m.mark === 'notRun');
            op.notRunIds = notRunMsgs.map((m) => m.messageId);
            for (const m of notRunMsgs) {
              const attach = m.attachments && hasLocalAttachment(dev, m.messageId);
              if (attach && !hasCopy(dev, m.messageId)) keepCopy(dev, m.messageId);
              extraRows.push({
                messageId: m.messageId,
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
              m.mark = 'cloud';
            }
          }
          for (const h of heldRows) {
            if (h.attachments && h.files && !hasCopy(dev, h.messageId)) keepCopy(dev, h.messageId);
            if (!(dev.copy?.ledger ?? []).includes(h.messageId) && dev.messages.find((m) => m.messageId === h.messageId)?.mark === 'local') {
              mark(dev, h.messageId, 'cloud');
            }
          }
          dev.held = dev.held.filter((h) => h.state !== 'held');
          const combined = [...heldRows.map((h) => ({ ...h })), ...extraRows];
          if (dev.seenOrder.length > 0 && combined.length > 1) {
            combined.sort((a, b) => {
              const pa = dev.seenOrder.indexOf(a.messageId);
              const pb = dev.seenOrder.indexOf(b.messageId);
              if (pa !== -1 && pb !== -1) return pa - pb;
              if (pa !== -1) return -1;
              if (pb !== -1) return 1;
              return 0;
            });
          }
          op.pkg = {
            digest: `pkg:${op.id}`,
            rows: combined,
            ledger: [...(dev.copy?.ledger ?? [])],
            goal: dev.copy?.goal ?? false,
            locationRevision: dev.copy?.locationRevision ?? 0,
            wasLinked: dev.copy?.linked ?? false,
          };
          if (dev.copy) dev.copy = { ...dev.copy, linked: true, detached: false, writable: false, epoch: op.epoch, pairing: op.pairing };
          refreshOtherConversation(dev);
        }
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
      if (op.targetKind === 'input' && op.then === 'return' && op.attach && !op.uploaded && target === null) {
        op.state = 'uploading';
        return send({ kind: 'attachmentsGet', handoff: '', messageId: op.messageId! });
      }
      op.asked = true;
      if (op.targetKind === 'input') {
        return send({
          kind: 'revokeInput',
          requestId: op.requestId,
          messageId: op.messageId!,
          sourceKind: op.sourceKind!,
          sourceRequestId: op.targetRequestId!,
          mode: op.mode!,
        });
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
    case 'restoreFiles':
    case 'backupSaved':
    case 'localRun':
      return nothing;
  }
}

/** The record `driveUpload` goes on with. */
export function apartOp(dev: Device): Op | undefined {
  return dev.ops.find((o) => !o.closed && (o.kind === 'releaseUpload' || o.kind === 'restoreFiles' || (o.kind === 'backupSaved' && o.state === 'asked')));
}

/**
 * Releases of uploads, files of this computer to put back and receipts of backups are handled apart from the
 * conversation's queue. Off their data line they close with no request, and the files stay as they are.
 */
export function driveUpload(dev: Device): Driven {
  const op = apartOp(dev);
  if (!op || dev.conn !== 'home' || dev.epoch === null) return { changed: false, opId: null, request: null };
  if (!onLine(dev, op)) {
    op.closed = true;
    if (op.kind === 'backupSaved') dev.notices.push(`backupNotReported:${op.requestId}`);
    return { changed: true, opId: op.id, request: null };
  }
  op.asked = true;
  if (op.kind === 'backupSaved') return { changed: true, opId: op.id, request: { kind: 'backupSaved', backupId: op.requestId } };
  if (op.kind === 'restoreFiles') {
    // A file that is back already is left as it is, so the step can run again.
    if (!dev.restoredHere.includes(op.targetRequestId!)) dev.restoredHere.push(op.targetRequestId!);
    return { changed: true, opId: op.id, request: withConv(op.conversationId, { kind: 'filesRestored', rerunRequestId: op.targetRequestId! }) };
  }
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
  for (const sl of Object.values(dev.extra)) {
    sl.reading = null;
    sl.listed = null;
  }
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
  withConversationSlot(dev, op.conversationId, () => noteNewest(dev, answer.now));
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
  return withConversationSlot(dev, op.conversationId, () => {
    const result = onAnswerInner(dev, op, opId, request, answer);
    refreshOtherConversation(dev);
    return result;
  });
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
        // The files of the message to run again are not on the server any more: the user picks them again.
        if (op.rerun) {
          if (op.rerun.same) endUnsent(dev, op);
          else op.state = 'refused';
          return null;
        }
        newUpload(dev, op);
        return null;
      case 'uploadGone':
        newUpload(dev, op);
        return null;
      case 'requestTerminated': {
        // The request was revoked and never received: the same end as that revoke's answer.
        if (op.kind === 'createTask') {
          if (op.conversationId === 'this') {
            mark(dev, op.messageId, 'notRun');
            dev.copy = dev.copy ?? ownCopy();
          }
          op.closed = true;
        } else if (op.kind === 'followUp' && op.messageId) {
          endUnsent(dev, op);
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
    if (request.handoff === '' && (op.kind === 'revoke' || op.kind === 'dropInterrupted') && op.then === 'return') {
      if (answer.found && op.messageId !== null) {
        if (!hasCopy(dev, op.messageId)) keepCopy(dev, op.messageId);
        op.uploaded = true;
        op.state = 'prepared';
        return null;
      }
      if (!answer.found && op.messageId !== null && !hasLocalAttachment(dev, op.messageId)) {
        forget(dev, op.messageId);
        op.closed = true;
        return null;
      }
      op.uploaded = true;
      op.state = 'prepared';
      return null;
    }
    return takeFiles(dev, request.handoff, request.messageId, answer.found);
  }
  if (answer.type === 'ack') {
    if ((op.kind === 'backupSaved' && request.kind === 'backupSaved') || (op.kind === 'restoreFiles' && request.kind === 'filesRestored')) {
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
      if ((request.kind !== 'send' && request.kind !== 'rerun') || op.state !== 'asked') return null;
      if (outcome.result === 'accepted') {
        // Accepting and closing are one write; the attachment copy stays while the message can be returned.
        mark(dev, op.messageId, 'cloud');
        noteSent(dev, [op.messageId], now.seq, 'message');
        restoreOwnFiles(dev, op);
        op.closed = true;
      } else if (op.rerun?.same) {
        endUnsent(dev, op);
      } else {
        op.state = 'refused';
      }
      return null;
    }
    case 'resendInterrupted': {
      if (request.kind !== 'resendInterrupted' || op.state !== 'asked') return null;
      if (outcome.result === 'accepted' && op.messageId) {
        forget(dev, op.targetRequestId);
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
      releaseAttachmentCopyIfUnused(dev, op.targetRequestId, activeConvOf(dev));
      return null;
    }
    case 'dropInterrupted': {
      if (request.kind !== 'dropInterrupted' || op.state !== 'asked') return null;
      const shouldReleaseDrop = outcome.result === 'accepted' && op.messageId !== null && op.then !== 'return';
      if (outcome.result === 'accepted' && op.messageId) {
        if (dev.copy) {
          dev.copy = {
            ...dev.copy,
            paused: now.paused,
            inputs: dev.copy.inputs.map((i) => (i.messageId === op.messageId ? { ...i, state: 'withdrawn', content: false } : i)),
          };
        }
        if (op.then === 'return') {
          toReturned(dev, op.messageId, op.attach);
        } else {
          forget(dev, op.messageId);
        }
      } else if (op.then === 'return' && op.messageId) {
        forget(dev, op.messageId);
      }
      op.closed = true;
      if (shouldReleaseDrop) releaseAttachmentCopyIfUnused(dev, op.messageId, activeConvOf(dev));
      return null;
    }
    case 'toCloud': {
      if (request.kind !== 'toCloud' || op.state !== 'asked') return null;
      if (outcome.result === 'accepted') {
        if (op.copyId !== null) {
          op.closed = true;
          promoteSavedCopyToCloudSlot(dev, op, now, false);
          return null;
        }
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
        if (!now.deleted) {
          const attachedPacked = new Set((op.pkg?.rows ?? []).filter((r) => r.attachments).map((r) => r.messageId));
          noteSent(dev, packed(op), now.seq, 'waiting', attachedPacked);
        }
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
        if (op.copyId !== null) {
          if (outcome.target === 'accepted') {
            const pkgSource = target ?? op;
            if (target) target.closed = true;
            op.closed = true;
            promoteSavedCopyToCloudSlot(dev, pkgSource, now, true);
          } else {
            if (target && !target.closed) {
              restoreAfterToCloud(dev, target, now);
            } else if (op.resolved === 'offlineCancelToCloud') {
              const cp = dev.copies.find((c) => c.id === op.copyId);
              if (cp && op.savedDrafts) {
                for (const r of cp.returned) {
                  const orig = op.savedDrafts.find((sd) => sd.messageId === r.messageId);
                  if (orig) {
                    r.mayHaveRun = orig.mayHaveRun;
                    if (orig.sourceConversationId !== undefined) r.sourceConversationId = orig.sourceConversationId;
                    else delete r.sourceConversationId;
                  }
                }
              }
            }
            op.closed = true;
            pruneAttachmentCopies(dev);
          }
          return null;
        }
        if (target && !target.closed) {
          if (outcome.target === 'accepted') {
            if (now.deleted) dropCopyOfDeleted(dev);
            else {
              if (dev.copy) dev.copy = { ...dev.copy, linked: true, writable: now.writer === 'caller', locationRevision: now.locationRevision };
              dev.notices.push(`alreadyInCloud:${op.conversationId}`);
            }
            if (!now.deleted) {
              const attachedPacked = new Set((target.pkg?.rows ?? []).filter((r) => r.attachments).map((r) => r.messageId));
              noteSent(dev, packed(target), now.seq, 'waiting', attachedPacked);
            }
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
    case 'restoreFiles':
    case 'backupSaved':
    case 'localRun':
      return null;
  }
}

/** The request that brings a later message to the server. */
function sentAs(op: Op): 'send' | 'rerun' {
  return op.rerun ? 'rerun' : 'send';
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
    allSlotsOf(dev).some(([, sl]) => sl.held.some((h) => h.state !== 'held')) ||
    dev.ops.some((o) => !o.closed && o.kind === 'localRun') ||
    dev.copies.some((cp) => cp.running !== null)
  );
}

/** An action of the user or of this computer alone. Returns false, with the device untouched, when it is not available. */
export function act(dev: Device, action: Action, mayCreate: boolean): boolean {
  const convId = 'conversationId' in action && action.conversationId !== undefined ? action.conversationId : 'this';
  const isSavedCopyAction =
    action.t === 'toCloud' ||
    action.t === 'cancelToCloud' ||
    action.t === 'deleteCopy' ||
    ((action.t === 'sendReturned' || action.t === 'dropReturned') && !(dev.extra[convId]?.returned.length));
  if (convId !== 'this' && !(isSavedCopyAction && dev.copies.some((cp) => cp.id === convId))) {
    return withConversationSlot(dev, convId, () => actOn(dev, action, false));
  }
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
    'cancelToCloud',
    'moveOriginal',
    'chooseFolder',
    'loseFolder',
    'saveBackup',
    'backupWritten',
    'retryUpload',
    'runHere',
    'returnInput',
  ];
  if (dev.conn === 'away' && !here.includes(action.t)) return false;
  // While disconnected, position changes, stops, deletes and server-side input revokes are disabled; new tasks,
  // follow-ups on a current cloud copy, local unsent returns, saved-copy actions and informed local runs remain available.
  const offline = [...here, 'create', 'followUp', 'rerun', 'returnOp', 'cancelMove'];
  if (dev.conn === 'off' && !offline.includes(action.t)) return false;
  switch (action.t) {
    case 'create': {
      if (activeConvOf(dev) !== 'this') return false;
      const staleReadOnly = dev.copy !== null && dev.copy.linked && !dev.copy.writable && !copyCurrent(dev);
      if (
        !mayCreate ||
        (dev.copy !== null && !staleReadOnly) ||
        queueOps(dev).length > 0 ||
        openOps(dev).some((o) => o.conversationId === 'this') ||
        dev.messages.length > 0 ||
        dev.epoch === null ||
        dev.epoch < 0 ||
        dev.unpaired
      ) {
        return false;
      }
      if (staleReadOnly) {
        reconcileReadOnlyCopy(dev, dev.copy, null);
        dev.copy = null;
      }
      if (dev.otherCopy !== null) {
        reconcileReadOnlyCopy(dev, dev.otherCopy, null);
        dev.otherCopy = null;
      }
      dev.erased = false;
      dev.knownDeleted = false;
      const attach = action.attach ?? false;
      const messageId = nextId(dev, 'm');
      dev.lastMessageId = messageId;
      noteSeen(dev, messageId);
      if (attach) dev.localOriginals.push(messageId);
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
      noteSeen(dev, messageId);
      if (action.attach) dev.localOriginals.push(messageId);
      dev.messages.push({ messageId, mark: 'sending', attachments: action.attach, large });
      const op = openOp(dev, 'followUp', { messageId, attach: action.attach, large });
      if (action.attach) {
        op.beginRequestId = nextId(dev, 'u');
        keepCopy(dev, messageId);
      }
      return true;
    }
    case 'rerun': {
      if (!inCloudCopy(dev) || queue.length > 0) return false;
      const copy = dev.copy!;
      const waits = copy.inputs.some((i) => ['queued', 'preparing', 'offered', 'unstarted', 'interrupted'].includes(i.state));
      if (copy.version === null || copy.sent.length > 0 || copy.run !== null || waits || (copy.goal && !copy.paused)) return false;
      if (!copy.ledger.includes(action.fromMessageId)) return false;
      const messageId = nextId(dev, 'm');
      dev.lastMessageId = messageId;
      noteSeen(dev, messageId);
      dev.messages.push({ messageId, mark: 'sending', attachments: action.attach, large: false });
      // The files are on the server. The record keeps a copy here, for a message that comes back to the user.
      openOp(dev, 'followUp', { messageId, attach: action.attach, uploaded: true, rerun: { fromMessageId: action.fromMessageId, version: { ...copy.version }, ...(action.restore && { restore: true }), ...(action.same && { same: true }) } });
      if (action.attach) keepCopy(dev, messageId);
      return true;
    }
    case 'runHere': {
      const target = queue.find((o) => o.kind === 'createTask' && !(o.resolved === 'runHere' && !o.asked));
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
      if (!offered || dev.copy?.linked || localWorkOpen(dev) || queue.some((o) => o.kind === 'toCloud' || o.kind === 'deleteConversation')) {
        return false;
      }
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
      const canReturnLocally = (o: Op): boolean => (!o.asked && !o.published) || (o.state === 'refused' && !o.published);
      const target =
        dev.conn === 'home'
          ? queue.find((o) => o.kind === 'followUp' && !revokeOf(dev, o) && o.resolved === null)
          : queue.find((o) => o.kind === 'followUp' && !revokeOf(dev, o) && o.resolved === null && canReturnLocally(o));
      if (!target || !target.messageId || !sameLine(dev, target)) return false;
      if (canReturnLocally(target)) {
        endUnsent(dev, target);
        return true;
      }
      if (dev.conn !== 'home') return false;
      // Published attachments are cleared by the server, also after a refusal.
      openOp(dev, 'revoke', { targetOp: target.id, targetKind: 'input', targetRequestId: target.requestId, sourceKind: sentAs(target), messageId: target.messageId, mode: 'ifNotCommitted', then: 'return', epoch: target.epoch, pairing: target.pairing, basis: target.epoch });
      return true;
    }
    case 'returnInput': {
      if (!dev.copy?.linked) {
        const onlyUploadCleanupOps = queue.every(
          (o) =>
            (o.kind === 'createTask' && o.resolved === 'runHere' && !o.asked) ||
            (o.kind === 'revoke' && o.resolved === 'offlineRunHere'),
        );
        if ((!onlyUploadCleanupOps && queue.length > 0) || localWorkOpen(dev)) return false;
        const offered = dev.messages.find((m) => m.messageId === action.messageId && m.mark === 'notRun');
        if (!offered || dev.returned.some((r) => r.messageId === action.messageId)) return false;
        toReturned(dev, action.messageId, offered.attachments);
        return true;
      }
      if (dev.conn !== 'home' || dev.knownDeleted || !copyCurrent(dev)) return false;
      const shown = dev.copy.inputs.find((i) => i.messageId === action.messageId);
      if (!shown || !shown.content) return false;
      if (dev.returned.some((r) => r.messageId === action.messageId)) return false;
      if (shown.state === 'interrupted') {
        if (!inCloudCopy(dev) || blocksSending(dev)) return false;
        if (queue.some((o) => o.targetRequestId === action.messageId || o.messageId === action.messageId)) return false;
        const haveLocal = !shown.attachments || hasLocalAttachment(dev, action.messageId);
        if (!dev.messages.some((m) => m.messageId === action.messageId)) {
          dev.messages.push({ messageId: action.messageId, mark: 'cloud', attachments: shown.attachments, large: shown.large });
        }
        openOp(dev, 'dropInterrupted', {
          messageId: action.messageId,
          then: 'return',
          attach: shown.attachments,
          large: shown.large,
          uploaded: haveLocal,
        });
        return true;
      }
      // Non-interrupted cloud inputs are taken back with no record open, by the sender device.
      if (queue.length > 0 || !shown.mine || shown.sourceRequestId === null || shown.sourceKind === null) return false;
      if (!['queued', 'preparing', 'offered', 'unstarted'].includes(shown.state)) return false;
      const haveLocal = !shown.attachments || hasLocalAttachment(dev, action.messageId);
      if (!dev.messages.some((m) => m.messageId === action.messageId)) {
        dev.messages.push({ messageId: action.messageId, mark: 'cloud', attachments: shown.attachments, large: shown.large });
      }
      if (shown.wasInterrupted) {
        if (!inCloudCopy(dev)) return false;
        openOp(dev, 'dropInterrupted', {
          messageId: action.messageId,
          then: 'return',
          attach: shown.attachments,
          large: shown.large,
          uploaded: haveLocal,
        });
        return true;
      }
      openOp(dev, 'revoke', {
        targetKind: 'input',
        targetRequestId: shown.sourceRequestId,
        sourceKind: shown.sourceKind,
        messageId: action.messageId,
        mode: 'ifNotCommitted',
        then: 'return',
        attach: shown.attachments,
        large: shown.large,
        uploaded: haveLocal,
      });
      return true;
    }
    case 'resendInterrupted': {
      if (!inCloudCopy(dev) || blocksSending(dev) || dev.conn !== 'home' || dev.knownDeleted) return false;
      const shown = dev.copy!.inputs.find((i) => i.messageId === action.messageId && i.state === 'interrupted' && i.content);
      if (!shown) return false;
      if (queue.some((o) => o.targetRequestId === action.messageId || o.messageId === action.messageId)) return false;
      const messageId = nextId(dev, 'm');
      dev.lastMessageId = messageId;
      noteSeen(dev, messageId);
      openOp(dev, 'resendInterrupted', {
        messageId,
        targetRequestId: action.messageId,
        attach: shown.attachments,
        large: shown.large,
      });
      if (shown.attachments && hasLocalAttachment(dev, action.messageId)) keepCopy(dev, messageId);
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
        if (dev.otherCopy !== null && !otherCurrent(dev)) {
          reconcileReadOnlyCopy(dev, dev.otherCopy, null);
          dev.otherCopy = null;
        }
        dev.copy = null;
        dev.otherConversation = false;
        dev.messages = [];
        dev.held = [];
        dev.returned = [];
        pruneAttachmentCopies(dev, activeConvOf(dev));
        return true;
      }
      if (dev.copy.linked && !copyCurrent(dev)) return false;
      if (!dev.copy.linked && (dev.epoch === null || dev.unpaired)) return false;
      // Nothing the user sent earlier may still be accepted once the delete is confirmed. A message that
      // never ran comes back to the user, and goes with the conversation only once the delete is done.
      for (const o of queue) {
        if (revokeOf(dev, o)) continue;
        if (o.kind === 'followUp') openOp(dev, 'revoke', { targetOp: o.id, targetKind: 'input', targetRequestId: o.requestId, sourceKind: sentAs(o), messageId: o.messageId, mode: 'ifNotCommitted', then: 'return', attach: o.attach, uploaded: true });
        if (o.kind === 'toCloud') openOp(dev, 'revoke', { targetOp: o.id, targetKind: 'toCloud', targetRequestId: o.requestId });
        if (o.kind === 'toDevice' && o.state !== 'concluded') openOp(dev, 'revoke', { targetOp: o.id, targetKind: 'toDevice', targetRequestId: o.requestId });
      }
      openOp(dev, 'deleteConversation', {});
      return true;
    }
    case 'toCloud': {
      if (action.conversationId !== undefined && action.conversationId !== 'this') {
        const cp = dev.copies.find((c) => c.id === action.conversationId);
        if (cp) {
          if (
            dev.conn !== 'home' ||
            dev.unpaired ||
            dev.epoch === null ||
            cp.running !== null ||
            localWorkOpen(dev) ||
            queueOps(dev, cp.id).length > 0 ||
            (cp.ledger.length === 0 && cp.returned.length === 0 && !cp.goalPaused)
          ) {
            return false;
          }
          let attach = false;
          for (const r of cp.returned) {
            if (r.attachments && r.attachmentsComplete && hasLocalAttachment(dev, r.messageId)) {
              attach = true;
              if (!hasCopy(dev, r.messageId)) keepCopy(dev, r.messageId);
            }
          }
          const idAlreadyUsed =
            dev.extra[cp.id] !== undefined ||
            dev.ops.some((o) => o.closed && o.kind === 'toCloud' && o.asked && o.conversationId === cp.id);
          const handoffConvId = idAlreadyUsed ? nextId(dev, 'cp') : cp.id;
          const op = openOp(dev, 'toCloud', {
            conversationId: handoffConvId,
            copyId: cp.id,
            folder: action.folder,
            attach,
          });
          if (action.folder || attach) op.beginRequestId = nextId(dev, 'u');
          return true;
        }
      }
      // A detached copy is another conversation, which this model does not follow.
      const copy = dev.copy;
      if (!copy || !copy.writable || copy.detached || dev.knownDeleted || queue.length > 0 || localWorkOpen(dev) || dev.epoch === null || dev.unpaired) return false;
      if (copy.linked && !copyCurrent(dev)) return false;
      // Held inputs are handed to the cloud only after the server has confirmed receipt of every handover (§2.1.1).
      const rows = dev.held.filter((h) => h.state === 'held');
      if (!rows.every((h) => ready(h) && h.acknowledged) || unacknowledged(dev).length > 0) return false;
      if (!copy.linked) {
        for (const m of dev.messages) {
          if (m.mark !== 'notRun') continue;
          const oldId = m.messageId;
          const freshId = nextId(dev, 'm');
          m.messageId = freshId;
          dev.lastMessageId = freshId;
          const seenIdx = dev.seenOrder.indexOf(oldId);
          if (seenIdx !== -1) dev.seenOrder[seenIdx] = freshId;
          else dev.seenOrder.push(freshId);
          if (m.attachments && hasLocalAttachment(dev, oldId)) {
            if (!hasCopy(dev, freshId)) keepCopy(dev, freshId);
            releaseAttachmentCopyIfUnused(dev, oldId);
          }
        }
      }
      const notRunAttach =
        !copy.linked && dev.messages.some((m) => m.mark === 'notRun' && m.attachments && hasLocalAttachment(dev, m.messageId));
      const attach = rows.some((h) => h.attachments) || notRunAttach;
      const op = openOp(dev, 'toCloud', { folder: action.folder, attach });
      if (action.folder || attach) op.beginRequestId = nextId(dev, 'u');
      return true;
    }
    case 'cancelToCloud': {
      if (action.conversationId === undefined || action.conversationId === activeConvOf(dev)) {
        const target = queue.find((o) => o.kind === 'toCloud' && o.copyId === null);
        if (target && !revokeOf(dev, target) && target.resolved === null && (!target.asked ? sameLine(dev, target) : onLine(dev, target))) {
          if (!target.asked) {
            undoPackage(dev, target);
            return true;
          }
          openOp(dev, 'revoke', { targetOp: target.id, targetKind: 'toCloud', targetRequestId: target.requestId, epoch: target.epoch, pairing: target.pairing, basis: target.epoch });
          return true;
        }
      }
      const copyOp = allQueueOps(dev).find(
        (o) =>
          o.kind === 'toCloud' &&
          o.copyId !== null &&
          o.resolved === null &&
          (action.conversationId === undefined || o.conversationId === action.conversationId) &&
          (onLine(dev, o) ? !revokeOf(dev, o) : true),
      );
      if (!copyOp) return false;
      if (!copyOp.asked) {
        undoPackage(dev, copyOp);
        return true;
      }
      if (onLine(dev, copyOp)) {
        openOp(dev, 'revoke', {
          conversationId: copyOp.conversationId,
          copyId: copyOp.copyId,
          targetOp: copyOp.id,
          targetKind: 'toCloud',
          targetRequestId: copyOp.requestId,
          epoch: copyOp.epoch,
          pairing: copyOp.pairing,
          basis: copyOp.epoch,
        });
        return true;
      }
      const existingRev = revokeOf(dev, copyOp);
      if (existingRev) existingRev.closed = true;
      const cp = dev.copies.find((c) => c.id === copyOp.copyId);
      const restored = restoreSavedCopyHandoffDrafts(dev, cp, copyOp, true);
      if (!cp && (restored.length > 0 || (copyOp.pkg?.ledger.length ?? 0) > 0 || Boolean(copyOp.pkg?.goal))) {
        saveToCopy(dev, [...(copyOp.pkg?.ledger ?? [])], restored, null, Boolean(copyOp.pkg?.goal));
      }
      copyOp.resolved = 'cancelled';
      copyOp.closed = true;
      if (sameLine(dev, copyOp)) {
        openOp(dev, 'revoke', {
          conversationId: copyOp.conversationId,
          copyId: copyOp.copyId,
          targetOp: null,
          targetKind: 'toCloud',
          targetRequestId: copyOp.requestId,
          pkg: copyOp.pkg,
          savedDrafts: copyOp.savedDrafts,
          resolved: 'offlineCancelToCloud',
          epoch: copyOp.epoch,
          pairing: copyOp.pairing,
          basis: copyOp.epoch,
        });
      }
      return true;
    }
    case 'moveBack': {
      if (!inCloudCopy(dev) || queue.length > 0) return false;
      openOp(dev, 'toDevice', { state: 'requested', completeRequestId: nextId(dev, 'c') });
      return true;
    }
    case 'cancelMove': {
      const target = queue.find((o) => o.kind === 'toDevice');
      if (!target || target.state === 'concluded' || revokeOf(dev, target) || target.resolved !== null || (!onLine(dev, target) && !(!target.asked && sameLine(dev, target)))) return false;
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
        openOp(dev, 'revoke', { targetOp: o.id, targetKind: 'input', targetRequestId: o.requestId, sourceKind: sentAs(o), messageId: o.messageId, mode: 'ifNotCommitted', then: 'return' });
      }
      // The stop names the run the copy shows, also when it shows none.
      openOp(dev, 'stopTask', { seen: dev.copy!.run });
      return true;
    }
    case 'heldToReturned': {
      // On the handover's live data line, receipt is confirmed to the server before an input is returned or dropped (§2.1.1).
      const row = dev.held.find((h) => h.state === 'held' && ready(h) && h.acknowledged);
      if (!row) return false;
      if (row.attachments && row.files && !hasCopy(dev, row.messageId)) keepCopy(dev, row.messageId);
      dev.held = dev.held.filter((h) => h !== row);
      dev.returned.push({ messageId: row.messageId, attachments: row.attachments, attachmentsComplete: ready(row), mayHaveRun: false });
      if (!(dev.copy?.ledger ?? []).includes(row.messageId)) {
        forget(dev, row.messageId);
      }
      return true;
    }
    case 'sendReturned': {
      const targetSavedCopy =
        action.conversationId !== undefined && dev.copies.some((c) => c.id === action.conversationId);
      const row = targetSavedCopy ? undefined : dev.returned[0];
      if (row) {
        if (action.to !== 'local' && inCloudCopy(dev) && !blocksSending(dev) && dev.conn !== 'away') {
          dev.returned = dev.returned.slice(1);
          const messageId = nextId(dev, 'm');
          dev.lastMessageId = messageId;
          noteSeen(dev, messageId);
          const attach = row.attachments && row.attachmentsComplete;
          dev.messages.push({ messageId, mark: 'sending', attachments: attach, large: false });
          const op = openOp(dev, 'followUp', { messageId, attach });
          if (attach) {
            op.beginRequestId = nextId(dev, 'u');
            keepCopy(dev, messageId);
          }
          releaseAttachmentCopyIfUnused(dev, row.messageId);
          return true;
        }
        const copy = dev.copy;
        if (
          copy !== null &&
          copy.writable &&
          (!copy.linked || copyCurrent(dev)) &&
          !queue.some((o) => o.kind === 'toCloud' || o.kind === 'deleteConversation')
        ) {
          dev.returned = dev.returned.slice(1);
          const messageId = nextId(dev, 'm');
          dev.lastMessageId = messageId;
          noteSeen(dev, messageId);
          const attach = row.attachments && row.attachmentsComplete;
          if (attach && !hasCopy(dev, messageId)) keepCopy(dev, messageId);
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
          releaseAttachmentCopyIfUnused(dev, row.messageId);
          return true;
        }
        if (action.to === undefined && action.conversationId === undefined) return false;
      }

      const cp = dev.copies.find(
        (c) =>
          (action.conversationId === undefined || c.id === action.conversationId) &&
          c.returned.length > 0 &&
          c.running === null &&
          !dev.ops.some((o) => !o.closed && o.copyId === c.id && o.kind === 'toCloud'),
      );
      if (!cp || localWorkOpen(dev)) return false;
      const draft = cp.returned[0];
      cp.returned = cp.returned.slice(1);
      cp.consumedOrigins = [...(cp.consumedOrigins ?? []), draft.messageId];
      if (!dev.consumedDrafts.includes(draft.messageId)) dev.consumedDrafts.push(draft.messageId);
      const messageId = nextId(dev, 'm');
      dev.lastMessageId = messageId;
      const attach = draft.attachments && draft.attachmentsComplete;
      const hadIncomplete = draft.attachments && !draft.attachmentsComplete;
      if (attach && !hasCopy(dev, messageId)) keepCopy(dev, messageId);
      cp.running = {
        messageId,
        attachments: attach,
        state: 'permit',
        finalized: false,
        ...(hadIncomplete ? { hadIncompleteAttachments: true } : {}),
      };
      releaseAttachmentCopyIfUnused(dev, draft.messageId);
      return true;
    }
    case 'dropReturned': {
      const targetSavedCopy =
        action.conversationId !== undefined && dev.copies.some((c) => c.id === action.conversationId);
      if (!targetSavedCopy && dev.returned.length > 0) {
        const dropped = dev.returned[0];
        dev.returned = dev.returned.slice(1);
        releaseAttachmentCopyIfUnused(dev, dropped.messageId);
        return true;
      }
      const cp = dev.copies.find(
        (c) =>
          (action.conversationId === undefined || c.id === action.conversationId) &&
          c.returned.length > 0 &&
          !dev.ops.some((o) => !o.closed && o.copyId === c.id && o.kind === 'toCloud'),
      );
      if (!cp) return false;
      const dropped = cp.returned[0];
      cp.returned = cp.returned.slice(1);
      if (!dev.consumedDrafts.includes(dropped.messageId)) dev.consumedDrafts.push(dropped.messageId);
      releaseAttachmentCopyIfUnused(dev, dropped.messageId);
      return true;
    }
    case 'deleteCopy': {
      const idx = dev.copies.findIndex(
        (c) => (action.copyId === undefined || c.id === action.copyId) && c.running === null,
      );
      if (idx === -1) return false;
      const removed = dev.copies[idx];
      dev.copies.splice(idx, 1);
      for (const orig of removed.consumedOrigins ?? []) {
        if (!dev.consumedDrafts.includes(orig)) dev.consumedDrafts.push(orig);
      }
      for (const r of removed.returned) {
        if (!dev.consumedDrafts.includes(r.messageId)) dev.consumedDrafts.push(r.messageId);
      }
      for (const so of allQueueOps(dev).filter((o) => o.copyId === removed.id)) {
        if (so.kind === 'revoke') {
          if (so.resolved === 'offlineCancelToCloud') {
            if (sameLine(dev, so)) so.resolved = 'deleteCopyHandoff';
            else so.closed = true;
          } else if (!sameLine(dev, so)) {
            so.closed = true;
          }
          continue;
        }
        if (so.kind === 'toCloud') {
          if (!so.asked) {
            giveUpUpload(dev, so);
            so.closed = true;
            continue;
          }
          const existingRev = revokeOf(dev, so);
          if (existingRev) existingRev.closed = true;
          so.resolved = 'deletedCopy';
          so.closed = true;
          if (sameLine(dev, so)) {
            openOp(dev, 'revoke', {
              conversationId: so.conversationId,
              copyId: removed.id,
              targetOp: null,
              targetKind: 'toCloud',
              targetRequestId: so.requestId,
              pkg: so.pkg,
              savedDrafts: so.savedDrafts,
              resolved: 'deleteCopyHandoff',
              epoch: so.epoch,
              pairing: so.pairing,
              basis: so.epoch,
            });
          }
        }
      }
      pruneAttachmentCopies(dev);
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
      if (row.wasInterrupted) {
        dev.consented[row.messageId] = (dev.consented[row.messageId] ?? 0) + 1;
      }
      row.state = 'dispatching';
      return true;
    }
    case 'localStart': {
      const op = dev.ops.find((o) => !o.closed && o.kind === 'localRun' && o.state === 'permit');
      if (op?.messageId) {
        withConversationSlot(dev, op.conversationId, () => {
          op.state = 'running';
          dev.execs[op.messageId!] = (dev.execs[op.messageId!] ?? 0) + 1;
          if (dev.copy && !dev.copy.ledger.includes(op.messageId!)) {
            dev.copy = { ...dev.copy, ledger: [...dev.copy.ledger, op.messageId!] };
          }
        });
        return true;
      }
      const slotIds = ['this', ...Object.keys(dev.extra).sort()];
      for (const cid of slotIds) {
        const startedInSlot = withConversationSlot(dev, cid, () => {
          const row = dev.held.find((h) => h.state === 'dispatching' && !h.registered);
          if (!row) return false;
          row.registered = true;
          dev.execs[row.messageId] = (dev.execs[row.messageId] ?? 0) + 1;
          // The run writes its message into the conversation when it registers.
          if (dev.copy && !dev.copy.ledger.includes(row.messageId)) {
            dev.copy = { ...dev.copy, ledger: [...dev.copy.ledger, row.messageId] };
          }
          return true;
        });
        if (startedInSlot) return true;
      }
      const cp = dev.copies.find((c) => c.running?.state === 'permit');
      if (cp?.running) {
        const messageId = cp.running.messageId;
        cp.running = { ...cp.running, state: 'running' };
        if (!cp.ledger.includes(messageId)) cp.ledger = [...cp.ledger, messageId];
        dev.execs[messageId] = (dev.execs[messageId] ?? 0) + 1;
        return true;
      }
      return false;
    }
    case 'localClose': {
      // The executor saves the final state of the run and marks it as its own, before the record closes.
      const op = dev.ops.find((o) => !o.closed && o.kind === 'localRun' && o.state === 'running' && !o.finalized);
      if (op) {
        op.finalized = true;
        return true;
      }
      const slotIds = ['this', ...Object.keys(dev.extra).sort()];
      for (const cid of slotIds) {
        const closedInSlot = withConversationSlot(dev, cid, () => {
          const row = dev.held.find((h) => h.state === 'dispatching' && h.registered && !h.finalized);
          if (!row) return false;
          row.finalized = true;
          return true;
        });
        if (closedInSlot) return true;
      }
      const cp = dev.copies.find((c) => c.running?.state === 'running' && !c.running.finalized);
      if (cp?.running) {
        cp.running = { ...cp.running, finalized: true };
        return true;
      }
      return false;
    }
    case 'localFinish': {
      const op = dev.ops.find((o) => !o.closed && o.kind === 'localRun' && o.state === 'running');
      if (op) {
        op.finalized = true;
        op.closed = true;
        return true;
      }
      const slotIds = ['this', ...Object.keys(dev.extra).sort()];
      for (const cid of slotIds) {
        const finishedInSlot = withConversationSlot(dev, cid, () => {
          const row = dev.held.find((h) => h.state === 'dispatching' && h.registered);
          if (!row) return false;
          dev.held = dev.held.filter((h) => h !== row);
          return true;
        });
        if (finishedInSlot) return true;
      }
      const cp = dev.copies.find((c) => c.running?.state === 'running');
      if (cp) {
        cp.running = null;
        return true;
      }
      return false;
    }
    case 'quit': {
      let changed = false;
      for (const op of dev.ops) {
        if (op.closed) continue;
        if (op.kind === 'backupSaved' && op.state === 'saving') {
          // The backup file was not written: the record ends and the user is told.
          changed = true;
          op.closed = true;
          dev.notices.push(`backupNotSaved:${op.requestId}`);
        }
      }
      const slotIds = ['this', ...Object.keys(dev.extra).sort()];
      for (const cid of slotIds) {
        withConversationSlot(dev, cid, () => {
          if (dev.reading !== null) {
            changed = true;
            dev.reading = null;
          }
          let interrupted = false;
          for (const op of dev.ops) {
            if (op.closed || op.kind !== 'localRun' || op.conversationId !== cid) continue;
            changed = true;
            op.closed = true;
            if (op.state === 'permit') {
              const agreed = op.messageId !== null && (dev.consented[op.messageId] ?? 0) > 0;
              if (agreed) dropConsent(dev, op.messageId!);
              const lastCreate = [...dev.ops].reverse().find((o) => o.kind === 'createTask' && o.conversationId === cid && o.messageId === op.messageId);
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
            if (!h.registered) {
              if (h.wasInterrupted && (dev.consented[h.messageId] ?? 0) > 0) dropConsent(dev, h.messageId);
              h.state = 'held';
            }
            if (!h.finalized) interrupted = true;
          }
          dev.held = dev.held.filter((h) => !(h.state === 'dispatching' && h.registered));
          // After an interruption nothing continues by itself.
          if (interrupted) for (const h of dev.held) h.auto = false;
        });
      }
      for (const cp of dev.copies) {
        if (!cp.running) continue;
        changed = true;
        if (cp.running.state === 'permit') {
          if (cp.running.hadIncompleteAttachments) {
            if (!dev.cutOff.includes(cp.running.messageId)) dev.cutOff.push(cp.running.messageId);
            cp.returned = [{ messageId: cp.running.messageId, attachments: true, attachmentsComplete: false, mayHaveRun: false }, ...cp.returned];
          } else {
            cp.returned = [{ messageId: cp.running.messageId, attachments: cp.running.attachments, attachmentsComplete: true, mayHaveRun: false }, ...cp.returned];
          }
        }
        cp.running = null;
      }
      return changed;
    }
    default:
      return false;
  }
}

/** What a computer does with the list entry of each conversation. */
export function onList(
  dev: Device,
  exists: boolean,
  now: Now,
  extra?: Record<string, { exists: boolean; now: Now }>,
  convId = 'this',
): void {
  if (convId !== 'this') {
    withConversationSlot(dev, convId, () => onListSlot(dev, exists, now));
    return;
  }
  withConversationSlot(dev, 'this', () => onListSlot(dev, exists, now));
  const extraIds = new Set<string>([...Object.keys(extra ?? {}), ...Object.keys(dev.extra)]);
  const missingNow: Now = {
    seq: 0,
    contentRevision: 0,
    locationRevision: 0,
    writer: 'none',
    fromBackup: false,
    paused: false,
    deleted: false,
  };
  for (const cid of [...extraIds].sort()) {
    const entry = extra?.[cid];
    if (entry) {
      withConversationSlot(dev, cid, () => onListSlot(dev, entry.exists, entry.now));
    } else {
      withConversationSlot(dev, cid, () => onListSlot(dev, false, missingNow));
    }
  }
}

function onListSlot(dev: Device, exists: boolean, now: Now): void {
  // An answer older than one already seen on this data line tells nothing new.
  if (older(dev, now)) return;
  noteNewest(dev, now);
  dev.listed = { exists, now };
  followList(dev, exists, now);
  // A conversation the server holds while the copy here is detached from it is listed as one of its own (§6.1).
  refreshOtherConversation(dev);
}

function reconcileReadOnlyCopy(dev: Device, roCopy: Copy | null, snapshot: Pick<Snapshot, 'ledger' | 'inputs'> | null): void {
  if (!roCopy || !roCopy.linked || roCopy.writable) return;
  let ledgerChanged = false;
  if (roCopy.ledger.length > 0) {
    let orderMatches = snapshot !== null;
    if (snapshot !== null) {
      let prev = -1;
      for (const m of roCopy.ledger) {
        // The user ran the conversation again from this message or an earlier one.
        if (snapshot.inputs.some((i) => i.messageId === m && i.removed)) continue;
        const idx = snapshot.ledger.indexOf(m);
        if (idx === -1 || idx <= prev) {
          orderMatches = false;
          break;
        }
        prev = idx;
      }
    }
    if (!orderMatches) ledgerChanged = true;
  }

  const rawDrafts: Returned[] = [];
  const curConv = activeConvOf(dev);
  const sourceConvPart = curConv !== 'this' ? { sourceConversationId: curConv } : {};
  for (const i of roCopy.inputs) {
    if (
      !i.content ||
      i.state === 'withdrawn' ||
      i.state === 'done' ||
      (i.state === 'handed' && i.received) ||
      roCopy.ledger.includes(i.messageId)
    ) {
      continue;
    }
    const stillOnServer =
      snapshot !== null &&
      (snapshot.ledger.includes(i.messageId) ||
        snapshot.inputs.some((x) => x.messageId === i.messageId && x.state !== 'withdrawn'));
    if (stillOnServer) continue;
    const complete = !i.attachments || hasLocalAttachment(dev, i.messageId);
    if (i.attachments && !complete && !dev.cutOff.includes(i.messageId)) dev.cutOff.push(i.messageId);
    if (i.attachments && complete && !hasCopy(dev, i.messageId) && hasOriginalFile(dev, i.messageId)) keepCopy(dev, i.messageId);
    rawDrafts.push({
      messageId: i.messageId,
      attachments: i.attachments,
      attachmentsComplete: complete,
      mayHaveRun: true,
      ...sourceConvPart,
    });
  }
  for (const s of roCopy.sent) {
    if (roCopy.ledger.includes(s.messageId) || rawDrafts.some((d) => d.messageId === s.messageId)) continue;
    const stillOnServer =
      snapshot !== null &&
      (snapshot.ledger.includes(s.messageId) ||
        snapshot.inputs.some((x) => x.messageId === s.messageId && x.state !== 'withdrawn'));
    if (stillOnServer) continue;
    const att =
      Boolean(s.attachments) ||
      hasLocalAttachment(dev, s.messageId) ||
      dev.messages.some((m) => m.messageId === s.messageId && m.attachments);
    const complete = !att || hasLocalAttachment(dev, s.messageId);
    if (att && !complete && !dev.cutOff.includes(s.messageId)) dev.cutOff.push(s.messageId);
    if (att && complete && !hasCopy(dev, s.messageId) && hasOriginalFile(dev, s.messageId)) keepCopy(dev, s.messageId);
    rawDrafts.push({
      messageId: s.messageId,
      attachments: att,
      attachmentsComplete: complete,
      mayHaveRun: true,
      ...sourceConvPart,
    });
  }
  const drafts = sortDraftsByOrder(rawDrafts, dev.seenOrder);

  if (!ledgerChanged && drafts.length === 0) return;

  const companion = roCopy.companionCopyId ? dev.copies.find((c) => c.id === roCopy.companionCopyId) : undefined;
  const canMergeIntoCompanion =
    companion !== undefined &&
    companion.running === null &&
    (companion.consumedOrigins ?? []).length === 0 &&
    !dev.ops.some((o) => !o.closed && o.copyId === companion.id) &&
    roCopy.companionBaseLedger !== undefined &&
    companion.ledger.length === roCopy.companionBaseLedger.length &&
    companion.ledger.every((m, idx) => m === roCopy.companionBaseLedger![idx]) &&
    roCopy.ledger.every((m) => companion.ledger.includes(m));

  if (canMergeIntoCompanion && companion !== undefined) {
    const newDrafts = drafts.filter(
      (d) =>
        !companion.ledger.includes(d.messageId) &&
        !companion.returned.some((r) => r.messageId === d.messageId) &&
        !dev.consumedDrafts.includes(d.messageId),
    );
    if (newDrafts.length > 0) {
      companion.returned = sortDraftsByOrder([...companion.returned, ...newDrafts], dev.seenOrder);
    }
    return;
  }

  saveToCopy(dev, [...roCopy.ledger], drafts, null, false);
}

function saveWritableBeforeLoss(dev: Device, currentCopy: Copy): void {
  const ownGoal = Boolean(currentCopy.goal && (currentCopy.writable || currentCopy.goalMine));
  if (currentCopy.ledger.length > 0 || dev.held.length > 0 || dev.returned.length > 0 || ownGoal) {
    const rawDrafts: Returned[] = [
      ...dev.returned.map((r) => ({ ...r })),
      ...dev.held.map((h) => ({
        messageId: h.messageId,
        attachments: h.attachments,
        attachmentsComplete: ready(h) || hasLocalAttachment(dev, h.messageId),
        mayHaveRun: false,
      })),
    ];
    const drafts = sortDraftsByOrder(rawDrafts, dev.seenOrder);
    for (const d of drafts) {
      if (d.attachments && !d.attachmentsComplete && !dev.cutOff.includes(d.messageId)) dev.cutOff.push(d.messageId);
      if (d.attachments && d.attachmentsComplete && !hasCopy(dev, d.messageId) && hasOriginalFile(dev, d.messageId)) keepCopy(dev, d.messageId);
    }
    saveToCopy(dev, [...currentCopy.ledger], drafts, null, ownGoal);
    const savedHeldIds = new Set(dev.held.map((h) => h.messageId));
    dev.held = [];
    dev.returned = [];
    dev.messages = dev.messages.filter((m) => !(savedHeldIds.has(m.messageId) && m.mark === 'local' && !currentCopy.ledger.includes(m.messageId)));
  }
}

function followList(dev: Device, exists: boolean, now: Now): void {
  // While records are open, their answers decide what becomes of the conversation here.
  if (queueOps(dev).length > 0) return;
  const copy = dev.copy;
  if (!exists || now.deleted) {
    if (copy && copy.linked && !copy.writable && !copyCurrent(dev)) {
      reconcileReadOnlyCopy(dev, copy, null);
      dev.copy = null;
    }
    if (dev.otherCopy !== null && !otherCurrent(dev)) {
      reconcileReadOnlyCopy(dev, dev.otherCopy, null);
      dev.otherCopy = null;
    }
    if (now.deleted) {
      dropCopyOfDeleted(dev);
    } else {
      if (dev.copy?.linked) dev.copy = null;
      if (dev.copy === null && dev.held.length === 0 && dev.returned.length === 0) {
        dev.messages = [];
      }
      pruneAttachmentCopies(dev, activeConvOf(dev));
    }
    return;
  }
  const currentCopy = dev.copy;
  if (!currentCopy || !currentCopy.linked || !currentCopy.writable) return;
  if (copyCurrent(dev) && now.writer === 'caller' && now.locationRevision === currentCopy.locationRevision) {
    dev.copy = { ...currentCopy, paused: now.paused };
  } else if (now.writer === 'none') {
    dev.copy = { ...currentCopy, linked: false };
  } else {
    // Another side now writes the cloud conversation; save any unsent local writable work before reading the server snapshot.
    saveWritableBeforeLoss(dev, currentCopy);
    dev.copy = { ...currentCopy, writable: false, epoch: dev.epoch, pairing: dev.pairing, paused: now.paused };
  }
}

export function wantsRead(dev: Device, convId = activeConvOf(dev)): boolean {
  if (convId !== activeConvOf(dev)) return withConversationSlot(dev, convId, () => wantsRead(dev, convId));
  if (dev.conn !== 'home' || dev.unpaired || dev.knownDeleted || !dev.listed || !dev.listed.exists) return false;
  if (queueOps(dev).length > 0 || localWorkOpen(dev)) return false;
  const copy = dev.copy;
  if (copy && !copy.linked) {
    if (!dev.otherConversation) return false;
    if (dev.reading) return true;
    const other = dev.otherCopy;
    if (!other || other.staleAfterLineChange || other.epoch !== dev.epoch || other.pairing !== dev.pairing || !other.version) return true;
    return other.version.seq !== dev.listed.now.seq || other.version.contentRevision !== dev.listed.now.contentRevision;
  }
  if (copy?.writable) return false;
  if (dev.reading) return true;
  if (!copy || copy.staleAfterLineChange || copy.epoch !== dev.epoch || copy.pairing !== dev.pairing || !copy.version) return true;
  return copy.version.seq !== dev.listed.now.seq || copy.version.contentRevision !== dev.listed.now.contentRevision;
}

/** Handles one answer of the snapshot read of the part at `offset`. Returns whether a snapshot was installed. */
export function onChunk(dev: Device, offset: number, answer: Answer, convId = activeConvOf(dev)): boolean {
  if (convId !== activeConvOf(dev)) return withConversationSlot(dev, convId, () => onChunk(dev, offset, answer, convId));
  const queued = queueOps(dev).length > 0;
  if (answer.type === 'error') {
    if (answer.code === 'notPaired') noteUnpaired(dev);
    if (answer.code === 'deleted' && !queued) {
      if (dev.copy && dev.copy.linked && !dev.copy.writable && !copyCurrent(dev)) {
        reconcileReadOnlyCopy(dev, dev.copy, null);
        dev.copy = null;
      }
      if (dev.otherCopy !== null && !otherCurrent(dev)) {
        reconcileReadOnlyCopy(dev, dev.otherCopy, null);
        dev.otherCopy = null;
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
  return install(dev, snapshot);
}

function install(dev: Device, snapshot: Snapshot): boolean {
  const now = snapshot.now;
  const forOther = dev.copy !== null && !dev.copy.linked;
  if (forOther) {
    if (dev.otherCopy !== null && !otherCurrent(dev)) {
      reconcileReadOnlyCopy(dev, dev.otherCopy, snapshot);
    }
  } else {
    if (dev.copy !== null && dev.copy.linked && !dev.copy.writable && !copyCurrent(dev)) {
      reconcileReadOnlyCopy(dev, dev.copy, snapshot);
    }
    if (dev.otherCopy !== null) {
      reconcileReadOnlyCopy(dev, dev.otherCopy, snapshot);
      dev.otherCopy = null;
    }
    // Keep local writable content on the same data line when this computer is still the writer at the same locationRevision (§2.1.1).
    if (dev.copy !== null && dev.copy.linked && dev.copy.writable && copyCurrent(dev)) {
      if (now.writer === 'caller' && now.locationRevision === dev.copy.locationRevision) {
        return false;
      }
      saveWritableBeforeLoss(dev, dev.copy);
    }
  }
  const orderedSnapInputs = [...snapshot.inputs]
    .filter((i) => i.state !== 'withdrawn' && !i.removed)
    .sort((a, b) => a.position - b.position)
    .map((i) => i.messageId);
  if (!forOther) {
    syncAuthoritativeOrder(dev, [...snapshot.ledger, ...orderedSnapInputs]);
  } else {
    noteSeen(dev, ...snapshot.ledger, ...orderedSnapInputs);
  }
  const reclaimedGoal =
    !forOther &&
    now.writer === 'caller' &&
    dev.copy !== null &&
    dev.copy.linked &&
    !dev.copy.writable &&
    dev.copy.goal;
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
    goal: snapshot.goal || reclaimedGoal,
    goalMine: Boolean(snapshot.goalMine) || reclaimedGoal,
    paused: now.paused,
    installedPackage: forOther ? null : (dev.copy?.installedPackage ?? null),
    mirrorSent: false,
    // A message the server accepted after the version read is not in it yet.
    sent: forOther ? [] : (dev.copy?.sent ?? []).filter((e) => e.at > snapshot.version.seq),
  };
  if (forOther) dev.otherCopy = built;
  else dev.copy = built;
  // Inputs handed to this computer whose answer never arrived are taken from the snapshot.
  if (!forOther && built.writable) {
    for (const i of snapshot.inputs) {
      if (i.state === 'handed' && i.holder === dev.id && !i.received && i.content && i.handoff !== null) {
        const key = tookKey(i.handoff, i.messageId);
        if (
          !dev.took.includes(key) &&
          (dev.consumedDrafts.includes(i.messageId) ||
            dev.copies.some(
              (cp) =>
                cp.ledger.includes(i.messageId) ||
                cp.running?.messageId === i.messageId ||
                Boolean(cp.consumedOrigins?.includes(i.messageId)) ||
                cp.returned.some((r) => r.messageId === i.messageId),
            ))
        ) {
          dev.took.push(key);
          continue;
        }
        hold(
          dev,
          [{ messageId: i.messageId, attachments: i.attachments, skipped: false, ...(i.wasInterrupted ? { wasInterrupted: true } : {}) }],
          i.handoff,
          false,
        );
      }
    }
  }
  // An attachment copy stays until no draft, local run or active input references it and the server confirmed a final state (§2.1.1).
  dev.attachmentCopies = dev.attachmentCopies.filter(({ messageId }) => {
    const confirmedFinalHere =
      snapshot.ledger.includes(messageId) ||
      snapshot.inputs.some((i) => i.messageId === messageId && (i.state === 'withdrawn' || i.removed));
    if (confirmedFinalHere) {
      return isAttachmentReferenced(dev, messageId, activeConvOf(dev));
    }
    return true;
  });
  return true;
}

/** The server gave this computer the conversation, with the inputs handed to it and not received yet (design §3.5, Q8). */
export function takeReclaimed(dev: Device, now: Now, handed: HandedInput[], convId = activeConvOf(dev)): string | null {
  if (convId !== activeConvOf(dev)) return withConversationSlot(dev, convId, () => takeReclaimed(dev, now, handed, convId));
  for (const h of handed) {
    if (!h.content) return `reclaim handed ${h.messageId} without its body`;
  }
  noteSeen(dev, ...handed.map((h) => h.messageId));
  const finished = (dev.copy?.inputs ?? [])
    .filter((i) => i.state === 'done' && !handed.some((h) => h.messageId === i.messageId));
  dev.copy = {
    ...dev.copy!,
    writable: true,
    epoch: dev.epoch,
    pairing: dev.pairing,
    version: { seq: now.seq, contentRevision: now.contentRevision },
    locationRevision: now.locationRevision,
    installedPackage: null,
    run: null,
    goal: Boolean(dev.copy?.goal),
    goalMine: Boolean(dev.copy?.goal),
    paused: now.paused,
    // What it shows beside the message file: inputs it still has to confirm.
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
        ...(h.wasInterrupted ? { wasInterrupted: true } : {}),
      })),
    ],
  };
  // Reclaimed inputs wait here for the user.
  for (const h of handed) {
    hold(
      dev,
      [{ messageId: h.messageId, attachments: h.attachments, skipped: true, ...(h.wasInterrupted ? { wasInterrupted: true } : {}) }],
      h.handoff,
      false,
    );
  }
  return null;
}

function shownFromCopy(copy: Copy | null): Array<{ messageId: string; label: ShownLabel }> {
  const shown: Array<{ messageId: string; label: ShownLabel }> = (copy?.ledger ?? []).map((messageId) => ({ messageId, label: 'message' }));
  const has = (id: string): boolean => shown.some((s) => s.messageId === id);
  for (const i of copy?.inputs ?? []) {
    if (has(i.messageId) || i.removed) continue;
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
 * this computer's records, and the inputs waiting on this computer. Local data is never hidden while offline or away (§2.1.1).
 */
export function shownMessages(dev: Device, convId = activeConvOf(dev)): Array<{ messageId: string; label: ShownLabel }> {
  const curConv = activeConvOf(dev);
  if (convId !== curConv) return withConversationSlot(dev, convId, () => shownMessages(dev, convId));
  const shown = shownFromCopy(dev.copy);
  const has = (id: string): boolean => shown.some((s) => s.messageId === id);
  for (const m of dev.messages) {
    if (has(m.messageId)) continue;
    if (m.mark === 'sending') shown.push({ messageId: m.messageId, label: 'sending' });
    else if (m.mark !== 'cloud') shown.push({ messageId: m.messageId, label: m.mark });
    else if (dev.ops.some((o) => !o.closed && o.conversationId === curConv && o.messageId === m.messageId)) {
      shown.push({ messageId: m.messageId, label: 'message' });
    }
  }
  const waiting = [
    ...dev.held.map((h) => h.messageId),
    ...dev.ops.filter((o) => !o.closed && o.conversationId === curConv && o.copyId === null).flatMap(packed),
  ];
  for (const id of waiting) if (!has(id)) shown.push({ messageId: id, label: 'waiting' });
  return shown;
}

/** What the beside-listed cloud conversation (`{title}（云端）`) shows, from the snapshot this computer last read. */
export function otherShownMessages(dev: Device, convId = activeConvOf(dev)): Array<{ messageId: string; label: ShownLabel }> {
  if (convId !== activeConvOf(dev)) return withConversationSlot(dev, convId, () => otherShownMessages(dev, convId));
  if (!dev.otherConversation) return [];
  return shownFromCopy(dev.otherCopy);
}

/**
 * Whether the sidebar lists any conversation or saved local copy: a copy linked to a cloud conversation or a
 * beside-listed cloud conversation (never hidden while offline or away), a saved local copy (including a goal-only copy),
 * or any local conversation showing a message.
 */
export function inSidebar(dev: Device): boolean {
  if (
    dev.copies.some(
      (cp) =>
        cp.ledger.length > 0 ||
        cp.returned.length > 0 ||
        cp.running !== null ||
        cp.goalPaused ||
        dev.ops.some((o) => !o.closed && o.copyId === cp.id && o.kind === 'toCloud'),
    )
  ) {
    return true;
  }
  for (const [cid, sl] of allSlotsOf(dev)) {
    if (sl.copy?.linked || sl.otherConversation) return true;
    if (sl.copy?.writable && sl.copy.goal) return true;
    if (shownMessages(dev, cid).length > 0) return true;
  }
  return false;
}

/** Inputs a snapshot handed over that this computer stored and still has to acknowledge. */
export function unacknowledged(dev: Device, convId = activeConvOf(dev)): SnapshotInput[] {
  if (convId !== activeConvOf(dev)) return withConversationSlot(dev, convId, () => unacknowledged(dev, convId));
  const shown = [...(dev.copy?.inputs ?? []), ...(dev.otherCopy?.inputs ?? [])];
  return shown.filter((i) => i.state === 'handed' && i.holder === dev.id && !i.received && i.handoff !== null && dev.took.includes(tookKey(i.handoff, i.messageId)));
}

/** The next request that acknowledges what a handover gave this computer, fetching attachments first, or null. */
export function acknowledgement(dev: Device, convId = activeConvOf(dev)): Request | null {
  if (convId !== activeConvOf(dev)) return withConversationSlot(dev, convId, () => acknowledgement(dev, convId));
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
