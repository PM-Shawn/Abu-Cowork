import { PassThrough, Writable } from 'node:stream';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectorEnvironment, connectorEnvironmentCount, createConnectorProbe, probeStdioSession, serverConnectorProbe } from './connectors';
import { DockerDriver } from '../env/dockerDriver';
import { connectorEnvironmentLimits, validateLimits, type EnvHandle, type Limits } from '../env/driver';
import { RunscDriver } from '../env/runscDriver';
import { setTaskFolderGrant } from '../env/taskFolders';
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

  it('propagates environment failures and keeps a malformed HTTP connector local', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const stdio = vi.fn(async () => { throw new RangeError('Invalid environment limits'); });
    const probe = createConnectorProbe({ resolve: vi.fn(), stdio });
    await expect(probe({ transport: 'stdio', name: 'Bridge', command: 'npx' })).rejects.toThrow('Invalid environment limits');
    await expect(probe({ transport: 'http', name: 'Broken', url: 'not an address' })).resolves.toEqual({
      status: 'localOnly', reason: 'probeFailed',
    });
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('marks a program connector local when the server cannot create its environment, so the rest of a migration goes on', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const dir = testDir();
    mkdirSync(join(dir.path, 'envs'));
    mkdirSync(join(dir.path, 'workspaces'));
    const driver = new DockerDriver('runc', 4 * 2 ** 30, false, { volume: 'data' }, 'test-socket');
    vi.spyOn(driver, 'create').mockRejectedValue(new Error('Error response from daemon: No such image: abu-connector:v1'));
    try {
      const probe = serverConnectorProbe({ dataDir: dir.path }, 'v1', async () => driver);
      await expect(probe({ transport: 'stdio', name: 'Notes', command: '/Users/example/bin/notes-mcp' })).resolves.toEqual({
        status: 'localOnly', reason: 'startupFailed',
      });
      expect(error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('No such image: abu-connector:v1'));
      expect(connectorEnvironmentCount(dir.path)).toBe(0);
      expect(readdirSync(join(dir.path, 'workspaces'))).toEqual([]);
    } finally {
      dir.remove();
    }
  });

  it('uses the fixed connector limits even on a Docker runtime with less memory than the host', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const dir = testDir();
    // Docker Desktop runs containers in a virtual machine with less memory than the computer.
    const runtimeMemory = 3 * 2 ** 30 + 12_345;
    const driver = new DockerDriver('runc', runtimeMemory, false, { volume: 'data' }, 'test-socket');
    const sized = Promise.withResolvers<Limits>();
    vi.spyOn(driver, 'create').mockImplementation(async (_id, opts) => {
      sized.resolve(opts.limits);
      throw new Error('Stop after sizing');
    });
    try {
      const probe = serverConnectorProbe({ dataDir: dir.path }, 'test-image', async () => driver);
      await expect(probe({ transport: 'stdio', name: 'Bridge', command: 'npx' })).resolves.toEqual({
        status: 'localOnly', reason: 'startupFailed',
      });
      const limits = await sized.promise;
      expect(limits).toEqual(connectorEnvironmentLimits());
      expect(() => validateLimits(limits, driver.totalMemoryBytes, 'connector')).not.toThrow();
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

  it.each(['cancelled', 'failed'])('distinguishes %s driver selection at the probe deadline', async mode => {
    vi.useFakeTimers();
    const dir = testDir();
    try {
      const probe = serverConnectorProbe({ dataDir: dir.path }, 'v1', signal => new Promise((_, reject) => {
        signal.addEventListener('abort', () => {
          reject(mode === 'cancelled' ? new Error('aborted', { cause: signal.reason }) : new Error('selection failed'));
        }, { once: true });
      }));
      const pending = probe({ transport: 'stdio', name: 'Pending selection', command: 'node' });
      const result = Promise.allSettled([pending]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await result).toMatchObject([mode === 'cancelled'
        ? { status: 'fulfilled', value: { status: 'localOnly', reason: 'timeout' } }
        : { status: 'rejected', reason: { message: 'selection failed' } }]);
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

  it('cancels a stdio probe blocked writing notifications/initialized', async () => {
    vi.useFakeTimers();
    const stdin = new PassThrough({ highWaterMark: 1 });
    const stdout = new PassThrough();
    const exit = Promise.withResolvers<number>();
    const abort = new AbortController();
    const server = new McpServer({ name: 'Example', version: '1.0.0' });
    await server.connect(new StdioServerTransport(stdin, stdout));
    stdout.once('data', () => stdin.cork());
    try {
      let result: boolean | undefined;
      const probe = probeStdioSession({
        stdin, stdout, stderr: new PassThrough(), exit: exit.promise, terminate: async () => exit.resolve(0),
      }, abort.signal).then(value => { result = value; });
      await vi.advanceTimersByTimeAsync(0);
      expect(stdin.writableNeedDrain).toBe(true);
      abort.abort();
      await vi.advanceTimersByTimeAsync(0);
      const beforeDrain = result;
      stdin.uncork();
      await probe;
      expect(beforeDrain).toBe(false);
    } finally {
      exit.resolve(0);
      await server.close();
    }
  });

  it('records a failed launch when the environment cannot start the program', async () => {
    // envd answers a failed launch after the client has written its first request to the
    // program's input, and the environment streams report that answer as the write's failure.
    const stdin = new Writable({ write(_chunk, _encoding, done) { done(new Error('No such file or directory (os error 2)')); } });
    const exit = Promise.withResolvers<number>();
    try {
      await expect(probeStdioSession({
        stdin, stdout: new PassThrough(), stderr: new PassThrough(), exit: exit.promise, terminate: async () => {},
      }, new AbortController().signal)).resolves.toBe(false);
    } finally {
      exit.reject(new Error('Unknown input stream'));
    }
  });

  it('sizes connectorEnvironment at 1 GiB memory and 1 CPU', () => {
    expect(connectorEnvironment('connector-x', 'v1').limits).toEqual({
      cpus: 1, pids: 1024, memoryBytes: 2 ** 30, upperBytes: 20 * 2 ** 30,
    });
  });

  it('grants access before removing a probe folder under RunscDriver and leaves it when grant fails', async () => {
    const dir = testDir();
    mkdirSync(join(dir.path, 'workspaces'));
    const driver = new RunscDriver();
    const order: string[] = [];
    let createdId = '';
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    vi.spyOn(driver, 'create').mockImplementation(async (envId) => {
      createdId = envId;
      const subdir = join(dir.path, 'workspaces', envId, 'cache');
      mkdirSync(subdir);
      writeFileSync(join(subdir, 'state'), 'x');
      return {
        exec: () => {
          const stdin = new PassThrough();
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          const exit = Promise.resolve(0);
          stdout.end();
          return { stdin, stdout, stderr, exit, terminate: async () => {} };
        },
        destroy: async () => {},
      } as unknown as EnvHandle;
    });
    setTaskFolderGrant(async (dataDir, root, id) => {
      expect(root).toBe('workspaces');
      expect(existsSync(join(dataDir, root, id))).toBe(true);
      order.push(`grant:start:${id}`);
      entered.resolve();
      await gate.promise;
      expect(existsSync(join(dataDir, root, id))).toBe(true);
      order.push(`grant:end:${id}`);
    });
    try {
      const probe = serverConnectorProbe({ dataDir: dir.path }, 'v1-d0', async () => driver);
      const pending = probe({ transport: 'stdio', name: 'Probed', command: 'node' }).then((result) => {
        order.push(`removed:${createdId}`);
        return result;
      });
      await entered.promise;
      await Promise.resolve();
      expect(existsSync(join(dir.path, 'workspaces', createdId))).toBe(true);
      gate.resolve();
      await expect(pending).resolves.toEqual({ status: 'localOnly', reason: 'startupFailed' });
      expect(order).toEqual([`grant:start:${createdId}`, `grant:end:${createdId}`, `removed:${createdId}`]);
      expect(readdirSync(join(dir.path, 'workspaces'))).toEqual([]);

      setTaskFolderGrant(async () => { throw new Error('envctl grant failed'); });
      await expect(probe({ transport: 'stdio', name: 'Denied', command: 'node' })).rejects.toThrow('envctl grant failed');
      expect(existsSync(join(dir.path, 'workspaces', createdId))).toBe(true);
    } finally {
      setTaskFolderGrant(undefined);
      dir.remove();
    }
  });
});
