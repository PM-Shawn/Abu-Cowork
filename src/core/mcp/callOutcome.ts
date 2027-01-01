import { SseError } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';

function isHttpClientError(code: unknown): boolean {
  return typeof code === 'number' && code >= 400 && code < 500;
}

/** Transport and protocol failures: the connector refused (or the request was never sent) vs outcome unknown. */
export function connectorCallAnswered(error: unknown): boolean {
  if (error instanceof McpError) return error.code !== ErrorCode.ConnectionClosed && error.code !== ErrorCode.RequestTimeout;
  if (error instanceof StreamableHTTPError || error instanceof SseError) return isHttpClientError(error.code);
  if (error instanceof Error) {
    if (error.message === 'Not connected') return true;
    const match = /^Error POSTing to endpoint \(HTTP (\d{3})\):/u.exec(error.message);
    if (match) return isHttpClientError(Number(match[1]));
  }
  return false;
}
