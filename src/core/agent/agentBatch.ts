/**
 * The parts of `run_agent_batch` that its hosts share: what the tool offers the
 * model, how its tasks are read, run side by side and reported. The host that
 * runs the experts brings its own registry, progress display and saved state.
 */
import type {
  BatchTaskTerminalReason,
  BatchTaskTerminalStatus,
  BatchTerminalSummary,
  SubagentStopReason,
  ToolDefinition,
} from '@/types';
import { format, getI18n } from '@/i18n';
import { TOOL_NAMES } from '@/core/tools/toolNames';
import { subagentStopReasonFromBatchSummary } from './batchTerminalSummary';
import { extractJsonObject, validateStructured } from './structuredOutput';
import type { SubagentResult } from './subagentLoop';

export interface BatchTaskItem {
  type?: string;
  agent_name?: string;
  task: string;
  context?: string;
  expected_files?: unknown;
}

export const agentBatchSpec: Omit<ToolDefinition, 'execute'> = {
  name: TOOL_NAMES.RUN_AGENT_BATCH,
  description:
    'Run multiple sub-agent tasks in parallel and return an aggregated report once all tasks complete.' +
    ' Each task can specify type (built-in role: research/writer/executor) or agent_name (user-defined agent);' +
    ' defaults to the research role when neither is specified.' +
    ' Suitable for simultaneously researching multiple independent topics, processing multiple files in parallel, or splitting a large task into independent sub-tasks for parallel execution.' +
    ' Note: results are returned together only after all sub-tasks complete; the current conversation is blocked during this time.',
  inputSchema: {
    type: 'object',
    properties: {
      tasks: {
        type: 'array',
        description: 'List of sub-tasks, 1–16 items, each executed independently in parallel',
        minItems: 1,
        maxItems: 16,
        items: {
          type: 'object',
          properties: {
            type: {
              type: 'string',
              description: 'Built-in role with a fixed tool boundary: research (lookup-focused: file reads, search, web and general HTTP requests), writer (content authoring: read/write/edit files plus web search), executor (full toolset — includes browser, image and MCP tools, except nested delegation and user prompts). Mutually exclusive with agent_name; defaults to research when neither is provided',
              enum: ['research', 'writer', 'executor'],
            },
            agent_name: {
              type: 'string',
              description: 'User-defined agent name. Mutually exclusive with type',
            },
            task: {
              type: 'string',
              description: 'Task description for this sub-task (required)',
            },
            context: {
              type: 'string',
              description: 'Additional context (optional)',
            },
            expected_files: {
              type: 'array',
              items: { type: 'string' },
              description: 'Files this task must produce (absolute, or relative to the workspace). Checked after the agent finishes: a missing file fails the task.',
            },
          },
          required: ['task'],
        },
      },
      concurrency: {
        type: 'number',
        description: 'Maximum number of concurrent sub-agents, default 4, range 1–8',
      },
      schema: {
        type: 'object',
        description:
          'Optional. When a JSON Schema is provided, each sub-task returns a JSON object matching that structure, aggregated into a JSON array (suitable for batch structured data extraction).',
      },
    },
    required: ['tasks'],
  },
  // Already parallelizes internally — parent must not double-parallelize this tool.
  isConcurrencySafe: () => false,
};

export interface BatchRequest {
  tasks: BatchTaskItem[];
  concurrency: number;
  schema?: Record<string, unknown>;
}

/** The tasks of a call, or the message the model reads when the call cannot run. */
export function parseBatchInput(input: Record<string, unknown>): BatchRequest | { error: string } {
  const tasks = input.tasks as BatchTaskItem[] | undefined;
  const t = getI18n().toolResult.orchestration;
  if (!Array.isArray(tasks) || tasks.length === 0) return { error: t.errTasksRequired };
  if (tasks.length > 16) return { error: t.errTasksTooMany };
  for (let i = 0; i < tasks.length; i++) {
    const task: unknown = tasks[i]?.task;
    if (typeof task !== 'string' || task.trim() === '') return { error: format(t.errTaskEmpty, { i }) };
  }
  const schema = input.schema;
  return {
    tasks,
    concurrency: clampConcurrency(input.concurrency),
    schema: schema !== null && typeof schema === 'object' && !Array.isArray(schema) ? schema as Record<string, unknown> : undefined,
  };
}

export function isSubagentResultError(result: { stopReason: SubagentStopReason }): boolean {
  return result.stopReason !== 'completed';
}

export function batchTaskLabel(task: string): string {
  return task.slice(0, 60) + (task.length > 60 ? '…' : '');
}

/**
 * Clamp a concurrency value to [1, 8]. Non-numbers or out-of-range values
 * fall back to 4 (the safe default for sub-agent batches).
 */
export function clampConcurrency(n: unknown): number {
  if (typeof n !== 'number' || !isFinite(n)) return 4;
  if (n < 1) return 1;
  if (n > 8) return 8;
  return Math.floor(n);
}

/**
 * The status of each task of a batch that works on the server, from the ones known to have ended. The tasks
 * start in order, at most `concurrency` at a time, so the first of the others are at work and the rest wait.
 */
export function cloudTaskStatuses(
  ended: readonly (BatchTaskTerminalStatus | undefined)[],
  concurrency: unknown,
): (BatchTaskTerminalStatus | 'running' | 'queued')[] {
  let free = clampConcurrency(concurrency);
  return ended.map((status) => status ?? (free-- > 0 ? 'running' : 'queued'));
}

/** Per-sub-agent wall-clock timeout; tunable, candidate for a future user setting. */
export const SUBAGENT_WALLCLOCK_TIMEOUT_MS = 10 * 60 * 1000; // 10 min per sub-agent

/**
 * Run `factory` with its own AbortSignal, racing against a hard wall-clock timeout.
 *
 * - Creates a per-task AbortController.
 * - If `parentSignal` is already aborted, aborts the controller immediately;
 *   otherwise forwards parent abort via a `{ once: true }` listener.
 * - After `timeoutMs`, aborts the controller and rejects with a timeout error.
 * - Cleans up the timeout and the parent-abort listener in `finally`.
 */
export function runWithTimeout<T>(
  factory: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  parentSignal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();

  // Forward parent abort to the task controller.
  const onParentAbort = () => controller.abort();
  if (parentSignal?.aborted) {
    controller.abort();
  } else if (parentSignal) {
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }

  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

  // Single outer promise avoids a floating rejected timeoutPromise that would
  // trigger Vitest / Node unhandledRejection events between the timer callback
  // running synchronously and the microtask handlers being called.
  return new Promise<T>((resolve, reject) => {
    timeoutHandle = setTimeout(() => {
      controller.abort();
      reject(new Error(getI18n().toolResult.orchestration.errTimeout));
    }, timeoutMs);
    // Attach to factory; once the outer promise settles, subsequent
    // resolve/reject calls are no-ops (Promise semantics).
    factory(controller.signal).then(resolve, reject);
  }).finally(() => {
    clearTimeout(timeoutHandle);
    if (parentSignal) {
      parentSignal.removeEventListener('abort', onParentAbort);
    }
  });
}

/**
 * Run `items` through `fn` with at most `limit` concurrent in-flight calls.
 * Result order matches input order. Errors from `fn` produce `rejected`
 * settled results rather than propagating (same contract as Promise.allSettled).
 *
 * When `signal` is provided and becomes aborted, workers stop claiming new
 * items. Any slot that was never claimed (queued-but-not-started) is filled
 * with `{ status: 'rejected', reason: Error('已取消') }` so the returned
 * array always has exactly `items.length` settled entries.
 */
export async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (nextIndex < items.length) {
      // Stop pulling new items if the batch was cancelled.
      if (signal?.aborted) break;
      const i = nextIndex++;
      try {
        results[i] = { status: 'fulfilled', value: await fn(items[i], i) };
      } catch (err) {
        results[i] = { status: 'rejected', reason: err };
      }
    }
  }

  const workers: Promise<void>[] = [];
  const actualLimit = Math.min(limit, items.length);
  for (let w = 0; w < actualLimit; w++) {
    workers.push(worker());
  }
  await Promise.all(workers);

  // Fill any slots that workers never reached (aborted before claiming them).
  for (let i = 0; i < results.length; i++) {
    if (results[i] === undefined) {
      (results as Array<PromiseSettledResult<R> | undefined>)[i] = {
        status: 'rejected',
        reason: new Error(getI18n().toolResult.orchestration.errCancelled),
      };
    }
  }

  return results;
}

/**
 * Format batch results into a human-readable, sectioned report.
 *
 * Header line: `共 N 个子任务，成功 X，失败 Y`
 * Each section: `### 子任务 N: <label>\n<text>` (ok)
 *               `### 子任务 N: <label>\n[失败] <text>` (error)
 */
export function aggregateBatchResults(
  entries: Array<{ label: string; status: 'ok' | 'error'; text: string; toolCallCount?: number; stopReason?: SubagentStopReason; userInstructions?: string[] }>,
  options: { flagNoToolCalls?: boolean } = {},
): string {
  const total = entries.length;
  const successCount = entries.filter((e) => e.status === 'ok').length;
  const failCount = total - successCount;
  const t = getI18n().toolResult.orchestration;

  const header = format(t.batchHeader, { total, successCount, failCount });

  if (total === 0) return header;

  const sections = entries.map((entry, i) => {
    // A member that stopped short (turn cap, abort, error) used to produce a
    // section indistinguishable from a finished one, so the leader folded it
    // into the final report as done. Say it on the task line itself.
    const stopped = entry.stopReason && entry.stopReason !== 'completed'
      ? format(t.batchStoppedSuffix, { reason: getI18n().toolResult.agent.stopReasonLabel[entry.stopReason] })
      : '';
    const title = format(t.batchSectionTitle, { n: i + 1, label: entry.label }) + stopped;
    const body = entry.status === 'ok' ? entry.text : format(t.batchFailPrefix, { text: entry.text });
    // A member that answered without a single tool call produced nothing it
    // could have verified — say so, so the leader reviews instead of trusting.
    const note = options.flagNoToolCalls && entry.status === 'ok' && entry.toolCallCount === 0 ? `\n\n${t.batchNoToolCallsNote}` : '';
    // The user spoke to this member mid-run: the leader must treat those as the user's instructions.
    const instructions = entry.userInstructions?.length
      ? `\n\n${format(t.batchUserInstructionsNote, { n: entry.userInstructions.length, list: entry.userInstructions.map((line) => `- ${line}`).join('\n') })}`
      : '';
    return `${title}\n${body}${note}${instructions}`;
  });

  return [header, ...sections].join('\n\n');
}

/**
 * Aggregate structured sub-agent results into a JSON array string.
 *
 * Each entry carries:
 *   - `task`: the label (first 60 chars of the task description)
 *   - `ok`: whether extraction + validation succeeded
 *   - `data`: the parsed JSON object (present when ok is true)
 *   - `error`: human-readable reason (present when ok is false)
 *
 * Returns `JSON.stringify(entries, null, 2)` — a pretty-printed JSON array.
 */
export function aggregateStructuredResults(entries: StructuredEntry[]): string {
  return JSON.stringify(entries, null, 2);
}

export function resolveBatchStopReason(summary: BatchTerminalSummary): SubagentStopReason {
  return subagentStopReasonFromBatchSummary(summary);
}

export function terminalForSettledResult(
  result: PromiseSettledResult<SubagentResult>,
  structuredOk: boolean | undefined,
): { status: BatchTaskTerminalStatus; reason: BatchTaskTerminalReason } {
  if (result.status === 'rejected') {
    const message = result.reason instanceof Error ? result.reason.message : String(result.reason);
    const timeoutMessage = getI18n().toolResult.orchestration.errTimeout;
    const cancelledMessage = getI18n().toolResult.orchestration.errCancelled;
    if (message === timeoutMessage) return { status: 'failed', reason: 'timeout' };
    if (message === cancelledMessage) return { status: 'stopped', reason: 'aborted' };
    return { status: 'failed', reason: 'error' };
  }
  switch (result.value.stopReason) {
    case 'completed':
      if (structuredOk === false) return { status: 'failed', reason: 'invalid_structured' };
      return { status: 'succeeded', reason: 'completed' };
    case 'aborted':
      return { status: 'stopped', reason: 'aborted' };
    case 'max_turns':
      return { status: 'incomplete', reason: 'max_turns' };
    case 'error':
      return { status: 'failed', reason: 'error' };
  }
}

export type StructuredEntry = { task: string; ok: boolean; data?: Record<string, unknown>; error?: string };

export function structuredEntryForSettledResult(
  result: PromiseSettledResult<SubagentResult>,
  task: string,
  schema: Record<string, unknown>,
): StructuredEntry {
  if (result.status === 'rejected') {
    const errMsg =
      result.reason instanceof Error ? result.reason.message : String(result.reason);
    return { task, ok: false, error: errMsg };
  }
  if (isSubagentResultError(result.value)) {
    return { task, ok: false, error: result.value.text };
  }
  const extracted = extractJsonObject(result.value.text);
  if (extracted === null) {
    return { task, ok: false, error: getI18n().toolResult.orchestration.errJsonParseFailed };
  }
  const validation = validateStructured(extracted, schema);
  if (!validation.ok) {
    return {
      task,
      ok: false,
      error: format(getI18n().toolResult.orchestration.errMissingFields, { fields: validation.missing.join(', ') }),
    };
  }
  return { task, ok: true, data: extracted };
}

export function aggregateSubagentTextResults(
  settled: PromiseSettledResult<SubagentResult>[],
  labels: string[],
  options: { flagNoToolCalls?: boolean; userInstructions?: string[][] } = {},
): string {
  const entries = settled.map((result, i) => {
    const label = labels[i];
    const userInstructions = options.userInstructions?.[i];
    if (result.status === 'fulfilled') {
      return {
        label,
        status: isSubagentResultError(result.value) ? 'error' as const : 'ok' as const,
        text: result.value.text,
        toolCallCount: result.value.toolCallCount,
        stopReason: result.value.stopReason,
        userInstructions,
      };
    }
    const errMsg = result.reason instanceof Error ? result.reason.message : String(result.reason);
    return { label, status: 'error' as const, text: errMsg, userInstructions };
  });
  return aggregateBatchResults(entries, options);
}
