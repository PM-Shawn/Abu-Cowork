import { SseError } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it } from 'vitest';
import { connectorCallAnswered } from './callOutcome';

describe('connectorCallAnswered', () => {
  it('treats 4xx, protocol errors and Not connected as answered, and 5xx, -1 and disconnects as unknown', () => {
    expect(connectorCallAnswered(new StreamableHTTPError(400, 'bad request'))).toBe(true);
    expect(connectorCallAnswered(new StreamableHTTPError(403, 'forbidden'))).toBe(true);
    expect(connectorCallAnswered(new StreamableHTTPError(422, 'unprocessable'))).toBe(true);
    expect(connectorCallAnswered(new StreamableHTTPError(500, 'internal'))).toBe(false);
    expect(connectorCallAnswered(new StreamableHTTPError(504, 'timeout'))).toBe(false);
    expect(connectorCallAnswered(new StreamableHTTPError(-1, 'Unexpected content type: text/plain'))).toBe(false);
    expect(connectorCallAnswered(new SseError(403, 'forbidden', {} as never))).toBe(true);
    expect(connectorCallAnswered(new SseError(502, 'bad gateway', {} as never))).toBe(false);
    expect(connectorCallAnswered(new McpError(ErrorCode.InvalidParams, 'bad'))).toBe(true);
    expect(connectorCallAnswered(new McpError(ErrorCode.ConnectionClosed, 'closed'))).toBe(false);
    expect(connectorCallAnswered(new McpError(ErrorCode.RequestTimeout, 'timeout'))).toBe(false);
    expect(connectorCallAnswered(new Error('Not connected'))).toBe(true);
    expect(connectorCallAnswered(new TypeError('fetch failed'))).toBe(false);
  });
});
