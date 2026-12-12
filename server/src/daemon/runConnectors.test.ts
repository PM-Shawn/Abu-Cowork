import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { SseError } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'vitest';
import type { EnvHandle, ExecSession } from '../env/driver';
import { EgressProxy } from '../env/egressProxy';
import { testDir, type TestDir } from '../testing/fixtures';
import {
  connectorCallAnswered, connectorSecrets, openRunConnectors, removeLeftoverConnectors, sanitizeConnectorResult,
  type ConnectorDriver,
} from './runConnectors';
import { LocalConnectorDriver } from './testing/localEnvDriver';

describe('removeLeftoverConnectors', () => {
  const dirs: TestDir[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) dir.remove(); });

  function setup() {
    const dir = testDir();
    dirs.push(dir);
    const dataDir = join(dir.path, 'data');
    return { dataDir, driver: new LocalConnectorDriver(join(dir.path, 'connector-env')) };
  }

  it('deletes every connector environment and connector folder, logs each environment and leaves task folders', async () => {
    const { dataDir, driver } = setup();
    for (const id of ['connector-one', 'connector-two']) {
      await driver.create(id);
      mkdirSync(join(dataDir, 'workspaces', id), { recursive: true });
    }
    // A folder whose environment was never created, and the folders of tasks.
    for (const name of ['connector-three', 'task', 'connectors']) mkdirSync(join(dataDir, 'workspaces', name), { recursive: true });
    const task = await driver.create('task');
    const lines: string[] = [];

    await removeLeftoverConnectors(dataDir, async () => driver, line => lines.push(line));

    expect([...driver.environments.keys()]).toEqual(['task']);
    expect(readdirSync(join(dataDir, 'workspaces')).sort()).toEqual(['connectors', 'task']);
    expect(lines).toEqual([
      '[connectors] removed connector environment connector-one, left by an earlier daemon',
      '[connectors] removed connector environment connector-two, left by an earlier daemon',
    ]);
    await task.destroy();
  });

  it('starts over a data directory without connector folders', async () => {
    const { dataDir, driver } = setup();
    const lines: string[] = [];
    await removeLeftoverConnectors(dataDir, async () => driver, line => lines.push(line));
    expect(lines).toEqual([]);
    expect(existsSync(join(dataDir, 'workspaces'))).toBe(false);
  });

  it('fails when no driver answers, and removes nothing', async () => {
    const { dataDir, driver } = setup();
    await driver.create('connector-one');
    mkdirSync(join(dataDir, 'workspaces', 'connector-one'), { recursive: true });
    await expect(removeLeftoverConnectors(dataDir, async () => null, () => {})).rejects.toThrow('leftover connector environments remain');
    expect(driver.environments.has('connector-one')).toBe(true);
    expect(existsSync(join(dataDir, 'workspaces', 'connector-one'))).toBe(true);
    await driver.remove('connector-one');
  });

  it('stops at an environment it cannot delete, before its folder', async () => {
    const { dataDir, driver } = setup();
    await driver.create('connector-one');
    mkdirSync(join(dataDir, 'workspaces', 'connector-one'), { recursive: true });
    driver.remove = async () => { throw new Error('envctl refused'); };
    await expect(removeLeftoverConnectors(dataDir, async () => driver, () => {})).rejects.toThrow('envctl refused');
    expect(existsSync(join(dataDir, 'workspaces', 'connector-one'))).toBe(true);
  });
});

describe('connectorSecrets', () => {
  it('excludes ordinary short config values while recording sensitive names, auth schemes, passwords, long values and encodings', () => {
    const httpSecrets = connectorSecrets({
      transport: 'http',
      name: 'api',
      url: 'https://user:url-pass-1@api.example/v1/long-secret-path-segment-1234/mcp?mode=read&api_key=qkey%201&extra=01234567890123456789',
      headers: {
        Accept: 'application/json',
        Authorization: 'Bearer bearer-tok-1',
        'Proxy-Authorization': 'Basic dXNlcjpwYXNz',
        Cookie: 'sid=cookie-val',
        'X-Other': 'Token tok-val-2',
      },
    });
    expect(httpSecrets).not.toContain('application/json');
    expect(httpSecrets).not.toContain('read');
    expect(httpSecrets).not.toContain('v1');
    expect(httpSecrets).not.toContain('mcp');
    expect(httpSecrets).not.toContain('user');
    expect(httpSecrets).toEqual(expect.arrayContaining([
      'Bearer bearer-tok-1',
      'bearer-tok-1',
      Buffer.from('bearer-tok-1', 'utf8').toString('base64'),
      encodeURIComponent('Bearer bearer-tok-1'),
      'Basic dXNlcjpwYXNz',
      'dXNlcjpwYXNz',
      'sid=cookie-val',
      encodeURIComponent('sid=cookie-val'),
      'Token tok-val-2',
      'tok-val-2',
      'url-pass-1',
      'long-secret-path-segment-1234',
      'qkey 1',
      encodeURIComponent('qkey 1'),
      Buffer.from('qkey 1', 'utf8').toString('base64'),
      '01234567890123456789',
    ]));

    const stdioSecrets = connectorSecrets({
      transport: 'stdio',
      name: 'cli',
      command: 'node',
      args: ['server.js', '--mode', 'production', '--api-key', 'arg-key-1', '--secret-token=eq-tok-2', '0123456789abcdefghij'],
      env: { NODE_ENV: 'production', LOG_LEVEL: 'ERROR', MY_PWD: 'pwd-val', LONG_CFG: 'zyxwvutsrqponmlkjihg' },
    });
    expect(stdioSecrets).not.toContain('production');
    expect(stdioSecrets).not.toContain('ERROR');
    expect(stdioSecrets).not.toContain('server.js');
    expect(stdioSecrets).toEqual(expect.arrayContaining([
      'arg-key-1',
      Buffer.from('arg-key-1', 'utf8').toString('base64'),
      'eq-tok-2',
      '0123456789abcdefghij',
      'pwd-val',
      'zyxwvutsrqponmlkjihg',
    ]));
  });
});

describe('sanitizeConnectorResult', () => {
  it('re-encodes valid images, replaces unsupported or empty images, and never redacts image data', () => {
    const redact = (value: string) => value.replaceAll('aGVsbG8=', '[REDACTED]').replaceAll('secret', '[REDACTED]');
    const valid = sanitizeConnectorResult({
      content: [
        { type: 'text', text: 'saw secret here' },
        { type: 'image', mimeType: 'image/png', data: 'aGVs\nbG8' },
        { type: 'image', mimeType: 'image/webp', data: 'AQID' },
      ],
    }, redact);
    expect(valid).toEqual([
      { type: 'text', text: 'saw [REDACTED] here' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
      { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: 'AQID' } },
    ]);

    expect(sanitizeConnectorResult({ content: [{ type: 'image', mimeType: '', data: 'aGVsbG8=' }] }, redact))
      .toMatch(/unsupported image/iu);
    expect(sanitizeConnectorResult({ content: [{ type: 'image', mimeType: 'image/svg+xml', data: 'aGVsbG8=' }] }, redact))
      .toMatch(/unsupported image/iu);
    expect(sanitizeConnectorResult({ content: [{ type: 'image', mimeType: 'image/png', data: '!!!' }] }, redact))
      .toMatch(/unsupported image/iu);
    expect(sanitizeConnectorResult({ content: [{ type: 'image', mimeType: 'image/png', data: '' }] }, redact))
      .toMatch(/unsupported image/iu);
  });
});

describe('connectorCallAnswered', () => {
  it('treats 4xx and protocol errors as answered, and 5xx, -1 and disconnects as unknown', () => {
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
    expect(connectorCallAnswered(new TypeError('fetch failed'))).toBe(false);
  });
});

describe('openRunConnectors environment lifecycle', () => {
  const dirs: TestDir[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) dir.remove(); });

  function disconnectedDriver(dataDir: string, destroyError?: Error): { driver: ConnectorDriver; destroyed: string[]; terminated: number } {
    const destroyed: string[] = [];
    const state = { terminated: 0 };
    const driver: ConnectorDriver = {
      async withProbeDirectories(_dir, _envId, run) { return run(); },
      probeDirectories: () => [join(dataDir, 'workspaces')],
      listEnvironments: async () => [],
      remove: async () => {},
      async create(envId): Promise<EnvHandle> {
        return {
          exec(): ExecSession {
            const stdin = new PassThrough();
            const stdout = new PassThrough();
            const stderr = new PassThrough();
            const exit = Promise.reject(new Error('Environment disconnected'));
            return {
              stdin, stdout, stderr, exit,
              terminate: async () => {
                state.terminated += 1;
                throw new Error('Environment disconnected');
              },
            };
          },
          file: {} as EnvHandle['file'],
          cdp: () => { throw new Error('unused'); },
          pause: async () => {},
          resume: async () => {},
          reclaim: async () => {},
          memoryCurrent: async () => 0,
          destroy: async () => {
            destroyed.push(envId);
            if (destroyError) throw destroyError;
          },
        };
      },
    };
    return {
      driver,
      destroyed,
      get terminated() { return state.terminated; },
    };
  }

  it('deletes the connector environment without calling terminate when the environment disconnects', async () => {
    const dir = testDir();
    dirs.push(dir);
    const stub = disconnectedDriver(dir.path);
    const logs: string[] = [];
    const connectors = await openRunConnectors({
      connectors: [{ id: 'c1', connector: { transport: 'stdio', name: 's1', command: 'node' } }],
      taken: new Set(),
      egress: () => new EgressProxy('t1'),
      dataDir: dir.path,
      imageVersion: 'v1',
      select: async () => stub.driver,
      log: line => logs.push(line),
    });
    await connectors.close();
    expect(stub.terminated).toBe(0);
    expect(stub.destroyed).toHaveLength(1);
    expect(logs).toHaveLength(1);
  });

  it('rethrows when destroying a connector environment fails', async () => {
    const dir = testDir();
    dirs.push(dir);
    const stub = disconnectedDriver(dir.path, new Error('destroy failed'));
    await expect(openRunConnectors({
      connectors: [{ id: 'c1', connector: { transport: 'stdio', name: 's1', command: 'node' } }],
      taken: new Set(),
      egress: () => new EgressProxy('t1'),
      dataDir: dir.path,
      imageVersion: 'v1',
      select: async () => stub.driver,
      log: () => {},
    })).rejects.toThrow('destroy failed');
    expect(stub.destroyed).toHaveLength(1);
  });
});
