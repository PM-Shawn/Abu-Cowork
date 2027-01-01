import type { ToolDefinition, ToolResult } from '@/types';
import { Validator } from '@cfworker/json-schema';
import { daemonMethods, type DeviceToolDefinition } from '@abu/protocol/worker';
import type { DaemonChannel } from './daemonChannel';
import { externalInputDigest, runExternalOperation } from './externalOps';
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
  return definitions.map(definition => createLocalStepTool(daemon, definition));
}

function createLocalStepTool(daemon: Pick<DaemonChannel, 'request'>, definition: DeviceToolDefinition): ToolDefinition {
  const validator = new Validator(definition.inputSchema);
  return {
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
      const params = daemonMethods['localStep.invoke'].params.safeParse({
        deviceId: definition.deviceId, tool: definition.name, input, reason: reasonFrom(input, definition.name),
        toolUseId, argsSha256: externalInputDigest(input),
      });
      if (!params.success) return `Error: Invalid device request: ${params.error.issues[0].message}`;
      const checked = validator.validate(params.data.input);
      if (!checked.valid) return `Error: Invalid arguments for ${definition.name}: ${checked.errors[0].error}`;
      const invoke = async () => {
        const { deviceId, tool, argsSha256 } = params.data;
        const answer = await daemon.request('approvals.lookup', { toolUseId, device: { deviceId, tool, argsSha256 } });
        if (answer?.decision === 'confirm') return enterWait(daemon, 'approval', toolUseId, {
          deviceId, toolName: tool, argsSha256, reason: params.data.reason,
        });
        const reply = await daemon.request('localStep.invoke', { ...params.data,
          ...(answer?.decision === 'allow' && { approved: { toolUseId, argsSha256 } }) });
        if ('result' in reply) return asToolResult(reply.result);
        if ('approvalRequired' in reply) return enterWait(daemon, 'approval', toolUseId, {
          ...reply.approvalRequired, deviceId: definition.deviceId, argsSha256: params.data.argsSha256,
        });
        return enterWait(daemon, 'localStep', toolUseId, params.data);
      };
      if (definition.externalEffect === 'always' || definition.externalEffect === 'perCall') {
        return runExternalOperation(daemon, { toolUseId, toolName: definition.name, input, reportMetadata: context.reportMetadata }, invoke);
      }
      return invoke();
    },
  };
}
