import { createHash } from 'node:crypto';
import { INPUT_FACTS, inputDigestSource, RpcErrorCode, type InputAttachment, type InputFact } from '@abu/protocol';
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
  kind: 'create' | 'send' | 'toCloud' | 'goalSet';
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

interface Origin { conversationId: string; messageId: string }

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
  holder: string | null;
  run_id: string | null;
  brought_by: string | null;
  /** How often its run has been prepared again, when the next time is, and why preparing it failed last. */
  prep_attempt: number;
  prep_retry_at: number | null;
  prep_reason: string | null;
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
}

const OPEN = "('queued', 'waiting', 'preparing', 'running')";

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

/** No run has taken it: it waits in the queue, or for the person. */
export function isPending(row: InputRow): boolean {
  return row.state === 'waiting' || (row.state === 'queued' && row.run_id === null);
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

type Changes = Partial<Pick<InputRow, 'body' | 'fact' | 'ran_in' | 'position' | 'state' | 'steer_run_id' | 'holder' | 'run_id' | 'brought_by'> & Preparation>;

function update(store: Pick<Store, 'db'>, row: InputRow, changes: Changes): void {
  const next = { ...row, ...changes };
  store.db.prepare(`UPDATE inputs SET body = ?, fact = ?, ran_in = ?, position = ?, state = ?, steer_run_id = ?, holder = ?, run_id = ?,
    brought_by = ?, prep_attempt = ?, prep_retry_at = ?, prep_reason = ?, state_seq = ? WHERE conversation_id = ? AND message_id = ?`).run(
    next.body, next.fact, next.ran_in, next.position, next.state, next.steer_run_id, next.holder, next.run_id, next.brought_by,
    next.prep_attempt, next.prep_retry_at, next.prep_reason, currentSeq(store, row.conversation_id), row.conversation_id, row.message_id);
}

function lastPosition(store: Pick<Store, 'db'>, conversationId: string): number {
  return Number(store.db.prepare('SELECT COALESCE(MAX(position), 0) AS last FROM inputs WHERE conversation_id = ?').get(conversationId)!.last);
}

function insert(store: Pick<Store, 'db'>, row: Omit<InputRow, 'seen_fact' | 'holder' | 'run_id' | keyof Preparation>): void {
  const seq = currentSeq(store, row.conversation_id);
  store.db.prepare(`INSERT INTO inputs (conversation_id, message_id, origin, source, hidden, goal_id, digest, body, attachments, fact, ran_in, position,
    state, steer_run_id, brought_by, source_seq, state_seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    row.conversation_id, row.message_id, row.origin, row.source, row.hidden, row.goal_id, row.digest, row.body, row.attachments, row.fact, row.ran_in,
    row.position, row.state, row.steer_run_id, row.brought_by, seq, seq);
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
    update(store, earlier, { ...place, ...PREPARED, holder: null, run_id: null, brought_by: input.broughtBy ? JSON.stringify(input.broughtBy) : earlier.brought_by });
    return;
  }
  insert(store, {
    conversation_id: conversationId, message_id: messageId, origin: '[]', source: input.source, hidden: Number(input.hidden),
    goal_id: input.goalId ?? null, digest: createHash('sha256').update(inputDigestSource(content, attachments)).digest('hex'),
    attachments: JSON.stringify(attachments), brought_by: input.broughtBy ? JSON.stringify(input.broughtBy) : null, ...place,
  });
}

/** The input takes no part in anything any more. Its words go; what is known about it stays. */
export function endInput(store: Pick<Store, 'db'>, row: InputRow, finished = false): void {
  update(store, row, { ...(finished && advance(row, 'finished', row.conversation_id)), state: 'ended', steer_run_id: null, body: null,
    prep_retry_at: null });
}

/** The person sends an input again that may have run: a new input takes its place in the queue. */
export function resendInput(store: Pick<Store, 'db'>, row: InputRow, messageId: string): void {
  const origin = JSON.parse(row.origin) as Origin[];
  insert(store, {
    ...row, message_id: messageId, origin: JSON.stringify([...origin, { conversationId: row.conversation_id, messageId: row.message_id }]),
    fact: 'never', ran_in: null, state: 'queued', steer_run_id: null,
  });
  endInput(store, row);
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

/**
 * The worker is about to get the input, which may have run from here on; a run that goes on has it
 * already. False when the input is not this run's to start any more.
 */
export function grantInput(store: Pick<Store, 'db'>, runId: string): boolean {
  const row = inputOfRun(store, runId);
  if (!row) return true;
  if (row.run_id !== runId) return false;
  if (row.state === 'running') return true;
  if (row.state !== 'preparing' || row.fact !== 'never') return false;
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

/** Ends every input the conversation has here. */
export function endInputs(store: Pick<Store, 'db'>, conversationId: string): void {
  for (const row of openInputs(store, conversationId)) endInput(store, row);
  setHold(store, conversationId, 'none');
}

/** The conversation went to a computer with the person's open messages. The server's own inputs stay behind. */
export function handInputs(store: Pick<Store, 'db'>, conversationId: string, deviceId: string, saved: ReadonlySet<string>): void {
  for (const row of openInputs(store, conversationId)) {
    if (row.hidden || row.source !== 'user' || isSaved(row, saved)) endInput(store, row, isSaved(row, saved));
    else update(store, row, { state: 'handed', holder: deviceId, steer_run_id: null });
  }
  holdAfter(store, conversationId, 'moved');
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
    if (rows.some(isPending)) return true;
    const goal = readConversationGoal(store as Store, conversationId);
    return goal !== null && goal.state.phase !== 'complete';
  };
  setHold(store, conversationId, nextHold(holdOf(store, conversationId), action, {
    undecided: rows.some(row => row.state === 'waiting' && row.fact === 'mayHaveRun'),
    unfinished: action === 'stop' && unfinished(),
  }));
}
