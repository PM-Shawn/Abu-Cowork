import { createHash } from 'node:crypto';
import {
  INPUT_FACTS, inputDigestSource, rootOf, RpcErrorCode, type InputAttachment, type InputFact, type InputIdentity, type InputRecord,
} from '@abu/protocol';
import { RpcFailure } from '../link/rpcFailure';
import type { Store } from '../store/store';
import { readConversationGoal } from './goals';
import type { StartFile } from './startFile';

// Every message the server holds for a conversation has one row in `inputs`. This module is the
// only writer of those rows and of a conversation's `hold`; call it inside the transaction of the
// change. The words stay until the input ends, its identity and whether it may have run for good.

export type InputSource = 'user' | 'goal' | 'schedule' | 'trigger' | 'handoff';
export type InputState = 'queued' | 'waiting' | 'preparing' | 'running' | 'offered' | 'handed' | 'ended';
/** Why a conversation starts nothing by itself: the person paused it, or has to decide about a message that may have run. */
export type Hold = 'none' | 'user' | 'undecided';

/** The request that brought an input. */
export interface BroughtBy {
  deviceId: string;
  requestId?: string;
  kind: 'create' | 'send' | 'toCloud' | 'goalSet' | 'rerun';
}

/** What the run of an input starts with, besides its message. */
export type InputStart = Pick<StartFile, 'goal' | 'deviceTools' | 'connectors' | 'team'>;

interface InputBody {
  /** The person's words. */
  content: string;
  /** What the run is told, where that differs: the words and the places of the attachments. */
  text?: string;
  timestamp: number;
  start?: InputStart;
}

export interface InputRow {
  conversation_id: string;
  message_id: string;
  origin: string;
  source: InputSource;
  hidden: number;
  goal_id: string | null;
  digest: string;
  body: string | null;
  attachments: string;
  fact: InputFact;
  seen_fact: InputFact | null;
  ran_in: string | null;
  position: number;
  state: InputState;
  steer_run_id: string | null;
  /** The computer it was handed to, by which move, and when that computer said it has it. */
  holder: string | null;
  handoff_id: string | null;
  received_at: number | null;
  run_id: string | null;
  brought_by: string | null;
  /** How often its run has been prepared again, when the next time is, and why preparing it failed last. */
  prep_attempt: number;
  prep_retry_at: number | null;
  prep_reason: string | null;
  /** The conversation ran again from this message or an earlier one, and it is no part of it any more. */
  removed: number;
}

type Preparation = Pick<InputRow, 'prep_attempt' | 'prep_retry_at' | 'prep_reason'>;

/** The waits before a run that could not be prepared is prepared again. */
const PREPARATION_DELAYS_MS: readonly number[] = [60_000, 5 * 60_000, 15 * 60_000];
const PREPARED: Preparation = { prep_attempt: 0, prep_retry_at: null, prep_reason: null };

export interface NewInput {
  messageId: string;
  source: InputSource;
  hidden: boolean;
  content: string;
  text?: string;
  timestamp: number;
  attachments?: readonly InputAttachment[];
  goalId?: string;
  start?: InputStart;
  broughtBy?: BroughtBy;
  /** The run whose next step may read it. */
  steerRunId?: string;
  /** It may have run in this conversation before it came here. */
  mayHaveRun?: boolean;
  /** The messages it was made from, the earliest first, and what the person was shown about them. */
  origin?: readonly InputIdentity[];
  seenFact?: InputFact;
}

const OPEN = "('queued', 'waiting', 'preparing', 'running', 'offered')";

/** An input's fact only moves forward; `ranIn` is written with the first step. */
export function advance(current: Pick<InputRow, 'fact' | 'ran_in'>, fact: InputFact, ranIn: string): Pick<InputRow, 'fact' | 'ran_in'> {
  if (INPUT_FACTS.indexOf(fact) < INPUT_FACTS.indexOf(current.fact)) throw new Error(`An input that is ${current.fact} cannot become ${fact}`);
  return fact === 'never' ? { fact, ran_in: null } : { fact, ran_in: current.ran_in ?? ranIn };
}

export function inputBody(row: InputRow): InputBody {
  if (row.body === null) throw new Error(`The input ${row.message_id} has ended and has no words`);
  return JSON.parse(row.body) as InputBody;
}

/** What the run of the input is told. */
export function inputText(row: InputRow): string {
  const { content, text } = inputBody(row);
  return text ?? content;
}

export function inputOrigin(row: InputRow): InputIdentity[] {
  return JSON.parse(row.origin) as InputIdentity[];
}

export function digestOfInput(content: string, attachments: readonly InputAttachment[]): string {
  return createHash('sha256').update(inputDigestSource(content, attachments)).digest('hex');
}

export function inputSender(row: InputRow): BroughtBy | undefined {
  return row.brought_by === null ? undefined : JSON.parse(row.brought_by) as BroughtBy;
}

export function findInput(store: Pick<Store, 'db'>, conversationId: string, messageId: string): InputRow | undefined {
  return store.db.prepare('SELECT * FROM inputs WHERE conversation_id = ? AND message_id = ?').get(conversationId, messageId) as unknown as InputRow | undefined;
}

/** The inputs that have not ended and are here, in the order they run. */
export function openInputs(store: Pick<Store, 'db'>, conversationId: string): InputRow[] {
  return store.db.prepare(`SELECT * FROM inputs WHERE conversation_id = ? AND state IN ${OPEN} ORDER BY position`)
    .all(conversationId) as unknown as InputRow[];
}

/** No run has taken it: it waits in the queue, for the person, or for the computer the conversation moves to. */
export function isPending(row: InputRow): boolean {
  return row.state === 'waiting' || row.state === 'offered' || (row.state === 'queued' && row.run_id === null);
}

/** The next run may go on in the environment the conversation has. One whose run could not start has nothing there. */
export function usesEnvironment(row: InputRow): boolean {
  return row.state !== 'running' && !(row.state === 'waiting' && row.fact === 'never');
}

/** The input a run was started for; a compaction has none. */
export function inputOfRun(store: Pick<Store, 'db'>, runId: string): InputRow | undefined {
  return store.db.prepare(`SELECT i.* FROM runs r JOIN inputs i ON i.conversation_id = r.conversation_id AND i.message_id = r.input_id
    WHERE r.id = ?`).get(runId) as unknown as InputRow | undefined;
}

function currentSeq({ db }: Pick<Store, 'db'>, conversationId: string): number {
  const head = db.prepare('SELECT seq FROM conversation_heads WHERE conversation_id = ?').get(conversationId) as { seq: number } | undefined;
  return head?.seq ?? 0;
}

type Handover = Pick<InputRow, 'holder' | 'handoff_id' | 'received_at'>;
const HERE: Handover = { holder: null, handoff_id: null, received_at: null };

type Changes = Partial<Pick<InputRow, 'body' | 'fact' | 'ran_in' | 'position' | 'state' | 'steer_run_id' | 'run_id' | 'brought_by'> & Handover & Preparation>;

function update(store: Pick<Store, 'db'>, row: InputRow, changes: Changes): void {
  const next = { ...row, ...changes };
  store.db.prepare(`UPDATE inputs SET body = ?, fact = ?, ran_in = ?, position = ?, state = ?, steer_run_id = ?, holder = ?, handoff_id = ?,
    received_at = ?, run_id = ?, brought_by = ?, prep_attempt = ?, prep_retry_at = ?, prep_reason = ?, state_seq = ?
    WHERE conversation_id = ? AND message_id = ?`).run(
    next.body, next.fact, next.ran_in, next.position, next.state, next.steer_run_id, next.holder, next.handoff_id, next.received_at, next.run_id,
    next.brought_by, next.prep_attempt, next.prep_retry_at, next.prep_reason, currentSeq(store, row.conversation_id), row.conversation_id, row.message_id);
}

function lastPosition(store: Pick<Store, 'db'>, conversationId: string): number {
  return Number(store.db.prepare('SELECT COALESCE(MAX(position), 0) AS last FROM inputs WHERE conversation_id = ?').get(conversationId)!.last);
}

function insert(store: Pick<Store, 'db'>, row: Omit<InputRow, 'holder' | 'handoff_id' | 'received_at' | 'run_id' | 'removed' | keyof Preparation>): void {
  const seq = currentSeq(store, row.conversation_id);
  store.db.prepare(`INSERT INTO inputs (conversation_id, message_id, origin, source, hidden, goal_id, digest, body, attachments, fact, seen_fact, ran_in,
    position, state, steer_run_id, brought_by, source_seq, state_seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    row.conversation_id, row.message_id, row.origin, row.source, row.hidden, row.goal_id, row.digest, row.body, row.attachments, row.fact,
    row.seen_fact, row.ran_in, row.position, row.state, row.steer_run_id, row.brought_by, seq, seq);
}

/**
 * Takes an input at the end of the queue. One that left the server without running comes back under
 * its own id; one that may have run, here or where it was, waits for the person.
 */
export function addInput(store: Pick<Store, 'db'>, conversationId: string, input: NewInput): void {
  const { messageId, content, text, timestamp, start, attachments = [] } = input;
  const body = JSON.stringify({ content, ...(text !== undefined && text !== content && { text }), timestamp, ...(start && { start }) } satisfies InputBody);
  const earlier = findInput(store, conversationId, messageId);
  if (earlier && ((earlier.state !== 'ended' && earlier.state !== 'handed') || earlier.fact === 'finished')) {
    throw new RpcFailure(RpcErrorCode.invalidParams, 'Duplicate input');
  }
  const known = earlier ?? { fact: 'never' as const, ran_in: null };
  const facts = input.mayHaveRun && known.fact === 'never' ? advance(known, 'mayHaveRun', conversationId) : { fact: known.fact, ran_in: known.ran_in };
  const place = {
    ...facts, body, position: lastPosition(store, conversationId) + 1, state: facts.fact === 'never' ? 'queued' as const : 'waiting' as const,
    steer_run_id: input.steerRunId ?? null,
  };
  if (earlier) {
    update(store, earlier, { ...place, ...PREPARED, ...HERE, run_id: null, brought_by: input.broughtBy ? JSON.stringify(input.broughtBy) : earlier.brought_by });
    return;
  }
  insert(store, {
    conversation_id: conversationId, message_id: messageId, origin: JSON.stringify(input.origin ?? []), source: input.source, hidden: Number(input.hidden),
    goal_id: input.goalId ?? null, digest: digestOfInput(content, attachments), seen_fact: input.seenFact ?? null,
    attachments: JSON.stringify(attachments), brought_by: input.broughtBy ? JSON.stringify(input.broughtBy) : null, ...place,
  });
}

/** The input takes no part in anything any more. Its words go; what is known about it stays. */
export function endInput(store: Pick<Store, 'db'>, row: InputRow, finished = false): void {
  update(store, row, { ...(finished && advance(row, 'finished', row.conversation_id)), state: 'ended', steer_run_id: null, body: null,
    prep_retry_at: null });
}

/**
 * The conversation runs again from an earlier message, and these messages of the person leave it. One
 * the conversation came with has no row yet: it gets one, so every device knows that it ran and left.
 */
export function removeInputs(store: Pick<Store, 'db'>, conversationId: string, messages: readonly { id: string; content: string }[]): void {
  const mark = store.db.prepare('UPDATE inputs SET removed = 1, state_seq = ? WHERE conversation_id = ? AND message_id = ?');
  for (const { id, content } of messages) {
    if (!findInput(store, conversationId, id)) {
      insert(store, {
        conversation_id: conversationId, message_id: id, origin: '[]', source: 'user', hidden: 0, goal_id: null, digest: digestOfInput(content, []),
        body: null, attachments: '[]', fact: 'finished', seen_fact: null, ran_in: conversationId, position: lastPosition(store, conversationId) + 1,
        state: 'ended', steer_run_id: null, brought_by: null,
      });
    }
    mark.run(currentSeq(store, conversationId), conversationId, id);
  }
}

/**
 * The person sends an input again that may have run, and knows it: a new input takes its place in
 * the queue. With `last` it goes to the end, brought by the request that says so.
 */
export function resendInput(store: Pick<Store, 'db'>, row: InputRow, messageId: string, last?: { broughtBy: BroughtBy }): void {
  if (findInput(store, row.conversation_id, messageId)) throw new RpcFailure(RpcErrorCode.invalidParams, 'Duplicate input');
  insert(store, {
    ...row, message_id: messageId, origin: JSON.stringify([...inputOrigin(row), { conversationId: row.conversation_id, messageId: row.message_id }]),
    fact: 'never', seen_fact: 'mayHaveRun', ran_in: null, state: 'queued', steer_run_id: null,
    ...(last && { position: lastPosition(store, row.conversation_id) + 1, brought_by: JSON.stringify(last.broughtBy) }),
  });
  endInput(store, row);
}

/** The person sends an input that never ran: it goes to the end of the queue. */
export function sendInput(store: Pick<Store, 'db'>, row: InputRow): void {
  if (row.state !== 'waiting' || row.fact !== 'never') throw new Error(`The input ${row.message_id} is ${row.state} and ${row.fact}`);
  update(store, row, { state: 'queued', run_id: null, position: lastPosition(store, row.conversation_id) + 1, ...PREPARED });
}

/**
 * The computer the input was handed to has it, with what it knows of it: whether it may have run,
 * and whether it is done with it. It can say so again when it knows more.
 */
export function receiveInput(store: Pick<Store, 'db' | 'now'>, row: InputRow, { fact, ranIn }: { fact: InputFact; ranIn?: string }, ended: boolean): void {
  if (row.state !== 'handed' && (row.state !== 'ended' || row.received_at === null)) throw new Error(`The input ${row.message_id} is ${row.state}`);
  update(store, row, {
    ...(INPUT_FACTS.indexOf(fact) > INPUT_FACTS.indexOf(row.fact) && advance(row, fact, ranIn!)), received_at: row.received_at ?? store.now(),
    ...(ended && { state: 'ended' }), body: null,
  });
}

/** Every input that waits for the person and never ran goes back to its place in the queue. */
export function continueQueue(store: Pick<Store, 'db'>, conversationId: string): void {
  for (const row of openInputs(store, conversationId)) {
    if (row.state === 'waiting' && row.fact === 'never') update(store, row, { state: 'queued', run_id: null, ...PREPARED });
  }
}

/** The next input to run, or none while the conversation is held. */
export function nextInput(store: Pick<Store, 'db'>, conversationId: string): InputRow | undefined {
  if (holdOf(store, conversationId) !== 'none') return undefined;
  return openInputs(store, conversationId).find(row => row.state === 'queued' && row.run_id === null);
}

/** The conversations with an input no run has taken. */
export function conversationsWithQueue(store: Pick<Store, 'db'>): string[] {
  return store.db.prepare("SELECT DISTINCT conversation_id AS id FROM inputs WHERE state = 'queued' AND run_id IS NULL").all().map(row => String(row.id));
}

// ── Runs ─────────────────────────────────────────────────────────────────

/** A new run takes the input. */
export function takeInput(store: Pick<Store, 'db'>, conversationId: string, messageId: string, runId: string): void {
  const row = findInput(store, conversationId, messageId);
  if (row?.state !== 'queued' || row.run_id !== null) throw new RpcFailure(RpcErrorCode.invalidParams, 'Duplicate input');
  update(store, row, { run_id: runId, steer_run_id: null });
}

/** What the run starts with changed before it first started. */
export function saveInputStart(store: Pick<Store, 'db'>, row: InputRow, start: InputStart): void {
  update(store, row, { body: JSON.stringify({ ...inputBody(row), start } satisfies InputBody) });
}

/** The run has a slot, and gets its environment and its worker ready. */
export function prepareInput(store: Pick<Store, 'db'>, runId: string): void {
  const row = inputOfRun(store, runId);
  if (row?.state === 'queued') update(store, row, { state: 'preparing', prep_retry_at: null });
}

/** The run gave its slot back before a worker got the input: it waits in its place, and nothing counts as a failure. */
export function returnPrepared(store: Pick<Store, 'db'>, runId: string): void {
  const row = inputOfRun(store, runId);
  if (row?.state === 'preparing') update(store, row, { state: 'queued' });
}

/** Where a message made from the same first one may have run, other than `row` itself. */
function ranElsewhere(store: Pick<Store, 'db'>, row: InputRow): string | undefined {
  const origin = inputOrigin(row);
  // The person was told what happened to the message this one was made from.
  if (!origin.length || row.seen_fact !== null) return undefined;
  const root = rootOf({ conversationId: row.conversation_id, messageId: row.message_id, origin });
  const other = store.db.prepare(`SELECT ran_in FROM inputs WHERE fact != 'never' AND NOT (conversation_id = ? AND message_id = ?)
    AND ((conversation_id = ? AND message_id = ?) OR (json_extract(origin, '$[0].conversationId') = ? AND json_extract(origin, '$[0].messageId') = ?))
    ORDER BY rowid LIMIT 1`).get(row.conversation_id, row.message_id, root.conversationId, root.messageId, root.conversationId, root.messageId);
  return other && String(other.ran_in);
}

/**
 * The worker is about to get the input, which may have run from here on; a run that goes on has it
 * already. False when the input is not this run's to start any more. A message made from one that
 * may have run elsewhere meanwhile, which the person was not told, waits for them.
 */
export function grantInput(store: Pick<Store, 'db'>, runId: string): boolean {
  const row = inputOfRun(store, runId);
  if (!row) return true;
  if (row.run_id !== runId) return false;
  if (row.state === 'running') return true;
  if (row.state !== 'preparing' || row.fact !== 'never') return false;
  const ranIn = ranElsewhere(store, row);
  if (ranIn !== undefined) {
    update(store, row, { ...advance(row, 'mayHaveRun', ranIn), state: 'waiting', run_id: null, ...PREPARED });
    holdAfter(store, row.conversation_id, 'failure');
    return false;
  }
  update(store, row, { ...advance(row, 'mayHaveRun', row.conversation_id), state: 'running', ...PREPARED });
  return true;
}

/** The run could not be prepared, for a reason that passes: it waits in its place until the next time. False once every time is used up. */
export function retryInput(store: Pick<Store, 'db' | 'now'>, row: InputRow, reason: string): boolean {
  const delay = PREPARATION_DELAYS_MS[row.prep_attempt];
  if (delay === undefined) return false;
  update(store, row, { state: 'queued', prep_attempt: row.prep_attempt + 1, prep_retry_at: store.now() + delay, prep_reason: reason });
  return true;
}

/** The wait of a run for its next preparation is over. */
export function endRetryWait(store: Pick<Store, 'db'>, runId: string): void {
  const row = inputOfRun(store, runId);
  if (row && row.prep_retry_at !== null) update(store, row, { prep_retry_at: null });
}

/** The runs that wait until they are prepared again. */
export function retryWaits(store: Pick<Store, 'db'>): { runId: string; conversationId: string; at: number }[] {
  return store.db.prepare(`SELECT run_id AS runId, conversation_id AS conversationId, prep_retry_at AS at FROM inputs
    WHERE state = 'queued' AND run_id IS NOT NULL AND prep_retry_at IS NOT NULL`).all() as { runId: string; conversationId: string; at: number }[];
}

/** The messages the person sent for the run's next step. The worker has them, and has not taken them into the conversation. */
export function takeSteering(store: Pick<Store, 'db'>, conversationId: string, runId: string): InputRow[] {
  const taken = openInputs(store, conversationId).filter(row => row.steer_run_id === runId && isPending(row));
  for (const row of taken) update(store, row, { state: 'preparing', run_id: runId });
  return taken;
}

export function acceptSteering(store: Pick<Store, 'db'>, conversationId: string, runId: string, ids: readonly string[]): void {
  for (const id of ids) {
    const row = findInput(store, conversationId, id);
    if (row?.state !== 'preparing' || row.run_id !== runId) throw new Error('Steering input is no longer available');
    update(store, row, { ...advance(row, 'mayHaveRun', conversationId), state: 'running' });
  }
}

/** The message reads as a turn of its own after the run. */
export function deferInput(store: Pick<Store, 'db'>, row: InputRow): void {
  update(store, row, { steer_run_id: null });
}

/** Whether the conversation's messages hold the input: a message taken between two steps is saved under an id of its own. */
export function isSaved(row: InputRow, saved: ReadonlySet<string>): boolean {
  return saved.has(row.message_id) || saved.has(`steer-${row.message_id}`);
}

/** A message of the person that the conversation shows; a goal shows its objective itself. */
export function isMessage(row: InputRow): boolean {
  return row.source === 'user' && !row.hidden && !inputBody(row).start?.goal;
}

/**
 * The run has ended, `stopped` by the person or for `reason`. An input the conversation's messages
 * hold has finished. Of the others, one the worker was given waits for the person when its run
 * failed; when it was stopped, the server saves it as interrupted (`finishStopped`). The message a
 * run was sent with outside the queue is saved with the run's end as well. A message whose run never
 * started waits for the person and holds the queue, or is back in its place after a stop.
 */
export function settleInputs(store: Pick<Store, 'db'>, run: { id: string; conversation_id: string; source: string; input_id: string | null },
  { stopped, reason = null }: { stopped: boolean; reason?: string | null }, savedMessages: () => ReadonlySet<string>): void {
  const rows = openInputs(store, run.conversation_id).filter(row => row.run_id === run.id && row.state !== 'waiting');
  if (!rows.length) return;
  const saved = savedMessages();
  let action: 'failure' | 'prepFail' | undefined;
  for (const row of rows) {
    const given = row.state === 'running';
    const own = row.message_id === run.input_id;
    if (row.hidden || isSaved(row, saved)) endInput(store, row, given || isSaved(row, saved));
    else if (given && stopped) continue;
    else if (own && (given ? run.source !== 'handoff' : !isMessage(row))) endInput(store, row, given);
    else if (given) {
      update(store, row, { state: 'waiting', steer_run_id: null });
      action ??= 'failure';
    } else if (own && !stopped) {
      update(store, row, { state: 'waiting', run_id: null, prep_attempt: 0, prep_retry_at: null, prep_reason: reason });
      action = 'prepFail';
    } else {
      update(store, row, { state: 'queued', steer_run_id: null, run_id: null, ...PREPARED });
      if (!own) action = 'prepFail';
    }
  }
  if (action) holdAfter(store, run.conversation_id, action);
}

/** The messages of a run the person stopped that the conversation may lack, in the order they were taken. */
export function stoppedInputs(store: Pick<Store, 'db'>, conversationId: string, runId: string): InputRow[] {
  return openInputs(store, conversationId).filter(row => row.run_id === runId && row.state === 'running' && !row.hidden);
}

/** The conversation's messages hold every message of the stopped run. */
export function finishStopped(store: Pick<Store, 'db'>, conversationId: string, runId: string): void {
  for (const row of stoppedInputs(store, conversationId, runId)) endInput(store, row, true);
}

// ── Leaving the server ───────────────────────────────────────────────────

/** The package that goes to a computer lists these messages: those that wait start nothing until the move has ended. */
export function offerInputs(store: Pick<Store, 'db'>, conversationId: string, messageIds: readonly string[]): void {
  for (const row of openInputs(store, conversationId)) {
    if ((row.state === 'queued' || row.state === 'waiting') && messageIds.includes(row.message_id)) update(store, row, { state: 'offered' });
  }
}

/** The move ended with the conversation still here: the messages stand as they did before, as `places` tells. */
export function returnOffered(store: Pick<Store, 'db'>, conversationId: string,
  places: readonly { messageId: string; state: 'queued' | 'waiting'; position: number }[]): void {
  for (const { messageId, state, position } of places) {
    const row = findInput(store, conversationId, messageId);
    if (row?.state === 'offered') update(store, row, { state, position });
  }
}

/** Ends every input the conversation has here. */
export function endInputs(store: Pick<Store, 'db'>, conversationId: string): void {
  for (const row of openInputs(store, conversationId)) endInput(store, row);
  setHold(store, conversationId, 'none');
}

/** The person's open messages that the conversation's files do not hold: a move takes them along, and leaves the server's own inputs behind. */
export function movingInputs(store: Pick<Store, 'db'>, conversationId: string, saved: ReadonlySet<string>): InputRow[] {
  return openInputs(store, conversationId).filter(row => !row.hidden && row.source === 'user' && !isSaved(row, saved));
}

/** The conversation went to a computer with the person's open messages, by the move `handoffId`. Returns those messages. */
export function handInputs(store: Pick<Store, 'db'>, conversationId: string, deviceId: string, handoffId: string, saved: ReadonlySet<string>): InputRow[] {
  const handed = movingInputs(store, conversationId, saved);
  for (const row of handed) update(store, row, { state: 'handed', holder: deviceId, handoff_id: handoffId, steer_run_id: null });
  for (const row of openInputs(store, conversationId)) endInput(store, row, isSaved(row, saved));
  holdAfter(store, conversationId, 'moved');
  return handed;
}

/** The messages the computer was given and has not confirmed, in the order they had here. */
export function unconfirmedInputs(store: Pick<Store, 'db'>, conversationId: string, deviceId: string): InputRow[] {
  return store.db.prepare(`SELECT * FROM inputs WHERE conversation_id = ? AND holder = ? AND state = 'handed' AND received_at IS NULL ORDER BY position`)
    .all(conversationId, deviceId) as unknown as InputRow[];
}

/** The messages of the conversation that a computer still has to fetch. */
export function undeliveredInputs(store: Pick<Store, 'db'>, conversationId: string): InputRow[] {
  return store.db.prepare("SELECT * FROM inputs WHERE conversation_id = ? AND state = 'handed' AND received_at IS NULL ORDER BY position")
    .all(conversationId) as unknown as InputRow[];
}

/** The computer is gone and never said that it has these messages: they wait here for the person, and may have run there. */
export function returnUnconfirmed(store: Pick<Store, 'db'>, conversationId: string, deviceId: string): void {
  for (const row of unconfirmedInputs(store, conversationId, deviceId)) {
    update(store, row, { ...(row.fact === 'never' && advance(row, 'mayHaveRun', conversationId)), ...HERE, ...PREPARED, state: 'waiting', run_id: null });
  }
}

/** Every message in the queue waits for the person, and what the server put there itself ends. */
export function holdQueue(store: Pick<Store, 'db'>, conversationId: string): void {
  for (const row of openInputs(store, conversationId)) {
    if (!isPending(row)) continue;
    if (row.hidden) endInput(store, row);
    else if (row.state === 'queued') update(store, row, { state: 'waiting' });
  }
}

// ── Coming from a computer ───────────────────────────────────────────────

/** A message that comes with a conversation: its record, joined with what is known of it here. */
export interface BroughtInput {
  record: InputRecord;
  /** What its run is told. */
  text: string;
  waits: boolean;
  seenFact?: InputFact;
}

/** Takes a message of the computer at the end of the queue. One the server handed over comes back under its own id. */
export function bringInput(store: Pick<Store, 'db'>, conversationId: string, { record, text, waits, seenFact }: BroughtInput, broughtBy: BroughtBy): void {
  const { messageId, body: words, fact, ranIn = null } = record;
  const place = {
    fact, ran_in: ranIn, position: lastPosition(store, conversationId) + 1, state: waits ? 'waiting' as const : 'queued' as const,
    steer_run_id: null, brought_by: JSON.stringify(broughtBy),
    body: words ? JSON.stringify({ ...words, ...(text !== words.content && { text }) } satisfies InputBody) : null,
  };
  const earlier = findInput(store, conversationId, messageId);
  if (earlier) return update(store, earlier, { ...place, ...PREPARED, ...HERE, run_id: null });
  insert(store, {
    conversation_id: conversationId, message_id: messageId, origin: JSON.stringify(record.origin), source: record.source, hidden: Number(record.hidden),
    goal_id: record.goalId ?? null, digest: record.digest.toLowerCase(), attachments: JSON.stringify(record.attachments), seen_fact: seenFact ?? null, ...place,
  });
}

/**
 * The computer gave the conversation back without these messages, `kept` being those it brought:
 * one its messages hold has finished, and one it had confirmed is no longer in the conversation.
 * One it never confirmed is still its to fetch. Returns those the person took out there.
 */
export function endReturned(store: Pick<Store, 'db'>, conversationId: string, deviceId: string, kept: ReadonlySet<string>, saved: ReadonlySet<string>): InputRow[] {
  const handed = store.db.prepare("SELECT * FROM inputs WHERE conversation_id = ? AND holder = ? AND state = 'handed' ORDER BY position")
    .all(conversationId, deviceId) as unknown as InputRow[];
  const gone = handed.filter(row => !kept.has(row.message_id) && (row.received_at !== null || isSaved(row, saved)));
  for (const row of gone) endInput(store, row, isSaved(row, saved));
  return gone.filter(row => !isSaved(row, saved));
}

// ── Restored ─────────────────────────────────────────────────────────────

/** Every input of the conversation that has not ended, those a computer has included. */
export function unfinishedInputs(store: Pick<Store, 'db'>, conversationId: string): InputRow[] {
  return store.db.prepare("SELECT * FROM inputs WHERE conversation_id = ? AND state != 'ended' ORDER BY position")
    .all(conversationId) as unknown as InputRow[];
}

/** The server holds the input, and nobody else does. */
export function inputIsHere(row: InputRow): boolean {
  return row.state !== 'handed' && row.state !== 'ended';
}

/** The person sent the message again: another one of the conversation was made from it. */
export function wasResent(store: Pick<Store, 'db'>, row: InputRow): boolean {
  return store.db.prepare(`SELECT 1 FROM inputs i, json_each(i.origin) o WHERE i.conversation_id = ?
    AND json_extract(o.value, '$.conversationId') = ? AND json_extract(o.value, '$.messageId') = ? LIMIT 1`)
    .get(row.conversation_id, row.conversation_id, row.message_id) !== undefined;
}

/** The input came back with a restored backup and waits here for the person. `ranIn` is where it may have run, unless it never did. */
export function waitRestored(store: Pick<Store, 'db'>, row: InputRow, ranIn: string | null): void {
  update(store, row, { ...(ranIn !== null && advance(row, 'mayHaveRun', ranIn)), ...HERE, ...PREPARED, state: 'waiting', steer_run_id: null, run_id: null });
}

// ── Taken back ───────────────────────────────────────────────────────────

/** A message its device took back, and the request that brought or was to bring it. */
export interface Revocation {
  deviceId: string;
  conversationId: string;
  messageId: string;
  sourceKind: BroughtBy['kind'];
  sourceRequestId: string;
  mode: 'ifNotCommitted' | 'always';
}

/** One that a restore kept is there already when its request comes again. */
export function recordRevocation(store: Pick<Store, 'db' | 'now'>, { deviceId, conversationId, messageId, sourceKind, sourceRequestId, mode }: Revocation): void {
  store.db.prepare(`INSERT OR IGNORE INTO revocations (device_id, conversation_id, message_id, source_kind, source_request_id, mode, revoked_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(deviceId, conversationId, messageId, sourceKind, sourceRequestId, mode, store.now());
}

export function isRevoked(store: Pick<Store, 'db'>, deviceId: string, conversationId: string, messageId: string): boolean {
  return store.db.prepare('SELECT 1 FROM revocations WHERE device_id = ? AND conversation_id = ? AND message_id = ?')
    .get(deviceId, conversationId, messageId) !== undefined;
}

/** Refuses a message the device took back: a request or a file of it that arrives late has no effect. */
export function requireNotRevoked(store: Pick<Store, 'db'>, deviceId: string, conversationId: string, messageId: string): void {
  if (isRevoked(store, deviceId, conversationId, messageId)) throw new RpcFailure(RpcErrorCode.createAbandoned, 'The device took this message back');
}

// ── Hold ─────────────────────────────────────────────────────────────────

/** What can change a conversation's hold (input record specification, section 6.3). */
export type HoldAction =
  | 'stop' | 'toCloud' | 'pausedHere' | 'failure' | 'prepFail' | 'continue' | 'moved' | 'send' | 'drop';

export function holdOf(store: Pick<Store, 'db'>, conversationId: string): Hold {
  const head = store.db.prepare('SELECT hold FROM conversation_heads WHERE conversation_id = ?').get(conversationId) as { hold: Hold } | undefined;
  return head?.hold ?? 'none';
}

function setHold(store: Pick<Store, 'db'>, conversationId: string, hold: Hold): void {
  if (holdOf(store, conversationId) === hold) return;
  store.db.prepare(`INSERT INTO conversation_heads (conversation_id, seq, hold) VALUES (?, 0, ?)
    ON CONFLICT(conversation_id) DO UPDATE SET hold = excluded.hold`).run(conversationId, hold);
}

export function nextHold(hold: Hold, action: HoldAction, has: { undecided: boolean; unfinished: boolean }): Hold {
  switch (action) {
    case 'stop': return has.unfinished ? 'user' : 'none';
    case 'toCloud':
    case 'failure': return has.undecided && hold !== 'user' ? 'undecided' : hold;
    // The conversation came with messages the person had paused on the computer.
    case 'pausedHere':
    case 'prepFail': return 'user';
    case 'continue':
    case 'moved': return 'none';
    case 'send': return hold === 'none' ? 'none' : has.undecided ? 'undecided' : 'none';
    case 'drop': return hold === 'undecided' && !has.undecided ? 'none' : hold;
  }
}

/** Decides whether the conversation goes on by itself after `action`. */
export function holdAfter(store: Pick<Store, 'db'>, conversationId: string, action: HoldAction): void {
  const rows = openInputs(store, conversationId);
  const unfinished = () => {
    // A message whose run is still getting ready goes back to its place once that has stopped.
    if (rows.some(row => isPending(row) || (row.state !== 'running' && !row.hidden))) return true;
    const goal = readConversationGoal(store as Store, conversationId);
    return goal !== null && goal.state.phase !== 'complete';
  };
  setHold(store, conversationId, nextHold(holdOf(store, conversationId), action, {
    undecided: rows.some(row => row.state === 'waiting' && row.fact === 'mayHaveRun'),
    unfinished: action === 'stop' && unfinished(),
  }));
}
