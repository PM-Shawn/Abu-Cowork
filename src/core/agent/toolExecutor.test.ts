import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Message, ToolCall, ToolDefinition, ToolExecutionContext } from '@/types';
import { EventRouter } from './eventRouter';
import type { ExecutionPort } from './ports/executionPort';
import type { ToolInvoker } from './ports/toolInvoker';
import type { AgentEvent, DetailBlock, ExecutionStep, TaskExecution } from '@/types/execution';

const mocks = vi.hoisted(() => ({
  updateToolCall: vi.fn(),
  checkpointToolCallMetadata: vi.fn(),
  setMessageToolCalls: vi.fn(),
  setAgentStatus: vi.fn(),
  executeAnyTool: vi.fn(),
  emitHook: vi.fn(),
  route: vi.fn(),
  appendToolCallContext: vi.fn(),
  setLoopContext: vi.fn(),
  snapshotToolOutputs: vi.fn(),
  snapshotResultImage: vi.fn(),
  planGate: vi.fn((): { allow: boolean; reason?: string } => ({ allow: true })),
}));

vi.mock('./ports/chatDelta', () => ({
  getChatDelta: () => ({
    updateToolCall: mocks.updateToolCall,
    appendToolCallContext: mocks.appendToolCallContext,
    checkpointToolCallMetadata: mocks.checkpointToolCallMetadata,
    setMessageToolCalls: mocks.setMessageToolCalls,
    setAgentStatus: mocks.setAgentStatus,
  }),
}));

vi.mock('./lifecycleHooks', () => ({
  emitHook: (...args: unknown[]) => mocks.emitHook(...args),
}));

vi.mock('./planMode', () => ({
  getPlanMode: () => 'off',
  evaluatePlanGate: () => mocks.planGate(),
  teamPlanNeedsUser: () => false,
}));

vi.mock('../session/sessionMemory', () => ({
  writeToolResultFile: async (conversationId: string, toolCallId: string) => `/data/conversations/${conversationId}/results/${toolCallId}.txt`,
}));

vi.mock('../session/outputSnapshots', () => ({
  snapshotToolOutputs: (...args: unknown[]) => mocks.snapshotToolOutputs(...args),
  snapshotResultImage: (...args: unknown[]) => mocks.snapshotResultImage(...args),
}));

vi.mock('../tools/builtins', () => ({
  setComputerUseBatchMode: vi.fn(),
  setSkipAutoScreenshot: vi.fn(),
}));

vi.mock('./computerUseStatus', () => ({
  setComputerUseActive: vi.fn(),
  incrementComputerUseStep: vi.fn(),
  setCurrentAction: vi.fn(),
  isSessionWindowHidden: () => false,
  setSessionWindowHidden: vi.fn(),
  pauseComputerUseStatus: vi.fn(),
}));

vi.mock('./permissionBridge', () => ({
  setLoopContext: (...args: unknown[]) => mocks.setLoopContext(...args),
  clearLoopContext: vi.fn(),
}));

vi.mock('./ports/conversationReader', () => ({
  getConversationReader: () => ({
    getConversation: () => ({ workspacePath: null, messages: [] }),
  }),
}));

vi.mock('../observability/langfuse', () => ({
  startToolSpan: () => ({ end: vi.fn() }),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

import { executeToolBatch } from './toolExecutor';
import { createConversationRunMirror } from '../../../sidecar/src/conversationRunMirror';
import { unwrapToolInvokeResult } from '../../../sidecar/src/toolInvokeResult';
import { normalizeMessages } from '../llm/messageNormalizer';
import { READ_ONLY_TOOL_ALLOWLIST } from '../permissions/readOnlyToolPolicy';
import { setComputerUseActive } from './computerUseStatus';
import { RuntimeContinuationFailure, RuntimeSuspended, type RuntimeToolJournal } from './runtimeContinuation';

function makeToolCall(name: string, input: Record<string, unknown> = {}): ToolCall {
  return {
    id: `tc-${name}`,
    name,
    input,
    isExecuting: true,
  };
}

function makeInvoker(
  executeAnyTool: ToolInvoker['executeAnyTool'],
): ToolInvoker {
  return {
    getAllTools: () => [{
      name: 'computer', description: '', inputSchema: { type: 'object', properties: {} },
      execute: async () => '', isConcurrencySafe: false,
      execution: { presentation: 'computer-use' },
    }],
    executeAnyTool,
    toolResultToString: (result) => String(result),
  };
}

function makeParams(
  toolCall: ToolCall,
  invoker: ToolInvoker,
  blockedTools?: string[],
  allowedTools?: string[],
) {
  return {
    collectedToolCalls: [toolCall],
    toolCallToStepId: new Map<string, string>(),
    conversationId: 'conv-1',
    assistantMsgId: 'msg-1',
    loopId: 'loop-1',
    abortController: new AbortController(),
    eventRouter: { route: mocks.route } as unknown as EventRouter,
    executionId: 'exec-1',
    inputValidators: new Map<string, (input: Record<string, unknown>) => boolean>(),
    blockedTools,
    allowedTools,
    confirmCb: async () => true,
    filePermCb: async () => true,
    toolContext: {} as ToolExecutionContext,
    toolInvoker: invoker,
    settingsReader: { getSnapshot: () => ({}) as never },
    continueLoop: true,
  };
}

describe('executeToolBatch · hard run restrictions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.emitHook.mockResolvedValue({ blocked: false });
    mocks.snapshotToolOutputs.mockResolvedValue(undefined);
    mocks.snapshotResultImage.mockResolvedValue(undefined);
  });

  it('rejects a role-forbidden call before running hooks or approval', async () => {
    const executeAnyTool = vi.fn();
    const result = await executeToolBatch({
      ...makeParams(makeToolCall('write_file'), makeInvoker(executeAnyTool)),
      agentToolPolicy: { tools: ['read_file'], protocolTools: ['delegate_to_agent'] },
    });
    expect(result.observations[0]).toMatchObject({ error: true, result: expect.stringContaining('fixed tool boundary') });
    expect(mocks.emitHook).not.toHaveBeenCalled();
    expect(executeAnyTool).not.toHaveBeenCalled();
  });

  it('records the image data of an image-only result in its observation', async () => {
    const executeAnyTool = vi.fn().mockResolvedValue([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'PIXELS' } },
    ]);
    const result = await executeToolBatch(
      makeParams(makeToolCall('read_file', { path: '/ws/shot.png' }), makeInvoker(executeAnyTool)),
    );
    expect(executeAnyTool).toHaveBeenCalledTimes(1);
    expect(result.observations[0]).toMatchObject({ name: 'read_file', images: ['PIXELS'], error: false });
  });

  it.each([false, true])('routes the bounded result into model history when isError=%s', async (isError) => {
    const payload = `first line\n${'payload '.repeat(10_000)}\nlast line`;
    const fullResult = `${isError ? 'Error: ' : ''}${payload}`;
    const toolCall = makeToolCall('search_files', { pattern: 'payload' });
    const params = makeParams(toolCall, makeInvoker(async () => {
      if (isError) throw new Error(payload);
      return payload;
    }));
    params.toolCallToStepId.set(toolCall.id, 'step-1');

    const result = await executeToolBatch(params);

    const boundedResult = mocks.updateToolCall.mock.calls[0][3] as string;
    expect(boundedResult).toContain('first line');
    expect(boundedResult).toContain('last line');
    expect(boundedResult).toContain('/data/conversations/conv-1/results/tc-search_files.txt');
    expect(boundedResult.length).toBeLessThan(fullResult.length);
    expect(mocks.route).toHaveBeenCalledWith(isError
      ? { type: 'step-error', loopId: 'loop-1', stepId: 'step-1', error: boundedResult }
      : { type: 'step-end', loopId: 'loop-1', stepId: 'step-1', result: boundedResult, resultContent: undefined });
    expect(result.observations[0]).toMatchObject({ result: fullResult, error: isError });
  });

  it('lists the offered tools when the refused name was never offered', async () => {
    const executeAnyTool = vi.fn();
    const result = await executeToolBatch({
      ...makeParams(makeToolCall('write_file'), makeInvoker(executeAnyTool)),
      toolContext: { offeredToolNames: ['read_file', 'delegate_to_agent'] },
      agentToolPolicy: { tools: ['read_file'], protocolTools: ['delegate_to_agent'] },
    });
    expect(result.observations[0]).toMatchObject({
      error: true,
      result: 'Error: tool "write_file" input is outside this agent\'s fixed tool boundary. Available tools: delegate_to_agent, read_file. Call one of them again with its exact name.',
    });
    expect(executeAnyTool).not.toHaveBeenCalled();
  });

  it('keeps the plain refusal when the name was offered but its input is outside the limit', async () => {
    const executeAnyTool = vi.fn();
    const result = await executeToolBatch({
      ...makeParams(makeToolCall('run_command', { command: 'rm -rf /tmp/x' }), makeInvoker(executeAnyTool), undefined, ['run_command(npm run *)']),
      toolContext: { offeredToolNames: ['run_command'] },
    });
    expect(result.observations[0]).toMatchObject({
      error: true,
      result: 'Error: tool "run_command" is not allowed for this agent run',
    });
  });

  it.each([
    ['role only', 'npm run build', ['run_command(npm run *)'], ['run_command(npm * test)']],
    ['task only', 'npm install test', ['run_command(npm run *)'], ['run_command(npm * test)']],
  ])('rejects hook input satisfying %s, requiring role AND task constraints', async (_label, command, tools, allowedTools) => {
    const executeAnyTool = vi.fn();
    mocks.emitHook.mockResolvedValue({ blocked: false, modifiedInput: { command } });
    const result = await executeToolBatch({
      ...makeParams(makeToolCall('run_command', { command: 'npm run test' }), makeInvoker(executeAnyTool), undefined, allowedTools),
      agentToolPolicy: { tools, protocolTools: [] },
    });
    expect(result.observations[0].error).toBe(true);
    expect(executeAnyTool).not.toHaveBeenCalled();
  });

  it('retains the independent skill input validator after role validation', async () => {
    const executeAnyTool = vi.fn();
    const params = makeParams(makeToolCall('run_command', { command: 'npm run test' }), makeInvoker(executeAnyTool));
    params.inputValidators.set('run_command', () => false);
    const result = await executeToolBatch({ ...params, agentToolPolicy: { tools: ['run_command(npm run *)'], protocolTools: [] } });
    expect(result.observations[0].error).toBe(true);
    expect(executeAnyTool).not.toHaveBeenCalled();
  });

  it('allows trusted delegation without exporting the leader role as the member task ceiling', async () => {
    const executeAnyTool = vi.fn().mockResolvedValue('delegated');
    await executeToolBatch({
      ...makeParams(makeToolCall('delegate_to_agent', { agent_name: 'writer' }), makeInvoker(executeAnyTool), ['blocked_task_tool']),
      agentToolPolicy: { tools: ['read_file'], protocolTools: ['delegate_to_agent'] },
    });
    expect(executeAnyTool).toHaveBeenCalledOnce();
    expect(mocks.setLoopContext).toHaveBeenCalledWith('loop-1', expect.objectContaining({ allowedTools: undefined, blockedTools: ['blocked_task_tool'] }));
    expect(mocks.setLoopContext.mock.calls[0][1]).not.toHaveProperty('agentToolPolicy');
  });

  it('fails closed before invoking a tool on the per-run denylist', async () => {
    const executeAnyTool = vi.fn();
    const toolCall = makeToolCall('run_command');

    const result = await executeToolBatch(
      makeParams(toolCall, makeInvoker(executeAnyTool), ['run_command']),
    );

    expect(executeAnyTool).not.toHaveBeenCalled();
    expect(mocks.updateToolCall).toHaveBeenCalledWith(
      'conv-1',
      'msg-1',
      toolCall.id,
      'Error: tool "run_command" is blocked for this agent run',
      undefined,
      true,
      undefined,
      undefined,
    );
    expect(result).toEqual({
      mcpChanged: false,
      requiresUserRecovery: false,
      observations: [{
        name: 'run_command',
        input: {},
        result: 'Error: tool "run_command" is blocked for this agent run',
        images: [],
        error: true,
      }],
    });
  });

  // The fail-closed check has to be authoritative for exactly what
  // resolveTools (agentLoop.ts) hid from the model — including a whole
  // namespace blocked via a `server__*` pattern (e.g. read_tools triggers
  // blocking every browser-automation tool), not just an exact tool name.
  it('fails closed on a tool matched only by a wildcard pattern on the per-run denylist', async () => {
    const executeAnyTool = vi.fn();
    const toolCall = makeToolCall('abu-browser__click');

    const result = await executeToolBatch(
      makeParams(toolCall, makeInvoker(executeAnyTool), ['abu-browser__*']),
    );

    expect(executeAnyTool).not.toHaveBeenCalled();
    expect(result).toEqual({
      mcpChanged: false,
      requiresUserRecovery: false,
      observations: [{
        name: 'abu-browser__click',
        input: {},
        result: 'Error: tool "abu-browser__click" is blocked for this agent run',
        images: [],
        error: true,
      }],
    });
  });

  // RB-02: the read-only tier's ceiling has to hold at the execution
  // boundary, not just in the tool list the model was shown. This is the
  // audit's exact repro input — `touch marker`, which `commandSafety`
  // classifies `safe` and the standard strategy therefore resolves to
  // 'allow' outright, skipping the tier's deny callback entirely.
  it('fails closed on run_command under the unattended read-only roster', async () => {
    const executeAnyTool = vi.fn();
    const toolCall = makeToolCall('run_command', { command: 'touch marker', cwd: '/tmp/ws' });

    const result = await executeToolBatch(
      makeParams(toolCall, makeInvoker(executeAnyTool), undefined, [...READ_ONLY_TOOL_ALLOWLIST]),
    );

    expect(executeAnyTool).not.toHaveBeenCalled();
    expect(result.observations).toEqual([{
      name: 'run_command',
      input: { command: 'touch marker', cwd: '/tmp/ws' },
      result: 'Error: tool "run_command" is not allowed for this agent run',
      images: [],
      error: true,
    }]);
  });

  it.each([
    ['write_file', { path: '/tmp/ws/a.txt', content: 'x' }],
    ['edit_file', { path: '/tmp/ws/a.txt' }],
    ['delete_file', { path: '/tmp/ws/a.txt' }],
    ['http_fetch', { url: 'https://example.com', method: 'POST' }],
    ['update_memory', { content: 'x' }],
    ['manage_mcp_server', { action: 'add' }],
  ])('fails closed on %s under the unattended read-only roster', async (name, input) => {
    const executeAnyTool = vi.fn();

    const result = await executeToolBatch(
      makeParams(makeToolCall(name, input), makeInvoker(executeAnyTool), undefined, [...READ_ONLY_TOOL_ALLOWLIST]),
    );

    expect(executeAnyTool).not.toHaveBeenCalled();
    expect(result.observations[0]?.error).toBe(true);
  });

  // The ceiling must not be so tight that the tier stops being useful — the
  // reads it advertises still have to run.
  it('still executes a read tool under the unattended read-only roster', async () => {
    const executeAnyTool = vi.fn().mockResolvedValue('file contents');

    await executeToolBatch(
      makeParams(
        makeToolCall('read_file', { path: '/tmp/ws/a.txt' }),
        makeInvoker(executeAnyTool),
        undefined,
        [...READ_ONLY_TOOL_ALLOWLIST],
      ),
    );

    expect(executeAnyTool).toHaveBeenCalled();
  });

  it('installs the frozen parent settings reader for nested delegate tools', async () => {
    const executeAnyTool = vi.fn().mockResolvedValue('ok');
    const imContext = { platform: 'dchat' as const, workspacePath: '/im/workspace' };
    const params = {
      ...makeParams(makeToolCall('delegate_to_agent'), makeInvoker(executeAnyTool)),
      imContext,
    };

    await executeToolBatch(params);

    expect(mocks.setLoopContext).toHaveBeenCalledWith(
      'loop-1',
      expect.objectContaining({
        conversationId: 'conv-1',
        settingsReader: params.settingsReader,
        imContext,
      }),
    );
  });

  it('installs the parent run permission ceiling for nested delegate tools', async () => {
    const executeAnyTool = vi.fn().mockResolvedValue('ok');
    const params = makeParams(makeToolCall('delegate_to_agent'), makeInvoker(executeAnyTool));
    const ceiling = {
      version: 1,
      source: 'trigger',
      capability: 'custom',
      allowedTools: ['delegate_to_agent'],
    } as never;
    params.toolContext.runPermissionCeiling = ceiling;

    await executeToolBatch(params);

    expect(mocks.setLoopContext).toHaveBeenCalledWith(
      'loop-1',
      expect.objectContaining({ runPermissionCeiling: ceiling }),
    );
  });

  it('installs the trusted IM reply target for nested delegate tools', async () => {
    const executeAnyTool = vi.fn().mockResolvedValue('ok');
    const params = makeParams(makeToolCall('delegate_to_agent'), makeInvoker(executeAnyTool));
    params.toolContext.imReplyTarget = { platform: 'feishu', chatId: 'chat-trusted' };

    await executeToolBatch(params);

    expect(mocks.setLoopContext).toHaveBeenCalledWith(
      'loop-1',
      expect.objectContaining({
        imReplyTarget: { platform: 'feishu', chatId: 'chat-trusted' },
      }),
    );
  });

  /**
   * F-A — the in-process half of「production really publishes the approval
   * target」. The end-to-end pins (scheduler.test.ts / triggerEngine.test.ts)
   * stand in for this line with a `setLoopContext` of their own, so without
   * this assertion the whole `options → LoopContext` hop could be deleted and
   * every gate would go back to refusing with `no_binding`, silently and
   * greenly. The browser gate reads it off the loop context, never off the
   * confirmation callback.
   */
  it('publishes the unattended approval target on the loop context for gates that build their own request', async () => {
    const executeAnyTool = vi.fn().mockResolvedValue('ok');
    const unattendedApproval = {
      imTarget: {
        platform: 'feishu' as const,
        channelId: 'channel-1',
        chatId: 'oc_team',
        chatIdType: 'chat_id' as const,
        senderId: 'ou_li',
      },
      runLabel: '每日销售简报',
    };
    const params = {
      ...makeParams(makeToolCall('abu-browser__navigate'), makeInvoker(executeAnyTool)),
      unattendedApproval,
    };

    await executeToolBatch(params);

    expect(mocks.setLoopContext).toHaveBeenCalledWith(
      'loop-1',
      expect.objectContaining({ unattendedApproval }),
    );
  });

  it('fails closed before invoking a tool outside the per-run whitelist', async () => {
    const executeAnyTool = vi.fn();
    const toolCall = makeToolCall('write_file');

    await executeToolBatch(
      makeParams(toolCall, makeInvoker(executeAnyTool), undefined, ['read_*']),
    );

    expect(executeAnyTool).not.toHaveBeenCalled();
    expect(mocks.updateToolCall).toHaveBeenCalledWith(
      'conv-1',
      'msg-1',
      toolCall.id,
      'Error: tool "write_file" is not allowed for this agent run',
      undefined,
      true,
      undefined,
      undefined,
    );
  });

  it.each(['tool_search', 'use_skill', 'read_file', 'run_command'])(
    'recovery allowlist blocks a guessed %s call before registry execution',
    async (toolName) => {
      const executeAnyTool = vi.fn();

      const result = await executeToolBatch(
        makeParams(
          makeToolCall(toolName),
          makeInvoker(executeAnyTool),
          undefined,
          ['computer', 'ask_user_question'],
        ),
      );

      expect(executeAnyTool).not.toHaveBeenCalled();
      expect(result.observations[0]).toMatchObject({
        name: toolName,
        error: true,
      });
    },
  );

  it('allows a tool matching a wildcard whitelist pattern', async () => {
    const executeAnyTool = vi.fn().mockResolvedValue('ok');
    const toolCall = makeToolCall('read_file');

    await executeToolBatch(
      makeParams(toolCall, makeInvoker(executeAnyTool), undefined, ['read_*']),
    );

    expect(executeAnyTool).toHaveBeenCalledTimes(1);
  });

  it('enforces an allowed-tool input constraint, not just the tool name', async () => {
    const executeAnyTool = vi.fn();
    const toolCall = makeToolCall('run_command', { command: 'rm -rf build' });

    await executeToolBatch(
      makeParams(toolCall, makeInvoker(executeAnyTool), undefined, ['run_command(npm run *)']),
    );

    expect(executeAnyTool).not.toHaveBeenCalled();
  });

  it('marks trusted recovery metadata as an error and stops the parent loop', async () => {
    const executeAnyTool = vi.fn(
      async (
        _name: string,
        _input: Record<string, unknown>,
        _confirm: unknown,
        _filePermission: unknown,
        context?: ToolExecutionContext,
      ) => {
        context?.reportMetadata?.({
          sandboxRecovery: {
            kind: 'app-automation',
            targetApp: 'Notes',
          },
        });
        return 'blocked';
      },
    );
    const toolCall = makeToolCall('run_command');

    const result = await executeToolBatch(
      makeParams(toolCall, makeInvoker(executeAnyTool)),
    );

    expect(mocks.updateToolCall).toHaveBeenCalledWith(
      'conv-1',
      'msg-1',
      toolCall.id,
      'blocked',
      undefined,
      true,
      undefined,
      {
        sandboxRecovery: {
          kind: 'app-automation',
          targetApp: 'Notes',
        },
      },
    );
    expect(result).toEqual({
      mcpChanged: false,
      requiresUserRecovery: true,
      observations: [{
        name: 'run_command',
        input: {},
        result: 'blocked',
        images: [],
        error: true,
      }],
    });
  });

  it('stores a long command result cut once, with its exit code and without its section positions', async () => {
    const stdout = Array.from({ length: 12000 }, (_, i) => `out ${i + 1}`).join('\n');
    const whole = `stdout:\n${stdout}\n\nexit code: 1`;
    const executeAnyTool = vi.fn(
      async (
        _name: string,
        _input: Record<string, unknown>,
        _confirm: unknown,
        _filePermission: unknown,
        context?: ToolExecutionContext,
      ) => {
        context?.reportMetadata?.({ commandOutcome: { exitCode: 1, stdout: [8, 8 + stdout.length] } });
        return whole;
      },
    );
    const toolCall = makeToolCall('run_command');

    await executeToolBatch(makeParams(toolCall, makeInvoker(executeAnyTool)));

    const [, , , stored, , , , metadata] = mocks.updateToolCall.mock.calls[0];
    expect(stored.length).toBeLessThan(whole.length);
    expect(stored).toContain(`/data/conversations/conv-1/results/${toolCall.id}.txt`);
    expect(metadata).toEqual({ commandOutcome: { exitCode: 1 } });
  });

  it('persists structured subagent failure metadata and routes the delegate step as an error', async () => {
    const executeAnyTool = vi.fn(async (
      _name: string,
      _input: Record<string, unknown>,
      _confirm: unknown,
      _filePermission: unknown,
      context?: ToolExecutionContext,
    ) => {
      context?.reportMetadata?.({ subagentStopReason: 'max_turns' });
      return 'partial report without an Error prefix';
    });
    const toolCall = makeToolCall('delegate_to_agent');
    const params = makeParams(toolCall, makeInvoker(executeAnyTool));
    params.toolCallToStepId.set(toolCall.id, 'step-1');

    const result = await executeToolBatch(params);

    expect(mocks.updateToolCall).toHaveBeenCalledWith(
      'conv-1',
      'msg-1',
      toolCall.id,
      'partial report without an Error prefix',
      undefined,
      true,
      undefined,
      { subagentStopReason: 'max_turns' },
    );
    expect(mocks.route).toHaveBeenCalledWith({
      type: 'step-error',
      loopId: 'loop-1',
      stepId: 'step-1',
      error: 'partial report without an Error prefix',
    });
    expect(result.observations[0]).toEqual(expect.objectContaining({ error: true }));
  });

  it('treats a non-success batch terminal summary as a tool execution error even without a coarse failure reason', async () => {
    const toolCall = makeToolCall('run_agent_batch');
    const summary = {
      version: 1 as const,
      batch: { conversationId: 'conv-1', batchToolCallId: toolCall.id },
      taskCount: 1,
      counts: { succeeded: 0, failed: 1, stopped: 0, incomplete: 0 },
      tasks: [{ taskIndex: 0, status: 'failed' as const, terminalReason: 'invalid_structured' as const }],
    };
    const executeAnyTool = vi.fn(async (
      _name: string,
      _input: Record<string, unknown>,
      _confirm: unknown,
      _filePermission: unknown,
      context?: ToolExecutionContext,
    ) => {
      context?.reportMetadata?.({ batchTerminalSummary: summary });
      context?.reportMetadata?.({ subagentStopReason: 'completed' });
      return 'schema-invalid aggregate';
    });
    const params = makeParams(toolCall, makeInvoker(executeAnyTool));
    params.toolCallToStepId.set(toolCall.id, 'step-1');

    const result = await executeToolBatch(params);

    expect(mocks.updateToolCall).toHaveBeenCalledWith(
      'conv-1',
      'msg-1',
      toolCall.id,
      'schema-invalid aggregate',
      undefined,
      true,
      undefined,
      { batchTerminalSummary: summary, subagentStopReason: 'completed' },
    );
    expect(mocks.route).toHaveBeenCalledWith({
      type: 'step-error',
      loopId: 'loop-1',
      stepId: 'step-1',
      error: 'schema-invalid aggregate',
    });
    expect(result.observations[0]).toEqual(expect.objectContaining({ error: true }));
  });

  it('routes a completed delegate through step-end even when its report starts with Error:', async () => {
    const executeAnyTool = vi.fn(async (
      _name: string,
      _input: Record<string, unknown>,
      _confirm: unknown,
      _filePermission: unknown,
      context?: ToolExecutionContext,
    ) => {
      context?.reportMetadata?.({ subagentStopReason: 'completed' });
      return 'Error: quoted heading from the completed report';
    });
    const toolCall = makeToolCall('delegate_to_agent');
    const params = makeParams(toolCall, makeInvoker(executeAnyTool));
    params.toolCallToStepId.set(toolCall.id, 'step-1');

    const result = await executeToolBatch(params);

    expect(mocks.updateToolCall).toHaveBeenCalledWith(
      'conv-1',
      'msg-1',
      toolCall.id,
      'Error: quoted heading from the completed report',
      undefined,
      false,
      undefined,
      { subagentStopReason: 'completed' },
    );
    expect(mocks.route).toHaveBeenCalledWith({
      type: 'step-end',
      loopId: 'loop-1',
      stepId: 'step-1',
      result: 'Error: quoted heading from the completed report',
      resultContent: undefined,
    });
    expect(result.observations[0]).toEqual(expect.objectContaining({ error: false }));
  });
});

describe('executeToolBatch · a call without a progress step', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.emitHook.mockResolvedValue({ blocked: false });
    mocks.snapshotToolOutputs.mockResolvedValue(undefined);
  });

  it.each([
    ['its answer', 'The user did not approve the plan.', undefined, 'The user did not approve the plan.'],
    ['its failure, with Error: written once', 'Error: no plan', true, 'Error: no plan'],
    ['the reason it was thrown for', new Error('The plan is gone'), true, expect.stringMatching(/^Error: (?!Error: ).*The plan is gone/)],
  ] as const)('gives the model %s next to a call that has one', async (_name, answer, isError, expected) => {
    const plan = makeToolCall('report_plan', { steps: ['Delete the note'] });
    const read = makeToolCall('read_file', { path: 'note.txt' });
    const message: Message = { id: 'msg-1', role: 'assistant', content: '', timestamp: 0, loopId: 'loop-1', toolCalls: [{ ...plan, hidden: true }, { ...read }] };
    const mirror = createConversationRunMirror('conv-1', { conversation: { id: 'conv-1', messages: [message] } as never });
    mocks.updateToolCall.mockImplementation((...args: unknown[]) => mirror.applyChatDeltaWrite('updateToolCall', args));
    mocks.appendToolCallContext.mockImplementation((...args: unknown[]) => mirror.applyChatDeltaWrite('appendToolCallContext', args));
    // The router adds the call that has a step.
    mocks.route.mockImplementation((event: { type: string; result: string }) => {
      if (event.type === 'step-end') mirror.applyChatDeltaWrite('appendToolCallContext', ['conv-1', 'loop-1', { ...read, result: event.result }]);
    });
    const params = makeParams(plan, makeInvoker(async (name, _input, _confirm, _permission, context) => {
      if (name === 'read_file') return 'NOTE';
      if (answer instanceof Error) throw answer;
      return isError ? unwrapToolInvokeResult({ result: answer, metadata: { resultIsError: true } }, context) : answer;
    }));
    params.collectedToolCalls = [plan, read];
    params.toolCallToStepId.set(read.id, 'step-read');
    await executeToolBatch(params);
    const [turn] = normalizeMessages(mirror.reader.getConversation('conv-1')!.messages);
    if (turn.kind !== 'assistant') throw new Error('The normalized turn is not the assistant message');
    expect(turn.toolCalls.map(({ name, result }) => ({ name, result }))).toEqual([
      { name: 'report_plan', result: expected }, { name: 'read_file', result: 'NOTE' },
    ]);
  });
});

describe('executeToolBatch · browser tool results', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.emitHook.mockResolvedValue({ blocked: false });
    mocks.snapshotToolOutputs.mockResolvedValue(undefined);
    mocks.snapshotResultImage.mockResolvedValue(undefined);
  });

  /**
   * Runs one call the way a desktop run does: the shell's answer crosses the JSON boundary and is
   * decoded by the sidecar's parser, then goes through the real EventRouter and conversation
   * mirror; the model input is read the way the run reads it, from `toolCallsForContext`.
   * `reported` is the result status the tool gave in the shell (MCP `isError`), absent for a
   * result the tool reported nothing about.
   */
  async function runBrowserTool(name: string, returned: string | Error, reported?: boolean, blockedTools?: string[]) {
    const toolCall = makeToolCall(name, { tabId: 1, action: 'back' });
    const message: Message = { id: 'msg-1', role: 'assistant', content: '', timestamp: 0, loopId: 'loop-1', toolCalls: [{ ...toolCall }] };
    const mirror = createConversationRunMirror('conv-1', { conversation: { id: 'conv-1', messages: [message] } as never });
    mocks.updateToolCall.mockImplementation((...args: unknown[]) => mirror.applyChatDeltaWrite('updateToolCall', args));
    const step: ExecutionStep = {
      id: 'step-1', executionId: 'exec-1', toolCallId: toolCall.id, type: 'tool', label: name, status: 'running',
      toolName: name, toolInput: toolCall.input, source: 'agent', detailBlocks: [],
    };
    const execution: TaskExecution = {
      id: 'exec-1', conversationId: 'conv-1', loopId: 'loop-1', status: 'running', startTime: 0,
      plannedSteps: [], planParsed: false, steps: [step],
    };
    const details: DetailBlock[] = [];
    const router = new EventRouter({
      executionStore: { getExecutionByLoopId: () => execution, setStepResult: vi.fn(), setStepError: vi.fn(),
        addDetailBlock: (_executionId: string, _stepId: string, block: DetailBlock) => { details.push(block); } } as unknown as ExecutionPort,
      appendToolCallContext: (loopId, context) => mirror.applyChatDeltaWrite('appendToolCallContext', ['conv-1', loopId, context]),
    }, 'en-US');
    const routed: Array<{ event: AgentEvent; done: Promise<void> }> = [];
    const params = makeParams(toolCall, makeInvoker(async (_name, _input, _confirm, _permission, context) => {
      // A call that broke off in the shell reaches the sidecar as an error, with no result to carry a status.
      if (returned instanceof Error) throw returned;
      const wire = JSON.parse(JSON.stringify(reported === undefined ? returned : { result: returned, metadata: { resultIsError: reported } }));
      return unwrapToolInvokeResult(wire, context);
    }), blockedTools);
    params.eventRouter = { route: (event: AgentEvent) => { const done = router.route(event); routed.push({ event, done }); return done; } } as unknown as EventRouter;
    params.toolCallToStepId.set(toolCall.id, 'step-1');
    const result = await executeToolBatch(params);
    await Promise.all(routed.map(entry => entry.done));
    const messages = mirror.reader.getConversation('conv-1')!.messages;
    const [turn] = normalizeMessages(messages);
    if (turn.kind !== 'assistant') throw new Error('The normalized turn is not the assistant message');
    return { observation: result.observations[0], recorded: messages[0].toolCalls![0], context: messages[0].toolCallsForContext,
      modelCall: turn.toolCalls[0], step: routed.at(-1)?.event, details };
  }

  it.each(['abu-browser__navigate', 'abu-browser-bridge__navigate'])(
    'marks an action %s reported as failed in the record, the model input and the step',
    async (name) => {
      const refusal = 'Error: The page changed before the action was sent. Nothing was done.';
      const { observation, recorded, context, modelCall, step } = await runBrowserTool(name, refusal, true);
      expect(observation).toMatchObject({ result: refusal, error: true });
      expect(recorded).toMatchObject({ result: refusal, isError: true });
      expect(context).toEqual([expect.objectContaining({ result: refusal, isError: true })]);
      expect(modelCall).toMatchObject({ result: refusal, isError: true });
      expect(step).toEqual({ type: 'step-error', loopId: 'loop-1', stepId: 'step-1', error: refusal, reportedFailure: true });
    },
  );

  it('keeps page text that begins with Error: a successful read, in the step details too', async () => {
    const { observation, recorded, modelCall, step, details } = await runBrowserTool('abu-browser__extract_text', 'Error: invalid field', false);
    expect(observation).toMatchObject({ result: 'Error: invalid field', error: false });
    // The record keeps the stated success, so a view without step records reads it too.
    expect(recorded.isError).toBe(false);
    expect(modelCall).toMatchObject({ result: 'Error: invalid field', isError: false });
    expect(step).toMatchObject({ type: 'step-end', stepId: 'step-1' });
    expect(details).toEqual([expect.objectContaining({ type: 'result', labelKey: 'result', content: 'Error: invalid field' })]);
  });

  it('marks a failure whose text carries no Error: form, as the MCP SDK reports a thrown handler', async () => {
    const thrown = 'Locator must contain one of: ref, css, text, role, testId, xpath';
    const { observation, recorded, modelCall, step, details } = await runBrowserTool('abu-browser__click', thrown, true);
    expect(observation).toMatchObject({ result: thrown, error: true });
    expect(recorded).toMatchObject({ result: thrown, isError: true });
    expect(modelCall).toMatchObject({ result: `Error: ${thrown}`, isError: true });
    expect(step).toEqual({ type: 'step-error', loopId: 'loop-1', stepId: 'step-1', error: thrown, reportedFailure: true });
    expect(details).toEqual([expect.objectContaining({ type: 'error', labelKey: 'error' })]);
  });

  it('does not judge a browser result by its text', async () => {
    const { observation, modelCall, step } = await runBrowserTool('abu-browser__extract_text', 'Error: invalid field');
    expect(observation).toMatchObject({ error: false });
    expect(modelCall.isError).toBe(false);
    expect(step).toMatchObject({ type: 'step-end' });
  });

  it('keeps a browser action that succeeded marked as done', async () => {
    const { observation, recorded, modelCall, step } = await runBrowserTool('abu-browser__navigate', 'Went back to https://page.test/one', false);
    expect(observation).toMatchObject({ error: false });
    expect(recorded.isError).toBe(false);
    expect(modelCall.isError).toBe(false);
    expect(step).toMatchObject({ type: 'step-end', stepId: 'step-1' });
  });

  it('keeps reading the text of other tools as their own result', async () => {
    const { observation, step } = await runBrowserTool('search_files', 'Error: appears in the matched line');
    expect(observation).toMatchObject({ error: false });
    expect(step).toMatchObject({ type: 'step-end' });
  });

  it('marks a browser call whose connection broke as failed in the model input, with Error: written once', async () => {
    const { observation, recorded, modelCall, step } = await runBrowserTool('abu-browser__click', new Error('MCP connection closed'));
    expect(observation).toMatchObject({ result: 'Error: MCP connection closed', error: true });
    expect(recorded).toMatchObject({ isError: true });
    expect(step).toMatchObject({ type: 'step-error', reportedFailure: true });
    expect(modelCall).toMatchObject({ result: 'Error: MCP connection closed', isError: true });
  });

  it('marks a browser call refused while a plan waits for approval as failed in the model input', async () => {
    mocks.planGate.mockReturnValueOnce({ allow: false, reason: 'The plan is waiting for approval; this step did not run.' });
    const { observation, recorded, modelCall, step } = await runBrowserTool('abu-browser__click', 'unused');
    expect(observation).toMatchObject({ result: 'The plan is waiting for approval; this step did not run.', error: true });
    expect(recorded).toMatchObject({ isError: true });
    expect(step).toMatchObject({ type: 'step-error', reportedFailure: true });
    expect(modelCall).toMatchObject({ result: 'Error: The plan is waiting for approval; this step did not run.', isError: true });
  });

  it('gives the model the refusal of a blocked tool that states no status as it always did', async () => {
    const { observation, recorded, modelCall, step } = await runBrowserTool('run_command', 'unused', undefined, ['run_command']);
    const refusal = 'Error: tool "run_command" is blocked for this agent run';
    expect(observation).toMatchObject({ result: refusal, error: true });
    expect(recorded).toMatchObject({ result: refusal, isError: true });
    expect(step).toEqual({ type: 'step-error', loopId: 'loop-1', stepId: 'step-1', error: refusal });
    expect(modelCall).toMatchObject({ result: `Error: ${refusal}`, isError: false });
  });
});

describe('executeToolBatch · result image snapshots', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.emitHook.mockResolvedValue({ blocked: false });
    mocks.snapshotToolOutputs.mockResolvedValue(undefined);
    mocks.snapshotResultImage.mockResolvedValue(undefined);
  });

  it('does not repeat host-owned output capture in the executor', async () => {
    const toolCall = makeToolCall('write_file', { path: '/work/report.txt', content: 'report' });
    const invoker = makeInvoker(async (_name, _input, _confirm, _permission, context) => {
      context?.reportMetadata?.({ outputSnapshotsHandled: true });
      return 'Successfully wrote report';
    });
    await executeToolBatch(makeParams(toolCall, invoker));
    expect(mocks.snapshotToolOutputs).not.toHaveBeenCalled();
    expect(mocks.updateToolCall).toHaveBeenCalledWith(
      'conv-1', 'msg-1', toolCall.id, 'Successfully wrote report', undefined, false, undefined,
      expect.objectContaining({ outputSnapshotsHandled: true }),
    );
  });

  it('does not await image persistence and absorbs a late snapshot rejection', async () => {
    let rejectSnapshot!: (error: Error) => void;
    mocks.snapshotResultImage.mockReturnValueOnce(new Promise<void>((_resolve, reject) => {
      rejectSnapshot = reject;
    }));
    const toolCall = makeToolCall('read_file', { path: '/Users/testuser/Desktop/chart.png' });
    const imageResult = [{
      type: 'image' as const,
      source: { type: 'base64' as const, media_type: 'image/png', data: 'AQID' },
    }];
    const invoker = makeInvoker(vi.fn().mockResolvedValue(imageResult));

    const result = await executeToolBatch(makeParams(toolCall, invoker));

    // Reject only after the tool batch has completed. This constrains both
    // halves of the fire-and-forget contract: no await, and a rejection handler
    // is already attached before persistence settles.
    rejectSnapshot(new Error('disk unavailable'));
    await Promise.resolve();
    await Promise.resolve();

    expect(mocks.snapshotResultImage).toHaveBeenCalledWith(
      'conv-1',
      toolCall.id,
      { mediaType: 'image/png', base64: 'AQID' },
    );
    expect(mocks.updateToolCall).toHaveBeenCalledWith(
      'conv-1', 'msg-1', toolCall.id, String(imageResult), imageResult, false, undefined, undefined,
    );
    expect(result.requiresUserRecovery).toBe(false);
  });

  it.each([
    ['a PDF page render', { path: '/Users/testuser/Desktop/scan.pdf' }],
    ['a picture inside a Word file', { path: 'C:\\Users\\testuser\\report.docx', image_index: 1 }],
    ['a region of a picture', { path: '/Users/testuser/Desktop/chart.png', region: { x0: 0, y0: 0, x1: 0.5, y1: 0.5 } }],
  ])('records %s from the returned bytes and never names the file it was read from', async (_name, input) => {
    const toolCall = makeToolCall('read_file', input);
    const imageResult = [
      { type: 'text' as const, text: '[Page 1, whole page, 1035×1427 px]' },
      { type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/jpeg', data: '/9j/4AAQ' } },
    ];

    await executeToolBatch(makeParams(toolCall, makeInvoker(vi.fn().mockResolvedValue(imageResult))));

    expect(mocks.snapshotResultImage).toHaveBeenCalledOnce();
    expect(mocks.snapshotResultImage.mock.calls[0]).toEqual([
      'conv-1', toolCall.id, { mediaType: 'image/jpeg', base64: '/9j/4AAQ' },
    ]);
  });

  it('keeps a scoped read image pending until its returned bytes are recorded', async () => {
    let resolveSnapshot!: () => void;
    mocks.snapshotResultImage.mockReturnValueOnce(new Promise<void>((resolve) => {
      resolveSnapshot = resolve;
    }));
    const toolCall = makeToolCall('read_file', { path: '/Users/testuser/Desktop/chart.png' });
    const imageResult = [{
      type: 'image' as const,
      source: { type: 'base64' as const, media_type: 'image/png', data: 'AQID' },
    }];
    const params = makeParams(toolCall, makeInvoker(vi.fn().mockResolvedValue(imageResult)));
    params.toolContext.authorizationScopeId = 'scope-trigger-run';

    let batchSettled = false;
    const batch = executeToolBatch(params).then((result) => {
      batchSettled = true;
      return result;
    });
    await vi.waitFor(() => expect(mocks.snapshotResultImage).toHaveBeenCalledOnce());

    expect(mocks.snapshotResultImage).toHaveBeenCalledWith(
      'conv-1',
      toolCall.id,
      { mediaType: 'image/png', base64: 'AQID' },
    );
    expect(batchSettled).toBe(false);

    resolveSnapshot();
    await batch;
    expect(batchSettled).toBe(true);
  });

  it('does not duplicate an explicit computer screenshot that already has a saved path', async () => {
    const toolCall = makeToolCall('computer', { action: 'screenshot' });
    const imageResult = [
      { type: 'text' as const, text: 'Screenshot saved to: /Users/testuser/Desktop/screenshot.png' },
      { type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png', data: 'AQID' } },
    ];
    const invoker = makeInvoker(vi.fn().mockResolvedValue(imageResult));

    await executeToolBatch(makeParams(toolCall, invoker));

    expect(mocks.snapshotResultImage).not.toHaveBeenCalled();
  });

  it('falls back to base64 when an explicit computer screenshot was not saved', async () => {
    const toolCall = makeToolCall('computer', { action: 'screenshot' });
    const imageResult = [
      { type: 'text' as const, text: 'Screenshot: 1280x720' },
      { type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png', data: 'AQID' } },
    ];
    const invoker = makeInvoker(vi.fn().mockResolvedValue(imageResult));

    await executeToolBatch(makeParams(toolCall, invoker));

    expect(mocks.snapshotResultImage).toHaveBeenCalledWith(
      'conv-1', toolCall.id, { mediaType: 'image/png', base64: 'AQID' },
    );
  });
});

describe('executeToolBatch · scoped abort ownership', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.emitHook.mockResolvedValue({ blocked: false });
  });

  it('reports a scoped tool error after desktop cancellation', async () => {
    const started = Promise.withResolvers<void>();
    const underlying = Promise.withResolvers<string>();
    const params = makeParams(makeToolCall('server__slow_tool'), makeInvoker(vi.fn(() => {
      started.resolve();
      return underlying.promise;
    })));
    params.toolContext.authorizationScopeId = 'scope';
    const batch = executeToolBatch(params);
    await started.promise;
    params.abortController.abort();
    underlying.reject(new Error('closed'));
    await batch;
    expect(mocks.emitHook).toHaveBeenCalledWith(expect.objectContaining({ type: 'postToolCall', error: true, result: 'Error: closed' }));
    expect(mocks.updateToolCall.mock.calls.flat()).toContain('Error: closed');
  });

  it('keeps a scoped batch pending until an already-started underlying tool really settles', async () => {
    let settleTool!: (value: string) => void;
    const underlying = new Promise<string>((resolve) => {
      settleTool = resolve;
    });
    const executeAnyTool = vi.fn().mockReturnValue(underlying);
    const params = makeParams(makeToolCall('server__slow_tool'), makeInvoker(executeAnyTool));
    params.toolContext.authorizationScopeId = 'scope-im-run';

    let batchSettled = false;
    const batch = executeToolBatch(params).then((result) => {
      batchSettled = true;
      return result;
    });
    await vi.waitFor(() => expect(executeAnyTool).toHaveBeenCalledOnce());

    params.abortController.abort();
    for (let i = 0; i < 10; i++) await Promise.resolve();

    expect(batchSettled).toBe(false);
    settleTool('late result');
    await batch;
    expect(batchSettled).toBe(true);
  });
});

describe('executeToolBatch · run_command batch scheduling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.emitHook.mockResolvedValue({ blocked: false });
  });

  function makeBatchParams(toolCalls: ToolCall[], invoker: ToolInvoker) {
    return {
      ...makeParams(toolCalls[0], invoker),
      collectedToolCalls: toolCalls,
    };
  }

  /**
   * Tracks whether the calls' executions overlapped. The await yields one
   * microtask (no timers — TESTING.md determinism rules): under parallel
   * scheduling the second call starts while the first is parked on the
   * microtask (maxInFlight 2); under sequential scheduling the second call
   * only starts after the first fully resolves (maxInFlight 1).
   */
  function makeOverlapProbe() {
    let inFlight = 0;
    let maxInFlight = 0;
    const executeAnyTool = vi.fn().mockImplementation(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      inFlight--;
      return 'ok';
    });
    return { executeAnyTool, maxInFlight: () => maxInFlight };
  }

  // The scheduler classifies commands with the pure isReadOnlyCommand
  // classifier directly (NOT via toolInvoker.getAllTools()): the registry's
  // isConcurrencySafe predicate is a function and does not survive the
  // sidecar RPC boundary. These tests use real command strings so they pin
  // the actual classifier behavior on both planes.
  it('runs an all-read-only run_command batch in parallel', async () => {
    const probe = makeOverlapProbe();
    const calls = [
      { ...makeToolCall('run_command', { command: 'ls -la' }), id: 'tc-1' },
      { ...makeToolCall('run_command', { command: 'grep foo bar.txt' }), id: 'tc-2' },
    ];

    await executeToolBatch(makeBatchParams(calls, makeInvoker(probe.executeAnyTool)));

    expect(probe.executeAnyTool).toHaveBeenCalledTimes(2);
    expect(probe.maxInFlight()).toBe(2);
  });

  it('keeps the batch sequential when any command is not read-only', async () => {
    const probe = makeOverlapProbe();
    const calls = [
      { ...makeToolCall('run_command', { command: 'ls -la' }), id: 'tc-1' },
      { ...makeToolCall('run_command', { command: 'npm install' }), id: 'tc-2' },
    ];

    await executeToolBatch(makeBatchParams(calls, makeInvoker(probe.executeAnyTool)));

    expect(probe.executeAnyTool).toHaveBeenCalledTimes(2);
    expect(probe.maxInFlight()).toBe(1);
  });

  it('keeps the batch sequential when a command is missing from the input', async () => {
    const probe = makeOverlapProbe();
    const calls = [
      { ...makeToolCall('run_command', { command: 'ls' }), id: 'tc-1' },
      { ...makeToolCall('run_command', {}), id: 'tc-2' },
    ];

    await executeToolBatch(makeBatchParams(calls, makeInvoker(probe.executeAnyTool)));

    expect(probe.executeAnyTool).toHaveBeenCalledTimes(2);
    expect(probe.maxInFlight()).toBe(1);
  });
});

describe('executeToolBatch · Computer Use target recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.emitHook.mockResolvedValue({ blocked: false });
  });

  it('uses the execution presentation contract for computer sequential status, not the tool name', async () => {
    const executeAnyTool = vi.fn().mockResolvedValue('observed');
    const invoker = makeInvoker(executeAnyTool);
    invoker.getAllTools = () => [{
      name: 'desktop_session', description: '', inputSchema: { type: 'object', properties: {} },
      execute: async () => 'unused', isConcurrencySafe: false,
      execution: { presentation: 'computer-use' },
    }];
    await executeToolBatch(makeParams(makeToolCall('desktop_session', { action: 'wait' }), invoker));
    expect(setComputerUseActive).toHaveBeenCalledWith(true, 'conv-1');
    expect(mocks.updateToolCall).toHaveBeenCalledWith(
      'conv-1', 'msg-1', 'tc-desktop_session', 'observed', undefined, false,
      true, undefined,
    );
  });

  it('does not time out a pending Host confirmation or retry its execution', async () => {
    vi.useFakeTimers();
    try {
      let complete!: (value: string) => void;
      const executeAnyTool = vi.fn(() => new Promise<string>(resolve => { complete = resolve; }));
      const pending = executeToolBatch(makeParams(makeToolCall('computer', { action: 'wait' }), makeInvoker(executeAnyTool)));
      await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
      expect(executeAnyTool).toHaveBeenCalledTimes(1);
      expect(mocks.updateToolCall).not.toHaveBeenCalled();
      complete('Host approved and completed');
      const result = await pending;
      expect(result.observations[0].result).toBe('Host approved and completed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('surfaces Host rejection once without replaying a computer action', async () => {
    const executeAnyTool = vi.fn().mockRejectedValue(new Error('Host denied'));
    const result = await executeToolBatch(makeParams(makeToolCall('computer', { action: 'wait' }), makeInvoker(executeAnyTool)));
    expect(executeAnyTool).toHaveBeenCalledTimes(1);
    expect(result.observations[0]).toMatchObject({ error: true, result: 'Error: Host denied' });
  });

  it('marks a pre-dispatch Computer Use validation result as an error without stopping recovery', async () => {
    const executeAnyTool = vi.fn().mockResolvedValue(
      'Error: This computer request is invalid. Nothing was executed.',
    );

    const result = await executeToolBatch(
      makeParams(
        makeToolCall('computer', { action: 'get_window_state', consequence: '' }),
        makeInvoker(executeAnyTool),
      ),
    );

    expect(executeAnyTool).toHaveBeenCalledTimes(1);
    expect(result.requiresUserRecovery).toBe(false);
    expect(result.observations).toEqual([{
      name: 'computer',
      input: { action: 'get_window_state', consequence: '' },
      result: 'Error: This computer request is invalid. Nothing was executed.',
      images: [],
      error: true,
    }]);
    expect(mocks.updateToolCall).toHaveBeenCalledWith(
      'conv-1',
      'msg-1',
      'tc-computer',
      'Error: This computer request is invalid. Nothing was executed.',
      undefined,
      true,
      true,
      undefined,
    );
  });

  it('marks the registry-wrapped Computer Use failure as an error without stopping recovery', async () => {
    const wrapped = 'Error executing tool "computer": Windows refused to activate target';
    const executeAnyTool = vi.fn().mockResolvedValue(wrapped);

    const result = await executeToolBatch(
      makeParams(
        makeToolCall('computer', { action: 'get_window_state', app: 'Word', consequence: 'none' }),
        makeInvoker(executeAnyTool),
      ),
    );

    expect(result.requiresUserRecovery).toBe(false);
    expect(result.observations[0]).toMatchObject({ result: wrapped, error: true });
    expect(mocks.updateToolCall).toHaveBeenCalledWith(
      'conv-1', 'msg-1', 'tc-computer', wrapped, undefined, true, true, undefined,
    );
  });

  it('stops an already-emitted mixed batch before run_command can launch a missing target', async () => {
    const calls = [
      { ...makeToolCall('computer', { action: 'get_app_state', app: '记事本', consequence: 'none' }), id: 'tc-computer' },
      { ...makeToolCall('run_command', { command: 'Start-Process notepad' }), id: 'tc-run-command' },
    ];
    const executeAnyTool = vi.fn(async (
      name: string,
      _input: Record<string, unknown>,
      _confirm: unknown,
      _filePerm: unknown,
      context: ToolExecutionContext,
    ) => {
      if (name === 'computer') {
        context.reportMetadata?.({ requiresUserRecovery: 'computer-target-unavailable' });
        return 'Error: 找不到可见的「记事本」窗口';
      }
      return 'should not execute';
    });
    const params = makeParams(calls[0], makeInvoker(executeAnyTool));
    params.collectedToolCalls = calls;

    const result = await executeToolBatch(params);

    expect(executeAnyTool).toHaveBeenCalledTimes(1);
    expect(executeAnyTool.mock.calls[0]?.[0]).toBe('computer');
    expect(result.requiresUserRecovery).toBe(true);
    expect(result.observations).toEqual([
      expect.objectContaining({ name: 'computer', error: true }),
      expect.objectContaining({
        name: 'run_command',
        error: true,
        result: expect.stringContaining('skipped'),
      }),
    ]);
  });

  it('skips dependent writes in the same batch after an explicit verification mismatch', async () => {
    const calls = [
      { ...makeToolCall('computer', { action: 'key', consequence: 'none' }), id: 'tc-computer-mismatch' },
      { ...makeToolCall('write_file', { path: 'dependent.txt', content: 'dependent' }), id: 'tc-dependent-write' },
    ];
    const executeAnyTool = vi.fn(async (
      name: string,
      _input: Record<string, unknown>,
      _confirm: unknown,
      _filePerm: unknown,
      context: ToolExecutionContext,
    ) => {
      if (name === 'computer') {
        context.reportMetadata?.({ requiresUserRecovery: 'computer-verification-mismatch' });
        return 'Explicit expected effect was not satisfied';
      }
      return 'must not execute';
    });
    const params = makeParams(calls[0], makeInvoker(executeAnyTool));
    params.collectedToolCalls = calls;

    const result = await executeToolBatch(params);

    expect(executeAnyTool).toHaveBeenCalledTimes(1);
    expect(result.requiresUserRecovery).toBe(true);
    expect(result.observations[1]).toMatchObject({
      name: 'write_file',
      error: true,
      result: expect.stringMatching(/skipped.*Computer Use.*user review/i),
    });
  });
});

// This second describe block covers the OTHER scheduling layer — the
// generic (non-run_command-only) batch fallback in toolExecutor.ts's `else`
// branch, which groups by each call's registry-declared `isConcurrencySafe`
// (see toolConcurrency.ts). The run_command-only fast path above bypasses
// this entirely by calling isReadOnlyCommand directly (registry functions
// don't survive the sidecar RPC boundary — see that describe block's
// comment), so these two layers are independently tested, not duplicates.
describe('executeToolBatch · concurrency-aware scheduling (isConcurrencySafe)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.emitHook.mockResolvedValue({ blocked: false });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('terminates the serial batch when control verification fails before a tool', async () => {
    const calls: ToolCall[] = ['first', 'second'].map(id => ({ id, name: 'write_file', input: {} }));
    const invoked: string[] = [];
    const invoker: ToolInvoker = {
      getAllTools: () => [],
      async executeAnyTool(_name, _input, _confirm, _permission, context) { invoked.push(context!.toolCallId!); return 'complete'; },
      toolResultToString: result => String(result),
    };
    let checks = 0;
    const continuation: RuntimeToolJournal = { records: {}, save: async () => undefined,
      async assertActive() { if (++checks === 1) throw new TypeError('Control connection unavailable'); } };
    await expect(executeToolBatch({ ...makeParams(calls[0], invoker), collectedToolCalls: calls, continuation }))
      .rejects.toBeInstanceOf(RuntimeContinuationFailure);
    expect(checks).toBe(1);
    expect(invoked).toEqual([]);
  });

  it.each([
    ['mixed', false, false], ['mixed', true, false], ['command', false, false], ['command', true, false],
    ['mixed', false, true], ['mixed', true, true], ['command', false, true], ['command', true, true],
  ] as const)('preserves execution failure over suspension (%s, reverse=%s, journal=%s)', async (strategy, reverse, journal) => {
    const calls: ToolCall[] = ['failure', 'suspension'].map(id => ({
      id, name: strategy === 'command' ? 'run_command' : 'read_file', input: { command: 'pwd', id },
    }));
    if (reverse) calls.reverse();
    if (strategy === 'mixed') calls.push({ id: 'later', name: 'write_file', input: {} });
    const invoked: string[] = [];
    const invoker: ToolInvoker = {
      failureMode: 'terminate',
      getAllTools: () => ['read_file', 'write_file'].map(name => ({
        name, description: '', inputSchema: { type: 'object', properties: {} },
        isConcurrencySafe: name === 'read_file', execute: async () => '',
      })),
      async executeAnyTool(_name, _input, _confirm, _permission, context) {
        const id = context!.toolCallId!;
        invoked.push(id);
        if (id === 'failure') throw new Error('transport unavailable');
        if (id === 'suspension') throw new RuntimeSuspended('approval');
        return 'complete';
      },
      toolResultToString: result => String(result),
    };
    const continuation: RuntimeToolJournal = { records: {}, save: async () => undefined };
    const params = { ...makeParams(calls[0], invoker), collectedToolCalls: calls, ...(journal ? { continuation } : {}) };
    await expect(executeToolBatch(params)).rejects.toBeInstanceOf(RuntimeContinuationFailure);
    expect(invoked.toSorted()).toEqual(['failure', 'suspension']);
  });

  it('runs consecutive concurrency-safe calls in parallel while isolating an unsafe call as a serial boundary', async () => {
    vi.useFakeTimers();

    const readTool: ToolDefinition = {
      name: 'read_file',
      description: 'reads a file',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => '',
      isConcurrencySafe: true,
    };
    const writeTool: ToolDefinition = {
      name: 'write_file',
      description: 'writes a file',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => '',
      isConcurrencySafe: false,
    };

    const order: string[] = [];
    const executeAnyTool = vi.fn(async (_name: string, input: Record<string, unknown>) => {
      const id = String(input.id);
      order.push(`start:${id}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
      order.push(`end:${id}`);
      return 'ok';
    });

    const invoker: ToolInvoker = {
      getAllTools: () => [readTool, writeTool],
      executeAnyTool,
      toolResultToString: (result) => String(result),
    };

    const read1: ToolCall = { id: 'read1', name: 'read_file', input: { id: 'read1' } };
    const write1: ToolCall = { id: 'write1', name: 'write_file', input: { id: 'write1' } };
    const read2: ToolCall = { id: 'read2', name: 'read_file', input: { id: 'read2' } };
    const read3: ToolCall = { id: 'read3', name: 'read_file', input: { id: 'read3' } };

    const params = makeParams(read1, invoker);
    params.collectedToolCalls = [read1, write1, read2, read3];

    const runPromise = executeToolBatch(params);
    await vi.advanceTimersByTimeAsync(10); // read1 (isolated safe batch) resolves
    await vi.advanceTimersByTimeAsync(10); // write1 (serial boundary) resolves
    await vi.advanceTimersByTimeAsync(10); // read2 + read3 resolve together
    await runPromise;

    expect(order).toEqual([
      'start:read1', 'end:read1',
      'start:write1', 'end:write1',
      'start:read2', 'start:read3', 'end:read2', 'end:read3',
    ]);

    // Result matching still lines up by original call order/id despite regrouping.
    expect(mocks.updateToolCall).toHaveBeenCalledTimes(4);
    const calledIds = mocks.updateToolCall.mock.calls.map((call) => call[2]);
    expect(calledIds).toEqual(['read1', 'write1', 'read2', 'read3']);
  });

  it('treats a tool with no definition (unresolvable isConcurrencySafe) as unsafe and runs it serially', async () => {
    const knownSafe: ToolDefinition = {
      name: 'read_file',
      description: 'reads a file',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => '',
      isConcurrencySafe: true,
    };
    const executeAnyTool = vi.fn().mockResolvedValue('ok');
    const invoker: ToolInvoker = {
      // 'mystery_tool' is intentionally absent from getAllTools()
      getAllTools: () => [knownSafe],
      executeAnyTool,
      toolResultToString: (result) => String(result),
    };

    const read1: ToolCall = { id: 'read1', name: 'read_file', input: {} };
    const mystery: ToolCall = { id: 'mystery1', name: 'mystery_tool', input: {} };

    const params = makeParams(read1, invoker);
    params.collectedToolCalls = [read1, mystery];

    const result = await executeToolBatch(params);

    expect(executeAnyTool).toHaveBeenCalledTimes(2);
    expect(result.observations.map((o) => o.name)).toEqual(['read_file', 'mystery_tool']);
  });

  it('checkpoints trusted metadata even when it arrives after parent abort wins the race', async () => {
    vi.useFakeTimers();
    const toolCall = makeToolCall('run_agent_batch');
    const params = makeParams(
      toolCall,
      makeInvoker(async (_name, _input, _confirm, _filePerm, context) => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        context?.reportMetadata?.({
          batchTerminalSummary: {
            version: 1,
            batch: { conversationId: 'conv-1', batchToolCallId: toolCall.id },
            taskCount: 1,
            counts: { succeeded: 0, failed: 0, stopped: 1, incomplete: 0 },
            tasks: [{ taskIndex: 0, status: 'stopped', terminalReason: 'aborted' }],
          },
        });
        return 'late response';
      }),
    );

    const run = executeToolBatch(params);
    await Promise.resolve();
    params.abortController.abort();
    await run;
    await vi.advanceTimersByTimeAsync(10);

    expect(mocks.checkpointToolCallMetadata).toHaveBeenCalledWith(
      'conv-1',
      'msg-1',
      toolCall.id,
      {
        batchTerminalSummary: {
          version: 1,
          batch: { conversationId: 'conv-1', batchToolCallId: toolCall.id },
          taskCount: 1,
          counts: { succeeded: 0, failed: 0, stopped: 1, incomplete: 0 },
          tasks: [{ taskIndex: 0, status: 'stopped', terminalReason: 'aborted' }],
        },
      },
    );
  });
});
