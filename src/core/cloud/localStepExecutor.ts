import { canonicalize } from 'json-canonicalize';
import { methods, type events } from '@abu/protocol';
import type { z } from 'zod';
import { sha256Hex } from '@/core/session/turnUndoRecord';
import { TOOL_NAMES } from '@/core/tools/toolNames';
import { getI18n } from '@/i18n';
import type { ToolResult } from '@/types';
import { invokeCloud } from './bridge';
import { StepOutcomeUnknownError } from './client';

type Params = z.output<typeof methods['localStep.run']['params']>;
type Reply = z.output<typeof methods['localStep.run']['result']>;
type Denial = z.output<typeof events['localStep.denied']>;
type Confirm = (summary: string) => Promise<boolean>;
type Execute = (params: Params, confirm: Confirm, signal: AbortSignal, beforeExecution: () => Promise<void>) => Promise<ToolResult>;
type StepRecords = (action: 'localStep.lookup' | 'localStep.begin' | 'localStep.complete', params: Record<string, unknown>) => Promise<unknown>;

export function digestLocalStepInput(input: Params['input']): Promise<string> {
  return sha256Hex(new TextEncoder().encode(canonicalize(input)));
}

/** The builtin tools a cloud task may use on this computer. */
const DEVICE_BUILTINS: ReadonlySet<string> = new Set([
  'read_device_file', TOOL_NAMES.COMPUTER, TOOL_NAMES.SAVE_TEAM, TOOL_NAMES.MANAGE_MCP_SERVER,
]);

export const executeDeviceTool: Execute = async (params, confirm, signal, beforeExecution) => {
  const { executeAnyTool, getToolInventory } = await import('@/core/tools/registry');
  const { createAuthorizationScope, scopedAuthorizeWorkspace, disposeAuthorizationScope } = await import('@/core/tools/pathSafety');
  const name = params.tool === 'read_device_file' ? 'read_file' : params.tool;
  const tool = getToolInventory().find(entry => entry.name === name && entry.definition && !entry.unavailableReasons.length);
  if (!tool || (tool.source.kind !== 'mcp' && !DEVICE_BUILTINS.has(params.tool))) {
    throw new Error('This tool is unavailable for a device step');
  }
  const scope = createAuthorizationScope();
  try {
    return await executeAnyTool(name, params.input, info => info.deniedNotice !== undefined ? Promise.resolve(false) :
      confirm(`${info.reason}\n${info.command}`), async request => {
      const permission = getI18n().permission;
      const text = request.capability === 'read' ? permission.fileRead! : permission.fileWrite;
      if (!await confirm(`${text.description}\n${request.path}`)) return false;
      signal.throwIfAborted();
      scopedAuthorizeWorkspace(request.teamAuthorizationScopeId ?? scope, request.path, [request.capability]);
      return true;
    }, { conversationId: params.conversationId, toolCallId: params.toolUseId, authorizationScopeId: scope,
      remoteDeviceRead: params.tool === 'read_device_file', abortSignal: signal }, beforeExecution);
  } finally {
    disposeAuthorizationScope(scope);
  }
};

/** Each confirmation resumes the same permission check, including its pinned file and scope. */
export function createLocalStepExecutor(options: { serverId: string; deviceId: string; allowed(): boolean; execute: Execute; records?: StepRecords }) {
  const record = options.records ?? invokeCloud;
  interface Attempt {
    tool: string;
    digest: string;
    number: number;
    /** It ended, and nobody knows its result. */
    unknown: boolean;
    controller: AbortController;
    reply: Promise<Reply>;
    completion: Promise<Reply>;
    offer(reply: Reply): void;
    answer?: (accepted: boolean) => void;
  }
  const runs = new Map<string, Map<string, Attempt>>();
  // A late delivery must not repeat a completed run after its results have been released.
  const endedRuns = new Set<string>();

  function cancel(attempt: Attempt) {
    attempt.controller.abort();
    attempt.answer?.(false);
    delete attempt.answer;
  }

  function deny(denial: Denial) {
    if (denial.deviceId !== options.deviceId) return;
    const attempt = runs.get(denial.runId)?.get(JSON.stringify([denial.conversationId, denial.toolUseId]));
    if (!attempt?.answer || attempt.tool !== denial.toolName || attempt.digest !== denial.argsSha256) return;
    attempt.reply = Promise.resolve({ result: getI18n().commandConfirm.userCancelled });
    cancel(attempt);
  }

  function releaseRun(runId: string) {
    const calls = runs.get(runId);
    if (!calls) return;
    endedRuns.add(runId);
    runs.delete(runId);
    for (const attempt of calls.values()) cancel(attempt);
  }

  function nextReply(attempt: Attempt) {
    return new Promise<Reply>(resolve => { attempt.offer = resolve; });
  }

  /** The saved reply of a step, or null when nothing here has started it. */
  async function savedReply(identity: Record<string, unknown>): Promise<Reply | null> {
    const saved = await record('localStep.lookup', identity).then(undefined, (error: unknown) => { throw new StepOutcomeUnknownError(error); });
    return saved === null ? null : methods['localStep.run'].result.parse(saved);
  }

  async function invoke(raw: Params): Promise<Reply> {
    const params = methods['localStep.run'].params.parse(raw);
    const { conversationId, deviceId, tool, toolUseId, argsSha256, approved, attempt: number = 0 } = params;
    if (deviceId !== options.deviceId) throw new Error('This step belongs to another computer');
    const runId = params.runId ?? params.stepId;
    const identity = { serverId: options.serverId, deviceId, conversationId, tool, toolUseId, argsSha256, attempt: number };
    const calls = runs.get(runId) ?? new Map<string, Attempt>();
    if (options.allowed() && !endedRuns.has(runId)) runs.set(runId, calls);
    if (await digestLocalStepInput(params.input) !== argsSha256) throw new Error('Device tool input digest mismatch');
    if (!options.allowed() || runs.get(runId) !== calls || endedRuns.has(runId)) {
      const saved = await savedReply(identity);
      if (saved) return saved;
      if (endedRuns.has(runId)) throw new Error('This device step belongs to a run that has ended');
      return { deferred: true };
    }
    const key = JSON.stringify([conversationId, toolUseId]);
    const prior = calls.get(key);
    if (prior && prior.tool === tool && prior.digest === argsSha256 && !(prior.unknown && number > prior.number)) {
      if (prior.answer && approved?.toolUseId === toolUseId && approved.argsSha256 === argsSha256) {
        // Enabling remote control trusts the paired server to verify the user's decision in its database.
        const answer = prior.answer;
        delete prior.answer;
        prior.reply = Promise.race([nextReply(prior), prior.completion]);
        answer(true);
      }
      return prior.reply;
    }
    if (prior) cancel(prior);
    const controller = new AbortController();
    let offer!: (value: Reply) => void;
    const offered = new Promise<Reply>(resolve => { offer = resolve; });
    let started = false;
    const completion = (async (): Promise<Reply> => {
      const saved = await savedReply(identity);
      if (saved) return saved;
      if (controller.signal.aborted || !options.allowed()) return { deferred: true };
      const result = await options.execute(params, async summary => {
        if (!options.allowed() || controller.signal.aborted) return false;
        const answer = new Promise<boolean>(resolve => { attempt.answer = resolve; });
        attempt.offer({ approvalRequired: { toolName: tool, summary } });
        return await answer && options.allowed() && !controller.signal.aborted;
      }, controller.signal, async () => {
        controller.signal.throwIfAborted();
        started = true;
        await record('localStep.begin', identity);
      });
      const reply = methods['localStep.run'].result.parse({ result });
      if (controller.signal.aborted && !started) return { deferred: true };
      await record('localStep.complete', { ...identity, reply });
      return reply;
    })().then(undefined, async (error: unknown) => {
      if (!started) throw error;
      const { connectorCallAnswered } = await import('@/core/mcp/callOutcome');
      if (error instanceof Error && connectorCallAnswered(error.cause)) throw error;
      throw new StepOutcomeUnknownError(error);
    });
    const attempt: Attempt = {
      tool, digest: argsSha256, number, unknown: false, controller, reply: Promise.race([offered, completion]), offer, completion,
    };
    void completion.then(reply => { attempt.unknown = !('result' in reply); }, () => { attempt.unknown = true; });
    calls.set(key, attempt);
    return attempt.reply;
  }

  function dispose() {
    for (const calls of runs.values()) {
      for (const attempt of calls.values()) cancel(attempt);
    }
    runs.clear();
    endedRuns.clear();
  }

  return { invoke, deny, releaseRun, dispose };
}
