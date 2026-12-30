import type { ToolDefinition, ToolResult } from '@/types';
import { WORKER_ERROR_CODES, type ServerToolDefinition } from '@abu/protocol/worker';
import { isDaemonError, type DaemonChannel, type DaemonParams } from './daemonChannel';
import { runExternalOperation } from './externalOps';

/**
 * Tools of the connectors brought to the server. The daemon holds the connections and
 * their credentials; a call goes to it with the arguments and comes back with the result.
 * A call that may change outside data is recorded as an external operation first.
 */
export function createConnectorTools(daemon: Pick<DaemonChannel, 'request'>, definitions: readonly ServerToolDefinition[]): ToolDefinition[] {
  return definitions.map(definition => ({
    name: definition.name,
    description: definition.description,
    inputSchema: definition.inputSchema as unknown as ToolDefinition['inputSchema'],
    location: 'server',
    externalEffect: definition.externalEffect,
    isConcurrencySafe: false,
    async execute(input, context): Promise<ToolResult> {
      const toolUseId = context?.toolCallId;
      if (!toolUseId) throw new Error(`${definition.name} requires its tool call identity`);
      const call = () => daemon.request('connector.call', { toolUseId, name: definition.name, input: input as DaemonParams<'connector.call'>['input'] });
      if (definition.externalEffect === 'always') {
        return runExternalOperation(daemon, { toolUseId, toolName: definition.name, input, reportMetadata: context.reportMetadata }, call);
      }
      return call().then(undefined, (error: unknown) => {
        if (isDaemonError(error, WORKER_ERROR_CODES.requestDenied) && error instanceof Error) return `Error: ${error.message}`;
        throw error;
      });
    },
  }));
}
