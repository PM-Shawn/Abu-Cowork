import { lstatSync } from 'node:fs';
import { actionsFor, INPUT_CHUNK_BYTES, joinRecords, RpcErrorCode, type CommandKind, type InputAttachment } from '@abu/protocol';
import { GOAL_MAX_MAX_ROUNDS } from '@/core/goal/goalTypes';
import { RetryableRpcFailure, RpcFailure } from '../link/rpcFailure';
import type { MethodRouter } from '../link/session';
import type { Store } from '../store/store';
import { Conclusion, UnrecordedAnswer } from './commandAnswers';
import { appendEvent, recordedCommand } from './conversationLog';
import { isOnlyCreated } from './createRequests';
import { refusalCodeOf, type CommandTarget } from './deviceCommands';
import { confirmPlace, conversationNow, isDeleted, requireHere } from './conversationNow';
import { requireFinishedFileOps } from './fileOps';
import { readConversationGoal } from './goals';
import { inFolder } from './heldFolder';
import { inputAttachments, isStopping, recordOf } from './inputRecords';
import { findInput, holdOf, inputSender, openInputs, receiveInput, recordRevocation, requireNotRevoked, type InputRow } from './inputs';
import { messageFilesFolder, releaseMessageFiles } from './messageFiles';
import { offeredPlaces, unfinishedMove, type MoveCause } from './moves';
import { openInFolder } from './results';
import { startedRunService, type RunService } from './runs';
import { rejectReservedConversationId } from './workspaces';

// The requests of servers advertising `inputs` about the messages of a conversation. What a
// request may do follows from the message as it is now, not from what the device showed.

const about = (kind: CommandKind) => ({ conversationId }: { conversationId: string }): CommandTarget => ({ conversationId, kind });

/** A conversation whose files still change waits for that change, as for every run request. */
function guardConversation(router: MethodRouter, store: Store,
  methods: readonly ('inputs.decide' | 'inputs.revoke' | 'inputs.received' | 'tasks.continue' | 'tasks.retryNow')[]): void {
  for (const method of methods) {
    router.guard(method, ({ conversationId }) => {
      rejectReservedConversationId(conversationId);
      requireFinishedFileOps(store, conversationId);
    });
  }
}

/**
 * Carries out `work` on the messages of a conversation. A move to a computer that has not ended may
 * have packed them already: it ends, and the conversation goes on here.
 */
function endingMove(runs: RunService, conversationId: string, cause: MoveCause, work: () => void): void {
  const moved = runs.endMove(conversationId, cause);
  work();
  if (moved) runs.cancelHandoff(conversationId);
}

/** The part of the files from `offset` on that one answer carries, and where the next one begins. */
function attachmentParts(attachments: readonly InputAttachment[], offset: number) {
  const total = attachments.reduce((sum, { size }) => sum + size, 0);
  if (offset > 0 && offset >= total) throw new RpcFailure(RpcErrorCode.invalidParams, 'The offset is behind the end of the files');
  const end = Math.min(offset + INPUT_CHUNK_BYTES, total);
  let start = 0;
  const parts = attachments.flatMap(({ name, size }) => {
    const from = Math.max(offset, start), to = Math.min(end, start + size), begin = start;
    start += size;
    // An empty file goes with the bytes that follow it, and one at the very end with the last ones.
    const empty = size === 0 && begin >= offset && (begin < end || end === total);
    return from < to || empty ? [{ name, size, offset: empty ? 0 : from - begin, length: empty ? 0 : to - from }] : [];
  });
  return { parts, nextOffset: end < total ? end : null };
}

export function registerInputMethods(router: MethodRouter, store: Store, get: () => RunService | undefined): void {
  const runs = startedRunService(get);
  guardConversation(router, store, ['inputs.decide', 'inputs.received', 'tasks.continue', 'tasks.retryNow']);

  router.registerCommand('inputs.decide', about('input.decide'), (params, { device: { deviceId } }) => {
    const { conversationId, messageId, seenFact, decision, newMessageId, clientRequestId } = params;
    requireHere(store, conversationId);
    const row = findInput(store, conversationId, messageId);
    if (!row || row.hidden) return new Conclusion({ outcome: 'refused' });
    if (row.fact !== seenFact) {
      throw new UnrecordedAnswer(() => ({
        outcome: 'factChanged', record: recordOf(store, findInput(store, conversationId, messageId)!), replayed: false, now: conversationNow(store, deviceId, conversationId),
      }));
    }
    const action = decision === 'send' && seenFact !== 'never' ? 'resend' : decision;
    if (!actionsFor(recordOf(store, row),{ at: 'cloud', state: row.state, stopping: isStopping(store, row), canSend: true }).includes(action)) {
      return new Conclusion({ outcome: 'refused', messageId });
    }
    if (decision === 'send' && unfinishedMove(store, conversationId)?.state === 'preparing') {
      throw new RetryableRpcFailure(RpcErrorCode.conversationBusy, 'The conversation is moving to a computer');
    }
    if (newMessageId !== undefined) requireNotRevoked(store, deviceId, conversationId, newMessageId);
    endingMove(runs(), conversationId, { endedBy: 'messageDecided', by: deviceId }, () => {
      const current = findInput(store, conversationId, messageId)!;
      if (decision !== 'send') runs().withdrawInput(conversationId, current);
      else runs().sendWaiting(conversationId, current,
        newMessageId === undefined ? undefined : { messageId: newMessageId, broughtBy: { deviceId, requestId: clientRequestId, kind: 'send' } });
    });
    confirmPlace(store, conversationId);
    return new Conclusion({ outcome: 'accepted', messageId: newMessageId ?? messageId });
  });

  router.registerCommand('tasks.continue', about('continue'), ({ conversationId, goalId }, { device: { deviceId } }) => {
    requireHere(store, conversationId);
    if (unfinishedMove(store, conversationId)
      && (holdOf(store, conversationId) === 'none' || ![...openInputs(store, conversationId), ...offeredPlaces(store, conversationId)].some(({ state }) => state === 'queued'))) {
      throw new RetryableRpcFailure(RpcErrorCode.conversationBusy, 'The conversation is moving to a computer');
    }
    const goal = readConversationGoal(store, conversationId);
    const resumes = goal !== null && goal.state.phase !== 'complete' && !(goal.state.phase === 'active' && goal.activation?.armed)
      && goal.state.roundsStarted < GOAL_MAX_MAX_ROUNDS;
    if ((resumes || goalId !== undefined) && goal?.state.id !== goalId) {
      throw new UnrecordedAnswer(() => ({
        outcome: 'goalChanged', goal: readConversationGoal(store, conversationId), replayed: false, now: conversationNow(store, deviceId, conversationId),
      }));
    }
    runs().continueWork(conversationId, resumes ? goalId : undefined, deviceId);
    confirmPlace(store, conversationId);
    return new Conclusion({ outcome: 'accepted' });
  });

  router.registerCommand('tasks.retryNow', about('retryNow'), (params) => {
    const { conversationId, attempt } = params;
    requireHere(store, conversationId);
    return new Conclusion({
      retried: 'messageId' in params ? runs().retryMessageNow(conversationId, params.messageId, attempt)
        : runs().retryGoalNow(conversationId, params.goalId, params.round, attempt),
    });
  });

  router.register('inputs.received', ({ conversationId, handoffId, records, endedIds }, { device: { deviceId } }) => store.transaction(() => {
    const refused = (reason: 'notHanded' | 'recordMismatch') => ({ accepted: false, reason, now: conversationNow(store, deviceId, conversationId) });
    // The computer has it for good once it said so: what it adds later is taken as well.
    const handed = (messageId: string): InputRow | undefined => {
      const row = findInput(store, conversationId, messageId);
      return row?.holder === deviceId && row.handoff_id === handoffId && (row.state === 'handed' || row.received_at !== null) ? row : undefined;
    };
    const ended = new Set(endedIds);
    const known = new Map(records.map(record => [record.messageId, record]));
    const received = [...new Set([...known.keys(), ...ended])].map(messageId => ({ row: handed(messageId), record: known.get(messageId) }));
    const joined = received.flatMap(({ row, record }) => {
      if (!row) return [];
      const facts = record ? joinRecords(recordOf(store, row), record) : recordOf(store, row);
      return facts ? [{ row, facts }] : [];
    });
    if (received.some(({ row }) => !row)) return refused('notHanded');
    if (joined.length < received.length) return refused('recordMismatch');
    // With a deleted conversation nothing of the message stays here: its files go with the next cleanup.
    const deleted = isDeleted(store, conversationId);
    for (const { row, facts } of joined) receiveInput(store, row, facts, deleted || ended.has(row.message_id));
    store.db.prepare('UPDATE conversations SET content_revision = content_revision + 1 WHERE id = ?').run(conversationId);
    // The other computers showed these messages as on their way.
    if (!deleted && joined.some(({ row }) => row.received_at === null)) runs().listChanged(conversationId, deviceId);
    return { accepted: true, now: conversationNow(store, deviceId, conversationId) };
  }));

  router.register('inputs.attachments.get', async ({ conversationId, handoffId, messageId, offset }, { device: { deviceId } }) => {
    rejectReservedConversationId(conversationId);
    const missing = (message: string) => new RpcFailure(RpcErrorCode.notFound, message);
    const row = findInput(store, conversationId, messageId);
    if (handoffId === '') requireHere(store, conversationId);
    else if (row?.holder !== deviceId || row.handoff_id !== handoffId) throw missing('The message was not given to this computer');
    const place = row && !row.hidden ? messageFilesFolder(store, row) : undefined;
    if (!row || !place) throw missing('Message not found');
    const { root, folders } = place;
    const { parts, nextOffset } = attachmentParts(inputAttachments(row), offset);
    const files = [];
    for (const { name, size, offset: from, length } of parts) {
      const gone = () => missing(`The file ${name} is not here any more`);
      inFolder(root, folders, () => { if (!lstatSync(name, { throwIfNoEntry: false })) throw gone(); }, { unavailable: () => { throw gone(); } });
      const { handle, size: held } = await openInFolder(root, folders, name, name);
      try {
        if (held !== size) throw gone();
        const data = Buffer.alloc(length);
        for (let read = 0; read < length;) {
          const { bytesRead } = await handle.read(data, read, length - read, from + read);
          if (bytesRead === 0) throw gone();
          read += bytesRead;
        }
        files.push({ name, offset: from, data: data.toString('base64') });
      } finally { await handle.close(); }
    }
    return { files, nextOffset, now: conversationNow(store, deviceId, conversationId) };
  });
}

/** What an `inputs.revoke` that took effect concluded, as its command keeps it. */
function concludedRevocation(store: Store, deviceId: string, conversationId: string, messageId: string): Record<string, unknown> | undefined {
  const row = store.db.prepare(`SELECT json_extract(c.outcome, '$.result') AS result FROM commands c
    JOIN revocations r ON r.device_id = c.device_id AND r.conversation_id = c.conversation_id AND r.message_id = json_extract(c.outcome, '$.result.messageId')
    WHERE c.conversation_id = ? AND c.device_id = ? AND c.kind = 'input.revoke' AND r.message_id = ?
      AND json_extract(c.outcome, '$.result.outcome') = 'accepted' ORDER BY c.seq DESC LIMIT 1`).get(conversationId, deviceId, messageId);
  return row && JSON.parse(String(row.result)) as Record<string, unknown>;
}

/**
 * `inputs.revoke`. It belongs to the deletion of conversations (`registerStorageMethods`): the task
 * goes with its first message while nothing else was asked of it.
 */
export function registerInputRevocation(router: MethodRouter, store: Store, runs: () => RunService,
  deleteConversation: (id: string, deviceId: () => string) => void): void {
  guardConversation(router, store, ['inputs.revoke']);
  router.registerCommand('inputs.revoke', about('input.revoke'), (params, { device: { deviceId } }) => {
    const { conversationId, messageId, sourceKind, sourceRequestId, mode } = params;
    const earlier = concludedRevocation(store, deviceId, conversationId, messageId);
    if (earlier) return new Conclusion(earlier);
    const accepted = (input: 'neverReceived' | 'withdrawn' | 'committed', conversation: 'none' | 'removed' | 'kept') =>
      new Conclusion({ outcome: 'accepted', input, conversation, messageId });
    const row = findInput(store, conversationId, messageId);
    const sender = row && inputSender(row);
    const source = recordedCommand(store, deviceId, sourceRequestId);
    const carriedOut = source !== undefined && refusalCodeOf(source.outcome) === undefined;
    if (row ? sender?.deviceId !== deviceId || sender.requestId !== sourceRequestId : carriedOut) {
      return new Conclusion({ outcome: 'refused', refusalCode: RpcErrorCode.notYours, messageId });
    }
    if (!row && sourceKind === 'toCloud') return accepted('neverReceived', 'none');

    const neverRan = row?.fact === 'never' && row.state !== 'handed';
    // The messages this one replaced have left the conversation, so it stays there, to be stopped or taken out of the queue.
    const replacedOthers = sender?.kind === 'rerun' && row?.state !== 'ended';
    if (row && (!neverRan || replacedOthers) && mode === 'ifNotCommitted') return accepted('committed', isDeleted(store, conversationId) ? 'removed' : 'kept');

    recordRevocation(store, { deviceId, conversationId, messageId, sourceKind, sourceRequestId, mode });
    if (row && row.state !== 'handed' && row.state !== 'ended') {
      endingMove(runs(), conversationId, { endedBy: 'messageWithdrawn', by: deviceId }, () => {
        const current = findInput(store, conversationId, messageId)!;
        if (current.state === 'running') runs().stopWork(conversationId, runs().currentRun(conversationId)?.input_id ?? null);
        else runs().withdrawInput(conversationId, current);
      });
    }
    if (!row || neverRan) releaseMessageFiles(store, conversationId, messageId);
    appendEvent(store, conversationId, 'input.revoked', { messageId });

    const input = !row ? 'neverReceived' : neverRan ? 'withdrawn' : 'committed';
    if (isDeleted(store, conversationId)) return accepted(input, 'removed');
    if (!store.db.prepare('SELECT 1 FROM conversations WHERE id = ?').get(conversationId)) return accepted(input, 'none');
    if (sourceKind !== 'create' || !carriedOut || !isOnlyCreated(store, conversationId, deviceId, sourceRequestId)) return accepted(input, 'kept');
    deleteConversation(conversationId, () => deviceId);
    return accepted(input, 'removed');
  });
}
