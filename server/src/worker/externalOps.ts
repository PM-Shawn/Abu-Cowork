import { createHash } from 'node:crypto';
import { canonicalize } from 'json-canonicalize';
import { z } from 'zod';
import type { ToolExecutionContext, ToolResult } from '@/types';
import { RuntimeContinuationFailure } from '@/core/agent/runtimeContinuation';
import { boundToolResult } from '@/core/context/toolResultSpill';
import { writeToolResultFile } from '@/core/session/sessionMemory';
import { daemonMethods, WORKER_ERROR_CODES } from '@abu/protocol/worker';
import { currentRuntimeHost } from '../../../sidecar/src/runtimeHostContext';
import { isDaemonError, type DaemonChannel } from './daemonChannel';
import { currentExpert } from './expertStops';
import { enterWait } from './waits';

/** One tool call whose effect leaves the task environment. */
export interface ExternalCall {
  toolUseId: string;
  toolName: string;
  input: Record<string, unknown>;
  /** Of the arguments as the model gave them, for a tool that asks with `finishedOperation` first. */
  argumentsDigest?: string;
  reportMetadata?: ToolExecutionContext['reportMetadata'];
}

/** What a tool states about the result of its operation while `execute` runs. */
export interface StatedResult {
  /** The tool's own status for the result. */
  isError?: boolean;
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

/**
 * What the daemon keeps of a result: the same as the conversation does, so a long text is saved
 * as a file and the daemon's database holds its beginning and end.
 */
async function recordedResult({ toolUseId, toolName, input }: ExternalCall, result: ToolResult): Promise<ToolResult> {
  if (typeof result !== 'string') return result;
  return boundToolResult({ toolCallId: toolUseId, toolName, input, result, writeFile: (id, text) => {
    const host = currentRuntimeHost();
    if (!host) throw new Error('A long result needs the conversation to be saved in');
    return writeToolResultFile(host.conversationId, id, text);
  } });
}

/** What the daemon holds of a call that already took effect in an earlier attempt of the run, or null. */
export function finishedOperation(daemon: Pick<DaemonChannel, 'request'>, call: { toolUseId: string; toolName: string; argumentsDigest: string }) {
  return daemon.request('ops.lookup', call).then(undefined, recordingFailure);
}

/**
 * Records the operation before it runs and its result before the loop saves
 * progress. A result the daemon already holds for this call is reused, so a
 * resumed run never repeats a completed operation.
 *
 * `stated` holds the status a tool states for its result while `execute` runs. It is recorded
 * with the result, and a reused result fills it with the status recorded then.
 */
export async function runExternalOperation(daemon: Pick<DaemonChannel, 'request'>, call: ExternalCall,
  execute: () => Promise<ToolResult>, stated?: StatedResult): Promise<ToolResult> {
  const expert = currentExpert()?.name;
  const params = daemonMethods['ops.begin'].params.safeParse({
    ...(expert && { expert }),
    toolUseId: call.toolUseId, toolName: call.toolName, inputDigest: externalInputDigest(call.input), userText: describeExternalCall(call),
    ...(call.argumentsDigest ? { argumentsDigest: call.argumentsDigest } : {}),
  });
  if (!params.success) {
    if (stated) stated.isError = true;
    return `Error: Invalid operation: ${params.error.issues[0].message}`;
  }
  const operation = await daemon.request('ops.begin', params.data).then(undefined, recordingFailure);
  if (operation.kind === 'completed') {
    if (operation.userConfirmed) call.reportMetadata?.({ userConfirmed: true });
    if (stated && operation.isError !== undefined) stated.isError = operation.isError;
    return operation.result;
  }
  const result = await execute().then(undefined, (error: unknown) => {
    if (isDaemonError(error, WORKER_ERROR_CODES.outcomeUnknown)) {
      return enterWait(daemon, 'outcome', call.toolUseId, { opId: operation.opId, userText: describeExternalCall(call) });
    }
    if (isDaemonError(error, WORKER_ERROR_CODES.requestDenied) && error instanceof Error) {
      if (stated) stated.isError = true;
      return `Error: ${error.message}`;
    }
    throw error;
  });
  await daemon.request('ops.complete', { opId: operation.opId, result: await recordedResult(call, result).then(undefined, recordingFailure), ...(stated?.isError !== undefined ? { isError: stated.isError } : {}) })
    .then(undefined, recordingFailure);
  return result;
}

/** The element a browser action acts on. */
const browserTarget = z.object({ tagName: z.string().min(1), type: z.string().optional(), inForm: z.boolean() });
export type BrowserTarget = z.infer<typeof browserTarget>;

const browserAction = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('click'), target: browserTarget }),
  z.object({ kind: z.literal('press'), key: z.string().min(1), target: browserTarget }),
  z.object({ kind: z.literal('submit') }),
  z.object({ kind: z.literal('other') }),
]);
export type BrowserAction = z.infer<typeof browserAction>;
const browserInput = z.record(z.string(), z.json());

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
  if (!browserAction.safeParse(action).success || !browserInput.safeParse(call.input).success) return 'Error: Invalid browser action';
  if (isExternalBrowserAction(action)) return runExternalOperation(daemon, call, () => execute(() => {}));
  return execute(() => {});
}
