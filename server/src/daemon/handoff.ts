import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { getI18n } from '@/i18n';
import { join } from 'node:path';
import { handoffPayload, methods, RpcErrorCode } from '@abu/protocol';
import { z } from 'zod';
import { sanitizeGoalState } from '@/core/goal/goalTypes';
import { getGoalConversationPort } from '@/core/goal/goalConversationPort';
import { projectLedger } from '@/core/session/ledgerReader';
import { lastUserMessageAt } from '@/core/session/conversationActivity';
import type { RuntimeLoopState } from '@/core/agent/runtimeContinuation';
import type { EventLog } from '../link/events';
import { RpcFailure } from '../link/rpcFailure';
import type { MethodRouter, Session } from '../link/session';
import type { Store } from '../store/store';
import type { RunService } from './runs';
import { conversationDirectory, RUN_STATE_FILENAME } from './runState';
import { checkMirrorQuota, conversationEntry, conversationFileSize, mirrorFitsQuota, mirrorStorageSize, PENDING_MIRROR_PREFIX, recordMirrorCursor, writeConversationFile } from './mirrors';
import { workspaceDirectory } from './workspaces';

type Bundle = z.output<typeof methods['handoff.toCloud']['params']>['package'];
type Changes = z.output<typeof methods['results.changes']['result']>['changes'];
const continuation = 'The conversation has moved. Continue from the last completed step without repeating completed work.';
const key = (id: string) => 'handoff:pending:' + id;
const readyKey = (id: string) => 'handoff:ready:' + id;
const reservationKey = (id: string) => PENDING_MIRROR_PREFIX + id;
const revisionKey = (id: string) => 'handoff:revision:' + id;
const completedKey = (id: string) => 'handoff:completed:' + id;
const PENDING_LIMIT = 20;
const PENDING_PAGE_SIZE = 5;
const HANDOFF_LIMIT_BYTES = 64 * 1024 ** 2;
const HANDOFF_CHUNK_BYTES = 8 * 1024 ** 2;

function clearHandoff(store: Store, id: string): void {
  store.db.prepare('DELETE FROM handoff_packages WHERE conversation_id=?').run(id);
  store.db.prepare('DELETE FROM settings WHERE key IN (?,?,?)').run(key(id), readyKey(id), reservationKey(id));
}

export function locationRevision(store: Store, id: string): number {
  return Number(store.db.prepare('SELECT value FROM settings WHERE key=?').get(revisionKey(id))?.value ?? 0);
}

function increaseRevision(store: Store, id: string, deviceId: string) {
  store.db.prepare(`INSERT INTO settings(key,value,updated_at,updated_by_device_id) VALUES(?,?,?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at,updated_by_device_id=excluded.updated_by_device_id`)
    .run(revisionKey(id), String(locationRevision(store, id) + 1), store.now(), deviceId);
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

function alreadyHandled(): never {
  throw new RpcFailure(RpcErrorCode.alreadyHandled, 'The conversation location has already changed');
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

export function registerHandoffMethods(router: MethodRouter, store: Store, service: () => RunService, events: EventLog,
  changes: (id: string) => Promise<Changes>) {
  function bundle(id: string, preparing = false): Bundle {
    const dir = conversationDirectory(store.dataDir, id);
    const meta = service().goals.reader.getIndexEntry(id);
    if (!meta) throw new RpcFailure(RpcErrorCode.notFound, 'Conversation not found');
    const jsonFile = (name: string) => JSON.parse(read(dir, name) ?? 'null');
    const currentLedger = read(dir, 'messages.jsonl') ?? '';
    const step = preparing && service().activeRun(id) ? portableStep(store, id, currentLedger) : undefined;
    const ledger = step?.ledger ?? currentLedger;
    const snapshot = read(dir, 'stream-snapshot.json');
    const { messages } = projectLedger({ ledgerText: ledger, snapshotText: snapshot });
    const storedIndex = jsonFile('index.json');
    const entry = { ...(storedIndex && conversationEntry(id, storedIndex)), ...meta,
      messageCount: messages.length, lastUserMessageAt: lastUserMessageAt(messages) ?? null };
    const savedPlan = step?.plan ?? jsonFile('handoff-plan.json');
    const laterMessages = savedPlan?.ledgerChars > 0 && savedPlan.ledgerChars <= ledger.length
      ? projectLedger({ ledgerText: ledger.slice(savedPlan.ledgerChars) }).messages : messages;
    const latestSteps = laterMessages.findLast(message => Array.isArray(message.plannedSteps))?.plannedSteps;
    const plan = latestSteps ? { todos: latestSteps, plannedSteps: latestSteps } : savedPlan ?? { todos: [], plannedSteps: [] };
    const queuedInputs = preparing ? service().transferableInputs(id) : service().pendingHandoffInputs(id);
    return methods['handoff.toCloud'].params.shape.package.parse({
      formatVersion: 1, files: { 'index.json': { version: 1, entries: { [id]: entry } }, 'messages.jsonl': ledger,
        'checkpoint.json': jsonFile('checkpoint.json'), 'stream-snapshot.json': snapshot && JSON.parse(snapshot) },
      goal: meta.goal ? { state: meta.goal, armed: service().goals.activations.get(id)?.armed === true } : null,
      todos: plan.todos, plannedSteps: plan.plannedSteps, permissionMode: meta.permissionMode,
      ...(queuedInputs.length ? { queuedInputs } : {}),
    });
  }

  const copies = new WeakMap<Session, Map<string, { data: Buffer; nextOffset: number }>>();
  router.register('handoff.readCopy', ({ conversationId: id, offset }, { device, session }) => {
    const owned = store.db.prepare("SELECT id FROM conversations WHERE id=? AND location='cloud' AND origin_device_id=? AND deleted_at IS NULL").get(id, device.deviceId);
    if (!owned) throw new RpcFailure(RpcErrorCode.notFound, 'This computer has no cloud copy of the conversation');
    const active = copies.get(session) ?? new Map<string, { data: Buffer; nextOffset: number }>();
    if (!offset && !active.has(id) && active.size >= PENDING_LIMIT) throw new RpcFailure(RpcErrorCode.invalidRequest, 'Too many open conversation copies');
    const snapshot = offset === 0 ? { data: Buffer.from(JSON.stringify(bundle(id).files)), nextOffset: 0 } : active.get(id);
    if (!snapshot || snapshot.nextOffset !== offset) throw new RpcFailure(RpcErrorCode.invalidParams, 'Invalid copy offset');
    const part = snapshot.data.subarray(offset, offset + HANDOFF_CHUNK_BYTES);
    snapshot.nextOffset += part.length;
    const nextOffset = snapshot.nextOffset < snapshot.data.length ? snapshot.nextOffset : null;
    if (nextOffset === null) active.delete(id);
    else active.set(id, snapshot);
    copies.set(session, active);
    return { data: part.toString('base64'), nextOffset };
  });

  router.register('handoff.toCloud', (params, { device }) => {
    const { conversationId: id, package: packet, origin, uploadId } = params;
    const meta = conversationEntry(id, packet.files['index.json']);
    if (locationRevision(store, id) !== params.locationRevision) alreadyHandled();
    const row = store.db.prepare('SELECT id, location, device_id, deleted_at FROM conversations WHERE id=? COLLATE NOCASE').get(id);
    if (row && (row.id !== id || row.location !== 'device' || row.device_id !== device.deviceId || row.deleted_at !== null)) alreadyHandled();
    if (origin.deviceId !== device.deviceId || device.type !== 'desktop') throw new RpcFailure(RpcErrorCode.invalidParams, 'Invalid sending computer');
    const model = service().handoffModel(meta.model);
    const goal = packet.goal && sanitizeGoalState(packet.goal.state);
    if (packet.goal && !goal) throw new RpcFailure(RpcErrorCode.invalidParams, 'Invalid conversation goal');
    const ledger = packet.files['messages.jsonl'];
    if (projectLedger({ ledgerText: ledger, snapshotText: null }).corruptCount) throw new RpcFailure(RpcErrorCode.invalidParams, 'Invalid conversation ledger');
    if (uploadId) {
      const claim = store.db.prepare("UPDATE uploads SET target_id=? WHERE id=? AND device_id=? AND state='committed' AND target_id IS NULL")
        .run(id, uploadId, device.deviceId);
      if (!claim.changes) throw new RpcFailure(RpcErrorCode.invalidParams, 'Upload unavailable');
    } else mkdirSync(workspaceDirectory(store.dataDir, 'empty', id), { recursive: true });
    const dir = conversationDirectory(store.dataDir, id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const [name, contents] of Object.entries(packet.files)) {
      writeConversationFile(dir, name, typeof contents === 'string' || contents === null ? contents : JSON.stringify(contents));
    }
    const locationNote = { id: randomUUID(), role: 'system', content: getI18n().cloudRun.movedToCloud, timestamp: store.now(), plannedSteps: packet.plannedSteps };
    const previous = ledger.trimEnd();
    const transferredLedger = (previous ? previous + '\n' : '') + JSON.stringify(locationNote) + '\n';
    writeConversationFile(dir, 'messages.jsonl', transferredLedger);
    writeConversationFile(dir, 'handoff-plan.json', JSON.stringify({ todos: packet.todos, plannedSteps: packet.plannedSteps, ledgerChars: transferredLedger.length }));
    store.db.prepare(`INSERT INTO conversations (id,title,location,origin_device_id,origin_path,workspace_kind,workspace_id,permission_mode,model,status,created_at,updated_at)
      VALUES (?,?,'cloud',?,?,?,?,?,?,'queued',?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,location='cloud',device_id=NULL,
      origin_device_id=excluded.origin_device_id,origin_path=excluded.origin_path,workspace_kind=excluded.workspace_kind,workspace_id=excluded.workspace_id,
      permission_mode=excluded.permission_mode,model=excluded.model,updated_at=excluded.updated_at`)
      .run(id, meta.title, device.deviceId, origin.path ?? null, uploadId ? 'upload' : 'empty', uploadId ?? id, packet.permissionMode, JSON.stringify(model), meta.createdAt, store.now());
    store.db.prepare('DELETE FROM conversation_mirrors WHERE conversation_id=?').run(id);
    increaseRevision(store, id, device.deviceId);
    getGoalConversationPort().setGoal(id, goal || undefined);
    if (goal) service().goals.activations.set(id, { goalId: goal.id, armed: packet.goal!.armed });
    service().queueHandoffInputs(id, packet.queuedInputs ?? [], continuation);
    return { ok: true };
  });

  async function stage(id: string, requestId: string) {
    if (pendingHandoff(store, id)?.id !== requestId) return false;
    if (store.db.prepare('SELECT value FROM settings WHERE key=?').get(readyKey(id))?.value === 'staged') return true;
    const directory = conversationDirectory(store.dataDir, id);
    const files = mirrorStorageSize(directory) <= HANDOFF_LIMIT_BYTES ? await changes(id) : null;
    const pending = pendingHandoff(store, id);
    if (pending?.id !== requestId) return false;
    const identity = { conversationId: id, deviceId: pending.deviceId, requestId };
    const bytes = mirrorStorageSize(directory);
    if (hasUnknownOutcome(id)) throw new RpcFailure(RpcErrorCode.invalidParams, getI18n().cloudRun.deviceOutcomeUnknown);
    const packet = files && bytes <= HANDOFF_LIMIT_BYTES ? bundle(id, true) : null;
    const payload = packet && JSON.stringify(handoffPayload.parse({ ...identity, package: packet, changes: files }));
    const reserved = packet ? bytes - conversationFileSize(directory, 'messages.jsonl') + Buffer.byteLength(packet.files['messages.jsonl']) : bytes;
    if (payload === null || Buffer.byteLength(payload) > HANDOFF_LIMIT_BYTES || !mirrorFitsQuota(store, pending.deviceId, id, reserved)) {
      throw new RpcFailure(RpcErrorCode.diskFull, 'The conversation package exceeds its storage limit');
    }
    const data = Buffer.from(payload);
    store.transaction(() => {
      store.db.prepare('DELETE FROM handoff_packages WHERE conversation_id=?').run(id);
      const insert = store.db.prepare('INSERT INTO handoff_packages(conversation_id,offset,data) VALUES (?,?,?)');
      for (let offset = 0; offset < data.length; offset += HANDOFF_CHUNK_BYTES) {
        insert.run(id, offset, data.subarray(offset, offset + HANDOFF_CHUNK_BYTES));
      }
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
          if (state !== 'ready') {
            store.db.prepare('DELETE FROM handoff_packages WHERE conversation_id=?').run(id);
            store.db.prepare('DELETE FROM settings WHERE key=?').run(reservationKey(id));
          }
          store.db.prepare('UPDATE settings SET value=? WHERE key=?').run(state === 'failed' ? JSON.stringify({ message }) : state, readyKey(id));
        });
        events.publishEvent('handoff.pendingChanged', id, { conversationId: id, deviceId: pending.deviceId, requestId });
      };
      let staged: Promise<boolean> | undefined;
      const reserve = () => staged ??= stage(id, requestId).then(undefined, (error: unknown) => {
        const full = error instanceof Error && (('code' in error && (error.code === 'ENOSPC' || error.code === 'SQLITE_FULL' || error.code === RpcErrorCode.diskFull))
          || ('errcode' in error && typeof error.errcode === 'number' && (error.errcode & 255) === 13));
        if (full) publish('diskFull');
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

  router.register('handoff.pending', ({ after }, { device, afterReply }) => {
    const prefix = key('');
    const rows = store.db.prepare(`SELECT key,value FROM settings WHERE key LIKE ? AND key>? AND updated_by_device_id=?
      ORDER BY key LIMIT ?`).all(prefix + '%', key(after ?? ''), device.deviceId, PENDING_PAGE_SIZE + 1);
    const items = rows.slice(0, PENDING_PAGE_SIZE).map(row => {
      const conversationId = String(row.key).slice(prefix.length);
      const requestId = String(row.value);
      const state = readyState(conversationId);
      if (state.state === 'preparing') afterReply(() => { void prepare(conversationId, requestId); });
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

  router.register('handoff.toDevice.request', ({ conversationId: id, deviceId, clientRequestId, locationRevision: expected }, context) => {
    const row = store.db.prepare('SELECT location,workspace_kind FROM conversations WHERE id=? AND deleted_at IS NULL').get(id);
    if (!row || row.location !== 'cloud' || pendingHandoff(store, id) || expected !== locationRevision(store, id)) alreadyHandled();
    if (row.workspace_kind === 'cloudFolder') throw new RpcFailure(RpcErrorCode.invalidParams, 'A cloud folder stays on the server');
    if (deviceId !== context.device.deviceId || context.device.type !== 'desktop') throw new RpcFailure(RpcErrorCode.invalidParams, 'Invalid receiving computer');
    if (hasUnknownOutcome(id)) throw new RpcFailure(RpcErrorCode.invalidParams, getI18n().cloudRun.deviceOutcomeUnknown);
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
    context.afterReply(() => { void prepare(id, clientRequestId); });
    return { ok: true };
  });
  router.register('handoff.cancel', ({ conversationId: id, requestId }, context) => {
    const pending = pendingHandoff(store, id);
    if (!pending || pending.deviceId !== context.device.deviceId || (requestId && pending.id !== requestId)) {
      if (requestId) return { ok: true };
      alreadyHandled();
    }
    if (!requestId && readyState(id).state === 'ready') alreadyHandled();
    clearHandoff(store, id);
    service().cancelHandoff(id);
    return { ok: true };
  });
  router.register('handoff.toDevice.complete', ({ conversationId: id, requestId }, { device }) => {
    const pending = pendingHandoff(store, id);
    const completed = store.db.prepare(`SELECT 1 FROM settings s JOIN conversations c ON c.id=?
      WHERE s.key=? AND s.value=? AND c.location='device' AND c.device_id=? AND c.deleted_at IS NULL`)
      .get(id, completedKey(id), requestId, device.deviceId);
    if (completed) return { ok: true };
    if (!pending || pending.deviceId !== device.deviceId || pending.id !== requestId || readyState(id).state !== 'ready' || service().activeRun(id)) alreadyHandled();
    checkMirrorQuota(store, device.deviceId, id, mirrorStorageSize(conversationDirectory(store.dataDir, id)));
    const chunks = store.db.prepare('SELECT data FROM handoff_packages WHERE conversation_id=? ORDER BY offset').all(id);
    const { package: packet } = handoffPayload.parse(JSON.parse(Buffer.concat(chunks.map(row => row.data as Uint8Array)).toString('utf8')));
    const directory = conversationDirectory(store.dataDir, id);
    writeConversationFile(directory, 'messages.jsonl', packet.files['messages.jsonl']);
    service().goals.activations.delete(id);
    service().clearHandoffInputs(id);
    store.db.prepare("UPDATE conversations SET location='device',device_id=?,status='stopped',updated_at=? WHERE id=?").run(device.deviceId, store.now(), id);
    store.db.prepare(`INSERT INTO settings(key,value,updated_at,updated_by_device_id) VALUES(?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at,updated_by_device_id=excluded.updated_by_device_id`)
      .run(completedKey(id), requestId, store.now(), device.deviceId);
    clearHandoff(store, id);
    increaseRevision(store, id, device.deviceId);
    recordMirrorCursor(store, id, device.deviceId);
    return { ok: true };
  });
}
