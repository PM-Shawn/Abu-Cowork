import { createHash } from 'node:crypto';
import { canonicalize } from 'json-canonicalize';
import type { ToolResult } from '@/types';
import { RuntimeContinuationFailure } from '@/core/agent/runtimeContinuation';
import { WORKER_ERROR_CODES } from '@abu/protocol/worker';
import { isDaemonError, type DaemonChannel } from './daemonChannel';
import { enterWait } from './waits';

/** One tool call whose effect leaves the task environment. */
export interface ExternalCall {
  toolUseId: string;
  toolName: string;
  input: Record<string, unknown>;
}

const USER_TEXT_LIMIT = 500;

export function externalInputDigest(input: Record<string, unknown>): string {
  return createHash('sha256').update(canonicalize(input)).digest('hex');
}

/** The line a person reads when the daemon asks whether an interrupted operation took effect. */
export function describeExternalCall(call: ExternalCall): string {
  if (call.toolName === 'http_fetch' && typeof call.input.url === 'string') {
    const method = typeof call.input.method === 'string' && call.input.method ? call.input.method.toUpperCase() : 'GET';
    return `${method} ${call.input.url}`.slice(0, USER_TEXT_LIMIT);
  }
  return `${call.toolName} ${canonicalize(call.input)}`.slice(0, USER_TEXT_LIMIT);
}

function recordingFailure(cause: unknown): never {
  throw new RuntimeContinuationFailure('External operation could not be recorded', { cause });
}

async function begin(daemon: Pick<DaemonChannel, 'request'>, call: ExternalCall, userText: string) {
  return daemon.request('ops.begin', {
    toolUseId: call.toolUseId, toolName: call.toolName, inputDigest: externalInputDigest(call.input), userText,
  }).then(undefined, recordingFailure);
}

/**
 * Records the operation before it runs and its result before the loop saves
 * progress. A result the daemon already holds for this call is reused, so a
 * resumed run never repeats a completed operation.
 */
export async function runExternalOperation(daemon: Pick<DaemonChannel, 'request'>, call: ExternalCall,
  execute: () => Promise<ToolResult>): Promise<ToolResult> {
  const operation = await begin(daemon, call, describeExternalCall(call));
  if (operation.kind === 'completed') return operation.result;
  const result = await execute().then(undefined, (error: unknown) => {
    if (isDaemonError(error, WORKER_ERROR_CODES.outcomeUnknown)) {
      return enterWait(daemon, 'outcome', call.toolUseId, { opId: operation.opId, userText: describeExternalCall(call) });
    }
    if (isDaemonError(error, WORKER_ERROR_CODES.requestDenied) && error instanceof Error) return `Error: ${error.message}`;
    throw error;
  });
  await daemon.request('ops.complete', { opId: operation.opId, result }).then(undefined, recordingFailure);
  return result;
}

/** The element a browser action acts on. */
export interface BrowserTarget {
  tagName: string;
  /** The `type` attribute as written, if any. */
  type?: string;
  /** Whether the element belongs to a form. */
  inForm: boolean;
}

export type BrowserAction =
  | { kind: 'click'; target: BrowserTarget }
  | { kind: 'press'; key: string; target: BrowserTarget }
  | { kind: 'submit' }
  | { kind: 'other' };

/** A navigation the page made while an action ran. */
export interface BrowserNavigation {
  method: string;
  url: string;
}

/** A click or key event can submit through a page's own event handler. */
export function isExternalBrowserAction(action: BrowserAction): boolean {
  return action.kind !== 'other';
}

/** Reserve an external action before dispatching its browser event. */
export async function runBrowserAction(daemon: Pick<DaemonChannel, 'request'>, call: ExternalCall, action: BrowserAction,
  execute: (observeNavigation: (navigation: BrowserNavigation) => void) => Promise<ToolResult>): Promise<ToolResult> {
  if (isExternalBrowserAction(action)) return runExternalOperation(daemon, call, () => execute(() => {}));
  return execute(() => {});
}
