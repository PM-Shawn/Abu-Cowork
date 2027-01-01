import type { CommandKind, RpcErrorCode } from '@abu/protocol';
import type { Store } from '../store/store';

// What happened to each conversation, in order. The updater removes devices and is built without the
// daemon, so this module reads nothing of it; `deviceCommands.ts` carries out what devices ask.

/** What the server did to a conversation by itself, or as the effect of a device's command. */
export type ServerEventKind =
  | 'input.added' | 'input.running' | 'input.waiting' | 'input.requeued' | 'input.ended' | 'input.revoked'
  | 'move.ready' | 'move.ended' | 'location.released' | 'device.removed' | 'restore';

/** The device request a command is about, other than the one that carries it. */
export interface TargetRequest { deviceId: string; requestId: string }

/** `live`: the result is a `Conclusion`. */
export type CommandOutcome = { result: unknown; live?: true } | { refusal: { code: RpcErrorCode; message: string } };

export interface RecordedCommand {
  kind: CommandKind;
  conversationId: string;
  seq: number;
  digest: string;
  outcome: CommandOutcome;
}

/** The conversations whose device command is being carried out, per store. */
const carriedOut = new WeakMap<object, Set<string>>();

/** Takes the conversation's next number. The conversation's copies are read again for it. */
function nextSeq({ db }: Pick<Store, 'db'>, conversationId: string): number {
  const { seq } = db.prepare(`INSERT INTO conversation_heads (conversation_id, seq) VALUES (?, 1)
    ON CONFLICT(conversation_id) DO UPDATE SET seq = seq + 1 RETURNING seq`).get(conversationId) as { seq: number };
  db.prepare('UPDATE conversations SET content_revision = content_revision + 1 WHERE id = ?').run(conversationId);
  return seq;
}

/** Carries out a device's command under the conversation's next number, which comes before the events the command leads to. */
export function withCommandSeq<T>(store: Pick<Store, 'db'>, conversationId: string, work: () => T): { seq: number; result: T } {
  const running = carriedOut.get(store) ?? new Set<string>();
  carriedOut.set(store, running);
  running.add(conversationId);
  try {
    const seq = nextSeq(store, conversationId);
    return { seq, result: work() };
  } finally { running.delete(conversationId); }
}

/** The run's worker is about to write the conversation's files. */
export function registerWrite(store: Pick<Store, 'db'>, conversationId: string, runId: string): void {
  store.db.prepare(`INSERT INTO conversation_heads (conversation_id, seq, writing_run_id) VALUES (?, 0, ?)
    ON CONFLICT(conversation_id) DO UPDATE SET writing_run_id = excluded.writing_run_id`).run(conversationId, runId);
}

/** The write is done, or its worker has gone in the middle of it: copies of the conversation are read again. */
export function finishWrite({ db }: Pick<Store, 'db'>, conversationId: string): void {
  if (!db.prepare('UPDATE conversation_heads SET writing_run_id = NULL WHERE conversation_id = ? AND writing_run_id IS NOT NULL')
    .run(conversationId).changes) return;
  db.prepare('UPDATE conversations SET content_revision = content_revision + 1 WHERE id = ?').run(conversationId);
}

/** The writes the previous daemon's workers left unfinished. */
export function finishLeftWrites(store: Store): void {
  store.transaction(() => {
    const left = store.db.prepare('SELECT conversation_id FROM conversation_heads WHERE writing_run_id IS NOT NULL').all();
    for (const row of left) finishWrite(store, String(row.conversation_id));
  });
}

/** The command the request `requestId` of `deviceId` was recorded as. */
export function recordedCommand(store: Store, deviceId: string, requestId: string): RecordedCommand | undefined {
  const row = store.db.prepare('SELECT conversation_id, seq, kind, digest, outcome FROM commands WHERE device_id = ? AND request_id = ?')
    .get(deviceId, requestId) as { conversation_id: string; seq: number; kind: CommandKind; digest: string; outcome: string } | undefined;
  return row && { kind: row.kind, conversationId: row.conversation_id, seq: row.seq, digest: row.digest, outcome: JSON.parse(row.outcome) as CommandOutcome };
}

/** The device took the request back (`inputs.revoke`, `handoff.toDevice.revoke`, `handoff.toCloud.revoke`): it has no effect any more. */
export function isRevokedRequest(store: Pick<Store, 'db'>, deviceId: string, requestId: string): boolean {
  return store.db.prepare(`SELECT 1 FROM revocations WHERE device_id = ? AND source_request_id = ?
    UNION ALL SELECT 1 FROM commands WHERE target_device_id = ? AND target_request_id = ? AND kind IN ('moveBack.revoke', 'toCloud.revoke')`)
    .get(deviceId, requestId, deviceId, requestId) !== undefined;
}

/**
 * Records what the server did to the conversation, and answers with its number; call it in the
 * transaction that does it. An input a device's command brings is part of that command.
 */
export function appendEvent(store: Pick<Store, 'db' | 'now'>, conversationId: string, kind: ServerEventKind, details: Record<string, unknown> = {},
  target?: TargetRequest): number | undefined {
  if (kind === 'input.added' && carriedOut.get(store)?.has(conversationId)) return undefined;
  const seq = nextSeq(store, conversationId);
  store.db.prepare(`INSERT INTO commands (conversation_id, seq, kind, target_device_id, target_request_id, outcome, at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(conversationId, seq, kind, target?.deviceId ?? null, target?.requestId ?? null, JSON.stringify(details), store.now());
  return seq;
}
