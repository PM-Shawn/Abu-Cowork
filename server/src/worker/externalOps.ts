import { createHash } from 'node:crypto';
import { canonicalize } from 'json-canonicalize';
import type { ToolResult } from '@/types';
import { RuntimeContinuationFailure } from '@/core/agent/runtimeContinuation';
import type { DaemonChannel, DaemonParams } from './daemonChannel';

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

/** A tool result is plain JSON data: text, or content blocks. */
function jsonResult(result: ToolResult): DaemonParams<'ops.complete'>['result'] {
  return result as unknown as DaemonParams<'ops.complete'>['result'];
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
  if (operation.completed) return operation.completed.result as ToolResult;
  const result = await execute();
  await daemon.request('ops.complete', { opId: operation.opId, result: jsonResult(result) }).then(undefined, recordingFailure);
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
  | { kind: 'other' };

/** A navigation the page made while an action ran. */
export interface BrowserNavigation {
  method: string;
  url: string;
}

function submitsForm(target: BrowserTarget): boolean {
  const tag = target.tagName.toLowerCase();
  const type = target.type?.toLowerCase();
  if (tag === 'button') return target.inForm && (type === undefined || type === '' || type === 'submit');
  if (tag === 'input') return type === 'submit' || type === 'image';
  return false;
}

/** `perCall` browser actions: a form submission is an external operation. */
export function isExternalBrowserAction(action: BrowserAction): boolean {
  if (action.kind === 'click') return submitsForm(action.target);
  if (action.kind === 'press') {
    const tag = action.target.tagName.toLowerCase();
    return action.key === 'Enter' && action.target.inForm && (tag === 'input' || submitsForm(action.target));
  }
  return false;
}

/**
 * Runs one `perCall` browser action. A form submission is recorded before it
 * runs; any other action that turns out to send a non-GET navigation is
 * recorded once it has finished.
 */
export async function runBrowserAction(daemon: Pick<DaemonChannel, 'request'>, call: ExternalCall, action: BrowserAction,
  execute: (observeNavigation: (navigation: BrowserNavigation) => void) => Promise<ToolResult>): Promise<ToolResult> {
  if (isExternalBrowserAction(action)) return runExternalOperation(daemon, call, () => execute(() => {}));
  const sent: BrowserNavigation[] = [];
  const result = await execute(navigation => {
    if (navigation.method.toUpperCase() !== 'GET') sent.push(navigation);
  });
  if (!sent.length) return result;
  const userText = sent.map(navigation => `${navigation.method.toUpperCase()} ${navigation.url}`).join('\n').slice(0, USER_TEXT_LIMIT);
  const operation = await begin(daemon, call, userText);
  if (!operation.completed) await daemon.request('ops.complete', { opId: operation.opId, result: jsonResult(result) }).then(undefined, recordingFailure);
  return result;
}
