import { STATUS_CODES } from 'node:http';
import { FETCH_BODY_BYTES } from '@abu/protocol/worker';
import { formatHttpFetchResponse, httpFetchTool } from '@/core/tools/definitions/webTools';
import type { ToolDefinition } from '@/types';
import type { DaemonChannel } from '../daemonChannel';

export function createEnvFetchTool(daemon: Pick<DaemonChannel, 'request'>): ToolDefinition {
  return {
    ...httpFetchTool, externalEffect: 'always', location: 'server',
    execute: async (input, context) => {
      const toolUseId = context?.toolCallId;
      if (!toolUseId) throw new Error('HTTP request requires a tool identity');
      if (typeof input.url !== 'string' || input.url.length > 2000 || !URL.canParse(input.url)) return 'Error: Invalid HTTP URL';
      const url = new URL(input.url);
      if (url.username || url.password || !['http:', 'https:'].includes(url.protocol)) return 'Error: Invalid HTTP destination';
      const method = typeof input.method === 'string' ? input.method.toUpperCase() : 'GET';
      if (!['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH'].includes(method)) return 'Error: Unsupported HTTP method';
      if (input.body !== undefined && (typeof input.body !== 'string' || Buffer.byteLength(input.body) > FETCH_BODY_BYTES)) {
        return 'Error: Invalid HTTP request body';
      }
      if (input.headers !== undefined && (typeof input.headers !== 'object' || !input.headers || Array.isArray(input.headers)
        || Object.values(input.headers).some(value => typeof value !== 'string'))) return 'Error: Invalid HTTP headers';
      const result = await daemon.request('env.fetch', { toolUseId, method, url: url.href, headers: (input.headers ?? {}) as Record<string, string>,
        ...(typeof input.body === 'string' && !['GET', 'HEAD'].includes(method) ? { body: Buffer.from(input.body).toString('base64') } : {}) });
      const body = Buffer.from(result.body, 'base64');
      const response = new Response(body.length ? body : null, {
        headers: result.headers, status: result.status, statusText: STATUS_CODES[result.status] ?? '',
      });
      return formatHttpFetchResponse(response, result.finalUrl, typeof input.extract === 'string' ? input.extract : 'article', context);
    },
  };
}
