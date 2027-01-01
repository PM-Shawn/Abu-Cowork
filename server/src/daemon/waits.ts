import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isBrowserToolName } from '@/core/permissions/browserToolPolicy';
import { RpcErrorCode, type methods } from '@abu/protocol';
import { WORKER_ERROR_CODES, type WaitKind } from '@abu/protocol/worker';
import type { JSONType, z } from 'zod';
import { RpcFailure } from '../link/rpcFailure';
import type { Store } from '../store/store';
import { WorkerRequestFailure } from './workerProcess';

// What a run waits on (tech plan §13): approvals (also the local step and the three
// browser hand-offs, told apart by `kind` in `detail`), questions, and external
// operations whose outcome is unknown. A wait never ends by itself. Each record
// carries a revision; an answer names the revision it read and only the first
// answer for that revision takes effect.

export type { WaitKind };

/** `ops.begin` for a tool use whose earlier attempt started and nobody has said whether it took effect. */
export const OP_UNDECIDED = WORKER_ERROR_CODES.opUndecided;

export interface PendingItem {
  kind: WaitKind;
  id: string;
  runId: string;
  conversationId: string;
  revision: number;
  detail: Record<string, JSONType>;
  summary: string;
  createdAt: number;
  remindedAt: number | null;
  rereminded: boolean;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** One line naming what the person is asked about. */
export function waitSummary(kind: WaitKind, detail: Record<string, unknown>): string {
  switch (kind) {
    case 'approval':
      return text(detail.summary) ?? text(detail.command) ?? text(detail.toolName) ?? kind;
    case 'question': {
      const questions = (detail.payload as { questions?: Array<{ question?: unknown }> } | undefined)?.questions ?? [];
      return questions.map((item) => text(item.question)).filter(Boolean).join(' / ') || kind;
    }
    case 'localStep':
      return text(detail.reason) ?? text(detail.tool) ?? kind;
    case 'outcome':
      return text(detail.userText) ?? text(detail.toolName) ?? kind;
    default:
      return text(detail.site) ?? text(detail.url) ?? text(detail.reason) ?? kind;
  }
}

interface ApprovalRow {
  id: string; run_id: string; conversation_id: string; summary: string; detail: string; revision: number;
  created_at: number; reminded_at: number | null; rereminded_at: number | null;
}
interface QuestionRow {
  id: string; run_id: string; conversation_id: string; prompt: string; revision: number;
  created_at: number; reminded_at: number | null; rereminded_at: number | null;
}
interface OpRow {
  id: string; run_id: string; conversation_id: string; tool_use_id: string; tool_name: string; input_digest: string;
  user_text: string | null; state: 'started' | 'completed' | 'uncertain' | 'resolved'; result: string | null;
  resolution: 'completed' | 'retry' | 'stop' | null; revision: number; started_at: number; reminded_at: number | null;
}

export interface FinishedOperation { result: unknown; isError?: boolean; userConfirmed?: true }

function matchesCall(toolUseId: string, detail: Record<string, unknown>, call: Record<string, unknown>): boolean {
  if (typeof call.inputDigest !== 'string' || typeof call.toolName !== 'string' || detail.toolName !== call.toolName) return false;
  // Browser approvals include the frame, origins and uploaded files in the id itself.
  if (isBrowserToolName(call.toolName)) return toolUseId.endsWith(':' + call.inputDigest);
  return detail.inputDigest === call.inputDigest;
}

function keepPending(store: Store, table: 'approvals' | 'questions', runId: string, toolUseId: string, detail: Record<string, unknown>) {
  const column = table === 'approvals' ? 'detail' : 'prompt';
  const row = store.db.prepare(`SELECT id, ${column} AS content FROM ${table} WHERE run_id = ? AND tool_use_id = ? AND state = 'pending'`)
    .get(runId, toolUseId) as { id: string; content: string } | undefined;
  if (!row) return false;
  const saved = JSON.parse(row.content) as Record<string, unknown>;
  if (saved.kind === detail.kind && saved.command === detail.command && saved.cwd === detail.cwd
    && (matchesCall(toolUseId, saved, detail) || isDeepStrictEqual(saved, detail))) return true;
  store.db.prepare(`UPDATE ${table} SET state = 'cancelled', revision = revision + 1 WHERE id = ?`).run(row.id);
  return false;
}

/**
 * A changed request gets a new id so a reply to the old display cannot settle it.
 * An outcome wait turns the tool use's started operation into an uncertain one. A step
 * on a computer removes its started operation: the request never reached the computer,
 * so it runs once the computer can take it. An operation started before keeps its row,
 * because the computer tells its attempts apart by a revision that only grows.
 */
export function enterWait(store: Store, input: { runId: string; conversationId: string; kind: WaitKind; toolUseId: string; detail: Record<string, unknown>; expert?: string }): void {
  const now = store.now();
  store.transaction(() => {
    if (input.kind === 'outcome') {
      const changed = store.db.prepare(`UPDATE external_ops SET state = 'uncertain', revision = revision + 1
        WHERE run_id = ? AND tool_use_id = ? AND state IN ('started', 'uncertain')`).run(input.runId, input.toolUseId);
      if (changed.changes === 0) throw new WorkerRequestFailure(-32602, 'No started operation for this outcome');
    } else if (input.kind === 'question') {
      if (!keepPending(store, 'questions', input.runId, input.toolUseId, input.detail)) {
        store.db.prepare(`INSERT INTO questions (id, run_id, conversation_id, tool_use_id, expert, prompt, revision, state, created_at)
          VALUES (?, ?, ?, ?, ?, ?, 0, 'pending', ?)`).run(randomUUID(), input.runId, input.conversationId, input.toolUseId, input.expert ?? null,
          JSON.stringify(input.detail), now);
      }
    } else {
      if (input.kind === 'localStep' || (input.kind === 'approval' && input.detail.deviceId && input.detail.argsSha256)) {
        store.db.prepare("DELETE FROM external_ops WHERE run_id = ? AND tool_use_id = ? AND state = 'started' AND revision = 0").run(input.runId, input.toolUseId);
        store.db.prepare(`UPDATE external_ops SET state = 'resolved', resolution = 'retry', revision = revision + 1
          WHERE run_id = ? AND tool_use_id = ? AND state = 'started'`).run(input.runId, input.toolUseId);
      }
      const detail = { ...input.detail, kind: input.kind };
      if (!keepPending(store, 'approvals', input.runId, input.toolUseId, detail)) {
        store.db.prepare(`INSERT INTO approvals (id, run_id, conversation_id, tool_use_id, expert, summary, detail, revision, state, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'pending', ?)`).run(randomUUID(), input.runId, input.conversationId, input.toolUseId, input.expert ?? null,
          waitSummary(input.kind, input.detail), JSON.stringify(detail), now);
      }
    }
    store.db.prepare('UPDATE runs SET waiting_for = COALESCE(waiting_for, ?) WHERE id = ?').run(input.kind, input.runId);
  });
}

export function lookupApproval(store: Store, runId: string, toolUseId: string, call?: Record<string, unknown>): { decision: 'allow' | 'deny' | 'confirm' } | null {
  const row = store.db.prepare(`SELECT state, detail FROM approvals WHERE run_id = ? AND tool_use_id = ?
    ORDER BY rowid DESC LIMIT 1`).get(runId, toolUseId) as { state: string; detail: string } | undefined;
  if (!row || row.state === 'cancelled') return null;
  const detail = JSON.parse(row.detail) as Record<string, unknown>;
  if (detail.kind === 'approval') {
    if (!call || typeof call.toolName !== 'string' || detail.toolName !== call.toolName) return null;
    if (detail.inputDigest == null && !isBrowserToolName(call.toolName)) return { decision: 'confirm' };
    if (!matchesCall(toolUseId, detail, call)) return null;
    if (row.state === 'pending') return { decision: 'confirm' };
  } else if (!['login', 'verification', 'payment'].includes(String(detail.kind)) || call?.toolName !== undefined) return null;
  if (row.state !== 'allowed' && row.state !== 'denied') return null;
  return { decision: row.state === 'allowed' ? 'allow' : 'deny' };
}

export function lookupAnswers(store: Store, runId: string, toolUseId: string, call: Record<string, unknown>): { answers: unknown[] | null; chatReply?: string } | null {
  const row = store.db.prepare(`SELECT state, prompt, answer FROM questions WHERE run_id = ? AND tool_use_id = ?
    ORDER BY rowid DESC LIMIT 1`).get(runId, toolUseId) as { state: string; prompt: string; answer: string } | undefined;
  if (row?.state !== 'answered' || !matchesCall(toolUseId, JSON.parse(row.prompt), call)) return null;
  const answer = JSON.parse(row.answer) as unknown[] | { chatReply: string } | null;
  return answer && !Array.isArray(answer) ? { answers: [], ...answer } : { answers: answer };
}

/** Everything the run waits on, oldest first. */
export function pendingItems(store: Store, runId: string): PendingItem[] {
  const approvals = (store.db.prepare("SELECT * FROM approvals WHERE run_id = ? AND state = 'pending'").all(runId) as unknown as ApprovalRow[])
    .map((row): PendingItem => {
      const detail = JSON.parse(row.detail) as PendingItem['detail'];
      delete detail.inputDigest;
      return {
        kind: detail.kind as WaitKind, id: row.id, runId: row.run_id, conversationId: row.conversation_id, revision: row.revision,
        detail, summary: row.summary, createdAt: row.created_at, remindedAt: row.reminded_at, rereminded: row.rereminded_at !== null,
      };
    });
  const questions = (store.db.prepare("SELECT * FROM questions WHERE run_id = ? AND state = 'pending'").all(runId) as unknown as QuestionRow[])
    .map((row): PendingItem => {
      const detail = JSON.parse(row.prompt) as PendingItem['detail'];
      delete detail.inputDigest;
      return {
        kind: 'question', id: row.id, runId: row.run_id, conversationId: row.conversation_id, revision: row.revision,
        detail, summary: waitSummary('question', detail), createdAt: row.created_at, remindedAt: row.reminded_at, rereminded: row.rereminded_at !== null,
      };
    });
  const outcomes = (store.db.prepare("SELECT * FROM external_ops WHERE run_id = ? AND state = 'uncertain'").all(runId) as unknown as OpRow[])
    .map((row): PendingItem => {
      const detail = { toolName: row.tool_name, userText: row.user_text ?? row.tool_name };
      return {
        kind: 'outcome', id: row.id, runId: row.run_id, conversationId: row.conversation_id, revision: row.revision,
        detail, summary: waitSummary('outcome', detail), createdAt: row.started_at, remindedAt: row.reminded_at, rereminded: true,
      };
    });
  return [...approvals, ...questions, ...outcomes].sort((a, b) => a.createdAt - b.createdAt);
}

/** The same wait appears in the conversation list and the run.state event. */
export function currentWait(store: Store, runId: string) {
  const [item] = pendingItems(store, runId);
  return {
    waitingFor: item.kind,
    pending: { id: item.id, revision: item.revision, detail: { ...item.detail, summary: item.summary } },
  };
}

/** Whether the tool use has an approval, a question or another step of the person still open. */
export function waitsForPerson(store: Store, runId: string, toolUseId: string): boolean {
  return store.db.prepare(`SELECT 1 FROM approvals WHERE run_id = ? AND state = 'pending'
    AND (tool_use_id = ? OR (json_extract(detail, '$.kind') = 'approval' AND tool_use_id = ? || ':' || substr(tool_use_id, -64)
      AND substr(tool_use_id, -64) NOT GLOB '*[^0-9a-f]*'))`).get(runId, toolUseId, toolUseId) !== undefined
    || store.db.prepare("SELECT 1 FROM questions WHERE run_id = ? AND tool_use_id = ? AND state = 'pending'").get(runId, toolUseId) !== undefined;
}

/** Pending approvals and questions of every waiting run that still need their second notice. */
export function itemsAwaitingReminder(store: Store): PendingItem[] {
  const runs = store.db.prepare("SELECT id FROM runs WHERE state = 'waiting'").all() as Array<{ id: string }>;
  return runs.flatMap((run) => pendingItems(store, run.id)).filter((item) => item.kind !== 'outcome' && !item.rereminded);
}

function itemTable(kind: WaitKind): 'approvals' | 'questions' | 'external_ops' {
  return kind === 'question' ? 'questions' : kind === 'outcome' ? 'external_ops' : 'approvals';
}

/** An operation waiting on the person gets one notice and no reminder, so it has no `rereminded_at`. */
export function markReminded(store: Store, item: PendingItem, column: 'reminded_at' | 'rereminded_at'): void {
  if (item.kind === 'outcome' && column !== 'reminded_at') throw new Error('An operation waiting on the person is never reminded');
  store.db.prepare(`UPDATE ${itemTable(item.kind)} SET ${column} = ? WHERE id = ?`).run(store.now(), item.id);
}

function settleFailure(store: Store, table: 'approvals' | 'questions' | 'external_ops', id: string, what: string): never {
  const row = store.db.prepare(`SELECT id FROM ${table} WHERE id = ?`).get(id);
  if (!row) throw new RpcFailure(RpcErrorCode.notFound, `${what} not found`);
  throw new RpcFailure(RpcErrorCode.alreadyHandled, `${what} was already handled`);
}

function runOf(store: Store, table: 'approvals' | 'questions' | 'external_ops', id: string): { runId: string; conversationId: string } {
  const row = store.db.prepare(`SELECT run_id, conversation_id FROM ${table} WHERE id = ?`).get(id) as { run_id: string; conversation_id: string };
  return { runId: row.run_id, conversationId: row.conversation_id };
}

export function decideApproval(store: Store, input: { approvalId: string; revision: number; allow: boolean; deviceId: string | null }): { runId: string; conversationId: string } {
  return store.transaction(() => {
    if (input.allow && store.db.prepare(`SELECT 1 FROM approvals WHERE id = ? AND state = 'pending'
      AND json_extract(detail, '$.kind') IN ('login', 'verification', 'payment')`).get(input.approvalId)) {
      throw new RpcFailure(RpcErrorCode.invalidRequest, 'Complete this step in the displayed browser');
    }
    const changed = store.db.prepare(`UPDATE approvals SET state = ?, revision = revision + 1, decided_by = ?, decided_at = ?
      WHERE id = ? AND revision = ? AND state = 'pending'`).run(input.allow ? 'allowed' : 'denied', input.deviceId, store.now(), input.approvalId, input.revision);
    if (changed.changes === 0) settleFailure(store, 'approvals', input.approvalId, 'Approval');
    return runOf(store, 'approvals', input.approvalId);
  });
}

/**
 * The answer the worker hands to the question tool. A single question takes the text
 * as its one choice; several questions take a JSON array with the choices of each.
 */
function answersFor(prompt: Record<string, unknown>, answer: string): Array<{ header: string; question: string; selected: string[] }> {
  const questions = ((prompt.payload as { questions?: Array<{ header?: unknown; question?: unknown }> } | undefined)?.questions ?? [])
    .map((item) => ({ header: String(item.header ?? ''), question: String(item.question ?? '') }));
  if (!answer.trim()) throw new RpcFailure(RpcErrorCode.invalidParams, 'An answer is required');
  if (questions.length === 1) return [{ ...questions[0], selected: [answer] }];
  const selected = JSON.parse(answer) as unknown;
  if (!Array.isArray(selected) || selected.length !== questions.length ||
      !selected.every((choices) => Array.isArray(choices) && choices.length > 0
        && choices.every((choice) => typeof choice === 'string' && choice.trim().length > 0))) {
    throw new RpcFailure(RpcErrorCode.invalidParams, 'Answer every question with a list of choices');
  }
  return questions.map((item, index) => ({ ...item, selected: selected[index] as string[] }));
}

export type QuestionReply = z.output<(typeof methods)['questions.answer']['params']>['answer'];

/** What is kept of a reply: the choices, the words written in the message field, or null for a closed question. */
function answerOf(prompt: Record<string, unknown>, reply: QuestionReply) {
  if (reply === null) return null;
  if (typeof reply === 'string') return answersFor(prompt, reply);
  if ((prompt.payload as { confirm?: unknown } | undefined)?.confirm) {
    throw new RpcFailure(RpcErrorCode.invalidParams, 'A plan is approved or refused by its own choices');
  }
  return reply;
}

export function answerQuestion(store: Store, input: { questionId: string; revision: number; answer: QuestionReply; deviceId: string | null }): { runId: string; conversationId: string } {
  return store.transaction(() => {
    const row = store.db.prepare('SELECT prompt FROM questions WHERE id = ?').get(input.questionId) as { prompt: string } | undefined;
    if (!row) throw new RpcFailure(RpcErrorCode.notFound, 'Question not found');
    const answers = answerOf(JSON.parse(row.prompt) as Record<string, unknown>, input.answer);
    const changed = store.db.prepare(`UPDATE questions SET state = 'answered', answer = ?, revision = revision + 1, answered_by = ?, answered_at = ?
      WHERE id = ? AND revision = ? AND state = 'pending'`).run(JSON.stringify(answers), input.deviceId, store.now(), input.questionId, input.revision);
    if (changed.changes === 0) settleFailure(store, 'questions', input.questionId, 'Question');
    return runOf(store, 'questions', input.questionId);
  });
}

export function resolveOutcome(store: Store, input: { opId: string; revision: number; choice: 'completed' | 'retry' | 'stop' }): { runId: string; conversationId: string } {
  return store.transaction(() => {
    const changed = store.db.prepare(`UPDATE external_ops SET state = 'resolved', resolution = ?, revision = revision + 1, completed_at = ?
      WHERE id = ? AND revision = ? AND state = 'uncertain'`).run(input.choice, store.now(), input.opId, input.revision);
    if (changed.changes === 0) settleFailure(store, 'external_ops', input.opId, 'Operation');
    return runOf(store, 'external_ops', input.opId);
  });
}

/** Approvals and questions still open when their run ends are cancelled. */
export function cancelPending(store: Store, runId: string): void {
  store.db.prepare("UPDATE approvals SET state = 'cancelled', revision = revision + 1 WHERE run_id = ? AND state = 'pending'").run(runId);
  store.db.prepare("UPDATE questions SET state = 'cancelled', revision = revision + 1 WHERE run_id = ? AND state = 'pending'").run(runId);
  store.db.prepare("UPDATE external_ops SET state = 'resolved', resolution = 'stop', revision = revision + 1 WHERE run_id = ? AND state = 'uncertain'").run(runId);
}

/**
 * Ends what an expert the person stopped waits for: its approvals are refused and its questions and uncertain outcomes
 * closed. Returns the approvals; `undefined` when it waited for nothing.
 */
export function refuseExpertWaits(store: Store, runId: string, expert: string, deviceId: string | null): { id: string; toolUseId: string }[] | undefined {
  const approvals = store.db.prepare(`UPDATE approvals SET state = 'denied', revision = revision + 1, decided_by = ?, decided_at = ?
    WHERE run_id = ? AND expert = ? AND state = 'pending' RETURNING id, tool_use_id`).all(deviceId, store.now(), runId, expert)
    .map(row => ({ id: String(row.id), toolUseId: String(row.tool_use_id) }));
  const questions = store.db.prepare(`UPDATE questions SET state = 'cancelled', revision = revision + 1
    WHERE run_id = ? AND expert = ? AND state = 'pending'`).run(runId, expert);
  const outcomes = store.db.prepare(`UPDATE external_ops SET state = 'resolved', resolution = 'stop', revision = revision + 1
    WHERE run_id = ? AND expert = ? AND state = 'uncertain'`).run(runId, expert);
  return approvals.length || questions.changes || outcomes.changes ? approvals : undefined;
}

/**
 * `ops.begin`: a completed operation hands back its result, one the person confirmed hands
 * back `confirmedText` (worded in the language the resumed run has), one the person chose
 * to run again starts over, and one nobody decided is refused.
 */
export function beginOperation(store: Store, input: {
  runId: string; conversationId: string; toolUseId: string; toolName: string; inputDigest: string; argumentsDigest?: string; userText: string;
  confirmedText: string; expert?: string;
}): { kind: 'execute'; opId: string } | { kind: 'completed' } & FinishedOperation {
  return store.transaction(() => {
    const row = store.db.prepare('SELECT * FROM external_ops WHERE tool_use_id = ?').get(input.toolUseId) as unknown as OpRow | undefined;
    if (!row) {
      const opId = randomUUID();
      store.db.prepare(`INSERT INTO external_ops (id, run_id, conversation_id, tool_use_id, expert, tool_name, input_digest, arguments_digest, user_text, state, revision, started_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'started', 0, ?)`).run(opId, input.runId, input.conversationId, input.toolUseId, input.expert ?? null, input.toolName,
        input.inputDigest, input.argumentsDigest ?? null, input.userText, store.now());
      return { kind: 'execute', opId };
    }
    if (row.run_id !== input.runId || row.conversation_id !== input.conversationId || row.tool_name !== input.toolName || row.input_digest !== input.inputDigest) {
      throw new WorkerRequestFailure(-32602, 'This tool use was recorded with another input');
    }
    const finished = finishedOperation(row, input.confirmedText);
    if (finished) return { kind: 'completed', ...finished };
    if (row.state === 'resolved' && row.resolution === 'retry') {
      store.db.prepare(`UPDATE external_ops SET state = 'started', resolution = NULL, result = NULL, completed_at = NULL,
        revision = revision + 1, started_at = ? WHERE id = ?`).run(store.now(), row.id);
      return { kind: 'execute', opId: row.id };
    }
    throw new WorkerRequestFailure(OP_UNDECIDED, 'Nobody has said whether this operation took effect');
  });
}

/** `ops.lookup`: what `ops.begin` would hand back for a finished operation, found by the arguments the model gave. */
export function lookupOperation(store: Store, input: {
  runId: string; conversationId: string; toolUseId: string; toolName: string; argumentsDigest: string; confirmedText: string;
}): FinishedOperation | null {
  const row = store.db.prepare(`SELECT * FROM external_ops WHERE tool_use_id = ? AND run_id = ? AND conversation_id = ? AND tool_name = ? AND arguments_digest = ?`)
    .get(input.toolUseId, input.runId, input.conversationId, input.toolName, input.argumentsDigest) as unknown as OpRow | undefined;
  return row && finishedOperation(row, input.confirmedText) || null;
}

/** The result of the tool use's operation, if it took effect. */
export function operationResult(store: Store, input: {
  runId: string; conversationId: string; toolUseId: string; confirmedText: string;
}): FinishedOperation | undefined {
  const row = store.db.prepare('SELECT * FROM external_ops WHERE tool_use_id = ? AND run_id = ? AND conversation_id = ?')
    .get(input.toolUseId, input.runId, input.conversationId) as unknown as OpRow | undefined;
  return row && finishedOperation(row, input.confirmedText);
}

/** The result of an operation that took effect; undefined while its outcome is open. */
function finishedOperation(row: Pick<OpRow, 'state' | 'resolution' | 'result'>, confirmedText: string): FinishedOperation | undefined {
  if (row.state === 'completed') return storedResult(JSON.parse(row.result!) as unknown);
  if (row.state === 'resolved' && row.resolution === 'completed') return { result: confirmedText, userConfirmed: true };
  return undefined;
}

/**
 * A tool result is text or a list of content blocks. One whose tool stated its status is stored
 * as `{ result, isError }`, a form no tool result has.
 */
function storedResult(stored: unknown): { result: unknown; isError?: boolean } {
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return { result: stored };
  const { result, isError } = stored as { result: unknown; isError: unknown };
  if (typeof isError !== 'boolean') throw new Error('A stored operation result has no valid status');
  return { result, isError };
}

/** Returns the tool use the operation belongs to. */
export function completeOperation(store: Store, input: { runId: string; opId: string; result: unknown; isError?: boolean }): string {
  const stored = input.isError === undefined ? input.result : { result: input.result, isError: input.isError };
  const completed = store.db.prepare(`UPDATE external_ops SET state = 'completed', result = ?, completed_at = ?, revision = revision + 1
    WHERE id = ? AND run_id = ? AND state = 'started' RETURNING tool_use_id`).get(JSON.stringify(stored), store.now(), input.opId, input.runId);
  if (!completed) throw new WorkerRequestFailure(-32602, 'Operation is not waiting for its result');
  return completed.tool_use_id as string;
}

/** Operations of the run that started and never reported a result. */
export function startedOperations(store: Store, runId: string): Array<{ id: string; toolUseId: string }> {
  return (store.db.prepare("SELECT id, tool_use_id FROM external_ops WHERE run_id = ? AND state = 'started'").all(runId) as Array<{ id: string; tool_use_id: string }>)
    .map((row) => ({ id: row.id, toolUseId: row.tool_use_id }));
}

export function operationState(store: Store, runId: string, toolUseId: string): OpRow['state'] | undefined {
  const row = store.db.prepare('SELECT state FROM external_ops WHERE run_id = ? AND tool_use_id = ?').get(runId, toolUseId) as { state: OpRow['state'] } | undefined;
  return row?.state;
}

export function markUncertain(store: Store, opId: string): void {
  store.db.prepare("UPDATE external_ops SET state = 'uncertain', revision = revision + 1 WHERE id = ? AND state = 'started'").run(opId);
}
