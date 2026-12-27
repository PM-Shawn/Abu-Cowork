import { existsSync, linkSync, readFileSync, rmSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { getI18n } from '@/i18n';
import { join } from 'node:path';
import { handoffPayload, methods, packageDigestSource, RpcErrorCode, type CommandKind, type MovedInputs } from '@abu/protocol';
import { z } from 'zod';
import { sanitizeGoalState } from '@/core/goal/goalTypes';
import { projectLedger } from '@/core/session/ledgerReader';
import { latestRunRow, UNFINISHED_RUN_STATES } from '@/core/session/loadedMessageSanitizer';
import { lastUserMessageAt } from '@/core/session/conversationActivity';
import type { EventLog } from '../link/events';
import { RetryableRpcFailure, RpcFailure } from '../link/rpcFailure';
import { FailureAnswer, type MethodRouter, type Session } from '../link/session';
import { releaseToCloud } from '../store/devices';
import { DATA_EPOCH_SQL, locationRevisionKey } from '../store/settings';
import { fatal, pendingWork, SQLiteFailure, StorageFailure, type Store } from '../store/store';
import { joinMoved, takeMovedFiles } from './broughtInputs';
import { Conclusion, UnrecordedAnswer } from './commandAnswers';
import { recordedCommand } from './conversationLog';
import { refusalCodeOf, type CommandTarget } from './deviceCommands';
import { conversationNow, isDeleted, locationRevision } from './conversationNow';
import { isStoppingWork, stoppedExperts } from './queue';
import type { RunService } from './runs';
import { conversationDirectory, makeDirectory, RUN_STATE_FILENAME } from './runState';
import { unsavedInput } from './startFile';
import { entryTeamId, requireTeam } from './teams';
import { INCOMING, removeAfterCommit, renameAfterCommit, requireFinishedFileOps } from './fileOps';
import { GOAL_FILENAME, readConversationGoal } from './goals';
import { handoffCheckpoint, heldRun, heldRunKey,restoreHeldRun, stagedLedger } from './heldRuns';
import { movedPosition, recordOf } from './inputRecords';
import { holdOf, inputOfRun } from './inputs';
import { checkMirrorQuota, conversationEntry, conversationFileSize, mirrorFitsQuota, mirrorStorageSize, recordMirrorCursor, writeConversationFile } from './mirrors';
import { movedImageEdits, takeMovedImageEdits } from './movedImageEdits';
import { movedResults, readMovedResult, takeMovedResults } from './movedResults';
import { portableStep } from './movedStep';
import {
  activeHandoff, clearMove, closeMove, moveStageOf, nextPackageVersion, openMove, packageVersion, pendingHandoff, pendingKey, readyKey, readyMove, refusalKey,
  reservationKey, stagedFiles, type MoveEnd,
} from './moves';
import { LAST_ENDED_RUN_SQL, rejectReservedConversationId, takeUpload, takeUploadedFolder, workspaceDirectory } from './workspaces';

type Bundle = z.output<typeof methods['handoff.toCloud']['params']>['package'];
type Changes = z.output<typeof methods['results.changes']['result']>['changes'];
const continuation = 'The conversation has moved. Continue from the last completed step without repeating completed work.';
const completedKey = (id: string) => 'handoff:completed:' + id;
const PENDING_LIMIT = 20;
const PENDING_PAGE_SIZE = 5;
const HANDOFF_LIMIT_BYTES = 64 * 1024 ** 2;
const HANDOFF_CHUNK_BYTES = 8 * 1024 ** 2;

function storageFull(error: unknown): boolean {
  return error instanceof Error && (('code' in error && (error.code === 'ENOSPC' || error.code === 'SQLITE_FULL' || error.code === RpcErrorCode.diskFull))
    || ('errcode' in error && typeof error.errcode === 'number' && (error.errcode & 255) === 13));
}

/**
 * A restored backup ends every move back it recorded unfinished, within the caller's
 * transaction: held runs return to the state they had, and the computer that asked gets
 * `cancelled` when it completes.
 */
export function revokeAllHandoffs(store: Store): void {
  const prefix = pendingKey('');
  for (const row of store.db.prepare('SELECT key FROM settings WHERE substr(key,1,?)=?').all(prefix.length, prefix)) {
    const id = String(row.key).slice(prefix.length);
    closeMove(store, id, { move: 'superseded' }, () => restoreHeldRun(store, id));
  }
}

function increaseRevision(store: Store, id: string, deviceId: string) {
  store.db.prepare(`INSERT INTO settings(key,value,updated_at,updated_by_device_id) VALUES(?,?,?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at,updated_by_device_id=excluded.updated_by_device_id`)
    .run(locationRevisionKey(id), String(locationRevision(store, id) + 1), store.now(), deviceId);
}

function read(directory: string, name: string): string | null {
  const file = join(directory, name);
  return existsSync(file) ? readFileSync(file, 'utf8') : null;
}

function alreadyHandled(): never {
  throw new RpcFailure(RpcErrorCode.alreadyHandled, 'The conversation location has already changed');
}

function invalidSender(): never {
  throw new RpcFailure(RpcErrorCode.invalidParams, 'Invalid sending computer');
}

/** A run that ended with no worker left, as one stopped while it waited, is interrupted in the moved ledger. */
function endedLedger(store: Store, ledger: string): string {
  const latest = latestRunRow(projectLedger({ ledgerText: ledger }).messages);
  if (!latest || !UNFINISHED_RUN_STATES.has(latest.runState)) return ledger;
  return ledger + JSON.stringify({ ...latest, runState: 'interrupted', runEndedAt: store.now() }) + '\n';
}

/**
 * The conversation with its files. A `move` ends in a step another place can go on from, and lists the
 * messages that wait beside the files; a `copy` shows the message no worker has saved yet among the
 * others; `saved` is what the files hold.
 */
export function conversationBundle(store: Store, service: RunService, id: string, purpose: 'move' | 'copy' | 'saved'): Bundle {
  const preparing = purpose === 'move';
  const dir = conversationDirectory(store.dataDir, id);
  const meta = service.goals.reader.getIndexEntry(id);
  if (!meta) throw new RpcFailure(RpcErrorCode.notFound, 'Conversation not found');
  const jsonFile = (name: string) => JSON.parse(read(dir, name) ?? 'null');
  const snapshot = read(dir, 'stream-snapshot.json');
  const savedLedger = read(dir, 'messages.jsonl') ?? '';
  const input = purpose === 'copy'
    ? unsavedInput(store, id, projectLedger({ ledgerText: savedLedger, snapshotText: snapshot }).messages) : undefined;
  const currentLedger = input
    ? `${savedLedger}${savedLedger && !savedLedger.endsWith('\n') ? '\n' : ''}${JSON.stringify(input)}\n` : savedLedger;
  const active = service.activeRun(id);
  const progress = preparing && active ? read(dir, RUN_STATE_FILENAME) : null;
  const step = active && progress
    ? portableStep(store, { conversationId: id, runId: active.id, stopped: stoppedExperts(active) },(JSON.parse(progress) as { state: Parameters<typeof portableStep>[2] }).state, currentLedger)
    : undefined;
  const held = store.db.prepare('SELECT 1 FROM settings WHERE key=?').get(heldRunKey(id));
  const ledger = step?.ledger ?? (preparing && !active && !held ? endedLedger(store, currentLedger) : currentLedger);
  const { messages } = projectLedger({ ledgerText: ledger, snapshotText: snapshot });
  // A conversation a computer gave back to the cloud has no run settings: it takes those a new
  // task gets now, in its package and in the index entry of its copies alike.
  const permissionMode = meta.permissionMode ?? service.defaultRunSettings({ permissionMode: true, model: false })?.permissionMode;
  if (permissionMode === undefined) throw new RetryableRpcFailure(RpcErrorCode.requestConflict, 'No computer has synced the run settings yet');
  const storedIndex = jsonFile('index.json');
  const storedEntry: Record<string, unknown> = { ...(storedIndex && conversationEntry(id, storedIndex)) };
  // The team can have been taken away since the computer sent its entry.
  delete storedEntry.teamId;
  const entry = { ...storedEntry, ...meta, permissionMode,
    messageCount: messages.length, lastUserMessageAt: lastUserMessageAt(messages) ?? null };
  const savedPlan = step?.plan ?? jsonFile('handoff-plan.json');
  const laterMessages = savedPlan?.ledgerChars > 0 && savedPlan.ledgerChars <= ledger.length
    ? projectLedger({ ledgerText: ledger.slice(savedPlan.ledgerChars) }).messages : messages;
  const latestSteps = laterMessages.findLast(message => Array.isArray(message.plannedSteps))?.plannedSteps;
  const plan = latestSteps ? { todos: latestSteps, plannedSteps: latestSteps } : savedPlan ?? { todos: [], plannedSteps: [] };
  const queuedInputs = preparing ? service.transferableInputs(id) : service.pendingHandoffInputs(id);
  return methods['handoff.toCloud'].params.shape.package.parse({
    formatVersion: 1, files: { 'index.json': { version: 1, entries: { [id]: entry } }, 'messages.jsonl': ledger,
      'checkpoint.json': jsonFile('checkpoint.json'), 'stream-snapshot.json': snapshot && JSON.parse(snapshot) },
    goal: meta.goal ? { state: meta.goal, armed: service.goals.activations.get(id)?.armed === true } : null,
    todos: plan.todos, plannedSteps: plan.plannedSteps, permissionMode,
    ...(queuedInputs.length ? { queuedInputs } : {}),
  });
}

export function registerHandoffMethods(router: MethodRouter, store: Store, service: () => RunService, events: EventLog,
  changes: (id: string) => Promise<Changes>) {
  const finished = ({ conversationId }: { conversationId: string }) => {
    rejectReservedConversationId(conversationId);
    requireFinishedFileOps(store, conversationId);
  };
  for (const method of ['handoff.readCopy', 'handoff.toCloud', 'handoff.pending.read', 'handoff.pending.readResult','handoff.toDevice.request', 'handoff.cancel',
    'handoff.reclaim', 'handoff.release', 'handoff.toDevice.complete', 'handoff.toDevice.revoke', 'handoff.toCloud.revoke'] as const) router.guard(method, finished);
  const bundle = (id: string, preparing = false) => conversationBundle(store, service(), id, preparing ? 'move' : 'copy');

  router.register('handoff.settle', ({ conversationId, locationRevision: base, requestId }, { device }) => store.transaction(() => {
    rejectReservedConversationId(conversationId);
    // The computer writes the conversation again only where no other place can: when the server
    // shows it on that computer, or when the transfer certainly did not happen.
    const place = (id: string) => store.db.prepare('SELECT location,device_id FROM conversations WHERE id=? AND deleted_at IS NULL').get(id);
    const onCaller = (row: ReturnType<typeof place>) => row?.location === 'device' && row.device_id === device.deviceId;
    const receipt = store.db.prepare('SELECT state,conversation_id FROM handoff_receipts WHERE device_id=? AND request_id=?').get(device.deviceId, requestId);
    if (receipt) {
      const row = place(String(receipt.conversation_id));
      // An accepted transfer whose conversation is gone, or back on this computer, leaves it with the computer.
      const state = receipt.state === 'accepted' && (!row || onCaller(row)) ? 'abandoned' : receipt.state;
      return methods['handoff.settle'].result.parse({ state });
    }
    // No receipt: the request never arrived, or its receipt expired. A deleted conversation, one
    // on this computer, and one at no later location revision than the transfer's stay with the
    // computer, and the receipt refuses a late copy of the request. Past that revision the
    // conversation went on elsewhere (the cloud, or another computer), and the computer's copy
    // stays read-only.
    const row = place(conversationId);
    if (row && !onCaller(row) && locationRevision(store, conversationId) > base) return { state: 'accepted' as const };
    store.db.prepare("INSERT INTO handoff_receipts(device_id,request_id,state,conversation_id,created_at) VALUES(?,?,'abandoned',?,?)")
      .run(device.deviceId, requestId, conversationId, store.now());
    return { state: 'abandoned' as const };
  }));

  const idleMs = 5 * 60_000;
  interface Copy { conversationId: string; data: Buffer; nextOffset: number; expires: number; timer: NodeJS.Timeout }
  const copies = new WeakMap<Session, Map<string, Copy>>();
  router.register('handoff.readCopy', (params, { device, session }) => {
    const { conversationId: id, offset } = params;
    // A conversation the server's automations started belongs to no computer: every computer shows a copy of it.
    const owned = store.db.prepare(`SELECT id FROM conversations WHERE id=? AND location='cloud' AND (origin_device_id=? OR origin_device_id IS NULL)
      AND deleted_at IS NULL`).get(id, device.deviceId);
    if (!owned) throw new RpcFailure(RpcErrorCode.notFound, 'This computer has no cloud copy of the conversation');
    const active = copies.get(session) ?? new Map<string, Copy>();
    for (const [key, copy] of active) {
      if (copy.expires <= store.now()) { clearTimeout(copy.timer); active.delete(key); }
    }
    const snapshotId = 'snapshotId' in params ? params.snapshotId : randomUUID();
    let snapshot = active.get(snapshotId);
    if (!offset) {
      if (active.size >= PENDING_LIMIT) throw new RpcFailure(RpcErrorCode.invalidRequest, 'Too many open conversation copies');
      snapshot = { conversationId: id, data: Buffer.from(JSON.stringify(bundle(id).files)), nextOffset: 0, expires: 0,
        timer: setTimeout(() => active.delete(snapshotId), idleMs).unref() };
    }
    if (!snapshot || snapshot.conversationId !== id) throw new RpcFailure(RpcErrorCode.notFound, 'The conversation snapshot has expired');
    if (snapshot.nextOffset !== offset) throw new RpcFailure(RpcErrorCode.invalidParams, 'Invalid copy offset');
    const part = snapshot.data.subarray(offset, offset + HANDOFF_CHUNK_BYTES);
    snapshot.nextOffset += part.length;
    const nextOffset = snapshot.nextOffset < snapshot.data.length ? snapshot.nextOffset : null;
    if (nextOffset === null) { clearTimeout(snapshot.timer); active.delete(snapshotId); }
    else {
      snapshot.expires = store.now() + idleMs;
      snapshot.timer.refresh();
      active.set(snapshotId, snapshot);
    }
    copies.set(session, active);
    return { data: part.toString('base64'), nextOffset, snapshotId };
  });

  router.registerCommand('handoff.toCloud', ({ conversationId, clientRequestId }, { device }) => ({
    conversationId, kind: 'toCloud',
    refusalOf: error => {
      console.error('[handoff] Transfer failed:', error);
      return new RpcFailure(RpcErrorCode.internalError, 'Cloud handoff failed');
    },
    recorded: accepted => {
      store.db.prepare('INSERT OR IGNORE INTO handoff_receipts(device_id,request_id,state,conversation_id,created_at) VALUES(?,?,?,?,?)')
        .run(device.deviceId, clientRequestId, accepted ? 'accepted' : 'rejected', conversationId, store.now());
    },
  }), (params, { device }) => {
    const { conversationId: id, package: packet, origin, uploadId, manifestDigest, packageSha256 } = params;
    const recorded = packageSha256 !== undefined;
    if (store.db.prepare('SELECT 1 FROM handoff_receipts WHERE device_id=? AND request_id=?').get(device.deviceId, params.clientRequestId)) {
      throw new RpcFailure(RpcErrorCode.alreadyHandled, 'This handoff request was already settled');
    }
    if (recorded) {
      if (createHash('sha256').update(packageDigestSource(packet)).digest('hex') !== packageSha256.toLowerCase()) {
        throw new RpcFailure(RpcErrorCode.invalidParams, 'The package is not the one its digest names');
      }
      if (uploadId !== undefined && manifestDigest === undefined) throw new RpcFailure(RpcErrorCode.invalidParams, 'The uploaded folder has no digest');
    }
    const meta = conversationEntry(id, packet.files['index.json']);
    if (locationRevision(store, id) !== params.locationRevision) alreadyHandled();
    const row = store.db.prepare('SELECT id, location, device_id, deleted_at FROM conversations WHERE id=? COLLATE NOCASE').get(id);
    if (isDeleted(store, id) || (row && (row.id !== id || row.location !== 'device' || row.device_id !== device.deviceId))) alreadyHandled();
    if (origin.deviceId !== device.deviceId || device.type !== 'desktop') invalidSender();
    const model = service().handoffModel(meta.model);
    const teamId = entryTeamId(meta);
    if (teamId !== null) requireTeam(store, teamId);
    const goal = packet.goal && sanitizeGoalState(packet.goal.state);
    if (packet.goal && !goal) throw new RpcFailure(RpcErrorCode.invalidParams, 'Invalid conversation goal');
    const ledger = packet.files['messages.jsonl'];
    const { messages, corruptCount } = projectLedger({ ledgerText: ledger, snapshotText: null });
    if (corruptCount) throw new RpcFailure(RpcErrorCode.invalidParams, 'Invalid conversation ledger');
    const moved = joinMoved(store, id, (recorded ? packet.inputs : undefined) ?? { hold: 'none', records: [], positions: [] });
    if ('mismatch' in moved) {
      const { mismatch: record } = moved;
      throw new UnrecordedAnswer(() => ({ outcome: 'recordMismatch', record, replayed: false, now: conversationNow(store, device.deviceId, id) }));
    }
    if (uploadId) {
      if (recorded) takeUploadedFolder(store, device.deviceId, id, { uploadId, manifestDigest });
      else if (!takeUpload(store, device.deviceId, uploadId, id)) throw new RpcFailure(RpcErrorCode.invalidParams, 'Upload unavailable');
    } else makeDirectory(workspaceDirectory(store.dataDir, 'empty', id));
    const saved = new Set(messages.filter(message => message.role === 'user').map(message => message.id));
    const waiting = moved.inputs.filter(({ record: { messageId } }) => !saved.has(messageId) && !saved.has(`steer-${messageId}`));
    takeMovedFiles(store, id, uploadId, waiting);
    const dir = conversationDirectory(store.dataDir, id);
    makeDirectory(dir, 0o700);
    const locationNote = { id: randomUUID(), role: 'system', isSystem: true, content: getI18n().cloudRun.movedToCloud, timestamp: store.now(), plannedSteps: packet.plannedSteps };
    // The files replace the conversation's (a mirror of a conversation that was on the computer) once
    // the transfer commits; a transfer that rolls back removes the ones it wrote once its refusal commits.
    const written: string[] = [];
    store.afterRollback(() => removeAfterCommit(store, id, written));
    const placed = recorded ? takeMovedResults(store, id, uploadId, packet.files, written) : packet.files;
    const previous = placed['messages.jsonl'].trimEnd();
    const transferredLedger = (previous ? previous + '\n' : '') + JSON.stringify(locationNote) + '\n';
    const files: Record<string, string | null> = Object.fromEntries(Object.entries(placed)
      .map(([name, contents]) => [name, typeof contents === 'string' || contents === null ? contents : JSON.stringify(contents)]));
    files['messages.jsonl'] = transferredLedger;
    files['handoff-plan.json'] = JSON.stringify({ todos: packet.todos, plannedSteps: packet.plannedSteps, ledgerChars: transferredLedger.length });
    files[GOAL_FILENAME] = goal ? JSON.stringify(goal) : null;
    for (const [name, contents] of Object.entries(files)) {
      if (contents === null) {
        removeAfterCommit(store, id, [name]);
        continue;
      }
      written.push(name + INCOMING, name + INCOMING + '.new');
      writeConversationFile(dir, name + INCOMING, contents);
      renameAfterCommit(store, id, name + INCOMING, name);
    }
    store.db.prepare(`INSERT INTO conversations (id,title,location,location_epoch,origin_device_id,origin_path,workspace_kind,workspace_id,permission_mode,model,team_id,status,created_at,updated_at)
      VALUES (?,?,'cloud',${DATA_EPOCH_SQL},?,?,?,?,?,?,?,'queued',?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,location='cloud',
      location_epoch=excluded.location_epoch,device_id=NULL,
      origin_device_id=excluded.origin_device_id,origin_path=excluded.origin_path,workspace_kind=excluded.workspace_kind,workspace_id=excluded.workspace_id,
      permission_mode=excluded.permission_mode,model=excluded.model,team_id=excluded.team_id,context_usage=NULL,updated_at=excluded.updated_at,
      applied_run_id=${LAST_ENDED_RUN_SQL}`)
      .run(id, meta.title, device.deviceId, origin.path ?? null, uploadId ? 'upload' : 'empty', uploadId ?? id, packet.permissionMode, JSON.stringify(model), teamId, meta.createdAt, store.now());
    store.db.prepare('DELETE FROM conversation_mirrors WHERE conversation_id=?').run(id);
    increaseRevision(store, id, device.deviceId);
    service().goals.receive(id, goal ?? null, packet.goal?.armed === true);
    const broughtBy = { deviceId: device.deviceId, requestId: params.clientRequestId, kind: 'toCloud' as const };
    if (!recorded) {
      service().queueHandoffInputs(id, packet.queuedInputs ?? [], continuation, broughtBy);
      return { ok: true };
    }
    takeMovedImageEdits(store, id, waiting);
    service().bringInputs(id, moved.inputs, { hold: packet.inputs?.hold ?? 'none', saved, ...(packet.unfinishedTurn && { continuation }) }, broughtBy);
    // The file that is installed after the commit holds the goal as the messages left it.
    if (goal) writeConversationFile(dir, GOAL_FILENAME + INCOMING, JSON.stringify(readConversationGoal(store, id)!.state));
    return new Conclusion({ ok: true, locationRevision: locationRevision(store, id) });
  });
  router.registerCommand('handoff.toCloud.revoke', ({ conversationId, targetRequestId }) => ({
    conversationId, kind: 'toCloud.revoke', targetRequestId,
  }), ({ conversationId: id, targetRequestId }, { device: { deviceId } }) => {
    const asked = recordedCommand(store, deviceId, targetRequestId);
    if (!asked) return new Conclusion({ target: 'neverReceived' });
    if (asked.kind !== 'toCloud' || asked.conversationId !== id) {
      throw new RpcFailure(RpcErrorCode.invalidParams, 'That request did not give the conversation to the cloud');
    }
    return new Conclusion({ target: refusalCodeOf(asked.outcome) === undefined ? 'accepted' : 'refused' });
  });

  function savePackage(id: string, data: Buffer): void {
    store.db.prepare('DELETE FROM handoff_packages WHERE conversation_id=?').run(id);
    const insert = store.db.prepare('INSERT INTO handoff_packages(conversation_id,offset,data) VALUES (?,?,?)');
    for (let offset = 0; offset < data.length; offset += HANDOFF_CHUNK_BYTES) {
      insert.run(id, offset, data.subarray(offset, offset + HANDOFF_CHUNK_BYTES));
    }
  }

  /**
   * Fixes the package: the boundary's ledger with the messages that go along, and the goal with the
   * clock settled at worker exit. False when it does not fit.
   */
  function finishPackage(id: string): boolean {
    const chunks = store.db.prepare('SELECT data FROM handoff_packages WHERE conversation_id=? ORDER BY offset').all(id);
    const bytes = Buffer.concat(chunks.map(row => row.data as Uint8Array));
    const payload = handoffPayload.parse(JSON.parse(bytes.toString('utf8')));
    const current = readConversationGoal(store, id);
    const index = payload.package.files['index.json'];
    const entries = z.record(z.string(), z.looseObject({})).parse(index.entries);
    if (current) entries[id].goal = current.state;
    else delete entries[id].goal;
    const rows = service().movingInputs(id);
    const inputs: MovedInputs = { hold: holdOf(store, id), records: rows.map(row => recordOf(store, row)), positions: rows.map(movedPosition) };
    const version = nextPackageVersion(store, id);
    // The turn the move stopped goes on there, unless its message goes along or it is a round of the goal.
    const held = heldRun(store, id);
    const turn = held && inputOfRun(store, held.runId);
    const unfinished = turn && !(turn.hidden && turn.goal_id) && !rows.some(row => row.message_id === turn.message_id);
    const packet = { ...payload.package, files: { ...payload.package.files, 'index.json': { ...index, entries } }, inputs,
      ...(unfinished && { unfinishedTurn: true }),
      goal: current ? { state: current.state, armed: current.activation?.armed === true } : null };
    const updated = Buffer.from(JSON.stringify(handoffPayload.parse({
      ...payload, handoffId: payload.requestId, packageVersion: version, package: packet,
    })));
    if (updated.length > HANDOFF_LIMIT_BYTES) return false;
    savePackage(id, updated);
    readyMove(store, id, inputs, version);
    return true;
  }

  async function stage(id: string, requestId: string) {
    if (pendingHandoff(store, id)?.id !== requestId) return false;
    if (store.db.prepare('SELECT value FROM settings WHERE key=?').get(readyKey(id))?.value === 'staged') return true;
    const directory = conversationDirectory(store.dataDir, id);
    const files = mirrorStorageSize(directory) <= HANDOFF_LIMIT_BYTES ? await changes(id) : null;
    const pending = pendingHandoff(store, id);
    if (pending?.id !== requestId) return false;
    const identity = { conversationId: id, deviceId: pending.deviceId, requestId };
    const bytes = mirrorStorageSize(directory);
    if (hasUnknownOutcome(id)) throw new RpcFailure(RpcErrorCode.outcomeUnknown, getI18n().cloudRun.deviceOutcomeUnknown);
    const packet = files && bytes <= HANDOFF_LIMIT_BYTES ? bundle(id, true) : null;
    if (!packet) throw new RpcFailure(RpcErrorCode.diskFull, 'The conversation package exceeds its storage limit');
    const results = movedResults(store, id, packet.files);
    const imageEdits = movedImageEdits(store, id, packet.files);
    const payload = JSON.stringify(handoffPayload.parse({ ...identity, package: packet, changes: files, results, ...(imageEdits.length && { imageEdits }) }));
    const reserved = bytes + Buffer.byteLength(packet.files['messages.jsonl']);
    if (Buffer.byteLength(payload) > HANDOFF_LIMIT_BYTES || !mirrorFitsQuota(store, pending.deviceId, id, reserved)) {
      throw new RpcFailure(RpcErrorCode.diskFull, 'The conversation package exceeds its storage limit');
    }
    const data = Buffer.from(payload);
    makeDirectory(directory, 0o700);
    for (const name of stagedFiles(requestId)) rmSync(join(directory, name), { force: true });
    writeConversationFile(directory, stagedLedger(requestId), packet.files['messages.jsonl']);
    const staged = join(directory, stagedLedger(requestId));
    linkSync(staged, staged + '.install');
    if (service().activeRun(id)?.state === 'running') linkSync(join(directory, RUN_STATE_FILENAME), join(directory, handoffCheckpoint(requestId)));
    store.transaction(() => {
      savePackage(id, data);
      const update = store.db.prepare('UPDATE settings SET value=? WHERE key=?');
      update.run(String(reserved), reservationKey(id));
      update.run('staged', readyKey(id));
    });
    return true;
  }

  const preparations = new Map<string, Promise<void>>();
  function prepare(id: string, requestId: string) {
    const token = JSON.stringify([id, requestId]);
    if (!preparations.has(token)) {
      /** `failed`: why there is no package, and the notice `handoff.pending` gives of it. */
      const publish = (failed?: { moveCode: RpcErrorCode; notice: string }) => {
        const pending = activeHandoff(store, id);
        if (pending?.id !== requestId) return;
        store.transaction(() => {
          const failure = failed ?? (finishPackage(id) ? undefined : { moveCode: RpcErrorCode.diskFull, notice: 'diskFull' });
          if (failure) {
            closeMove(store, id, { move: 'failed', moveCode: failure.moveCode }, () => service().restoreHandoffRun(id), { notice: failure.notice });
            service().cancelHandoff(id);
          } else store.db.prepare("UPDATE settings SET value='ready' WHERE key=?").run(readyKey(id));
          events.publishEvent('handoff.pendingChanged', id, { conversationId: id, deviceId: pending.deviceId, requestId });
        });
      };
      let staged: Promise<boolean> | undefined;
      const reserve = () => staged ??= stage(id, requestId).then(undefined, (error: unknown) => {
        // Staging runs after the RPC reply. A rolled-back SQLite write keeps its disk error in cause.
        if (storageFull(error instanceof SQLiteFailure ? error.cause : error)) publish({ moveCode: RpcErrorCode.diskFull, notice: 'diskFull' });
        else if (error instanceof StorageFailure) throw error;
        else {
          publish({
            moveCode: error instanceof RpcFailure ? error.code : RpcErrorCode.internalError,
            notice: JSON.stringify({ message: error instanceof Error ? error.message : String(error) }),
          });
        }
        return false;
      });
      const work = service().stopForHandoff(id, reserve).then(stopped => {
        if (stopped) publish();
      }).finally(() => preparations.delete(token));
      preparations.set(token, work);
    }
    return preparations.get(token)!;
  }

  function readyState(id: string) {
    const row = store.db.prepare('SELECT value FROM settings WHERE key=?').get(readyKey(id));
    const value = String(row?.value ?? 'preparing');
    if (value.startsWith('{')) return { state: 'failed' as const, message: z.object({ message: z.string() }).parse(JSON.parse(value)).message };
    return { state: value === 'staged' ? 'preparing' as const : z.enum(['preparing', 'ready', 'diskFull']).parse(value) };
  }

  function preparePending(id: string, requestId: string): void {
    prepare(id, requestId).then(undefined, fatal);
  }

  router.register('handoff.pending', ({ after }, { device, afterReply }) => {
    const prefix = pendingKey('');
    const rows = store.db.prepare(`SELECT key,value FROM settings WHERE key LIKE ? AND key>? AND updated_by_device_id=?
      ORDER BY key LIMIT ?`).all(prefix + '%', pendingKey(after ?? ''), device.deviceId, PENDING_PAGE_SIZE + 1);
    const items = rows.slice(0, PENDING_PAGE_SIZE).map(row => {
      const conversationId = String(row.key).slice(prefix.length);
      const requestId = String(row.value);
      const state = readyState(conversationId);
      if (state.state === 'preparing') afterReply(() => preparePending(conversationId, requestId));
      return { conversationId, requestId, ...state };
    });
    return { items, nextAfter: rows.length > PENDING_PAGE_SIZE ? items[items.length - 1].conversationId : null };
  });

  const reading = new WeakSet<Session>();
  /** Refuses to give what belongs to a package but to the computer the conversation moves to, once it is ready. */
  function requireReadyPackage(id: string, requestId: string, deviceId: string): void {
    const pending = pendingHandoff(store, id);
    if (pending?.deviceId !== deviceId || pending.id !== requestId) {
      throw new RpcFailure(RpcErrorCode.notFound, 'No pending transfer matches this request');
    }
    const { state } = readyState(id);
    if (state === 'diskFull') throw new RpcFailure(RpcErrorCode.diskFull, 'The conversation package exceeds its storage limit');
    if (state !== 'ready') throw new RpcFailure(RpcErrorCode.notFound, 'The conversation package is not ready');
  }
  router.register('handoff.pending.readResult', ({ conversationId: id, requestId, name, offset }, { device }) => {
    requireReadyPackage(id, requestId, device.deviceId);
    return readMovedResult(store, id, name, offset, HANDOFF_CHUNK_BYTES);
  });
  router.register('handoff.pending.read', ({ conversationId: id, requestId, offset }, { device, session, afterReply }) => {
    requireReadyPackage(id, requestId, device.deviceId);
    if (offset >= HANDOFF_LIMIT_BYTES || offset % HANDOFF_CHUNK_BYTES !== 0) {
      throw new RpcFailure(RpcErrorCode.invalidParams, 'Invalid conversation package offset');
    }
    if (reading.has(session)) throw new RpcFailure(RpcErrorCode.invalidRequest, 'Wait for the previous conversation package chunk');
    const row = store.db.prepare(`SELECT data,EXISTS(SELECT 1 FROM handoff_packages WHERE conversation_id=? AND offset=?) AS more
      FROM handoff_packages WHERE conversation_id=? AND offset=?`).get(id, offset + HANDOFF_CHUNK_BYTES, id, offset);
    if (!(row?.data instanceof Uint8Array) || !row.data.byteLength) {
      throw new RpcFailure(RpcErrorCode.invalidParams, 'Invalid conversation package offset');
    }
    reading.add(session);
    afterReply(() => { reading.delete(session); });
    return { data: Buffer.from(row.data).toString('base64'), nextOffset: row.more ? offset + HANDOFF_CHUNK_BYTES : null,
      handoffId: requestId, packageVersion: packageVersion(store, id)!, now: conversationNow(store, device.deviceId, id) };
  });

  function hasUnknownOutcome(id: string) {
    return store.db.prepare(`SELECT 1 FROM external_ops WHERE conversation_id=? AND
      (state='uncertain' OR (state='started' AND (tool_name GLOB 'device_*' OR tool_name IN ('computer','read_device_file')))) LIMIT 1`).get(id);
  }

  /** A conversation leaves the server once a stop has been carried out. */
  function requireStopped(id: string): void {
    if (isStoppingWork(store, id)) throw new RetryableRpcFailure(RpcErrorCode.conversationBusy, 'The conversation is stopping');
  }

  /** Ends the move for the computer that asked for it, and the conversation goes on here. */
  function cancelMove(id: string, end: MoveEnd = { move: 'cancelled' }): void {
    closeMove(store, id, end, () => service().restoreHandoffRun(id));
    service().cancelHandoff(id);
  }

  /** What a completion that names its package is answered when it does not complete the move. */
  function completionAnswer(deviceId: string, id: string, requestId: string) {
    const { move, ...details } = moveStageOf(store, id, { deviceId, requestId }) ?? { move: 'refused' as const };
    const answered = { replayed: false, now: conversationNow(store, deviceId, id) };
    return move === 'completed' ? { ok: true, move, ...answered } : { state: move, ...details, ...answered };
  }

  const about = (kind: CommandKind) => ({ conversationId }: { conversationId: string }): CommandTarget => ({ conversationId, kind });
  router.registerCommand('handoff.toDevice.request', about('moveBack.request'), ({ conversationId: id, deviceId, clientRequestId, locationRevision: expected }, context) => {
    const row = store.db.prepare('SELECT location,workspace_kind FROM conversations WHERE id=? AND deleted_at IS NULL').get(id);
    if (!row || row.location !== 'cloud' || activeHandoff(store, id) || expected !== locationRevision(store, id)) alreadyHandled();
    if (row.workspace_kind === 'cloudFolder') throw new RpcFailure(RpcErrorCode.invalidParams, 'A cloud folder stays on the server');
    if (deviceId !== context.device.deviceId || context.device.type !== 'desktop') throw new RpcFailure(RpcErrorCode.invalidParams, 'Invalid receiving computer');
    requireStopped(id);
    if (hasUnknownOutcome(id)) throw new RpcFailure(RpcErrorCode.outcomeUnknown, getI18n().cloudRun.deviceOutcomeUnknown);
    // The notice of an earlier move that failed goes with the next request.
    clearMove(store, id);
    const count = store.db.prepare('SELECT count(*) AS total FROM settings WHERE key LIKE ? AND updated_by_device_id=?')
      .get(pendingKey('') + '%', deviceId);
    if (Number(count?.total) >= PENDING_LIMIT) throw new RpcFailure(RpcErrorCode.diskFull, 'This computer has reached its pending conversation transfer limit');
    const bytes = mirrorStorageSize(conversationDirectory(store.dataDir, id));
    if (bytes > HANDOFF_LIMIT_BYTES) throw new RpcFailure(RpcErrorCode.diskFull, 'The conversation package exceeds its storage limit');
    checkMirrorQuota(store, deviceId, id, bytes);
    const insert = store.db.prepare('INSERT INTO settings (key,value,updated_by_device_id,updated_at) VALUES (?,?,?,?)');
    insert.run(pendingKey(id), clientRequestId, deviceId, store.now());
    insert.run(readyKey(id), 'preparing', deviceId, store.now());
    insert.run(reservationKey(id), String(bytes), deviceId, store.now());
    openMove(store, id);
    context.afterReply(() => preparePending(id, clientRequestId));
    return { ok: true };
  });
  router.registerCommand('handoff.cancel', about('moveBack.cancel'), ({ conversationId: id, requestId }, context) => {
    const pending = pendingHandoff(store, id);
    if (!pending || pending.deviceId !== context.device.deviceId || (requestId && pending.id !== requestId)) {
      if (requestId) return { ok: true };
      alreadyHandled();
    }
    if (!requestId && readyState(id).state === 'ready') alreadyHandled();
    cancelMove(id);
    return { ok: true };
  });
  router.registerCommand('handoff.toDevice.revoke', ({ conversationId, targetRequestId }) => ({
    conversationId, kind: 'moveBack.revoke', targetRequestId,
  }), ({ conversationId: id, targetRequestId }, { device: { deviceId } }) => {
    const target = { deviceId, requestId: targetRequestId };
    const stage = moveStageOf(store, id, target);
    if (!stage) {
      if (recordedCommand(store, deviceId, targetRequestId)) throw new RpcFailure(RpcErrorCode.invalidParams, 'That request asked for no move of the conversation');
      return new Conclusion({ target: 'neverReceived', move: 'cancelled' });
    }
    if (stage.move === 'refused') return new Conclusion({ target: 'refused', ...stage });
    if (stage.move === 'preparing' || stage.move === 'ready') cancelMove(id);
    return new Conclusion({ target: 'accepted', ...moveStageOf(store, id, target) });
  });
  router.registerCommand('handoff.reclaim', about('reclaim'), ({ conversationId: id, version, clientRequestId }, { device }) => {
    const row = store.db.prepare(`SELECT location,device_id,updated_at,location_epoch IS ${DATA_EPOCH_SQL} AS current
      FROM conversations WHERE id=? AND deleted_at IS NULL`).get(id);
    if (!row) throw new RpcFailure(RpcErrorCode.notFound, 'Unknown conversation');
    if (device.type !== 'desktop') invalidSender();
    const taken = () => new Conclusion({ place: 'taken', locationRevision: locationRevision(store, id) });
    if (row.current) {
      // A place set since the restore: the first computer that took the conversation back holds
      // it, any other one finds it elsewhere, and a place in the cloud stays there.
      if (row.location === 'cloud') return version ? new Conclusion({ place: 'inCloud' }) : invalidSender();
      const held = row.device_id === device.deviceId;
      if (version) return held ? taken() : new Conclusion({ place: 'elsewhere' });
      return held ? { ok: true } : { state: 'elsewhere' };
    }
    requireStopped(id);
    if (version) {
      // This request is the conversation's latest command by now, and has counted for both numbers.
      const now = conversationNow(store, device.deviceId, id);
      if (now.seq !== version.seq + 1 || now.contentRevision !== version.contentRevision + 1) {
        throw new RetryableRpcFailure(RpcErrorCode.conversationBusy, 'The conversation has changed meanwhile');
      }
    }
    // A place the restored backup holds, or one that lost its computer: the first computer
    // that asks takes the conversation, and the cloud's run of it stops.
    service().reclaimConversation(id, device.deviceId, version && clientRequestId);
    if (row.location === 'cloud') store.afterCommit(() => events.viewers.end(id));
    // The conversation keeps its time through the run's stop: the computer's index replaces the
    // restored one with its next mirror, which starts from the first line without a cursor.
    store.db.prepare(`UPDATE conversations SET location='device',location_epoch=${DATA_EPOCH_SQL},device_id=?,updated_at=? WHERE id=?`)
      .run(device.deviceId, row.updated_at, id);
    store.db.prepare('DELETE FROM conversation_mirrors WHERE conversation_id=?').run(id);
    increaseRevision(store, id, device.deviceId);
    service().goals.activations.delete(id);
    return version ? taken() : { ok: true };
  });
  router.registerCommand('handoff.release', about('release'), ({ conversationId: id, expectNow }, { device }) => {
    const row = store.db.prepare(`SELECT location,device_id,location_epoch IS ${DATA_EPOCH_SQL} AS current
      FROM conversations WHERE id=? AND deleted_at IS NULL`).get(id);
    if (!row) throw new RpcFailure(RpcErrorCode.notFound, 'Unknown conversation');
    if (device.type !== 'desktop') invalidSender();
    // Only the computer the restored backup shows gives a conversation back; a place set since the restore stays.
    if (row.current || row.location !== 'device' || row.device_id !== device.deviceId) {
      return expectNow ? new Conclusion({ place: 'elsewhere' }) : { state: 'elsewhere' };
    }
    releaseToCloud(store, id, device.deviceId);
    return expectNow ? new Conclusion({ place: 'released' }) : { ok: true };
  });
  router.onFailure('handoff.toDevice.complete', ({ conversationId: id, requestId, packageVersion: named }, device, error) => {
    if (!storageFull(error)) return error;
    const pending = pendingHandoff(store, id);
    const open = pending?.id === requestId && pending.deviceId === device.deviceId;
    if (open) store.transaction(() => cancelMove(id, { move: 'failed', moveCode: RpcErrorCode.diskFull }));
    // A completion that names its package reads the end of the move, also when it is sent again.
    if (named !== undefined) return new FailureAnswer(completionAnswer(device.deviceId, id, requestId));
    // A completion that committed and then failed to change its files keeps them recorded for the next start.
    return open ? new RpcFailure(RpcErrorCode.diskFull, 'Insufficient storage to complete the handoff') : error;
  });
  // Only the request that completes the pending move changes the conversation.
  router.registerCommand('handoff.toDevice.complete', ({ conversationId, requestId, packageVersion: named }, { device }) => {
    const pending = pendingHandoff(store, conversationId);
    return named !== undefined || (pending?.id === requestId && pending.deviceId === device.deviceId)
      ? { conversationId, kind: 'moveBack.complete', targetRequestId: requestId } : undefined;
  }, ({ conversationId: id, requestId, packageVersion: named }, { device, afterReply }) => {
    if (named !== undefined) {
      const stage = moveStageOf(store, id, { deviceId: device.deviceId, requestId });
      if (stage?.move !== 'ready' || stage.packageVersion !== named) {
        throw new UnrecordedAnswer(() => completionAnswer(device.deviceId, id, requestId));
      }
    }
    const refusal = store.db.prepare('SELECT value FROM settings WHERE key=? AND updated_by_device_id=?').get(refusalKey(id, requestId), device.deviceId);
    if (refusal?.value === 'cancelled') return { state: 'cancelled' };
    if (refusal?.value === 'diskFull') throw new RpcFailure(RpcErrorCode.diskFull, 'Insufficient storage to complete the handoff');
    const pending = pendingHandoff(store, id);
    const completed = store.db.prepare(`SELECT 1 FROM settings s JOIN conversations c ON c.id=?
      WHERE s.key=? AND s.value=? AND c.location='device' AND c.device_id=? AND c.deleted_at IS NULL`)
      .get(id, completedKey(id), requestId, device.deviceId);
    if (completed) return { ok: true };
    if (!pending) {
      // Neither a pending request nor a record of its end (both records expire): the conversation's
      // place answers. On this computer it is complete; anywhere else the computer discards its package.
      const here = store.db.prepare("SELECT 1 FROM conversations WHERE id=? AND location='device' AND device_id=? AND deleted_at IS NULL").get(id, device.deviceId);
      return here ? { ok: true } : { state: 'cancelled' };
    }
    if (pending.deviceId !== device.deviceId || pending.id !== requestId || readyState(id).state !== 'ready' || service().activeRun(id)) alreadyHandled();
    const directory = conversationDirectory(store.dataDir, id);
    const name = stagedLedger(requestId);
    checkMirrorQuota(store, device.deviceId, id, mirrorStorageSize(directory) + conversationFileSize(directory, name));
    service().handInputs(id, device.deviceId, requestId);
    service().completeHandoffRun(id, afterReply);
    store.db.prepare(`UPDATE conversations SET location='device',location_epoch=${DATA_EPOCH_SQL},device_id=?,status='stopped',updated_at=? WHERE id=?`)
      .run(device.deviceId, store.now(), id);
    store.db.prepare(`INSERT INTO settings(key,value,updated_at,updated_by_device_id) VALUES(?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at,updated_by_device_id=excluded.updated_by_device_id`)
      .run(completedKey(id), requestId, store.now(), device.deviceId);
    clearMove(store, id);
    increaseRevision(store, id, device.deviceId);
    recordMirrorCursor(store, id, device.deviceId, name);
    renameAfterCommit(store, id, name + '.install', 'messages.jsonl');
    removeAfterCommit(store, id, stagedFiles(requestId));
    service().goals.activations.delete(id);
    return named === undefined ? { ok: true } : new Conclusion({ ok: true, move: 'completed' });
  });

  // The daemon installs the routes before the run service has recovered its workers.
  return function resumeHandoffs(): void {
    for (const id of pendingWork(store, pendingKey(''))) {
      if (readyState(id).state === 'preparing') preparePending(id, pendingHandoff(store, id)!.id);
    }
  };
}
