import type { WorkerStartParams } from '@abu/protocol/worker';
import type { Store } from '../store/store';

/** What a turn that ended leaves beside its messages (`runs.end_result`). */
export interface TurnResult {
  /** The title the conversation got from its first reply. */
  generatedTitle?: string;
  /** What the next turn of the person begins with, and what the computers show of it. */
  proposal?: NonNullable<WorkerStartParams['proposal']>;
}

export function saveTurnResult({ db }: Pick<Store, 'db'>, runId: string, result: TurnResult): void {
  db.prepare('UPDATE runs SET end_result = ? WHERE id = ?').run(JSON.stringify(result), runId);
}

export function readTurnResult(run: { end_result: string | null }): TurnResult {
  return run.end_result === null ? {} : JSON.parse(run.end_result) as TurnResult;
}

/** The proposal of the turn before the run `runId`. A compaction in between is no turn. */
export function proposalBefore({ db }: Pick<Store, 'db'>, conversationId: string, runId: string): TurnResult['proposal'] {
  const row = db.prepare(`SELECT end_result FROM runs WHERE conversation_id = ? AND id <> ? AND compaction IS NULL AND started_at IS NOT NULL
    ORDER BY rowid DESC LIMIT 1`).get(conversationId, runId) as { end_result: string | null } | undefined;
  return row && readTurnResult(row).proposal;
}
