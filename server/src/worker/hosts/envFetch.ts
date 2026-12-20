import { STATUS_CODES } from 'node:http';
import { z } from 'zod';
import { daemonMethods, FETCH_BODY_BYTES } from '@abu/protocol/worker';
import { formatHttpFetchResponse, httpFetchTool } from '@/core/tools/definitions/webTools';
import type { ToolDefinition } from '@/types';
import type { DaemonChannel } from '../daemonChannel';
import { runExternalOperation } from '../externalOps';
import { boundFetchBody } from './outputBounds';

const fetchInput = z.strictObject({
  url: z.string(),
  method: z.string().toUpperCase().pipe(z.enum(['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH'])).default('GET'),
  headers: z.record(z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u), z.string().regex(/^[\t\x20-\x7e\x80-\xff]*$/u)).default({}),
  body: z.string().optional(),
  extract: z.enum(['article', 'raw']).default('article'),
});

export function createEnvFetchTool(daemon: Pick<DaemonChannel, 'request'>): ToolDefinition {
  return {
    ...httpFetchTool, externalEffect: 'always', location: 'server',
    execute: async (input, context) => {
      const toolUseId = context?.toolCallId;
      if (!toolUseId) throw new Error('HTTP request requires a tool identity');
      const parsed = fetchInput.safeParse(input);
      if (!parsed.success) return `Error: Invalid HTTP arguments: ${parsed.error.issues[0].message}`;
      const { method, headers, body, extract } = parsed.data;
      if (!URL.canParse(parsed.data.url)) return 'Error: Invalid HTTP URL';
      const url = new URL(parsed.data.url);
      if (url.username || url.password || !['http:', 'https:'].includes(url.protocol)) return 'Error: Invalid HTTP destination';
      if (body !== undefined && (Buffer.byteLength(body) > FETCH_BODY_BYTES || method === 'GET' || method === 'HEAD')) {
        return 'Error: Invalid HTTP request body';
      }
      const request = daemonMethods['env.fetch'].params.safeParse({ toolUseId, method, headers, url: url.href,
        ...(body === undefined ? {} : { body: Buffer.from(body).toString('base64') }) });
      if (!request.success) return `Error: Invalid HTTP request: ${request.error.issues[0].message}`;
      return runExternalOperation(daemon, { toolUseId, toolName: httpFetchTool.name, input, reportMetadata: context.reportMetadata }, async () => {
        const result = await daemon.request('env.fetch', request.data);
        return formatHttpFetchResponse({
          status: result.status, statusText: STATUS_CODES[result.status] ?? '', headers: new Headers(result.headers),
          truncated: result.truncated, text: async () => new TextDecoder().decode(Buffer.from(result.body, 'base64')),
        }, result.finalUrl, extract, context, boundFetchBody);
      });
    },
  };
}
