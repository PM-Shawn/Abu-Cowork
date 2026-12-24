import { existsSync, linkSync, readFileSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { getI18n } from '@/i18n';
import { join } from 'node:path';
import { handoffPayload, methods, RpcErrorCode, type CommandKind } from '@abu/protocol';
import { z } from 'zod';
import { sanitizeGoalState } from '@/core/goal/goalTypes';
import { projectLedger } from '@/core/session/ledgerReader';
import { latestRunRow, UNFINISHED_RUN_STATES } from '@/core/session/loadedMessageSanitizer';
import { lastUserMessageAt } from '@/core/session/conversationActivity';
import type { RuntimeLoopState } from '@/core/agent/runtimeContinuation';
import type { EventLog } from '../link/events';
import { RetryableRpcFailure, RpcFailure } from '../link/rpcFailure';
import type { MethodRouter, Session } from '../link/session';
import { releaseToCloud } from '../store/devices';
import { DATA_EPOCH_SQL, locationRevisionKey } from '../store/settings';
import { fatal, pendingWork, SQLiteFailure, StorageFailure, type Store } from '../store/store';
import { appendEvent } from './conversationLog';
import type { CommandTarget } from './deviceCommands';
import { isDeleted, locationRevision } from './conversationNow';
import { isStoppingWork } from './queue';
import type { RunService } from './runs';
import { conversationDirectory, makeDirectory, RUN_STATE_FILENAME } from './runState';
import { unsavedInput } from './startFile';
import { entryTeamId, requireTeam } from './teams';
import { INCOMING, removeAfterCommit, renameAfterCommit, requireFinishedFileOps } from './fileOps';
import { GOAL_FILENAME, readConversationGoal } from './goals';
import { handoffCheckpoint, heldRunKey, restoreHeldRun, stagedLedger } from './heldRuns';
import { checkMirrorQuota, conversationEntry, conversationFileSize, mirrorFitsQuota, mirrorStorageSize, PENDING_MIRROR_PREFIX, recordMirrorCursor, writeConversationFile } from './mirrors';
import { rejectReservedConversationId, takeUpload, workspaceDirectory } from './workspaces';

type Bundle = z.output<typeof methods['handoff.toCloud']['params']>['package'];
type Changes = z.output<typeof methods['results.changes']['result']>['changes'];
const continuation = 'The conversation has moved. Continue from the last completed step without repeating completed work.';
const key = (id: string) => 'handoff:pending:' + id;
const readyKey = (id: string) => 'handoff:ready:' + id;
const reservationKey = (id: string) => PENDING_MIRROR_PREFIX + id;
const completedKey = (id: string) => 'handoff:completed:' + id;
const PENDING_LIMIT = 20;
const PENDING_PAGE_SIZE = 5;
const HANDOFF_LIMIT_BYTES = 64 * 1024 ** 2;
const HANDOFF_CHUNK_BYTES = 8 * 1024 ** 2;
const refusalKey = (id: string, requestId: string) => 'handoff:refusal:' + JSON.stringify([id, requestId]);

function storageFull(error: unknown): boolean {
  return error instanceof Error && (('code' in error && (error.code === 'ENOSPC' || error.code === 'SQLITE_FULL' || error.code === RpcErrorCode.diskFull))
    || ('errcode' in error && typeof error.errcode === 'number' && (error.errcode & 255) === 13));
}

/** The files a move back stages in the conversation's directory. */
function stagedFiles(requestId: string): string[] {
  const staged = stagedLedger(requestId);
  return [staged, staged + '.new', staged + '.install', handoffCheckpoint(requestId)];
}

function refuseHandoff(store: Store, id: string, pending: { id: string; deviceId: string }, reason: 'cancelled' | 'diskFull',
  restore: () => void): void {
  clearHandoff(store, id);
  restore();
  store.db.prepare(`INSERT INTO settings(key,value,updated_at,updated_by_device_id) VALUES(?,?,?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at,updated_by_device_id=excluded.updated_by_device_id`)
    .run(refusalKey(id, pending.id), reason, store.now(), pending.deviceId);
  removeAfterCommit(store, id, stagedFiles(pending.id));
}

export function cancelStoppedHandoff(store: Store, id: string, restore: () => void) {
  const pending = activeHandoff(store, id);
  if (!pending) return;
  refuseHandoff(store, id, pending, 'cancelled', restore);
  return { conversationId: id, requestId: pending.id, deviceId: pending.deviceId };
}

/** Cancels the conversation's move back in any state, one whose preparation ended included. */
export function revokeHandoff(store: Store, id: string, restore: () => void) {
  const pending = pendingHandoff(store, id);
  if (!pending) return;
  refuseHandoff(store, id, pending, 'cancelled', restore);
  return { conversationId: id, requestId: pending.id, deviceId: pending.deviceId };
}


/**
 * A restored backup cancels every move back it recorded unfinished, within the caller's
 * transaction: held runs return to the state they had, and the computer that asked gets
 * `cancelled` when it completes.
 */
export function revokeAllHandoffs(store: Store): void {
  const prefix = key('');
  for (const row of store.db.prepare('SELECT key FROM settings WHERE substr(key,1,?)=?').all(prefix.length, prefix)) {
    const id = String(row.key).slice(prefix.length);
    revokeHandoff(store, id, () => restoreHeldRun(store, id));
  }
}

function clearHandoff(store: Store, id: string): void {
  store.db.prepare('DELETE FROM handoff_packages WHERE conversation_id=?').run(id);
  store.db.prepare('DELETE FROM settings WHERE key IN (?,?,?)').run(key(id), readyKey(id), reservationKey(id));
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

export function pendingHandoff(store: Store, id: string) {
  const row = store.db.prepare('SELECT value,updated_by_device_id FROM settings WHERE key=?').get(key(id));
  return row && { id: String(row.value), deviceId: String(row.updated_by_device_id) };
}

export function activeHandoff(store: Store, id: string) {
  return store.db.prepare('SELECT 1 FROM settings WHERE key=?').get(reservationKey(id)) && pendingHandoff(store, id);
}

/** The conversation's move to a computer that has not ended: whether its package is there for the computer. */
export function unfinishedMove(store: Store, id: string): { requestId: string; deviceId: string; state: 'preparing' | 'ready' } | undefined {
  const move = activeHandoff(store, id);
  if (!move) return undefined;
  const ready = store.db.prepare('SELECT value FROM settings WHERE key=?').get(readyKey(id))?.value === 'ready';
  return { requestId: move.id, deviceId: move.deviceId, state: ready ? 'ready' : 'preparing' };
}

function alreadyHandled(): never {
  throw new RpcFailure(RpcErrorCode.alreadyHandled, 'The conversation location has already changed');
}

function invalidSender(): never {
  throw new RpcFailure(RpcErrorCode.invalidParams, 'Invalid sending computer');
}

function portableStep(store: Store, id: string, ledger: string) {
  const dir = conversationDirectory(store.dataDir, id);
  const saved = read(dir, RUN_STATE_FILENAME);
  if (!saved) return;
  const loop = (JSON.parse(saved) as { state: { loop?: RuntimeLoopState } }).state.loop;
  if (!loop) return;
  const plannedSteps = loop.execution.plannedSteps;
  const turn = loop.turn;
  if (turn) {
    const message = loop.conversation.messages.find(item => item.id === turn.assistantMessageId);
    if (!message) throw new Error('Missing the assistant message of the waiting step');
    const toolCalls = turn.calls.map(call => ({
      ...call, isExecuting: false, result: turn.records[call.id]?.result?.result ?? getI18n().cloudRun.stepNotExecuted,
      ...(turn.records[call.id]?.result?.resultContent && { resultContent: turn.records[call.id].result!.resultContent }),
    }));
    ledger += JSON.stringify({ ...message, isStreaming: false, toolCalls, toolCallsForContext: toolCalls }) + '\n';
  }
  return { ledger, plan: { todos: plannedSteps, plannedSteps, ledgerChars: ledger.length } };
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
  const step = preparing && active ? portableStep(store, id, currentLedger) : undefined;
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
  for (const method of ['handoff.readCopy', 'handoff.toCloud', 'handoff.pending.read', 'handoff.toDevice.request', 'handoff.cancel',
    'handoff.reclaim', 'handoff.release', 'handoff.toDevice.complete'] as const) router.guard(method, finished);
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
    const { conversationId: id, package: packet, origin, uploadId } = params;
    if (store.db.prepare('SELECT 1 FROM handoff_receipts WHERE device_id=? AND request_id=?').get(device.deviceId, params.clientRequestId)) {
      throw new RpcFailure(RpcErrorCode.alreadyHandled, 'This handoff request was already settled');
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
    if (projectLedger({ ledgerText: ledger, snapshotText: null }).corruptCount) throw new RpcFailure(RpcErrorCode.invalidParams, 'Invalid conversation ledger');
    if (uploadId) {
      if (!takeUpload(store, device.deviceId, uploadId, id)) throw new RpcFailure(RpcErrorCode.invalidParams, 'Upload unavailable');
    } else makeDirectory(workspaceDirectory(store.dataDir, 'empty', id));
    const dir = conversationDirectory(store.dataDir, id);
    makeDirectory(dir, 0o700);
    const locationNote = { id: randomUUID(), role: 'system', isSystem: true, content: getI18n().cloudRun.movedToCloud, timestamp: store.now(), plannedSteps: packet.plannedSteps };
    const previous = ledger.trimEnd();
    const transferredLedger = (previous ? previous + '\n' : '') + JSON.stringify(locationNote) + '\n';
    const files: Record<string, string | null> = Object.fromEntries(Object.entries(packet.files)
      .map(([name, contents]) => [name, typeof contents === 'string' || contents === null ? contents : JSON.stringify(contents)]));
    files['messages.jsonl'] = transferredLedger;
    files['handoff-plan.json'] = JSON.stringify({ todos: packet.todos, plannedSteps: packet.plannedSteps, ledgerChars: transferredLedger.length });
    files[GOAL_FILENAME] = goal ? JSON.stringify(goal) : null;
    // The files replace the conversation's (a mirror of a conversation that was on the computer) once
    // the transfer commits; a transfer that rolls back removes the ones it wrote once its refusal commits.
    const written: string[] = [];
    store.afterRollback(() => removeAfterCommit(store, id, written));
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
      permission_mode=excluded.permission_mode,model=excluded.model,team_id=excluded.team_id,context_usage=NULL,updated_at=excluded.updated_at`)
      .run(id, meta.title, device.deviceId, origin.path ?? null, uploadId ? 'upload' : 'empty', uploadId ?? id, packet.permissionMode, JSON.stringify(model), teamId, meta.createdAt, store.now());
    store.db.prepare('DELETE FROM conversation_mirrors WHERE conversation_id=?').run(id);
    increaseRevision(store, id, device.deviceId);
    service().goals.receive(id, goal ?? null, packet.goal?.armed === true);
    service().queueHandoffInputs(id, packet.queuedInputs ?? [], continuation, { deviceId: device.deviceId, requestId: params.clientRequestId, kind: 'toCloud' });
    return { ok: true };
  });

  function savePackage(id: string, data: Buffer): void {
    store.db.prepare('DELETE FROM handoff_packages WHERE conversation_id=?').run(id);
    const insert = store.db.prepare('INSERT INTO handoff_packages(conversation_id,offset,data) VALUES (?,?,?)');
    for (let offset = 0; offset < data.length; offset += HANDOFF_CHUNK_BYTES) {
      insert.run(id, offset, data.subarray(offset, offset + HANDOFF_CHUNK_BYTES));
    }
  }

  /** Keep the boundary's ledger and inputs, and transfer the clock settled at worker exit. */
  function refreshGoal(id: string): boolean {
    const chunks = store.db.prepare('SELECT data FROM handoff_packages WHERE conversation_id=? ORDER BY offset').all(id);
    const bytes = Buffer.concat(chunks.map(row => row.data as Uint8Array));
    const payload = handoffPayload.parse(JSON.parse(bytes.toString('utf8')));
    const current = readConversationGoal(store, id);
    if (!payload.package.goal && !current) return true;
    const index = payload.package.files['index.json'];
    const entries = z.record(z.string(), z.looseObject({})).parse(index.entries);
    if (current) entries[id].goal = current.state;
    else delete entries[id].goal;
    const packet = { ...payload.package, files: { ...payload.package.files, 'index.json': { ...index, entries } },
      goal: current ? { state: current.state, armed: current.activation?.armed === true } : null };
    const updated = Buffer.from(JSON.stringify(handoffPayload.parse({ ...payload, package: packet })));
    if (updated.length > HANDOFF_LIMIT_BYTES) return false;
    savePackage(id, updated);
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
    const payload = JSON.stringify(handoffPayload.parse({ ...identity, package: packet, changes: files }));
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
      const publish = (state: 'ready' | 'diskFull' | 'failed', message?: string) => {
        const pending = pendingHandoff(store, id);
        if (pending?.id !== requestId) return;
        store.transaction(() => {
          if (state === 'ready' && !refreshGoal(id)) {
            service().restoreHandoffRun(id);
            state = 'diskFull';
          }
          if (state !== 'ready') {
            removeAfterCommit(store, id, stagedFiles(requestId));
            store.db.prepare('DELETE FROM handoff_packages WHERE conversation_id=?').run(id);
            store.db.prepare('DELETE FROM settings WHERE key=?').run(reservationKey(id));
            store.afterCommit(() => service().checkIdleEnvironment(id));
          }
          store.db.prepare('UPDATE settings SET value=? WHERE key=?').run(state === 'failed' ? JSON.stringify({ message }) : state, readyKey(id));
          appendEvent(store, id, state === 'ready' ? 'move.ready' : 'move.failed', { requestId });
          events.publishEvent('handoff.pendingChanged', id, { conversationId: id, deviceId: pending.deviceId, requestId });
        });
      };
      let staged: Promise<boolean> | undefined;
      const reserve = () => staged ??= stage(id, requestId).then(undefined, (error: unknown) => {
        // Staging runs after the RPC reply. A rolled-back SQLite write keeps its disk error in cause.
        if (storageFull(error instanceof SQLiteFailure ? error.cause : error)) publish('diskFull');
        else if (error instanceof StorageFailure) throw error;
        else publish('failed', error instanceof Error ? error.message : String(error));
        return false;
      });
      const work = service().stopForHandoff(id, reserve).then(stopped => {
        if (stopped) publish('ready');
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
    const prefix = key('');
    const rows = store.db.prepare(`SELECT key,value FROM settings WHERE key LIKE ? AND key>? AND updated_by_device_id=?
      ORDER BY key LIMIT ?`).all(prefix + '%', key(after ?? ''), device.deviceId, PENDING_PAGE_SIZE + 1);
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
  router.register('handoff.pending.read', ({ conversationId: id, requestId, offset }, { device, session, afterReply }) => {
    const pending = pendingHandoff(store, id);
    if (pending?.deviceId !== device.deviceId || pending.id !== requestId) {
      throw new RpcFailure(RpcErrorCode.notFound, 'No pending transfer matches this request');
    }
    const { state } = readyState(id);
    if (state === 'diskFull') throw new RpcFailure(RpcErrorCode.diskFull, 'The conversation package exceeds its storage limit');
    if (state !== 'ready') throw new RpcFailure(RpcErrorCode.notFound, 'The conversation package is not ready');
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
    return { data: Buffer.from(row.data).toString('base64'), nextOffset: row.more ? offset + HANDOFF_CHUNK_BYTES : null };
  });

  function hasUnknownOutcome(id: string) {
    return store.db.prepare(`SELECT 1 FROM external_ops WHERE conversation_id=? AND
      (state='uncertain' OR (state='started' AND (tool_name GLOB 'device_*' OR tool_name IN ('computer','read_device_file')))) LIMIT 1`).get(id);
  }

  /** A conversation leaves the server once a stop has been carried out. */
  function requireStopped(id: string): void {
    if (isStoppingWork(store, id)) throw new RetryableRpcFailure(RpcErrorCode.conversationBusy, 'The conversation is stopping');
  }

  const about = (kind: CommandKind) => ({ conversationId }: { conversationId: string }): CommandTarget => ({ conversationId, kind });
  router.registerCommand('handoff.toDevice.request', about('moveBack.request'), ({ conversationId: id, deviceId, clientRequestId, locationRevision: expected }, context) => {
    const row = store.db.prepare('SELECT location,workspace_kind FROM conversations WHERE id=? AND deleted_at IS NULL').get(id);
    if (!row || row.location !== 'cloud' || pendingHandoff(store, id) || expected !== locationRevision(store, id)) alreadyHandled();
    if (row.workspace_kind === 'cloudFolder') throw new RpcFailure(RpcErrorCode.invalidParams, 'A cloud folder stays on the server');
    if (deviceId !== context.device.deviceId || context.device.type !== 'desktop') throw new RpcFailure(RpcErrorCode.invalidParams, 'Invalid receiving computer');
    requireStopped(id);
    if (hasUnknownOutcome(id)) throw new RpcFailure(RpcErrorCode.outcomeUnknown, getI18n().cloudRun.deviceOutcomeUnknown);
    const count = store.db.prepare('SELECT count(*) AS total FROM settings WHERE key LIKE ? AND updated_by_device_id=?')
      .get(key('') + '%', deviceId);
    if (Number(count?.total) >= PENDING_LIMIT) throw new RpcFailure(RpcErrorCode.diskFull, 'This computer has reached its pending conversation transfer limit');
    const bytes = mirrorStorageSize(conversationDirectory(store.dataDir, id));
    if (bytes > HANDOFF_LIMIT_BYTES) throw new RpcFailure(RpcErrorCode.diskFull, 'The conversation package exceeds its storage limit');
    checkMirrorQuota(store, deviceId, id, bytes);
    const insert = store.db.prepare('INSERT INTO settings (key,value,updated_by_device_id,updated_at) VALUES (?,?,?,?)');
    insert.run(key(id), clientRequestId, deviceId, store.now());
    insert.run(readyKey(id), 'preparing', deviceId, store.now());
    insert.run(reservationKey(id), String(bytes), deviceId, store.now());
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
    refuseHandoff(store, id, pending, 'cancelled', () => service().restoreHandoffRun(id));
    service().cancelHandoff(id);
    return { ok: true };
  });
  router.registerCommand('handoff.reclaim', about('reclaim'), ({ conversationId: id }, { device }) => {
    const row = store.db.prepare(`SELECT location,device_id,updated_at,location_epoch IS ${DATA_EPOCH_SQL} AS current
      FROM conversations WHERE id=? AND deleted_at IS NULL`).get(id);
    if (!row) throw new RpcFailure(RpcErrorCode.notFound, 'Unknown conversation');
    if (device.type !== 'desktop') invalidSender();
    if (row.current) {
      // A place set since the restore: the first computer that took the conversation back holds
      // it, any other one finds it elsewhere, and a place in the cloud stays there.
      if (row.location === 'cloud') invalidSender();
      return row.device_id === device.deviceId ? { ok: true } : { state: 'elsewhere' };
    }
    requireStopped(id);
    // A place the restored backup holds, in the cloud or on any computer: the first computer
    // that asks takes the conversation, and the cloud's run of it stops.
    service().reclaimConversation(id);
    if (row.location === 'cloud') store.afterCommit(() => events.viewers.end(id));
    // The conversation keeps its time through the run's stop: the computer's index replaces the
    // restored one with its next mirror, which starts from the first line without a cursor.
    store.db.prepare(`UPDATE conversations SET location='device',location_epoch=${DATA_EPOCH_SQL},device_id=?,updated_at=? WHERE id=?`)
      .run(device.deviceId, row.updated_at, id);
    store.db.prepare('DELETE FROM conversation_mirrors WHERE conversation_id=?').run(id);
    increaseRevision(store, id, device.deviceId);
    service().goals.activations.delete(id);
    return { ok: true };
  });
  router.registerCommand('handoff.release', about('release'), ({ conversationId: id }, { device }) => {
    const row = store.db.prepare(`SELECT location,device_id,location_epoch IS ${DATA_EPOCH_SQL} AS current
      FROM conversations WHERE id=? AND deleted_at IS NULL`).get(id);
    if (!row) throw new RpcFailure(RpcErrorCode.notFound, 'Unknown conversation');
    if (device.type !== 'desktop') invalidSender();
    // Only the computer the restored backup shows gives a conversation back; a place set since the restore stays.
    if (row.current || row.location !== 'device' || row.device_id !== device.deviceId) return { state: 'elsewhere' };
    releaseToCloud(store, id, device.deviceId);
    return { ok: true };
  });
  router.onFailure('handoff.toDevice.complete', ({ conversationId: id, requestId }, device, error) => {
    if (!storageFull(error)) return error;
    const pending = pendingHandoff(store, id);
    // A completion that committed and then failed to change its files keeps them recorded for the next start.
    if (pending?.id !== requestId || pending.deviceId !== device.deviceId) return error;
    store.transaction(() => refuseHandoff(store, id, pending, 'diskFull', () => service().restoreHandoffRun(id)));
    service().cancelHandoff(id);
    return new RpcFailure(RpcErrorCode.diskFull, 'Insufficient storage to complete the handoff');
  });
  // Only the request that completes the pending move changes the conversation.
  router.registerCommand('handoff.toDevice.complete', ({ conversationId, requestId }, { device }) => {
    const pending = pendingHandoff(store, conversationId);
    return pending?.id === requestId && pending.deviceId === device.deviceId ? { conversationId, kind: 'moveBack.complete' } : undefined;
  }, ({ conversationId: id, requestId }, { device, afterReply }) => {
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
    clearHandoff(store, id);
    increaseRevision(store, id, device.deviceId);
    recordMirrorCursor(store, id, device.deviceId, name);
    renameAfterCommit(store, id, name + '.install', 'messages.jsonl');
    removeAfterCommit(store, id, stagedFiles(requestId));
    service().goals.activations.delete(id);
    return { ok: true };
  });

  // The daemon installs the routes before the run service has recovered its workers.
  return function resumeHandoffs(): void {
    for (const id of pendingWork(store, key(''))) {
      if (readyState(id).state === 'preparing') preparePending(id, pendingHandoff(store, id)!.id);
    }
  };
}
