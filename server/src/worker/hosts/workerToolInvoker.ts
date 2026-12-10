import path from 'node:path';
import type { ToolDefinition, ToolExecutionContext, ToolResult } from '@/types';
import type { ToolInvoker } from '@/core/agent/ports/toolInvoker';
import type { ToolFileAccess } from '@/core/tools/fileOperation';
import { getPermissionStrategy, type PermissionMode } from '@/core/permissions/permissionMode';
import { analyzeCommand } from '@/core/tools/commandSafety';
import { toolResultToString } from '@/core/tools/toolResultToString';
import { getI18n } from '@/i18n';
import {
  readFileTool, writeFileTool, editFileTool, listDirectoryTool, searchFilesTool, findFilesTool,
} from '@/core/tools/definitions/fileTools';
import { runCommandTool } from '@/core/tools/definitions/commandTools';
import { httpFetchTool } from '@/core/tools/definitions/webTools';
import { askUserQuestionTool } from '@/core/tools/definitions/askUserQuestionTool';
import type { DeviceToolDefinition } from '@abu/protocol/worker';
import type { DaemonChannel } from '../daemonChannel';
import { runExternalOperation } from '../externalOps';
import { decideApproval, type WaitDetail } from '../waits';
import { createLocalStepTools } from '../localStepTools';
import { ENV_WORKSPACE, type EnvFiles } from './envFiles';
import { createEnvFileAccess } from './envFileAccess';

const FILE_TOOLS: readonly ToolDefinition[] = [readFileTool, writeFileTool, editFileTool, listDirectoryTool, searchFilesTool, findFilesTool];

type Gate = { decision: 'allow' } | { decision: 'deny'; reason: string } | { decision: 'confirm'; detail: WaitDetail };

export interface WorkerToolInvokerOptions {
  daemon: Pick<DaemonChannel, 'request'>;
  env: EnvFiles;
  conversationId: string;
  runId: string;
  signal: AbortSignal;
  permissionMode: PermissionMode;
  deviceTools: readonly DeviceToolDefinition[];
}

/**
 * The tools a worker offers: files and commands in the task environment,
 * web requests, questions to the person, and the tools of the person's
 * computer. Each call is gated by the run's permission mode; a call that
 * needs the person's decision waits for it.
 */
export function createWorkerToolInvoker(options: WorkerToolInvokerOptions) {
  const strategy = getPermissionStrategy(options.permissionMode);
  const owned = new WeakSet<ToolFileAccess>();
  const catalog = new Map<string, ToolDefinition>();
  for (const tool of FILE_TOOLS) catalog.set(tool.name, { ...tool, externalEffect: 'none', location: 'server' });
  catalog.set(runCommandTool.name, {
    ...runCommandTool,
    description: `${runCommandTool.description}\nCommands run with /bin/sh in a Linux task environment; the task folder is ${ENV_WORKSPACE}. Background commands are unavailable.`,
    descriptionByFamily: undefined,
    externalEffect: 'none',
    location: 'server',
  });
  catalog.set(httpFetchTool.name, { ...httpFetchTool, externalEffect: 'always', location: 'server' });
  catalog.set(askUserQuestionTool.name, { ...askUserQuestionTool, externalEffect: 'none', location: 'server' });
  for (const tool of createLocalStepTools(options.daemon, options.deviceTools)) {
    if (catalog.has(tool.name)) throw new Error(`Device tool name is already taken: ${tool.name}`);
    catalog.set(tool.name, tool);
  }

  function openFileOperation(_toolName: string, input: Record<string, unknown>, context?: ToolExecutionContext): Promise<ToolFileAccess> {
    if (context?.conversationId && context.conversationId !== options.conversationId) throw new Error('Conversation is outside this execution');
    const signal = context?.abortSignal ? AbortSignal.any([options.signal, context.abortSignal]) : options.signal;
    const files = createEnvFileAccess(options.env, input, signal);
    const dispose = files.dispose;
    files.dispose = async () => { owned.delete(files); await dispose(); };
    owned.add(files);
    return Promise.resolve(files);
  }

  function gate(name: string, input: Record<string, unknown>): Gate {
    if (name !== runCommandTool.name) return { decision: 'allow' };
    const command = typeof input.command === 'string' ? input.command : '';
    if (input.background !== undefined && input.background !== false) {
      return { decision: 'deny', reason: 'Error: background commands are not available in the task environment' };
    }
    const analysis = analyzeCommand(command);
    const t = getI18n();
    if (analysis.level === 'block') return { decision: 'deny', reason: `Error: ${t.commandConfirm.blocked}: ${analysis.reason}` };
    // The task environment is the isolation boundary: no command writes outside it.
    const decision = strategy.decideCommand({ command, level: analysis.level, reason: analysis.reason }, analysis.readOnly, 'inside');
    // The reviewer of the smart mode calls a model through the desktop settings store; a worker asks the person instead.
    if (decision === 'allow') return { decision: 'allow' };
    return { decision: 'confirm', detail: { toolName: name, command, level: analysis.level, reason: analysis.reason } };
  }

  async function execute(tool: ToolDefinition, input: Record<string, unknown>, context: ToolExecutionContext | undefined): Promise<ToolResult> {
    const signal = context?.abortSignal ? AbortSignal.any([options.signal, context.abortSignal]) : options.signal;
    const base: ToolExecutionContext = {
      ...context, conversationId: options.conversationId, workspacePath: ENV_WORKSPACE, abortSignal: signal,
    };
    if (!FILE_TOOLS.some(fileTool => fileTool.name === tool.name)) return tool.execute(input, base);
    const target = typeof input.path === 'string' && input.path ? path.posix.resolve(ENV_WORKSPACE, input.path) : ENV_WORKSPACE;
    const resolved = { ...input, path: target };
    const files = await openFileOperation(tool.name, resolved, base);
    try {
      return await tool.execute(resolved, { ...base, files });
    } finally {
      await files.dispose();
    }
  }

  const invoker: ToolInvoker = {
    failureMode: 'terminate',
    getAllTools: () => [...catalog.values()].map(tool => ({
      ...tool,
      execute: (input: Record<string, unknown>, context?: ToolExecutionContext) => invoker.executeAnyTool(tool.name, input, undefined, undefined, context),
    })),
    async executeAnyTool(name, input, _confirm, _filePermission, context) {
      options.signal.throwIfAborted();
      const tool = catalog.get(name);
      if (!tool) return `Error: Unknown tool "${name}"`;
      const toolUseId = context?.toolCallId;
      if (!toolUseId) throw new Error(`Tool call identity is required: ${name}`);
      const decided = gate(name, input);
      if (decided.decision === 'deny') return decided.reason;
      if (decided.decision === 'confirm') {
        const approval = await decideApproval(options.daemon, toolUseId, decided.detail);
        if (approval.decision === 'deny') {
          const cancelled = getI18n().commandConfirm.userCancelled;
          return approval.reason ? `${cancelled}: ${approval.reason}` : cancelled;
        }
      }
      if (tool.externalEffect === 'always') {
        return runExternalOperation(options.daemon, { toolUseId, toolName: name, input }, () => execute(tool, input, context));
      }
      return execute(tool, input, context);
    },
    toolResultToString,
  };
  return { invoker, openFileOperation, owns: (files: ToolFileAccess) => owned.has(files) };
}
