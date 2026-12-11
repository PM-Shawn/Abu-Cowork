import { PassThrough } from 'node:stream';
import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createConnectorProbe, probeStdioSession, serverConnectorProbe } from './connectors';
import { DockerDriver } from '../env/dockerDriver';
import { environmentLimits, validateLimits, type EnvHandle, type Limits } from '../env/driver';
import { testDir } from '../testing/fixtures';

describe('connector placement', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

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
    expect(stdio).toHaveBeenCalledWith(connector, expect.any(AbortSignal), expect.any(Function));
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

  it('marks a connector local when its probe fails for any reason, so the rest of a migration goes on', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const stdio = vi.fn(async () => { throw new RangeError('Invalid environment limits'); });
    const probe = createConnectorProbe({ resolve: vi.fn(), stdio });
    await expect(probe({ transport: 'stdio', name: 'Bridge', command: 'npx' })).resolves.toEqual({
      status: 'localOnly', reason: 'probeFailed',
    });
    await expect(probe({ transport: 'http', name: 'Broken', url: 'not an address' })).resolves.toEqual({
      status: 'localOnly', reason: 'probeFailed',
    });
    expect(error).toHaveBeenCalledTimes(2);
  });

  it('sizes the probe environment against the memory the Docker runtime has, which can be less than the host has', async () => {
    const dir = testDir();
    // Docker Desktop runs containers in a virtual machine with less memory than the computer.
    const runtimeMemory = 3 * 2 ** 30 + 12_345;
    const driver = new DockerDriver('runc', runtimeMemory, false, { volume: 'data' }, 'test-socket');
    const sized = Promise.withResolvers<Limits>();
    vi.spyOn(driver, 'create').mockImplementation(async (_id, opts) => {
      sized.resolve(opts.limits);
      throw new Error('Stop after sizing');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const probe = serverConnectorProbe({ dataDir: dir.path }, 'test-image', async () => driver);
      await probe({ transport: 'stdio', name: 'Bridge', command: 'npx' });
      const limits = await sized.promise;
      expect(limits).toEqual(environmentLimits(runtimeMemory));
      expect(() => validateLimits(limits, driver.totalMemoryBytes)).not.toThrow();
    } finally {
      dir.remove();
    }
  });

  it('waits for a late environment and its destruction before reporting the timeout', async () => {
    vi.useFakeTimers();
    const dir = testDir();
    mkdirSync(join(dir.path, 'envs'));
    mkdirSync(join(dir.path, 'workspaces'));
    const driver = new DockerDriver('runc', 4 * 2 ** 30, false, { volume: 'data' }, 'test-socket');
    const started = Promise.withResolvers<void>();
    const created = Promise.withResolvers<EnvHandle>();
    const destroyed = Promise.withResolvers<void>();
    const destroy = vi.fn(() => destroyed.promise);
    vi.spyOn(driver, 'create').mockImplementation(() => { started.resolve(); return created.promise; });
    try {
      const probe = serverConnectorProbe({ dataDir: dir.path }, 'v1-d0', async () => driver);
      let settled = false;
      const pending = probe({ transport: 'stdio', name: 'Pending environment', command: 'npx' });
      void pending.then(() => { settled = true; });
      await started.promise;
      // The connector starts in the connector image of the daemon's environment image version.
      expect(vi.mocked(driver.create).mock.calls[0][1]).toMatchObject({ imageVersion: 'v1-d0', imageKind: 'connector' });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(settled).toBe(false);
      created.resolve({ destroy } as unknown as EnvHandle);
      await vi.advanceTimersByTimeAsync(0);
      expect(destroy).toHaveBeenCalledOnce();
      expect(settled).toBe(false);
      destroyed.resolve();
      await expect(pending).resolves.toEqual({ status: 'localOnly', reason: 'timeout' });
      expect(readdirSync(join(dir.path, 'workspaces'))).toEqual([]);
      expect(readdirSync(join(dir.path, 'envs'))).toEqual([]);
    } finally {
      dir.remove();
    }
  });

  it('runs no stdio connector on a daemon started without task environments', async () => {
    const select = vi.fn();
    const probe = serverConnectorProbe({ dataDir: '/var/lib/abu' }, undefined, select);
    await expect(probe({ transport: 'stdio', name: 'Local tool', command: 'npx' })).resolves.toEqual({
      status: 'localOnly', reason: 'startupFailed',
    });
    expect(select).not.toHaveBeenCalled();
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
