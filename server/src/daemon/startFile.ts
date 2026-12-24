import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { methods } from '@abu/protocol';
import { workerMethods } from '@abu/protocol/worker';
import { z } from 'zod';
import { projectLedger } from '@/core/session/ledgerReader';
import type { Message } from '@/types';
import { StorageFailure, storageOperation, type Store } from '../store/store';
import { LEDGER_FILENAME } from './goals';
import { imageEditOf } from './imageEdits';
import { findInput, inputBody, inputOfRun, inputText, isSaved, stoppedInputs, type InputRow } from './inputs';
import { conversationDirectory, makeDirectory, syncDirectory } from './runState';

// `conversations/<id>/runs/<runId>.json` holds what a run starts with, made from its input. The
// worker saves the person's message in the ledger once it runs; until then copies read it here.

const startFields = workerMethods['worker.start'].params.shape;
const startFile = z.strictObject({
  deviceTools: startFields.deviceTools.optional(),
  connectors: z.array(z.string().min(1)).optional(),
  message: startFields.message.unwrap(),
  hidden: z.boolean(),
  queuedInput: methods['tasks.stop'].result.options[0].shape.queuedInputs.unwrap().element.pick({ id: true, timestamp: true }).optional(),
  goal: startFields.goal,
  compaction: startFields.compaction,
  /** The team as it was when the run first started; every attempt works with it. */
  team: startFields.team,
});
export type StartFile = z.output<typeof startFile>;

class MissingStartFile extends Error {}

export function readStartFile(path: string): StartFile | Error {
  try {
    return startFile.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch (error) {
    if (error instanceof SyntaxError) return error;
    if (error instanceof z.ZodError) return new Error('The start file does not match its schema', { cause: error });
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return new MissingStartFile('The run has no start file (ENOENT)', { cause: error });
    throw new StorageFailure(`Cannot read the start file ${path}`, error);
  }
}

export function startFilePath(dataDir: string, conversationId: string, runId: string): string {
  return join(conversationDirectory(dataDir, conversationId), 'runs', `${runId}.json`);
}

export function writeStartFile(path: string, start: StartFile): void {
  const content = JSON.stringify(start);
  storageOperation('Write start file', () => writeFileSync(`${path}.tmp`, content, { mode: 0o600, flush: true }));
  storageOperation('Replace start file', () => renameSync(`${path}.tmp`, path));
  syncDirectory(dirname(path));
}

/** What a run of the input starts with. */
export function startOfInput(row: InputRow, runId: string): StartFile {
  const { timestamp, start } = inputBody(row);
  return {
    message: inputText(row), hidden: row.hidden === 1,
    ...(!row.hidden && row.message_id !== runId && { queuedInput: { id: row.message_id, timestamp } }), ...start,
  };
}

/**
 * The start file of a run that has not ended. One the daemon stopped before writing, or that is gone,
 * is written again from the run's input while the conversation has its folder.
 */
export function openStartFile(store: Store, conversationId: string, runId: string): StartFile | Error {
  const path = startFilePath(store.dataDir, conversationId, runId);
  const start = readStartFile(path);
  if (!(start instanceof MissingStartFile) || !existsSync(conversationDirectory(store.dataDir, conversationId))) return start;
  const row = inputOfRun(store, runId);
  if (!row || row.body === null) return start;
  makeDirectory(dirname(path));
  writeStartFile(path, startOfInput(row, runId));
  return readStartFile(path);
}

/**
 * The message of the conversation's last run that `messages` lacks: the run waits, opens its
 * environment, or ended before its worker saved the message. The person's message whose run never
 * started, or failed after the queue started it, is with the person or in the queue again.
 */
export function unsavedInput(store: Store, conversationId: string, messages: readonly Message[]): Message | undefined {
  const run = store.db.prepare(`SELECT runs.id, runs.source, runs.state, runs.started_at, runs.ended_at, run_queue.enqueued_at
    FROM runs JOIN conversations ON conversations.id = runs.conversation_id LEFT JOIN run_queue ON run_queue.run_id = runs.id
    WHERE runs.conversation_id = ? AND conversations.location = 'cloud' AND conversations.deleted_at IS NULL
    ORDER BY runs.rowid DESC LIMIT 1`).get(conversationId) as InputRun | undefined;
  return run && inputOf(store, conversationId, run, messages);
}

interface InputRun { id: string; source: string; state: string; started_at: number | null; ended_at: number | null; enqueued_at?: number | null }

function inputOf(store: Store, conversationId: string, run: InputRun, messages: readonly Message[]): Message | undefined {
  if (run.state === 'finished' || run.state === 'stoppedForHandoff') return;
  const start = readStartFile(startFilePath(store.dataDir, conversationId, run.id));
  if (start instanceof Error || start.hidden || start.goal) return;
  const ended = run.state === 'failed' || run.state === 'stopped';
  if (ended && run.started_at === null && (run.source === 'user' || run.source === 'handoff')) return;
  if (run.state === 'failed' && run.source === 'handoff') return;
  const id = start.queuedInput?.id ?? run.id;
  if (messages.some(message => message.id === id)) return;
  // The person decides about it in the queue.
  if (findInput(store, conversationId, id)?.state === 'waiting') return;
  const imageEditRequest = imageEditOf(store, conversationId, id);
  return {
    id, role: 'user', content: start.message, loopId: run.id, ...(imageEditRequest && { imageEditRequest }),
    timestamp: start.queuedInput?.timestamp ?? run.enqueued_at ?? run.started_at ?? run.ended_at ?? store.now(),
    ...(ended ? { runState: run.state === 'failed' ? 'failed' : 'interrupted', runEndedAt: run.ended_at ?? store.now() } : { runState: 'pending' }),
  };
}

/** The messages the conversation's files hold. */
export function savedMessages(store: Pick<Store, 'dataDir'>, conversationId: string): Message[] {
  const path = join(conversationDirectory(store.dataDir, conversationId), LEDGER_FILENAME);
  const ledgerText = existsSync(path) ? storageOperation('Read saved messages', () => readFileSync(path, 'utf8')) : '';
  return projectLedger({ ledgerText }).messages;
}

export function savedInputIds(store: Pick<Store, 'dataDir'>, conversationId: string): Set<string> {
  return new Set(savedMessages(store, conversationId).filter(message => message.role === 'user').map(message => message.id));
}

/**
 * Before the start file of an ended run goes, the ledger takes the messages it lacks: the one the run
 * was started with, and those a stopped run had taken since.
 */
export function saveEndedInputs(store: Store, conversationId: string, run: InputRun): { fromLine: number; lines: Message[] } | undefined {
  if (!store.db.prepare("SELECT 1 FROM conversations WHERE id = ? AND location = 'cloud' AND deleted_at IS NULL").get(conversationId)) return;
  const directory = conversationDirectory(store.dataDir, conversationId);
  const path = join(directory, LEDGER_FILENAME);
  const ledgerText = existsSync(path) ? storageOperation('Read run inputs', () => readFileSync(path, 'utf8')) : '';
  const { messages } = projectLedger({ ledgerText });
  const own = inputOf(store, conversationId, run, messages);
  const saved = new Set(messages.map(message => message.id));
  const taken = stoppedInputs(store, conversationId, run.id).filter(row => row.message_id !== own?.id && !isSaved(row, saved)).map((row): Message => ({
    id: row.message_id, role: 'user', content: inputText(row), loopId: run.id, timestamp: inputBody(row).timestamp,
    runState: 'interrupted', runEndedAt: run.ended_at ?? store.now(),
  }));
  const lines = own ? [own, ...taken] : taken;
  if (!lines.length) return;
  const separator = ledgerText && !ledgerText.endsWith('\n') ? '\n' : '';
  makeDirectory(directory);
  storageOperation('Save run input', () => appendFileSync(path,
    separator + lines.map(line => `${JSON.stringify(line)}\n`).join(''), { mode: 0o600, flush: true }));
  return { fromLine: (ledgerText + separator).split('\n').length - 1, lines };
}
