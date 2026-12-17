import {
  acknowledgement,
  act,
  copyCurrent,
  detach,
  drive,
  driveUpload,
  emptyDevice,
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
  otherShownMessages,
  queueOps,
  saveConclusion,
  shownMessages,
  spawnedOps,
  takeFiles,
  takeReclaimed,
  tookKey,
  wantsRead,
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
    violations: [],
    lastAnswer: null,
    attached: [],
    everInLedger: [],
    history: [],
    truths: { A: null, B: null },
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
function compareTruth(dev: Device, truth: Truth | null, what: string): string[] {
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
  if (copy.goal !== truth.goal) problems.push(`I9: the ${what} ${dev.id} installed shows the goal as ${copy.goal} and the server had ${truth.goal}`);
  for (const g of truth.given) {
    if (!dev.took.includes(tookKey(g.handoff, g.messageId))) problems.push(`I9: ${g.messageId} was handed to ${dev.id} and the ${what} did not give it`);
  }
  return problems;
}

/** Checks what one answer of the server has to keep, and records what later answers are compared with. */
function audit(w: World, before: Server, device: DeviceId, opId: string, request: Request, answer: Answer): World {
  const after = w.server;
  const violations = [...w.violations];
  let stable = w.stable;
  let truths = w.truths;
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
    for (const m of request.messageIds) {
      const hadUpload = before.uploads.some((u) => u.conversation === 'this' && (u.refs.includes(m) || u.messageId === m));
      const hasUpload = after.uploads.some((u) => u.conversation === 'this' && (u.refs.includes(m) || u.messageId === m));
      const storedInCopies = dev.copies.some(
        (cp) =>
          cp.ledger.includes(m) ||
          cp.returned.some((r) => r.messageId === m && r.attachmentsComplete) ||
          (cp.running?.messageId === m && cp.running.attachments),
      );
      const waitingForFiles =
        dev.returned.some((r) => r.messageId === m && r.attachments && !r.attachmentsComplete) ||
        dev.copies.some((cp) => cp.returned.some((r) => r.messageId === m && r.attachments && !r.attachmentsComplete));
      const stored =
        dev.held.some((h) => h.messageId === m && h.files) ||
        dev.returned.some((r) => r.messageId === m && r.attachmentsComplete) ||
        Boolean(dev.copy?.ledger.includes(m)) ||
        storedInCopies ||
        (dev.execs[m] ?? 0) > 0 ||
        dev.ops.some((o) => !o.closed && (o.pkg?.rows ?? []).some((r) => r.messageId === m && r.files)) ||
        (dev.gone.includes(m) && !waitingForFiles);
      if (hadUpload && !hasUpload && !stored) {
        violations.push(`I13: server attachments of ${m} were deleted before ${device} stored them`);
      }
    }
  }
  let fromSavedCopy = w.fromSavedCopy;
  const worldAfter = { ...w, server: after };
  if (
    convId !== 'this' &&
    answer.type === 'ok' &&
    !answer.replayed &&
    answer.outcome.result === 'accepted' &&
    request.kind === 'revokeInput' &&
    (answer.outcome.revoke === 'withdrawn' || answer.outcome.revoke === 'neverReceived' || answer.outcome.conversation === 'removed')
  ) {
    const revOp = w.devices[device].ops.find((o) => o.requestId === request.requestId);
    if (revOp?.then === 'dropLocal' || revOp?.resolved === 'deletedCopy' || w.devices[device].gone.includes(request.messageId)) {
      for (const id of ancestorIdsOf(w.fromSavedCopy, request.messageId)) {
        preChange = mapPreChange(preChange, (item) =>
          !item.deletedByUser && item.messageId === id && !keptInCopyOrSpawned(worldAfter, item)
            ? { ...item, deletedByUser: true }
            : item,
        );
      }
    }
  }
  if (convId === 'this' && answer.type === 'ok' && !answer.replayed && answer.outcome.result === 'accepted') {
    if (request.kind === 'toCloud' && after.conv.inputs.some((i) => i.state === 'handed' && i.holder === device && !i.received)) {
      violations.push(`I2: ${device} handed the conversation to the cloud while leaving unacknowledged handed inputs on the server`);
    }
    const markServerGuards = (match: (g: LineGuard) => boolean): void => {
      lineGuards = mapGuards(lineGuards, (g) => (g.serverEpoch === after.epoch && !g.acted && match(g) ? { ...g, acted: true } : g));
    };
    const beforeCloudLedger = committedLedgerOf(before.conv);
    const wasInDeletedCloudConv = (messageId: string): boolean =>
      beforeCloudLedger.includes(messageId) ||
      before.conv.inputs.some((i) => i.messageId === messageId && i.state !== 'withdrawn');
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
    if (request.kind === 'send' || request.kind === 'goalSet') {
      if (!after.conv.paused || request.kind === 'goalSet') {
        markServerGuards((g) => g.kind === 'serverGoal');
      }
    } else if (request.kind === 'resendInterrupted') {
      markServerGuards(
        (g) => (!after.conv.paused && g.kind === 'serverGoal') || (g.kind === 'serverInput' && g.messageId === request.targetMessageId),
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
        preChange = mapPreChange(preChange, (item) =>
          !item.deletedByUser && item.messageId === request.messageId && !keptInCopyOrSpawned(w, item)
            ? { ...item, deletedByUser: true }
            : item,
        );
      }
    } else if (request.kind === 'continue') {
      markServerGuards((g) => {
        if (g.kind === 'serverGoal') return true;
        if (g.kind !== 'serverInput' || g.holderDevice !== null) return false;
        const inp = before.conv.inputs.find((i) => i.messageId === g.messageId);
        return inp !== undefined && ((inp.state === 'unstarted' && inp.waits) || inp.state === 'started');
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
        if (g.kind === 'serverInput' && g.serverEpoch === after.epoch && !g.acted && g.holderDevice === device) {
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
      (request.kind === 'reclaim' && answer.outcome.place === 'taken' && opId === 'user:reclaim') ||
      (request.kind === 'moveBackComplete' && answer.outcome.move === 'completed')
    ) {
      const newlyHanded = after.conv.inputs.filter((i) => i.state === 'handed' && i.holder === device && !i.received);
      for (const i of newlyHanded) {
        if (w.devices[device].gone.includes(i.messageId) && w.devices[device].consumedDrafts.includes(i.messageId)) {
          preChange = mapPreChange(preChange, (item) =>
            !item.deletedByUser && item.messageId === i.messageId && !keptInCopyOrSpawned(w, item)
              ? { ...item, deletedByUser: true }
              : item,
          );
        }
        const guarded = lineGuards.some((g) => g.kind === 'serverInput' && g.serverEpoch === after.epoch && !g.acted && g.messageId === i.messageId);
        if (!guarded) continue;
        const baseExecs = w.totalExecs[device][i.messageId] ?? 0;
        lineGuards = mapGuards(lineGuards, (g) =>
          g.kind === 'serverInput' && g.serverEpoch === after.epoch && !g.acted && g.messageId === i.messageId
            ? { ...g, holderDevice: device, execsAtChange: baseExecs }
            : g,
        );
        lineGuards = upsertGuard(lineGuards, {
          id: `desktopConsent:${device}:handoff:${after.epoch}:${after.conv.locationRevision}:${i.messageId}`,
          kind: 'desktopConsent',
          atDevice: device,
          holderDevice: device,
          changeAt: w.changeSeq,
          serverEpoch: after.epoch,
          locationRevision: after.conv.locationRevision,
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
        before.conv.goal === 'set' &&
        lineGuards.some((g) => g.kind === 'serverGoal' && g.serverEpoch === after.epoch && !g.acted)
      ) {
        lineGuards = upsertGuard(lineGuards, {
          id: `desktopWritableGoal:${device}:${after.epoch}:${after.conv.locationRevision}`,
          kind: 'desktopWritableGoal',
          atDevice: device,
          holderDevice: device,
          changeAt: w.changeSeq,
          serverEpoch: after.epoch,
          locationRevision: after.conv.locationRevision,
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
        preChange = mapPreChange(preChange, (item) =>
          !item.deletedByUser && item.messageId === request.messageId && !keptInCopyOrSpawned(w, item)
            ? { ...item, deletedByUser: true }
            : item,
        );
      }
      if (answer.outcome.conversation === 'removed') {
        markServerGuards((g) => g.kind === 'serverInput' || g.kind === 'serverGoal' || g.kind === 'serverLedger' || g.kind === 'desktopWritableGoal');
        lineGuards = mapGuards(lineGuards, (g) =>
          g.kind === 'desktopCopyMsg' && g.copyId === null && g.serverEpoch === after.epoch && g.messageId !== null && wasInDeletedCloudConv(g.messageId)
            ? { ...g, acted: true }
            : g,
        );
        markCloudDeletedInPreChange();
      }
    } else if (request.kind === 'delete' && answer.outcome.deletion !== null && answer.outcome.deletion !== 'refused') {
      markServerGuards((g) => g.kind === 'serverInput' || g.kind === 'serverGoal' || g.kind === 'serverLedger' || g.kind === 'desktopWritableGoal');
      lineGuards = mapGuards(lineGuards, (g) =>
        g.kind === 'desktopCopyMsg' && g.copyId === null && g.serverEpoch === after.epoch && g.messageId !== null && wasInDeletedCloudConv(g.messageId)
          ? { ...g, acted: true }
          : g,
      );
      markCloudDeletedInPreChange();
    }
    // A stop acts only when the run the user saw is still the active one (design §3.7).
    const acted = request.kind === 'stop' && request.seen === (before.conv.run?.messageId ?? null);
    if (acted && before.conv.goal === 'set') goalWaits = true;
    // The user's own send, goal, continue, resend or handoff to the cloud ends the pause once no interrupted input keeps the queue paused (design §2.1.1, §3.3).
    if (
      !after.conv.paused &&
      (request.kind === 'goalSet' ||
        request.kind === 'continue' ||
        request.kind === 'send' ||
        request.kind === 'resendInterrupted' ||
        request.kind === 'toCloud')
    ) {
      goalWaits = false;
      waitPaused = [];
    }
    // Continuing sends on what waits unstarted for the user in the cloud (design §2.1.1, §4.5).
    if (request.kind === 'continue') {
      const released = before.conv.inputs.filter((i) => i.state === 'unstarted' && i.waits).map((i) => i.messageId);
      waitHeld = waitHeld.filter((m) => !released.includes(m));
    }
  }
  if (answer.type === 'ok' || answer.type === 'result' || answer.type === 'list') {
    const truth = JSON.stringify(truthNow(after, device, convId));
    if (JSON.stringify(answer.now) !== truth) violations.push(`I3: a ${request.kind} answer says ${JSON.stringify(answer.now)} while the conversation is ${truth}`);
  }
  if (answer.type === 'chunk' && request.kind === 'snapshot' && request.offset === 0) {
    truths = { ...truths, [device]: snapshotTruth(after, device) };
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
    if (request.kind === 'revokeInput' && (answer.outcome.revoke === 'withdrawn' || answer.outcome.revoke === 'neverReceived') && !promised.includes(request.messageId)) {
      promised = [...promised, request.messageId];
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
      const key = packageKey(device, move.requestId, move.packageVersion);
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
  return noteDeletion({ ...w, stable, violations, truths, packages, promised, goalWaits, waitHeld, waitPaused, lineGuards, preChange, fromSavedCopy });
}

function noteDeletion(w: World): World {
  if (w.server.conv.writer.at === 'deleted' && w.deletedEpoch !== w.server.epoch) return { ...w, deletedEpoch: w.server.epoch };
  return w;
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
        const last = was.launches.length === was.requeuedAt ? undefined : was.launches.at(-1);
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
    case 'reclaim':
      return null;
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
            inputs: copy.inputs.map((i) => (request.messageIds.includes(i.messageId) && i.handoff === request.handoff ? { ...i, received: true, content: false } : i)),
          };
        }
        if (dev.otherCopy) {
          dev.otherCopy = {
            ...dev.otherCopy,
            inputs: dev.otherCopy.inputs.map((i) => (request.messageIds.includes(i.messageId) && i.handoff === request.handoff ? { ...i, received: true, content: false } : i)),
          };
        }
      }
      return { found: [], truths };
    case 'mirror':
      if (answer.type === 'ack' && answer.accepted && copy && copy.writable && answer.contentRevision !== undefined) {
        dev.copy = {
          ...copy,
          version: { seq: copy.version?.seq ?? dev.newest?.seq ?? 0, contentRevision: answer.contentRevision },
        };
      }
      return { found: [], truths };
    case 'attachmentsGet': {
      if (answer.type !== 'file') return { found: [], truths };
      const problem = takeFiles(dev, request.handoff, request.messageId, answer.found);
      return { found: problem ? [`I2: ${problem}`] : [], truths };
    }
    case 'mirrorFirst':
      if (answer.type !== 'ok' || !copy || queueOps(dev).length > 0) return { found: [], truths };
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
      return { found: [], truths };
    case 'reclaim':
      if (answer.type !== 'ok' || !copy) return { found: [], truths };
      dev.listed = null;
      if (answer.outcome.place === 'taken') {
        const problem = takeReclaimed(dev, answer.now, answer.outcome.handed ?? []);
        return { found: problem ? [`I2: ${problem}`] : [], truths };
      }
      if (answer.outcome.place === 'elsewhere') dev.copy = { ...copy, writable: false, epoch: dev.epoch, pairing: dev.pairing };
      return { found: [], truths };
    default:
      return { found: [], truths };
  }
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
  for (const cp of dev.copies) {
    for (const id of cp.ledger) ids.add(id);
    for (const r of cp.returned) ids.add(r.messageId);
    if (cp.running) ids.add(cp.running.messageId);
  }
  // A record that acknowledges inputs holds no content of them: the rows do.
  for (const o of dev.ops) if (!o.closed) for (const row of o.pkg?.rows ?? []) ids.add(row.messageId);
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
  for (const m of dev.messages) {
    if (had.has(m.messageId)) continue;
    dev.wrote.push(m.messageId);
    if (m.attachments && !attached.includes(m.messageId)) attached = [...attached, m.messageId];
  }
  for (const cp of dev.copies) {
    if (!cp.running || had.has(cp.running.messageId)) continue;
    dev.wrote.push(cp.running.messageId);
    if (cp.running.attachments && !attached.includes(cp.running.messageId)) attached = [...attached, cp.running.messageId];
  }
  for (const so of spawnedOps(dev)) {
    if (so.messageId && !before.ops.some((b) => b.id === so.id) && so.attach && !attached.includes(so.messageId)) {
      attached = [...attached, so.messageId];
    }
  }
  for (const id of had) if (!has.has(id) && !dev.gone.includes(id) && !(dev.execs[id] > 0)) dev.gone.push(id);
  // A task the user sends again with changed files gives up the message it replaces.
  for (const o of dev.ops) {
    if (o.kind === 'revoke' && o.then === 'replace' && o.messageId && !before.ops.some((b) => b.id === o.id) && !dev.gone.includes(o.messageId)) dev.gone.push(o.messageId);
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
  let fromSavedCopy = next.fromSavedCopy;
  const stillHeldOnDev = (messageId: string): boolean =>
    inSavedCopy(dev, messageId) ||
    dev.held.some((h) => h.messageId === messageId) ||
    dev.returned.some((r) => r.messageId === messageId) ||
    Boolean(dev.copy?.ledger.includes(messageId)) ||
    Boolean(dev.copy?.inputs.some((i) => i.messageId === messageId && i.state !== 'withdrawn' && !(i.state === 'handed' && i.received))) ||
    Boolean(dev.copy?.sent.some((s) => s.messageId === messageId)) ||
    dev.messages.some((m) => m.messageId === messageId && m.mark !== 'cloud') ||
    dev.ops.some(
      (o) =>
        !o.closed &&
        (o.kind !== 'revoke' || o.then === 'return' || o.then === 'runHere') &&
        (o.messageId === messageId || (o.pkg?.rows ?? []).some((r) => r.messageId === messageId)),
    );
  if (a.t === 'dropReturned' || a.t === 'sendReturned') {
    for (const r of before.returned) {
      if (!dev.returned.some((x) => x.messageId === r.messageId)) {
        for (const id of ancestorIdsOf(fromSavedCopy, r.messageId)) {
          if (!stillHeldOnDev(id) && !dev.gone.includes(id)) dev.gone.push(id);
        }
        if (a.t === 'sendReturned' && dev.lastMessageId !== null && dev.lastMessageId !== before.lastMessageId) {
          fromSavedCopy = [...fromSavedCopy, { messageId: dev.lastMessageId, copyId: 'main', originMessageId: r.messageId }];
        }
      }
    }
    for (const bcp of before.copies) {
      const acp = dev.copies.find((x) => x.id === bcp.id);
      for (const r of bcp.returned) {
        if (!acp?.returned.some((x) => x.messageId === r.messageId)) {
          for (const id of ancestorIdsOf(fromSavedCopy, r.messageId)) {
            if (!stillHeldOnDev(id) && !dev.gone.includes(id)) dev.gone.push(id);
          }
          if (a.t === 'sendReturned' && dev.lastMessageId !== null && dev.lastMessageId !== before.lastMessageId) {
            fromSavedCopy = [...fromSavedCopy, { messageId: dev.lastMessageId, copyId: bcp.id, originMessageId: r.messageId }];
          }
        }
      }
    }
  }
  if (a.t === 'deleteCopy') {
    for (const bcp of before.copies) {
      if (dev.copies.some((x) => x.id === bcp.id)) continue;
      for (const id of bcp.ledger) if (!stillHeldOnDev(id) && !dev.gone.includes(id)) dev.gone.push(id);
      for (const r of bcp.returned) {
        for (const id of ancestorIdsOf(fromSavedCopy, r.messageId)) {
          if (!stillHeldOnDev(id) && !dev.gone.includes(id)) dev.gone.push(id);
        }
      }
      for (const so of before.ops) {
        if (!so.closed && so.copyId === bcp.id && so.messageId !== null) {
          for (const id of ancestorIdsOf(fromSavedCopy, so.messageId)) {
            if (!stillHeldOnDev(id) && !dev.gone.includes(id)) dev.gone.push(id);
          }
        }
      }
    }
  }
  if (
    a.t === 'deleteConversation' &&
    before.copy !== null &&
    (!before.copy.linked || copyCurrent(before)) &&
    (dev.copy === null || (!before.copy.linked && dev.copy.linked))
  ) {
    giveUpWritten(dev);
    for (const id of [...before.copy.ledger, ...before.held.map((h) => h.messageId), ...before.returned.map((r) => r.messageId)]) {
      if (!inSavedCopy(dev, id) && !dev.gone.includes(id)) dev.gone.push(id);
    }
  }
  return withDevice({ ...next, attached, waitHeld, waitPaused, fromSavedCopy }, dev);
}

/** The user deleted the conversation here, and with it every message written in this conversation outside saved copies. */
function giveUpWritten(dev: Device): void {
  const keptOutside = new Set<string>([
    ...dev.copies.flatMap((cp) => [...cp.ledger, ...cp.returned.map((r) => r.messageId), ...(cp.running ? [cp.running.messageId] : [])]),
    ...(dev.copy?.linked ? dev.copy.ledger : []),
    ...(dev.otherCopy?.ledger ?? []),
  ]);
  for (const m of [...dev.own, ...dev.messages.map((x) => x.messageId), ...(dev.copy?.linked ? [] : (dev.copy?.ledger ?? [])), ...dev.held.map((h) => h.messageId), ...dev.returned.map((r) => r.messageId)]) {
    if (!keptOutside.has(m) && !dev.gone.includes(m)) dev.gone.push(m);
  }
}

/** The deletion the user confirmed has removed the conversation on the server and here. */
function markErased(before: Device, dev: Device): void {
  dev.erased = true;
  dev.erasedOn = { epoch: dev.epoch!, pairing: dev.pairing };
  const keptOutside = new Set<string>([
    ...dev.copies.flatMap((cp) => [...cp.ledger, ...cp.returned.map((r) => r.messageId), ...(cp.running ? [cp.running.messageId] : [])]),
    ...(before.otherCopy?.ledger ?? []),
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
    if (!keptOutside.has(m) && !dev.gone.includes(m)) dev.gone.push(m);
  }
}

/** Whether a record that closed in this step ended in the deletion the user confirmed. */
function erasedBy(before: Device, dev: Device, answer: Answer | null): boolean {
  for (const op of dev.ops) {
    if (op.conversationId !== 'this') continue;
    const was = before.ops.find((o) => o.id === op.id);
    if (!was || was.closed || !op.closed) continue;
    if (op.kind === 'revoke' && op.then === 'dropLocal' && dev.copy === null) {
      if (dev.ops.some((t) => !t.closed && t.id === op.targetOp)) continue;
      return true;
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
  if (r.opId.startsWith('sync:') || r.opId === 'user:reclaim') {
    const { found, truths } = syncAnswer(next, dev, r.request, r.answer);
    for (const h of dev.held) {
      if (!current.held.some((bh) => bh.messageId === h.messageId)) {
        dev.gone = dev.gone.filter((m) => m !== h.messageId);
      }
    }
    return withViolations({ ...withDevice(next, dev), truths }, found);
  }
  const problem = onAnswer(dev, r.opId, r.request, r.answer);
  for (const h of dev.held) {
    if (!current.held.some((bh) => bh.messageId === h.messageId)) {
      dev.gone = dev.gone.filter((m) => m !== h.messageId);
    }
  }
  const problems = problem ? [`I10: ${problem}`] : [];
  // A task sent again with changed files or resent from an interrupted cloud input is a message the user wrote.
  const answeredOp = current.ops.find((o) => o.id === r.opId);
  if (answeredOp?.then === 'replace') {
    for (const m of dev.messages) if (!current.messages.some((x) => x.messageId === m.messageId) && !dev.wrote.includes(m.messageId)) dev.wrote.push(m.messageId);
  }
  if (answeredOp?.kind === 'resendInterrupted' && r.answer.type === 'ok' && r.answer.outcome.result === 'accepted') {
    for (const m of dev.messages) if (!current.messages.some((x) => x.messageId === m.messageId) && !dev.wrote.includes(m.messageId)) dev.wrote.push(m.messageId);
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
  if (erasedBy(current, dev, r.answer)) markErased(current, dev);
  const installed = dev.copy?.installedPackage ?? null;
  if (installed !== null && installed !== (current.copy?.installedPackage ?? null) && r.epoch === w.server.epoch) {
    dev.away = [];
    const completed = w.server.conv.closedMoves.find((m) => m.device === dev.id && m.end === 'completed' && m.packageVersion === installed);
    if (!completed) problems.push(`I5: ${dev.id} installed a package that was not the completed one`);
    else problems.push(...compareTruth(dev, next.packages[packageKey(dev.id, completed.requestId, installed)] ?? null, 'package'));
  }
  return withViolations(withDevice({ ...next, attached }, dev), problems);
}

/** One step of the world. Returns null when the action is not available or changes nothing. */
export function step(w: World, a: Action): World | null {
  const next = stepOnce(w, a);
  return next && trackLineChanges(w, updateDeviceFiles(w, noteEverInLedger(noteWaits(noteGoal(w, noteOwn(w, next)))), a), a);
}

function stillStoredInApp(dev: Device, messageId: string): boolean {
  if (dev.attachmentCopies.some((x) => x.messageId === messageId)) return true;
  if (dev.held.some((h) => h.messageId === messageId && h.files)) return true;
  if (dev.returned.some((r) => r.messageId === messageId && r.attachments && r.attachmentsComplete)) return true;
  if (
    dev.copies.some(
      (cp) =>
        cp.ledger.includes(messageId) ||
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
        ((o.pkg?.rows ?? []).some((r) => r.messageId === messageId && r.files) ||
          (o.messageId === messageId && o.attach && (o.kind === 'createTask' || o.kind === 'followUp' || o.kind === 'localRun'))),
    )
  ) {
    return true;
  }
  return Boolean(dev.copy?.writable && dev.copy.ledger.includes(messageId));
}

function updateDeviceFiles(before: World, after: World, a: Action): World {
  let originals = after.originals;
  let deviceFiles = after.deviceFiles;
  for (const d of DEVICES) {
    const bDev = before.devices[d];
    const aDev = after.devices[d];
    let orig = originals[d];
    const beforeSet = new Set<string>(deviceFiles[d]);
    for (const h of bDev.held) {
      if (h.handoff === null && h.attachments && h.files) beforeSet.add(h.messageId);
    }
    const addOrig = (id: string): void => {
      if (!orig.includes(id)) orig = [...orig, id];
      beforeSet.add(id);
    };
    const finishedLocalReplace =
      a.t === 'drive' &&
      a.d === d &&
      bDev.ops.some((o) => !o.closed && o.then === 'replace' && Boolean(aDev.ops.find((ao) => ao.id === o.id)?.closed));
    if (((a.t === 'create' || a.t === 'followUp' || a.t === 'replaceTask') && a.d === d) || finishedLocalReplace) {
      for (const m of aDev.messages) {
        if (m.attachments && !bDev.messages.some((bm) => bm.messageId === m.messageId)) {
          addOrig(m.messageId);
        }
      }
    }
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
      const removedSaved = bDev.copies
        .flatMap((cp) => cp.returned.map((r) => ({ cpId: cp.id, r })))
        .find(({ cpId, r }) => !aDev.copies.find((acp) => acp.id === cpId)?.returned.some((ar) => ar.messageId === r.messageId))?.r;
      const src = removedMain ?? removedSaved;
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
  return w.devices[d].held.some((h) => h.handoff === null && h.messageId === messageId && h.attachments && h.files);
}

function noteEverInLedger(w: World): World {
  let ever = w.everInLedger;
  for (const m of w.server.conv.ledger) {
    if (!ever.includes(m)) ever = [...ever, m];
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
  const bc = before.server.conv;
  const bcLedger = committedLedgerOf(bc);
  const inCloudNow = (messageId: string): boolean =>
    bc.writer.at !== 'none' &&
    bc.writer.at !== 'deleted' &&
    (bcLedger.includes(messageId) ||
      bc.inputs.some((i) => i.messageId === messageId && i.state !== 'withdrawn' && !(i.state === 'handed' && i.received)));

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
    !bcLedger.includes(id) &&
    bc.inputs.some(
      (i) =>
        i.messageId === id &&
        i.state === 'handed' &&
        (i.holder === 'A' || i.holder === 'B') &&
        i.holder !== onDev &&
        before.devices[i.holder].gone.includes(id),
    );
  const activelyHeldAnywhere = (id: string): boolean =>
    DEVICES.some((x) => {
      const dv = before.devices[x];
      const movedOut = handedAndDroppedElsewhere(id, x);
      return (
        dv.held.some((h) => h.messageId === id) ||
        dv.returned.some((r) => r.messageId === id) ||
        dv.copies.some(
          (cp) =>
            cp.ledger.includes(id) ||
            cp.returned.some((r) => r.messageId === id) ||
            cp.running?.messageId === id,
        ) ||
        Boolean(dv.copy && (!dv.copy.linked || dv.copy.writable) && dv.copy.ledger.includes(id)) ||
        dv.ops.some(
          (o) =>
            !o.closed &&
            ((o.pkg?.rows ?? []).some((r) => r.messageId === id) ||
              (o.messageId === id &&
                !(
                  movedOut &&
                  (o.kind === 'revoke' ||
                    (o.asked && bc.requests.some((r) => r.device === x && r.requestId === o.requestId)) ||
                    Boolean(dv.ops.some((r) => !r.closed && r.kind === 'revoke' && r.targetOp === o.id)))
                ))),
        ) ||
        (!movedOut &&
          dv.messages.some(
            (msg) => msg.messageId === id && (msg.mark === 'sending' || msg.mark === 'unknown' || msg.mark === 'notRun' || msg.mark === 'local'),
          ))
      );
    });
  const droppedByHandedHolder = (id: string): boolean =>
    !bcLedger.includes(id) &&
    bc.inputs.some(
      (i) =>
        i.messageId === id &&
        i.state === 'handed' &&
        (i.holder === 'A' || i.holder === 'B') &&
        before.devices[i.holder].gone.includes(id),
    ) &&
    !activelyHeldAnywhere(id);

  if (bc.writer.at !== 'none' && bc.writer.at !== 'deleted') {
    for (const i of bc.inputs) {
      if (i.hidden || i.state === 'withdrawn' || i.state === 'done' || (i.state === 'handed' && i.received) || bcLedger.includes(i.messageId)) {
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
    const confirmedDelete = dev.erased || queueOps(dev).some(isConfirmedDelete);
    if (confirmedDelete) continue;
    for (const m of dev.wrote) {
      if (dev.gone.includes(m)) continue;
      const activelyHeldOnThisDev =
        inSavedCopy(dev, m) ||
        dev.held.some((h) => h.messageId === m) ||
        dev.returned.some((r) => r.messageId === m) ||
        Boolean(dev.copy && (!dev.copy.linked || dev.copy.writable) && dev.copy.ledger.includes(m)) ||
        dev.ops.some((o) => !o.closed && (o.messageId === m || (o.pkg?.rows ?? []).some((r) => r.messageId === m))) ||
        dev.messages.some(
          (msg) => msg.messageId === m && (msg.mark === 'sending' || msg.mark === 'unknown' || msg.mark === 'notRun' || msg.mark === 'local'),
        );
      const devEpoch = dev.copy?.epoch ?? dev.epoch ?? before.server.epoch;
      if (bc.writer.at === 'deleted' && before.deletedEpoch === devEpoch && !activelyHeldOnThisDev) continue;
      if (before.server.revocations.some((r) => r.messageId === m) && !inSavedCopy(dev, m) && !dev.returned.some((r) => r.messageId === m)) {
        const revokingToDrop = queueOps(dev).some((o) => o.kind === 'revoke' && o.messageId === m && (o.then === 'dropLocal' || o.then === 'none'));
        if (revokingToDrop && !bcLedger.includes(m)) continue;
      }
      const droppedOnServer = bc.inputs.some((i) => i.messageId === m && i.state === 'withdrawn') && !inSavedCopy(dev, m) && !dev.returned.some((r) => r.messageId === m) && !dev.held.some((h) => h.messageId === m);
      if (droppedOnServer) continue;
      const givenUpByTaker =
        (!inCloudNow(m) || droppedByHandedHolder(m)) &&
        DEVICES.some(
          (od) =>
            od !== d &&
            before.devices[od].gone.includes(m) &&
            (before.devices[od].took.some((k) => k.endsWith(`/${m}`)) ||
              bc.inputs.some((i) => i.messageId === m && i.state === 'handed' && i.holder === od)),
        ) &&
        !activelyHeldAnywhere(m);
      if (givenUpByTaker) continue;
      const takenByOther = DEVICES.some(
        (od) =>
          od !== d &&
          (before.devices[od].took.some((k) => k.endsWith(`/${m}`)) ||
            inSavedCopy(before.devices[od], m) ||
            Boolean(before.devices[od].copy?.writable && before.devices[od].copy.ledger.includes(m))),
      );
      add(takenByOther ? null : d, m, 'writtenMessage', false, inCloudNow(m));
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
    const roDeletedOnLine = (ro: Device['copy']): boolean =>
      Boolean(ro && ro.linked && !ro.writable && bc.writer.at === 'deleted' && before.deletedEpoch === ro.epoch);
    if (!roDeletedOnLine(dev.copy)) {
      for (const m of dev.copy?.ledger ?? []) {
        add(d, m, 'copyMessage', false, inCloudNow(m));
      }
    }
    if (!roDeletedOnLine(dev.otherCopy)) {
      for (const m of dev.otherCopy?.ledger ?? []) {
        add(d, m, 'copyMessage', false, inCloudNow(m));
      }
    }
    const checkInput = (messageId: string, attFlag: boolean, knownComplete?: boolean): void => {
      if (dev.gone.includes(messageId) || droppedByHandedHolder(messageId)) return;
      if (dev.copy?.ledger.includes(messageId) || bcLedger.includes(messageId) || before.everInLedger.includes(messageId)) return;
      if (dev.copies.some((cp) => cp.ledger.includes(messageId))) return;
      const att = knownComplete !== undefined
        ? attFlag && knownComplete && deviceHasFilesBefore(messageId)
        : (attFlag || before.attached.includes(messageId)) && deviceHasFilesBefore(messageId);
      add(d, messageId, 'unfinishedInput', att, inCloudNow(messageId));
    };
    for (const h of dev.held) checkInput(h.messageId, h.attachments);
    for (const r of dev.returned) checkInput(r.messageId, r.attachments, r.attachmentsComplete);
    for (const cp of dev.copies) {
      for (const r of cp.returned) checkInput(r.messageId, r.attachments, r.attachmentsComplete);
      if (cp.running) checkInput(cp.running.messageId, cp.running.attachments);
    }
    for (const so of spawnedOps(dev)) {
      if (so.kind !== 'revoke' && so.resolved === null && so.messageId !== null) checkInput(so.messageId, so.attach);
    }
    for (const o of queueOps(dev)) {
      for (const row of o.pkg?.rows ?? []) checkInput(row.messageId, row.attachments);
      if ((o.kind === 'createTask' || o.kind === 'followUp') && o.messageId !== null) {
        if (
          o.kind === 'createTask' &&
          o.conclusion?.answer.type === 'ok' &&
          (o.conclusion.answer.input === 'done' || bcLedger.includes(o.messageId) || Boolean(dev.copy?.ledger.includes(o.messageId)))
        ) {
          continue;
        }
        checkInput(o.messageId, o.attach);
      }
    }
    for (const m of dev.messages) {
      if (m.mark === 'sending' || m.mark === 'unknown' || m.mark === 'notRun' || m.mark === 'local' || m.mark === 'interrupted') {
        checkInput(m.messageId, m.attachments);
      }
    }
  }
  return out;
}

function snapshotPreChangeOrders(before: World, changeAt: number, existing: PreChangeOrder[]): PreChangeOrder[] {
  let out = existing;
  const pushOrder = (key: string, device: DeviceId, messages: string[], pendingAfter: string[]): void => {
    const dedupMsgs = [...new Set(messages)];
    const dedupAfter = [...new Set(pendingAfter.filter((id) => !dedupMsgs.includes(id)))];
    if (dedupMsgs.length === 0 || (dedupMsgs.length < 2 && dedupAfter.length === 0)) return;
    const id = `order:${changeAt}:${device}:${key}`;
    if (out.some((o) => o.id === id)) return;
    out = [...out, { id, changeAt, device, messages: dedupMsgs, pendingAfter: dedupAfter }];
  };
  for (const d of DEVICES) {
    const dev = before.devices[d];
    const confirmedDelete = dev.erased || queueOps(dev).some(isConfirmedDelete);
    if (confirmedDelete) continue;
    const mainMsgs = [...(dev.copy?.ledger ?? [])];
    const mainAfter: string[] = [
      ...dev.held.map((h) => h.messageId),
      ...dev.returned.map((r) => r.messageId),
      ...queueOps(dev).flatMap((o) => [
        ...(o.messageId !== null ? [o.messageId] : []),
        ...(o.pkg?.rows.map((r) => r.messageId) ?? []),
      ]),
      ...(dev.copy?.inputs.filter((i) => i.state !== 'withdrawn' && !(i.state === 'handed' && i.received)).map((i) => i.messageId) ?? []),
      ...(dev.copy?.sent.map((s) => s.messageId) ?? []),
      ...dev.messages
        .filter((m) => m.mark === 'sending' || m.mark === 'unknown' || m.mark === 'notRun' || m.mark === 'local' || m.mark === 'interrupted')
        .map((m) => m.messageId),
    ];
    pushOrder('main', d, mainMsgs, mainAfter);
    if (dev.otherCopy) {
      const otherAfter = dev.otherCopy.inputs
        .filter((i) => i.state !== 'withdrawn' && !(i.state === 'handed' && i.received))
        .map((i) => i.messageId);
      pushOrder('other', d, dev.otherCopy.ledger, otherAfter);
    }
    for (const cp of dev.copies) {
      const cpAfter = [
        ...cp.returned.map((r) => r.messageId),
        ...(cp.running ? [cp.running.messageId] : []),
        ...spawnedOps(dev).filter((o) => o.copyId === cp.id && o.messageId !== null).map((o) => o.messageId!),
      ];
      pushOrder(`copy:${cp.id}`, d, cp.ledger, cpAfter);
    }
  }
  return out;
}

function checkPreChangeOrders(w: World): string[] {
  const problems: string[] = [];
  if (w.preChangeOrders.length === 0) return problems;
  const allOps = DEVICES.flatMap((d) => w.devices[d].ops);
  const ledgers: Array<{ label: string; list: string[] }> = [];
  if (w.server.conv.writer.at !== 'none' && w.server.conv.writer.at !== 'deleted' && w.server.conv.ledger.length > 1) {
    ledgers.push({ label: 'server conversation', list: w.server.conv.ledger });
  }
  for (const [convId, sc] of Object.entries(w.server.spawned)) {
    if (sc.writer.at !== 'none' && sc.writer.at !== 'deleted' && sc.ledger.length > 1) {
      ledgers.push({ label: `spawned conversation ${convId}`, list: sc.ledger });
    }
  }
  for (const d of DEVICES) {
    const dev = w.devices[d];
    if (dev.copy && dev.copy.ledger.length > 1) ledgers.push({ label: `copy on ${d}`, list: dev.copy.ledger });
    if (dev.otherCopy && dev.otherCopy.ledger.length > 1) ledgers.push({ label: `otherCopy on ${d}`, list: dev.otherCopy.ledger });
    for (const cp of dev.copies) {
      if (cp.ledger.length > 1) ledgers.push({ label: `saved copy ${cp.id} on ${d}`, list: cp.ledger });
    }
  }
  if (ledgers.length === 0) return problems;
  for (const ord of w.preChangeOrders) {
    const afterIds = new Set<string>();
    for (const p of ord.pendingAfter) {
      for (const desc of descendantIdsOf(w.fromSavedCopy, allOps, p)) {
        if (!ord.messages.includes(desc)) afterIds.add(desc);
      }
    }
    for (const { label, list } of ledgers) {
      for (let i = 0; i < ord.messages.length; i += 1) {
        const idxI = list.indexOf(ord.messages[i]);
        if (idxI === -1) continue;
        for (let j = i + 1; j < ord.messages.length; j += 1) {
          const idxJ = list.indexOf(ord.messages[j]);
          if (idxJ !== -1 && idxI > idxJ) {
            problems.push(
              `I14: in ${label}, pre-change messages ${ord.messages[i]} and ${ord.messages[j]} from change ${ord.changeAt} reversed order`,
            );
          }
        }
        for (const aft of afterIds) {
          const idxA = list.indexOf(aft);
          if (idxA !== -1 && idxI > idxA) {
            problems.push(
              `I14: in ${label}, pre-change message ${ord.messages[i]} appears after later turn ${aft} from change ${ord.changeAt}`,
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
  goalInputsNow: number,
  existing: LineGuard[],
): LineGuard[] {
  let lineGuards = existing;
  const sc = source.conv;
  if (sc.writer.at === 'none' || sc.writer.at === 'deleted') return lineGuards;
  const removedByCreateRevoke =
    sc.writer.at === 'cloud' &&
    sc.foreignSeq === null &&
    revocations.some((r) => r.sourceKind === 'create' && sc.inputs.some((i) => i.messageId === r.messageId && i.sender === r.device && i.sourceRequestId === r.sourceRequestId));
  if (removedByCreateRevoke) return lineGuards;
  const ledger = committedLedgerOf(sc);
  for (const m of ledger) {
    lineGuards = upsertGuard(lineGuards, {
      id: `serverLedger:${targetEpoch}:${m}`,
      kind: 'serverLedger',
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
  if (sc.goal === 'set') {
    lineGuards = upsertGuard(lineGuards, {
      id: `serverGoal:${targetEpoch}`,
      kind: 'serverGoal',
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
        r.messageId === i.messageId &&
        i.sender === r.device &&
        i.sourceRequestId === r.sourceRequestId &&
        (r.mode === 'always' || (!['started', 'interrupted', 'done'].includes(i.state) && !(i.state === 'handed' && i.received))),
    );
    if (revokedBefore) continue;
    const already = lineGuards.some((g) => g.kind === 'serverInput' && g.serverEpoch === targetEpoch && g.messageId === i.messageId && !g.acted);
    if (already) continue;
    const hadUp =
      i.attachments &&
      source.uploads.some((u) => u.conversation === 'this' && (u.refs.includes(i.messageId) || u.messageId === i.messageId));
    lineGuards = upsertGuard(lineGuards, {
      id: `serverInput:${targetEpoch}:${i.messageId}`,
      kind: 'serverInput',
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
    const ran = Object.keys(after.devices[d].execs).find((m) => (after.devices[d].execs[m] ?? 0) > (before.devices[d].execs[m] ?? 0));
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
        (revOutcome === 'withdrawn' || revOutcome === 'neverReceived' || acceptedOutcome.conversation === 'removed') &&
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
      const closedConfirmedDelete = before.devices[d].ops.find(
        (o) =>
          o.id === repForDev.opId &&
          !o.closed &&
          o.conversationId === 'this' &&
          (o.kind === 'deleteConversation' || (o.kind === 'revoke' && o.then === 'dropLocal')) &&
          Boolean(after.devices[d].ops.find((ao) => ao.id === o.id)?.closed),
      );
      const slotErased =
        after.devices[d].copy === null &&
        after.devices[d].held.length === 0 &&
        after.devices[d].returned.length === 0;
      if (closedConfirmedDelete && slotErased) {
        lineGuards = mapGuards(lineGuards, (g) =>
          g.kind === 'desktopCopyMsg' && g.atDevice === d && g.copyId === null ? { ...g, acted: true } : g,
        );
        const erasedLocalIds = new Set<string>([
          ...(before.devices[d].copy?.ledger ?? []),
          ...before.devices[d].held.map((h) => h.messageId),
          ...before.devices[d].returned.map((r) => r.messageId),
          ...before.devices[d].messages.map((m) => m.messageId),
        ]);
        const serverConvLive =
          after.server.conv.writer.at !== 'none' && after.server.conv.writer.at !== 'deleted';
        for (const id of erasedLocalIds) {
          const stillOnCloud =
            serverConvLive &&
            (after.server.conv.ledger.includes(id) ||
              after.server.conv.inputs.some(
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
    after.server.conv.writer.at !== 'none' &&
    after.server.conv.writer.at !== 'deleted' &&
    (after.server.conv.ledger.includes(messageId) ||
      after.server.conv.inputs.some(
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
      ));

  const hasLiveCopyOrSpawnedForItem = (_rootId: string, item: PreChangeContent): boolean => keptInCopyOrSpawned(after, item);

  // User actions on saved copies or on the current data line.
  if (a.t === 'sendReturned' || a.t === 'dropReturned') {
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
    for (const r of before.devices[d].returned) {
      if (!after.devices[d].returned.some((x) => x.messageId === r.messageId)) {
        if (a.t === 'sendReturned') {
          preChange = mapPreChange(preChange, (item) =>
            !item.deletedByUser && item.messageId === r.messageId ? { ...item, deletedByUser: true } : item,
          );
        } else {
          for (const id of ancestorIdsOf(after.fromSavedCopy, r.messageId)) {
            lineGuards = mapGuards(lineGuards, (g) =>
              g.kind === 'serverInput' && g.holderDevice === d && g.messageId === id ? { ...g, acted: true } : g,
            );
            markDroppedDraft(id);
          }
        }
      }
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
        lineGuards = mapGuards(lineGuards, (g) =>
          (g.kind === 'desktopCopyMsg' || g.kind === 'desktopDraft' || g.kind === 'desktopWritableGoal') &&
          g.atDevice === d &&
          g.copyId === bcp.id
            ? { ...g, acted: true }
            : g,
        );
        const spawnedIds = before.devices[d].ops
          .filter((o) => !o.closed && o.copyId === bcp.id && o.messageId !== null)
          .map((o) => o.messageId!);
        for (const rawId of [...bcp.ledger, ...bcp.returned.map((r) => r.messageId), ...spawnedIds]) {
          for (const id of ancestorIdsOf(after.fromSavedCopy, rawId)) {
            lineGuards = mapGuards(lineGuards, (g) =>
              g.kind === 'serverInput' && g.holderDevice === d && g.messageId === id ? { ...g, acted: true } : g,
            );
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
        return (
          Boolean(dv.copy?.linked && !dv.copy.writable && (fam.some((fid) => dv.copy!.ledger.includes(fid)) || dv.copy.inputs.some((i) => fam.includes(i.messageId) && i.state !== 'withdrawn'))) ||
          Boolean(dv.copy?.sent.some((s) => fam.includes(s.messageId))) ||
          Boolean(dv.otherCopy && (fam.some((fid) => dv.otherCopy!.ledger.includes(fid)) || dv.otherCopy.inputs.some((i) => fam.includes(i.messageId) && i.state !== 'withdrawn')))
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
    const goalInputsNow = after.server.conv.inputs.filter((i) => i.source === 'goal').length;
    lineGuards = collectServerGuardsFromBefore(
      sourceSaved,
      before.server.revocations,
      after.server.epoch,
      at,
      goalInputsNow,
      lineGuards,
    );
  } else if (a.t === 'event' && a.event.type === 'removeDevice') {
    const gone = a.event.device;
    const bc = before.server.conv;
    const hadMove = bc.move?.device === gone;
    const hadWriter = bc.writer.at === 'device' && bc.writer.device === gone;
    const hadUnreceived = bc.inputs.some(
      (i) => i.state === 'handed' && !i.received && (i.holder === 'Z' || i.holder === gone || (i.holder !== null && !after.server.paired[i.holder])),
    );
    const heldElsewhere = bc.writer.at === 'device' && bc.writer.valid && bc.writer.device !== gone;
    if ((hadMove || hadWriter || hadUnreceived) && bc.writer.at !== 'none' && bc.writer.at !== 'deleted' && !heldElsewhere) {
      changeSeq += 1;
      const at = changeSeq;
      preChange = snapshotPreChange(before, at, before.server.epoch, preChange);
      preChangeOrders = snapshotPreChangeOrders(before, at, preChangeOrders);
      const goalInputsNow = after.server.conv.inputs.filter((i) => i.source === 'goal').length;
      lineGuards = collectServerGuardsFromBefore(
        { conv: before.server.conv, spawned: before.server.spawned, uploads: before.server.uploads, folder: before.server.folder },
        before.server.revocations,
        after.server.epoch,
        at,
        goalInputsNow,
        lineGuards,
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
    preChangeOrders = snapshotPreChangeOrders(before, at, preChangeOrders);

    const bQueue = [...queueOps(bDev), ...spawnedOps(bDev)];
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
            id: `serverInput:${sEpoch}:${h.messageId}`,
            kind: 'serverInput',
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
            id: `serverInput:${sEpoch}:${m}`,
            kind: 'serverInput',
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
          id: `desktopWritableGoal:${d}:${sEpoch}:${bDev.copy.locationRevision}`,
          kind: 'desktopWritableGoal',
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
    for (const m of Object.keys(bDev.consented)) {
      if ((bDev.consented[m] ?? 0) > (bDev.execs[m] ?? 0)) consentIds.add(m);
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
        if (savedCps.some((cp) => cp.ledger.includes(m))) continue;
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
        if (savedCps.some((cp) => cp.ledger.includes(m))) continue;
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
    if (dev.copy?.detached || dev.epoch !== w.server.epoch || !w.server.paired[id] || dev.pairing !== w.server.pairing[id] || dev.unpaired) continue;
    for (const h of dev.held) {
      if (h.line !== null && (h.line.epoch !== w.server.epoch || h.line.pairing !== w.server.pairing[id])) continue;
      if (h.state === 'held' && !h.auto && !waitHeld.includes(h.messageId)) waitHeld = [...waitHeld, h.messageId];
    }
  }
  const c = w.server.conv;
  for (const i of c.inputs) {
    if (i.state === 'unstarted' && i.waits && !i.hidden && !waitHeld.includes(i.messageId)) {
      waitHeld = [...waitHeld, i.messageId];
    }
  }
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
      const opId = `sync:${a.t}`;
      if (inFlight(w, a.d, opId)) return null;
      const before = w.devices[a.d];
      const mutatesMirror =
        a.t === 'mirror' &&
        before.copy !== null &&
        before.copy.writable &&
        !before.copy.detached &&
        !before.copy.linked;
      const dev = mutatesMirror ? clone(before) : before;
      const request = syncRequest(dev, a.t);
      if (!request) return null;
      const env: Envelope = { from: a.d, epoch: dev.epoch ?? -1, pairing: dev.pairing, session: dev.session, opId, body: request };
      return { ...(dev === before ? w : withDevice(w, dev)), requests: [...w.requests, env] };
    }
    case 'reclaimHere': {
      // Taking a conversation from a restored backup or removed device requires the latest copy version on this line (§2.1.1).
      const opId = 'user:reclaim';
      const before = w.devices[a.d];
      const copy = before.copy;
      const now = before.listed?.now;
      if (inFlight(w, a.d, opId) || before.conn !== 'home' || before.unpaired || !copy || !copy.linked || copy.writable || !copyCurrent(before)) {
        return null;
      }
      if (!now || (!now.fromBackup && now.writer !== 'stale' && now.writer !== 'callerStale') || queueOps(before).length > 0) return null;
      if (!copy.version || copy.version.seq !== now.seq || copy.version.contentRevision !== now.contentRevision) return null;
      const dev = clone(before);
      const env: Envelope = {
        from: a.d,
        epoch: dev.epoch ?? -1,
        pairing: dev.pairing,
        session: dev.session,
        opId,
        body: { kind: 'reclaim', requestId: nextId(dev, 'q'), version: copy.version },
      };
      return { ...withDevice(w, dev), requests: [...w.requests, env] };
    }
    case 'drive':
    case 'driveUpload': {
      const before = w.devices[a.d];
      // A computer with no record to drive has nothing to do.
      const idle =
        a.t === 'drive'
          ? queueOps(before).length === 0 && spawnedOps(before).length === 0
          : !before.ops.some((o) => !o.closed && (o.kind === 'releaseUpload' || (o.kind === 'backupSaved' && o.state === 'asked')));
      if (idle) return null;
      const dev = clone(before);
      const result = a.t === 'drive' ? drive(dev) : driveUpload(dev);
      if (!result.changed) return null;
      if (erasedBy(before, dev, null)) markErased(before, dev);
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
function holds(dev: Device, messageId: string, handoff: string | null): boolean {
  if (dev.copy?.ledger.includes(messageId) || inSavedCopy(dev, messageId) || dev.gone.includes(messageId) || dev.execs[messageId] > 0) return true;
  if (dev.returned.some((r) => r.messageId === messageId)) return true;
  if (dev.held.some((h) => h.messageId === messageId && h.handoff === handoff)) return true;
  return dev.ops.some((o) => !o.closed && (o.pkg?.rows ?? []).some((h) => h.messageId === messageId && h.handoff === handoff));
}

/** The invariants every reachable state keeps. Returns a description of each one that is broken. */
export function check(w: World): string[] {
  const problems = [...w.violations];
  const s = w.server;
  const c = s.conv;
  const spawnedConvs = Object.values(s.spawned);
  const allConvs = [c, ...spawnedConvs];
  const ids = new Set<string>(allConvs.flatMap((x) => x.inputs.map((i) => i.messageId)));
  for (const id of DEVICES) for (const m of Object.keys(w.devices[id].execs)) ids.add(m);
  for (const messageId of ids) {
    const serverInputs = allConvs.flatMap((x) => x.inputs.filter((i) => i.messageId === messageId));
    let starts = serverInputs.reduce(
      (acc, inp) => acc + Math.max(0, inp.launches.filter((l) => l.mode === 'new').length - inp.consentedLaunches),
      0,
    );
    for (const id of DEVICES) {
      const dev = w.devices[id];
      const localNet = (dev.execs[messageId] ?? 0) - (dev.consented[messageId] ?? 0);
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
  for (const sent of w.fromSavedCopy) {
    if (sent.copyId === 'main') continue;
    if (c.inputs.some((i) => i.messageId === sent.messageId) || c.ledger.includes(sent.messageId)) {
      problems.push(
        `I1: saved-copy draft ${sent.originMessageId} (${sent.messageId} from ${sent.copyId}) entered the original cloud conversation`,
      );
    }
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
    const returnable = i.state === 'queued' || i.state === 'preparing' || i.state === 'unstarted' || i.state === 'offered' || i.state === 'interrupted';
    const kept = i.hasBody || c.ledger.includes(i.messageId);
    if ((returnable || (i.state === 'handed' && !i.received)) && !kept) problems.push(`I2: the content of ${i.messageId} (${i.state}) is gone`);
    if (
      i.state === 'interrupted' &&
      i.attachments &&
      !c.ledger.includes(i.messageId) &&
      c.writer.at !== 'deleted' &&
      !s.uploads.some((u) => u.conversation === 'this' && (u.refs.includes(i.messageId) || u.messageId === i.messageId))
    ) {
      problems.push(`I2: the attachments of interrupted input ${i.messageId} are gone on the server`);
    }
    if (i.state === 'handed' && !i.received && (i.holder === 'Z' || (i.holder !== null && !s.paired[i.holder])) && c.writer.at !== 'deleted') {
      problems.push(`I2: ${i.messageId} stays handed and unreceived for unpaired device ${i.holder}`);
    }
    if (i.state === 'handed' && i.received && !kept && (i.holder === 'A' || i.holder === 'B') && s.paired[i.holder]) {
      const holder = w.devices[i.holder];
      if (holder.epoch === s.epoch && holder.pairing === s.pairing[i.holder] && !holder.erased && !holds(holder, i.messageId, i.handoff)) {
        problems.push(`I2: ${i.messageId} is acknowledged by ${i.holder}, and neither the server nor ${i.holder} has its content`);
      }
    }
    if (i.state === 'interrupted' && c.ledger.includes(i.messageId)) {
      problems.push(`I2: ${i.messageId} is already in the message file and marked interrupted`);
    }
    if (i.state === 'offered' && c.move?.stage !== 'ready') problems.push(`I6: ${i.messageId} is offered with no package`);
    if ((i.state === 'preparing' || i.state === 'started') && c.run?.messageId !== i.messageId) problems.push(`${i.messageId} is ${i.state} with no run`);
    const waiting = (i.state === 'queued' && !i.hidden) || i.state === 'preparing' || i.state === 'unstarted' || i.state === 'interrupted';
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
      if (m.mark === 'sending' && !dev.ops.some((o) => !o.closed && o.messageId === m.messageId)) problems.push(`I10: ${m.messageId} on ${id} shows as sending with no record`);
    }
    if (!dev.erased) {
      for (const m of dev.wrote) {
        const inCopyInputs = [dev.copy, dev.otherCopy].some((cp) =>
          Boolean(cp?.inputs.some((i) => i.messageId === m && i.state !== 'withdrawn' && !(i.state === 'handed' && i.received))),
        );
        const inCopySent = Boolean(dev.copy?.sent.some((e) => e.messageId === m));
        const inOtherLedger = Boolean(dev.otherCopy?.ledger.includes(m));
        const withdrawnOnServer = dev.epoch === s.epoch && c.inputs.some((i) => i.messageId === m && i.state === 'withdrawn');
        const deletedOnServer =
          dev.knownDeleted &&
          dev.epoch === s.epoch &&
          c.writer.at === 'deleted' &&
          (c.ledger.includes(m) || c.inputs.some((i) => i.messageId === m));
        if (
          dev.gone.includes(m) ||
          dev.away.includes(m) ||
          withdrawnOnServer ||
          deletedOnServer ||
          inSavedCopy(dev, m) ||
          dev.pendingServerInputs.some((p) => p.messageId === m) ||
          Boolean(dev.copy?.ledger.includes(m)) ||
          inOtherLedger ||
          inCopySent ||
          inCopyInputs ||
          dev.held.some((x) => x.messageId === m) ||
          dev.messages.some((x) => x.messageId === m) ||
          dev.returned.some((x) => x.messageId === m)
        ) {
          continue;
        }
        problems.push(`I10: the message ${m} the user wrote on ${id} is gone, and the user did not give it up`);
      }
      if (dev.epoch === s.epoch && c.writer.at !== 'deleted') {
        for (const m of dev.own) {
          if (dev.gone.includes(m) || inSavedCopy(dev, m) || dev.copy?.ledger.includes(m) || c.ledger.includes(m)) continue;
          problems.push(`I10: ${m} left the conversation ${id} wrote, and the user did not give it up`);
        }
      }
    }
    for (const h of dev.held) {
      if (dev.gone.includes(h.messageId)) problems.push(`I10: ${h.messageId} on ${id} reappeared in held inputs after the user removed it`);
    }
    dev.returned.forEach((r, n) => {
      if (dev.gone.includes(r.messageId)) problems.push(`I10: ${r.messageId} on ${id} reappeared in returned drafts after the user removed it`);
      const lost = w.attached.includes(r.messageId) && !r.attachments;
      // The user took back the text of an input whose attachments the data line it came on no longer gives.
      if ((!r.attachmentsComplete && !dev.cutOff.includes(r.messageId)) || lost) problems.push(`I2: the returned message ${r.messageId} on ${id} lost attachments`);
      if (r.attachments && r.attachmentsComplete && !dev.cutOff.includes(r.messageId) && !deviceHasRealFiles(w, id, r.messageId)) {
        problems.push(`I2: the returned message ${r.messageId} on ${id} claims complete attachments with no local file on ${id}`);
      }
      if (dev.held.some((h) => h.messageId === r.messageId)) problems.push(`${r.messageId} on ${id} is both held and returned`);
      if (dev.returned.findIndex((x) => x.messageId === r.messageId) !== n) problems.push(`I10: ${r.messageId} is returned twice on ${id}`);
    });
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
    if (g.kind === 'serverInput' && g.serverEpoch === s.epoch) {
      const inp = c.inputs.find((i) => i.messageId === g.messageId);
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
          if (holder.conn === 'home' && holder.epoch === s.epoch && holder.pairing === s.pairing[inp.holder] && !holder.unpaired && holder.copy?.writable) {
            const allOps = DEVICES.flatMap((od) => w.devices[od].ops);
            const fam = descendantIdsOf(w.fromSavedCopy, allOps, g.messageId!);
            const heldOrExecuted =
              holder.gone.includes(g.messageId!) ||
              holder.held.some((h) => h.messageId === g.messageId && (!g.hadAttachments || h.files)) ||
              Boolean(holder.copy.ledger.includes(g.messageId!)) ||
              holder.ops.some((o) => !o.closed && (o.pkg?.rows ?? []).some((r) => r.messageId === g.messageId)) ||
              holder.copies.some(
                (cp) =>
                  fam.some((fid) => cp.ledger.includes(fid)) ||
                  cp.returned.some((r) => fam.includes(r.messageId) && (!g.hadAttachments || (r.attachments && r.attachmentsComplete))),
              );
            if (!heldOrExecuted) {
              problems.push(
                `I13: handed input ${g.messageId} from before data-line change ${g.changeAt} was dropped from writable conversation on ${inp.holder}`,
              );
            }
          }
        }
      } else if (!inp.hasBody && !c.ledger.includes(inp.messageId)) {
        problems.push(`I13: server input ${g.messageId} from before data-line change ${g.changeAt} was deleted without a new user action`);
      } else if (
        g.hadAttachments &&
        !c.ledger.includes(inp.messageId) &&
        !s.uploads.some((u) => u.conversation === 'this' && (u.refs.includes(inp.messageId) || u.messageId === inp.messageId))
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
        if (dev.conn === 'home' && dev.epoch === s.epoch && dev.copy?.linked && dev.copy.writable && dev.copy.locationRevision === g.locationRevision && !dev.copy.goal) {
          problems.push(`I13: pre-change active goal on writable conversation of ${d} was dropped on reconnect without a new user action`);
        }
      }
    } else if (g.kind === 'serverLedger' && g.serverEpoch === s.epoch) {
      if (c.writer.at === 'deleted' || !c.ledger.includes(g.messageId!)) {
        problems.push(`I13: server message ${g.messageId} from before data-line change ${g.changeAt} was deleted without a new user action`);
      }
    } else if (g.kind === 'serverGoal' && g.serverEpoch === s.epoch) {
      const goalInputs = c.inputs.filter((i) => i.source === 'goal').length;
      if (goalInputs > g.goalInputsAtChange || c.goalTurns > g.goalTurnsAtChange) {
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
          Boolean(dev.copy?.ledger.includes(g.messageId!)) ||
          Boolean(dev.otherCopy?.ledger.includes(g.messageId!)) ||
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
 * conversation, and one still being sent shows as sending. I12: the sidebar lists a conversation that shows
 * a message the user wrote, and a copy of a conversation that runs in the cloud.
 */
function shownProblems(w: World, id: DeviceId): string[] {
  const s = w.server;
  const c = s.conv;
  const dev = w.devices[id];
  const problems: string[] = [];
  const shown = shownMessages(dev);
  const otherShown = otherShownMessages(dev);
  const label = (m: string): string | null => shown.find((x) => x.messageId === m)?.label ?? null;
  const anyLabel = (m: string): string | null => label(m) ?? otherShown.find((x) => x.messageId === m)?.label ?? null;
  for (const m of dev.messages) {
    if (m.mark === 'sending' && label(m.messageId) !== 'sending') problems.push(`I11: ${m.messageId} on ${id} is being sent and shows as ${label(m.messageId) ?? 'nothing'}`);
  }
  if (dev.copy !== null && !dev.copy.linked) {
    for (const item of shown) {
      const inLocal =
        dev.copy.ledger.includes(item.messageId) ||
        dev.copy.inputs.some((i) => i.messageId === item.messageId) ||
        dev.copy.sent.some((e) => e.messageId === item.messageId) ||
        dev.held.some((h) => h.messageId === item.messageId) ||
        dev.ops.some((o) => !o.closed && (o.messageId === item.messageId || (o.pkg?.rows ?? []).some((r) => r.messageId === item.messageId)));
      const localMsg = dev.messages.find((m) => m.messageId === item.messageId);
      if (!inLocal && localMsg?.mark === 'cloud') {
        problems.push(`I11: ${id} shows cloud-marked ${item.messageId} in its unlinked local conversation`);
      }
    }
    if (
      queueOps(dev).length === 0 &&
      dev.held.length === 0 &&
      dev.returned.length === 0 &&
      shown.length === 0 &&
      !dev.otherConversation &&
      dev.wrote.some((m) => !dev.gone.includes(m) && !inSavedCopy(dev, m) && !dev.returned.some((r) => r.messageId === m))
    ) {
      problems.push(`I11: ${id} kept a local conversation for a message the user wrote, and shows nothing`);
    }
  }
  if ((!dev.copy || dev.copy.linked || !dev.copy.detached) && dev.otherConversation) {
    problems.push(`I11: otherConversation on ${id} is true without a detached local copy`);
  }
  if (
    dev.copies.some(
      (cp) =>
        cp.ledger.length > 0 ||
        cp.returned.length > 0 ||
        cp.running !== null ||
        cp.goalPaused ||
        spawnedOps(dev).some((o) => o.copyId === cp.id && o.kind !== 'revoke'),
    ) &&
    !inSidebar(dev)
  ) {
    problems.push(`I12: the sidebar of ${id} does not list a saved local copy`);
  }
  const current = dev.epoch === s.epoch && s.paired[id] && dev.pairing === s.pairing[id] && !dev.unpaired;
  const otherCurrent =
    dev.otherCopy !== null && dev.otherCopy.epoch === dev.epoch && dev.otherCopy.pairing === dev.pairing && !dev.unpaired;
  const unreadCloudSlot = dev.copy === null && queueOps(dev).length === 0 && !dev.knownDeleted;
  // A copy of the cloud conversation that this data line has not read yet waits for list and snapshot on the current line.
  if (!current || dev.erased || unreadCloudSlot || (dev.copy?.linked && !copyCurrent(dev)) || (dev.copy && !dev.copy.linked && dev.otherConversation && !otherCurrent)) {
    return problems;
  }
  const copy = dev.copy;
  const heldElsewhere = c.writer.at !== 'none' && c.writer.at !== 'deleted' && !(c.writer.at === 'device' && c.writer.valid && c.writer.device === id);
  const listedCurrent = dev.listed !== null && dev.listed.now.seq === c.seq && dev.listed.now.contentRevision === c.contentRevision;
  if (listedCurrent && queueOps(dev).length === 0) {
    const expectOther = copy !== null && copy.detached && !copy.linked && heldElsewhere;
    if (dev.otherConversation !== expectOther) {
      problems.push(`I11: otherConversation on ${id} is ${dev.otherConversation} while expected ${expectOther}`);
    }
  }
  let mustList = false;
  for (const m of dev.wrote) {
    if (dev.gone.includes(m) || dev.returned.some((r) => r.messageId === m)) continue;
    // An input that another computer took, or that was withdrawn, leaves the conversation of this one (§4.9).
    const input = c.inputs.find((i) => i.messageId === m);
    const kept = input === undefined ? c.ledger.includes(m) : input.state !== 'withdrawn' && !(input.state === 'handed' && input.received);
    if (!kept || c.writer.at === 'deleted') continue;
    // The last read of the copy said the other computer took it; it shows again with the next read.
    if (((dev.copy?.linked && copyCurrent(dev)) || (dev.otherConversation && otherCurrent)) && dev.away.includes(m)) continue;
    mustList = true;
    if (anyLabel(m) === null) problems.push(`I11: the message ${m} the user wrote on ${id} is in the conversation on the server and ${id} does not show it`);
  }
  const running = c.run !== null && dev.copy !== null && dev.copy.linked && copyCurrent(dev) && !dev.knownDeleted;
  if ((mustList || running) && !inSidebar(dev)) problems.push(`I12: the sidebar of ${id} does not list the conversation`);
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

/** A 53-bit hash of the whole world except `lastAnswer`, cached per world and built from cached sub-part hashes. */
function stateHash(w: World): number {
  let cached = worldHashes.get(w);
  if (cached === undefined) {
    cached = hash(
      `${partHash(w.server)} ${partHash(w.devices.A)} ${partHash(w.devices.B)} ${partHash(w.requests)} ${partHash(w.replies)} ${partHash(w.stable)} ${w.deletedEpoch} ${partHash(w.violations)} ${partHash(w.attached)} ${partHash(w.everInLedger)} ${partHash(w.history)} ${partHash(w.truths)} ${partHash(w.packages)} ${partHash(w.promised)} ${w.goalWaits} ${partHash(w.waitHeld)} ${partHash(w.waitPaused)} ${w.changeSeq} ${partHash(w.lineGuards)} ${partHash(w.preChange)} ${partHash(w.preChangeOrders)} ${partHash(w.totalExecs)} ${partHash(w.fromSavedCopy)} ${partHash(w.originals)} ${partHash(w.deviceFiles)}`,
    );
    worldHashes.set(w, cached);
  }
  return cached;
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
  const head = headOp(dev);
  const mover = c.move?.device;
  if (mover !== undefined && head?.kind === 'followUp') {
    const moverOpen =
      mover !== 'Z' && w.devices[mover].ops.some((o) => !o.closed && o.kind === 'toDevice' && o.requestId === c.move!.requestId);
    if (!moverOpen) return true;
  }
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
  for (const [convId, sc] of Object.entries(s.spawned)) {
    if (canRunConv(s, sc) && (sc.run !== null || sc.inputs.some((i) => i.state === 'queued' || i.state === 'preparing'))) {
      problems.push(`I7: spawned conversation ${convId} left an input without a finished run`);
    }
  }
  for (const d of DEVICES) {
    const dev = w.devices[d];
    if (dev.reading) problems.push(`I10: ${d} never finishes reading`);
    for (const o of dev.ops) {
      if (o.closed) continue;
      if (o.kind === 'releaseUpload' || o.kind === 'localRun' || (o.kind === 'backupSaved' && o.state !== 'saving')) problems.push(`I10: the ${o.kind} record of ${d} stays open`);
      if (o.conversationId !== 'this' && o.state !== 'blocked') problems.push(`I10: spawned ${o.kind} record ${o.id} of ${d} stays open`);
    }
    for (const cp of dev.copies) {
      if (cp.running !== null) problems.push(`I10: saved copy ${cp.id} on ${d} still has an open local run`);
    }
    const head = headOp(dev);
    if (head) {
      if (!waitsForUser(w, dev)) problems.push(`I10: the ${head.kind} record of ${d} (${head.state}) neither closes nor waits for the user`);
      const mover = c.move?.device;
      const moverHasChoice = mover !== undefined && mover !== 'Z' && mover !== d && hasAnyUserChoice(w, mover);
      if (!hasAnyUserChoice(w, d) && !moverHasChoice) {
        problems.push(`I10: at rest ${head.id} (${head.kind}, ${head.state}) on ${d} stops with no available choice`);
      }
      continue;
    }
    for (const m of dev.messages) {
      if (m.mark === 'unknown' && !dev.ops.some((o) => !o.closed && o.messageId === m.messageId)) {
        problems.push(`I10: at rest ${m.messageId} on ${d} is stuck at unknown with no open record`);
      }
    }
    if (dev.copy === null && queueOps(dev).length === 0 && dev.held.length === 0 && dev.returned.length === 0 && dev.messages.length > 0) {
      problems.push(`I10: at rest ${d} retains stale local message entries ${dev.messages.map((m) => m.messageId).join(',')} with no conversation`);
    }
    // An input whose attachments were not fetched by now is one the user can still take back.
    let taking: World | null = w;
    while (taking && taking.devices[d].held.some((h) => h.state === 'held' && h.attachments && !h.files)) taking = step(taking, { t: 'heldToReturned', d });
    if (!taking) problems.push(`I10: at rest ${d} holds an input whose attachments it neither fetches nor lets the user take back`);
    const copy = dev.copy;
    if (!s.paired[d] || dev.unpaired || dev.pairing !== s.pairing[d]) continue;
    if (dev.knownDeleted && dev.epoch === s.epoch && c.writer.at !== 'deleted') problems.push(`I9: at rest ${d} takes the conversation for deleted and the server holds it`);
    if (c.writer.at === 'none' && dev.epoch === s.epoch && copy?.linked) {
      problems.push(`I9: at rest ${d} links a copy to a nonexistent server conversation`);
    }
    if (copy && !copy.linked && dev.otherConversation && !dev.held.some((h) => h.state !== 'held') && c.writer.at !== 'deleted' && c.writer.at !== 'none') {
      const other = dev.otherCopy;
      if (!other || other.epoch !== dev.epoch || other.pairing !== dev.pairing) {
        problems.push(`I9: at rest otherCopy of ${d} is missing or of another data line`);
      } else {
        if (JSON.stringify(other.ledger) !== JSON.stringify(c.ledger)) {
          problems.push(`I9: at rest otherCopy of ${d} has ${other.ledger.join(',')} and the server ${c.ledger.join(',')}`);
        }
        if (other.run !== (c.run?.messageId ?? null)) {
          problems.push(`I9: at rest otherCopy of ${d} shows the run of ${other.run ?? 'nothing'} and the server has ${c.run?.messageId ?? 'none'}`);
        }
      }
    }
    if (!copy && dev.conn === 'home' && dev.epoch === s.epoch && !dev.knownDeleted && !dev.erased && c.writer.at !== 'deleted' && c.writer.at !== 'none') {
      problems.push(`I9: at rest ${d} has no copy of the cloud conversation`);
      continue;
    }
    if (!copy || !copy.linked || copy.writable || dev.knownDeleted || c.writer.at === 'deleted' || c.writer.at === 'none') continue;
    if (dev.held.some((h) => h.state !== 'held')) continue;
    if (!copyCurrent(dev)) problems.push(`I9: at rest the copy of ${d} is of another data line or pairing`);
    if (JSON.stringify(copy.ledger) !== JSON.stringify(c.ledger)) problems.push(`I9: at rest the copy of ${d} has the messages ${copy.ledger.join(',')} and the server ${c.ledger.join(',')}`);
    for (const i of c.inputs) {
      if (i.hidden || c.ledger.includes(i.messageId)) continue;
      const shown = copy.inputs.find((x) => x.messageId === i.messageId);
      if (!shown || shown.state !== i.state) problems.push(`I9: at rest the copy of ${d} shows ${i.messageId} as ${shown?.state ?? 'absent'} and the server has it ${i.state}`);
    }
    if (copy.run !== (c.run?.messageId ?? null)) problems.push(`I9: at rest the copy of ${d} shows the run of ${copy.run ?? 'nothing'} and the server has ${c.run?.messageId ?? 'none'}`);
    for (const i of copy.inputs) {
      if (i.mine && i.state === 'unstarted' && step(w, { t: 'returnInput', d, messageId: i.messageId }) === null) {
        const releasedAfterEarlierRun =
          w.changeSeq > 0 &&
          i.attachments &&
          !dev.attachmentCopies.some((x) => x.messageId === i.messageId) &&
          dev.movedOriginals.includes(i.messageId) &&
          s.uploads.some((u) => u.conversation === 'this' && (u.refs.includes(i.messageId) || u.messageId === i.messageId)) &&
          step(w, { t: 'moveBack', d }) !== null;
        if (!releasedAfterEarlierRun) {
          problems.push(`I2: at rest ${d} cannot take back ${i.messageId}, which it sent and the cloud did not run`);
        }
      }
    }
  }
  for (const d of DEVICES) {
    const dev = w.devices[d];
    if (!s.paired[d] || dev.unpaired || dev.conn !== 'home' || dev.epoch !== s.epoch || dev.pairing !== s.pairing[d]) continue;
    if (queueOps(dev).length > 0 || dev.held.some((h) => h.state !== 'held')) continue;
    const heldElsewhere = c.writer.at !== 'none' && c.writer.at !== 'deleted' && !(c.writer.at === 'device' && c.writer.valid && c.writer.device === d);
    const expectOther = dev.copy !== null && dev.copy.detached && !dev.copy.linked && heldElsewhere;
    if (dev.otherConversation !== expectOther) {
      problems.push(`I11: at rest otherConversation on ${d} is ${dev.otherConversation} while expected ${expectOther}`);
    }
  }
  problems.push(...atRestPreChange(w));
  if (!checkingI15) problems.push(...checkI15AtRest(w));
  return problems;
}

function hasAnyUserChoice(w: World, d: DeviceId): boolean {
  for (const t of [
    'retryUpload',
    'chooseFolder',
    'runHere',
    'returnOp',
    'cancelToCloud',
    'cancelMove',
    'deleteConversation',
    'dispatchHeld',
    'heldToReturned',
    'sendReturned',
    'dropReturned',
    'deleteCopy',
    'reclaimHere',
    'moveBack',
  ] as const) {
    if (step(w, { t, d }) !== null) return true;
  }
  if (step(w, { t: 'sendReturned', d, to: 'local' }) !== null) return true;
  if (step(w, { t: 'sendReturned', d, to: 'cloud' }) !== null) return true;
  for (const i of w.devices[d].copy?.inputs ?? []) {
    if (i.state === 'interrupted') {
      if (step(w, { t: 'returnInput', d, messageId: i.messageId }) !== null) return true;
      if (step(w, { t: 'resendInterrupted', d, messageId: i.messageId }) !== null) return true;
      if (step(w, { t: 'dropInterrupted', d, messageId: i.messageId }) !== null) return true;
    }
  }
  if (step(w, { t: 'raw', d, body: { kind: 'continue', requestId: `chk:${d}` } }) !== null) return true;
  if (step(w, { t: 'followUp', d, attach: false }) !== null) return true;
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
  const inOwnMainCopy =
    dev.copy !== null &&
    (!dev.copy.linked || dev.copy.writable) &&
    family.some((fid) => dev.copy!.ledger.includes(fid));
  if (
    inOwnMainCopy ||
    dev.copies.some((cp) => family.some((fid) => cp.ledger.includes(fid)) || (cp.running !== null && family.includes(cp.running.messageId))) ||
    dev.ops.some(
      (o) =>
        !o.closed &&
        family.some((fid) => Boolean(o.pkg?.ledger.includes(fid))),
    )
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
  const inSavedOnDevs = devs.some((od) =>
    state.devices[od].copies.some(
      (cp) =>
        family.some((fid) => cp.ledger.includes(fid)) ||
        cp.returned.some((r) => family.includes(r.messageId) && (!item.attachments || (r.attachments && r.attachmentsComplete))) ||
        (cp.running !== null && family.includes(cp.running.messageId) && (!item.attachments || cp.running.attachments)),
    ),
  );
  if (inSavedOnDevs) return true;
  const inSpawnedOp = devs.some((od) =>
    state.devices[od].ops.some(
      (o) =>
        !o.closed &&
        o.conversationId !== 'this' &&
        o.kind !== 'revoke' &&
        o.resolved === null &&
        o.messageId !== null &&
        family.includes(o.messageId) &&
        (!item.attachments || o.attach),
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

function atRestPreChange(w: World): string[] {
  const problems = checkPreChangeOrders(w);
  if (w.preChange.length === 0) return problems;
  const s = w.server;
  const serverEntries: Array<[string, Conversation]> = [['this', s.conv], ...Object.entries(s.spawned)];
  const allOps = DEVICES.flatMap((d) => w.devices[d].ops);
  for (const item of w.preChange) {
    if (item.deletedByUser) continue;
    const m = item.messageId;
    const candidateIds = descendantIdsOf(w.fromSavedCopy, allOps, m);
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
      const onThisDevice =
        candidateIds.some((id) => Boolean(dev.copy?.ledger.includes(id))) ||
        candidateIds.some((id) => Boolean(dev.otherCopy?.ledger.includes(id))) ||
        dev.copies.some((cp) => candidateIds.some((id) => cp.ledger.includes(id))) ||
        dev.ops.some((o) => !o.closed && candidateIds.some((id) => Boolean(o.pkg?.ledger.includes(id))));
      if (accessibleOnServer || onThisDevice) continue;
      problems.push(`I14: at rest copy message ${m} on ${d} from before data-line change ${item.changeAt} cannot be found`);
      continue;
    }

    const allowedDevices: readonly DeviceId[] =
      item.ownerDevice === null
        ? DEVICES
        : DEVICES.filter(
            (d) =>
              d === item.ownerDevice ||
              w.devices[d].took.some((k) => candidateIds.some((id) => k.endsWith(`/${id}`))) ||
              candidateIds.some((id) => inSavedCopy(w.devices[d], id)) ||
              Boolean(w.devices[d].copy?.writable && candidateIds.some((id) => w.devices[d].copy!.ledger.includes(id))) ||
              w.devices[d].ops.some((o) => !o.closed && o.conversationId !== 'this' && o.messageId !== null && candidateIds.includes(o.messageId)) ||
              (item.inCloudBefore &&
                w.devices[d].wrote.some((id) => candidateIds.includes(id)) &&
                w.devices[d].returned.some((r) => candidateIds.includes(r.messageId))),
          );

    const onDesktopMsg = allowedDevices.some((d) => {
      const dev = w.devices[d];
      return (
        candidateIds.some((id) => Boolean(dev.copy?.ledger.includes(id))) ||
        dev.copies.some((cp) => candidateIds.some((id) => cp.ledger.includes(id))) ||
        dev.ops.some((o) => !o.closed && candidateIds.some((id) => Boolean(o.pkg?.ledger.includes(id))))
      );
    });
    const onDesktopDraft = allowedDevices.some((d) => {
      const dev = w.devices[d];
      const hasReal = (id: string): boolean => !item.attachments || deviceHasRealFiles(w, d, id);
      const inHeld = dev.held.some((h) => candidateIds.includes(h.messageId) && (!item.attachments || h.files));
      const inRet = dev.returned.some(
        (r) => candidateIds.includes(r.messageId) && (!item.attachments || (r.attachments && r.attachmentsComplete && hasReal(r.messageId))),
      );
      const inSaved = dev.copies.some((cp) =>
        cp.returned.some(
          (r) => candidateIds.includes(r.messageId) && (!item.attachments || (r.attachments && r.attachmentsComplete && hasReal(r.messageId))),
        ),
      );
      const inOpenOp =
        dev.ops.some(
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
          (o.pkg?.rows ?? []).some(
            (r) => candidateIds.includes(r.messageId) && (!item.attachments || r.files || hasReal(r.messageId)),
          ),
      );
      const inNotRunMsg = dev.messages.some(
        (x) =>
          candidateIds.includes(x.messageId) &&
          x.mark === 'notRun' &&
          hasReal(x.messageId),
      );
      const unreplacedStaleCopy =
        dev.conn !== 'home' &&
        dev.copy !== null &&
        dev.copy.linked &&
        !dev.copy.writable &&
        dev.copy.epoch !== s.epoch &&
        (dev.copy.inputs.some(
          (i) =>
            candidateIds.includes(i.messageId) &&
            i.content &&
            i.state !== 'withdrawn' &&
            i.state !== 'done' &&
            !(i.state === 'handed' && i.received) &&
            hasReal(i.messageId),
        ) ||
          dev.copy.sent.some((sn) => candidateIds.includes(sn.messageId) && hasReal(sn.messageId)));
      const unreplacedPendingServer =
        dev.conn !== 'home' &&
        dev.pendingServerInputs.some((p) => candidateIds.includes(p.messageId) && hasReal(p.messageId));
      return inHeld || inRet || inSaved || inOpenOp || inPackedOp || inNotRunMsg || unreplacedStaleCopy || unreplacedPendingServer;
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
          return (
            dev.held.some((h) => candidateIds.includes(h.messageId)) ||
            dev.returned.some((r) => candidateIds.includes(r.messageId)) ||
            dev.copies.some((cp) => cp.returned.some((r) => candidateIds.includes(r.messageId))) ||
            dev.ops.some(
              (o) =>
                !o.closed &&
                (((o.kind === 'createTask' || o.kind === 'followUp') && o.messageId !== null && candidateIds.includes(o.messageId)) ||
                  (o.pkg?.rows ?? []).some((r) => candidateIds.includes(r.messageId))),
            ) ||
            dev.messages.some((x) => candidateIds.includes(x.messageId) && x.mark === 'notRun')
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
 *   1. Main conversation slot (`!dev.knownDeleted` with `dev.copy !== null`, open `queueOps`, `held`, `returned`, or `shownMessages`);
 *   2. Beside-listed cloud conversation (`dev.otherConversation && dev.otherCopy !== null`);
 *   3. Each saved local copy `cp` in `dev.copies` with `ledger`, `returned`, `running`, `goalPaused`, or an open `spawnedOp`.
 * - Non-final items:
 *   - Saved copy `cp`: each draft in `cp.returned`, `cp.running`, and each open `spawnedOp` with `copyId === cp.id`.
 *   - Main slot: each open record in `queueOps(dev)` or `localRun`, each `held` input, each `returned` draft, and each
 *     `dev.messages` entry marked `sending` / `unknown` / `notRun` / `local`.
 *   - Cloud conversation `'this'` when shown on a paired computer: each non-hidden server input in `s.conv.inputs` whose
 *     state is not `'done'`, `'withdrawn'`, or received `'handed'`.
 * - Final state:
 *   - Saved-copy draft or `spawnedOp`: committed in `cp.ledger` or `s.spawned[*].ledger`, explicitly dropped (`dev.gone`),
 *     or `cp` removed by `deleteCopy` (`o.closed === true`).
 *   - Main-slot record/draft/held/message: record closed and message committed in a conversation `ledger` or explicitly
 *     removed (`dev.gone` / `'withdrawn'` / confirmed delete).
 *   - Server input: `'done'`, `'withdrawn'`, or `'handed'` with `received === true`.
 */
function settleCurrentConn(start: World, d: DeviceId): World {
  let w = start;
  for (let round = 0; round < 12; round += 1) {
    const before = stateHash(w);
    const dev = w.devices[d];
    if (dev.held.some((h) => h.state === 'dispatching') || dev.ops.some((o) => !o.closed && o.kind === 'localRun') || dev.copies.some((cp) => cp.running !== null)) {
      w = step(w, { t: 'localStart', d }) ?? w;
      w = step(w, { t: 'localFinish', d }) ?? w;
    }
    w = step(w, { t: 'drive', d }) ?? w;
    w = step(w, { t: 'driveUpload', d }) ?? w;
    if (w.server.up && w.devices[d].conn === 'home') {
      while (w.requests.length > 0) w = step(w, { t: 'serve', n: 0 }) ?? w;
      while (w.replies.length > 0) w = step(w, { t: 'reply', n: 0 }) ?? w;
      for (const type of ['writeFile', 'writeCommit', 'takeSlot', 'grant', 'writeBegin', 'writeFile', 'writeCommit', 'runEnd'] as const) {
        w = step(w, { t: 'event', event: { type } }) ?? w;
      }
    }
    if (stateHash(w) === before) break;
  }
  return w;
}

function localCopyUserActions(d: DeviceId): Action[] {
  return [
    { t: 'cancelToCloud', d },
    { t: 'deleteCopy', d },
    { t: 'sendReturned', d, to: 'local' },
    { t: 'sendReturned', d },
    { t: 'dropReturned', d },
    { t: 'runHere', d },
    { t: 'replaceTask', d },
    { t: 'deleteConversation', d },
    { t: 'retryUpload', d },
  ];
}

const i15LocalCache = new Map<string, string[]>();
const i15AtRestCache = new Map<string, string[]>();
const i15SettledCache = new Map<string, World>();

function i15CoreKey(w: World): string {
  return `${partHash(w.server)}:${partHash(w.devices.A)}:${partHash(w.devices.B)}:${partHash(w.requests)}:${partHash(w.replies)}:${partHash(w.fromSavedCopy)}`;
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

function checkI15Local(w: World): string[] {
  const hasWork = DEVICES.some((d) => {
    const dev = w.devices[d];
    return dev.copies.some(
      (cp) => cp.returned.length > 0 || cp.running !== null || spawnedOps(dev).some((o) => o.copyId === cp.id && o.kind !== 'revoke'),
    );
  });
  if (!hasWork) return [];
  const devSummary = DEVICES.map((d) => {
    const dev = w.devices[d];
    const sp = spawnedOps(dev).map((o) => `${o.id}:${o.kind}:${o.state}:${o.copyId}:${o.asked ? 1 : 0}:${o.resolved ?? ''}`).join(',');
    return `${d}:${dev.conn}:${dev.returned.length}:${partHash(dev.copies)}:${sp}`;
  }).join('|');
  const cacheKey = `${devSummary}:${w.server.up ? 1 : 0}`;
  const cached = i15LocalCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const problems: string[] = [];
  checkingI15 = true;
  try {
    for (const d of DEVICES) {
      const dev0 = w.devices[d];
      const spOps0 = spawnedOps(dev0).filter((o) => o.copyId !== null && o.kind !== 'revoke');
      if (!dev0.copies.some((cp) => cp.returned.length > 0 || cp.running !== null) && spOps0.length === 0) {
        continue;
      }
      if (spOps0.length > 0) {
        const base = settleCurrentConn(w, d);
        const actions = localCopyUserActions(d);
        for (const so of spawnedOps(base.devices[d])) {
          if (so.copyId === null || so.kind === 'revoke') continue;
          const isFinal = (st: World): boolean => {
            const opNow = st.devices[d].ops.find((o) => o.id === so.id);
            return !opNow || opNow.closed || opNow.resolved !== null;
          };
          let resolved = false;
          for (const a1 of actions) {
            const s1 = step(base, a1);
            if (!s1) continue;
            const r1 = settleCurrentConn(s1, d);
            if (isFinal(r1)) {
              resolved = true;
              break;
            }
          }
          if (!resolved) {
            problems.push(`I15: in saved copy ${so.copyId} on ${d}, spawned op ${so.id} (${so.state}) has no user action reaching a final state`);
          }
        }
      }
      for (const cp of dev0.copies) {
        for (const r of cp.returned) {
          const isDraftFinal = (st: World): boolean => {
            const cpNow = st.devices[d].copies.find((c) => c.id === cp.id);
            if (!cpNow) return true;
            return !cpNow.returned.some((x) => x.messageId === r.messageId);
          };
          let resolved = false;
          let dropping: World | null = w;
          for (let k = 0; k < 12 && dropping !== null; k += 1) {
            dropping = step(dropping, { t: 'dropReturned', d });
            if (dropping && isDraftFinal(dropping)) {
              resolved = true;
              break;
            }
          }
          if (!resolved) {
            for (const a1 of localCopyUserActions(d)) {
              if (a1.t === 'deleteCopy' || a1.t === 'deleteConversation') continue;
              const s1 = step(w, a1);
              if (!s1) continue;
              const r1 = settleCurrentConn(s1, d);
              if (isDraftFinal(r1)) {
                resolved = true;
                break;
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
      case 'stop':
        if (w.server.conv.run !== null) pushDirect(a);
        break;
      case 'reclaimHere':
      case 'moveBack':
      case 'followUp':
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
): boolean {
  if (localDrain === 'draft' && preferDevice !== undefined) {
    let cur: World | null = start;
    for (let k = 0; k < 10 && cur !== null; k += 1) {
      cur = step(cur, { t: 'dropReturned', d: preferDevice });
      if (cur && isFinal(cur)) return true;
    }
  } else if (localDrain === 'held' && preferDevice !== undefined) {
    let heldCur: World = start;
    for (let k = 0; k < 8; k += 1) {
      const dispatched = step(heldCur, { t: 'dispatchHeld', d: preferDevice });
      if (dispatched) {
        heldCur = settleForI15(dispatched);
        if (isFinal(heldCur)) return true;
        continue;
      }
      const returned = step(heldCur, { t: 'heldToReturned', d: preferDevice });
      if (returned) {
        const dropped = step(returned, { t: 'dropReturned', d: preferDevice }) ?? returned;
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
      const retStep = step(drainCur, { t: 'returnOp', d: preferDevice });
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
        const disp = step(settled, { t: 'dispatchHeld', d: preferDevice });
        if (disp) {
          settled = settleForI15(disp);
          if (isFinal(settled)) return true;
          const disp2 = step(settled, { t: 'dispatchHeld', d: preferDevice });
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
    isFinal: (st: World) => boolean;
  }> = [];

  const isPairedActive = (d: DeviceId): boolean =>
    s.paired[d] && !w.devices[d].unpaired && w.devices[d].pairing === s.pairing[d];

  const cloudShown =
    c.writer.at !== 'none' &&
    c.writer.at !== 'deleted' &&
    DEVICES.some((d) => {
      const dev = w.devices[d];
      return isPairedActive(d) && !dev.knownDeleted && (Boolean(dev.copy?.linked) || queueOps(dev).length > 0);
    });

  if (cloudShown) {
    for (const inp of c.inputs) {
      if (inp.hidden || inp.state === 'done' || inp.state === 'withdrawn' || (inp.state === 'handed' && inp.received)) continue;
      const pref =
        (inp.holder === 'A' || inp.holder === 'B') && isPairedActive(inp.holder)
          ? inp.holder
          : (inp.sender === 'A' || inp.sender === 'B') && isPairedActive(inp.sender)
            ? inp.sender
            : DEVICES.find((d) => isPairedActive(d));
      const hints: Action[] = [];
      if (pref !== undefined) {
        const contCount = c.requests.filter((r) => r.device === pref && r.kind === 'continue').length;
        if (inp.state === 'interrupted') {
          hints.push(
            { t: 'dropInterrupted', d: pref, messageId: inp.messageId },
            { t: 'resendInterrupted', d: pref, messageId: inp.messageId },
            { t: 'returnInput', d: pref, messageId: inp.messageId },
          );
        } else {
          hints.push(
            { t: 'returnInput', d: pref, messageId: inp.messageId },
            { t: 'raw', d: pref, body: { kind: 'continue', requestId: `${pref}continue${contCount}` } },
          );
        }
      }
      if (c.move && c.move.device !== 'Z' && isPairedActive(c.move.device)) {
        hints.push({ t: 'chooseFolder', d: c.move.device }, { t: 'cancelMove', d: c.move.device });
      }
      items.push({
        desc: `server input ${inp.messageId} (${inp.state})`,
        allowWholeDelete: false,
        preferDevice: pref,
        hints,
        isFinal: (st) => {
          const cur = st.server.conv.inputs.find((x) => x.messageId === inp.messageId);
          return !cur || cur.state === 'done' || cur.state === 'withdrawn' || (cur.state === 'handed' && cur.received);
        },
      });
    }
  }

  for (const d of DEVICES) {
    const dev = w.devices[d];
    for (const o of [...queueOps(dev), ...spawnedOps(dev)]) {
      const hints: Action[] = [];
      if (o.state === 'blocked') hints.push({ t: 'retryUpload', d });
      if (o.state === 'needsFolder') hints.push({ t: 'chooseFolder', d }, { t: 'cancelMove', d });
      if (o.kind === 'followUp') {
        const contCount = c.requests.filter((r) => r.device === d && r.kind === 'continue').length;
        hints.push({ t: 'returnOp', d }, { t: 'raw', d, body: { kind: 'continue', requestId: `${d}continue${contCount}` } });
      }
      if (o.kind === 'toCloud') hints.push({ t: 'cancelToCloud', d });
      if (o.kind === 'toDevice') hints.push({ t: 'chooseFolder', d }, { t: 'cancelMove', d });
      if (o.kind === 'createTask') {
        if (o.conversationId !== 'this') hints.push({ t: 'cancelToCloud', d }, { t: 'deleteCopy', d });
        else hints.push({ t: 'runHere', d });
      }
      if (c.move && c.move.device !== 'Z' && isPairedActive(c.move.device)) {
        hints.push({ t: 'chooseFolder', d: c.move.device }, { t: 'cancelMove', d: c.move.device });
      }
      items.push({
        desc: `open op ${o.id} (${o.kind}, ${o.state}) on ${d}`,
        allowWholeDelete: o.kind === 'deleteConversation' || o.conversationId !== 'this',
        preferDevice: d,
        hints,
        isFinal: (st) => Boolean(st.devices[d].ops.find((x) => x.id === o.id)?.closed),
      });
    }
    for (const h of dev.held) {
      items.push({
        desc: `held input ${h.messageId} on ${d}`,
        allowWholeDelete: false,
        preferDevice: d,
        localDrain: 'held',
        isFinal: (st) =>
          !st.devices[d].held.some((x) => x.messageId === h.messageId) &&
          !st.devices[d].returned.some((x) => x.messageId === h.messageId) &&
          (Boolean(st.devices[d].copy?.ledger.includes(h.messageId)) ||
            st.server.conv.ledger.includes(h.messageId) ||
            st.devices[d].gone.includes(h.messageId)),
      });
    }
    for (const r of dev.returned) {
      items.push({
        desc: `returned draft ${r.messageId} on ${d}`,
        allowWholeDelete: false,
        preferDevice: d,
        localDrain: 'draft',
        isFinal: (st) => !st.devices[d].returned.some((x) => x.messageId === r.messageId),
      });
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
      if (!canReachFinalI15(w, item.isFinal, item.allowWholeDelete, item.preferDevice, item.hints, item.localDrain)) {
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
  const wasInside = insideSettle;
  insideSettle = true;
  try {
    return settleInner(start, memo);
  } finally {
    insideSettle = wasInside;
  }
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
    for (const type of ['writeFile', 'writeCommit', 'takeSlot', 'grant', 'writeBegin', 'writeFile', 'writeCommit', 'runEnd', 'goalNext', 'moveReady'] as const) {
      go({ t: 'event', event: { type } });
    }
    for (const d of DEVICES) {
      const devBeforeSync = w.devices[d];
      const sc = w.server.conv;
      const listAlreadyCurrent =
        devBeforeSync.conn === 'home' &&
        !devBeforeSync.unpaired &&
        w.server.paired[d] &&
        devBeforeSync.pairing === w.server.pairing[d] &&
        devBeforeSync.listed !== null &&
        devBeforeSync.listed.exists === (sc.writer.at !== 'none') &&
        devBeforeSync.listed.now.seq === sc.seq &&
        devBeforeSync.listed.now.contentRevision === sc.contentRevision &&
        devBeforeSync.listed.now.locationRevision === sc.locationRevision &&
        devBeforeSync.listed.now.paused === sc.paused &&
        devBeforeSync.listed.now.deleted === (sc.writer.at === 'deleted') &&
        queueOps(devBeforeSync).length === 0 &&
        (devBeforeSync.copy === null || !devBeforeSync.copy.linked || copyCurrent(devBeforeSync));
      if (!listAlreadyCurrent) {
        go({ t: 'list', d });
        flush();
      }
      for (let i = 0; i < 3; i += 1) {
        if (!wantsRead(w.devices[d]) && acknowledgement(w.devices[d]) === null) break;
        go({ t: 'read', d });
        flush();
      }
      for (const t of ['mirror', 'drive', 'driveUpload'] as const) {
        go({ t, d });
        flush();
      }
      // A run here starts and ends only with a run record or a message being dispatched.
      const dev = w.devices[d];
      if (dev.held.some((h) => h.state === 'dispatching') || dev.ops.some((o) => !o.closed && o.kind === 'localRun') || dev.copies.some((cp) => cp.running !== null)) {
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
    if (quiet && w.server.conv.move?.stage === 'ready') {
      const mv = w.server.conv.move;
      const moverDriving =
        mv.device !== 'Z' &&
        w.server.paired[mv.device] &&
        !w.devices[mv.device].unpaired &&
        w.devices[mv.device].pairing === w.server.pairing[mv.device] &&
        w.devices[mv.device].ops.some((o) => !o.closed && o.kind === 'toDevice' && o.requestId === mv.requestId);
      if (!moverDriving) {
        go({ t: 'event', event: { type: 'advance', by: DAY } });
        after = stateHash(w);
        quiet = after === before;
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
      dev.held.some((h) => h.state === 'dispatching') ||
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
      if (options.lines && dev.conn === 'home' && dev.copies.some((cp) => cp.returned.length > 0)) {
        list.push({ t: 'sendReturned', d, to: 'cloud' });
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
    for (const m of dev.messages) if (m.attachments) list.push({ t: 'moveOriginal', d, messageId: m.messageId });
    if (room) for (const t of ['drive', 'driveUpload', 'list', 'read', 'mirror', 'reclaimHere'] as const) list.push({ t, d });
    list.push({ t: 'connect', d, to: 'off' }, { t: 'connect', d, to: 'home' });
    if (c.writer.at === 'cloud' && s.up) {
      const count = (kind: string): number => c.requests.filter((r) => r.device === d && r.kind === kind).length;
      list.push({ t: 'raw', d, body: { kind: 'pause', requestId: `${d}pause${count('pause')}` } });
      list.push({ t: 'raw', d, body: { kind: 'continue', requestId: `${d}continue${count('continue')}` } });
      if (c.goal === 'none') list.push({ t: 'raw', d, body: { kind: 'goalSet', requestId: `${d}goal${count('goalSet')}`, messageId: `${d}G${count('goalSet')}` } });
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
    if (s.backup === null || partHash(s.backup.conv) !== partHash(c)) list.push({ t: 'event', event: { type: 'backup' } });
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
