import {
  acknowledgement,
  act,
  apartOp,
  copyCurrent,
  detach,
  drive,
  driveUpload,
  emptyDevice,
  extraConversationIds,
  headOp,
  inSavedCopy,
  inSidebar,
  isConfirmedDelete,
  listApart,
  nextId,
  noteUnpaired,
  onAnswer,
  onChunk,
  onLine,
  onLineChange,
  onList,
  otherCurrent,
  otherShownMessages,
  queueOps,
  saveConclusion,
  shownMessages,
  allQueueOps,
  takeFiles,
  takeReclaimed,
  tookKey,
  wantsRead,
  withConversationSlot,
} from './desktop.ts';
import { canRun, canRunConv, clone, emptyConversation, emptyServer, handle, hasPermit, isCommand, serverEvent } from './server.ts';
import { DAY, DEVICES, HOUR, WEEK } from './types.ts';
import type {
  Action,
  Answer,
  Conversation,
  Device,
  DeviceId,
  Envelope,
  Input,
  LineGuard,
  Now,
  PreChangeContent,
  PreChangeOrder,
  Request,
  Saved,
  Server,
  ServerEvent,
  SyncKind,
  Truth,
  World,
} from './types.ts';

export function emptyWorld(): World {
  return {
    server: emptyServer(),
    devices: { A: emptyDevice('A'), B: emptyDevice('B') },
    requests: [],
    replies: [],
    stable: {},
    deletedEpoch: null,
    deletedExtraEpochs: {},
    violations: [],
    lastAnswer: null,
    attached: [],
    everInLedger: [],
    rerunRemoved: [],
    history: [],
    truths: { A: null, B: null },
    extraTruths: { A: {}, B: {} },
    packages: {},
    promised: [],
    goalWaits: false,
    waitHeld: [],
    waitPaused: [],
    changeSeq: 0,
    lineGuards: [],
    preChange: [],
    preChangeOrders: [],
    totalExecs: { A: {}, B: {} },
    fromSavedCopy: [],
    originals: { A: [], B: [] },
    deviceFiles: { A: [], B: [] },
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

function mapPreChange(list: PreChangeContent[], fn: (item: PreChangeContent) => PreChangeContent): PreChangeContent[] {
  let out: PreChangeContent[] | null = null;
  for (let i = 0; i < list.length; i += 1) {
    const next = fn(list[i]);
    if (next !== list[i]) {
      if (out === null) out = list.slice(0, i);
      out.push(next);
    } else if (out !== null) {
      out.push(list[i]);
    }
  }
  return out ?? list;
}

/** What an answer has to say about the conversation, read from the server by this file alone. */
function truthNow(s: Server, device: DeviceId, convId = 'this'): Now {
  const c = convId === 'this' ? s.conv : (s.spawned[convId] ?? emptyConversation());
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
    paused: c.paused,
    deleted: w.at === 'deleted',
  };
}

/** The inputs a copy has to show beside the message file: every one the conversation accepted outside the message file. */
function shownTruth(c: Conversation, leave: (i: Input) => boolean): Truth['inputs'] {
  return c.inputs
    .filter((i) => !c.ledger.includes(i.messageId) && !i.hidden && !leave(i))
    .sort((a, b) => a.position - b.position)
    .map((i) => ({ messageId: i.messageId, state: i.state }));
}

/** What a snapshot built now for the device has to hold. */
function snapshotTruth(s: Server, device: DeviceId, convId = 'this'): Truth {
  const c = convId === 'this' ? s.conv : (s.spawned[convId] ?? emptyConversation());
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

function packageKey(device: DeviceId, requestId: string, packageVersion: number | null, convId = 'this'): string {
  return convId === 'this' ? `${device}:${requestId}:${packageVersion}` : `${convId}:${device}:${requestId}:${packageVersion}`;
}

/** What the package of the move that is now ready has to hold. Who gets which input is known once the move completes. */
function packageTruth(s: Server, convId = 'this'): Truth {
  const c = convId === 'this' ? s.conv : (s.spawned[convId] ?? emptyConversation());
  const heldId = c.run?.messageId ?? null;
  return {
    version: null,
    packageVersion: c.move!.packageVersion,
    ledger: [...c.ledger],
    // The copy shows the conversation as it is once the move is complete: non-ledger held runs move into the manifest, while committed runs become done.
    inputs: shownTruth(
      c,
      (i) =>
        i.state === 'offered' ||
        (i.state === 'started' && i.messageId === heldId && !c.ledger.includes(i.messageId) && !i.hidden && (i.source === 'user' || i.source === 'handoff')),
    ).map((i) => (i.state === 'started' ? { ...i, state: 'done' } : i)),
    given: [],
    run: null,
    goal: c.goal === 'set',
    away: [],
  };
}

/** Compares what a computer installed with what the server held when the snapshot or the package was made. */
function compareTruth(dev: Device, truth: Truth | null, what: string, convId = 'this'): string[] {
  return withConversationSlot(dev, convId, () => {
    const copy = what === 'snapshot' && dev.copy !== null && !dev.copy.linked ? dev.otherCopy : dev.copy;
    if (!truth) return [`I9: ${dev.id} installed a ${what} no server made for it`];
    if (!copy) return [];
    const problems: string[] = [];
    if (truth.packageVersion !== null && copy.installedPackage !== truth.packageVersion) problems.push(`I9: ${dev.id} installed the package ${copy.installedPackage} and the completed one is ${truth.packageVersion}`);
    if (truth.version !== null && JSON.stringify(copy.version) !== JSON.stringify(truth.version)) problems.push(`I9: the ${what} ${dev.id} installed is of the version ${JSON.stringify(copy.version)}, made at ${JSON.stringify(truth.version)}`);
    if (JSON.stringify(copy.ledger) !== JSON.stringify(truth.ledger)) problems.push(`I9: the ${what} ${dev.id} installed has the messages ${copy.ledger.join(',')} and the server had ${truth.ledger.join(',')}`);
    const shown = copy.inputs.map((i) => ({ messageId: i.messageId, state: i.state }));
    if (JSON.stringify(shown) !== JSON.stringify(truth.inputs)) problems.push(`I9: the ${what} ${dev.id} installed shows the inputs ${JSON.stringify(shown)} and the server had ${JSON.stringify(truth.inputs)}`);
    if (truth.version !== null && copy.run !== truth.run) problems.push(`I9: the ${what} ${dev.id} installed shows the run of ${copy.run ?? 'nothing'} and the server ran ${truth.run ?? 'nothing'}`);
    if (copy.goal !== truth.goal && !(what === 'snapshot' && copy.writable && copy.goal && !truth.goal)) {
      problems.push(`I9: the ${what} ${dev.id} installed shows the goal as ${copy.goal} and the server had ${truth.goal}`);
    }
    for (const g of truth.given) {
      if (!dev.took.includes(tookKey(g.handoff, g.messageId))) problems.push(`I9: ${g.messageId} was handed to ${dev.id} and the ${what} did not give it`);
    }
    return problems;
  });
}

/** Checks what one answer of the server has to keep, and records what later answers are compared with. */
function audit(w: World, before: Server, device: DeviceId, opId: string, request: Request, answer: Answer): World {
  const after = w.server;
  const violations = [...w.violations];
  let stable = w.stable;
  let truths = w.truths;
  let extraTruths = w.extraTruths;
  let packages = w.packages;
  let promised = w.promised;
  let goalWaits = w.goalWaits;
  let waitHeld = w.waitHeld;
  let waitPaused = w.waitPaused;
  let lineGuards = w.lineGuards;
  let preChange = w.preChange;
  const convId = 'conversationId' in request && request.conversationId !== undefined ? request.conversationId : 'this';
  const beforeConv = convId === 'this' ? before.conv : (before.spawned[convId] ?? emptyConversation());
  const afterConv = convId === 'this' ? after.conv : (after.spawned[convId] ?? emptyConversation());
  if (request.kind === 'inputsReceived' && answer.type === 'ack' && answer.accepted) {
    const dev = w.devices[device];
    const allOps = DEVICES.flatMap((od) => w.devices[od].ops);
    for (const m of request.messageIds) {
      const fam = descendantIdsOf(w.fromSavedCopy, allOps, m);
      const hadUpload = before.uploads.some((u) => u.conversation === convId && (u.refs.includes(m) || u.messageId === m));
      const hasUpload = after.uploads.some((u) => u.conversation === convId && (u.refs.includes(m) || u.messageId === m));
      const storedInCopies = dev.copies.some(
        (cp) =>
          fam.some((fid) => cp.ledger.includes(fid)) ||
          cp.returned.some((r) => fam.includes(r.messageId) && r.attachmentsComplete) ||
          Boolean(cp.running && fam.includes(cp.running.messageId) && cp.running.attachments) ||
          (Boolean(cp.consumedOrigins?.includes(m)) && fam.some((fid) => cp.ledger.includes(fid) || cp.running?.messageId === fid)),
      );
      const slot = convId === 'this' ? dev : (dev.extra[convId] ?? null);
      const waitingForFiles =
        Boolean(slot?.returned.some((r) => fam.includes(r.messageId) && r.attachments && !r.attachmentsComplete)) ||
        dev.copies.some((cp) => cp.returned.some((r) => fam.includes(r.messageId) && r.attachments && !r.attachmentsComplete));
      const stored =
        Boolean(slot?.held.some((h) => fam.includes(h.messageId) && h.files)) ||
        Boolean(slot?.returned.some((r) => fam.includes(r.messageId) && r.attachmentsComplete)) ||
        Boolean(slot?.copy && fam.some((fid) => slot.copy!.ledger.includes(fid))) ||
        storedInCopies ||
        fam.some((fid) => (slot ? slot.execs[fid] ?? 0 : dev.execs[fid] ?? 0) > 0 || (dev.execs[fid] ?? 0) > 0) ||
        dev.ops.some(
          (o) =>
            !o.closed &&
            ((o.pkg?.rows ?? []).some((r) => fam.includes(r.messageId) && r.files) ||
              (o.pkg?.ledger ?? []).some((fid) => fam.includes(fid))),
        ) ||
        Object.values(after.spawned).some((sc) => fam.some((fid) => sc.ledger.includes(fid) || sc.inputs.some((i) => i.messageId === fid && i.state !== 'withdrawn'))) ||
        (fam.some((fid) => dev.gone.includes(fid)) && !waitingForFiles);
      if (hadUpload && !hasUpload && !stored) {
        violations.push(`I13: server attachments of ${m} were deleted before ${device} stored them`);
      }
    }
  }
  let fromSavedCopy = w.fromSavedCopy;
  let rerunRemoved = w.rerunRemoved;
  const worldAfter = { ...w, server: after };
  if (
    answer.type === 'ok' &&
    !answer.replayed &&
    answer.outcome.result === 'refused' &&
    request.kind === 'resendInterrupted' &&
    afterConv.inputs.some((i) => i.messageId === request.targetMessageId && i.state === 'withdrawn') &&
    !DEVICES.some((od) => {
      const dv = w.devices[od];
      const sl = convId === 'this' ? dv : dv.extra[convId];
      return (
        Boolean(sl?.returned.some((r) => r.messageId === request.targetMessageId)) ||
        dv.ops.some((o) => !o.closed && o.id !== opId && o.messageId === request.targetMessageId && o.then === 'return')
      );
    })
  ) {
    const worldWithoutRefusedOp: World = {
      ...worldAfter,
      devices: {
        ...worldAfter.devices,
        [device]: {
          ...worldAfter.devices[device],
          ops: worldAfter.devices[device].ops.map((o) => (o.id === opId ? { ...o, closed: true } : o)),
        },
      },
    };
    const dropAncestors = ancestorIdsOf(w.fromSavedCopy, request.targetMessageId);
    preChange = mapPreChange(preChange, (item) =>
      !item.deletedByUser && dropAncestors.includes(item.messageId) && !keptInCopyOrSpawned(worldWithoutRefusedOp, item)
        ? { ...item, deletedByUser: true }
        : item,
    );
  }
  if (answer.type === 'ok' && !answer.replayed && answer.outcome.result === 'accepted') {
    if (request.kind === 'toCloud' && afterConv.inputs.some((i) => i.state === 'handed' && i.holder === device && !i.received)) {
      violations.push(`I2: ${device} handed the conversation to the cloud while leaving unacknowledged handed inputs on the server`);
    }
    const guardMatchesConv = (g: LineGuard): boolean => (g.conversationId ?? 'this') === convId;
    const markServerGuards = (match: (g: LineGuard) => boolean): void => {
      lineGuards = mapGuards(lineGuards, (g) =>
        g.serverEpoch === after.epoch && !g.acted && guardMatchesConv(g) && match(g) ? { ...g, acted: true } : g,
      );
    };
    const beforeCloudLedger = committedLedgerOf(beforeConv);
    const wasInDeletedCloudConv = (messageId: string): boolean =>
      beforeCloudLedger.includes(messageId) ||
      beforeConv.inputs.some((i) => i.messageId === messageId && i.state !== 'withdrawn');
    const markCloudDeletedInPreChange = (): void => {
      const allOps = DEVICES.flatMap((od) => w.devices[od].ops);
      preChange = mapPreChange(preChange, (item) => {
        if (item.deletedByUser) return item;
        const family = descendantIdsOf(w.fromSavedCopy, allOps, item.messageId);
        if (!family.some(wasInDeletedCloudConv)) return item;
        const kept =
          item.kind === 'copyMessage' && item.ownerDevice !== null
            ? keptCopyMessageOn(worldAfter, item, item.ownerDevice)
            : keptInCopyOrSpawned(worldAfter, item);
        return kept ? item : { ...item, deletedByUser: true };
      });
    };
    if (request.kind === 'revokeHandoff') {
      const revOp = w.devices[device].ops.find((o) => o.requestId === request.requestId);
      if (revOp?.resolved === 'deleteCopyHandoff' && answer.outcome.target !== 'accepted') {
        const deletedIds = new Set<string>([
          ...(revOp.pkg?.ledger ?? []),
          ...(revOp.pkg?.rows.map((r) => r.messageId) ?? []),
          ...(revOp.savedDrafts?.map((r) => r.messageId) ?? []),
        ]);
        for (const rawId of deletedIds) {
          for (const id of ancestorIdsOf(w.fromSavedCopy, rawId)) {
            preChange = mapPreChange(preChange, (item) => {
              if (item.deletedByUser || item.messageId !== id) return item;
              if (item.kind === 'copyMessage' && item.ownerDevice !== null) {
                return keptCopyMessageOn(worldAfter, item, item.ownerDevice) ? item : { ...item, deletedByUser: true };
              }
              return keptInCopyOrSpawned(worldAfter, item) ? item : { ...item, deletedByUser: true };
            });
          }
        }
      }
    } else if (request.kind === 'rerun') {
      const removed = beforeConv.ledger.filter((m) => !afterConv.ledger.includes(m));
      markServerGuards((g) => g.kind === 'serverGoal' || (g.kind === 'serverLedger' && removed.includes(g.messageId!)));
      fromSavedCopy = [...fromSavedCopy, { messageId: request.messageId, copyId: 'main', originMessageId: request.fromMessageId }];
      preChange = mapPreChange(preChange, (item) =>
        !item.deletedByUser && item.messageId !== null && removed.includes(item.messageId) ? { ...item, deletedByUser: true } : item,
      );
      rerunRemoved = [...new Set([...rerunRemoved, ...removed])];
    } else if (request.kind === 'send' || request.kind === 'goalSet') {
      if (!afterConv.paused || request.kind === 'goalSet') {
        markServerGuards((g) => g.kind === 'serverGoal');
      }
    } else if (request.kind === 'resendInterrupted') {
      markServerGuards(
        (g) => (!afterConv.paused && g.kind === 'serverGoal') || (g.kind === 'serverInput' && g.messageId === request.targetMessageId),
      );
      fromSavedCopy = [...fromSavedCopy, { messageId: request.messageId, copyId: 'main', originMessageId: request.targetMessageId }];
      preChange = mapPreChange(preChange, (item) =>
        !item.deletedByUser && item.messageId === request.targetMessageId ? { ...item, deletedByUser: true } : item,
      );
    } else if (request.kind === 'dropInterrupted') {
      markServerGuards((g) => g.kind === 'serverInput' && g.messageId === request.messageId);
      const dropOp = w.devices[device].ops.find((o) => o.requestId === request.requestId);
      const closedAndDroppedOnSender = Boolean(dropOp?.closed) && w.devices[device].gone.includes(request.messageId);
      if (dropOp?.then !== 'return' || closedAndDroppedOnSender) {
        const dropAncestors = ancestorIdsOf(w.fromSavedCopy, request.messageId);
        preChange = mapPreChange(preChange, (item) =>
          !item.deletedByUser && dropAncestors.includes(item.messageId) && !keptInCopyOrSpawned(worldAfter, item)
            ? { ...item, deletedByUser: true }
            : item,
        );
      }
    } else if (request.kind === 'continue') {
      markServerGuards((g) => {
        if (g.kind === 'serverGoal') return true;
        if (g.kind !== 'serverInput' || g.holderDevice !== null) return false;
        const inp = beforeConv.inputs.find((i) => i.messageId === g.messageId);
        return inp !== undefined && inp.state === 'unstarted' && inp.waits;
      });
    } else if (request.kind === 'toCloud') {
      markServerGuards((g) => {
        if (g.kind === 'serverGoal' && request.goal) return true;
        if (g.kind === 'desktopWritableGoal' && g.atDevice === device && request.goal) return true;
        if (g.kind !== 'serverInput' || g.holderDevice !== device) return false;
        if (request.ledger.includes(g.messageId!)) return true;
        if (request.queued.some((q) => q.messageId === g.messageId && !q.skipped)) return true;
        return false;
      });
      lineGuards = mapGuards(lineGuards, (g) => {
        if (g.kind === 'serverInput' && g.serverEpoch === after.epoch && !g.acted && guardMatchesConv(g) && g.holderDevice === device) {
          const q = request.queued.find((x) => x.messageId === g.messageId && x.skipped);
          if (q) return { ...g, holderDevice: null, hadAttachments: q.attachments };
        }
        return g;
      });
    } else if (request.kind === 'stop') {
      if (answer.outcome.stopped === true) {
        markServerGuards((g) => g.kind === 'serverGoal');
      }
    } else if (request.kind === 'pause') {
      markServerGuards((g) => g.kind === 'serverGoal');
    } else if (
      (request.kind === 'reclaim' && answer.outcome.place === 'taken' && opId.startsWith('user:reclaim')) ||
      (request.kind === 'moveBackComplete' && answer.outcome.move === 'completed')
    ) {
      const newlyHanded = afterConv.inputs.filter((i) => i.state === 'handed' && i.holder === device && !i.received);
      for (const i of newlyHanded) {
        if (w.devices[device].gone.includes(i.messageId) && w.devices[device].consumedDrafts.includes(i.messageId)) {
          preChange = mapPreChange(preChange, (item) =>
            !item.deletedByUser && item.messageId === i.messageId && !keptInCopyOrSpawned(w, item)
              ? { ...item, deletedByUser: true }
              : item,
          );
        }
        const guarded = lineGuards.some(
          (g) => g.kind === 'serverInput' && g.serverEpoch === after.epoch && !g.acted && guardMatchesConv(g) && g.messageId === i.messageId,
        );
        if (!guarded) continue;
        const baseExecs = w.totalExecs[device][i.messageId] ?? 0;
        lineGuards = mapGuards(lineGuards, (g) =>
          g.kind === 'serverInput' && g.serverEpoch === after.epoch && !g.acted && guardMatchesConv(g) && g.messageId === i.messageId
            ? { ...g, holderDevice: device, execsAtChange: baseExecs }
            : g,
        );
        lineGuards = upsertGuard(lineGuards, {
          id: `desktopConsent:${convId}:${device}:handoff:${after.epoch}:${afterConv.locationRevision}:${i.messageId}`,
          kind: 'desktopConsent',
          conversationId: convId,
          atDevice: device,
          holderDevice: device,
          changeAt: w.changeSeq,
          serverEpoch: after.epoch,
          locationRevision: afterConv.locationRevision,
          copyId: null,
          targetId: i.messageId,
          messageId: i.messageId,
          hadAttachments: i.attachments,
          launchesAtChange: 0,
          execsAtChange: baseExecs,
          goalInputsAtChange: 0,
          goalTurnsAtChange: 0,
          acted: false,
        });
      }
      if (
        beforeConv.goal === 'set' &&
        lineGuards.some((g) => g.kind === 'serverGoal' && g.serverEpoch === after.epoch && !g.acted && guardMatchesConv(g))
      ) {
        lineGuards = upsertGuard(lineGuards, {
          id: `desktopWritableGoal:${convId}:${device}:${after.epoch}:${afterConv.locationRevision}`,
          kind: 'desktopWritableGoal',
          conversationId: convId,
          atDevice: device,
          holderDevice: device,
          changeAt: w.changeSeq,
          serverEpoch: after.epoch,
          locationRevision: afterConv.locationRevision,
          copyId: null,
          targetId: 'goal',
          messageId: null,
          hadAttachments: false,
          launchesAtChange: 0,
          execsAtChange: 0,
          goalInputsAtChange: 0,
          goalTurnsAtChange: 0,
          acted: false,
        });
      }
    } else if (request.kind === 'revokeInput') {
      markServerGuards((g) => g.kind === 'serverInput' && g.messageId === request.messageId);
      const revokeOp = w.devices[device].ops.find((o) => o.requestId === request.requestId);
      const closedAndDroppedOnSender = Boolean(revokeOp?.closed) && w.devices[device].gone.includes(request.messageId);
      if (
        (answer.outcome.revoke === 'withdrawn' || answer.outcome.revoke === 'neverReceived') &&
        ((revokeOp?.then !== 'return' && revokeOp?.then !== 'runHere' && revokeOp?.resolved !== 'offlineRunHere') || closedAndDroppedOnSender)
      ) {
        const revAncestors = ancestorIdsOf(w.fromSavedCopy, request.messageId);
        preChange = mapPreChange(preChange, (item) =>
          !item.deletedByUser && revAncestors.includes(item.messageId) && !keptInCopyOrSpawned(worldAfter, item)
            ? { ...item, deletedByUser: true }
            : item,
        );
      }
      if (answer.outcome.conversation === 'removed') {
        markServerGuards((g) => g.kind === 'serverInput' || g.kind === 'serverGoal' || g.kind === 'serverLedger' || g.kind === 'desktopWritableGoal');
        lineGuards = mapGuards(lineGuards, (g) =>
          g.kind === 'desktopCopyMsg' &&
          guardMatchesConv(g) &&
          g.copyId === null &&
          g.serverEpoch === after.epoch &&
          g.messageId !== null &&
          wasInDeletedCloudConv(g.messageId)
            ? { ...g, acted: true }
            : g,
        );
        if (answer.outcome.revoke !== 'committed' || (revokeOp?.then === 'dropLocal' && (!revokeOp.closed || closedAndDroppedOnSender))) {
          markCloudDeletedInPreChange();
        }
      }
    } else if (request.kind === 'delete' && answer.outcome.deletion !== null && answer.outcome.deletion !== 'refused') {
      markServerGuards((g) => g.kind === 'serverInput' || g.kind === 'serverGoal' || g.kind === 'serverLedger' || g.kind === 'desktopWritableGoal');
      lineGuards = mapGuards(lineGuards, (g) =>
        g.kind === 'desktopCopyMsg' &&
        guardMatchesConv(g) &&
        g.copyId === null &&
        g.serverEpoch === after.epoch &&
        g.messageId !== null &&
        wasInDeletedCloudConv(g.messageId)
          ? { ...g, acted: true }
          : g,
      );
      markCloudDeletedInPreChange();
    }
    if (convId === 'this') {
      // A stop acts only when the run the user saw is still the active one (design §3.7).
      const acted = request.kind === 'stop' && request.seen === (before.conv.run?.messageId ?? null);
      if (acted && before.conv.goal === 'set') goalWaits = true;
    }
    // The user's own send, goal, continue, resend or handoff to the cloud ends the pause once no interrupted input keeps the queue paused (design §2.1.1, §3.3).
    if (
      !afterConv.paused &&
      (request.kind === 'goalSet' ||
        request.kind === 'continue' ||
        request.kind === 'send' ||
        request.kind === 'rerun' ||
        request.kind === 'resendInterrupted' ||
        request.kind === 'toCloud')
    ) {
      if (convId === 'this') goalWaits = false;
      const prefix = `${convId}:`;
      waitPaused = waitPaused.filter((k) => !k.startsWith(prefix));
    }
    // Continuing sends on what waits unstarted for the user in the cloud (design §2.1.1, §4.5).
    if (request.kind === 'continue') {
      const released = new Set(beforeConv.inputs.filter((i) => i.state === 'unstarted' && i.waits).map((i) => `${convId}:${i.messageId}`));
      waitHeld = waitHeld.filter((k) => !released.has(k));
    }
  }
  if (answer.type === 'ok' || answer.type === 'result' || answer.type === 'list') {
    const expectedConv = answer.type === 'list' ? 'this' : convId;
    const truth = JSON.stringify(truthNow(after, device, expectedConv));
    if (JSON.stringify(answer.now) !== truth) violations.push(`I3: a ${request.kind} answer says ${JSON.stringify(answer.now)} while the conversation is ${truth}`);
    if (answer.type === 'list' && answer.extra) {
      for (const [cid, ent] of Object.entries(answer.extra)) {
        const extraTruth = JSON.stringify(truthNow(after, device, cid));
        if (JSON.stringify(ent.now) !== extraTruth) {
          violations.push(`I3: a list extra[${cid}] answer says ${JSON.stringify(ent.now)} while the conversation is ${extraTruth}`);
        }
      }
    }
  }
  if (answer.type === 'chunk' && request.kind === 'snapshot' && request.offset === 0) {
    if (convId === 'this') {
      truths = { ...truths, [device]: snapshotTruth(after, device, 'this') };
    } else {
      extraTruths = {
        ...extraTruths,
        [device]: { ...extraTruths[device], [convId]: snapshotTruth(after, device, convId) },
      };
    }
  }
  if (answer.type === 'result' && request.kind === 'result') {
    // A later read of a recorded command's result gives the outcome its first answer gave, and the input as it is.
    const key = `recorded:${after.epoch}:${convId}:${device}:${request.requestId}`;
    if (stable[key] !== undefined && (!answer.known || JSON.stringify(answer.outcome) !== stable[key])) {
      violations.push(`I3: the result of ${request.requestId} reads ${answer.known ? JSON.stringify(answer.outcome) : 'unknown'} after ${stable[key]}`);
    }
    const state = afterConv.inputs.find((i) => i.messageId === request.messageId)?.state ?? null;
    if (answer.input !== state) violations.push(`I3: the result of ${request.requestId} says its input is ${answer.input} while it is ${state}`);
  }
  if (answer.type === 'ok' && isCommand(request)) {
    const messageId = 'messageId' in request ? request.messageId : null;
    const state = afterConv.inputs.find((i) => i.messageId === messageId)?.state ?? null;
    if (answer.input !== state) violations.push(`I3: a ${request.kind} answer says its input is ${answer.input} while it is ${state}`);
    const packageVersion = afterConv.move?.packageVersion ?? null;
    if (answer.packageVersion !== packageVersion) violations.push(`I3: a ${request.kind} answer gives the package ${answer.packageVersion} while it is ${packageVersion}`);
    const final = request.kind !== 'moveBackComplete' || FINAL_MOVES.has(answer.outcome.move ?? '');
    if (final) {
      const key = `${after.epoch}:${convId}:${device}:${request.requestId}`;
      const text = JSON.stringify(answer.outcome);
      if (stable[key] === undefined) stable = { ...stable, [key]: text };
      else if (stable[key] !== text) violations.push(`I3: ${request.kind} ${request.requestId} answered ${text} after ${stable[key]}`);
      // A completion that does not finish the move is answered and not appended (design §3.8): its result reads unknown.
      const recorded = `recorded:${key}`;
      if (stable[recorded] === undefined && afterConv.requests.some((r) => r.device === device && r.requestId === request.requestId)) stable = { ...stable, [recorded]: text };
    }
    if (request.kind === 'revokeInput' && (answer.outcome.revoke === 'withdrawn' || answer.outcome.revoke === 'neverReceived')) {
      const promisedKey = `${convId}:${request.messageId}`;
      if (!promised.includes(promisedKey)) promised = [...promised, promisedKey];
    }
    const created = beforeConv.inputs.filter((i) => i.sourceKind === 'create').map((i) => i.messageId);
    const more = beforeConv.inputs.some((i) => i.sourceKind !== 'create') || beforeConv.ledger.some((m) => !created.includes(m)) || beforeConv.goal === 'set';
    if (request.kind === 'revokeInput' && more && beforeConv.writer.at !== 'deleted' && afterConv.writer.at === 'deleted') {
      violations.push('I4: a revoke removed a conversation that holds more than its create request');
    }
    if (request.kind === 'moveBackComplete' && answer.outcome.move === 'completed' && !answer.replayed && beforeConv.move) {
      const move = beforeConv.move;
      const handoff = `${device}:${move.requestId}`;
      const handed = afterConv.inputs
        .filter((i) => i.state === 'handed' && beforeConv.inputs.find((b) => b.messageId === i.messageId)?.state !== 'handed')
        .map((i) => i.messageId);
      const manifest = move.manifest.map((g) => g.messageId);
      if (JSON.stringify([...handed].sort()) !== JSON.stringify([...manifest].sort())) violations.push(`I6: handed ${handed.join(',')} with the manifest ${manifest.join(',')}`);
      const given = afterConv.inputs.filter((i) => i.state === 'handed' && i.holder === device && i.handoff === handoff && !i.received);
      const key = packageKey(device, move.requestId, move.packageVersion, convId);
      const made = packages[key];
      if (made) packages = { ...packages, [key]: { ...made, given: given.map((i) => ({ messageId: i.messageId, attachments: i.attachments, handoff })) } };
    }
    const op = w.devices[device].ops.find((o) => o.requestId === request.requestId || o.completeRequestId === request.requestId);
    const changed = !answer.replayed && answer.outcome.result === 'accepted' && JSON.stringify(beforeConv) !== JSON.stringify(afterConv);
    if (op && changed && op.basis !== null && op.basis !== after.epoch) {
      violations.push(`I5: the server accepted a ${request.kind} the user made on a copy of data line ${op.basis}`);
    }
    if (request.kind === 'stop' && !answer.replayed && answer.outcome.stopped === true && op && op.seen !== (beforeConv.run?.messageId ?? null)) {
      violations.push(`I7: a stop ended the run of ${beforeConv.run?.messageId}; the copy the user stopped showed ${op.seen ?? 'no run'}`);
    }
  }
  return noteDeletion({ ...w, stable, violations, truths, extraTruths, packages, promised, goalWaits, waitHeld, waitPaused, lineGuards, preChange, fromSavedCopy, rerunRemoved });
}

function noteDeletion(w: World): World {
  let out = w;
  if (w.server.conv.writer.at === 'deleted' && w.deletedEpoch !== w.server.epoch) {
    out = { ...out, deletedEpoch: w.server.epoch };
  }
  let extraDel = out.deletedExtraEpochs;
  for (const [cid, sc] of Object.entries(w.server.spawned)) {
    if (sc.writer.at === 'deleted' && extraDel[cid] !== w.server.epoch) {
      extraDel = { ...extraDel, [cid]: w.server.epoch };
    }
  }
  return extraDel === out.deletedExtraEpochs ? out : { ...out, deletedExtraEpochs: extraDel };
}

function call(w: World, dev: Device, request: Request): { world: World; answer: Answer } {
  const before = w.server;
  const { server, answer } = handle(before, dev.id, dev.epoch ?? -1, dev.pairing, request);
  return { world: audit({ ...w, server }, before, dev.id, 'raw', request, answer), answer };
}

function applyEvent(w: World, event: ServerEvent): World | null {
  const before = w.server;
  const server = serverEvent(before, event);
  if (server === before) return null;
  let next: World = { ...w, server };
  if (event.type === 'restoreCommit') {
    // The server carries the request out by itself: the connection it came on may be gone, and its answer with it.
    const [cid, conv] = [['this', server.conv] as const, ...Object.entries(server.spawned)].find(([, x]) => x.restoring?.ready)!;
    const { device, request } = conv.restoring!;
    const body = cid === 'this' ? request : { ...request, conversationId: cid };
    return { ...serve(next, { from: device, epoch: server.epoch, pairing: server.pairing[device], session: -1, opId: '', body }), lastAnswer: w.lastAnswer };
  }
  if (event.type === 'grant') {
    const convPairs: Array<[string, Conversation, Conversation]> = [
      ['this', before.conv, server.conv],
      ...Object.keys(server.spawned).map((k): [string, Conversation, Conversation] => [k, before.spawned[k] ?? emptyConversation(), server.spawned[k]]),
    ];
    for (const [cid, bConv, aConv] of convPairs) {
      const run = bConv.run;
      const input = bConv.inputs.find((i) => i.messageId === run?.messageId);
      if (input?.state === 'preparing' && bConv.inputs.some((i) => i.state === 'queued' && i.position < input.position)) {
        next = withViolations(next, [`I7: ${input.messageId} started before an earlier input`]);
      }
      // A launch starts a run from the beginning, or resumes the same run from every write it committed.
      for (const was of bConv.inputs) {
        const now = aConv.inputs.find((i) => i.messageId === was.messageId);
        const added = now?.launches.slice(was.launches.length) ?? [];
        for (const l of added) {
          const last = was.launches.length === was.requeuedAt ? undefined : was.launches.at(-1);
          const fresh = l.mode === 'new' && last === undefined && l.at === 0;
          const resumed = l.mode === 'resume' && last !== undefined && l.runId === last.runId && l.at === was.steps;
          if (!fresh && !resumed) next = withViolations(next, [`I1: ${was.messageId} was launched as ${l.mode} from ${l.at} after ${was.steps} committed writes`]);
          const wk = `${cid}:${was.messageId}`;
          if (l.mode === 'new' && (w.waitHeld.includes(wk) || w.waitPaused.includes(wk))) {
            next = withViolations(next, [`I7: ${was.messageId} waits for the user and started in the cloud without the user sending it on`]);
          }
        }
      }
    }
  }
  if (event.type === 'moveReady') {
    // A package goes with the backups taken while it is ready, so what it has to give is kept by its key.
    const convEntries: Array<[string, Conversation, Conversation]> = [
      ['this', before.conv, server.conv],
      ...Object.keys(server.spawned).map((k): [string, Conversation, Conversation] => [k, before.spawned[k] ?? emptyConversation(), server.spawned[k]]),
    ];
    for (const [cid, bConv, aConv] of convEntries) {
      const mv = aConv.move;
      if (mv?.stage === 'ready' && bConv.move?.stage !== 'ready' && mv.device !== 'Z') {
        next = {
          ...next,
          packages: {
            ...next.packages,
            [packageKey(mv.device, mv.requestId, mv.packageVersion, cid)]: packageTruth(server, cid),
          },
        };
      }
    }
  }
  if (event.type === 'goalNext' && server.conv.inputs.length > before.conv.inputs.length && w.goalWaits) {
    next = withViolations(next, ['I7: the goal queued a turn while it waits for the user']);
  }
  if (event.type === 'restore' || event.type === 'undoRestore') {
    // Restoring or undoing a restore pauses an active goal until a user continues on the new data line (§2.1.1).
    const activeGoal = server.conv.writer.at !== 'none' && server.conv.writer.at !== 'deleted' && server.conv.goal === 'set';
    next = { ...next, goalWaits: activeGoal, waitHeld: [], waitPaused: [] };
  }
  if (event.type === 'removeDevice' && server.conv.paused && server.conv.goal === 'set') {
    next = { ...next, goalWaits: true };
  }
  if (event.type === 'pair') {
    // The user pairs the computer again: it is a new device to the server, saving unfinished work to a local copy.
    const dev = clone(next.devices[event.device]);
    dev.pairing = server.pairing[event.device];
    dev.unpaired = false;
    dev.consumedDrafts = [];
    dev.knownDeleted = false;
    dev.listed = null;
    dev.reading = null;
    dev.newest = null;
    dev.erased = false;
    onLineChange(dev);
    next = withDevice(closeConnection(next, dev), dev);
  }
  return noteDeletion(next);
}

function hasUnconfirmedLocalContent(dev: Device, convId = 'this'): boolean {
  return withConversationSlot(dev, convId, () =>
    dev.messages.some((m) => m.mark === 'sending' || m.mark === 'unknown' || m.mark === 'notRun') ||
    dev.ops.some((o) => !o.closed && o.conversationId === convId && o.kind === 'localRun') ||
    (Boolean(dev.copy && dev.copy.ledger.length === 0 && !dev.copy.goal) && dev.returned.length > 0),
  );
}

function attachConvToReq(req: Request | null, convId: string): Request | null {
  if (!req || convId === 'this' || req.kind === 'backupSaved' || req.kind === 'list') return req;
  return { ...req, conversationId: convId };
}

/** The request a computer writes for one of its reads and syncs, or null when it has none to write. */
function syncRequest(dev: Device, kind: SyncKind, convId = 'this'): Request | null {
  if (dev.conn !== 'home' || dev.unpaired) return null;
  if (kind === 'list') return { kind: 'list' };
  return withConversationSlot(dev, convId, () => {
    const copy = dev.copy;
    switch (kind) {
      case 'read': {
        if (wantsRead(dev, convId)) return attachConvToReq({ kind: 'snapshot', offset: dev.reading?.received ?? 0 }, convId);
        return attachConvToReq(acknowledgement(dev, convId), convId);
      }
      case 'mirror': {
        if (!copy || !copy.writable || copy.detached || queueOps(dev, convId).length > 0) return null;
        if (!copy.linked) {
          if (hasUnconfirmedLocalContent(dev, convId)) return null;
          dev.copy = { ...copy, mirrorSent: true };
          return attachConvToReq({ kind: 'mirrorFirst', requestId: nextId(dev, 'f') }, convId);
        }
        return attachConvToReq({ kind: 'mirror', ledger: copy.ledger }, convId);
      }
      case 'reclaim':
        return null;
    }
  });
}

/** What a computer does with the answer to one of its reads and syncs. Returns what the invariants found. */
function syncAnswer(
  w: World,
  dev: Device,
  request: Request,
  answer: Answer,
): { found: string[]; truths: World['truths']; extraTruths: World['extraTruths'] } {
  let truths = w.truths;
  let extraTruths = w.extraTruths;
  if (answer.type === 'error' && answer.code === 'notPaired') noteUnpaired(dev);
  const convId = 'conversationId' in request && request.conversationId !== undefined ? request.conversationId : 'this';
  if (request.kind === 'list') {
    if (answer.type === 'list') onList(dev, answer.exists, answer.now, answer.extra, convId);
    return { found: [], truths, extraTruths };
  }
  return withConversationSlot(dev, convId, () => {
    const copy = dev.copy;
    switch (request.kind) {
      case 'snapshot': {
        if (!onChunk(dev, request.offset, answer, convId)) return { found: [], truths, extraTruths };
        const expectedTruth = convId === 'this' ? truths[dev.id] : (extraTruths[dev.id][convId] ?? null);
        const found = compareTruth(dev, expectedTruth, 'snapshot', convId);
        dev.away = expectedTruth?.away ?? [];
        if (convId === 'this') {
          truths = { ...truths, [dev.id]: null };
        } else {
          const rest = { ...extraTruths[dev.id] };
          delete rest[convId];
          extraTruths = { ...extraTruths, [dev.id]: rest };
        }
        return { found, truths, extraTruths };
      }
      case 'inputsReceived':
        if (answer.type === 'ack' && answer.accepted) {
          for (const h of dev.held) {
            if (h.handoff === request.handoff && request.messageIds.includes(h.messageId)) h.acknowledged = true;
          }
          if (copy) {
            dev.copy = {
              ...copy,
              version:
                copy.writable && answer.contentRevision !== undefined
                  ? { seq: copy.version?.seq ?? dev.newest?.seq ?? 0, contentRevision: answer.contentRevision }
                  : copy.version,
              inputs: copy.inputs.map((i) =>
                request.messageIds.includes(i.messageId) && i.handoff === request.handoff ? { ...i, received: true, content: false } : i,
              ),
            };
          }
          if (dev.otherCopy) {
            dev.otherCopy = {
              ...dev.otherCopy,
              inputs: dev.otherCopy.inputs.map((i) =>
                request.messageIds.includes(i.messageId) && i.handoff === request.handoff ? { ...i, received: true, content: false } : i,
              ),
            };
          }
        }
        return { found: [], truths, extraTruths };
      case 'mirror':
        if (answer.type === 'ack' && answer.accepted && copy && copy.writable && answer.contentRevision !== undefined) {
          dev.copy = {
            ...copy,
            version: { seq: copy.version?.seq ?? dev.newest?.seq ?? 0, contentRevision: answer.contentRevision },
          };
        }
        return { found: [], truths, extraTruths };
      case 'attachmentsGet': {
        if (answer.type !== 'file') return { found: [], truths, extraTruths };
        const problem = takeFiles(dev, request.handoff, request.messageId, answer.found);
        return { found: problem ? [`I2: ${problem}`] : [], truths, extraTruths };
      }
      case 'mirrorFirst':
        if (answer.type !== 'ok' || !copy || queueOps(dev, convId).length > 0) return { found: [], truths, extraTruths };
        if (answer.outcome.result === 'accepted') {
          dev.copy = {
            ...copy,
            linked: true,
            epoch: dev.epoch,
            pairing: dev.pairing,
            version: { seq: answer.now.seq, contentRevision: answer.now.contentRevision },
            locationRevision: answer.now.locationRevision,
            paused: answer.now.paused,
          };
        } else {
          dev.copy = detach(copy);
          listApart(dev, answer.now);
        }
        return { found: [], truths, extraTruths };
      case 'reclaim':
        if (answer.type !== 'ok' || !copy) return { found: [], truths, extraTruths };
        dev.listed = null;
        if (answer.outcome.place === 'taken') {
          const problem = takeReclaimed(dev, answer.now, answer.outcome.handed ?? [], convId);
          return { found: problem ? [`I2: ${problem}`] : [], truths, extraTruths };
        }
        if (answer.outcome.place === 'elsewhere') dev.copy = { ...copy, writable: false, epoch: dev.epoch, pairing: dev.pairing };
        return { found: [], truths, extraTruths };
      default:
        return { found: [], truths, extraTruths };
    }
  });
}

function inFlight(w: World, d: DeviceId, opId: string): boolean {
  return w.requests.some((r) => r.from === d && r.opId === opId) || w.replies.some((r) => r.to === d && r.opId === opId);
}

function sameEnvelope(a: Envelope, b: Envelope): boolean {
  return a.from === b.from && a.epoch === b.epoch && a.pairing === b.pairing && partHash(a.body) === partHash(b.body);
}

function remember(w: World, env: Envelope): World {
  return w.history.some((h) => sameEnvelope(h, env)) ? w : { ...w, history: [...w.history, env] };
}

/** The server decides a request; its answer travels back when the connection of the request is still open. */
function serve(w: World, env: Envelope): World {
  const before = w.server;
  const { server, answer } = handle(before, env.from, env.epoch, env.pairing, env.body);
  const next = audit({ ...w, server }, before, env.from, env.opId, env.body, answer);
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
  for (const sl of Object.values(dev.extra)) {
    for (const h of sl.held) ids.add(h.messageId);
    for (const r of sl.returned) ids.add(r.messageId);
    for (const m of sl.messages) ids.add(m.messageId);
    for (const id of sl.copy?.ledger ?? []) ids.add(id);
  }
  for (const cp of dev.copies) {
    for (const id of cp.ledger) ids.add(id);
    for (const r of cp.returned) ids.add(r.messageId);
    if (cp.running) ids.add(cp.running.messageId);
  }
  // A record that acknowledges inputs holds no content of them: the rows do.
  for (const o of dev.ops) {
    if (!o.closed && !(o.kind === 'revoke' && o.resolved === 'offlineCancelToCloud')) {
      for (const row of o.pkg?.rows ?? []) ids.add(row.messageId);
      for (const sd of o.savedDrafts ?? []) ids.add(sd.messageId);
    }
  }
  return ids;
}

/** A user's action: what it creates is remembered as written here, what it removes as given up knowingly. */
function userAct(w: World, d: DeviceId, a: Action): World | null {
  const before = w.devices[d];
  const dev = clone(before);
  const serverEpoch = w.server.epoch;
  const inFlightForThis = w.requests.some(
    (r) =>
      r.epoch === serverEpoch &&
      (r.body.kind === 'create' || r.body.kind === 'toCloud' || r.body.kind === 'mirror' || r.body.kind === 'delete') &&
      (!('conversationId' in r.body) || r.body.conversationId === undefined || r.body.conversationId === 'this'),
  );
  const usedOnCurrentEpoch =
    w.server.conv.requests.length > 0 ||
    DEVICES.some((id) => {
      const dv = w.devices[id];
      return (
        (dv.erasedOn !== null && dv.erasedOn.epoch === serverEpoch) ||
        dv.ops.some((o) => o.conversationId === 'this' && (!o.closed || (o.epoch === serverEpoch && (o.asked || o.published))))
      );
    });
  const mayCreate =
    w.server.conv.writer.at === 'none' &&
    !inFlightForThis &&
    !usedOnCurrentEpoch &&
    DEVICES.every((id) => {
      const cp = w.devices[id].copy;
      return cp === null || (cp.linked && !cp.writable && cp.epoch !== serverEpoch);
    });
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
  const allNewMessages = [...dev.messages, ...Object.values(dev.extra).flatMap((sl) => sl.messages)];
  for (const m of allNewMessages) {
    if (had.has(m.messageId)) continue;
    if (!dev.wrote.includes(m.messageId)) dev.wrote.push(m.messageId);
    if (m.attachments && !attached.includes(m.messageId)) attached = [...attached, m.messageId];
  }
  for (const cp of dev.copies) {
    if (!cp.running || had.has(cp.running.messageId)) continue;
    if (!dev.wrote.includes(cp.running.messageId)) dev.wrote.push(cp.running.messageId);
    if (cp.running.attachments && !attached.includes(cp.running.messageId)) attached = [...attached, cp.running.messageId];
  }
  for (const so of allQueueOps(dev)) {
    if (so.messageId && !before.ops.some((b) => b.id === so.id) && so.attach && !attached.includes(so.messageId)) {
      attached = [...attached, so.messageId];
    }
  }
  const renamedNotRunOrigins = new Set<string>();
  if (a.t === 'toCloud' && before.messages.length === dev.messages.length) {
    for (let idx = 0; idx < before.messages.length; idx += 1) {
      if (before.messages[idx].mark === 'notRun' && before.messages[idx].messageId !== dev.messages[idx].messageId) {
        renamedNotRunOrigins.add(before.messages[idx].messageId);
      }
    }
  }
  const sentReturnedNow = a.t === 'sendReturned' && dev.lastMessageId !== null && dev.lastMessageId !== before.lastMessageId;
  for (const id of had) {
    if (sentReturnedNow || renamedNotRunOrigins.has(id)) continue;
    if (
      a.t === 'deleteCopy' &&
      dev.ops.some((o) => !o.closed && o.resolved === 'deleteCopyHandoff')
    ) {
      continue;
    }
    const hasExecNow = (dev.execs[id] ?? 0) > 0 || Object.values(dev.extra).some((sl) => (sl.execs[id] ?? 0) > 0);
    if (!has.has(id) && !dev.gone.includes(id) && !hasExecNow) dev.gone.push(id);
  }
  // A task the user sends again with changed files gives up the message it replaces.
  for (const o of dev.ops) {
    if (o.kind === 'revoke' && o.then === 'replace' && o.messageId && !before.ops.some((b) => b.id === o.id) && !dev.gone.includes(o.messageId)) dev.gone.push(o.messageId);
  }
  // The user sends on a held message: it waits for the user no more.
  let { waitHeld, waitPaused } = next;
  if (a.t === 'dispatchHeld') {
    const convTarget = a.conversationId ?? 'this';
    const bHeld = convTarget === 'this' ? before.held : (before.extra[convTarget]?.held ?? []);
    const aHeld = convTarget === 'this' ? dev.held : (dev.extra[convTarget]?.held ?? []);
    const sent = aHeld.find((h) => h.state === 'dispatching' && bHeld.some((b) => b.messageId === h.messageId && b.state === 'held'));
    if (sent) {
      const wk = `${convTarget}:${sent.messageId}`;
      waitHeld = waitHeld.filter((m) => m !== wk);
      waitPaused = waitPaused.filter((m) => m !== wk);
    }
  }
  // A returned message the user drops is no longer held under its old id; sending a draft links the new id in fromSavedCopy.
  let fromSavedCopy = next.fromSavedCopy;
  const slotHasMsg = (sl: {
    held: Device['held'];
    returned: Device['returned'];
    copy: Device['copy'];
    otherCopy: Device['otherCopy'];
    messages: Device['messages'];
  }, messageId: string): boolean =>
    sl.held.some((h) => h.messageId === messageId) ||
    sl.returned.some((r) => r.messageId === messageId) ||
    Boolean(sl.copy && (!sl.copy.linked || sl.copy.writable) && sl.copy.ledger.includes(messageId)) ||
    sl.messages.some((m) => m.messageId === messageId && m.mark !== 'cloud');
  const stillHeldOnDev = (messageId: string): boolean =>
    inSavedCopy(dev, messageId) ||
    slotHasMsg(dev, messageId) ||
    Object.values(dev.extra).some((sl) => slotHasMsg(sl, messageId)) ||
    dev.ops.some(
      (o) =>
        !o.closed &&
        (o.kind !== 'revoke' || o.then === 'return' || o.then === 'runHere' || o.resolved === 'deleteCopyHandoff') &&
        (o.messageId === messageId ||
          (o.pkg?.rows ?? []).some((r) => r.messageId === messageId) ||
          (o.pkg?.ledger ?? []).includes(messageId) ||
          (o.savedDrafts ?? []).some((r) => r.messageId === messageId)),
    );
  if (a.t === 'dropReturned' || a.t === 'sendReturned') {
    const checkSlotReturned = (bRet: Device['returned'], aRet: Device['returned'], slotTag: string): void => {
      for (const r of bRet) {
        if (!aRet.some((x) => x.messageId === r.messageId)) {
          if (a.t === 'dropReturned') {
            for (const id of ancestorIdsOf(fromSavedCopy, r.messageId)) {
              if (!stillHeldOnDev(id) && !dev.gone.includes(id)) dev.gone.push(id);
            }
          }
          if (a.t === 'sendReturned' && dev.lastMessageId !== null && dev.lastMessageId !== before.lastMessageId) {
            fromSavedCopy = [...fromSavedCopy, { messageId: dev.lastMessageId, copyId: slotTag, originMessageId: r.messageId }];
          }
        }
      }
    };
    checkSlotReturned(before.returned, dev.returned, 'main');
    for (const cid of Object.keys(before.extra)) {
      checkSlotReturned(before.extra[cid].returned, dev.extra[cid]?.returned ?? [], 'main');
    }
    for (const bcp of before.copies) {
      const acp = dev.copies.find((x) => x.id === bcp.id);
      for (const r of bcp.returned) {
        if (!acp?.returned.some((x) => x.messageId === r.messageId)) {
          if (a.t === 'dropReturned') {
            for (const id of ancestorIdsOf(fromSavedCopy, r.messageId)) {
              if (!stillHeldOnDev(id) && !dev.gone.includes(id)) dev.gone.push(id);
            }
          }
          if (a.t === 'sendReturned' && dev.lastMessageId !== null && dev.lastMessageId !== before.lastMessageId) {
            fromSavedCopy = [...fromSavedCopy, { messageId: dev.lastMessageId, copyId: bcp.id, originMessageId: r.messageId }];
          }
        }
      }
    }
  }
  if (a.t === 'toCloud' && before.messages.length === dev.messages.length) {
    for (let idx = 0; idx < before.messages.length; idx += 1) {
      if (before.messages[idx].mark === 'notRun' && before.messages[idx].messageId !== dev.messages[idx].messageId) {
        fromSavedCopy = [
          ...fromSavedCopy,
          { messageId: dev.messages[idx].messageId, copyId: 'notRunToCloud', originMessageId: before.messages[idx].messageId },
        ];
      }
    }
  }
  if (a.t === 'deleteCopy') {
    const heldLocallyOutsideDeletedCopy = (messageId: string): boolean =>
      inSavedCopy(dev, messageId) ||
      [dev, ...Object.values(dev.extra)].some(
        (sl) =>
          sl.held.some((h) => h.messageId === messageId) ||
          sl.returned.some((r) => r.messageId === messageId) ||
          Boolean(sl.copy && (!sl.copy.linked || sl.copy.writable) && sl.copy.ledger.includes(messageId)) ||
          sl.messages.some((m) => m.messageId === messageId && m.mark !== 'cloud'),
      ) ||
      dev.ops.some(
        (o) =>
          !o.closed &&
          (o.kind !== 'revoke' || o.then === 'return' || o.then === 'runHere' || o.resolved === 'deleteCopyHandoff') &&
          (o.messageId === messageId ||
            (o.pkg?.rows ?? []).some((r) => r.messageId === messageId) ||
            (o.pkg?.ledger ?? []).includes(messageId) ||
            (o.savedDrafts ?? []).some((r) => r.messageId === messageId)),
      );
    const inLiveCloud = (messageId: string): boolean =>
      [next.server.conv, ...Object.values(next.server.spawned)].some(
        (sc) =>
          sc.writer.at !== 'none' &&
          sc.writer.at !== 'deleted' &&
          (sc.ledger.includes(messageId) ||
            sc.inputs.some(
              (i) => i.messageId === messageId && i.state !== 'withdrawn' && !(i.state === 'handed' && (i.received || i.holder === dev.id)),
            )),
      );
    for (const bcp of before.copies) {
      if (dev.copies.some((x) => x.id === bcp.id)) continue;
      if (dev.ops.some((o) => !o.closed && o.copyId === bcp.id && o.resolved === 'deleteCopyHandoff')) continue;
      const packedIds = before.ops
        .filter((o) => !o.closed && o.copyId === bcp.id)
        .flatMap((o) => [...(o.pkg?.ledger ?? []), ...(o.pkg?.rows.map((r) => r.messageId) ?? []), ...(o.savedDrafts?.map((r) => r.messageId) ?? [])]);
      for (const rawId of [...bcp.ledger, ...(bcp.consumedOrigins ?? []), ...bcp.returned.map((r) => r.messageId), ...packedIds]) {
        for (const id of ancestorIdsOf(fromSavedCopy, rawId)) {
          if (!heldLocallyOutsideDeletedCopy(id) && !inLiveCloud(id) && !dev.gone.includes(id)) dev.gone.push(id);
        }
      }
    }
  }
  if (a.t === 'deleteConversation') {
    const cid = a.conversationId ?? 'this';
    const keptOtherSlots = otherSlotsIds(dev, cid);
    withConversationSlot(before, cid, () => {
      const bSlotCopy = before.copy;
      withConversationSlot(dev, cid, () => {
        if (
          bSlotCopy !== null &&
          (!bSlotCopy.linked || copyCurrent(before, cid)) &&
          (dev.copy === null || (!bSlotCopy.linked && dev.copy.linked))
        ) {
          giveUpWritten(dev, fromSavedCopy, keptOtherSlots);
          for (const id of [...bSlotCopy.ledger]) {
            for (const anc of ancestorIdsOf(fromSavedCopy, id)) {
              if (!inSavedCopy(dev, anc) && !keptOtherSlots.includes(anc) && !dev.gone.includes(anc)) dev.gone.push(anc);
            }
          }
        }
      });
    });
  }
  return withDevice({ ...next, attached, waitHeld, waitPaused, fromSavedCopy }, dev);
}

function otherSlotsIds(dev: Device, excludeConvId: string): string[] {
  const out: string[] = [];
  if (excludeConvId !== 'this') {
    out.push(
      ...(dev.copy?.ledger ?? []),
      ...(dev.otherCopy?.ledger ?? []),
      ...dev.held.map((h) => h.messageId),
      ...dev.returned.map((r) => r.messageId),
      ...dev.messages.map((m) => m.messageId),
    );
  }
  for (const [cid, sl] of Object.entries(dev.extra)) {
    if (cid === excludeConvId) continue;
    out.push(
      ...(sl.copy?.ledger ?? []),
      ...(sl.otherCopy?.ledger ?? []),
      ...sl.held.map((h) => h.messageId),
      ...sl.returned.map((r) => r.messageId),
      ...sl.messages.map((m) => m.messageId),
    );
  }
  return out;
}

/** The user deleted the conversation here, and with it every message written in this conversation outside saved copies. */
function giveUpWritten(dev: Device, fromSavedCopy: World['fromSavedCopy'], keptOtherSlots: string[]): void {
  const keptOutside = new Set<string>([
    ...dev.copies.flatMap((cp) => [...cp.ledger, ...cp.returned.map((r) => r.messageId), ...(cp.running ? [cp.running.messageId] : [])]),
    ...(dev.copy?.linked ? dev.copy.ledger : []),
    ...(dev.otherCopy?.ledger ?? []),
    ...keptOtherSlots,
  ]);
  for (const m of [...dev.own, ...dev.messages.map((x) => x.messageId), ...(dev.copy?.linked ? [] : (dev.copy?.ledger ?? [])), ...dev.held.map((h) => h.messageId), ...dev.returned.map((r) => r.messageId)]) {
    for (const anc of ancestorIdsOf(fromSavedCopy, m)) {
      if (!keptOutside.has(anc) && !dev.gone.includes(anc)) dev.gone.push(anc);
    }
  }
}

/** The deletion the user confirmed has removed the conversation on the server and here. */
function markErased(before: Device, dev: Device, fromSavedCopy: World['fromSavedCopy'], keptOtherSlots: string[]): void {
  dev.erased = true;
  dev.erasedOn = { epoch: dev.epoch!, pairing: dev.pairing };
  const keptOutside = new Set<string>([
    ...dev.copies.flatMap((cp) => [...cp.ledger, ...cp.returned.map((r) => r.messageId), ...(cp.running ? [cp.running.messageId] : [])]),
    ...(before.otherCopy?.ledger ?? []),
    ...keptOtherSlots,
  ]);
  for (const m of [
    ...before.own,
    ...before.messages.map((x) => x.messageId),
    ...(before.copy?.ledger ?? []),
    ...(before.copy?.inputs.map((i) => i.messageId) ?? []),
    ...(before.copy?.sent.map((s) => s.messageId) ?? []),
    ...before.held.map((h) => h.messageId),
    ...before.returned.map((r) => r.messageId),
  ]) {
    for (const anc of ancestorIdsOf(fromSavedCopy, m)) {
      if (!keptOutside.has(anc) && !dev.gone.includes(anc)) dev.gone.push(anc);
    }
  }
}

/** Whether a record that closed in this step ended in the deletion the user confirmed, returning that conversation id or null. */
function erasedBy(before: Device, dev: Device, answer: Answer | null): string | null {
  for (const op of dev.ops) {
    const was = before.ops.find((o) => o.id === op.id);
    if (!was || was.closed || !op.closed) continue;
    const slotCopy = op.conversationId === 'this' ? dev.copy : (dev.extra[op.conversationId]?.copy ?? null);
    if (op.kind === 'revoke' && op.then === 'dropLocal' && slotCopy === null) {
      if (dev.ops.some((t) => !t.closed && t.id === op.targetOp)) continue;
      return op.conversationId;
    }
    // After a restart the record ends with the conclusion it saved before the application closed.
    const ended = was.conclusion?.answer ?? answer;
    if (op.kind === 'deleteConversation' && ended?.type === 'ok' && ended.outcome.deletion !== null && ended.outcome.deletion !== 'refused') {
      return op.conversationId;
    }
  }
  return null;
}

function reply(w: World, n: number): World | null {
  const r = w.replies[n];
  if (!r) return null;
  const next = { ...w, replies: without(w.replies, n) };
  const current = w.devices[r.to];
  // An answer reaches the computer only over the connection that carried its request.
  if (current.conn !== 'home' || current.epoch !== r.epoch || current.session !== r.session) return next;
  if (r.opId === 'sync:list' && r.answer.type === 'list') {
    // A list answer sets fields of the computer itself; one that changes none leaves the computer as it was.
    const listed = clone(current);
    syncAnswer(next, listed, r.request, r.answer);
    const fields = Object.keys(listed) as Array<keyof Device>;
    const same = fields.every((k) => listed[k] === current[k] || JSON.stringify(listed[k]) === JSON.stringify(current[k]));
    return same ? next : withDevice(next, listed);
  }
  const dev = clone(current);
  if (r.answer.type === 'error' && r.answer.code === 'dataEpochChanged') {
    dev.conn = 'off';
    dev.epoch = null;
    dev.knownDeleted = false;
    dev.listed = null;
    dev.reading = null;
    dev.newest = null;
    dev.erased = false;
    onLineChange(dev);
    return withDevice(closeConnection(next, dev), dev);
  }
  if (r.opId.startsWith('sync:') || r.opId.startsWith('user:reclaim')) {
    const { found, truths, extraTruths } = syncAnswer(next, dev, r.request, r.answer);
    for (const h of [...dev.held, ...Object.values(dev.extra).flatMap((sl) => sl.held)]) {
      if (!current.held.some((bh) => bh.messageId === h.messageId) && !Object.values(current.extra).some((sl) => sl.held.some((bh) => bh.messageId === h.messageId))) {
        dev.gone = dev.gone.filter((m) => m !== h.messageId);
      }
    }
    return withViolations({ ...withDevice(next, dev), truths, extraTruths }, found);
  }
  const problem = onAnswer(dev, r.opId, r.request, r.answer);
  for (const h of [...dev.held, ...Object.values(dev.extra).flatMap((sl) => sl.held)]) {
    if (!current.held.some((bh) => bh.messageId === h.messageId) && !Object.values(current.extra).some((sl) => sl.held.some((bh) => bh.messageId === h.messageId))) {
      dev.gone = dev.gone.filter((m) => m !== h.messageId);
    }
  }
  const problems = problem ? [`I10: ${problem}`] : [];
  // A task sent again with changed files or resent from an interrupted cloud input is a message the user wrote.
  const answeredOp = current.ops.find((o) => o.id === r.opId);
  const opConvId = answeredOp?.conversationId ?? 'this';
  const curSlotMsgs = opConvId === 'this' ? current.messages : (current.extra[opConvId]?.messages ?? []);
  const newSlotMsgs = opConvId === 'this' ? dev.messages : (dev.extra[opConvId]?.messages ?? []);
  if (answeredOp?.then === 'replace') {
    for (const m of newSlotMsgs) if (!curSlotMsgs.some((x) => x.messageId === m.messageId) && !dev.wrote.includes(m.messageId)) dev.wrote.push(m.messageId);
  }
  if (answeredOp?.kind === 'resendInterrupted' && r.answer.type === 'ok' && r.answer.outcome.result === 'accepted') {
    for (const m of newSlotMsgs) if (!curSlotMsgs.some((x) => x.messageId === m.messageId) && !dev.wrote.includes(m.messageId)) dev.wrote.push(m.messageId);
    if (answeredOp.targetRequestId && !dev.gone.includes(answeredOp.targetRequestId)) dev.gone.push(answeredOp.targetRequestId);
  }
  let attached = next.attached;
  if (answeredOp?.kind === 'dropInterrupted' && r.answer.type === 'ok' && r.answer.outcome.result === 'accepted') {
    if (answeredOp.then === 'return') {
      if (answeredOp.messageId && !dev.wrote.includes(answeredOp.messageId)) dev.wrote.push(answeredOp.messageId);
      if (answeredOp.messageId && answeredOp.attach && !attached.includes(answeredOp.messageId)) {
        attached = [...attached, answeredOp.messageId];
      }
    } else if (answeredOp.messageId && !dev.gone.includes(answeredOp.messageId)) {
      dev.gone.push(answeredOp.messageId);
    }
  }
  if (answeredOp?.kind === 'revoke' && answeredOp.resolved === 'deleteCopyHandoff' && r.answer.type === 'ok' && r.answer.outcome.target !== 'accepted') {
    for (const id of [...(answeredOp.pkg?.ledger ?? []), ...(answeredOp.pkg?.rows.map((x) => x.messageId) ?? []), ...(answeredOp.savedDrafts?.map((x) => x.messageId) ?? [])]) {
      for (const anc of ancestorIdsOf(next.fromSavedCopy, id)) {
        if (!inSavedCopy(dev, anc) && !dev.gone.includes(anc)) dev.gone.push(anc);
      }
    }
  }
  const erasedConv = erasedBy(current, dev, r.answer);
  if (erasedConv !== null) {
    const keptOtherSlots = otherSlotsIds(dev, erasedConv);
    withConversationSlot(current, erasedConv, () => {
      withConversationSlot(dev, erasedConv, () => markErased(current, dev, next.fromSavedCopy, keptOtherSlots));
    });
  }
  const slotCopyAfter = opConvId === 'this' ? dev.copy : (dev.extra[opConvId]?.copy ?? null);
  const slotCopyBefore = opConvId === 'this' ? current.copy : (current.extra[opConvId]?.copy ?? null);
  const installed = slotCopyAfter?.installedPackage ?? null;
  if (installed !== null && installed !== (slotCopyBefore?.installedPackage ?? null) && r.epoch === w.server.epoch) {
    withConversationSlot(dev, opConvId, () => {
      dev.away = [];
    });
    const srvConv = opConvId === 'this' ? w.server.conv : (w.server.spawned[opConvId] ?? emptyConversation());
    const completed = srvConv.closedMoves.find((m) => m.device === dev.id && m.end === 'completed' && m.packageVersion === installed);
    if (!completed) problems.push(`I5: ${dev.id} installed a package that was not the completed one`);
    else problems.push(...compareTruth(dev, next.packages[packageKey(dev.id, completed.requestId, installed, opConvId)] ?? null, 'package', opConvId));
  }
  return withViolations(withDevice({ ...next, attached }, dev), problems);
}

/**
 * I16: while a conversation stays in the cloud on one data line, its message file only grows. An accepted `rerun`
 * alone takes messages off its end, and the same step brings the message that runs in their place.
 * I17: the files of a rerun are back in the folder exactly when its command was accepted, unless it is under way,
 * and a computer puts back its own files once the command was accepted.
 */
function noteMessageFiles(before: World, after: World): World {
  const problems: string[] = [];
  for (const d of DEVICES) {
    const dev = after.devices[d];
    if (dev.epoch !== after.server.epoch) continue;
    for (const requestId of dev.restoredHere.slice(before.devices[d].restoredHere.length)) {
      const convs = [after.server.conv, ...Object.values(after.server.spawned)];
      const accepted = convs.some((c) => c.writer.at === 'deleted' || c.requests.some((r) => r.requestId === requestId && r.outcome.result === 'accepted'));
      if (!accepted) problems.push(`I17: ${d} put back the files of ${requestId} and its rerun was not accepted`);
    }
  }
  if (before.server === after.server || before.server.epoch !== after.server.epoch) return withViolations(after, problems);
  const ids = ['this', ...Object.keys(before.server.spawned)];
  for (const id of ids) {
    const was = id === 'this' ? before.server.conv : before.server.spawned[id];
    const is = id === 'this' ? after.server.conv : after.server.spawned[id];
    for (const requestId of is?.restoring ? [] : (is?.restored ?? [])) {
      if (!is.requests.some((r) => r.requestId === requestId && r.outcome.result === 'accepted')) problems.push(`I17: the files of ${requestId} are back and its rerun was not accepted`);
    }
    if (is && was.restoring && !is.restoring && is.requests.length > was.requests.length && !is.restored.includes(was.restoring.request.requestId)) {
      problems.push(`I17: the rerun ${was.restoring.request.requestId} was accepted and its files are not back`);
    }
    if (!is || was.writer.at !== 'cloud' || is.writer.at !== 'cloud') continue;
    const kept = was.ledger.filter((m, n) => is.ledger[n] === m).length;
    if (kept === was.ledger.length) continue;
    const brought = is.inputs.some((i) => i.sourceKind === 'rerun' && !was.inputs.some((x) => x.messageId === i.messageId));
    const onlyShorter = is.ledger.length === kept && was.ledger.slice(kept).every((m) => is.inputs.some((i) => i.messageId === m && i.removed));
    if (!brought || !onlyShorter) problems.push(`I16: the message file of ${id} went from ${was.ledger.join(',')} to ${is.ledger.join(',')}`);
  }
  return withViolations(after, problems);
}

/** One step of the world. Returns null when the action is not available or changes nothing. */
export function step(w: World, a: Action): World | null {
  const stepped = stepOnce(w, a);
  const next = stepped && noteMessageFiles(w, stepped);
  return next && trackLineChanges(w, updateDeviceFiles(w, noteEverInLedger(noteWaits(noteGoal(w, noteOwn(w, next)))), a), a);
}

function stillStoredInApp(dev: Device, messageId: string): boolean {
  if (dev.attachmentCopies.some((x) => x.messageId === messageId)) return true;
  if (dev.held.some((h) => h.messageId === messageId && h.files)) return true;
  if (dev.copy?.writable && dev.copy.ledger.includes(messageId)) return true;
  for (const sl of Object.values(dev.extra)) {
    if (sl.held.some((h) => h.messageId === messageId && h.files)) return true;
    if (sl.copy?.writable && sl.copy.ledger.includes(messageId)) return true;
  }
  if (
    dev.copies.some(
      (cp) =>
        cp.ledger.includes(messageId) ||
        (cp.running?.messageId === messageId && cp.running.attachments),
    )
  ) {
    return true;
  }
  return dev.ops.some(
    (o) =>
      !o.closed &&
      ((o.pkg?.rows ?? []).some((r) => r.messageId === messageId && r.files) ||
        (o.messageId === messageId && o.attach && o.kind === 'localRun')),
  );
}

function updateDeviceFiles(before: World, after: World, a: Action): World {
  let originals = after.originals;
  let deviceFiles = after.deviceFiles;
  for (const d of DEVICES) {
    const bDev = before.devices[d];
    const aDev = after.devices[d];
    let orig = originals[d];
    const beforeSet = new Set<string>(deviceFiles[d]);
    for (const h of [...bDev.held, ...Object.values(bDev.extra).flatMap((sl) => sl.held)]) {
      if (h.handoff === null && h.attachments && h.files) beforeSet.add(h.messageId);
    }
    const addOrig = (id: string): void => {
      if (!orig.includes(id)) orig = [...orig, id];
      beforeSet.add(id);
    };
    const bAllMsgs = [...bDev.messages, ...Object.values(bDev.extra).flatMap((sl) => sl.messages)];
    const aAllMsgs = [...aDev.messages, ...Object.values(aDev.extra).flatMap((sl) => sl.messages)];
    const finishedLocalReplace =
      a.t === 'drive' &&
      a.d === d &&
      bDev.ops.some((o) => !o.closed && o.then === 'replace' && Boolean(aDev.ops.find((ao) => ao.id === o.id)?.closed));
    if (((a.t === 'create' || a.t === 'followUp' || a.t === 'replaceTask') && a.d === d) || finishedLocalReplace) {
      for (const m of aAllMsgs) {
        if (m.attachments && !bAllMsgs.some((bm) => bm.messageId === m.messageId)) {
          addOrig(m.messageId);
        }
      }
    }
    // The computer keeps the files of the message it runs again with the record.
    if (a.t === 'rerun' && a.d === d && a.attach) beforeSet.add(aDev.lastMessageId!);
    if (a.t === 'reply' || a.t === 'replyQuit') {
      const rep = before.replies[a.n];
      if (
        rep &&
        rep.to === d &&
        bDev.conn === 'home' &&
        bDev.epoch === rep.epoch &&
        bDev.session === rep.session &&
        rep.request.kind === 'attachmentsGet' &&
        rep.answer.type === 'file' &&
        rep.answer.found
      ) {
        beforeSet.add(rep.request.messageId);
        for (const bcp of bDev.copies) {
          if (bcp.consumedOrigins?.includes(rep.request.messageId)) {
            for (const r of bcp.returned) {
              if (r.attachments && !r.attachmentsComplete) beforeSet.add(r.messageId);
            }
          }
        }
      }
      if (rep && rep.to === d) {
        const answeredOp = bDev.ops.find((o) => o.id === rep.opId);
        if (answeredOp?.then === 'replace') {
          for (const m of aDev.messages) {
            if (m.attachments && !bDev.messages.some((bm) => bm.messageId === m.messageId)) addOrig(m.messageId);
          }
        }
      }
    }
    if (a.t === 'sendReturned' && a.d === d && aDev.lastMessageId !== null && aDev.lastMessageId !== bDev.lastMessageId) {
      const removedMain = bDev.returned.find((r) => !aDev.returned.some((ar) => ar.messageId === r.messageId));
      const removedExtra = Object.entries(bDev.extra)
        .flatMap(([cid, sl]) => sl.returned.map((r) => ({ cid, r })))
        .find(({ cid, r }) => !(aDev.extra[cid]?.returned ?? []).some((ar) => ar.messageId === r.messageId))?.r;
      const removedSaved = bDev.copies
        .flatMap((cp) => cp.returned.map((r) => ({ cpId: cp.id, r })))
        .find(({ cpId, r }) => !aDev.copies.find((acp) => acp.id === cpId)?.returned.some((ar) => ar.messageId === r.messageId))?.r;
      const src = removedMain ?? removedExtra ?? removedSaved;
      if (src && beforeSet.has(src.messageId)) {
        beforeSet.add(aDev.lastMessageId);
      }
    }
    if (a.t === 'resendInterrupted' && a.d === d) {
      for (const o of aDev.ops) {
        if (
          o.kind === 'resendInterrupted' &&
          o.messageId !== null &&
          o.targetRequestId !== null &&
          !bDev.ops.some((bo) => bo.id === o.id) &&
          beforeSet.has(o.targetRequestId)
        ) {
          beforeSet.add(o.messageId);
        }
      }
    }
    const kept: string[] = [];
    for (const id of beforeSet) {
      const hasOriginal = orig.includes(id) && !aDev.movedOriginals.includes(id);
      if (hasOriginal || stillStoredInApp(aDev, id)) kept.push(id);
    }
    if (orig !== originals[d]) originals = { ...originals, [d]: orig };
    if (JSON.stringify(kept) !== JSON.stringify(deviceFiles[d])) deviceFiles = { ...deviceFiles, [d]: kept };
  }
  return originals === after.originals && deviceFiles === after.deviceFiles ? after : { ...after, originals, deviceFiles };
}

function deviceHasRealFiles(w: World, d: DeviceId, messageId: string): boolean {
  if (w.deviceFiles[d].includes(messageId)) return true;
  const dev = w.devices[d];
  return (
    dev.held.some((h) => h.handoff === null && h.messageId === messageId && h.attachments && h.files) ||
    Object.values(dev.extra).some((sl) => sl.held.some((h) => h.handoff === null && h.messageId === messageId && h.attachments && h.files))
  );
}

function noteEverInLedger(w: World): World {
  let ever = w.everInLedger;
  for (const m of w.server.conv.ledger) {
    if (!ever.includes(m)) ever = [...ever, m];
  }
  for (const sc of Object.values(w.server.spawned)) {
    for (const m of sc.ledger) {
      if (!ever.includes(m)) ever = [...ever, m];
    }
  }
  return ever === w.everInLedger ? w : { ...w, everInLedger: ever };
}

function upsertGuard(list: LineGuard[], item: LineGuard): LineGuard[] {
  const index = list.findIndex((g) => g.id === item.id);
  if (index === -1) return [...list, item];
  const copy = [...list];
  copy[index] = item;
  return copy;
}

function mapGuards(list: LineGuard[], fn: (g: LineGuard) => LineGuard): LineGuard[] {
  let out: LineGuard[] | null = null;
  for (let i = 0; i < list.length; i += 1) {
    const next = fn(list[i]);
    if (next !== list[i]) {
      if (out === null) out = list.slice(0, i);
      out.push(next);
    } else if (out !== null) {
      out.push(list[i]);
    }
  }
  return out ?? list;
}

function beforeHasAttachments(w: World, messageId: string): boolean {
  if (w.server.uploads.some((u) => u.refs.includes(messageId) || u.messageId === messageId)) return true;
  for (const d of DEVICES) {
    const dev = w.devices[d];
    const confirmedDelete = dev.erased || queueOps(dev).some(isConfirmedDelete);
    if (confirmedDelete) continue;
    if (deviceHasRealFiles(w, d, messageId)) return true;
  }
  return false;
}

function ancestorIdsOf(links: World['fromSavedCopy'], startId: string): string[] {
  const out = [startId];
  for (let i = 0; i < out.length; i += 1) {
    const cur = out[i];
    for (const f of links) {
      if (f.messageId === cur && !out.includes(f.originMessageId)) out.push(f.originMessageId);
    }
  }
  return out;
}

function orderDescendantsOf(links: World['fromSavedCopy'], startId: string): string[] {
  const out = [startId];
  for (let i = 0; i < out.length; i += 1) {
    const cur = out[i];
    for (const f of links) {
      if (f.copyId === 'main') continue;
      if (f.originMessageId === cur && !out.includes(f.messageId)) out.push(f.messageId);
    }
  }
  return out;
}

function descendantIdsOf(links: World['fromSavedCopy'], resendOps: Device['ops'], startId: string): string[] {
  const out = [startId];
  for (let i = 0; i < out.length; i += 1) {
    const cur = out[i];
    for (const f of links) {
      if (f.originMessageId === cur && !out.includes(f.messageId)) out.push(f.messageId);
    }
    for (const o of resendOps) {
      if (o.kind === 'resendInterrupted' && o.messageId === cur && o.targetRequestId !== null && !out.includes(o.targetRequestId)) {
        out.push(o.targetRequestId);
      }
    }
  }
  return out;
}

function committedLedgerOf(c: Conversation): string[] {
  if (c.writing !== null && c.written && c.disk.includes(c.writing) && !c.ledger.includes(c.writing)) {
    return [...c.ledger, c.writing];
  }
  return c.ledger;
}

function snapshotPreChange(before: World, changeAt: number, targetEpoch: number, existing: PreChangeContent[]): PreChangeContent[] {
  let out = existing;
  const allBeforeConvs: Array<[string, Conversation]> = [
    ['this', before.server.conv],
    ...Object.entries(before.server.spawned),
  ];
  const inCloudNow = (messageId: string): boolean =>
    allBeforeConvs.some(([, conv]) => {
      const ledger = committedLedgerOf(conv);
      return (
        conv.writer.at !== 'none' &&
        conv.writer.at !== 'deleted' &&
        (ledger.includes(messageId) ||
          conv.inputs.some((i) => i.messageId === messageId && i.state !== 'withdrawn' && !(i.state === 'handed' && i.received)))
      );
    });

  const add = (
    ownerDevice: DeviceId | null,
    messageId: string,
    kind: PreChangeContent['kind'],
    attachments: boolean,
    inCloudBefore: boolean,
  ): void => {
    const id = `${kind}:${changeAt}:${ownerDevice ?? 'S'}:${messageId}`;
    if (out.some((p) => p.id === id)) return;
    out = [...out, { id, changeAt, serverEpoch: targetEpoch, ownerDevice, messageId, kind, attachments, inCloudBefore, deletedByUser: false }];
  };

  const handedAndDroppedElsewhere = (id: string, onDev: DeviceId): boolean =>
    allBeforeConvs.some(([, conv]) => {
      const ledger = committedLedgerOf(conv);
      return (
        !ledger.includes(id) &&
        conv.inputs.some(
          (i) =>
            i.messageId === id &&
            i.state === 'handed' &&
            (i.holder === 'A' || i.holder === 'B') &&
            i.holder !== onDev &&
            before.devices[i.holder].gone.includes(id),
        )
      );
    });
  const activelyHeldAnywhere = (id: string): boolean =>
    DEVICES.some((x) => {
      const dv = before.devices[x];
      const movedOut = handedAndDroppedElsewhere(id, x);
      const inSlot = (sl: {
        held: Device['held'];
        returned: Device['returned'];
        copy: Device['copy'];
        messages: Device['messages'];
      }): boolean =>
        sl.held.some((h) => h.messageId === id) ||
        sl.returned.some((r) => r.messageId === id) ||
        Boolean(sl.copy && (!sl.copy.linked || sl.copy.writable) && sl.copy.ledger.includes(id)) ||
        (!movedOut &&
          sl.messages.some(
            (msg) => msg.messageId === id && (msg.mark === 'sending' || msg.mark === 'unknown' || msg.mark === 'notRun' || msg.mark === 'local'),
          ));
      return (
        inSlot(dv) ||
        Object.values(dv.extra).some((sl) => inSlot(sl)) ||
        dv.copies.some(
          (cp) =>
            cp.ledger.includes(id) ||
            cp.returned.some((r) => r.messageId === id) ||
            cp.running?.messageId === id,
        ) ||
        dv.ops.some(
          (o) =>
            !o.closed &&
            ((o.pkg?.rows ?? []).some((r) => r.messageId === id) ||
              (o.savedDrafts ?? []).some((r) => r.messageId === id) ||
              (o.messageId === id &&
                !(
                  movedOut &&
                  (o.kind === 'revoke' ||
                    (o.asked &&
                      allBeforeConvs.some(
                        ([cid, conv]) => cid === o.conversationId && conv.requests.some((r) => r.device === x && r.requestId === o.requestId),
                      )) ||
                    Boolean(dv.ops.some((r) => !r.closed && r.kind === 'revoke' && r.targetOp === o.id)))
                ))),
        )
      );
    });
  const droppedByHandedHolder = (id: string): boolean =>
    allBeforeConvs.some(([, conv]) => {
      const ledger = committedLedgerOf(conv);
      return (
        !ledger.includes(id) &&
        conv.inputs.some(
          (i) =>
            i.messageId === id &&
            i.state === 'handed' &&
            (i.holder === 'A' || i.holder === 'B') &&
            before.devices[i.holder].gone.includes(id),
        )
      );
    }) && !activelyHeldAnywhere(id);

  for (const [, conv] of allBeforeConvs) {
    if (conv.writer.at === 'none' || conv.writer.at === 'deleted') continue;
    const ledger = committedLedgerOf(conv);
    for (const i of conv.inputs) {
      if (i.hidden || i.state === 'withdrawn' || i.state === 'done' || (i.state === 'handed' && i.received) || ledger.includes(i.messageId)) {
        continue;
      }
      if (droppedByHandedHolder(i.messageId)) continue;
      if (
        before.server.revocations.some(
          (r) => r.messageId === i.messageId && (r.mode === 'always' || !['started', 'interrupted', 'done', 'handed'].includes(i.state)),
        )
      ) {
        continue;
      }
      // A raw `goalSet` injected directly onto the server without any desktop sender never existed on any computer.
      if (i.sourceKind === 'goalSet' && DEVICES.every((d) => !before.devices[d].wrote.includes(i.messageId))) continue;
      const att = i.attachments && beforeHasAttachments(before, i.messageId);
      add(null, i.messageId, 'unfinishedInput', att, true);
    }
  }

  for (const d of DEVICES) {
    const dev = before.devices[d];
    const bc = before.server.conv;
    const bcLedger = committedLedgerOf(bc);
    const confirmedMainDelete = dev.erased || queueOps(dev, 'this').some(isConfirmedDelete);
    // The words of a regenerated message on its way are those of the message it runs again, which is listed itself.
    const regenerated = (m: string): boolean => dev.ops.some((o) => !o.closed && o.messageId === m && Boolean(o.rerun?.same));
    if (!confirmedMainDelete) {
      for (const m of dev.wrote) {
        if (dev.gone.includes(m) || regenerated(m)) continue;
        const activelyHeldOnThisDev =
          inSavedCopy(dev, m) ||
          dev.held.some((h) => h.messageId === m) ||
          dev.returned.some((r) => r.messageId === m) ||
          Boolean(dev.copy && (!dev.copy.linked || dev.copy.writable) && dev.copy.ledger.includes(m)) ||
          Object.values(dev.extra).some(
            (sl) =>
              sl.held.some((h) => h.messageId === m) ||
              sl.returned.some((r) => r.messageId === m) ||
              Boolean(sl.copy && (!sl.copy.linked || sl.copy.writable) && sl.copy.ledger.includes(m)) ||
              sl.messages.some(
                (msg) => msg.messageId === m && (msg.mark === 'sending' || msg.mark === 'unknown' || msg.mark === 'notRun' || msg.mark === 'local'),
              ),
          ) ||
          dev.ops.some(
            (o) =>
              !o.closed &&
              (o.messageId === m ||
                (o.pkg?.rows ?? []).some((r) => r.messageId === m) ||
                (o.savedDrafts ?? []).some((r) => r.messageId === m)),
          ) ||
          dev.messages.some(
            (msg) => msg.messageId === m && (msg.mark === 'sending' || msg.mark === 'unknown' || msg.mark === 'notRun' || msg.mark === 'local'),
          );
        const devEpoch = dev.copy?.epoch ?? dev.epoch ?? before.server.epoch;
        if (bc.writer.at === 'deleted' && before.deletedEpoch === devEpoch && !activelyHeldOnThisDev) continue;
        const deletedInExtra = Object.entries(before.server.spawned).some(
          ([cid, sc]) =>
            sc.writer.at === 'deleted' &&
            before.deletedExtraEpochs[cid] === (dev.extra[cid]?.copy?.epoch ?? dev.epoch ?? before.server.epoch) &&
            (sc.ledger.includes(m) || sc.inputs.some((i) => i.messageId === m)),
        );
        if (deletedInExtra && !activelyHeldOnThisDev) continue;
        if (
          before.server.revocations.some((r) => r.messageId === m) &&
          !inSavedCopy(dev, m) &&
          !dev.returned.some((r) => r.messageId === m) &&
          !Object.values(dev.extra).some((sl) => sl.returned.some((r) => r.messageId === m))
        ) {
          const revokingToDrop = dev.ops.some(
            (o) => !o.closed && o.kind === 'revoke' && o.messageId === m && (o.then === 'dropLocal' || o.then === 'none'),
          );
          if (revokingToDrop && !bcLedger.includes(m)) continue;
        }
        const droppedOnServer =
          allBeforeConvs.some(([, conv]) => conv.inputs.some((i) => i.messageId === m && i.state === 'withdrawn')) &&
          !inSavedCopy(dev, m) &&
          !dev.returned.some((r) => r.messageId === m) &&
          !dev.held.some((h) => h.messageId === m) &&
          !Object.values(dev.extra).some((sl) => sl.returned.some((r) => r.messageId === m) || sl.held.some((h) => h.messageId === m));
        if (droppedOnServer) continue;
        const givenUpByTaker =
          (!inCloudNow(m) || droppedByHandedHolder(m)) &&
          DEVICES.some(
            (od) =>
              od !== d &&
              before.devices[od].gone.includes(m) &&
              (before.devices[od].took.some((k) => k.endsWith(`/${m}`)) ||
                allBeforeConvs.some(([, conv]) => conv.inputs.some((i) => i.messageId === m && i.state === 'handed' && i.holder === od))),
          ) &&
          !activelyHeldAnywhere(m);
        if (givenUpByTaker) continue;
        const takenByOther = DEVICES.some(
          (od) =>
            od !== d &&
            (before.devices[od].took.some((k) => k.endsWith(`/${m}`)) ||
              inSavedCopy(before.devices[od], m) ||
              Boolean(before.devices[od].copy?.writable && before.devices[od].copy.ledger.includes(m)) ||
              Object.values(before.devices[od].extra).some((sl) => Boolean(sl.copy?.writable && sl.copy.ledger.includes(m)))),
        );
        add(takenByOther ? null : d, m, 'writtenMessage', false, inCloudNow(m));
      }
    }
    const deviceHasFilesBefore = (messageId: string): boolean => {
      if (
        inCloudNow(messageId) &&
        before.server.uploads.some((u) => u.refs.includes(messageId) || u.messageId === messageId) &&
        !dev.unpaired &&
        before.server.paired[d] &&
        dev.pairing === before.server.pairing[d]
      ) {
        return true;
      }
      return deviceHasRealFiles(before, d, messageId);
    };
    const slotEntries: Array<[string, {
      erased: boolean;
      copy: Device['copy'];
      otherCopy: Device['otherCopy'];
      held: Device['held'];
      returned: Device['returned'];
      messages: Device['messages'];
    }]> = [['this', dev], ...Object.entries(dev.extra)];
    for (const [cid, sl] of slotEntries) {
      if (sl.erased || queueOps(dev, cid).some(isConfirmedDelete)) continue;
      const srvConv = cid === 'this' ? before.server.conv : (before.server.spawned[cid] ?? emptyConversation());
      const srvDelEpoch = cid === 'this' ? before.deletedEpoch : (before.deletedExtraEpochs[cid] ?? null);
      const srvLedger = committedLedgerOf(srvConv);
      const roDeletedOnLine = (ro: Device['copy']): boolean =>
        Boolean(ro && ro.linked && !ro.writable && srvConv.writer.at === 'deleted' && srvDelEpoch === ro.epoch);
      if (!roDeletedOnLine(sl.copy)) {
        for (const m of sl.copy?.ledger ?? []) {
          add(d, m, 'copyMessage', false, inCloudNow(m));
        }
      }
      if (!roDeletedOnLine(sl.otherCopy)) {
        for (const m of sl.otherCopy?.ledger ?? []) {
          add(d, m, 'copyMessage', false, inCloudNow(m));
        }
      }
      const checkInput = (messageId: string, attFlag: boolean, knownComplete?: boolean): void => {
        if (dev.gone.includes(messageId) || regenerated(messageId) || droppedByHandedHolder(messageId)) return;
        if (sl.copy?.ledger.includes(messageId) || srvLedger.includes(messageId)) return;
        if (dev.copies.some((cp) => cp.ledger.includes(messageId))) return;
        const att =
          knownComplete !== undefined
            ? attFlag && knownComplete && deviceHasFilesBefore(messageId)
            : (attFlag || before.attached.includes(messageId)) && deviceHasFilesBefore(messageId);
        add(d, messageId, 'unfinishedInput', att, inCloudNow(messageId));
      };
      for (const h of sl.held) checkInput(h.messageId, h.attachments);
      for (const r of sl.returned) checkInput(r.messageId, r.attachments, r.attachmentsComplete);
      for (const o of queueOps(dev, cid)) {
        for (const row of o.pkg?.rows ?? []) checkInput(row.messageId, row.attachments);
        if ((o.kind === 'createTask' || o.kind === 'followUp') && o.messageId !== null) {
          if (
            o.kind === 'createTask' &&
            o.conclusion?.answer.type === 'ok' &&
            (o.conclusion.answer.input === 'done' || srvLedger.includes(o.messageId) || Boolean(sl.copy?.ledger.includes(o.messageId)))
          ) {
            continue;
          }
          checkInput(o.messageId, o.attach);
        }
      }
      for (const m of sl.messages) {
        if (m.mark === 'sending' || m.mark === 'unknown' || m.mark === 'notRun' || m.mark === 'local' || m.mark === 'interrupted') {
          checkInput(m.messageId, m.attachments);
        }
      }
    }
    for (const cp of dev.copies) {
      const checkCpInput = (messageId: string, attFlag: boolean, knownComplete?: boolean): void => {
        if (dev.gone.includes(messageId) || droppedByHandedHolder(messageId)) return;
        if (cp.ledger.includes(messageId)) return;
        const att =
          knownComplete !== undefined
            ? attFlag && knownComplete && deviceHasFilesBefore(messageId)
            : (attFlag || before.attached.includes(messageId)) && deviceHasFilesBefore(messageId);
        add(d, messageId, 'unfinishedInput', att, inCloudNow(messageId));
      };
      for (const r of cp.returned) checkCpInput(r.messageId, r.attachments, r.attachmentsComplete);
      if (cp.running) checkCpInput(cp.running.messageId, cp.running.attachments);
    }
    for (const so of allQueueOps(dev)) {
      if (so.copyId !== null) {
        for (const row of so.pkg?.rows ?? []) {
          if (!dev.gone.includes(row.messageId)) {
            const att = row.attachments && deviceHasFilesBefore(row.messageId);
            add(d, row.messageId, 'unfinishedInput', att, inCloudNow(row.messageId));
          }
        }
        for (const m of so.pkg?.ledger ?? []) {
          add(d, m, 'copyMessage', false, inCloudNow(m));
        }
      }
    }
  }
  return out;
}

function snapshotPreChangeOrders(
  before: World,
  changeAt: number,
  existing: PreChangeOrder[],
  onlyDevice?: DeviceId,
): PreChangeOrder[] {
  let out = existing;
  const pushOrder = (key: string, device: DeviceId | null, ledgerRaw: string[], pendingRaw: string[]): void => {
    const ledgerDedup = [...new Set(ledgerRaw)];
    const ledgerSet = new Set(ledgerDedup);
    const pendingDedup = [...new Set(pendingRaw.filter((x) => !ledgerSet.has(x)))];
    const items = [...ledgerDedup, ...pendingDedup];
    if (items.length < 2) return;
    const id = `order:${changeAt}:${device ?? 'S'}:${key}`;
    if (out.some((o) => o.id === id)) return;
    out = [...out, { id, changeAt, device, items, ledgerCount: ledgerDedup.length }];
  };
  if (onlyDevice === undefined) {
    const allSrv: Array<[string, Conversation]> = [['this', before.server.conv], ...Object.entries(before.server.spawned)];
    for (const [cid, sc] of allSrv) {
      if (sc.writer.at === 'none' || sc.writer.at === 'deleted') continue;
      const srvInps = [...sc.inputs]
        .filter((i) => !i.hidden && i.state !== 'withdrawn' && i.state !== 'done' && !(i.state === 'handed' && i.received))
        .sort((a, b) => a.position - b.position)
        .map((i) => i.messageId);
      pushOrder(`srv:${cid}`, null, [...sc.ledger], srvInps);
    }
  }
  for (const d of onlyDevice !== undefined ? [onlyDevice] : DEVICES) {
    const dev = before.devices[d];
    const slotIds = ['this', ...Object.keys(dev.extra).sort()];
    for (const cid of slotIds) {
      withConversationSlot(dev, cid, () => {
        if (dev.erased || queueOps(dev, cid).some(isConfirmedDelete)) return;
        const ledgerPart = [...(dev.copy?.ledger ?? [])];
        const activeCopyInputs = [...(dev.copy?.inputs ?? [])]
          .filter((i) => i.content && i.state !== 'withdrawn' && i.state !== 'done' && !(i.state === 'handed' && i.received))
          .sort((a, b) => a.position - b.position)
          .map((i) => i.messageId);
        const pendingPart: string[] = [
          ...activeCopyInputs,
          ...(dev.copy?.sent.map((s) => s.messageId) ?? []),
          ...dev.held.map((h) => h.messageId),
          ...queueOps(dev, cid)
            .filter((o) => o.copyId === null)
            .flatMap((o) => [...(o.pkg?.rows.map((r) => r.messageId) ?? []), ...(o.messageId !== null ? [o.messageId] : [])]),
          ...dev.messages
            .filter((m) => m.mark === 'sending' || m.mark === 'unknown' || m.mark === 'notRun' || m.mark === 'local' || m.mark === 'interrupted')
            .map((m) => m.messageId),
          ...dev.returned.map((r) => r.messageId),
        ];
        if (dev.seenOrder.length > 0 && pendingPart.length > 1) {
          pendingPart.sort((a, b) => {
            const pa = dev.seenOrder.indexOf(a);
            const pb = dev.seenOrder.indexOf(b);
            if (pa !== -1 && pb !== -1) return pa - pb;
            return 0;
          });
        }
        pushOrder(`slot:${cid}`, d, ledgerPart, pendingPart);
        if (dev.otherCopy) {
          const otherInputs = [...dev.otherCopy.inputs]
            .filter((i) => i.content && i.state !== 'withdrawn' && i.state !== 'done' && !(i.state === 'handed' && i.received))
            .sort((a, b) => a.position - b.position)
            .map((i) => i.messageId);
          pushOrder(`other:${cid}`, d, [...dev.otherCopy.ledger], otherInputs);
        }
      });
    }
    for (const cp of dev.copies) {
      const cpLedger = [...cp.ledger, ...(cp.running ? [cp.running.messageId] : [])];
      const cpPending = [
        ...cp.returned.map((r) => r.messageId),
        ...allQueueOps(dev)
          .filter((o) => o.copyId === cp.id)
          .flatMap((o) => [...(o.pkg?.rows.map((r) => r.messageId) ?? [])]),
      ];
      pushOrder(`copy:${cp.id}`, d, cpLedger, cpPending);
    }
  }
  return out;
}

function checkPreChangeOrders(w: World): string[] {
  const problems: string[] = [];
  if (w.preChangeOrders.length === 0) return problems;
  const fullSequences: Array<{ label: string; device: DeviceId | null; spawned: boolean; list: string[] }> = [];
  const draftSequences: Array<{ label: string; device: DeviceId | null; spawned: boolean; list: string[] }> = [];
  const pushSeq = (
    target: Array<{ label: string; device: DeviceId | null; spawned: boolean; list: string[] }>,
    label: string,
    device: DeviceId | null,
    items: string[],
    spawned = false,
  ): void => {
    const dedup = [...new Set(items)];
    if (dedup.length >= 2) target.push({ label, device, spawned, list: dedup });
  };
  if (w.server.conv.writer.at !== 'none' && w.server.conv.writer.at !== 'deleted') {
    const srvInps = [...w.server.conv.inputs]
      .filter((i) => !i.hidden && i.state !== 'withdrawn' && i.state !== 'done' && !(i.state === 'handed' && i.received))
      .sort((a, b) => a.position - b.position)
      .map((i) => i.messageId);
    pushSeq(fullSequences, 'server conversation', null, [...w.server.conv.ledger, ...srvInps], false);
    pushSeq(draftSequences, 'server conversation inputs', null, srvInps, false);
  }
  for (const [convId, sc] of Object.entries(w.server.spawned)) {
    if (sc.writer.at !== 'none' && sc.writer.at !== 'deleted') {
      const spInps = [...sc.inputs]
        .filter((i) => !i.hidden && i.state !== 'withdrawn' && i.state !== 'done' && !(i.state === 'handed' && i.received))
        .sort((a, b) => a.position - b.position)
        .map((i) => i.messageId);
      pushSeq(fullSequences, `cloud conversation ${convId}`, null, [...sc.ledger, ...spInps], true);
      pushSeq(draftSequences, `cloud conversation ${convId} inputs`, null, spInps, true);
    }
  }
  for (const d of DEVICES) {
    const dev = w.devices[d];
    const slotIds = ['this', ...Object.keys(dev.extra).sort()];
    for (const cid of slotIds) {
      withConversationSlot(dev, cid, () => {
        const copyInps = [...(dev.copy?.inputs ?? [])]
          .filter((i) => i.content && i.state !== 'withdrawn' && i.state !== 'done' && !(i.state === 'handed' && i.received))
          .sort((a, b) => a.position - b.position)
          .map((i) => i.messageId);
        const slotItems = [
          ...(dev.copy?.ledger ?? []),
          ...copyInps,
          ...dev.held.map((h) => h.messageId),
          ...dev.returned.map((r) => r.messageId),
        ];
        pushSeq(fullSequences, cid === 'this' ? `copy on ${d}` : `copy ${cid} on ${d}`, d, slotItems);
        pushSeq(draftSequences, cid === 'this' ? `held inputs on ${d}` : `held inputs ${cid} on ${d}`, d, dev.held.map((h) => h.messageId));
        if (dev.otherCopy) {
          const otherInps = [...dev.otherCopy.inputs]
            .filter((i) => i.content && i.state !== 'withdrawn' && i.state !== 'done' && !(i.state === 'handed' && i.received))
            .sort((a, b) => a.position - b.position)
            .map((i) => i.messageId);
          pushSeq(fullSequences, `otherCopy ${cid} on ${d}`, d, [...dev.otherCopy.ledger, ...otherInps]);
          pushSeq(draftSequences, `otherCopy inputs ${cid} on ${d}`, d, otherInps);
        }
      });
    }
    for (const cp of dev.copies) {
      pushSeq(fullSequences, `saved copy ${cp.id} on ${d}`, d, [
        ...cp.ledger,
        ...(cp.running ? [cp.running.messageId] : []),
        ...cp.returned.map((r) => r.messageId),
      ]);
      pushSeq(draftSequences, `saved copy ${cp.id} drafts on ${d}`, d, cp.returned.map((r) => r.messageId));
    }
  }
  if (fullSequences.length === 0 && draftSequences.length === 0) return problems;
  for (const ord of w.preChangeOrders) {
    const fams = ord.items.map((item) => orderDescendantsOf(w.fromSavedCopy, item));
    for (let i = 0; i < ord.items.length; i += 1) {
      for (let j = i + 1; j < ord.items.length; j += 1) {
        const famI = fams[i].filter((id) => !fams[j].includes(id));
        const famJ = fams[j].filter((id) => !fams[i].includes(id));
        const targets = i < ord.ledgerCount ? fullSequences : draftSequences;
        for (const { label, device: seqDevice, spawned, list } of targets) {
          if (seqDevice !== null) {
            if (ord.device !== seqDevice) continue;
          } else if (!spawned && ord.device !== null) {
            continue;
          }
          let idxI = -1;
          for (const id of famI) {
            const k = list.indexOf(id);
            if (k !== -1 && (idxI === -1 || k < idxI)) idxI = k;
          }
          if (idxI === -1) continue;
          let idxJ = -1;
          for (const id of famJ) {
            const k = list.indexOf(id);
            if (k !== -1 && (idxJ === -1 || k < idxJ)) idxJ = k;
          }
          if (idxJ !== -1 && idxI > idxJ) {
            problems.push(
              `I14: in ${label}, pre-change items ${ord.items[i]} and ${ord.items[j]} from change ${ord.changeAt} reversed order`,
            );
          }
        }
      }
    }
  }
  return problems;
}

function collectServerGuardsFromBefore(
  source: Saved,
  revocations: Server['revocations'],
  targetEpoch: number,
  at: number,
  afterServer: Server,
  existing: LineGuard[],
  onlyConvIds?: Set<string>,
): LineGuard[] {
  let lineGuards = existing;
  const entries: Array<[string, Conversation]> = [['this', source.conv], ...Object.entries(source.spawned ?? {})];
  for (const [convId, sc] of entries) {
    if (onlyConvIds !== undefined && !onlyConvIds.has(convId)) continue;
    if (sc.writer.at === 'none' || sc.writer.at === 'deleted') continue;
    const removedByCreateRevoke =
      sc.writer.at === 'cloud' &&
      sc.foreignSeq === null &&
      revocations.some(
        (r) =>
          (r.conversationId ?? 'this') === convId &&
          r.sourceKind === 'create' &&
          sc.inputs.some((i) => i.messageId === r.messageId && i.sender === r.device && i.sourceRequestId === r.sourceRequestId),
      );
    if (removedByCreateRevoke) continue;
    const ledger = committedLedgerOf(sc);
    for (const m of ledger) {
      lineGuards = upsertGuard(lineGuards, {
        id: `serverLedger:${convId}:${targetEpoch}:${m}`,
        kind: 'serverLedger',
        conversationId: convId,
        atDevice: null,
        holderDevice: null,
        changeAt: at,
        serverEpoch: targetEpoch,
        locationRevision: null,
        copyId: null,
        targetId: m,
        messageId: m,
        hadAttachments: false,
        launchesAtChange: 0,
        execsAtChange: 0,
        goalInputsAtChange: 0,
        goalTurnsAtChange: 0,
        acted: false,
      });
    }
    const afterConv = convId === 'this' ? afterServer.conv : (afterServer.spawned[convId] ?? emptyConversation());
    const goalInputsNow = afterConv.inputs.filter((i) => i.source === 'goal').length;
    if (sc.goal === 'set') {
      lineGuards = upsertGuard(lineGuards, {
        id: `serverGoal:${convId}:${targetEpoch}`,
        kind: 'serverGoal',
        conversationId: convId,
        atDevice: null,
        holderDevice: null,
        changeAt: at,
        serverEpoch: targetEpoch,
        locationRevision: null,
        copyId: null,
        targetId: 'goal',
        messageId: null,
        hadAttachments: false,
        launchesAtChange: 0,
        execsAtChange: 0,
        goalInputsAtChange: goalInputsNow,
        goalTurnsAtChange: sc.goalTurns,
        acted: false,
      });
    }
    for (const i of sc.inputs) {
      if (
        i.hidden ||
        i.source === 'goal' ||
        i.state === 'withdrawn' ||
        i.state === 'done' ||
        ledger.includes(i.messageId) ||
        (i.state === 'handed' && i.received)
      ) {
        continue;
      }
      const revokedBefore = revocations.some(
        (r) =>
          (r.conversationId ?? 'this') === convId &&
          r.messageId === i.messageId &&
          i.sender === r.device &&
          i.sourceRequestId === r.sourceRequestId &&
          (r.mode === 'always' || (!['started', 'interrupted', 'done'].includes(i.state) && !(i.state === 'handed' && i.received))),
      );
      if (revokedBefore) continue;
      const already = lineGuards.some(
        (g) => g.kind === 'serverInput' && (g.conversationId ?? 'this') === convId && g.serverEpoch === targetEpoch && g.messageId === i.messageId && !g.acted,
      );
      if (already) continue;
      const hadUp =
        i.attachments &&
        source.uploads.some((u) => u.conversation === convId && (u.refs.includes(i.messageId) || u.messageId === i.messageId));
      lineGuards = upsertGuard(lineGuards, {
        id: `serverInput:${convId}:${targetEpoch}:${i.messageId}`,
        kind: 'serverInput',
        conversationId: convId,
        atDevice: null,
        holderDevice: null,
        changeAt: at,
        serverEpoch: targetEpoch,
        locationRevision: null,
        copyId: null,
        targetId: i.messageId,
        messageId: i.messageId,
        hadAttachments: hadUp,
        launchesAtChange: i.launches.length,
        execsAtChange: 0,
        goalInputsAtChange: 0,
        goalTurnsAtChange: 0,
        acted: false,
      });
    }
  }
  return lineGuards;
}

/**
 * Ghost observer for I13 and I14 (§2.1.1): records each data-line or pairing change along with every item started
 * before the change, tracks user actions on the current data line or in a saved copy, and reports any premature
 * execution or deletion.
 */
function trackLineChanges(before: World, after: World, a: Action): World {
  let changeSeq = after.changeSeq;
  let lineGuards = after.lineGuards;
  let preChange = after.preChange;
  let preChangeOrders = after.preChangeOrders;
  let totalExecs = after.totalExecs;
  const violations: string[] = [];

  if (a.t === 'localStart') {
    const d = a.d;
    let ran = Object.keys(after.devices[d].execs).find((m) => (after.devices[d].execs[m] ?? 0) > (before.devices[d].execs[m] ?? 0));
    if (ran === undefined) {
      for (const [cid, sl] of Object.entries(after.devices[d].extra)) {
        const bSl = before.devices[d].extra[cid];
        const found = Object.keys(sl.execs).find((m) => (sl.execs[m] ?? 0) > (bSl?.execs[m] ?? 0));
        if (found !== undefined) {
          ran = found;
          break;
        }
      }
    }
    if (ran !== undefined) {
      totalExecs = { ...totalExecs, [d]: { ...totalExecs[d], [ran]: (totalExecs[d][ran] ?? 0) + 1 } };
    }
  }

  if (a.t === 'heldToReturned') {
    const d = a.d;
    const moved = before.devices[d].held.find((h) => !after.devices[d].held.some((x) => x.messageId === h.messageId && x.handoff === h.handoff));
    if (
      moved &&
      moved.handoff !== null &&
      moved.line !== null &&
      after.devices[d].conn === 'home' &&
      after.devices[d].epoch === moved.line.epoch &&
      moved.line.epoch === after.server.epoch &&
      after.server.paired[d] &&
      moved.line.pairing === after.server.pairing[d] &&
      !after.devices[d].unpaired
    ) {
      const inp = after.server.conv.inputs.find((i) => i.messageId === moved.messageId && i.handoff === moved.handoff);
      if (inp && !inp.received) {
        violations.push(`I2: ${d} returned ${moved.messageId} before confirming receipt to the server`);
      }
    }
  }

  for (const d of DEVICES) {
    const userDeletedDetached =
      a.t === 'deleteConversation' &&
      a.d === d &&
      before.devices[d].copy !== null &&
      !before.devices[d].copy!.linked;
    if (!userDeletedDetached && before.devices[d].copy?.detached && after.devices[d].copy !== null && !after.devices[d].copy!.detached) {
      violations.push(`I13: detached copy on ${d} was overwritten`);
    }
    let unaskedDropTargetId: string | null = null;
    for (const op of after.devices[d].ops) {
      const was = before.devices[d].ops.find((o) => o.id === op.id);
      if (was === undefined || was.closed || !op.closed) continue;
      if (op.conversationId === 'this' && op.kind === 'revoke' && op.then === 'dropLocal' && after.devices[d].copy === null) {
        const target = before.devices[d].ops.find((o) => o.id === op.targetOp);
        if (target && !target.asked && !target.published) unaskedDropTargetId = target.messageId;
      }
    }
    const closedPureLocalDelete =
      a.t === 'deleteConversation' &&
      a.d === d &&
      before.devices[d].copy !== null &&
      !before.devices[d].copy!.linked &&
      (after.devices[d].copy === null || after.devices[d].copy!.linked);
    if (unaskedDropTargetId !== null) {
      const droppedId = unaskedDropTargetId;
      preChange = mapPreChange(preChange, (item) =>
        !item.deletedByUser && item.messageId === droppedId && !keptInCopyOrSpawned(after, item)
          ? { ...item, deletedByUser: true }
          : item,
      );
    }
    if (closedPureLocalDelete) {
      const localDeletedIds = new Set<string>([
        ...(before.devices[d].copy?.ledger ?? []),
        ...before.devices[d].held.map((h) => h.messageId),
        ...before.devices[d].returned.map((r) => r.messageId),
        ...before.devices[d].messages.map((m) => m.messageId),
      ]);
      lineGuards = mapGuards(lineGuards, (g) =>
        g.kind === 'desktopCopyMsg' && g.atDevice === d && g.copyId === null && g.messageId !== null && localDeletedIds.has(g.messageId)
          ? { ...g, acted: true }
          : g,
      );
      preChange = mapPreChange(preChange, (item) => {
        if (item.deletedByUser || item.ownerDevice !== d || !localDeletedIds.has(item.messageId)) return item;
        const kept = item.kind === 'copyMessage' ? keptCopyMessageOn(after, item, d) : keptInCopyOrSpawned(after, item);
        return kept ? item : { ...item, deletedByUser: true };
      });
    }
    const repForDev = a.t === 'reply' ? before.replies[a.n] : undefined;
    const acceptedOutcome =
      repForDev !== undefined && repForDev.to === d
        ? repForDev.answer.type === 'ok' && repForDev.answer.outcome.result === 'accepted'
          ? repForDev.answer.outcome
          : repForDev.answer.type === 'result' && repForDev.answer.known && repForDev.answer.outcome?.result === 'accepted'
            ? repForDev.answer.outcome
            : null
        : null;
    if (acceptedOutcome !== null && repForDev !== undefined && after.server.conv.writer.at === 'deleted' && after.deletedEpoch === repForDev.epoch) {
      const answeredBeforeOp = before.devices[d].ops.find((o) => o.id === repForDev.opId && !o.closed);
      const targetBeforeOp =
        answeredBeforeOp?.kind === 'revoke' &&
        answeredBeforeOp.targetOp !== null &&
        ((answeredBeforeOp.targetKind === 'toCloud' && acceptedOutcome.target === 'accepted') ||
          (answeredBeforeOp.targetKind === 'input' && acceptedOutcome.revoke === 'committed'))
          ? before.devices[d].ops.find((o) => o.id === answeredBeforeOp.targetOp && !o.closed)
          : undefined;
      const candidateOp = targetBeforeOp ?? answeredBeforeOp;
      const closedNow =
        candidateOp !== undefined && Boolean(after.devices[d].ops.find((ao) => ao.id === candidateOp.id)?.closed);
      if (closedNow && candidateOp && (candidateOp.kind === 'toCloud' || candidateOp.kind === 'followUp' || candidateOp.kind === 'createTask')) {
        const ansInput = repForDev.answer.type === 'ok' || repForDev.answer.type === 'result' ? repForDev.answer.input : null;
        const ranOnCreate =
          candidateOp.kind === 'createTask' &&
          ((ansInput !== null && hasPermit(ansInput)) || acceptedOutcome.revoke === 'committed');
        const acceptedThenDeletedIds = new Set<string>();
        if (candidateOp.messageId !== null && !ranOnCreate) {
          acceptedThenDeletedIds.add(candidateOp.messageId);
        }
        for (const row of candidateOp.pkg?.rows ?? []) acceptedThenDeletedIds.add(row.messageId);
        for (const id of acceptedThenDeletedIds) {
          preChange = mapPreChange(preChange, (item) =>
            !item.deletedByUser && item.messageId === id && !keptInCopyOrSpawned(after, item)
              ? { ...item, deletedByUser: true }
              : item,
          );
        }
      }
    }
    if (acceptedOutcome !== null && repForDev !== undefined) {
      const closedRevokeDrop = before.devices[d].ops.find(
        (o) =>
          o.id === repForDev.opId &&
          !o.closed &&
          o.kind === 'revoke' &&
          o.then === 'dropLocal' &&
          o.messageId !== null &&
          Boolean(after.devices[d].ops.find((ao) => ao.id === o.id)?.closed),
      );
      const revOutcome =
        repForDev.answer.type === 'ok'
          ? repForDev.answer.outcome.revoke
          : repForDev.answer.type === 'result' && repForDev.answer.known
            ? (repForDev.answer.outcome?.revoke ?? null)
            : null;
      if (
        closedRevokeDrop?.messageId &&
        (revOutcome === 'withdrawn' || revOutcome === 'neverReceived' || (acceptedOutcome.conversation === 'removed' && revOutcome !== 'committed')) &&
        (closedRevokeDrop.conversationId === 'this' || after.devices[d].gone.includes(closedRevokeDrop.messageId))
      ) {
        const dropId = closedRevokeDrop.messageId;
        for (const id of ancestorIdsOf(after.fromSavedCopy, dropId)) {
          preChange = mapPreChange(preChange, (item) =>
            !item.deletedByUser && item.messageId === id && !keptInCopyOrSpawned(after, item)
              ? { ...item, deletedByUser: true }
              : item,
          );
        }
      }
      const closedDeleteCopyHandoff = before.devices[d].ops.find(
        (o) =>
          o.id === repForDev.opId &&
          !o.closed &&
          o.kind === 'revoke' &&
          o.resolved === 'deleteCopyHandoff' &&
          Boolean(after.devices[d].ops.find((ao) => ao.id === o.id)?.closed),
      );
      if (closedDeleteCopyHandoff && acceptedOutcome.target !== 'accepted') {
        const droppedIds = new Set<string>([
          ...(closedDeleteCopyHandoff.pkg?.ledger ?? []),
          ...(closedDeleteCopyHandoff.pkg?.rows.map((x) => x.messageId) ?? []),
          ...(closedDeleteCopyHandoff.savedDrafts?.map((x) => x.messageId) ?? []),
        ]);
        for (const dropId of droppedIds) {
          for (const id of ancestorIdsOf(after.fromSavedCopy, dropId)) {
            preChange = mapPreChange(preChange, (item) =>
              !item.deletedByUser && item.messageId === id && !keptInCopyOrSpawned(after, item)
                ? { ...item, deletedByUser: true }
                : item,
            );
          }
        }
      }
      const closedConfirmedDelete = before.devices[d].ops.find(
        (o) =>
          o.id === repForDev.opId &&
          !o.closed &&
          (o.kind === 'deleteConversation' || (o.kind === 'revoke' && o.then === 'dropLocal')) &&
          Boolean(after.devices[d].ops.find((ao) => ao.id === o.id)?.closed),
      );
      if (closedConfirmedDelete) {
        const delConvId = closedConfirmedDelete.conversationId;
        const aSlot = delConvId === 'this' ? after.devices[d] : (after.devices[d].extra[delConvId] ?? null);
        const bSlot = delConvId === 'this' ? before.devices[d] : (before.devices[d].extra[delConvId] ?? null);
        const slotErased =
          aSlot === null ||
          (aSlot.copy === null && aSlot.held.length === 0 && aSlot.returned.length === 0);
        if (slotErased) {
          lineGuards = mapGuards(lineGuards, (g) =>
            g.kind === 'desktopCopyMsg' && g.atDevice === d && g.copyId === null && (g.conversationId ?? 'this') === delConvId
              ? { ...g, acted: true }
              : g,
          );
          const erasedLocalIds = new Set<string>([
            ...(bSlot?.copy?.ledger ?? []),
            ...(bSlot?.held.map((h) => h.messageId) ?? []),
            ...(bSlot?.returned.map((r) => r.messageId) ?? []),
            ...(bSlot?.messages.map((m) => m.messageId) ?? []),
          ]);
          const srvConv = delConvId === 'this' ? after.server.conv : (after.server.spawned[delConvId] ?? emptyConversation());
          const serverConvLive = srvConv.writer.at !== 'none' && srvConv.writer.at !== 'deleted';
          for (const rawId of erasedLocalIds) {
            for (const id of ancestorIdsOf(after.fromSavedCopy, rawId)) {
              const stillOnCloud =
                serverConvLive &&
                (srvConv.ledger.includes(id) ||
                  srvConv.inputs.some(
                    (i) => i.messageId === id && i.state !== 'withdrawn' && !(i.state === 'handed' && i.received),
                  ));
              if (stillOnCloud) continue;
              preChange = mapPreChange(preChange, (item) => {
                if (item.deletedByUser || item.messageId !== id) return item;
                const kept =
                  item.kind === 'copyMessage' && item.ownerDevice !== null
                    ? keptCopyMessageOn(after, item, item.ownerDevice)
                    : keptInCopyOrSpawned(after, item);
                return kept ? item : { ...item, deletedByUser: true };
              });
            }
          }
        }
      }
    }
    // If a stale read-only cloud copy was saved into `copies` before replacement, bind its guard to the new copy id.
    const addedCopies = after.devices[d].copies.filter((cp) => !before.devices[d].copies.some((old) => old.id === cp.id));
    for (const addedCopy of addedCopies) {
      lineGuards = mapGuards(lineGuards, (g) =>
        g.kind === 'desktopCopyMsg' && g.atDevice === d && g.copyId === null && !g.acted && g.messageId !== null && addedCopy.ledger.includes(g.messageId)
          ? { ...g, copyId: addedCopy.id }
          : g,
      );
    }
    for (const curCopy of [after.devices[d].copy, after.devices[d].otherCopy]) {
      if (curCopy !== null && curCopy.linked && curCopy.epoch !== null) {
        const curEpoch = curCopy.epoch;
        lineGuards = mapGuards(lineGuards, (g) =>
          g.kind === 'desktopCopyMsg' &&
          g.atDevice === d &&
          g.copyId === null &&
          !g.acted &&
          g.serverEpoch !== curEpoch &&
          g.messageId !== null &&
          curCopy.ledger.includes(g.messageId)
            ? { ...g, serverEpoch: curEpoch, acted: after.deletedEpoch === curEpoch }
            : g,
        );
      }
    }
  }

  if (after.requests.length > before.requests.length) {
    const env = after.requests[after.requests.length - 1];
    if (lineGuards.some((g) => g.kind === 'desktopOp' && g.atDevice === env.from && g.targetId === env.opId)) {
      violations.push(`I13: closed pre-change op ${env.opId} on ${env.from} sent ${env.body.kind} after a data-line change`);
    }
  }

  const liveCloudItemOn = (epoch: number, messageId: string, excludingHandedTo?: DeviceId): boolean =>
    after.server.epoch === epoch &&
    [after.server.conv, ...Object.values(after.server.spawned)].some(
      (conv) =>
        conv.writer.at !== 'none' &&
        conv.writer.at !== 'deleted' &&
        (conv.ledger.includes(messageId) ||
          conv.inputs.some(
            (i) =>
              i.messageId === messageId &&
              i.state !== 'withdrawn' &&
              !(i.state === 'handed' && i.received) &&
              !(excludingHandedTo !== undefined && i.state === 'handed' && i.holder === excludingHandedTo) &&
              !(
                i.state === 'handed' &&
                (i.holder === 'A' || i.holder === 'B') &&
                (after.devices[i.holder].gone.includes(messageId) || after.devices[i.holder].consumedDrafts.includes(messageId))
              ),
          )),
    );

  const hasLiveCopyOrSpawnedForItem = (_rootId: string, item: PreChangeContent): boolean => keptInCopyOrSpawned(after, item);

  // User actions on saved copies or on the current data line.
  if (a.t === 'toCloud' && a.conversationId !== undefined && a.conversationId !== 'this') {
    const d = a.d;
    const bcp = before.devices[d].copies.find((x) => x.id === a.conversationId);
    if (bcp) {
      lineGuards = mapGuards(lineGuards, (g) =>
        (g.kind === 'desktopCopyMsg' || g.kind === 'desktopDraft' || g.kind === 'desktopWritableGoal') &&
        g.atDevice === d &&
        g.copyId === bcp.id
          ? { ...g, acted: true }
          : g,
      );
      for (const rawId of [...bcp.ledger, ...bcp.returned.map((r) => r.messageId)]) {
        for (const id of ancestorIdsOf(after.fromSavedCopy, rawId)) {
          lineGuards = mapGuards(lineGuards, (g) =>
            g.kind === 'serverInput' && g.holderDevice === d && g.messageId === id ? { ...g, acted: true } : g,
          );
        }
      }
    }
  } else if (a.t === 'sendReturned' || a.t === 'dropReturned') {
    const d = a.d;
    const markDroppedDraft = (id: string): void => {
      preChange = mapPreChange(preChange, (item) => {
        if (item.deletedByUser || item.messageId !== id) return item;
        if (item.inCloudBefore && liveCloudItemOn(item.serverEpoch, id, d)) return item;
        if (!hasLiveCopyOrSpawnedForItem(id, item)) {
          if (item.attachments && keptInCopyOrSpawned(after, { ...item, attachments: false })) {
            return { ...item, attachments: false };
          }
          return { ...item, deletedByUser: true };
        }
        return item;
      });
    };
    const checkReturnedSlot = (bRet: Device['returned'], aRet: Device['returned']): void => {
      for (const r of bRet) {
        if (!aRet.some((x) => x.messageId === r.messageId)) {
          for (const id of ancestorIdsOf(after.fromSavedCopy, r.messageId)) {
            lineGuards = mapGuards(lineGuards, (g) =>
              g.kind === 'serverInput' && g.holderDevice === d && g.messageId === id ? { ...g, acted: true } : g,
            );
            if (a.t === 'dropReturned') {
              markDroppedDraft(id);
            }
          }
        }
      }
    };
    checkReturnedSlot(before.devices[d].returned, after.devices[d].returned);
    for (const cid of Object.keys(before.devices[d].extra)) {
      checkReturnedSlot(before.devices[d].extra[cid].returned, after.devices[d].extra[cid]?.returned ?? []);
    }
    for (const bcp of before.devices[d].copies) {
      const acp = after.devices[d].copies.find((x) => x.id === bcp.id);
      for (const r of bcp.returned) {
        if (!acp?.returned.some((x) => x.messageId === r.messageId)) {
          lineGuards = mapGuards(lineGuards, (g) =>
            g.kind === 'desktopDraft' && g.atDevice === d && g.copyId === bcp.id && g.messageId === r.messageId ? { ...g, acted: true } : g,
          );
          for (const id of ancestorIdsOf(after.fromSavedCopy, r.messageId)) {
            lineGuards = mapGuards(lineGuards, (g) =>
              g.kind === 'serverInput' && g.holderDevice === d && g.messageId === id ? { ...g, acted: true } : g,
            );
            if (a.t === 'dropReturned') {
              markDroppedDraft(id);
            }
          }
        }
      }
    }
  } else if (a.t === 'deleteCopy') {
    const d = a.d;
    for (const bcp of before.devices[d].copies) {
      if (!after.devices[d].copies.some((x) => x.id === bcp.id)) {
        const aDevNow = after.devices[d];
        const stillKeptOnDev = (msgId: string): boolean =>
          Boolean(aDevNow.copy?.ledger.includes(msgId)) ||
          Boolean(aDevNow.otherCopy?.ledger.includes(msgId)) ||
          Object.values(aDevNow.extra).some((sl) => Boolean(sl.copy?.ledger.includes(msgId)) || Boolean(sl.otherCopy?.ledger.includes(msgId))) ||
          aDevNow.copies.some((cp) => cp.ledger.includes(msgId));
        lineGuards = mapGuards(lineGuards, (g) => {
          if (
            (g.kind === 'desktopCopyMsg' || g.kind === 'desktopDraft' || g.kind === 'desktopWritableGoal') &&
            g.atDevice === d &&
            g.copyId === bcp.id
          ) {
            return { ...g, acted: true };
          }
          if (
            g.kind === 'desktopCopyMsg' &&
            g.atDevice === d &&
            g.copyId === null &&
            g.messageId !== null &&
            bcp.ledger.includes(g.messageId) &&
            !stillKeptOnDev(g.messageId)
          ) {
            return { ...g, acted: true };
          }
          return g;
        });
        const awaitingConfirm = after.devices[d].ops.some(
          (o) => !o.closed && o.copyId === bcp.id && o.resolved === 'deleteCopyHandoff',
        );
        const packedIds = before.devices[d].ops
          .filter((o) => !o.closed && o.copyId === bcp.id)
          .flatMap((o) => [...(o.pkg?.ledger ?? []), ...(o.pkg?.rows.map((r) => r.messageId) ?? []), ...(o.savedDrafts?.map((r) => r.messageId) ?? [])]);
        for (const rawId of [...bcp.ledger, ...bcp.returned.map((r) => r.messageId), ...packedIds]) {
          for (const id of ancestorIdsOf(after.fromSavedCopy, rawId)) {
            lineGuards = mapGuards(lineGuards, (g) =>
              g.kind === 'serverInput' && g.holderDevice === d && g.messageId === id ? { ...g, acted: true } : g,
            );
            if (!awaitingConfirm) {
              preChange = mapPreChange(preChange, (item) => {
                if (item.deletedByUser || item.messageId !== id) return item;
                if (item.kind === 'copyMessage' && item.ownerDevice === d) {
                  return keptCopyMessageOn(after, item, d) ? item : { ...item, deletedByUser: true };
                }
                return !hasLiveCopyOrSpawnedForItem(id, item) && !(item.inCloudBefore && liveCloudItemOn(item.serverEpoch, id, d))
                  ? { ...item, deletedByUser: true }
                  : item;
              });
            }
          }
        }
      }
    }
  } else if (a.t === 'replaceTask') {
    const d = a.d;
    for (const o of after.devices[d].ops) {
      if (o.kind === 'revoke' && o.then === 'replace' && o.messageId !== null && !before.devices[d].ops.some((b) => b.id === o.id)) {
        preChange = mapPreChange(preChange, (item) =>
          !item.deletedByUser && item.messageId === o.messageId ? { ...item, deletedByUser: true } : item,
        );
      }
    }
  } else if (a.t === 'dispatchHeld' || a.t === 'heldToReturned') {
    const d = a.d;
    for (const h of before.devices[d].held) {
      const changed =
        a.t === 'dispatchHeld'
          ? after.devices[d].held.some((x) => x.messageId === h.messageId && x.state === 'dispatching' && h.state === 'held')
          : !after.devices[d].held.some((x) => x.messageId === h.messageId && x.handoff === h.handoff);
      if (changed) {
        lineGuards = mapGuards(lineGuards, (g) => {
          if (g.kind === 'desktopConsent' && g.atDevice === d && g.messageId === h.messageId) return { ...g, acted: true };
          if (g.kind === 'serverInput' && g.holderDevice === d && g.messageId === h.messageId) return { ...g, acted: true };
          return g;
        });
      }
    }
  } else if (a.t === 'deleteConversation') {
    const d = a.d;
    const bCopy = before.devices[d].copy;
    const localUnlinkedDelete =
      bCopy !== null &&
      !bCopy.linked &&
      !(bCopy.mirrorSent && bCopy.writable && !bCopy.detached) &&
      (after.devices[d].copy === null || after.devices[d].copy!.linked);
    if (localUnlinkedDelete) {
      const localIds = new Set<string>([
        ...bCopy.ledger,
        ...before.devices[d].held.map((h) => h.messageId),
        ...before.devices[d].returned.map((r) => r.messageId),
        ...before.devices[d].messages.map((m) => m.messageId),
      ]);
      lineGuards = mapGuards(lineGuards, (g) =>
        g.kind === 'desktopCopyMsg' && g.atDevice === d && g.copyId === null && g.messageId !== null && localIds.has(g.messageId)
          ? { ...g, acted: true }
          : g,
      );
      for (const id of localIds) {
        preChange = mapPreChange(preChange, (item) => {
          if (item.deletedByUser || item.messageId !== id) return item;
          if (item.kind === 'copyMessage' && item.ownerDevice === d) {
            return keptCopyMessageOn(after, item, d) ? item : { ...item, deletedByUser: true };
          }
          return !hasLiveCopyOrSpawnedForItem(id, item) && !(item.inCloudBefore && liveCloudItemOn(item.serverEpoch, id))
            ? { ...item, deletedByUser: true }
            : item;
        });
      }
    }
  }

  // Server data-line and device-removal transitions: collect guards from the pre-change state.
  if (a.t === 'event' && (a.event.type === 'restore' || a.event.type === 'undoRestore')) {
    changeSeq += 1;
    const at = changeSeq;
    const sourceSaved = a.event.type === 'restore' ? before.server.backup! : before.server.beforeRestore!;
    preChange = snapshotPreChange(before, at, before.server.epoch, preChange);
    preChangeOrders = snapshotPreChangeOrders(before, at, preChangeOrders);
    const allBeforeOps = DEVICES.flatMap((d) => before.devices[d].ops);
    preChange = mapPreChange(preChange, (item) => {
      if (item.deletedByUser) return item;
      const m = item.messageId;
      const fam = descendantIdsOf(before.fromSavedCopy, allBeforeOps, m);
      const handedToHolderWhoDropped = sourceSaved.conv.inputs.some(
        (i) =>
          i.messageId === m &&
          i.state === 'handed' &&
          i.received &&
          (i.holder === 'A' || i.holder === 'B') &&
          before.devices[i.holder].gone.includes(m) &&
          !keptInCopyOrSpawned(before, item, i.holder),
      );
      if (handedToHolderWhoDropped && !keptInCopyOrSpawned(before, item)) {
        return { ...item, deletedByUser: true };
      }
      const inRestoredBackup =
        (sourceSaved.conv.writer.at !== 'none' &&
          sourceSaved.conv.writer.at !== 'deleted' &&
          (fam.some((fid) => sourceSaved.conv.ledger.includes(fid)) ||
            sourceSaved.conv.inputs.some(
              (i) => fam.includes(i.messageId) && i.state !== 'withdrawn' && !(i.state === 'handed' && i.received) && i.hasBody,
            ))) ||
        Object.values(sourceSaved.spawned ?? {}).some(
          (sc) =>
            sc.writer.at !== 'none' &&
            sc.writer.at !== 'deleted' &&
            (fam.some((fid) => sc.ledger.includes(fid)) ||
              sc.inputs.some((i) => fam.includes(i.messageId) && i.state !== 'withdrawn' && !(i.state === 'handed' && i.received) && i.hasBody)),
        );
      if (inRestoredBackup) return item;
      const userDroppedOnDesktop = DEVICES.some((d) => before.devices[d].gone.includes(m));
      if (!userDroppedOnDesktop) return item;
      const heldLocallyOnAnyDesktop = DEVICES.some((d) => {
        const dv = before.devices[d];
        return (
          fam.some((fid) => idsOf(dv).has(fid)) ||
          Boolean(dv.copy && (!dv.copy.linked || dv.copy.writable) && fam.some((fid) => dv.copy!.ledger.includes(fid))) ||
          dv.ops.some(
            (o) =>
              !o.closed &&
              (o.kind !== 'revoke' || o.then === 'return' || o.then === 'runHere') &&
              ((o.messageId !== null && fam.includes(o.messageId)) || fam.some((fid) => Boolean(o.pkg?.ledger.includes(fid)))),
          )
        );
      });
      const shownInReadOnlyCache = DEVICES.some((d) => {
        const dv = before.devices[d];
        const checkRo = (cp: Device['copy']): boolean =>
          Boolean(cp && (fam.some((fid) => cp.ledger.includes(fid)) || cp.inputs.some((i) => fam.includes(i.messageId) && i.state !== 'withdrawn') || cp.sent.some((s) => fam.includes(s.messageId))));
        return (
          (Boolean(dv.copy?.linked && !dv.copy.writable) && checkRo(dv.copy)) ||
          checkRo(dv.otherCopy) ||
          Object.values(dv.extra).some((sl) => (Boolean(sl.copy?.linked && !sl.copy.writable) && checkRo(sl.copy)) || checkRo(sl.otherCopy))
        );
      });
      if (!heldLocallyOnAnyDesktop && !shownInReadOnlyCache) return { ...item, deletedByUser: true };
      if (
        item.attachments &&
        !DEVICES.some((d) => fam.some((fid) => deviceHasRealFiles(before, d, fid))) &&
        !(sourceSaved.uploads ?? []).some((u) => u.refs.some((id) => fam.includes(id)) || (u.messageId !== null && fam.includes(u.messageId)))
      ) {
        return { ...item, attachments: false };
      }
      return item;
    });
    lineGuards = collectServerGuardsFromBefore(
      sourceSaved,
      before.server.revocations,
      after.server.epoch,
      at,
      after.server,
      lineGuards,
    );
  } else if (a.t === 'event' && a.event.type === 'removeDevice') {
    const gone = a.event.device;
    const affectedConvIds = new Set<string>();
    const allEntries: Array<[string, Conversation]> = [['this', before.server.conv], ...Object.entries(before.server.spawned)];
    for (const [cid, bc] of allEntries) {
      const hadMove = bc.move?.device === gone;
      const hadWriter = bc.writer.at === 'device' && bc.writer.device === gone;
      const hadUnreceived = bc.inputs.some(
        (i) => i.state === 'handed' && !i.received && (i.holder === 'Z' || i.holder === gone || (i.holder !== null && !after.server.paired[i.holder])),
      );
      const heldElsewhere = bc.writer.at === 'device' && bc.writer.valid && bc.writer.device !== gone;
      if ((hadMove || hadWriter || hadUnreceived) && bc.writer.at !== 'none' && bc.writer.at !== 'deleted' && !heldElsewhere) {
        affectedConvIds.add(cid);
      }
    }
    if (affectedConvIds.size > 0) {
      changeSeq += 1;
      const at = changeSeq;
      preChange = snapshotPreChange(before, at, before.server.epoch, preChange);
      preChangeOrders = snapshotPreChangeOrders(before, at, preChangeOrders);
      lineGuards = collectServerGuardsFromBefore(
        { conv: before.server.conv, spawned: before.server.spawned, uploads: before.server.uploads, folder: before.server.folder },
        before.server.revocations,
        after.server.epoch,
        at,
        after.server,
        lineGuards,
        affectedConvIds,
      );
    }
  }

  // Desktop data-line and pairing transitions per device.
  for (const d of DEVICES) {
    const bDev = before.devices[d];
    const aDev = after.devices[d];
    const epochChanged = a.t === 'connect' && a.d === d && bDev.epoch !== aDev.epoch;
    const rep = a.t === 'reply' || a.t === 'replyQuit' ? before.replies[a.n] : undefined;
    const gotEpochErr =
      rep !== undefined &&
      rep.to === d &&
      bDev.conn === 'home' &&
      bDev.epoch === rep.epoch &&
      bDev.session === rep.session &&
      rep.answer.type === 'error' &&
      rep.answer.code === 'dataEpochChanged';
    const lostPairing = !bDev.unpaired && aDev.unpaired;
    const pairedAgain = bDev.pairing !== aDev.pairing;
    if (!epochChanged && !gotEpochErr && !lostPairing && !pairedAgain) continue;

    changeSeq += 1;
    const at = changeSeq;
    const refEpoch = bDev.copy?.epoch ?? bDev.epoch ?? before.server.epoch;
    preChange = snapshotPreChange(before, at, refEpoch, preChange);
    preChangeOrders = snapshotPreChangeOrders(before, at, preChangeOrders, d);

    const bQueue = allQueueOps(bDev);
    const confirmedDelete = bDev.erased || queueOps(bDev).some(isConfirmedDelete);
    for (const o of bQueue) {
      lineGuards = upsertGuard(lineGuards, {
        id: `desktopOp:${d}:${o.id}`,
        kind: 'desktopOp',
        atDevice: d,
        holderDevice: null,
        changeAt: at,
        serverEpoch: after.server.epoch,
        locationRevision: null,
        copyId: null,
        targetId: o.id,
        messageId: o.messageId,
        hadAttachments: o.attach,
        launchesAtChange: 0,
        execsAtChange: 0,
        goalInputsAtChange: 0,
        goalTurnsAtChange: 0,
        acted: false,
      });
    }
    const bMainQueue = queueOps(bDev);
    const bOpenLocalRuns = bDev.ops.filter((o) => !o.closed && o.kind === 'localRun');
    const isPureLocal =
      bMainQueue.length === 0 &&
      bOpenLocalRuns.length === 0 &&
      bDev.copy !== null &&
      !bDev.copy.linked &&
      !bDev.held.some((h) => h.handoff !== null);
    if (confirmedDelete || isPureLocal) continue;

    const savedCps = aDev.copies.filter((cp) => !bDev.copies.some((old) => old.id === cp.id));
    const savedCp = savedCps[0] ?? null;
    if (savedCp !== null && savedCp.goalPaused) {
      lineGuards = mapGuards(lineGuards, (g) =>
        g.kind === 'desktopWritableGoal' && g.atDevice === d && g.copyId === null && !g.acted
          ? { ...g, copyId: savedCp.id }
          : g,
      );
    }

    if (
      bDev.copy !== null &&
      bDev.copy.linked &&
      bDev.copy.writable &&
      bDev.copy.epoch === before.server.epoch &&
      before.server.paired[d] &&
      bDev.copy.pairing === before.server.pairing[d] &&
      !bDev.unpaired
    ) {
      const sEpoch = before.server.epoch;
      for (const h of bDev.held) {
        if (h.state === 'dispatching' && h.registered) continue;
        const sInp = before.server.conv.inputs.find((i) => i.messageId === h.messageId);
        if (sInp && sInp.state === 'handed' && sInp.holder === d) {
          lineGuards = upsertGuard(lineGuards, {
            id: `serverInput:this:${sEpoch}:${h.messageId}`,
            kind: 'serverInput',
            conversationId: 'this',
            atDevice: d,
            holderDevice: d,
            changeAt: at,
            serverEpoch: sEpoch,
            locationRevision: bDev.copy.locationRevision,
            copyId: null,
            targetId: h.messageId,
            messageId: h.messageId,
            hadAttachments:
              h.attachments &&
              (h.files ||
                before.server.uploads.some((u) => u.conversation === 'this' && (u.refs.includes(h.messageId) || u.messageId === h.messageId))),
            launchesAtChange: sInp.launches.length,
            execsAtChange: totalExecs[d][h.messageId] ?? 0,
            goalInputsAtChange: 0,
            goalTurnsAtChange: 0,
            acted: false,
          });
        }
      }
      for (const m of bDev.copy.ledger) {
        const sInp = before.server.conv.inputs.find((i) => i.messageId === m);
        if (sInp && sInp.state === 'handed' && sInp.holder === d && !before.server.conv.ledger.includes(m)) {
          lineGuards = upsertGuard(lineGuards, {
            id: `serverInput:this:${sEpoch}:${m}`,
            kind: 'serverInput',
            conversationId: 'this',
            atDevice: d,
            holderDevice: d,
            changeAt: at,
            serverEpoch: sEpoch,
            locationRevision: bDev.copy.locationRevision,
            copyId: null,
            targetId: m,
            messageId: m,
            hadAttachments: false,
            launchesAtChange: sInp.launches.length,
            execsAtChange: totalExecs[d][m] ?? 0,
            goalInputsAtChange: 0,
            goalTurnsAtChange: 0,
            acted: false,
          });
        }
      }
      if (bDev.copy.goal) {
        lineGuards = upsertGuard(lineGuards, {
          id: `desktopWritableGoal:this:${d}:${sEpoch}:${bDev.copy.locationRevision}`,
          kind: 'desktopWritableGoal',
          conversationId: 'this',
          atDevice: d,
          holderDevice: d,
          changeAt: at,
          serverEpoch: sEpoch,
          locationRevision: bDev.copy.locationRevision,
          copyId: savedCp?.id ?? null,
          targetId: 'goal',
          messageId: null,
          hadAttachments: false,
          launchesAtChange: 0,
          execsAtChange: 0,
          goalInputsAtChange: 0,
          goalTurnsAtChange: 0,
          acted: false,
        });
      }
    }

    const consentIds = new Set<string>();
    for (const o of bDev.ops) {
      if (!o.closed && o.kind === 'localRun' && o.state === 'permit' && o.messageId !== null) consentIds.add(o.messageId);
    }
    for (const h of bDev.held) {
      if (!(h.state === 'dispatching' && h.registered)) consentIds.add(h.messageId);
    }
    for (const sl of [bDev, ...Object.values(bDev.extra)]) {
      for (const m of Object.keys(sl.consented)) {
        if ((sl.consented[m] ?? 0) > (sl.execs[m] ?? 0)) consentIds.add(m);
      }
    }
    for (const m of consentIds) {
      lineGuards = upsertGuard(lineGuards, {
        id: `desktopConsent:${d}:${at}:${m}`,
        kind: 'desktopConsent',
        atDevice: d,
        holderDevice: d,
        changeAt: at,
        serverEpoch: after.server.epoch,
        locationRevision: null,
        copyId: null,
        targetId: m,
        messageId: m,
        hadAttachments: false,
        launchesAtChange: 0,
        execsAtChange: totalExecs[d][m] ?? 0,
        goalInputsAtChange: 0,
        goalTurnsAtChange: 0,
        acted: false,
      });
    }
    if (
      savedCp !== null &&
      !lostPairing &&
      !pairedAgain &&
      !aDev.unpaired &&
      after.server.paired[d] &&
      aDev.pairing === after.server.pairing[d] &&
      bDev.copy !== null &&
      bDev.copy.linked &&
      !bDev.copy.writable
    ) {
      for (const r of savedCp.returned) {
        const confirmedInReadOnlyCopy =
          bDev.copy.ledger.includes(r.messageId) ||
          bDev.copy.inputs.some((i) => i.messageId === r.messageId && i.state !== 'withdrawn');
        const hasLocalUncertainty =
          bMainQueue.some(
            (o) =>
              o.messageId === r.messageId ||
              (o.pkg?.rows ?? []).some((x) => x.messageId === r.messageId) ||
              (o.content?.manifest ?? []).some((x) => x.messageId === r.messageId),
          ) ||
          bDev.returned.some((x) => x.messageId === r.messageId) ||
          bDev.held.some((x) => x.messageId === r.messageId) ||
          bDev.copy.sent.some((x) => x.messageId === r.messageId) ||
          bOpenLocalRuns.some((o) => o.messageId === r.messageId);
        const stillOnServer =
          after.server.conv.writer.at !== 'none' &&
          after.server.conv.writer.at !== 'deleted' &&
          (after.server.conv.ledger.includes(r.messageId) ||
            after.server.conv.inputs.some((i) => i.messageId === r.messageId && i.state !== 'withdrawn'));
        if (confirmedInReadOnlyCopy && !hasLocalUncertainty && stillOnServer) {
          violations.push(
            `I13: confirmed cloud content ${r.messageId} on ${d} was duplicated into saved copy ${savedCp.id} while still held by the cloud conversation`,
          );
        }
      }
    }

    for (const cp of savedCps) {
      for (const m of cp.ledger) {
        lineGuards = upsertGuard(lineGuards, {
          id: `desktopCopyMsg:${d}:${cp.id}:${m}`,
          kind: 'desktopCopyMsg',
          atDevice: d,
          holderDevice: null,
          changeAt: at,
          serverEpoch: after.server.epoch,
          locationRevision: null,
          copyId: cp.id,
          targetId: m,
          messageId: m,
          hadAttachments: false,
          launchesAtChange: 0,
          execsAtChange: 0,
          goalInputsAtChange: 0,
          goalTurnsAtChange: 0,
          acted: false,
        });
      }
      for (const r of cp.returned) {
        lineGuards = upsertGuard(lineGuards, {
          id: `desktopDraft:${d}:${cp.id}:${r.messageId}`,
          kind: 'desktopDraft',
          atDevice: d,
          holderDevice: null,
          changeAt: at,
          serverEpoch: after.server.epoch,
          locationRevision: null,
          copyId: cp.id,
          targetId: r.messageId,
          messageId: r.messageId,
          hadAttachments: r.attachments && r.attachmentsComplete,
          launchesAtChange: 0,
          execsAtChange: 0,
          goalInputsAtChange: 0,
          goalTurnsAtChange: 0,
          acted: false,
        });
      }
    }
    if (bDev.copy !== null && bDev.copy.linked) {
      const copyEpoch = bDev.copy.epoch ?? after.server.epoch;
      for (const m of bDev.copy.ledger) {
        if (aDev.copies.some((cp) => cp.ledger.includes(m))) continue;
        lineGuards = upsertGuard(lineGuards, {
          id: `desktopCopyMsg:${d}:linked:${at}:${m}`,
          kind: 'desktopCopyMsg',
          atDevice: d,
          holderDevice: null,
          changeAt: at,
          serverEpoch: copyEpoch,
          locationRevision: null,
          copyId: null,
          targetId: m,
          messageId: m,
          hadAttachments: false,
          launchesAtChange: 0,
          execsAtChange: 0,
          goalInputsAtChange: 0,
          goalTurnsAtChange: 0,
          acted: after.deletedEpoch === copyEpoch,
        });
      }
    }
    if (bDev.otherCopy !== null) {
      const otherEpoch = bDev.otherCopy.epoch ?? after.server.epoch;
      for (const m of bDev.otherCopy.ledger) {
        if (aDev.copies.some((cp) => cp.ledger.includes(m))) continue;
        lineGuards = upsertGuard(lineGuards, {
          id: `desktopCopyMsg:${d}:other:${at}:${m}`,
          kind: 'desktopCopyMsg',
          atDevice: d,
          holderDevice: null,
          changeAt: at,
          serverEpoch: otherEpoch,
          locationRevision: null,
          copyId: null,
          targetId: m,
          messageId: m,
          hadAttachments: false,
          launchesAtChange: 0,
          execsAtChange: 0,
          goalInputsAtChange: 0,
          goalTurnsAtChange: 0,
          acted: after.deletedEpoch === otherEpoch,
        });
      }
    }
  }

  const updated =
    changeSeq === after.changeSeq &&
    lineGuards === after.lineGuards &&
    preChange === after.preChange &&
    preChangeOrders === after.preChangeOrders &&
    totalExecs === after.totalExecs
      ? after
      : { ...after, changeSeq, lineGuards, preChange, preChangeOrders, totalExecs };
  return withViolations(updated, violations);
}

/** Adds what waits for the user now: messages held on a computer not to run by themselves, and the paused queue. */
function noteWaits(w: World): World {
  let waitHeld = w.waitHeld;
  let waitPaused = w.waitPaused;
  for (const id of DEVICES) {
    const dev = w.devices[id];
    if (dev.epoch !== w.server.epoch || !w.server.paired[id] || dev.pairing !== w.server.pairing[id] || dev.unpaired) continue;
    const slotEntries: Array<[string, Pick<Device, 'copy' | 'held'>]> = [['this', dev], ...Object.entries(dev.extra)];
    for (const [cid, sl] of slotEntries) {
      if (sl.copy?.detached) continue;
      for (const h of sl.held) {
        if (h.line !== null && (h.line.epoch !== w.server.epoch || h.line.pairing !== w.server.pairing[id])) continue;
        const wk = `${cid}:${h.messageId}`;
        if (h.state === 'held' && !h.auto && !waitHeld.includes(wk)) waitHeld = [...waitHeld, wk];
      }
    }
  }
  const srvEntries: Array<[string, Conversation]> = [['this', w.server.conv], ...Object.entries(w.server.spawned)];
  for (const [cid, conv] of srvEntries) {
    for (const i of conv.inputs) {
      const wk = `${cid}:${i.messageId}`;
      if (i.state === 'unstarted' && i.waits && !i.hidden && !waitHeld.includes(wk)) {
        waitHeld = [...waitHeld, wk];
      }
    }
    if (conv.paused) {
      for (const i of conv.inputs) {
        const wk = `${cid}:${i.messageId}`;
        if (i.state === 'queued' && !i.hidden && !waitPaused.includes(wk)) waitPaused = [...waitPaused, wk];
      }
    }
  }
  return waitHeld === w.waitHeld && waitPaused === w.waitPaused ? w : { ...w, waitHeld, waitPaused };
}

/** The goal waits for the user once the message that set it will not run in the cloud. */
function noteGoal(before: World, w: World): World {
  if (w.server.conv.goal !== 'set' || w.goalWaits || w.server.epoch !== before.server.epoch) return w;
  const objective = (c: World): string | null => c.server.conv.inputs.filter((i) => i.sourceKind === 'goalSet').at(-1)?.state ?? null;
  const now = objective(w);
  const left = now === 'withdrawn' || now === 'handed' || now === 'unstarted' || now === 'interrupted';
  return left && objective(before) !== now ? { ...w, goalWaits: true } : w;
}

/** Remembers what the message file of a conversation each computer writes holds, per data line and pairing of the computer. */
function noteOwn(before: World, w: World): World {
  let devices = w.devices;
  for (const id of DEVICES) {
    const dev = devices[id];
    const bDev = before.devices[id];
    const keptWritable = dev.copy !== null && dev.copy.linked && dev.copy.writable && bDev.copy !== null && bDev.copy.linked && bDev.copy.writable && dev.copy.epoch === bDev.copy.epoch;
    const lineReset = (!keptWritable && dev.epoch !== bDev.epoch) || dev.pairing !== bDev.pairing || (!bDev.unpaired && dev.unpaired) || dev.erased;
    const own = lineReset ? [] : dev.own;
    const added = dev.copy?.writable ? dev.copy.ledger.filter((m) => !own.includes(m)) : [];
    let extra = dev.extra;
    for (const cid of Object.keys(extra)) {
      const sl = extra[cid];
      const bSl = bDev.extra[cid];
      const slKeptWritable =
        sl.copy !== null &&
        sl.copy.linked &&
        sl.copy.writable &&
        bSl?.copy !== null &&
        bSl?.copy !== undefined &&
        bSl.copy.linked &&
        bSl.copy.writable &&
        sl.copy.epoch === bSl.copy.epoch;
      const slReset = (!slKeptWritable && dev.epoch !== bDev.epoch) || dev.pairing !== bDev.pairing || (!bDev.unpaired && dev.unpaired) || sl.erased;
      const slOwn = slReset ? [] : sl.own;
      const slAdded = sl.copy?.writable ? sl.copy.ledger.filter((m) => !slOwn.includes(m)) : [];
      if (slOwn !== sl.own || slAdded.length > 0) {
        extra = { ...extra, [cid]: { ...sl, own: [...slOwn, ...slAdded] } };
      }
    }
    if (own === dev.own && added.length === 0 && extra === dev.extra) continue;
    devices = { ...devices, [id]: { ...dev, own: [...own, ...added], extra } };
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
      const changedLine = epoch !== dev.epoch;
      dev.conn = a.to;
      if (changedLine) {
        // What this computer knew about the conversation belongs to the line it was read on.
        dev.knownDeleted = false;
        dev.listed = null;
        dev.reading = null;
        dev.newest = null;
        dev.erased = false;
      }
      dev.epoch = epoch;
      if (changedLine) onLineChange(dev);
      return withDevice(closeConnection(w, dev), dev);
    }
    case 'list':
    case 'read':
    case 'mirror':
    case 'reclaim': {
      const convId = 'conversationId' in a && a.conversationId !== undefined ? a.conversationId : 'this';
      const opId = convId === 'this' ? `sync:${a.t}` : `sync:${a.t}:${convId}`;
      if (inFlight(w, a.d, opId)) return null;
      const before = w.devices[a.d];
      const slotCopy = convId === 'this' ? before.copy : (before.extra[convId]?.copy ?? null);
      const mutatesMirror =
        a.t === 'mirror' &&
        slotCopy !== null &&
        slotCopy.writable &&
        !slotCopy.detached &&
        !slotCopy.linked;
      const dev = mutatesMirror ? clone(before) : before;
      const request = syncRequest(dev, a.t, convId);
      if (!request) return null;
      const env: Envelope = { from: a.d, epoch: dev.epoch ?? -1, pairing: dev.pairing, session: dev.session, opId, body: request };
      return { ...(dev === before ? w : withDevice(w, dev)), requests: [...w.requests, env] };
    }
    case 'reclaimHere': {
      // Taking a conversation from a restored backup or removed device requires the latest copy version on this line (§2.1.1).
      const convId = a.conversationId ?? 'this';
      const opId = convId === 'this' ? 'user:reclaim' : `user:reclaim:${convId}`;
      const before = w.devices[a.d];
      const version = withConversationSlot(before, convId, () => {
        const copy = before.copy;
        const now = before.listed?.now;
        if (inFlight(w, a.d, opId) || before.conn !== 'home' || before.unpaired || !copy || !copy.linked || copy.writable || !copyCurrent(before, convId)) {
          return null;
        }
        if (!now || (!now.fromBackup && now.writer !== 'stale' && now.writer !== 'callerStale') || queueOps(before, convId).length > 0) return null;
        if (!copy.version || copy.version.seq !== now.seq || copy.version.contentRevision !== now.contentRevision) return null;
        return copy.version;
      });
      if (!version) return null;
      const dev = clone(before);
      const env: Envelope = {
        from: a.d,
        epoch: dev.epoch ?? -1,
        pairing: dev.pairing,
        session: dev.session,
        opId,
        body: { kind: 'reclaim', requestId: nextId(dev, 'q'), version, ...(convId !== 'this' ? { conversationId: convId } : {}) },
      };
      return { ...withDevice(w, dev), requests: [...w.requests, env] };
    }
    case 'drive':
    case 'driveUpload': {
      const before = w.devices[a.d];
      // A computer with no record to drive has nothing to do.
      const idle =
        a.t === 'drive'
          ? allQueueOps(before).length === 0
          : apartOp(before) === undefined;
      if (idle) return null;
      const dev = clone(before);
      const result = a.t === 'drive' ? drive(dev) : driveUpload(dev);
      if (!result.changed) return null;
      const erasedConv = erasedBy(before, dev, null);
      if (erasedConv !== null) {
        const keptOtherSlots = otherSlotsIds(dev, erasedConv);
        withConversationSlot(before, erasedConv, () => {
          withConversationSlot(dev, erasedConv, () => markErased(before, dev, w.fromSavedCopy, keptOtherSlots));
        });
      }
      let attached = w.attached;
      if (
        a.t === 'drive' &&
        before.ops.some((o) => !o.closed && o.then === 'replace' && Boolean(dev.ops.find((ao) => ao.id === o.id)?.closed))
      ) {
        for (const m of dev.messages) {
          if (!before.messages.some((bm) => bm.messageId === m.messageId)) {
            if (!dev.wrote.includes(m.messageId)) dev.wrote.push(m.messageId);
            if (m.attachments && !attached.includes(m.messageId)) attached = [...attached, m.messageId];
          }
        }
      }
      const next = withDevice({ ...w, attached }, dev);
      if (!result.request || result.opId === null) return next;
      const env: Envelope = { from: a.d, epoch: dev.epoch ?? -1, pairing: dev.pairing, session: dev.session, opId: result.opId, body: result.request };
      return remember({ ...next, requests: [...next.requests, env] }, env);
    }
    default:
      return userAct(w, a.d, a);
  }
}

/** Whether the computer still has the message an input handover gave it, or gave it up knowingly. */
function holds(w: World, dev: Device, messageId: string, handoff: string | null, convId = 'this'): boolean {
  const allOps = DEVICES.flatMap((od) => w.devices[od].ops);
  const fam = descendantIdsOf(w.fromSavedCopy, allOps, messageId);
  const slot = convId === 'this' ? dev : (dev.extra[convId] ?? null);
  const ranHere = fam.some(
    (fid) => (slot?.execs[fid] ?? 0) > 0 || (dev.execs[fid] ?? 0) > 0 || Object.values(dev.extra).some((es) => (es.execs[fid] ?? 0) > 0),
  );
  if (
    fam.some((fid) => Boolean(slot?.copy?.ledger.includes(fid)) || inSavedCopy(dev, fid) || dev.gone.includes(fid)) ||
    ranHere
  ) {
    return true;
  }
  if (slot?.returned.some((r) => fam.includes(r.messageId))) return true;
  if (slot?.held.some((h) => fam.includes(h.messageId) && (h.handoff === handoff || h.messageId !== messageId))) return true;
  if (
    Object.values(dev.extra).some(
      (es) =>
        fam.some((fid) => Boolean(es.copy?.ledger.includes(fid))) ||
        es.returned.some((r) => fam.includes(r.messageId)) ||
        es.held.some((h) => fam.includes(h.messageId) && (h.handoff === handoff || h.messageId !== messageId)),
    )
  ) {
    return true;
  }
  if (Object.values(w.server.spawned).some((sc) => fam.some((fid) => sc.ledger.includes(fid) || sc.inputs.some((i) => i.messageId === fid && i.state !== 'withdrawn')))) {
    return true;
  }
  return dev.ops.some(
    (o) =>
      !o.closed &&
      ((o.pkg?.rows ?? []).some((h) => fam.includes(h.messageId) && (h.handoff === handoff || h.messageId !== messageId || o.copyId !== null)) ||
        (o.pkg?.ledger ?? []).some((fid) => fam.includes(fid)) ||
        (o.savedDrafts ?? []).some((r) => fam.includes(r.messageId))),
  );
}

/** The invariants every reachable state keeps. Returns a description of each one that is broken. */
export function check(w: World): string[] {
  const problems = [...w.violations];
  const s = w.server;
  const c = s.conv;
  const serverEntries: Array<[string, Conversation]> = [['this', c], ...Object.entries(s.spawned)];
  const allConvIds = new Set<string>(['this', ...Object.keys(s.spawned)]);
  for (const id of DEVICES) for (const cid of Object.keys(w.devices[id].extra)) allConvIds.add(cid);
  for (const convId of allConvIds) {
    const conv = convId === 'this' ? c : (s.spawned[convId] ?? emptyConversation());
    const ids = new Set<string>(conv.inputs.map((i) => i.messageId));
    for (const id of DEVICES) {
      const slot = convId === 'this' ? w.devices[id] : w.devices[id].extra[convId];
      for (const m of Object.keys(slot?.execs ?? {})) ids.add(m);
    }
    for (const messageId of ids) {
      const serverInputs = conv.inputs.filter((i) => i.messageId === messageId);
      let starts = serverInputs.reduce(
        (acc, inp) => acc + Math.max(0, inp.launches.filter((l) => l.mode === 'new').length - inp.consentedLaunches),
        0,
      );
      for (const id of DEVICES) {
        const dev = w.devices[id];
        const slot = convId === 'this' ? dev : dev.extra[convId];
        const localNet = (slot?.execs[messageId] ?? 0) - (slot?.consented[messageId] ?? 0);
        if (localNet > 1) problems.push(`I1: ${messageId} started ${localNet} times on ${id}`);
        if (s.paired[id] && !dev.unpaired && dev.epoch === s.epoch && dev.pairing === s.pairing[id]) {
          starts += localNet;
        }
      }
      if (starts > 1) problems.push(`I1: ${messageId} started ${starts} times from its original message`);
      for (const inp of serverInputs) {
        const launches = inp.launches;
        if (launches.length > 0 && launches[0].mode !== 'new') problems.push(`I1: ${messageId} resumed a run that never started`);
        launches.forEach((l, n) => {
          if (n > 0 && n === inp.requeuedAt) {
            if (l.mode !== 'new') problems.push(`I1: ${messageId} resumed after continue without starting a fresh run`);
          } else if (n > 0 && l.at < launches[n - 1].at) {
            problems.push(`I1: ${messageId} resumed from before a write it had committed`);
          }
        });
      }
    }
  }
  for (const sent of w.fromSavedCopy) {
    if (sent.copyId === 'main' || sent.copyId === 'notRunToCloud') continue;
    if (c.inputs.some((i) => i.messageId === sent.messageId) || c.ledger.includes(sent.messageId)) {
      problems.push(
        `I1: saved-copy draft ${sent.originMessageId} (${sent.messageId} from ${sent.copyId}) entered the original cloud conversation`,
      );
    }
  }
  for (const [convId, conv] of serverEntries) {
    for (const r of conv.revokedInputs) {
      const input = conv.inputs.find((i) => i.messageId === r.messageId);
      if (r.revoke !== 'committed' && input && input.launches.length > 0) problems.push(`I1: ${r.messageId} ran in the cloud after the answer ${r.revoke}`);
    }
    for (const entry of w.promised) {
      const colon = entry.indexOf(':');
      const pConv = colon === -1 ? 'this' : entry.slice(0, colon);
      const m = colon === -1 ? entry : entry.slice(colon + 1);
      if (pConv !== convId) continue;
      const input = conv.inputs.find((i) => i.messageId === m);
      if (input && input.launches.length > 0) problems.push(`I1: ${m} ran in the cloud after a revoke was answered that it never would`);
    }
    for (const i of conv.inputs) {
      const returnable = i.state === 'queued' || i.state === 'preparing' || i.state === 'unstarted' || i.state === 'offered' || i.state === 'interrupted';
      const kept = i.hasBody || conv.ledger.includes(i.messageId);
      if ((returnable || (i.state === 'handed' && !i.received)) && !kept) problems.push(`I2: the content of ${i.messageId} (${i.state}) is gone`);
      if (
        i.state === 'interrupted' &&
        i.attachments &&
        !conv.ledger.includes(i.messageId) &&
        conv.writer.at !== 'deleted' &&
        !s.uploads.some((u) => u.conversation === convId && (u.refs.includes(i.messageId) || u.messageId === i.messageId))
      ) {
        problems.push(`I2: the attachments of interrupted input ${i.messageId} are gone on the server`);
      }
      if (i.state === 'handed' && !i.received && (i.holder === 'Z' || (i.holder !== null && !s.paired[i.holder])) && conv.writer.at !== 'deleted') {
        problems.push(`I2: ${i.messageId} stays handed and unreceived for unpaired device ${i.holder}`);
      }
      if (i.state === 'handed' && i.received && !kept && (i.holder === 'A' || i.holder === 'B') && s.paired[i.holder]) {
        const holder = w.devices[i.holder];
        const holderErased = convId === 'this' ? holder.erased : Boolean(holder.extra[convId]?.erased);
        if (holder.epoch === s.epoch && holder.pairing === s.pairing[i.holder] && !holderErased && !holds(w, holder, i.messageId, i.handoff, convId)) {
          problems.push(`I2: ${i.messageId} is acknowledged by ${i.holder}, and neither the server nor ${i.holder} has its content`);
        }
      }
      if (i.state === 'interrupted' && conv.ledger.includes(i.messageId)) {
        problems.push(`I2: ${i.messageId} is already in the message file and marked interrupted`);
      }
      if (i.state === 'offered' && conv.move?.stage !== 'ready') problems.push(`I6: ${i.messageId} is offered with no package`);
      if ((i.state === 'preparing' || i.state === 'started') && conv.run?.messageId !== i.messageId) problems.push(`${i.messageId} is ${i.state} with no run`);
      const waiting = (i.state === 'queued' && !i.hidden) || i.state === 'preparing' || i.state === 'unstarted' || i.state === 'interrupted';
      if (waiting && conv.move?.stage === 'ready') problems.push(`I6: the package leaves out ${i.messageId} (${i.state})`);
      if ((waiting || i.state === 'offered') && conv.writer.at === 'device' && conv.writer.valid) {
        problems.push(`I2: ${i.messageId} stays ${i.state} on the server while the conversation is on a computer`);
      }
    }
    if (conv.run) {
      const input = conv.inputs.find((i) => i.messageId === conv.run!.messageId);
      const allowed = { queued: ['queued', 'started'], slot: ['preparing', 'started'], running: ['started'], held: ['started'] }[conv.run.phase];
      if (!input || !allowed.includes(input.state)) problems.push(`a ${conv.run.phase} run on the ${input?.state ?? 'missing'} input ${conv.run.messageId}`);
      if (conv.run.phase === 'held' && !conv.move) problems.push('a run is held with no move back');
    }
    for (const id of conv.ledger) if (!conv.disk.includes(id)) problems.push(`I9: the message file is listed with ${id}, which no worker wrote`);
    const convRunnable = convId === 'this' ? canRun(s) : canRunConv(s, conv);
    if (convRunnable && conv.run === null && conv.inputs.some((i) => i.state === 'queued')) problems.push('I7: a queued input has no run while the queue can run');
    if (conv.writer.at === 'deleted' && (conv.run !== null || conv.move !== null)) problems.push('I8: a deleted conversation has a run or a move back');
    if (convId === 'this' && w.deletedEpoch === s.epoch && conv.writer.at !== 'deleted') problems.push('I8: a deleted conversation is back on the server');
    if (convId !== 'this' && w.deletedExtraEpochs[convId] === s.epoch && conv.writer.at !== 'deleted') {
      problems.push(`I8: deleted cloud conversation ${convId} is back on the server`);
    }
  }
  const otherFiles = s.folder.filter((f) => f.conversation === 'other').map((f) => f.put);
  const otherUploads = s.uploads.filter((u) => u.conversation === 'other').map((u) => u.beginRequestId);
  if (!otherFiles.includes('other0') || otherUploads.some((id) => !otherFiles.includes(id))) problems.push('I4: a file of another conversation was removed');
  const allOps = DEVICES.flatMap((od) => w.devices[od].ops);
  for (const id of DEVICES) {
    const dev = w.devices[id];
    const slotIds = ['this', ...Object.keys(dev.extra).sort()];
    for (const convId of slotIds) {
      const srvConv = convId === 'this' ? c : (s.spawned[convId] ?? emptyConversation());
      withConversationSlot(dev, convId, () => {
        const copy = dev.copy;
        if (copy && copy.linked && copy.writable && copy.epoch === s.epoch && copy.pairing === s.pairing[id] && s.paired[id]) {
          const writer = srvConv.writer;
          const here = writer.at === 'device' && writer.device === id && writer.valid;
          const open = (writer.at === 'cloud' || writer.at === 'device') && writer.fromBackup;
          const stale = writer.at === 'device' && !writer.valid;
          if (!here && !open && !stale && writer.at !== 'deleted' && writer.at !== 'none') problems.push(`I5: ${id} writes a conversation the server has elsewhere`);
        }
        if (dev.knownDeleted && dev.epoch === s.epoch && copy?.linked) {
          problems.push(`I8: ${id} lists a conversation it knows is deleted`);
        }
        if (dev.erased && (copy !== null || dev.held.length > 0 || dev.returned.length > 0 || dev.messages.length > 0)) {
          const left = [...dev.held, ...dev.returned, ...dev.messages].map((x) => x.messageId);
          problems.push(`I8: ${id} deleted the conversation and still shows ${left.join(',') || 'its copy'}`);
        }
        const on = dev.erasedOn;
        if (on && on.epoch === s.epoch && on.pairing === dev.pairing && copy?.linked && copy.epoch === on.epoch && copy.pairing === on.pairing) {
          problems.push(`I8: ${id} shows again the conversation it deleted on this data line`);
        }
        for (const m of dev.messages) {
          if (m.mark === 'sending' && !dev.ops.some((o) => !o.closed && o.conversationId === convId && o.messageId === m.messageId)) {
            problems.push(`I10: ${m.messageId} on ${id} shows as sending with no record`);
          }
        }
        if (!dev.erased && dev.epoch === s.epoch && srvConv.writer.at !== 'deleted') {
          for (const m of dev.own) {
            const fam = descendantIdsOf(w.fromSavedCopy, allOps, m);
            const keptOwn =
              fam.some((fid) => dev.gone.includes(fid) || w.rerunRemoved.includes(fid)) ||
              fam.some((fid) => inSavedCopy(dev, fid)) ||
              fam.some((fid) => Boolean(dev.copy?.ledger.includes(fid))) ||
              fam.some((fid) => srvConv.ledger.includes(fid)) ||
              Object.values(s.spawned).some((sc) => fam.some((fid) => sc.ledger.includes(fid))) ||
              dev.ops.some((o) => !o.closed && fam.some((fid) => Boolean(o.pkg?.ledger.includes(fid))));
            if (keptOwn) continue;
            problems.push(`I10: ${m} left the conversation ${id} wrote, and the user did not give it up`);
          }
        }
        for (const h of dev.held) {
          if (dev.gone.includes(h.messageId)) problems.push(`I10: ${h.messageId} on ${id} reappeared in held inputs after the user removed it`);
        }
        dev.returned.forEach((r, n) => {
          if (dev.gone.includes(r.messageId)) problems.push(`I10: ${r.messageId} on ${id} reappeared in returned drafts after the user removed it`);
          const lost = w.attached.includes(r.messageId) && !r.attachments;
          if ((!r.attachmentsComplete && !dev.cutOff.includes(r.messageId)) || lost) problems.push(`I2: the returned message ${r.messageId} on ${id} lost attachments`);
          if (r.attachments && r.attachmentsComplete && !dev.cutOff.includes(r.messageId) && !deviceHasRealFiles(w, id, r.messageId)) {
            problems.push(`I2: the returned message ${r.messageId} on ${id} claims complete attachments with no local file on ${id}`);
          }
          if (dev.held.some((h) => h.messageId === r.messageId)) problems.push(`${r.messageId} on ${id} is both held and returned`);
          if (dev.returned.findIndex((x) => x.messageId === r.messageId) !== n) problems.push(`I10: ${r.messageId} is returned twice on ${id}`);
        });
      });
    }
    const allSlotsErased = dev.erased && Object.values(dev.extra).every((sl) => sl.erased);
    if (!allSlotsErased) {
      const allDevSlots = [dev, ...Object.values(dev.extra)];
      for (const m of dev.wrote) {
        const roots = ancestorIdsOf(w.fromSavedCopy, m);
        const fam = [...new Set(roots.flatMap((r) => descendantIdsOf(w.fromSavedCopy, allOps, r)))];
        const inCopyInputs = allDevSlots.some((sl) =>
          [sl.copy, sl.otherCopy].some((cp) =>
            Boolean(cp?.inputs.some((i) => fam.includes(i.messageId) && i.state !== 'withdrawn' && !(i.state === 'handed' && i.received))),
          ),
        );
        const inCopySent = allDevSlots.some((sl) => Boolean(sl.copy?.sent.some((e) => fam.includes(e.messageId))));
        const inCopyLedger = allDevSlots.some((sl) =>
          fam.some((fid) => Boolean(sl.copy?.ledger.includes(fid)) || Boolean(sl.otherCopy?.ledger.includes(fid))),
        );
        const inSlotPending = allDevSlots.some(
          (sl) =>
            sl.held.some((x) => fam.includes(x.messageId)) ||
            sl.messages.some((x) => fam.includes(x.messageId)) ||
            sl.returned.some((x) => fam.includes(x.messageId)),
        );
        const inOpenOp = dev.ops.some(
          (o) =>
            !o.closed &&
            ((o.messageId !== null && fam.includes(o.messageId)) ||
              (o.pkg?.ledger ?? []).some((fid) => fam.includes(fid)) ||
              (o.pkg?.rows ?? []).some((x) => fam.includes(x.messageId)) ||
              (o.savedDrafts ?? []).some((x) => fam.includes(x.messageId))),
        );
        const withdrawnOnServer =
          dev.epoch === s.epoch && serverEntries.some(([, conv]) => conv.inputs.some((i) => fam.includes(i.messageId) && i.state === 'withdrawn'));
        const deletedOnServer =
          dev.epoch === s.epoch &&
          ((dev.knownDeleted &&
            c.writer.at === 'deleted' &&
            (fam.some((fid) => c.ledger.includes(fid)) || c.inputs.some((i) => fam.includes(i.messageId)))) ||
            Object.entries(dev.extra).some(
              ([cid, sl]) =>
                sl.knownDeleted &&
                s.spawned[cid]?.writer.at === 'deleted' &&
                (fam.some((fid) => s.spawned[cid].ledger.includes(fid)) || s.spawned[cid].inputs.some((i) => fam.includes(i.messageId))),
            ));
        const onServerWhileUnpaired =
          (dev.unpaired || !s.paired[id]) &&
          serverEntries.some(
            ([, conv]) =>
              conv.writer.at !== 'none' &&
              conv.writer.at !== 'deleted' &&
              (fam.some((fid) => conv.ledger.includes(fid)) ||
                conv.inputs.some((i) => fam.includes(i.messageId) && i.state !== 'withdrawn' && !(i.state === 'handed' && i.received))),
          );
        // A message the user replaced by running the conversation again.
        const replacedOnServer = dev.epoch === s.epoch && fam.some((fid) => replacedByRerun(s, fid));
        if (
          fam.some((fid) => dev.gone.includes(fid)) ||
          replacedOnServer ||
          allDevSlots.some((sl) => sl.away.some((aid) => fam.includes(aid))) ||
          withdrawnOnServer ||
          deletedOnServer ||
          onServerWhileUnpaired ||
          fam.some((fid) => inSavedCopy(dev, fid)) ||
          inCopyLedger ||
          inCopySent ||
          inCopyInputs ||
          inSlotPending ||
          inOpenOp
        ) {
          continue;
        }
        problems.push(`I10: the message ${m} the user wrote on ${id} is gone, and the user did not give it up`);
      }
    }
    for (const cp of dev.copies) {
      cp.returned.forEach((r, n) => {
        const lost = w.attached.includes(r.messageId) && !r.attachments;
        if ((!r.attachmentsComplete && !dev.cutOff.includes(r.messageId)) || lost) {
          problems.push(`I2: the saved-copy draft ${r.messageId} on ${id} lost attachments`);
        }
        if (r.attachments && r.attachmentsComplete && !dev.cutOff.includes(r.messageId) && !deviceHasRealFiles(w, id, r.messageId)) {
          problems.push(`I2: the saved-copy draft ${r.messageId} on ${id} claims complete attachments with no local file on ${id}`);
        }
        if (cp.returned.findIndex((x) => x.messageId === r.messageId) !== n) {
          problems.push(`I10: ${r.messageId} appears twice in saved copy ${cp.id} on ${id}`);
        }
      });
    }
    for (const o of dev.ops) {
      if (!o.closed && o.kind === 'revoke' && o.resolved === null && o.targetOp !== null && dev.ops.find((t) => t.id === o.targetOp)?.closed) {
        problems.push(`I10: a revoke on ${id} outlived its target`);
      }
    }
    problems.push(...shownProblems(w, id));
  }
  problems.push(...checkLineGuards(w));
  problems.push(...checkPreChangeOrders(w));
  if (!checkingI15 && !insideSettle) {
    problems.push(...checkI15Local(w));
  }
  return problems;
}

/** I13 (§2.1.1): no item started before a data-line change executes or is deleted before a new user action on the current line. */
function checkLineGuards(w: World): string[] {
  const problems: string[] = [];
  if (w.lineGuards.length === 0) return problems;
  const s = w.server;
  const c = s.conv;
  for (const g of w.lineGuards) {
    if (g.acted) continue;
    const convId = g.conversationId ?? 'this';
    const conv = convId === 'this' ? c : (s.spawned[convId] ?? emptyConversation());
    if (g.kind === 'serverInput' && g.serverEpoch === s.epoch) {
      const inp = conv.inputs.find((i) => i.messageId === g.messageId);
      if (inp && inp.launches.length > g.launchesAtChange) {
        problems.push(`I13: server input ${g.messageId} from before data-line change ${g.changeAt} ran without a new user action`);
      }
      if (g.holderDevice !== null && (w.totalExecs[g.holderDevice][g.messageId!] ?? 0) > g.execsAtChange) {
        problems.push(
          `I13: handed input ${g.messageId} from before data-line change ${g.changeAt} ran on ${g.holderDevice} without a new user action`,
        );
      }
      if (!inp || inp.state === 'withdrawn') {
        problems.push(`I13: server input ${g.messageId} from before data-line change ${g.changeAt} was deleted without a new user action`);
      } else if (inp.state === 'handed' && inp.received) {
        if ((inp.holder === 'A' || inp.holder === 'B') && s.paired[inp.holder]) {
          const holder = w.devices[inp.holder];
          const holderSlot = convId === 'this' ? holder : holder.extra[convId];
          if (holder.conn === 'home' && holder.epoch === s.epoch && holder.pairing === s.pairing[inp.holder] && !holder.unpaired && holderSlot?.copy?.writable) {
            const allOps = DEVICES.flatMap((od) => w.devices[od].ops);
            const fam = descendantIdsOf(w.fromSavedCopy, allOps, g.messageId!);
            const heldOrExecuted =
              holder.gone.includes(g.messageId!) ||
              holderSlot.held.some((h) => h.messageId === g.messageId && (!g.hadAttachments || h.files)) ||
              Boolean(holderSlot.copy.ledger.includes(g.messageId!)) ||
              holder.ops.some(
                (o) =>
                  !o.closed &&
                  ((o.pkg?.rows ?? []).some((r) => fam.includes(r.messageId)) ||
                    (o.savedDrafts ?? []).some((r) => fam.includes(r.messageId))),
              ) ||
              holder.copies.some(
                (cp) =>
                  fam.some((fid) => cp.ledger.includes(fid)) ||
                  cp.returned.some((r) => fam.includes(r.messageId) && (!g.hadAttachments || (r.attachments && r.attachmentsComplete))),
              ) ||
              Object.entries(s.spawned).some(
                ([scId, sc]) =>
                  sc.writer.at !== 'none' &&
                  sc.writer.at !== 'deleted' &&
                  (fam.some((fid) => sc.ledger.includes(fid)) ||
                    sc.inputs.some(
                      (si) =>
                        fam.includes(si.messageId) &&
                        si.state !== 'withdrawn' &&
                        (!g.hadAttachments ||
                          s.uploads.some((u) => u.conversation === scId && (u.refs.includes(si.messageId) || u.messageId === si.messageId))),
                    )),
              );
            if (!heldOrExecuted) {
              problems.push(
                `I13: handed input ${g.messageId} from before data-line change ${g.changeAt} was dropped from writable conversation on ${inp.holder}`,
              );
            }
          }
        }
      } else if (!inp.hasBody && !conv.ledger.includes(inp.messageId)) {
        problems.push(`I13: server input ${g.messageId} from before data-line change ${g.changeAt} was deleted without a new user action`);
      } else if (
        g.hadAttachments &&
        !conv.ledger.includes(inp.messageId) &&
        !s.uploads.some((u) => u.conversation === convId && (u.refs.includes(inp.messageId) || u.messageId === inp.messageId))
      ) {
        problems.push(`I13: server attachments of ${g.messageId} from before data-line change ${g.changeAt} were deleted without a new user action`);
      }
    } else if (g.kind === 'desktopWritableGoal') {
      const d = g.atDevice!;
      const dev = w.devices[d];
      if (g.copyId !== null) {
        const cp = dev.copies.find((x) => x.id === g.copyId);
        if (!cp || !cp.goalPaused) {
          problems.push(`I13: pre-change active goal saved in ${g.copyId} on ${d} was dropped without a new user action`);
        }
      } else if (g.serverEpoch === s.epoch && s.paired[d] && dev.pairing === s.pairing[d] && !dev.unpaired) {
        const slotCopy = convId === 'this' ? dev.copy : (dev.extra[convId]?.copy ?? null);
        if (dev.conn === 'home' && dev.epoch === s.epoch && slotCopy?.linked && slotCopy.writable && slotCopy.locationRevision === g.locationRevision && !slotCopy.goal) {
          problems.push(`I13: pre-change active goal on writable conversation of ${d} was dropped on reconnect without a new user action`);
        }
      }
    } else if (g.kind === 'serverLedger' && g.serverEpoch === s.epoch) {
      if (conv.writer.at === 'deleted' || !conv.ledger.includes(g.messageId!)) {
        problems.push(`I13: server message ${g.messageId} from before data-line change ${g.changeAt} was deleted without a new user action`);
      }
    } else if (g.kind === 'serverGoal' && g.serverEpoch === s.epoch) {
      const goalInputs = conv.inputs.filter((i) => i.source === 'goal').length;
      if (goalInputs > g.goalInputsAtChange || conv.goalTurns > g.goalTurnsAtChange) {
        problems.push(`I13: server goal from before data-line change ${g.changeAt} started a new turn without a new user action`);
      }
    } else if (g.kind === 'desktopOp') {
      const dev = w.devices[g.atDevice!];
      const op = dev.ops.find((o) => o.id === g.targetId);
      if (op && !op.closed) {
        problems.push(`I13: pre-change op ${g.targetId} on ${g.atDevice} stayed open after data-line change ${g.changeAt}`);
      }
    } else if (g.kind === 'desktopConsent') {
      const d = g.atDevice!;
      if ((w.totalExecs[d][g.messageId!] ?? 0) > g.execsAtChange) {
        problems.push(`I13: pre-change local consent ${g.messageId} on ${d} ran after data-line change ${g.changeAt}`);
      }
    } else if (g.kind === 'desktopCopyMsg') {
      const dev = w.devices[g.atDevice!];
      if (g.copyId !== null) {
        const cp = dev.copies.find((x) => x.id === g.copyId);
        if (!cp || !cp.ledger.includes(g.messageId!)) {
          problems.push(`I13: saved copy message ${g.messageId} in ${g.copyId} on ${g.atDevice} was deleted or overwritten without a new user action`);
        }
      } else {
        const kept =
          replacedByRerun(s, g.messageId!) ||
          Boolean(dev.copy?.ledger.includes(g.messageId!)) ||
          Boolean(dev.otherCopy?.ledger.includes(g.messageId!)) ||
          Object.values(dev.extra).some((sl) => Boolean(sl.copy?.ledger.includes(g.messageId!)) || Boolean(sl.otherCopy?.ledger.includes(g.messageId!))) ||
          dev.copies.some((cp) => cp.ledger.includes(g.messageId!));
        if (!kept) {
          problems.push(`I13: pre-change message ${g.messageId} on ${g.atDevice} was overwritten or deleted without saving a copy`);
        }
      }
    } else if (g.kind === 'desktopDraft') {
      const dev = w.devices[g.atDevice!];
      const cp = dev.copies.find((x) => x.id === g.copyId);
      const draft = cp?.returned.find((r) => r.messageId === g.messageId);
      if (!draft) {
        problems.push(`I13: saved copy draft ${g.messageId} in ${g.copyId} on ${g.atDevice} was executed or deleted without a new user action`);
      } else if (g.hadAttachments && (!draft.attachments || !draft.attachmentsComplete)) {
        problems.push(`I13: saved copy draft ${g.messageId} in ${g.copyId} on ${g.atDevice} lost attachments`);
      }
    }
  }
  return problems;
}

/**
 * I11: a message the user wrote on a computer is shown there for as long as the server keeps it in the
 * conversation, and one still being sent shows as sending; local data is never hidden while offline or away.
 * I12: the sidebar lists a conversation that shows a message the user wrote, a saved local copy, and a copy of a
 * conversation that runs in the cloud.
 */
function shownProblems(w: World, id: DeviceId): string[] {
  const s = w.server;
  const c = s.conv;
  const dev = w.devices[id];
  const problems: string[] = [];
  if (
    dev.copies.some(
      (cp) =>
        cp.ledger.length > 0 ||
        cp.returned.length > 0 ||
        cp.running !== null ||
        cp.goalPaused ||
        dev.ops.some((o) => !o.closed && o.copyId === cp.id && o.kind === 'toCloud'),
    ) &&
    !inSidebar(dev)
  ) {
    problems.push(`I12: the sidebar of ${id} does not list a saved local copy`);
  }
  const slotIds = ['this', ...Object.keys(dev.extra).sort()];
  for (const convId of slotIds) {
    const srvConv = convId === 'this' ? c : (s.spawned[convId] ?? emptyConversation());
    withConversationSlot(dev, convId, () => {
      const shown = shownMessages(dev, convId);
      const otherShown = otherShownMessages(dev, convId);
      const label = (m: string): string | null => shown.find((x) => x.messageId === m)?.label ?? null;
      const anyLabel = (m: string): string | null => label(m) ?? otherShown.find((x) => x.messageId === m)?.label ?? null;
      for (const m of dev.messages) {
        if (m.mark === 'sending' && label(m.messageId) !== 'sending') {
          problems.push(`I11: ${m.messageId} on ${id} is being sent and shows as ${label(m.messageId) ?? 'nothing'}`);
        }
      }
      if (dev.copy !== null) {
        for (const m of dev.copy.ledger) {
          if (label(m) === null) problems.push(`I11: ${id} hides ${m} of its local copy while conn=${dev.conn}`);
        }
        for (const i of dev.copy.inputs) {
          if (i.content && i.state !== 'withdrawn' && !(i.state === 'handed' && i.received) && label(i.messageId) === null) {
            problems.push(`I11: ${id} hides input ${i.messageId} of its local copy while conn=${dev.conn}`);
          }
        }
        if (
          (dev.copy.ledger.length > 0 || dev.copy.inputs.some((i) => i.content && i.state !== 'withdrawn' && !(i.state === 'handed' && i.received))) &&
          !inSidebar(dev)
        ) {
          problems.push(`I12: the sidebar of ${id} hides its local copy while conn=${dev.conn}`);
        }
      }
      if (dev.otherConversation && dev.otherCopy !== null) {
        for (const m of dev.otherCopy.ledger) {
          if (!otherShown.some((x) => x.messageId === m)) {
            problems.push(`I11: ${id} hides ${m} of otherCopy while conn=${dev.conn}`);
          }
        }
        for (const i of dev.otherCopy.inputs) {
          if (i.content && i.state !== 'withdrawn' && !(i.state === 'handed' && i.received) && !otherShown.some((x) => x.messageId === i.messageId)) {
            problems.push(`I11: ${id} hides input ${i.messageId} of otherCopy while conn=${dev.conn}`);
          }
        }
        if (!inSidebar(dev)) {
          problems.push(`I12: the sidebar of ${id} hides otherCopy while conn=${dev.conn}`);
        }
      }
      if (dev.copy !== null && !dev.copy.linked) {
        for (const item of shown) {
          const inLocal =
            dev.copy.ledger.includes(item.messageId) ||
            dev.copy.inputs.some((i) => i.messageId === item.messageId) ||
            dev.copy.sent.some((e) => e.messageId === item.messageId) ||
            dev.held.some((h) => h.messageId === item.messageId) ||
            dev.ops.some(
              (o) =>
                !o.closed &&
                o.conversationId === convId &&
                (o.messageId === item.messageId || (o.pkg?.rows ?? []).some((r) => r.messageId === item.messageId)),
            );
          const localMsg = dev.messages.find((m) => m.messageId === item.messageId);
          if (!inLocal && localMsg?.mark === 'cloud') {
            problems.push(`I11: ${id} shows cloud-marked ${item.messageId} in its unlinked local conversation`);
          }
        }
        if (
          convId === 'this' &&
          queueOps(dev, convId).length === 0 &&
          dev.held.length === 0 &&
          dev.returned.length === 0 &&
          shown.length === 0 &&
          !dev.otherConversation &&
          dev.wrote.some(
            (m) =>
              !dev.gone.includes(m) &&
              !inSavedCopy(dev, m) &&
              !dev.returned.some((r) => r.messageId === m) &&
              !Object.values(dev.extra).some(
                (es) =>
                  Boolean(es.copy?.ledger.includes(m)) ||
                  Boolean(es.otherCopy?.ledger.includes(m)) ||
                  es.returned.some((r) => r.messageId === m) ||
                  es.held.some((h) => h.messageId === m) ||
                  es.messages.some((x) => x.messageId === m),
              ),
          )
        ) {
          problems.push(`I11: ${id} kept a local conversation for a message the user wrote, and shows nothing`);
        }
      }
      if ((!dev.copy || dev.copy.linked || !dev.copy.detached) && dev.otherConversation) {
        problems.push(`I11: otherConversation on ${id} is true without a detached local copy`);
      }
      const current = dev.epoch === s.epoch && s.paired[id] && dev.pairing === s.pairing[id] && !dev.unpaired;
      const isOtherCurrent = otherCurrent(dev, convId);
      const unreadCloudSlot = dev.copy === null && queueOps(dev, convId).filter((o) => o.copyId === null).length === 0 && !dev.knownDeleted;
      if (!current || dev.erased || unreadCloudSlot || (dev.copy?.linked && !copyCurrent(dev, convId)) || (dev.copy && !dev.copy.linked && dev.otherConversation && !isOtherCurrent)) {
        return;
      }
      const copy = dev.copy;
      const heldElsewhere =
        srvConv.writer.at !== 'none' &&
        srvConv.writer.at !== 'deleted' &&
        !(srvConv.writer.at === 'device' && srvConv.writer.valid && srvConv.writer.device === id);
      const listedCurrent = dev.listed !== null && dev.listed.now.seq === srvConv.seq && dev.listed.now.contentRevision === srvConv.contentRevision;
      if (listedCurrent && queueOps(dev, convId).length === 0) {
        const expectOther = copy !== null && copy.detached && !copy.linked && heldElsewhere;
        if (dev.otherConversation !== expectOther) {
          problems.push(`I11: otherConversation on ${id} is ${dev.otherConversation} while expected ${expectOther}`);
        }
      }
      let mustList = false;
      for (const m of dev.wrote) {
        if (dev.gone.includes(m) || dev.returned.some((r) => r.messageId === m)) continue;
        const input = srvConv.inputs.find((i) => i.messageId === m);
        const kept = input === undefined ? srvConv.ledger.includes(m) : !input.removed && input.state !== 'withdrawn' && !(input.state === 'handed' && input.received);
        if (!kept || srvConv.writer.at === 'deleted') continue;
        if (((dev.copy?.linked && copyCurrent(dev, convId)) || (dev.otherConversation && isOtherCurrent)) && dev.away.includes(m)) continue;
        mustList = true;
        if (anyLabel(m) === null) problems.push(`I11: the message ${m} the user wrote on ${id} is in the conversation on the server and ${id} does not show it`);
      }
      const running = srvConv.run !== null && dev.copy !== null && dev.copy.linked && copyCurrent(dev, convId) && !dev.knownDeleted;
      if ((mustList || running) && !inSidebar(dev)) problems.push(`I12: the sidebar of ${id} does not list the conversation`);
    });
  }
  return problems;
}

// The hash of a part of a world, kept by the part: a step makes new parts and never changes one a world holds.
const partHashes = new WeakMap<object, number>();
const worldHashes = new WeakMap<World, number>();

function partHash(part: object): number {
  let h = partHashes.get(part);
  if (h === undefined) {
    h = hash(JSON.stringify(part));
    partHashes.set(part, h);
  }
  return h;
}

function serverHash(s: Server): number {
  let h = partHashes.get(s);
  if (h === undefined) {
    h = hash(
      `${s.epoch}:${s.up ? 1 : 0}:${s.full ? 1 : 0}:${s.clock}:${partHash(s.paired)}:${partHash(s.pairing)}:${partHash(s.conv)}:${partHash(s.spawned)}:${partHash(s.uploads)}:${partHash(s.folder)}:${partHash(s.releasedUploads)}:${partHash(s.revocations)}:${partHash(s.receipts)}:${partHash(s.snapshots)}:${partHash(s.extraSnapshots)}:${s.backup === null ? 0 : partHash(s.backup)}:${s.beforeRestore === null ? 0 : partHash(s.beforeRestore)}`,
    );
    partHashes.set(s, h);
  }
  return h;
}

/** A 53-bit hash of the whole world except `lastAnswer`, cached per world and built from cached sub-part hashes. */
function stateHash(w: World): number {
  let cached = worldHashes.get(w);
  if (cached === undefined) {
    cached = hash(
      `${serverHash(w.server)} ${partHash(w.devices.A)} ${partHash(w.devices.B)} ${partHash(w.requests)} ${partHash(w.replies)} ${partHash(w.stable)} ${w.deletedEpoch} ${partHash(w.deletedExtraEpochs)} ${partHash(w.violations)} ${partHash(w.attached)} ${partHash(w.everInLedger)} ${partHash(w.rerunRemoved)} ${partHash(w.history)} ${partHash(w.truths)} ${partHash(w.extraTruths)} ${partHash(w.packages)} ${partHash(w.promised)} ${w.goalWaits} ${partHash(w.waitHeld)} ${partHash(w.waitPaused)} ${w.changeSeq} ${partHash(w.lineGuards)} ${partHash(w.preChange)} ${partHash(w.preChangeOrders)} ${partHash(w.totalExecs)} ${partHash(w.fromSavedCopy)} ${partHash(w.originals)} ${partHash(w.deviceFiles)}`,
    );
    worldHashes.set(w, cached);
  }
  return cached;
}

/** Whether the first record of the conversation slot waits for something only its user can do. */
function waitsForOwnUser(dev: Device, c: Conversation, convId = 'this'): boolean {
  const first = queueOps(dev, convId)[0];
  const head = headOp(dev, convId);
  if (!first || !head) return false;
  if (!onLine(dev, first) && first.resolved === null) return true;
  if (head.state === 'blocked' || head.state === 'needsFolder') return true;
  return head.kind === 'followUp' && (head.state === 'refused' || c.paused);
}

/**
 * Whether the record waits for a user: its own, or the user of the computer the conversation is moving to,
 * whose choice the server waits for before it answers anyone else.
 */
function waitsForUser(w: World, dev: Device, convId = 'this'): boolean {
  const c = convId === 'this' ? w.server.conv : (w.server.spawned[convId] ?? emptyConversation());
  if (waitsForOwnUser(dev, c, convId)) return true;
  const head = headOp(dev, convId);
  const mover = c.move?.device;
  if (mover !== undefined && head?.kind === 'followUp') {
    const moverOpen =
      mover !== 'Z' && w.devices[mover].ops.some((o) => !o.closed && o.conversationId === convId && o.kind === 'toDevice' && o.requestId === c.move!.requestId);
    if (!moverOpen) return true;
  }
  return mover !== undefined && mover !== 'Z' && mover !== dev.id && waitsForOwnUser(w.devices[mover], c, convId);
}

/** What has to be true once nothing is pending any more: every input ran, every record ended, every copy is current. */
export function atRest(w: World): string[] {
  const problems: string[] = [];
  const s = w.server;
  const c = s.conv;
  if (canRun(s) && (c.run !== null || c.inputs.some((i) => i.state === 'queued' || i.state === 'preparing'))) {
    problems.push('I7: an input is left without a finished run while the queue can run');
  }
  if (canRun(s) && c.goal === 'set') problems.push('I7: the goal is set, the queue can run, and the goal gets no turn');
  for (const { device, requestId } of [c, ...Object.values(s.spawned)].flatMap((x) => x.awaiting)) {
    // A computer that left this server before it did anything with them does not come back to them.
    const dev = w.devices[device];
    const left = dev.conn !== 'home' || dev.epoch !== s.epoch || !dev.restoredHere.includes(requestId);
    if (!left) problems.push(`I17: the server waits for what ${device} did with its files for ${requestId}`);
  }
  for (const [convId, sc] of Object.entries(s.spawned)) {
    if (canRunConv(s, sc) && (sc.run !== null || sc.inputs.some((i) => i.state === 'queued' || i.state === 'preparing'))) {
      problems.push(`I7: cloud conversation ${convId} left an input without a finished run`);
    }
    if (canRunConv(s, sc) && sc.goal === 'set') {
      problems.push(`I7: cloud conversation ${convId} has an active goal with no turn while the queue can run`);
    }
  }
  for (const d of DEVICES) {
    const dev = w.devices[d];
    if (dev.reading || Object.values(dev.extra).some((sl) => sl.reading !== null)) {
      problems.push(`I10: ${d} never finishes reading`);
    }
    for (const o of dev.ops) {
      if (o.closed) continue;
      if (o.kind === 'releaseUpload' || o.kind === 'restoreFiles' || o.kind === 'localRun' || (o.kind === 'backupSaved' && o.state !== 'saving')) {
        problems.push(`I10: the ${o.kind} record of ${d} stays open`);
      }
      if (o.copyId !== null && o.state !== 'blocked') {
        problems.push(`I10: saved-copy ${o.kind} record ${o.id} of ${d} (${o.state}) stays open`);
      }
    }
    for (const cp of dev.copies) {
      if (cp.running !== null) problems.push(`I10: saved copy ${cp.id} on ${d} still has an open local run`);
    }
    const allConvIds = ['this', ...new Set([...extraConversationIds(dev), ...Object.keys(s.spawned)])];
    for (const convId of allConvIds) {
      const srvConv = convId === 'this' ? c : (s.spawned[convId] ?? emptyConversation());
      const convOpt = convId === 'this' ? {} : { conversationId: convId };
      const head = headOp(dev, convId);
      if (head && head.copyId === null) {
        if (!waitsForUser(w, dev, convId)) {
          problems.push(`I10: the ${head.kind} record of ${d} (${head.state}) neither closes nor waits for the user`);
        }
        const mover = srvConv.move?.device;
        const moverHasChoice = mover !== undefined && mover !== 'Z' && mover !== d && hasAnyUserChoice(w, mover);
        if (!hasAnyUserChoice(w, d) && !moverHasChoice) {
          problems.push(`I10: at rest ${head.id} (${head.kind}, ${head.state}) on ${d} stops with no available choice`);
        }
        continue;
      }
      const slot = convId === 'this' ? dev : (dev.extra[convId] ?? null);
      for (const m of slot?.messages ?? []) {
        if (m.mark === 'unknown' && !dev.ops.some((o) => !o.closed && o.conversationId === convId && o.messageId === m.messageId)) {
          problems.push(`I10: at rest ${m.messageId} on ${d} is stuck at unknown with no open record`);
        }
      }
      if (
        slot &&
        slot.copy === null &&
        queueOps(dev, convId).length === 0 &&
        slot.held.length === 0 &&
        slot.returned.length === 0 &&
        slot.messages.length > 0
      ) {
        problems.push(`I10: at rest ${d} retains stale local message entries ${slot.messages.map((m) => m.messageId).join(',')} with no conversation`);
      }
      if (slot && slot.held.some((h) => h.state === 'held' && h.attachments && !h.files)) {
        let taking: World | null = w;
        while (
          taking &&
          ((convId === 'this' ? taking.devices[d] : taking.devices[d].extra[convId])?.held ?? []).some((h) => h.state === 'held' && h.attachments && !h.files)
        ) {
          taking = step(taking, { t: 'heldToReturned', d, ...convOpt });
        }
        if (!taking) problems.push(`I10: at rest ${d} holds an input whose attachments it neither fetches nor lets the user take back`);
      }
      if (!s.paired[d] || dev.unpaired || dev.pairing !== s.pairing[d]) continue;
      const copy = slot?.copy ?? null;
      const knownDeleted = slot?.knownDeleted ?? false;
      const erased = slot?.erased ?? false;
      const otherConversation = slot?.otherConversation ?? false;
      const other = slot?.otherCopy ?? null;
      const slotHeld = slot?.held ?? [];
      if (knownDeleted && dev.epoch === s.epoch && srvConv.writer.at !== 'deleted') {
        problems.push(`I9: at rest ${d} takes the conversation for deleted and the server holds it`);
      }
      if (srvConv.writer.at === 'none' && dev.epoch === s.epoch && copy?.linked) {
        problems.push(`I9: at rest ${d} links a copy to a nonexistent server conversation`);
      }
      if (copy && !copy.linked && otherConversation && !slotHeld.some((h) => h.state !== 'held') && srvConv.writer.at !== 'deleted' && srvConv.writer.at !== 'none') {
        if (!other || other.epoch !== dev.epoch || other.pairing !== dev.pairing) {
          problems.push(`I9: at rest otherCopy of ${d} is missing or of another data line`);
        } else {
          if (JSON.stringify(other.ledger) !== JSON.stringify(srvConv.ledger)) {
            problems.push(`I9: at rest otherCopy of ${d} has ${other.ledger.join(',')} and the server ${srvConv.ledger.join(',')}`);
          }
          if (other.run !== (srvConv.run?.messageId ?? null)) {
            problems.push(`I9: at rest otherCopy of ${d} shows the run of ${other.run ?? 'nothing'} and the server has ${srvConv.run?.messageId ?? 'none'}`);
          }
        }
      }
      if (!copy && dev.conn === 'home' && dev.epoch === s.epoch && !knownDeleted && !erased && srvConv.writer.at !== 'deleted' && srvConv.writer.at !== 'none') {
        problems.push(convId === 'this' ? `I9: at rest ${d} has no copy of the cloud conversation` : `I9: at rest ${d} has no copy of cloud conversation ${convId}`);
        continue;
      }
      if (!copy || !copy.linked || copy.writable || knownDeleted || srvConv.writer.at === 'deleted' || srvConv.writer.at === 'none') continue;
      if (slotHeld.some((h) => h.state !== 'held')) continue;
      if (!copyCurrent(dev, convId)) problems.push(`I9: at rest the copy of ${d} is of another data line or pairing`);
      if (JSON.stringify(copy.ledger) !== JSON.stringify(srvConv.ledger)) {
        problems.push(`I9: at rest the copy of ${d} has the messages ${copy.ledger.join(',')} and the server ${srvConv.ledger.join(',')}`);
      }
      for (const i of srvConv.inputs) {
        if (i.hidden || srvConv.ledger.includes(i.messageId)) continue;
        const shown = copy.inputs.find((x) => x.messageId === i.messageId);
        if (!shown || shown.state !== i.state) {
          problems.push(`I9: at rest the copy of ${d} shows ${i.messageId} as ${shown?.state ?? 'absent'} and the server has it ${i.state}`);
        }
      }
      if (copy.run !== (srvConv.run?.messageId ?? null)) {
        problems.push(`I9: at rest the copy of ${d} shows the run of ${copy.run ?? 'nothing'} and the server has ${srvConv.run?.messageId ?? 'none'}`);
      }
      for (const i of copy.inputs) {
        if (i.mine && i.state === 'unstarted' && step(w, { t: 'returnInput', d, messageId: i.messageId, ...convOpt }) === null) {
          const releasedAfterEarlierRun =
            w.changeSeq > 0 &&
            i.attachments &&
            !dev.attachmentCopies.some((x) => x.messageId === i.messageId) &&
            dev.movedOriginals.includes(i.messageId) &&
            s.uploads.some((u) => u.conversation === convId && (u.refs.includes(i.messageId) || u.messageId === i.messageId)) &&
            step(w, { t: 'moveBack', d, ...convOpt }) !== null;
          if (!releasedAfterEarlierRun) {
            problems.push(`I2: at rest ${d} cannot take back ${i.messageId}, which it sent and the cloud did not run`);
          }
        }
      }
    }
  }
  for (const d of DEVICES) {
    const dev = w.devices[d];
    if (!s.paired[d] || dev.unpaired || dev.conn !== 'home' || dev.epoch !== s.epoch || dev.pairing !== s.pairing[d]) continue;
    for (const convId of ['this', ...Object.keys(dev.extra).sort()]) {
      const srvConv = convId === 'this' ? c : (s.spawned[convId] ?? emptyConversation());
      const slot = convId === 'this' ? dev : dev.extra[convId];
      if (queueOps(dev, convId).length > 0 || slot.held.some((h) => h.state !== 'held')) continue;
      const heldElsewhere =
        srvConv.writer.at !== 'none' &&
        srvConv.writer.at !== 'deleted' &&
        !(srvConv.writer.at === 'device' && srvConv.writer.valid && srvConv.writer.device === d);
      const expectOther = slot.copy !== null && slot.copy.detached && !slot.copy.linked && heldElsewhere;
      if (slot.otherConversation !== expectOther) {
        problems.push(`I11: at rest otherConversation on ${d} is ${slot.otherConversation} while expected ${expectOther}`);
      }
    }
  }
  problems.push(...atRestPreChange(w));
  if (!checkingI15) problems.push(...checkI15AtRest(w));
  return problems;
}

function hasAnyUserChoice(w: World, d: DeviceId): boolean {
  const dev = w.devices[d];
  for (const t of ['retryUpload', 'chooseFolder', 'deleteCopy'] as const) {
    if (step(w, { t, d }) !== null) return true;
  }
  if (step(w, { t: 'sendReturned', d, to: 'local' }) !== null) return true;
  for (const cp of dev.copies) {
    if (step(w, { t: 'toCloud', d, folder: false, conversationId: cp.id }) !== null) return true;
  }
  const convIds = ['this', ...extraConversationIds(dev)];
  for (const convId of convIds) {
    const convOpt = convId === 'this' ? {} : { conversationId: convId };
    for (const t of [
      'runHere',
      'returnOp',
      'cancelToCloud',
      'cancelMove',
      'deleteConversation',
      'dispatchHeld',
      'heldToReturned',
      'sendReturned',
      'dropReturned',
      'reclaimHere',
      'moveBack',
    ] as const) {
      if (step(w, { t, d, ...convOpt }) !== null) return true;
    }
    const slot = convId === 'this' ? dev : dev.extra[convId];
    for (const i of slot?.copy?.inputs ?? []) {
      if (i.state === 'interrupted') {
        if (step(w, { t: 'returnInput', d, messageId: i.messageId, ...convOpt }) !== null) return true;
        if (step(w, { t: 'resendInterrupted', d, messageId: i.messageId, ...convOpt }) !== null) return true;
        if (step(w, { t: 'dropInterrupted', d, messageId: i.messageId, ...convOpt }) !== null) return true;
      }
    }
    for (const m of slot?.messages ?? []) {
      if (m.mark === 'notRun' && step(w, { t: 'returnInput', d, messageId: m.messageId, ...convOpt }) !== null) return true;
    }
    if (step(w, { t: 'raw', d, body: { kind: 'continue', requestId: `chk:${d}:${convId}`, ...convOpt } }) !== null) return true;
    if (step(w, { t: 'followUp', d, attach: false, ...convOpt }) !== null) return true;
  }
  return false;
}

/**
 * I14 (§2.1.1): at rest after every data-line change, all unfinished inputs (with body and attachments), all
 * user-written messages, and all messages from writable or read-only copies before the change are present either on
 * the server or in a computer's conversation or saved copy in their original relative order, unless explicitly deleted
 * or withdrawn by the user on the current data line.
 */
function keptCopyMessageOn(state: World, item: PreChangeContent, d: DeviceId): boolean {
  const allOps = DEVICES.flatMap((od) => state.devices[od].ops);
  const family = descendantIdsOf(state.fromSavedCopy, allOps, item.messageId);
  const dev = state.devices[d];
  const inOwnCopy = [dev, ...Object.values(dev.extra)].some(
    (sl) => sl.copy !== null && (!sl.copy.linked || sl.copy.writable) && family.some((fid) => sl.copy!.ledger.includes(fid)),
  );
  if (
    inOwnCopy ||
    dev.copies.some((cp) => family.some((fid) => cp.ledger.includes(fid)) || (cp.running !== null && family.includes(cp.running.messageId))) ||
    dev.ops.some((o) => !o.closed && family.some((fid) => Boolean(o.pkg?.ledger.includes(fid))))
  ) {
    return true;
  }
  return Object.values(state.server.spawned).some(
    (sc) => sc.writer.at !== 'none' && sc.writer.at !== 'deleted' && family.some((fid) => sc.ledger.includes(fid)),
  );
}

function keptInCopyOrSpawned(state: World, item: PreChangeContent, onlyDevice?: DeviceId): boolean {
  const allOps = DEVICES.flatMap((od) => state.devices[od].ops);
  const family = descendantIdsOf(state.fromSavedCopy, allOps, item.messageId);
  const devs: readonly DeviceId[] = onlyDevice ? [onlyDevice] : DEVICES;
  const inSavedOnDevs = devs.some((od) => {
    const dv = state.devices[od];
    const hasReal = (id: string): boolean => !item.attachments || deviceHasRealFiles(state, od, id);
    if (
      dv.copies.some(
        (cp) =>
          family.some((fid) => cp.ledger.includes(fid)) ||
          cp.returned.some((r) => family.includes(r.messageId) && (!item.attachments || (r.attachments && r.attachmentsComplete && hasReal(r.messageId)))) ||
          (cp.running !== null && family.includes(cp.running.messageId) && (!item.attachments || (cp.running.attachments && hasReal(cp.running.messageId)))),
      )
    ) {
      return true;
    }
    return Object.values(dv.extra).some(
      (sl) =>
        (sl.copy !== null && (!sl.copy.linked || sl.copy.writable) && family.some((fid) => sl.copy!.ledger.includes(fid))) ||
        sl.returned.some((r) => family.includes(r.messageId) && (!item.attachments || (r.attachments && r.attachmentsComplete && hasReal(r.messageId)))) ||
        sl.held.some((h) => family.includes(h.messageId) && (!item.attachments || h.files)),
    );
  });
  if (inSavedOnDevs) return true;
  const inSpawnedOp = devs.some((od) =>
    state.devices[od].ops.some(
      (o) =>
        !o.closed &&
        o.conversationId !== 'this' &&
        o.kind !== 'deleteConversation' &&
        (o.kind !== 'dropInterrupted' || o.then === 'return') &&
        (o.kind !== 'revoke' || o.then === 'return' || o.then === 'runHere' || o.resolved === 'deleteCopyHandoff') &&
        ((o.messageId !== null && family.includes(o.messageId) && (!item.attachments || o.attach)) ||
          (o.pkg?.ledger ?? []).some((fid) => family.includes(fid)) ||
          (o.pkg?.rows ?? []).some((r) => family.includes(r.messageId) && (!item.attachments || r.files || deviceHasRealFiles(state, od, r.messageId))) ||
          (o.savedDrafts ?? []).some((r) => family.includes(r.messageId) && (!item.attachments || (r.attachments && r.attachmentsComplete)))),
    ),
  );
  if (inSpawnedOp) return true;
  if (onlyDevice) return false;
  return Object.entries(state.server.spawned).some(
    ([convId, sc]) =>
      sc.writer.at !== 'none' &&
      sc.writer.at !== 'deleted' &&
      (family.some((fid) => sc.ledger.includes(fid)) ||
        (sc.inputs.some((i) => family.includes(i.messageId) && i.state !== 'withdrawn' && !(i.state === 'handed' && i.received)) &&
          (!item.attachments ||
            state.server.uploads.some(
              (u) => u.conversation === convId && (u.refs.some((id) => family.includes(id)) || (u.messageId !== null && family.includes(u.messageId))),
            )))),
  );
}

/** Whether the user ran a conversation of the server again from this message or an earlier one. */
function replacedByRerun(s: Server, messageId: string): boolean {
  return [s.conv, ...Object.values(s.spawned)].some((conv) => conv.inputs.some((i) => i.messageId === messageId && i.removed));
}

function atRestPreChange(w: World): string[] {
  const problems = checkPreChangeOrders(w);
  if (w.preChange.length === 0) return problems;
  const s = w.server;
  const serverEntries: Array<[string, Conversation]> = [['this', s.conv], ...Object.entries(s.spawned)];
  const allOps = DEVICES.flatMap((d) => w.devices[d].ops);
  for (const item of w.preChange) {
    if (item.deletedByUser || replacedByRerun(s, item.messageId)) continue;
    const m = item.messageId;
    const roots = ancestorIdsOf(w.fromSavedCopy, m);
    const candidateIds = [...new Set(roots.flatMap((r) => descendantIdsOf(w.fromSavedCopy, allOps, r)))];
    const onServerLedger = serverEntries.some(
      ([, conv]) => conv.writer.at !== 'none' && conv.writer.at !== 'deleted' && candidateIds.some((id) => conv.ledger.includes(id)),
    );
    const serverInpMatch = serverEntries.find(
      ([, conv]) =>
        conv.writer.at !== 'none' &&
        conv.writer.at !== 'deleted' &&
        conv.inputs.some(
          (i) =>
            candidateIds.includes(i.messageId) &&
            i.state !== 'withdrawn' &&
            i.state !== 'done' &&
            !(i.state === 'handed' && i.received) &&
            i.hasBody,
        ),
    );
    const serverHasFiles =
      !item.attachments ||
      (serverInpMatch !== undefined &&
        s.uploads.some(
          (u) =>
            u.conversation === serverInpMatch[0] &&
            (u.refs.some((id) => candidateIds.includes(id)) || (u.messageId !== null && candidateIds.includes(u.messageId))),
        ));

    if (item.kind === 'copyMessage' && item.ownerDevice !== null) {
      const d = item.ownerDevice;
      const dev = w.devices[d];
      const pairedNow = s.paired[d] && !dev.unpaired && dev.pairing === s.pairing[d];
      const accessibleOnServer = pairedNow && onServerLedger;
      const allSlots = [dev, ...Object.values(dev.extra)];
      const onThisDevice =
        allSlots.some((sl) => candidateIds.some((id) => Boolean(sl.copy?.ledger.includes(id)) || Boolean(sl.otherCopy?.ledger.includes(id)))) ||
        dev.copies.some((cp) => candidateIds.some((id) => cp.ledger.includes(id))) ||
        dev.ops.some((o) => !o.closed && candidateIds.some((id) => Boolean(o.pkg?.ledger.includes(id))));
      if (accessibleOnServer || onThisDevice) continue;
      problems.push(`I14: at rest copy message ${m} on ${d} from before data-line change ${item.changeAt} cannot be found`);
      continue;
    }

    const allowedDevices: readonly DeviceId[] =
      item.ownerDevice === null
        ? DEVICES
        : DEVICES.filter((d) => {
            const dv = w.devices[d];
            const dvSlots = [dv, ...Object.values(dv.extra)];
            return (
              d === item.ownerDevice ||
              dv.took.some((k) => candidateIds.some((id) => k.endsWith(`/${id}`))) ||
              candidateIds.some((id) => inSavedCopy(dv, id)) ||
              dvSlots.some((sl) => Boolean(sl.copy?.writable && candidateIds.some((id) => sl.copy!.ledger.includes(id)))) ||
              dv.ops.some(
                (o) =>
                  !o.closed &&
                  o.conversationId !== 'this' &&
                  ((o.messageId !== null && candidateIds.includes(o.messageId)) ||
                    (o.pkg?.rows ?? []).some((r) => candidateIds.includes(r.messageId)) ||
                    (o.pkg?.ledger ?? []).some((id) => candidateIds.includes(id))),
              ) ||
              dvSlots.some(
                (sl) =>
                  sl.returned.some((r) => candidateIds.includes(r.messageId)) ||
                  sl.held.some((h) => candidateIds.includes(h.messageId)),
              )
            );
          });

    const onDesktopMsg = allowedDevices.some((d) => {
      const dev = w.devices[d];
      return (
        [dev, ...Object.values(dev.extra)].some((sl) => candidateIds.some((id) => Boolean(sl.copy?.ledger.includes(id)))) ||
        dev.copies.some((cp) => candidateIds.some((id) => cp.ledger.includes(id))) ||
        dev.ops.some((o) => !o.closed && candidateIds.some((id) => Boolean(o.pkg?.ledger.includes(id))))
      );
    });
    const onDesktopDraft = allowedDevices.some((d) => {
      const dev = w.devices[d];
      const allSlots = [dev, ...Object.values(dev.extra)];
      const hasReal = (id: string): boolean => !item.attachments || deviceHasRealFiles(w, d, id);
      const inHeld = allSlots.some((sl) => sl.held.some((h) => candidateIds.includes(h.messageId) && (!item.attachments || h.files)));
      const inRet = allSlots.some((sl) =>
        sl.returned.some(
          (r) => candidateIds.includes(r.messageId) && (!item.attachments || (r.attachments && r.attachmentsComplete && hasReal(r.messageId))),
        ),
      );
      const inSaved = dev.copies.some((cp) =>
        cp.returned.some(
          (r) => candidateIds.includes(r.messageId) && (!item.attachments || (r.attachments && r.attachmentsComplete && hasReal(r.messageId))),
        ),
      );
      const inOpenOp = dev.ops.some(
        (o) =>
          !o.closed &&
          (o.kind === 'createTask' || o.kind === 'followUp') &&
          o.messageId !== null &&
          candidateIds.includes(o.messageId) &&
          hasReal(o.messageId),
      );
      const inPackedOp = dev.ops.some(
        (o) =>
          !o.closed &&
          ((o.pkg?.rows ?? []).some((r) => candidateIds.includes(r.messageId) && (!item.attachments || r.files || hasReal(r.messageId))) ||
            (o.savedDrafts ?? []).some(
              (r) => candidateIds.includes(r.messageId) && (!item.attachments || (r.attachments && r.attachmentsComplete && hasReal(r.messageId))),
            )),
      );
      const inNotRunMsg = allSlots.some((sl) =>
        sl.messages.some((x) => candidateIds.includes(x.messageId) && x.mark === 'notRun' && hasReal(x.messageId)),
      );
      const unreplacedStaleCopy =
        dev.conn !== 'home' &&
        allSlots.some((sl) =>
          [sl.copy, sl.otherCopy].some(
            (ro) =>
              ro !== null &&
              ro.linked &&
              !ro.writable &&
              ro.epoch !== s.epoch &&
              (ro.inputs.some(
                (i) =>
                  candidateIds.includes(i.messageId) &&
                  i.content &&
                  i.state !== 'withdrawn' &&
                  i.state !== 'done' &&
                  !(i.state === 'handed' && i.received) &&
                  hasReal(i.messageId),
              ) ||
                ro.sent.some((sn) => candidateIds.includes(sn.messageId) && hasReal(sn.messageId))),
          ),
        );
      return inHeld || inRet || inSaved || inOpenOp || inPackedOp || inNotRunMsg || unreplacedStaleCopy;
    });

    if (item.kind === 'unfinishedInput') {
      const foundComplete = onServerLedger || (serverInpMatch !== undefined && serverHasFiles) || onDesktopMsg || onDesktopDraft;
      if (foundComplete) continue;
      problems.push(`I14: at rest unfinished input ${m} from before data-line change ${item.changeAt} is missing its body or attachments`);
    } else {
      const foundWritten =
        onServerLedger ||
        serverInpMatch !== undefined ||
        onDesktopMsg ||
        onDesktopDraft ||
        allowedDevices.some((d) => {
          const dev = w.devices[d];
          const allSlots = [dev, ...Object.values(dev.extra)];
          return (
            allSlots.some((sl) => sl.held.some((h) => candidateIds.includes(h.messageId))) ||
            allSlots.some((sl) => sl.returned.some((r) => candidateIds.includes(r.messageId))) ||
            dev.copies.some((cp) => cp.returned.some((r) => candidateIds.includes(r.messageId))) ||
            dev.ops.some(
              (o) =>
                !o.closed &&
                (((o.kind === 'createTask' || o.kind === 'followUp') && o.messageId !== null && candidateIds.includes(o.messageId)) ||
                  (o.pkg?.rows ?? []).some((r) => candidateIds.includes(r.messageId)) ||
                  (o.savedDrafts ?? []).some((r) => candidateIds.includes(r.messageId))),
            ) ||
            allSlots.some((sl) => sl.messages.some((x) => candidateIds.includes(x.messageId) && x.mark === 'notRun'))
          );
        });
      if (foundWritten) continue;
      problems.push(`I14: at rest user-written message ${m} from before data-line change ${item.changeAt} cannot be found`);
    }
  }
  return problems;
}

let checkingI15 = false;
let insideSettle = false;

/**
 * I15 (§2.1.1): every non-final item in every shown conversation has at least one available user action that
 * brings that item to a final state once automatic steps settle.
 *
 * Model correspondence:
 * - Shown conversations on computer `d`:
 *   1. Main conversation slot (`'this'`) and each extra conversation slot (`dev.extra[convId]`), including while offline or away;
 *   2. Beside-listed cloud conversation (`otherConversation && otherCopy !== null`);
 *   3. Each saved local copy `cp` in `dev.copies` with `ledger`, `returned`, `running`, `goalPaused`, or an open `toCloud` op.
 * - Non-final items:
 *   - Saved copy `cp`: each draft in `cp.returned`, `cp.running`, and each open `toCloud` op with `copyId === cp.id`.
 *   - Conversation slot (`'this'` or `convId`): each open record in `queueOps(dev, convId)` or `localRun`, each `held` input,
 *     each `returned` draft, and each `messages` entry marked `sending` / `unknown` / `notRun` or unexecuted `local`.
 *   - Every cloud conversation (`s.conv` and each `s.spawned[convId]`) when live on a paired computer: each non-hidden server
 *     input whose state is not `'done'`, `'withdrawn'`, or received `'handed'`.
 * - Final state:
 *   - Saved-copy draft or `toCloud` op: committed in `cp.ledger` or `s.spawned[cp.id].ledger`, explicitly dropped (`dev.gone`),
 *     or promoted to a cloud conversation.
 *   - Slot record/draft/held/message: record closed and message committed in a conversation `ledger`, moved back to a resolved
 *     choice, or explicitly removed (`dev.gone` / `'withdrawn'` / confirmed delete).
 *   - Server input: `'done'`, `'withdrawn'`, or `'handed'` with `received === true`.
 */
function hasOpenLocalWork(dev: Device): boolean {
  return (
    [dev, ...Object.values(dev.extra)].some((sl) => sl.held.some((h) => h.state === 'dispatching')) ||
    dev.ops.some((o) => !o.closed && o.kind === 'localRun') ||
    dev.copies.some((cp) => cp.running !== null)
  );
}

function settleCurrentConn(start: World, d: DeviceId): World {
  let w = start;
  for (let round = 0; round < 12; round += 1) {
    const before = stateHash(w);
    const dev = w.devices[d];
    const hasLocal = hasOpenLocalWork(dev);
    if (hasLocal) {
      w = step(w, { t: 'localStart', d }) ?? w;
      w = step(w, { t: 'localFinish', d }) ?? w;
    }
    for (const cid of ['this', ...Object.keys(w.devices[d].extra).sort()]) {
      const sl = cid === 'this' ? w.devices[d] : w.devices[d].extra[cid];
      const next = sl?.held.find((h) => h.state === 'held');
      if (next?.auto) {
        w = step(w, cid === 'this' ? { t: 'dispatchHeld', d } : { t: 'dispatchHeld', d, conversationId: cid }) ?? w;
      }
    }
    w = step(w, { t: 'drive', d }) ?? w;
    w = step(w, { t: 'driveUpload', d }) ?? w;
    if (w.server.up && w.devices[d].conn === 'home') {
      while (w.requests.length > 0) w = step(w, { t: 'serve', n: 0 }) ?? w;
      while (w.replies.length > 0) w = step(w, { t: 'reply', n: 0 }) ?? w;
      for (const type of ['restoreWrite', 'restoreCommit', 'writeFile', 'writeCommit', 'takeSlot', 'grant', 'writeBegin', 'writeFile', 'writeCommit', 'runEnd'] as const) {
        w = step(w, { t: 'event', event: { type } }) ?? w;
      }
    }
    if (stateHash(w) === before) break;
  }
  return w;
}

function localCopyUserActions(d: DeviceId, copyIds: string[] = [], extraIds: string[] = []): Action[] {
  const actions: Action[] = [
    { t: 'cancelToCloud', d },
    { t: 'deleteCopy', d },
    { t: 'sendReturned', d, to: 'local' },
    { t: 'sendReturned', d },
    { t: 'dropReturned', d },
    { t: 'runHere', d },
    { t: 'returnOp', d },
    { t: 'cancelMove', d },
    { t: 'chooseFolder', d },
    { t: 'dispatchHeld', d },
    { t: 'heldToReturned', d },
    { t: 'replaceTask', d },
    { t: 'deleteConversation', d },
    { t: 'retryUpload', d },
  ];
  for (const cpId of copyIds) {
    actions.push({ t: 'toCloud', d, folder: false, conversationId: cpId }, { t: 'cancelToCloud', d, conversationId: cpId });
  }
  for (const cid of extraIds) {
    actions.push(
      { t: 'cancelToCloud', d, conversationId: cid },
      { t: 'sendReturned', d, conversationId: cid },
      { t: 'dropReturned', d, conversationId: cid },
      { t: 'runHere', d, conversationId: cid },
      { t: 'returnOp', d, conversationId: cid },
      { t: 'cancelMove', d, conversationId: cid },
      { t: 'dispatchHeld', d, conversationId: cid },
      { t: 'heldToReturned', d, conversationId: cid },
      { t: 'deleteConversation', d, conversationId: cid },
    );
  }
  return actions;
}

const i15LocalCache = new Map<string, string[]>();
const i15AtRestCache = new Map<string, string[]>();
const i15SettledCache = new Map<string, World>();

function i15CoreKey(w: World): string {
  const s = w.server;
  return `${s.epoch}:${s.up ? 1 : 0}:${s.full ? 1 : 0}:${partHash(s.paired)}:${partHash(s.pairing)}:${partHash(s.conv)}:${partHash(s.spawned)}:${partHash(s.uploads)}:${partHash(s.folder)}:${partHash(s.releasedUploads)}:${partHash(s.revocations)}:${partHash(w.devices.A)}:${partHash(w.devices.B)}:${partHash(w.requests)}:${partHash(w.replies)}:${partHash(w.fromSavedCopy)}`;
}

function settleForI15(w: World): World {
  const key = i15CoreKey(w);
  const hit = i15SettledCache.get(key);
  if (hit !== undefined) return hit;
  const res = settle(w).world;
  if (i15SettledCache.size > 60_000) i15SettledCache.clear();
  i15SettledCache.set(key, res);
  return res;
}

function isNonFinalLocalMessage(
  slot: Pick<Device, 'copy' | 'messages' | 'held'>,
  dev: Device,
  convId: string,
  m: { messageId: string; mark: string },
): boolean {
  if (m.mark === 'sending' || m.mark === 'unknown' || m.mark === 'notRun') return true;
  if (m.mark === 'local') {
    return (
      !slot.copy?.ledger.includes(m.messageId) ||
      dev.ops.some((o) => !o.closed && o.conversationId === convId && o.kind === 'localRun' && o.messageId === m.messageId) ||
      slot.held.some((h) => h.messageId === m.messageId)
    );
  }
  return false;
}

function checkI15Local(w: World): string[] {
  const hasWork = DEVICES.some((d) => {
    const dev = w.devices[d];
    const hasOfflineSlotWork =
      dev.conn !== 'home' &&
      [['this', dev] as const, ...Object.entries(dev.extra)].some(
        ([cid, sl]) =>
          sl.returned.length > 0 ||
          sl.held.length > 0 ||
          queueOps(dev, cid).some((o) => o.copyId === null && o.kind !== 'revoke') ||
          sl.messages.some((m) => isNonFinalLocalMessage(sl, dev, cid, m)),
      );
    return (
      hasOfflineSlotWork ||
      dev.copies.some(
        (cp) => cp.returned.length > 0 || cp.running !== null || dev.ops.some((o) => !o.closed && o.copyId === cp.id && o.kind !== 'revoke'),
      )
    );
  });
  if (!hasWork) return [];
  const cacheKey = i15CoreKey(w);
  const cached = i15LocalCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const problems: string[] = [];
  checkingI15 = true;
  try {
    for (const d of DEVICES) {
      const dev0 = w.devices[d];
      const copyIds = dev0.copies.map((cp) => cp.id);
      const extraIds = extraConversationIds(dev0);
      const baseActions = localCopyUserActions(d, copyIds, extraIds);
      if (dev0.conn !== 'home') {
        const slotIds = ['this', ...extraIds];
        for (const cid of slotIds) {
          const convOpt = cid === 'this' ? {} : { conversationId: cid };
          const getSlot = (st: World) => (cid === 'this' ? st.devices[d] : st.devices[d].extra[cid]);
          const sl0 = getSlot(w);
          if (!sl0) continue;
          for (const r of sl0.returned) {
            let resolved = false;
            let dropping: World | null = w;
            for (let k = 0; k < 12 && dropping !== null; k += 1) {
              dropping = step(dropping, { t: 'dropReturned', d, ...convOpt });
              if (dropping && !(getSlot(dropping)?.returned ?? []).some((x) => x.messageId === r.messageId)) {
                resolved = true;
                break;
              }
            }
            if (!resolved) {
              for (const a1 of baseActions) {
                if (a1.t === 'deleteCopy' || a1.t === 'deleteConversation') continue;
                const s1 = step(w, a1);
                if (s1 && !(getSlot(settleCurrentConn(s1, d))?.returned ?? []).some((x) => x.messageId === r.messageId)) {
                  resolved = true;
                  break;
                }
              }
            }
            if (!resolved) {
              problems.push(`I15: while ${d} is ${dev0.conn}, draft ${r.messageId} (${cid}) has no user action reaching a final state`);
            }
          }
          for (const h of sl0.held) {
            let resolved = false;
            let cur: World = settleCurrentConn(w, d);
            if (!(getSlot(cur)?.held ?? []).some((x) => x.messageId === h.messageId)) {
              resolved = true;
            }
            for (let k = 0; k < 8 && !resolved; k += 1) {
              const disp = step(cur, { t: 'dispatchHeld', d, ...convOpt });
              if (disp) {
                cur = settleCurrentConn(disp, d);
                if (!(getSlot(cur)?.held ?? []).some((x) => x.messageId === h.messageId)) {
                  resolved = true;
                  break;
                }
                continue;
              }
              const ret = step(cur, { t: 'heldToReturned', d, ...convOpt });
              if (ret) {
                const dropped = step(ret, { t: 'dropReturned', d, ...convOpt }) ?? ret;
                cur = settleCurrentConn(dropped, d);
                if (
                  !(getSlot(cur)?.held ?? []).some((x) => x.messageId === h.messageId) &&
                  !(getSlot(cur)?.returned ?? []).some((x) => x.messageId === h.messageId)
                ) {
                  resolved = true;
                  break;
                }
                continue;
              }
              break;
            }
            if (!resolved && (dev0.conn === 'off' || !w.server.up)) {
              const isHeldFinal = (st: World): boolean =>
                !(getSlot(st)?.held ?? []).some((x) => x.messageId === h.messageId) &&
                !(getSlot(st)?.returned ?? []).some((x) => x.messageId === h.messageId);
              const settledHeld = settleForI15(w);
              resolved =
                isHeldFinal(settledHeld) ||
                canReachFinalI15(settledHeld, isHeldFinal, false, d, undefined, 'held', cid) ||
                (dev0.conn === 'off' && canReachFinalI15(w, isHeldFinal, false, d, undefined, 'held', cid));
            }
            if (!resolved) {
              problems.push(`I15: while ${d} is ${dev0.conn}, held input ${h.messageId} (${cid}) has no user action reaching a final state`);
            }
          }
          let baseOffline = settleCurrentConn(w, d);
          for (let k = 0; k < 8; k += 1) {
            const drained = step(baseOffline, { t: 'returnOp', d, ...convOpt });
            if (!drained) break;
            baseOffline = settleCurrentConn(drained, d);
          }
          for (const qo of queueOps(baseOffline.devices[d], cid)) {
            const hasPendingRevoke = baseOffline.devices[d].ops.some((o) => !o.closed && o.kind === 'revoke' && o.targetOp === qo.id);
            if (qo.copyId !== null || qo.kind === 'revoke' || qo.resolved !== null) continue;
            const isOpFinal = (st: World): boolean => {
              const opNow = st.devices[d].ops.find((o) => o.id === qo.id);
              return !opNow || opNow.closed || opNow.resolved !== null;
            };
            let resolved = false;
            for (const a1 of baseActions) {
              if (a1.t === 'deleteCopy') continue;
              if (a1.t === 'deleteConversation' && qo.kind !== 'deleteConversation') continue;
              const s1 = step(baseOffline, a1);
              if (!s1) continue;
              const r1 = settleCurrentConn(s1, d);
              if (isOpFinal(r1)) {
                resolved = true;
                break;
              }
            }
            if (
              !resolved &&
              (dev0.conn === 'off' || !w.server.up) &&
              (hasPendingRevoke ||
                qo.conclusion !== null ||
                qo.kind === 'deleteConversation' ||
                qo.kind === 'stopTask' ||
                qo.kind === 'dropInterrupted' ||
                qo.kind === 'resendInterrupted' ||
                ((qo.asked || qo.published) && (qo.kind !== 'createTask' || hasOpenLocalWork(baseOffline.devices[d]))) ||
                (qo.kind === 'toDevice' && qo.state === 'concluded'))
            ) {
              const settledOp = settleForI15(baseOffline);
              resolved =
                isOpFinal(settledOp) ||
                canReachFinalI15(settledOp, isOpFinal, qo.kind === 'deleteConversation', d, undefined, undefined, cid) ||
                (dev0.conn === 'off' && canReachFinalI15(baseOffline, isOpFinal, qo.kind === 'deleteConversation', d, undefined, undefined, cid));
            }
            if (!resolved) {
              problems.push(`I15: while ${d} is ${dev0.conn}, open op ${qo.id} (${qo.kind}, ${qo.state}) has no user action reaching a final state`);
            }
          }
          const slBase = getSlot(baseOffline);
          for (const m of slBase?.messages ?? []) {
            if (!isNonFinalLocalMessage(slBase!, baseOffline.devices[d], cid, m)) continue;
            let resolved = false;
            const msgActions: Action[] = [
              { t: 'returnInput', d, messageId: m.messageId, ...convOpt },
              ...baseActions,
            ];
            for (const a1 of msgActions) {
              if (a1.t === 'deleteCopy' || a1.t === 'deleteConversation') continue;
              const s1 = step(baseOffline, a1);
              if (!s1) continue;
              const r1 = settleCurrentConn(s1, d);
              const sl1 = getSlot(r1);
              const cur = sl1?.messages.find((x) => x.messageId === m.messageId);
              if (!cur || !isNonFinalLocalMessage(sl1!, r1.devices[d], cid, cur)) {
                resolved = true;
                break;
              }
              if (m.mark === 'sending' || m.mark === 'unknown' || m.mark === 'notRun') {
                // Offline returnOp / runHere resolves the sending/unknown message to a draft or local message in 1 or 2 steps.
                for (const a2 of msgActions) {
                  if (a2.t === 'deleteCopy' || a2.t === 'deleteConversation') continue;
                  const s2 = step(r1, a2);
                  if (!s2) continue;
                  const r2 = settleCurrentConn(s2, d);
                  const sl2 = getSlot(r2);
                  const cur2 = sl2?.messages.find((x) => x.messageId === m.messageId);
                  if (!cur2 || !isNonFinalLocalMessage(sl2!, r2.devices[d], cid, cur2)) {
                    resolved = true;
                    break;
                  }
                }
                if (resolved) break;
              }
            }
            if (!resolved && m.mark === 'local' && (slBase?.held ?? []).some((h) => h.messageId === m.messageId)) {
              let curHeld: World = baseOffline;
              for (let k = 0; k < 8 && !resolved; k += 1) {
                const nextStep = step(curHeld, { t: 'dispatchHeld', d, ...convOpt }) ?? step(curHeld, { t: 'heldToReturned', d, ...convOpt });
                if (!nextStep) break;
                curHeld = settleCurrentConn(nextStep, d);
                const slNow = getSlot(curHeld);
                const curNow = slNow?.messages.find((x) => x.messageId === m.messageId);
                if (!curNow || !isNonFinalLocalMessage(slNow!, curHeld.devices[d], cid, curNow)) {
                  resolved = true;
                  break;
                }
              }
            }
            if (!resolved && (dev0.conn === 'off' || !w.server.up) && (m.mark === 'sending' || m.mark === 'unknown')) {
              const ownerOp = baseOffline.devices[d].ops.find((o) => !o.closed && o.conversationId === cid && o.messageId === m.messageId);
              const hasOwnerRevoke =
                ownerOp !== undefined && baseOffline.devices[d].ops.some((o) => !o.closed && o.kind === 'revoke' && o.targetOp === ownerOp.id);
              if (
                ownerOp &&
                (hasOwnerRevoke ||
                  ownerOp.conclusion !== null ||
                  ownerOp.resolved !== null ||
                  ownerOp.kind === 'resendInterrupted' ||
                  ((ownerOp.asked || ownerOp.published) && (ownerOp.kind !== 'createTask' || hasOpenLocalWork(baseOffline.devices[d]))))
              ) {
                const isMsgFinal = (st: World): boolean => {
                  const slNow = getSlot(st);
                  const cur = slNow?.messages.find((x) => x.messageId === m.messageId);
                  return !cur || !isNonFinalLocalMessage(slNow!, st.devices[d], cid, cur);
                };
                const settledOffline = settleForI15(baseOffline);
                resolved =
                  isMsgFinal(settledOffline) ||
                  canReachFinalI15(settledOffline, isMsgFinal, false, d, undefined, undefined, cid) ||
                  canReachFinalI15(baseOffline, isMsgFinal, false, d, undefined, undefined, cid);
              }
            }
            if (!resolved) {
              problems.push(`I15: while ${d} is ${dev0.conn}, local message ${m.messageId} (${m.mark}) has no user action reaching a final state`);
            }
          }
        }
      }
      const spOps0 = dev0.ops.filter((o) => !o.closed && o.copyId !== null && o.kind !== 'revoke');
      if (!dev0.copies.some((cp) => cp.returned.length > 0 || cp.running !== null) && spOps0.length === 0) {
        continue;
      }
      const baseSaved = settleCurrentConn(w, d);
      if (spOps0.length > 0) {
        for (const so of baseSaved.devices[d].ops.filter((o) => !o.closed && o.copyId !== null && o.kind !== 'revoke')) {
          const isFinal = (st: World): boolean => {
            const opNow = st.devices[d].ops.find((o) => o.id === so.id);
            return !opNow || opNow.closed || opNow.resolved !== null;
          };
          let resolved = false;
          for (const a1 of baseActions) {
            if (a1.t === 'deleteCopy' || a1.t === 'deleteConversation') continue;
            const s1 = step(baseSaved, a1);
            if (!s1) continue;
            const r1 = settleCurrentConn(s1, d);
            if (isFinal(r1)) {
              resolved = true;
              break;
            }
          }
          if (!resolved && (dev0.conn === 'off' || !baseSaved.server.up) && (so.asked || so.published)) {
            const settledSaved = settleForI15(baseSaved);
            resolved =
              isFinal(settledSaved) ||
              (dev0.conn === 'off'
                ? canReachFinalI15(baseSaved, isFinal, false, d, undefined, undefined, so.conversationId)
                : canReachFinalI15(settledSaved, isFinal, false, d, undefined, undefined, so.conversationId));
          }
          if (!resolved) {
            problems.push(`I15: in saved copy ${so.copyId} on ${d}, op ${so.id} (${so.kind}, ${so.state}) has no user action reaching a final state`);
          }
        }
      }
      for (const cp of baseSaved.devices[d].copies) {
        for (const r of cp.returned) {
          const isDraftFinal = (st: World): boolean => {
            const cpNow = st.devices[d].copies.find((c) => c.id === cp.id);
            if (!cpNow) return true;
            return !cpNow.returned.some((x) => x.messageId === r.messageId);
          };
          let resolved = false;
          let dropping: World | null = baseSaved;
          for (let k = 0; k < 12 && dropping !== null; k += 1) {
            dropping = step(dropping, { t: 'dropReturned', d });
            if (dropping && isDraftFinal(dropping)) {
              resolved = true;
              break;
            }
          }
          if (!resolved) {
            for (const a1 of baseActions) {
              if (a1.t === 'deleteCopy' || a1.t === 'deleteConversation') continue;
              const s1 = step(baseSaved, a1);
              if (!s1) continue;
              const r1 = settleCurrentConn(s1, d);
              if (isDraftFinal(r1)) {
                resolved = true;
                break;
              }
              if (a1.t === 'cancelToCloud') {
                let dropping2: World | null = r1;
                for (let k = 0; k < 12 && dropping2 !== null; k += 1) {
                  dropping2 = step(dropping2, { t: 'dropReturned', d });
                  if (dropping2 && isDraftFinal(dropping2)) {
                    resolved = true;
                    break;
                  }
                }
                if (resolved) break;
                const s2 = step(r1, { t: 'sendReturned', d, to: 'local' });
                if (s2 && isDraftFinal(settleCurrentConn(s2, d))) {
                  resolved = true;
                  break;
                }
              }
            }
          }
          if (!resolved) {
            problems.push(`I15: in saved copy ${cp.id} on ${d}, draft ${r.messageId} has no user action reaching a final state`);
          }
        }
      }
    }
  } finally {
    checkingI15 = false;
  }
  if (i15LocalCache.size > 60_000) i15LocalCache.clear();
  i15LocalCache.set(cacheKey, problems);
  return problems;
}

function i15UserActions(w: World, allowWholeConvDelete: boolean, preferDevice?: DeviceId): Action[] {
  const rawList = candidates(w, { maxInFlight: 6, lines: true });
  const preferredDirect: Action[] = [];
  const otherDirect: Action[] = [];
  const preferredSecondary: Action[] = [];
  const otherSecondary: Action[] = [];
  const pushDirect = (a: Action): void => {
    if (preferDevice !== undefined && 'd' in a && a.d === preferDevice) preferredDirect.push(a);
    else otherDirect.push(a);
  };
  const pushSecondary = (a: Action): void => {
    if (preferDevice !== undefined && 'd' in a && a.d === preferDevice) preferredSecondary.push(a);
    else otherSecondary.push(a);
  };
  for (const a of rawList) {
    switch (a.t) {
      case 'dropInterrupted':
      case 'returnInput':
      case 'resendInterrupted':
      case 'dispatchHeld':
      case 'heldToReturned':
      case 'dropReturned':
      case 'sendReturned':
      case 'returnOp':
      case 'cancelToCloud':
      case 'cancelMove':
      case 'chooseFolder':
      case 'runHere':
      case 'replaceTask':
      case 'retryUpload':
        pushDirect(a);
        break;
      case 'stop': {
        const sc = a.conversationId === undefined || a.conversationId === 'this' ? w.server.conv : w.server.spawned[a.conversationId];
        if (sc && sc.run !== null) pushDirect(a);
        break;
      }
      case 'reclaimHere':
      case 'moveBack':
      case 'followUp':
      case 'toCloud':
        pushSecondary(a);
        break;
      case 'deleteConversation':
      case 'deleteCopy':
        if (allowWholeConvDelete) pushSecondary(a);
        break;
      case 'raw': {
        const dev = w.devices[a.d];
        const canSendRaw =
          w.server.up &&
          dev.conn === 'home' &&
          !dev.unpaired &&
          w.server.paired[a.d] &&
          dev.pairing === w.server.pairing[a.d] &&
          dev.epoch === w.server.epoch;
        if (canSendRaw && a.body.kind === 'continue') pushDirect(a);
        break;
      }
      default:
        break;
    }
  }
  return [...preferredDirect, ...otherDirect, ...preferredSecondary, ...otherSecondary];
}

function canReachFinalI15(
  start: World,
  isFinal: (st: World) => boolean,
  allowWholeConvDelete: boolean,
  preferDevice?: DeviceId,
  hints?: Action[],
  localDrain?: 'draft' | 'held',
  convId = 'this',
): boolean {
  const convOpt = convId === 'this' ? {} : { conversationId: convId };
  if (localDrain === 'draft' && preferDevice !== undefined) {
    let cur: World | null = start;
    for (let k = 0; k < 10 && cur !== null; k += 1) {
      cur = step(cur, { t: 'dropReturned', d: preferDevice, ...convOpt });
      if (cur && isFinal(cur)) return true;
    }
    for (const cp of start.devices[preferDevice].copies) {
      const cancelled = step(start, { t: 'cancelToCloud', d: preferDevice, conversationId: cp.id });
      if (!cancelled) continue;
      let cur2: World | null = settleForI15(cancelled);
      if (isFinal(cur2)) return true;
      for (let k = 0; k < 10 && cur2 !== null; k += 1) {
        cur2 = step(cur2, { t: 'dropReturned', d: preferDevice });
        if (cur2 && isFinal(cur2)) return true;
      }
    }
  } else if (localDrain === 'held' && preferDevice !== undefined) {
    let heldCur: World = start;
    for (let k = 0; k < 8; k += 1) {
      const dispatched = step(heldCur, { t: 'dispatchHeld', d: preferDevice, ...convOpt });
      if (dispatched) {
        heldCur = settleForI15(dispatched);
        if (isFinal(heldCur)) return true;
        continue;
      }
      const returned = step(heldCur, { t: 'heldToReturned', d: preferDevice, ...convOpt });
      if (returned) {
        const dropped = step(returned, { t: 'dropReturned', d: preferDevice, ...convOpt }) ?? returned;
        heldCur = settleForI15(dropped);
        if (isFinal(heldCur)) return true;
        continue;
      }
      break;
    }
  }
  if (hints) {
    for (const hAct of hints) {
      const stepped = step(start, hAct);
      if (!stepped) continue;
      const settled = settleForI15(stepped);
      if (isFinal(settled)) return true;
    }
  }
  let baseStart: World = start;
  if (preferDevice !== undefined) {
    let drainCur: World = start;
    let drained = 0;
    for (let k = 0; k < 6; k += 1) {
      const retStep = step(drainCur, { t: 'returnOp', d: preferDevice, ...convOpt });
      if (!retStep) break;
      drainCur = settleForI15(retStep);
      drained += 1;
      if (isFinal(drainCur)) return true;
    }
    if (drained > 0) {
      baseStart = drainCur;
      if (hints) {
        for (const hAct of hints) {
          const stepped = step(drainCur, hAct);
          if (!stepped) continue;
          const settled = settleForI15(stepped);
          if (isFinal(settled)) return true;
        }
      }
    }
  }
  const unblockingKinds = new Set([
    'returnOp',
    'cancelToCloud',
    'cancelMove',
    'chooseFolder',
    'runHere',
    'replaceTask',
    'retryUpload',
    'dropReturned',
    'dispatchHeld',
    'heldToReturned',
    'reclaimHere',
    'moveBack',
  ]);
  const startKey = i15CoreKey(baseStart);
  const visited = new Set<string>([startKey]);
  const unblockedNext: World[] = [];
  const otherNext: World[] = [];
  for (const act of i15UserActions(baseStart, allowWholeConvDelete, preferDevice)) {
    const stepped = step(baseStart, act);
    if (!stepped) continue;
    const settled = settleForI15(stepped);
    if (isFinal(settled)) return true;
    const h = i15CoreKey(settled);
    if (!visited.has(h)) {
      visited.add(h);
      if (unblockingKinds.has(act.t)) unblockedNext.push(settled);
      else if (otherNext.length < 4) otherNext.push(settled);
    }
  }
  const secondLayer = [...unblockedNext, ...otherNext].slice(0, 10);
  for (const cur of secondLayer) {
    for (const act of i15UserActions(cur, allowWholeConvDelete, preferDevice)) {
      const stepped = step(cur, act);
      if (!stepped) continue;
      let settled = settleForI15(stepped);
      if (isFinal(settled)) return true;
      if ((act.t === 'reclaimHere' || act.t === 'moveBack') && preferDevice !== undefined) {
        const disp = step(settled, { t: 'dispatchHeld', d: preferDevice, ...convOpt });
        if (disp) {
          settled = settleForI15(disp);
          if (isFinal(settled)) return true;
          const disp2 = step(settled, { t: 'dispatchHeld', d: preferDevice, ...convOpt });
          if (disp2 && isFinal(settleForI15(disp2))) return true;
        }
      }
    }
  }
  return false;
}

function checkI15AtRest(w: World): string[] {
  const problems: string[] = [];
  const s = w.server;
  const c = s.conv;
  const items: Array<{
    desc: string;
    allowWholeDelete: boolean;
    preferDevice?: DeviceId;
    hints?: Action[];
    localDrain?: 'draft' | 'held';
    convId?: string;
    isFinal: (st: World) => boolean;
  }> = [];

  const isPairedActive = (d: DeviceId): boolean =>
    s.paired[d] && !w.devices[d].unpaired && w.devices[d].pairing === s.pairing[d];

  const allCloudConvs: Array<[string, Conversation]> = [['this', c], ...Object.entries(s.spawned)];
  for (const [convId, conv] of allCloudConvs) {
    const convOpt = convId === 'this' ? {} : { conversationId: convId };
    const cloudShown =
      conv.writer.at !== 'none' &&
      conv.writer.at !== 'deleted' &&
      DEVICES.some((d) => {
        const dev = w.devices[d];
        if (!isPairedActive(d)) return false;
        const slot = convId === 'this' ? dev : dev.extra[convId];
        return !(slot?.knownDeleted ?? false) && (Boolean(slot?.copy?.linked) || queueOps(dev, convId).length > 0 || convId !== 'this');
      });
    if (!cloudShown) continue;
    for (const inp of conv.inputs) {
      if (inp.hidden || inp.state === 'done' || inp.state === 'withdrawn' || (inp.state === 'handed' && inp.received)) continue;
      const pref =
        (inp.holder === 'A' || inp.holder === 'B') && isPairedActive(inp.holder)
          ? inp.holder
          : (inp.sender === 'A' || inp.sender === 'B') && isPairedActive(inp.sender)
            ? inp.sender
            : DEVICES.find((d) => isPairedActive(d));
      const hints: Action[] = [];
      if (pref !== undefined) {
        const contCount = conv.requests.filter((r) => r.device === pref && r.kind === 'continue').length;
        if (inp.state === 'interrupted') {
          hints.push(
            { t: 'dropInterrupted', d: pref, messageId: inp.messageId, ...convOpt },
            { t: 'resendInterrupted', d: pref, messageId: inp.messageId, ...convOpt },
            { t: 'returnInput', d: pref, messageId: inp.messageId, ...convOpt },
          );
        } else {
          hints.push(
            { t: 'returnInput', d: pref, messageId: inp.messageId, ...convOpt },
            { t: 'raw', d: pref, body: { kind: 'continue', requestId: `${pref}continue${contCount}`, ...convOpt } },
          );
        }
      }
      if (conv.move && conv.move.device !== 'Z' && isPairedActive(conv.move.device)) {
        hints.push({ t: 'chooseFolder', d: conv.move.device }, { t: 'cancelMove', d: conv.move.device, ...convOpt });
      }
      items.push({
        desc: convId === 'this' ? `server input ${inp.messageId} (${inp.state})` : `server input ${inp.messageId} (${inp.state}) in conversation ${convId}`,
        allowWholeDelete: false,
        preferDevice: pref,
        hints,
        convId,
        isFinal: (st) => {
          const targetConv = convId === 'this' ? st.server.conv : st.server.spawned[convId];
          const cur = targetConv?.inputs.find((x) => x.messageId === inp.messageId);
          return !cur || cur.state === 'done' || cur.state === 'withdrawn' || (cur.state === 'handed' && cur.received);
        },
      });
    }
  }

  for (const d of DEVICES) {
    const dev = w.devices[d];
    for (const o of allQueueOps(dev)) {
      const oConv = o.conversationId === 'this' ? c : (s.spawned[o.conversationId] ?? emptyConversation());
      const convOpt = o.conversationId === 'this' || o.copyId !== null ? {} : { conversationId: o.conversationId };
      const hints: Action[] = [];
      if (o.state === 'blocked') hints.push({ t: 'retryUpload', d });
      if (o.state === 'needsFolder') hints.push({ t: 'chooseFolder', d }, { t: 'cancelMove', d, ...convOpt });
      if (o.kind === 'followUp') {
        const contCount = oConv.requests.filter((r) => r.device === d && r.kind === 'continue').length;
        hints.push(
          { t: 'returnOp', d, ...convOpt },
          { t: 'raw', d, body: { kind: 'continue', requestId: `${d}continue${contCount}`, ...convOpt } },
        );
      }
      if (o.kind === 'toCloud') hints.push({ t: 'cancelToCloud', d, ...(o.conversationId !== 'this' ? { conversationId: o.conversationId } : {}) });
      if (o.kind === 'toDevice') hints.push({ t: 'chooseFolder', d }, { t: 'cancelMove', d, ...convOpt });
      if (o.kind === 'createTask') hints.push({ t: 'runHere', d });
      if (oConv.move && oConv.move.device !== 'Z' && isPairedActive(oConv.move.device)) {
        hints.push({ t: 'chooseFolder', d: oConv.move.device }, { t: 'cancelMove', d: oConv.move.device, ...convOpt });
      }
      items.push({
        desc: `open op ${o.id} (${o.kind}, ${o.state}) on ${d}`,
        allowWholeDelete: o.kind === 'deleteConversation',
        preferDevice: d,
        hints,
        convId: o.copyId !== null ? 'this' : o.conversationId,
        isFinal: (st) => Boolean(st.devices[d].ops.find((x) => x.id === o.id)?.closed),
      });
    }
    const slotIds = ['this', ...Object.keys(dev.extra).sort()];
    for (const cid of slotIds) {
      const convOpt = cid === 'this' ? {} : { conversationId: cid };
      const getSlot = (st: World) => (cid === 'this' ? st.devices[d] : st.devices[d].extra[cid]);
      const getSrvConv = (st: World) => (cid === 'this' ? st.server.conv : st.server.spawned[cid]);
      const sl = getSlot(w);
      if (!sl) continue;
      for (const h of sl.held) {
        items.push({
          desc: `held input ${h.messageId} on ${d}`,
          allowWholeDelete: false,
          preferDevice: d,
          localDrain: 'held',
          convId: cid,
          isFinal: (st) => {
            const curSl = getSlot(st);
            return (
              !(curSl?.held ?? []).some((x) => x.messageId === h.messageId) &&
              !(curSl?.returned ?? []).some((x) => x.messageId === h.messageId) &&
              (Boolean(curSl?.copy?.ledger.includes(h.messageId)) ||
                Boolean(getSrvConv(st)?.ledger.includes(h.messageId)) ||
                st.devices[d].gone.includes(h.messageId))
            );
          },
        });
      }
      for (const r of sl.returned) {
        items.push({
          desc: `returned draft ${r.messageId} on ${d}`,
          allowWholeDelete: false,
          preferDevice: d,
          localDrain: 'draft',
          convId: cid,
          isFinal: (st) => !(getSlot(st)?.returned ?? []).some((x) => x.messageId === r.messageId),
        });
      }
      for (const m of sl.messages) {
        if (!isNonFinalLocalMessage(sl, dev, cid, m)) continue;
        items.push({
          desc: `local message ${m.messageId} (${m.mark}) on ${d}`,
          allowWholeDelete: false,
          preferDevice: d,
          convId: cid,
          hints: [
            { t: 'runHere', d, ...convOpt },
            { t: 'returnOp', d, ...convOpt },
            { t: 'returnInput', d, messageId: m.messageId, ...convOpt },
          ],
          isFinal: (st) => {
            const curSl = getSlot(st);
            const cur = curSl?.messages.find((x) => x.messageId === m.messageId);
            return !cur || !isNonFinalLocalMessage(curSl!, st.devices[d], cid, cur);
          },
        });
      }
    }
    for (const cp of dev.copies) {
      for (const r of cp.returned) {
        items.push({
          desc: `saved-copy draft ${r.messageId} in ${cp.id} on ${d}`,
          allowWholeDelete: false,
          preferDevice: d,
          localDrain: 'draft',
          isFinal: (st) => !st.devices[d].copies.find((x) => x.id === cp.id)?.returned.some((x) => x.messageId === r.messageId),
        });
      }
    }
  }

  if (items.length === 0) return problems;
  const rootKey = i15CoreKey(w);
  const cached = i15AtRestCache.get(rootKey);
  if (cached !== undefined) return cached;
  checkingI15 = true;
  try {
    for (const item of items) {
      if (!canReachFinalI15(w, item.isFinal, item.allowWholeDelete, item.preferDevice, item.hints, item.localDrain, item.convId)) {
        problems.push(`I15: ${item.desc} has no user action reaching a final state`);
      }
    }
  } finally {
    checkingI15 = false;
  }
  if (i15AtRestCache.size > 60_000) i15AtRestCache.clear();
  i15AtRestCache.set(rootKey, problems);
  return problems;
}

/** A message in the conversation of the computer that was sent after the given input, or null. */
function laterRan(w: World, d: DeviceId, messageId: string, convId = 'this'): string | null {
  const srvConv = convId === 'this' ? w.server.conv : (w.server.spawned[convId] ?? emptyConversation());
  const inputs = srvConv.inputs;
  const position = inputs.find((i) => i.messageId === messageId)?.position;
  if (position === undefined) return null;
  const slotCopy = convId === 'this' ? w.devices[d].copy : (w.devices[d].extra[convId]?.copy ?? null);
  return slotCopy?.ledger.find((m) => (inputs.find((i) => i.messageId === m)?.position ?? -1) > position) ?? null;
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
  const wasInside = insideSettle;
  insideSettle = true;
  try {
    return settleInner(start, memo);
  } finally {
    insideSettle = wasInside;
  }
}

function slotListAlreadyCurrent(dev: Device, convId: string, sc: Conversation): boolean {
  const sl = convId === 'this' ? dev : dev.extra[convId];
  if (!sl) return sc.writer.at === 'none';
  return (
    sl.listed !== null &&
    sl.listed.exists === (sc.writer.at !== 'none') &&
    sl.listed.now.seq === sc.seq &&
    sl.listed.now.contentRevision === sc.contentRevision &&
    sl.listed.now.locationRevision === sc.locationRevision &&
    sl.listed.now.paused === sc.paused &&
    sl.listed.now.deleted === (sc.writer.at === 'deleted') &&
    queueOps(dev, convId).length === 0 &&
    (sl.copy === null || !sl.copy.linked || copyCurrent(dev, convId))
  );
}

function settleInner(start: World, memo?: Map<number, string[]>): { world: World; problems: string[] } {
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
    for (const type of ['restoreWrite', 'restoreCommit', 'writeFile', 'writeCommit', 'takeSlot', 'grant', 'writeBegin', 'writeFile', 'writeCommit', 'runEnd', 'goalNext', 'moveReady'] as const) {
      go({ t: 'event', event: { type } });
    }
    for (const d of DEVICES) {
      const devBeforeSync = w.devices[d];
      const extraAll = new Set<string>([...Object.keys(w.server.spawned), ...Object.keys(devBeforeSync.extra)]);
      const listAlreadyCurrent =
        devBeforeSync.conn === 'home' &&
        !devBeforeSync.unpaired &&
        w.server.paired[d] &&
        devBeforeSync.pairing === w.server.pairing[d] &&
        slotListAlreadyCurrent(devBeforeSync, 'this', w.server.conv) &&
        [...extraAll].every((cid) => slotListAlreadyCurrent(devBeforeSync, cid, w.server.spawned[cid] ?? emptyConversation()));
      if (!listAlreadyCurrent) {
        go({ t: 'list', d });
        flush();
      }
      const syncConvIds = ['this', ...extraConversationIds(w.devices[d])];
      for (const convId of syncConvIds) {
        const convOpt = convId === 'this' ? {} : { conversationId: convId };
        for (let i = 0; i < 3; i += 1) {
          if (!wantsRead(w.devices[d], convId) && acknowledgement(w.devices[d], convId) === null) break;
          go({ t: 'read', d, ...convOpt });
          flush();
        }
        go({ t: 'mirror', d, ...convOpt });
        flush();
      }
      for (const t of ['drive', 'driveUpload'] as const) {
        go({ t, d });
        flush();
      }
      // A run here starts and ends only with a run record or a message being dispatched.
      const dev = w.devices[d];
      if (
        [dev, ...Object.values(dev.extra)].some((sl) => sl.held.some((h) => h.state === 'dispatching')) ||
        dev.ops.some((o) => !o.closed && o.kind === 'localRun') ||
        dev.copies.some((cp) => cp.running !== null)
      ) {
        go({ t: 'localStart', d });
        go({ t: 'localFinish', d });
      }
      for (const convId of ['this', ...Object.keys(w.devices[d].extra).sort()]) {
        const convOpt = convId === 'this' ? {} : { conversationId: convId };
        const sl = convId === 'this' ? w.devices[d] : w.devices[d].extra[convId];
        const next = sl?.held.find((h) => h.state === 'held');
        if (next?.auto) {
          const later = laterRan(w, d, next.messageId, convId);
          if (later !== null && problems.length === 0) problems.push(`I7: ${d} runs ${next.messageId} by itself after ${later}, sent after it, ran`);
          const wk = `${convId}:${next.messageId}`;
          const waits = w.waitHeld.includes(wk) || w.waitPaused.includes(wk);
          if (waits && problems.length === 0 && step(w, { t: 'dispatchHeld', d, ...convOpt }) !== null) {
            problems.push(`I7: ${d} runs ${next.messageId} by itself while it waits for the user`);
          }
          go({ t: 'dispatchHeld', d, ...convOpt });
        }
      }
    }
    after = stateHash(w);
    quiet = after === before;
    if (quiet) {
      const readyConvEntry = ([['this', w.server.conv], ...Object.entries(w.server.spawned)] as Array<[string, Conversation]>).find(
        ([, conv]) => conv.move?.stage === 'ready',
      );
      if (readyConvEntry) {
        const [cid, rConv] = readyConvEntry;
        const mv = rConv.move!;
        const moverDriving =
          mv.device !== 'Z' &&
          w.server.paired[mv.device] &&
          !w.devices[mv.device].unpaired &&
          w.devices[mv.device].pairing === w.server.pairing[mv.device] &&
          w.devices[mv.device].ops.some((o) => !o.closed && o.conversationId === cid && o.kind === 'toDevice' && o.requestId === mv.requestId);
        if (!moverDriving) {
          go({ t: 'event', event: { type: 'advance', by: DAY } });
          after = stateHash(w);
          quiet = after === before;
        }
      }
    }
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
  return dev.ops.some((o) => !o.closed && o.beginRequestId !== null && !o.uploaded && (o.kind === 'createTask' || o.kind === 'followUp' || o.kind === 'toCloud'));
}

/** Every action worth trying in a state. An action that is not available there is dropped by `step`. */
export function candidates(w: World, options: ExploreOptions): Action[] {
  const list: Action[] = [];
  const s = w.server;
  const c = s.conv;
  const room = w.requests.length + w.replies.length < options.maxInFlight;
  for (const d of DEVICES) {
    const dev = w.devices[d];
    const hasOpen = dev.ops.some((o) => !o.closed);
    const hasLocalWork =
      [dev, ...Object.values(dev.extra)].some((sl) => sl.held.some((h) => h.state === 'dispatching')) ||
      dev.ops.some((o) => !o.closed && o.kind === 'localRun') ||
      dev.copies.some((cp) => cp.running !== null);
    if (
      !dev.ops.some((o) => !o.closed && o.conversationId === 'this') &&
      dev.messages.length === 0 &&
      (dev.copy === null || (dev.copy.linked && !dev.copy.writable && !copyCurrent(dev)))
    ) {
      list.push({ t: 'create', d }, { t: 'create', d, attach: true });
    }
    if (hasOpen) {
      for (const t of ['runHere', 'returnOp', 'replaceTask', 'cancelToCloud', 'cancelMove', 'loseFolder'] as const) list.push({ t, d });
      if (dev.ops.some((o) => !o.closed && o.state === 'blocked')) list.push({ t: 'retryUpload', d });
      if (dev.ops.some((o) => !o.closed && o.kind === 'backupSaved' && o.state === 'saving')) list.push({ t: 'backupWritten', d });
    } else if (dev.messages.some((m) => m.mark === 'notRun')) {
      list.push({ t: 'runHere', d });
    }
    if (dev.copy !== null || hasOpen) {
      list.push({ t: 'deleteConversation', d });
    }
    if (dev.copy !== null) {
      list.push({ t: 'moveBack', d }, { t: 'stop', d }, { t: 'saveBackup', d });
      list.push({ t: 'followUp', d, attach: false }, { t: 'followUp', d, attach: true }, { t: 'followUp', d, attach: false, large: true });
      const last = dev.copy.ledger.at(-1);
      if (last !== undefined) list.push({ t: 'rerun', d, fromMessageId: last, attach: false }, { t: 'rerun', d, fromMessageId: last, attach: false, same: true }, { t: 'rerun', d, fromMessageId: last, attach: false, restore: true });
      if (dev.copy.writable && !dev.copy.detached) {
        list.push({ t: 'toCloud', d, folder: false }, { t: 'toCloud', d, folder: true });
      }
    }
    if (dev.folderMissing) list.push({ t: 'chooseFolder', d });
    if (dev.held.length > 0) list.push({ t: 'heldToReturned', d }, { t: 'dispatchHeld', d });
    if (dev.returned.length > 0 || dev.copies.some((cp) => cp.returned.length > 0)) {
      list.push({ t: 'sendReturned', d }, { t: 'dropReturned', d });
      if (dev.returned.length > 0 && dev.copies.some((cp) => cp.returned.length > 0)) {
        list.push({ t: 'sendReturned', d, to: 'local' });
      }
    }
    if (options.lines && dev.conn === 'home') {
      for (const cp of dev.copies) {
        if (cp.running === null && !dev.ops.some((o) => !o.closed && (o.copyId === cp.id || o.conversationId === cp.id))) {
          list.push({ t: 'toCloud', d, folder: false, conversationId: cp.id });
        }
      }
    }
    if (hasLocalWork) list.push({ t: 'localStart', d }, { t: 'localClose', d }, { t: 'localFinish', d });
    list.push({ t: 'quit', d });
    for (const i of dev.copy?.inputs ?? []) {
      if (i.mine || i.state === 'interrupted') list.push({ t: 'returnInput', d, messageId: i.messageId });
      if (i.state === 'interrupted') {
        list.push({ t: 'resendInterrupted', d, messageId: i.messageId }, { t: 'dropInterrupted', d, messageId: i.messageId });
      }
    }
    for (const m of dev.messages) {
      if (!dev.copy?.linked && m.mark === 'notRun') list.push({ t: 'returnInput', d, messageId: m.messageId });
      if (m.attachments) list.push({ t: 'moveOriginal', d, messageId: m.messageId });
    }
    if (room) for (const t of ['drive', 'driveUpload', 'list', 'read', 'mirror', 'reclaimHere'] as const) list.push({ t, d });
    for (const cid of extraConversationIds(dev)) {
      const sl = dev.extra[cid];
      const hasSlotOpen = dev.ops.some((o) => !o.closed && o.conversationId === cid);
      if (hasSlotOpen) {
        for (const t of ['runHere', 'returnOp', 'cancelToCloud', 'cancelMove'] as const) {
          list.push({ t, d, conversationId: cid });
        }
      } else if (sl?.messages.some((m) => m.mark === 'notRun')) {
        list.push({ t: 'runHere', d, conversationId: cid });
      }
      if (sl?.copy !== null || hasSlotOpen) {
        list.push({ t: 'deleteConversation', d, conversationId: cid });
      }
      if (sl?.copy !== null && sl?.copy !== undefined) {
        list.push({ t: 'moveBack', d, conversationId: cid }, { t: 'stop', d, conversationId: cid });
        list.push({ t: 'followUp', d, attach: false, conversationId: cid });
        if (sl.copy.writable && !sl.copy.detached) {
          list.push({ t: 'toCloud', d, folder: false, conversationId: cid });
        }
      }
      if ((sl?.held.length ?? 0) > 0) {
        list.push({ t: 'heldToReturned', d, conversationId: cid }, { t: 'dispatchHeld', d, conversationId: cid });
      }
      if ((sl?.returned.length ?? 0) > 0) {
        list.push({ t: 'sendReturned', d, conversationId: cid }, { t: 'dropReturned', d, conversationId: cid });
      }
      for (const i of sl?.copy?.inputs ?? []) {
        if (i.mine || i.state === 'interrupted') list.push({ t: 'returnInput', d, messageId: i.messageId, conversationId: cid });
        if (i.state === 'interrupted') {
          list.push(
            { t: 'resendInterrupted', d, messageId: i.messageId, conversationId: cid },
            { t: 'dropInterrupted', d, messageId: i.messageId, conversationId: cid },
          );
        }
      }
      for (const m of sl?.messages ?? []) {
        if (!sl?.copy?.linked && m.mark === 'notRun') list.push({ t: 'returnInput', d, messageId: m.messageId, conversationId: cid });
        if (m.attachments) list.push({ t: 'moveOriginal', d, messageId: m.messageId });
      }
      if (room) {
        for (const t of ['read', 'mirror', 'reclaimHere'] as const) list.push({ t, d, conversationId: cid });
      }
      const sc = s.spawned[cid];
      if (sc && sc.writer.at === 'cloud' && s.up) {
        const count = (kind: string): number => sc.requests.filter((r) => r.device === d && r.kind === kind).length;
        const seqTag = w.changeSeq > 0 ? `${w.changeSeq}_` : '';
        list.push({ t: 'raw', d, body: { kind: 'pause', conversationId: cid, requestId: `${d}pause${cid}${seqTag}${count('pause')}` } });
        list.push({ t: 'raw', d, body: { kind: 'continue', conversationId: cid, requestId: `${d}continue${cid}${seqTag}${count('continue')}` } });
        if (sc.goal === 'none') {
          list.push({
            t: 'raw',
            d,
            body: {
              kind: 'goalSet',
              conversationId: cid,
              requestId: `${d}goal${cid}${seqTag}${count('goalSet')}`,
              messageId: `${d}G${cid}${seqTag}${count('goalSet')}`,
            },
          });
        }
      }
    }
    list.push({ t: 'connect', d, to: 'off' }, { t: 'connect', d, to: 'home' });
    if (c.writer.at === 'cloud' && s.up) {
      const count = (kind: string): number => c.requests.filter((r) => r.device === d && r.kind === kind).length;
      const seqTag = w.changeSeq > 0 ? `${w.changeSeq}_` : '';
      list.push({ t: 'raw', d, body: { kind: 'pause', requestId: `${d}pause${seqTag}${count('pause')}` } });
      list.push({ t: 'raw', d, body: { kind: 'continue', requestId: `${d}continue${seqTag}${count('continue')}` } });
      if (c.goal === 'none') {
        list.push({
          t: 'raw',
          d,
          body: { kind: 'goalSet', requestId: `${d}goal${seqTag}${count('goalSet')}`, messageId: `${d}G${seqTag}${count('goalSet')}` },
        });
      }
    }
    // Another conversation takes a share of the computer's uploads while a record of this one wants one.
    if (wantsUpload(dev)) list.push({ t: 'event', event: { type: 'otherPut', device: d } });
    if (dev.copies.length > 0) list.push({ t: 'deleteCopy', d });
    if (options.lines) {
      list.push({ t: 'connect', d, to: 'away' });
      list.push({ t: 'event', event: { type: 'removeDevice', device: d } }, { t: 'event', event: { type: 'pair', device: d } });
    }
  }
  w.requests.forEach((_, n) => list.push({ t: 'serve', n }, { t: 'loseRequest', n }));
  w.replies.forEach((_, n) => list.push({ t: 'reply', n }, { t: 'replyQuit', n }, { t: 'loseReply', n }));
  if (room) w.history.forEach((_, n) => list.push({ t: 'replay', n }));
  for (const type of ['takeSlot', 'prepFail', 'prepAbort', 'grant', 'writeBegin', 'writeFile', 'writeCommit', 'crash', 'restoreWrite', 'restoreCommit', 'runEnd', 'goalNext', 'moveReady', 'moveFail', 'otherDone', 'free'] as const) {
    list.push({ t: 'event', event: { type } });
  }
  // The server runs out of space while a computer is about to upload.
  if (DEVICES.some((d) => wantsUpload(w.devices[d]))) list.push({ t: 'event', event: { type: 'fill' } });
  const allConvs = [c, ...Object.values(s.spawned)];
  const busy = allConvs.some((x) => x.run !== null || x.writing !== null || x.move !== null || x.restoring !== null);
  if (busy && s.up) list.push({ t: 'event', event: { type: 'down' } });
  if (busy || !s.up) list.push({ t: 'event', event: { type: 'restart' } });
  if (allConvs.some((x) => x.move?.stage === 'ready') && s.clock < DAY + HOUR) list.push({ t: 'event', event: { type: 'advance', by: DAY + HOUR } });
  if (s.uploads.some((u) => !u.used) && s.clock < WEEK) list.push({ t: 'event', event: { type: 'advance', by: WEEK } });
  if (options.lines) {
    // A backup is taken again once any conversation has changed; a restore may follow a restore, and be undone.
    if (s.backup === null || partHash(s.backup.conv) !== partHash(c) || partHash(s.backup.spawned) !== partHash(s.spawned)) {
      list.push({ t: 'event', event: { type: 'backup' } });
    }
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
  // When `collectReached` is enabled, the hashes of every state checked by this search or shard.
  reached?: Set<number>;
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
 * With `shard`, states before `splitAt` (default 1: the start states themselves) are checked by shard 0, while
 * every valid successor at depth `splitAt` receives a global 0-based `branch` number in start and candidate order
 * and belongs solely to `branch % count === index`, which expands it to `depth` and checks every state it reaches.
 */
export function explore(
  starts: World[],
  depth: number,
  options: ExploreOptions & {
    settleDepth: number;
    maxFailures?: number;
    shard?: { index: number; count: number; splitAt?: number };
    collectReached?: boolean;
  },
): Exploration {
  const seen = new Set<number>();
  // What bringing each state to rest found, by the state a round of it started in.
  const rests = new Map<number, string[]>();
  const failures: Failure[] = [];
  const kinds = new Set<string>();
  const limit = options.maxFailures ?? 5;
  const shard = options.shard;
  const splitAt = shard ? (shard.splitAt ?? 1) : 0;
  const reached = options.collectReached ? new Set<number>() : undefined;
  let checked = 0;
  let transitions = 0;
  let frontier: Array<{ world: World; start: number; path: Action[] } | null> = [];
  const inspect = (world: World, h: number, start: number, path: Action[]): boolean => {
    checked += 1;
    reached?.add(h);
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
      if (!atRest) return false;
    }
    return true;
  };
  starts.forEach((world, start) => {
    const h = stateHash(world);
    if (seen.has(h)) return;
    seen.add(h);
    const checkHere = !shard || shard.index === 0;
    const ok = checkHere ? inspect(world, h, start, []) : check(world).length === 0;
    if (ok && depth > 0) frontier.push({ world, start, path: [] });
  });
  for (let level = 0; level < depth && (level + 1 <= splitAt || kinds.size < limit); level += 1) {
    const current = frontier;
    frontier = [];
    const nextDepth = level + 1;
    const last = nextDepth === depth;
    let branch = 0;
    for (let i = 0; i < current.length && (nextDepth <= splitAt || kinds.size < limit); i += 1) {
      // Each state is let go once its successors are made.
      const entry = current[i]!;
      current[i] = null;
      const { world, start, path } = entry;
      for (const action of candidates(world, options)) {
        const next = step(world, action);
        if (!next) continue;
        transitions += 1;
        const h = stateHash(next);
        if (seen.has(h)) continue;
        seen.add(h);
        if (shard && nextDepth === splitAt) {
          const b = branch;
          branch += 1;
          if (b % shard.count !== shard.index) continue;
        }
        const nextPath = [...path, action];
        const checkHere = !shard || nextDepth >= splitAt || shard.index === 0;
        const ok = checkHere ? inspect(next, h, start, nextPath) : check(next).length === 0;
        if (ok && !last) frontier.push({ world: next, start, path: nextPath });
      }
    }
  }
  return { states: seen.size, checked, transitions, failures, ...(reached ? { reached } : {}) };
}
