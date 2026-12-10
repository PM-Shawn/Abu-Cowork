import type { ToolDefinition, ToolResult } from '@/types';
import type { DeviceToolDefinition } from '@abu/protocol/worker';
import type { DaemonChannel } from './daemonChannel';
import { enterWait } from './waits';

function reasonFrom(input: Record<string, unknown>, tool: string): string {
  return typeof input.reason === 'string' && input.reason ? input.reason : `Run ${tool} on the computer`;
}

function asToolResult(value: unknown): ToolResult {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value as ToolResult;
  return JSON.stringify(value);
}

/**
 * Tools that run on the person's computer. A call goes to that computer
 * through the daemon; when the computer cannot take it now, the run waits.
 */
export function createLocalStepTools(daemon: Pick<DaemonChannel, 'request'>, definitions: readonly DeviceToolDefinition[]): ToolDefinition[] {
  return definitions.map(definition => ({
    name: definition.name,
    description: definition.description,
    inputSchema: definition.inputSchema as unknown as ToolDefinition['inputSchema'],
    location: 'device',
    deviceId: definition.deviceId,
    externalEffect: definition.externalEffect ?? 'none',
    isConcurrencySafe: false,
    async execute(input, context) {
      const toolUseId = context?.toolCallId;
      if (!toolUseId) throw new Error(`${definition.name} requires its tool call identity`);
      const reason = reasonFrom(input, definition.name);
      const reply = await daemon.request('localStep.invoke', {
        deviceId: definition.deviceId, tool: definition.name, input: input as never, reason,
      });
      if ('result' in reply) return asToolResult(reply.result);
      return enterWait(daemon, 'localStep', toolUseId, { deviceId: definition.deviceId, tool: definition.name, input: input as never, reason });
    },
  }));
}
