import { createCreateTodoTool } from '@/core/tools/definitions/createTodo';
import { createLogTaskCompletionTool } from '@/core/tools/definitions/memoryToolSpecs';
import type { ToolDefinition, ToolExecutionContext } from '@/types';
import type { DaemonChannel } from '../daemonChannel';

function callId(context: ToolExecutionContext | undefined): string {
  if (!context?.toolCallId) throw new Error('A tool that keeps a record requires a tool call identity');
  return context.toolCallId;
}

/** The tools whose record the server keeps: a to-do for the person's inbox and the log of finished tasks. */
export function createWorkerRecordTools(daemon: Pick<DaemonChannel, 'request'>): ToolDefinition[] {
  return [
    createCreateTodoTool(async (draft, context) => {
      await daemon.request('todos.propose', { toolUseId: callId(context), ...draft });
    }),
    createLogTaskCompletionTool(async ({ summary, category, toolsUsed, skillUsed, agentUsed, success }, context) => {
      await daemon.request('taskLog.append', { toolUseId: callId(context), summary, category, toolsUsed, skillUsed, agentUsed, success });
    }),
  ].map(tool => ({ ...tool, location: 'server' as const, externalEffect: 'none' as const }));
}
