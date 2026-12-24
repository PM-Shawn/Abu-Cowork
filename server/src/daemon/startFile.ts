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
import { conversationDirectory, makeDirectory, syncDirectory } from './runState';

// `conversations/<id>/runs/<runId>.json` holds what a run starts with. The worker saves the
// person's message in the ledger once it runs, so until then this file is its only copy.

const startFields = workerMethods['worker.start'].params.shape;
const startFile = z.strictObject({
  deviceTools: startFields.deviceTools.optional(),
  connectors: z.array(z.string().min(1)).optional(),
  message: startFields.message.unwrap(),
  hidden: z.boolean(),
  queuedInput: methods['tasks.stop'].result.shape.queuedInputs.unwrap().element.pick({ id: true, timestamp: true }).optional(),
  goal: startFields.goal,
  compaction: startFields.compaction,
  /** The team as it was when the run first started; every attempt works with it. */
  team: startFields.team,
});
export type StartFile = z.output<typeof startFile>;

export function readStartFile(path: string): StartFile | Error {
  try {
    return startFile.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch (error) {
    if (error instanceof SyntaxError) return error;
    if (error instanceof z.ZodError) return new Error('The start file does not match its schema', { cause: error });
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return new Error('The run has no start file (ENOENT)', { cause: error });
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

/**
 * The message of the conversation's last run that `messages` lacks: the run waits, opens its
 * environment, or ended before its worker saved the message. A stopped task that never started
 * returned its message to the person, and a message of the paused queue stays in that queue.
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
  // A run started from the queue ends with its message back in the queue, or in the stop's answer.
  if (ended && run.source === 'handoff') return;
  if (run.state === 'stopped' && run.started_at === null && run.source === 'user') return;
  const id = start.queuedInput?.id ?? run.id;
  if (messages.some(message => message.id === id)) return;
  const imageEditRequest = imageEditOf(store, conversationId, id);
  return {
    id, role: 'user', content: start.message, loopId: run.id, ...(imageEditRequest && { imageEditRequest }),
    timestamp: start.queuedInput?.timestamp ?? run.enqueued_at ?? run.started_at ?? run.ended_at ?? store.now(),
    ...(ended ? { runState: run.state === 'failed' ? 'failed' : 'interrupted', runEndedAt: run.ended_at ?? store.now() } : { runState: 'pending' }),
  };
}

/** Before the start file of an ended run goes, the ledger takes the message only that file holds. */
export function saveEndedInput(store: Store, conversationId: string, run: InputRun): { fromLine: number; line: Message } | undefined {
  if (!store.db.prepare("SELECT 1 FROM conversations WHERE id = ? AND location = 'cloud' AND deleted_at IS NULL").get(conversationId)) return;
  const directory = conversationDirectory(store.dataDir, conversationId);
  const path = join(directory, LEDGER_FILENAME);
  const ledgerText = existsSync(path) ? storageOperation('Read run inputs', () => readFileSync(path, 'utf8')) : '';
  const line = inputOf(store, conversationId, run, projectLedger({ ledgerText }).messages);
  if (!line) return;
  const separator = ledgerText && !ledgerText.endsWith('\n') ? '\n' : '';
  makeDirectory(directory);
  storageOperation('Save run input', () => appendFileSync(path, `${separator}${JSON.stringify(line)}\n`, { mode: 0o600, flush: true }));
  return { fromLine: (ledgerText + separator).split('\n').length - 1, line };
}
