import { PassThrough } from 'node:stream';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createConnectorProbe, probeStdioSession } from './connectors';

describe('connector placement', () => {
  afterEach(() => vi.useRealTimers());

  it.each(['http://localhost:8080/mcp', 'http://192.168.1.20/mcp'])('classifies %s as local without starting it', async url => {
    const exec = vi.fn();
    const probe = createConnectorProbe({ resolve: vi.fn(), stdio: exec });
    await expect(probe({ transport: 'http', name: 'Local', url })).resolves.toEqual({
      status: 'localOnly', reason: 'privateAddress',
    });
    expect(exec).not.toHaveBeenCalled();
  });

  it('accepts a public address and probes an npx package successfully', async () => {
    const stdio = vi.fn(async () => true);
    const probe = createConnectorProbe({ resolve: async () => ['93.184.216.34'], stdio });
    await expect(probe({ transport: 'http', name: 'Public', url: 'https://example.com/mcp' })).resolves.toEqual({ status: 'ready' });
    const connector = { transport: 'stdio' as const, name: 'Package', command: 'npx', args: ['-y', '@example/server'] };
    await expect(probe(connector)).resolves.toEqual({ status: 'ready' });
    expect(stdio).toHaveBeenCalledWith(connector, expect.any(AbortSignal));
  });

  it('tries a desktop absolute path and records a failed launch without leaking arguments', async () => {
    const stdio = vi.fn(async () => false);
    const probe = createConnectorProbe({ resolve: vi.fn(), stdio });
    const connector = { transport: 'stdio' as const, name: 'Desktop', command: '/Users/example/mcp' };
    await expect(probe(connector)).resolves.toEqual({ status: 'localOnly', reason: 'startupFailed' });
    expect(stdio).toHaveBeenCalledOnce();
  });

  it('cancels a connector probe after sixty seconds and records the timeout reason', async () => {
    vi.useFakeTimers();
    const stdio = vi.fn((_connector, signal: AbortSignal) => new Promise<boolean>(resolve => {
      signal.addEventListener('abort', () => resolve(false), { once: true });
    }));
    const probe = createConnectorProbe({ resolve: vi.fn(), stdio });
    const pending = probe({ transport: 'stdio', name: 'Slow', command: 'npx' });
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(pending).resolves.toEqual({ status: 'localOnly', reason: 'timeout' });
    expect(stdio.mock.calls[0][1].aborted).toBe(true);
  });

  it('returns at the deadline even when environment creation has not settled', async () => {
    vi.useFakeTimers();
    const never = Promise.withResolvers<boolean>();
    const probe = createConnectorProbe({ resolve: vi.fn(), stdio: () => never.promise });
    const pending = probe({ transport: 'stdio', name: 'Pending environment', command: 'npx' });
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(pending).resolves.toEqual({ status: 'localOnly', reason: 'timeout' });
  });

  it('initializes the MCP session and performs tools/list over the environment streams', async () => {
    vi.useFakeTimers();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const processExit = Promise.withResolvers<number>();
    const server = new McpServer({ name: 'Example', version: '1.0.0' });
    server.registerTool('read', { title: 'Read' }, async () => ({ content: [{ type: 'text', text: 'Example' }] }));
    const transport = new StdioServerTransport(stdin, stdout);
    const sent = vi.spyOn(transport, 'send');
    await server.connect(transport);
    try {
      const result = await probeStdioSession({
        stdin, stdout, stderr, exit: processExit.promise, terminate: async () => processExit.resolve(0),
      }, new AbortController().signal);
      expect(result).toBe(true);
      expect(sent).toHaveBeenCalledWith(expect.objectContaining({
        result: expect.objectContaining({ tools: [expect.objectContaining({ name: 'read' })] }),
      }));
    } finally {
      processExit.resolve(0);
      await server.close();
    }
  });
});
