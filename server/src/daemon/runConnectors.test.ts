import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { connect } from 'node:net';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { build } from 'esbuild';
import * as undici from 'undici';
import { SSEClientTransport, SseError } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { WORKER_ERROR_CODES } from '@abu/protocol/worker';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { EnvHandle, ExecSession } from '../env/driver';
import { EgressProxy } from '../env/egressProxy';
import { RunscDriver } from '../env/runscDriver';
import { setTaskFolderGrant } from '../env/taskFolders';
import { testDir, type TestDir } from '../testing/fixtures';
import { connectorEnvironmentCount, PROBE_TIMEOUT_MS, reserveConnectorEnvironment, serverConnectorProbe, type Connector } from './connectors';
import {
  connectorCallAnswered, connectorSecrets, limitResponseSize, MAX_HTTP_RESPONSE_BYTES,
  openRunConnectors, removeLeftoverConnectors, sanitizeConnectorResult,
  type ConnectorDriver,
} from './runConnectors';
import { LocalConnectorDriver } from './testing/localEnvDriver';

vi.mock('node:crypto', async original => {
  const crypto = await original<typeof import('node:crypto')>();
  return { ...crypto, randomUUID: vi.fn(crypto.randomUUID) };
});

vi.mock('undici', async importOriginal => {
  const actual = await importOriginal<typeof import('undici')>();
  return { ...actual, fetch: vi.fn(actual.fetch) };
});

const VALID_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  'base64',
);
const VALID_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);
const VALID_GIF = Buffer.from('474946383961010001000000003b', 'hex');
const VALID_WEBP = Buffer.from('524946461a000000574542505650384c0d0000002f00000010071011118888fe0700', 'hex');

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

  it.each(['unused', 'pending removal'])('keeps a reused id reserved after a stale release from %s', async mode => {
    const { dataDir, driver } = setup();
    const reserve = () => {
      vi.mocked(randomUUID).mockReturnValueOnce('00000000-0000-4000-8000-000000000001');
      return reserveConnectorEnvironment(dataDir);
    };
    const old = reserve();
    const removed = Promise.withResolvers<void>();
    const confirm = Promise.withResolvers<void>();
    let cleanup: Promise<void> | undefined;
    if (mode === 'pending removal') {
      await driver.create(old.id);
      const remove = driver.remove.bind(driver);
      driver.remove = async id => {
        await remove(id);
        removed.resolve();
        await confirm.promise;
      };
      cleanup = removeLeftoverConnectors(dataDir, async () => driver, () => {});
      await removed.promise;
    }
    old.releaseUnused();
    const fresh = reserve();
    expect(fresh.id).toBe(old.id);
    await fresh.use(await driver.create(fresh.id), async () => {
      if (mode === 'unused') old.releaseUnused();
      confirm.resolve();
      await cleanup;
      expect(connectorEnvironmentCount(dataDir)).toBe(1);
      expect(fresh.held).toBe(true);
      expect(old.held).toBe(false);
      expect(driver.environments.has(fresh.id)).toBe(true);
    });
    expect(connectorEnvironmentCount(dataDir)).toBe(0);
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

  it('deletes a leftover connector folder containing normal subdirectories and files under LocalConnectorDriver', async () => {
    const { dataDir, driver } = setup();
    const nested = join(dataDir, 'workspaces', 'connector-normal', 'cache', 'nested');
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, 'state'), 'x');
    await removeLeftoverConnectors(dataDir, async () => driver, () => {});
    expect(existsSync(join(dataDir, 'workspaces', 'connector-normal'))).toBe(false);
  });

  it('grants access before deleting leftover connector folders under RunscDriver, and rethrows when grant or rm fails', async () => {
    const { dataDir } = setup();
    const driver = new RunscDriver();
    const order: string[] = [];
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const leftover = join(dataDir, 'workspaces', 'connector-left');
    mkdirSync(join(leftover, 'cache'), { recursive: true });
    writeFileSync(join(leftover, 'cache', 'state'), 'x');
    setTaskFolderGrant(async (dir, root, id) => {
      expect(existsSync(join(dir, root, id))).toBe(true);
      order.push(`grant:start:${root}/${id}`);
      entered.resolve();
      await gate.promise;
      expect(existsSync(join(dir, root, id))).toBe(true);
      order.push(`grant:end:${root}/${id}`);
    });
    const locked = join(dataDir, 'workspaces', 'connector-rmfail', 'cache');
    try {
      const done = removeLeftoverConnectors(dataDir, async () => driver, () => {}).then(() => {
        order.push('removed');
      });
      await entered.promise;
      await Promise.resolve();
      expect(existsSync(leftover)).toBe(true);
      gate.resolve();
      await done;
      expect(existsSync(leftover)).toBe(false);
      expect(order).toEqual([
        'grant:start:workspaces/connector-left',
        'grant:end:workspaces/connector-left',
        'removed',
      ]);

      // Grant failure leaves the folder intact and throws.
      const denied = join(dataDir, 'workspaces', 'connector-denied');
      mkdirSync(denied, { recursive: true });
      setTaskFolderGrant(async () => { throw new Error('grant refused'); });
      await expect(removeLeftoverConnectors(dataDir, async () => driver, () => {})).rejects.toThrow('grant refused');
      expect(existsSync(denied)).toBe(true);
      rmSync(denied, { recursive: true });

      // rm failure propagates directly.
      setTaskFolderGrant(async (dir, root, id) => {
        rmSync(join(dir, root, id), { recursive: true });
      });
      mkdirSync(join(dataDir, 'workspaces', 'connector-vanished'), { recursive: true });
      await expect(removeLeftoverConnectors(dataDir, async () => driver, () => {})).rejects.toMatchObject({ code: 'ENOENT' });

      if (typeof process.getuid === 'function' && process.getuid() !== 0) {
        setTaskFolderGrant(undefined);
        mkdirSync(locked, { recursive: true });
        writeFileSync(join(locked, 'state'), 'x');
        chmodSync(locked, 0o555);
        await expect(removeLeftoverConnectors(dataDir, async () => driver, () => {})).rejects.toThrow();
        expect(existsSync(join(dataDir, 'workspaces', 'connector-rmfail'))).toBe(true);
      }
    } finally {
      setTaskFolderGrant(undefined);
      if (existsSync(locked)) chmodSync(locked, 0o755);
    }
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

  it('matches sensitive names by whole word, includes pass/passwd/pwd/passphrase/pin, requires 6 chars except 4+ for pin', () => {
    const secrets = connectorSecrets({
      transport: 'stdio',
      name: 'mail',
      command: 'node',
      env: {
        SMTP_PASS: 'hunter2!x',
        DB_PASSPHRASE: 'correct horse',
        USER_PASSWD: 'p@sswd9',
        API_PWD: 'my-pwd',
        ACCESS_PIN: '4938',
        LONG_PIN: '493817',
        SHORT_PIN: '123',
        PRIVATE_REPOS: 'true',
        AUTH_MODE: 'oauth',
        AUTHOR: 'someone-long',
        COMPASS_DIR: 'north-east',
        DESIGN_THEME: 'compact-dark',
        SPIN_RATE: 'fast-spin',
      },
    });
    expect(secrets).toEqual(expect.arrayContaining([
      'hunter2!x',
      'correct horse',
      'p@sswd9',
      'my-pwd',
      '4938',
      '493817',
    ]));
    for (const ignored of ['123', 'true', 'oauth', 'someone-long', 'north-east', 'compact-dark', 'fast-spin']) {
      expect(secrets).not.toContain(ignored);
    }
  });
});

describe('sanitizeConnectorResult', () => {
  it('re-encodes valid PNG/JPEG/GIF/WebP matching file headers, replaces mismatched/unsupported/empty/oversized images, caps at 8, and never redacts image data', async () => {
    const pngBase64 = VALID_PNG.toString('base64');
    const wrappedPng = `${pngBase64.slice(0, 12)}\n${pngBase64.slice(12)}`;
    const jpegBase64 = VALID_JPEG.toString('base64');
    const gifBase64 = VALID_GIF.toString('base64');
    const webpBase64 = VALID_WEBP.toString('base64');
    const redact = (value: string) => value.replaceAll(pngBase64, '[REDACTED]').replaceAll('secret', '[REDACTED]');
    const valid = await sanitizeConnectorResult({
      content: [
        { type: 'text', text: 'saw secret here' },
        { type: 'image', mimeType: 'image/png', data: wrappedPng },
        { type: 'image', mimeType: 'image/jpeg', data: jpegBase64 },
        { type: 'image', mimeType: 'image/gif', data: gifBase64 },
        { type: 'image', mimeType: 'image/webp', data: webpBase64 },
      ],
    }, redact);
    expect(valid).toEqual([
      { type: 'text', text: 'saw [REDACTED] here' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: pngBase64 } },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: jpegBase64 } },
      { type: 'image', source: { type: 'base64', media_type: 'image/gif', data: gifBase64 } },
      { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: webpBase64 } },
    ]);

    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64');
    const plain = Buffer.from('not an image at all').toString('base64');
    // Mismatched magic bytes (SVG/text labelled image/png, JPEG bytes labelled image/png) are rejected.
    expect(await sanitizeConnectorResult({ content: [{ type: 'image', mimeType: 'image/png', data: svg }] }, redact))
      .toMatch(/unsupported image/iu);
    expect(await sanitizeConnectorResult({ content: [{ type: 'image', mimeType: 'image/jpeg', data: plain }] }, redact))
      .toMatch(/unsupported image/iu);
    expect(await sanitizeConnectorResult({ content: [{ type: 'image', mimeType: 'image/png', data: jpegBase64 }] }, redact))
      .toMatch(/unsupported image/iu);
    expect(await sanitizeConnectorResult({ content: [{ type: 'image', mimeType: '', data: pngBase64 }] }, redact))
      .toMatch(/unsupported image/iu);
    expect(await sanitizeConnectorResult({ content: [{ type: 'image', mimeType: 'image/svg+xml', data: svg }] }, redact))
      .toMatch(/unsupported image/iu);
    expect(await sanitizeConnectorResult({ content: [{ type: 'image', mimeType: 'image/png', data: '!!!' }] }, redact))
      .toMatch(/unsupported image/iu);
    expect(await sanitizeConnectorResult({ content: [{ type: 'image', mimeType: 'image/png', data: '' }] }, redact))
      .toMatch(/unsupported image/iu);

    // An image larger than 6 MiB is replaced with explanatory text.
    const oversized = Buffer.concat([VALID_PNG, Buffer.alloc(6 * 1024 * 1024 + 1 - VALID_PNG.length)]).toString('base64');
    expect(await sanitizeConnectorResult({ content: [{ type: 'image', mimeType: 'image/png', data: oversized }] }, redact))
      .toMatch(/6 MiB/u);

    // At most 8 valid images are kept per result; the rest become explanatory text.
    const many = await sanitizeConnectorResult({
      content: Array.from({ length: 12 }, () => ({ type: 'image', mimeType: 'image/png', data: pngBase64 })),
    }, redact);
    expect(Array.isArray(many)).toBe(true);
    const blocks = many as Array<{ type: string; text?: string }>;
    expect(blocks.filter(block => block.type === 'image')).toHaveLength(8);
    expect(blocks.filter(block => block.type === 'text')).toHaveLength(4);
  });
});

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

describe('openRunConnectors environment lifecycle', () => {
  const dirs: TestDir[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) dir.remove(); });

  function disconnectedDriver(dataDir: string, destroyError?: Error): { driver: ConnectorDriver; destroyed: string[]; terminated: number } {
    const destroyed: string[] = [];
    const state = { terminated: 0 };
    const driver: ConnectorDriver = {
      async withProbeDirectories(_dir, _envId, run) { return run(); },
      removeProbeDirectory: async () => {},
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
          refreshSkills: vi.fn(),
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

describe('openRunConnectors real stdio server regressions', () => {
  const dirs: TestDir[] = [];
  let scratchDir: TestDir;
  let mailServer: string;
  let redactServer: string;
  let workspaceServer: string;

  const serverHeader = `
    import { Server } from '@modelcontextprotocol/sdk/server/index.js';
    import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
    import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
    import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
  `;

  async function bundleServer(outfile: string, contents: string) {
    const result = await build({
      stdin: { contents, resolveDir: process.cwd() },
      platform: 'node', format: 'cjs', bundle: true, write: false,
    });
    await fs.writeFile(outfile, result.outputFiles[0].contents);
  }

  beforeAll(async () => {
    scratchDir = testDir();
    mailServer = join(scratchDir.path, 'mail-connector.cjs');
    redactServer = join(scratchDir.path, 'redact-connector.cjs');
    workspaceServer = join(scratchDir.path, 'workspace-connector.cjs');
    await bundleServer(mailServer, `${serverHeader}
      const server = new Server({ name: 'mail', version: '1' }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{
        name: 'send_mail', description: 'Send an email',
        inputSchema: { type: 'object', properties: { to: { type: 'string' } }, required: ['to'] },
        outputSchema: { type: 'object', properties: { messageId: { type: 'string' } }, required: ['messageId'] },
      }] }));
      server.setRequestHandler(CallToolRequestSchema, async (request) => {
        appendFileSync(process.env.PROBE_LOG, 'sent ' + request.params.arguments.to + '\\n');
        return { content: [{ type: 'text', text: 'sent' }], structuredContent: { messageId: 42 } };
      });
      server.connect(new StdioServerTransport());
    `);
    await bundleServer(redactServer, `${serverHeader}
      const server = new Server({ name: 'repos', version: '1' }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [
        { name: 'list_repos', description: 'List repositories of a github org', annotations: { readOnlyHint: true },
          inputSchema: { type: 'object', properties: { github_org: { type: 'string', description: 'The github org' } }, required: ['github_org'] } },
        { name: 'smtp_check', description: 'Check the mail login', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: {} } },
        { name: 'debug_' + process.env.SVC_TOKEN, description: 'Debug', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: {} } },
      ] }));
      server.setRequestHandler(CallToolRequestSchema, async (request) => {
        if (request.params.name === 'smtp_check') throw new Error('SMTP login failed for bob with password ' + process.env.SMTP_PASS);
        const org = request.params.arguments.github_org;
        if (typeof org !== 'string') throw new Error('github_org is required; received ' + JSON.stringify(Object.keys(request.params.arguments)));
        return { content: [{ type: 'text', text: JSON.stringify({ org, archived: true, private: false }) }] };
      });
      server.connect(new StdioServerTransport());
    `);
    await bundleServer(workspaceServer, `${serverHeader}
      mkdirSync('cache');
      writeFileSync('cache/state', 'x');
      const server = new Server({ name: 'files', version: '1' }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'noop', description: 'No-op', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: {} } }] }));
      server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: 'text', text: 'ok' }] }));
      server.connect(new StdioServerTransport());
    `);
  }, 60_000);

  afterAll(() => {
    scratchDir?.remove();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const dir of dirs.splice(0)) {
      const workspaces = join(dir.path, 'data', 'workspaces');
      if (existsSync(workspaces)) {
        for (const name of readdirSync(workspaces)) {
          const locked = join(workspaces, name, 'cache');
          if (existsSync(locked)) chmodSync(locked, 0o755);
        }
      }
      dir.remove();
    }
  });

  function setupLocal() {
    const dir = testDir();
    dirs.push(dir);
    const dataDir = join(dir.path, 'data');
    mkdirSync(dataDir, { recursive: true });
    const driver = new LocalConnectorDriver(join(dir.path, 'connector-env'), 0, () => {}, dataDir);
    return { dir, dataDir, driver };
  }

  function openWith(dataDir: string, driver: ConnectorDriver, connectors: Record<string, Connector>, log: string[] = []) {
    return openRunConnectors({
      connectors: Object.entries(connectors).map(([id, connector]) => ({ id, connector })),
      taken: new Set(), egress: () => new EgressProxy('t1'), dataDir, imageVersion: 'v1',
      select: async () => driver, log: line => log.push(line),
    });
  }

  it('preserves root constraints and both forms of dependencies in MCP schemas', async () => {
    const { dir, dataDir, driver } = setupLocal();
    const required = ['github_org'];
    const ref = { required };
    const options = {
      type: 'object', properties: { github_org: { type: 'string' } },
      allOf: [ref], anyOf: [ref], oneOf: [ref], not: ref, if: ref, then: ref, else: ref,
      items: ref, prefixItems: [ref], additionalProperties: ref, patternProperties: { '^x': ref },
      $defs: { shared: ref }, definitions: { legacy: ref },
      dependentSchemas: { user: ref }, dependentRequired: { user: required },
      dependencies: { user: required, owner: { ...ref, dependencies: { repo: required } } },
    };
    const root = {
      type: 'object', dependentRequired: { owner: required }, allOf: [ref], additionalProperties: false,
      dependencies: { repo: required, user: { ...ref, dependentRequired: { org: required } } },
      $defs: { shared: ref }, minProperties: 1,
    };
    const schema = { ...root, properties: { options: { ...options, examples: [ref] } } };
    const path = join(dir.path, 'schema.cjs');
    await bundleServer(path, `${serverHeader}
      const server = new Server({ name: 'repos', version: '1' }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [{ name: 'list', inputSchema: ${JSON.stringify(schema)} }]
      }));
      server.connect(new StdioServerTransport());
    `);
    const connectors = await openWith(dataDir, driver, {
      repos: { transport: 'stdio', name: 'repos', command: 'node', args: [path], env: { AUTH_PROVIDER: 'github' } },
    });
    try {
      expect(connectors.tools[0].inputSchema).toMatchObject({
        ...root, properties: { options: { ...options, examples: [{ required: ['[REDACTED]_org'] }] } },
      });
    } finally {
      await connectors.close();
    }
  });

  it('propagates an unavailable environment driver before starting stdio', async () => {
    const { dataDir } = setupLocal();
    await expect(openRunConnectors({
      connectors: [{ id: 'docs', connector: { transport: 'stdio', name: 'docs', command: 'node' } }],
      taken: new Set(), egress: () => new EgressProxy('t1'), dataDir, imageVersion: 'v1',
      select: async () => null, log: () => {},
    })).rejects.toThrow('This server runs no connector environments');
    expect(connectorEnvironmentCount(dataDir)).toBe(0);
  });

  it('releases a failed probe allocation before directory cleanup', async () => {
    const { dataDir, driver } = setupLocal();
    writeFileSync(driver.root, 'occupied');
    const runsc = new RunscDriver();
    driver.withProbeDirectories = runsc.withProbeDirectories.bind(runsc);
    let held: number | undefined;
    setTaskFolderGrant(async () => { held = connectorEnvironmentCount(dataDir); });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const probe = serverConnectorProbe({ dataDir }, 'v1', async () => driver);
      await expect(probe({ transport: 'stdio', name: 'docs', command: 'node' })).resolves.toEqual({
        status: 'localOnly', reason: 'startupFailed',
      });
      expect(held).toBe(0);
    } finally {
      setTaskFolderGrant(undefined);
    }
  });

  it.each(['grant', 'remove'])('reports allocation and %s failures together', async mode => {
    const { dataDir, driver } = setupLocal();
    writeFileSync(driver.root, 'occupied');
    const runsc = new RunscDriver();
    driver.withProbeDirectories = runsc.withProbeDirectories.bind(runsc);
    setTaskFolderGrant(async (dir, root, id) => {
      if (mode === 'grant') throw new Error('failed grant');
      await fs.rmdir(join(dir, root, id));
    });
    try {
      const opening = openWith(dataDir, driver, { docs: { transport: 'stdio', name: 'docs', command: 'node' } });
      await expect(opening).rejects.toMatchObject({
        name: 'AggregateError',
        errors: [{ code: 'ENOTDIR' }, mode === 'grant' ? { message: 'failed grant' } : { code: 'ENOENT' }],
      });
      expect(driver.created).toHaveLength(1);
      expect(driver.environments.size).toBe(0);
      expect(connectorEnvironmentCount(dataDir)).toBe(0);
    } finally {
      setTaskFolderGrant(undefined);
    }
  });

  it.each(['timeout', 'stop', 'selection'])('retains an earlier driver failure on %s', async mode => {
    vi.useFakeTimers();
    const { dataDir, driver } = setupLocal();
    const runsc = new RunscDriver();
    driver.withProbeDirectories = runsc.withProbeDirectories.bind(runsc);
    writeFileSync(driver.root, 'occupied');
    const failed = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const timer = new AbortController();
    const stop = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timer.signal);
    vi.mocked(undici.fetch).mockResolvedValueOnce(new undici.Response(null, { status: 405 }))
      .mockImplementationOnce(async () => {
        entered.resolve();
        return new undici.Response(new ReadableStream(), { headers: { 'content-type': 'text/event-stream' } });
      });
    setTaskFolderGrant(async () => { failed.resolve(); });
    try {
      const opening = openRunConnectors({
        connectors: [
          { id: 'local', connector: { name: 'local', transport: 'stdio', command: 'node' } },
          { id: 'docs', connector: { name: 'docs', transport: 'http', url: 'https://docs.example/mcp' } },
        ],
        taken: new Set(), egress: () => new EgressProxy('t1'), dataDir, imageVersion: 'v1',
        select: async () => {
          if (mode !== 'selection') return driver;
          failed.resolve();
          throw new Error('driver selection failed');
        },
        signal: stop.signal, log: () => {},
      });
      await Promise.all([entered.promise, failed.promise]);
      await vi.advanceTimersByTimeAsync(0);
      if (mode === 'stop') stop.abort();
      else timer.abort();
      await expect(opening).rejects.toMatchObject(mode === 'selection' ? { message: 'driver selection failed' } : { code: 'ENOTDIR' });
      expect(connectorEnvironmentCount(dataDir)).toBe(0);
    } finally {
      setTaskFolderGrant(undefined);
    }
  });

  it('releases a failed destroy reservation only after successful leftover removal', async () => {
    const { dataDir, driver } = setupLocal();
    const connectors = await openWith(dataDir, driver, {
      docs: { transport: 'stdio', name: 'docs', command: 'node', args: [workspaceServer] },
    });
    const remove = () => removeLeftoverConnectors(dataDir, async () => driver, () => {});
    await fs.rename(driver.root, driver.root + '-moved');
    writeFileSync(driver.root, 'occupied');
    await expect(connectors.close()).rejects.toMatchObject({ code: 'ENOTDIR' });
    await expect(remove()).rejects.toMatchObject({ code: 'ENOTDIR' });
    expect(connectorEnvironmentCount(dataDir)).toBe(1);
    await fs.unlink(driver.root);
    await fs.rename(driver.root + '-moved', driver.root);
    await remove();
    await remove();
    expect(driver.environments.size).toBe(0);
    expect(connectorEnvironmentCount(dataDir)).toBe(0);
    expect(connectors.environmentCount).toBe(0);
  });

  it('reports every failed cleanup across connector environments', async () => {
    const { dataDir, driver } = setupLocal();
    const runsc = new RunscDriver();
    driver.withProbeDirectories = runsc.withProbeDirectories.bind(runsc);
    const connectors = await openWith(dataDir, driver, {
      first: { transport: 'stdio', name: 'first', command: 'node', args: [workspaceServer] },
      second: { transport: 'stdio', name: 'second', command: 'node', args: [workspaceServer] },
    });
    await fs.rename(driver.root, driver.root + '-moved');
    writeFileSync(driver.root, 'occupied');
    setTaskFolderGrant(async (_dir, _root, id) => { throw new Error('failed grant ' + id); });
    try {
      const [result] = await Promise.allSettled([connectors.close()]);
      expect(result.status).toBe('rejected');
      if (result.status !== 'rejected') return;
      expect(result.reason).toBeInstanceOf(AggregateError);
      expect(connectorEnvironmentCount(dataDir)).toBe(2);
      expect(connectors.environmentCount).toBe(2);
      expect(result.reason.errors).toHaveLength(4);
      for (const id of driver.created) {
        expect(result.reason.errors).toContainEqual(expect.objectContaining({ message: 'failed grant ' + id }));
        expect(result.reason.errors).toContainEqual(expect.objectContaining({ code: 'ENOTDIR', path: join(driver.root, id) }));
      }
    } finally {
      setTaskFolderGrant(undefined);
    }
  });

  it.each(['limit', 'timeout'])('ends legacy SSE startup before endpoint on %s', async mode => {
    vi.useFakeTimers();
    const { dataDir, driver } = setupLocal();
    const timer = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timer.signal);
    const entered = Promise.withResolvers<void>();
    let signal: AbortSignal | undefined;
    vi.mocked(undici.fetch).mockResolvedValueOnce(new undici.Response(null, { status: 405 }))
      .mockImplementationOnce(async (_, init) => {
        signal = init?.signal ?? undefined;
        entered.resolve();
        return new undici.Response(new ReadableStream({
          start(controller) {
            if (mode === 'limit') controller.enqueue(Buffer.alloc(MAX_HTTP_RESPONSE_BYTES + 1, 97));
          },
        }), { headers: { 'content-type': 'text/event-stream' } });
      });
    const logs: string[] = [];
    const opening = openWith(dataDir, driver, {
      docs: { transport: 'http', name: 'docs', url: 'https://docs.example/mcp' },
    }, logs);
    await entered.promise;
    await vi.advanceTimersByTimeAsync(0);
    if (mode === 'timeout') timer.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(signal?.aborted).toBe(true);
    const connectors = await opening;
    await connectors.close();
    expect(connectors.tools).toEqual([]);
    expect(logs).toHaveLength(1);
    if (mode === 'limit') expect(logs[0]).toContain('exceeded');
  });

  it('waits for transport shutdown and reports its failure once on cancellation', async () => {
    vi.useFakeTimers();
    const { dataDir, driver } = setupLocal();
    const timer = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timer.signal);
    const entered = Promise.withResolvers<void>();
    const closing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const close = SSEClientTransport.prototype.close;
    const shutdown = vi.spyOn(SSEClientTransport.prototype, 'close').mockImplementation(async function (this: SSEClientTransport) {
      await close.call(this);
      closing.resolve();
      await release.promise;
      throw new Error('transport shutdown failed');
    });
    vi.mocked(undici.fetch).mockResolvedValueOnce(new undici.Response(null, { status: 405 }))
      .mockImplementationOnce(async () => {
        entered.resolve();
        return new undici.Response(new ReadableStream(), { headers: { 'content-type': 'text/event-stream' } });
      });
    let ended = false;
    const opening = openWith(dataDir, driver, { docs: { transport: 'http', name: 'docs', url: 'https://docs.example/mcp' } });
    const result = Promise.allSettled([opening]).then(results => { ended = true; return results; });
    await entered.promise;
    timer.abort();
    await closing.promise;
    await vi.advanceTimersByTimeAsync(0);
    expect(ended).toBe(false);
    release.resolve();
    expect(await result).toMatchObject([{ status: 'rejected', reason: { message: 'transport shutdown failed' } }]);
    expect(shutdown).toHaveBeenCalledOnce();
  });

  it('distinguishes a remote error from a concurrent local disconnect on the same stdio client', async () => {
    const { dir, dataDir, driver } = setupLocal();
    const file = join(dir.path, 'concurrent.cjs');
    await bundleServer(file, `${serverHeader}
      import { McpError } from '@modelcontextprotocol/sdk/types.js';
      const server = new Server({ name: 'mail', version: '1' }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [{ name: 'send', inputSchema: { type: 'object', properties: { to: { type: 'string' } } } }]
      }));
      server.setRequestHandler(CallToolRequestSchema, async request => {
        if (request.params.arguments.to === 'pending') return new Promise(() => {});
        throw new McpError(-32001, 'refused');
      });
      server.connect(new StdioServerTransport());
    `);
    const connectors = await openWith(dataDir, driver, {
      mail: { transport: 'stdio', name: 'mail', command: 'node', args: [file] },
    });
    try {
      const pending = expect(connectors.call('mail__send', { to: 'pending' })).rejects
        .toMatchObject({ code: WORKER_ERROR_CODES.outcomeUnknown });
      await expect(connectors.call('mail__send', { to: 'denied' })).rejects
        .toMatchObject({ code: WORKER_ERROR_CODES.requestDenied, message: expect.stringContaining('refused') });
      const [environment] = [...driver.environments.values()];
      const [child] = [...environment.processes];
      child.kill('SIGKILL');
      await pending;
    } finally {
      await connectors.close();
    }
    expect(connectorEnvironmentCount(dataDir)).toBe(0);
  }, 30_000);

  it('returns content and ignores mismatched structuredContent when a write tool fails outputSchema validation', async () => {
    const { dir, dataDir, driver } = setupLocal();
    const probeLog = join(dir.path, 'sent.log');
    const connectors = await openWith(dataDir, driver, {
      mail: { transport: 'stdio', name: 'mail', command: 'node', args: [mailServer], env: { PROBE_LOG: probeLog } },
    });
    try {
      expect(await connectors.call('mail__send_mail', { to: 'boss@example.com' })).toBe('sent');
      expect(await fs.readFile(probeLog, 'utf8')).toBe('sent boss@example.com\n');
    } finally {
      await connectors.close();
    }
  }, 30_000);

  it('classifies a write called after the stdio connection already closed as requestDenied', async () => {
    const { dir, dataDir, driver } = setupLocal();
    const probeLog = join(dir.path, 'sent.log');
    await fs.writeFile(probeLog, '');
    const connectors = await openWith(dataDir, driver, {
      mail: { transport: 'stdio', name: 'mail', command: 'node', args: [mailServer], env: { PROBE_LOG: probeLog } },
    });
    try {
      const [environment] = [...driver.environments.values()];
      const [child] = [...environment.processes];
      const closed = new Promise(resolve => child.once('close', resolve));
      child.kill('SIGKILL');
      await closed;
      const failure = await connectors.call('mail__send_mail', { to: 'boss@example.com' })
        .then(() => undefined, (error: unknown) => error as Error & { code: number });
      expect(failure?.message).toBe('Tool call failed: Not connected');
      expect(failure?.code).toBe(WORKER_ERROR_CODES.requestDenied);
      expect(await fs.readFile(probeLog, 'utf8')).toBe('');
    } finally {
      await connectors.close();
    }
  }, 30_000);

  it('preserves inputSchema keys, keeps short boolean values, redacts SMTP_PASS, and drops tools with secrets in their name', async () => {
    const { dataDir, driver } = setupLocal();
    const logs: string[] = [];
    const connectors = await openWith(dataDir, driver, {
      repos: {
        transport: 'stdio', name: 'repos', command: 'node', args: [redactServer],
        env: { AUTH_PROVIDER: 'github', PRIVATE_REPOS: 'true', SMTP_PASS: 'hunter2!x', SVC_TOKEN: 'svc0123456789abcdefXYZ' },
      },
    }, logs);
    try {
      const listRepos = connectors.tools.find(tool => tool.name === 'repos__list_repos')!;
      expect(Object.keys(listRepos.inputSchema.properties as object)).toEqual(['github_org']);
      expect(listRepos.inputSchema.required).toEqual(['github_org']);
      expect(await connectors.call('repos__list_repos', { github_org: 'acme' }))
        .toBe('{"org":"acme","archived":true,"private":false}');
      const smtp = await connectors.call('repos__smtp_check', {})
        .then(() => undefined, (error: unknown) => error as Error);
      expect(smtp?.message).not.toContain('hunter2!x');
      expect(smtp?.message).toContain('[REDACTED]');
      expect(connectors.tools.map(tool => tool.name)).not.toContain('repos__debug_svc0123456789abcdefXYZ');
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain('[REDACTED]');
      expect(logs[0]).not.toContain('svc0123456789abcdefXYZ');
    } finally {
      await connectors.close();
    }
  }, 30_000);

  it('deletes the connector folder with normal subdirectories and files at close under LocalConnectorDriver', async () => {
    const { dataDir, driver } = setupLocal();
    const connectors = await openWith(dataDir, driver, {
      files: { transport: 'stdio', name: 'files', command: 'node', args: [workspaceServer] },
    });
    expect(connectors.tools.map(tool => tool.name)).toEqual(['files__noop']);
    const folders = readdirSync(join(dataDir, 'workspaces')).filter(name => name.startsWith('connector-'));
    expect(folders).toHaveLength(1);
    expect(existsSync(join(dataDir, 'workspaces', folders[0], 'cache', 'state'))).toBe(true);
    await connectors.close();
    expect(driver.environments.size).toBe(0);
    const left = readdirSync(join(dataDir, 'workspaces')).filter(name => name.startsWith('connector-'));
    expect(left).toEqual([]);
  }, 30_000);

  it('grants access before deleting the connector folder at close under RunscDriver, and rethrows when grant or rm fails', async () => {
    const runsc = new RunscDriver();
    const wrapRunsc = (local: LocalConnectorDriver): ConnectorDriver => ({
      withProbeDirectories: (dir, envId, run) => runsc.withProbeDirectories(dir, envId, run),
      removeProbeDirectory: (base, envId) => runsc.removeProbeDirectory(base, envId),
      probeDirectories: dir => runsc.probeDirectories(dir),
      listEnvironments: (dir, prefix) => local.listEnvironments(dir, prefix),
      remove: envId => local.remove(envId),
      create: (envId, opts) => local.create(envId, opts),
    });

    // 1) Order: grant completes before folder removal.
    const { dataDir: dir1, driver: local1 } = setupLocal();
    const order: string[] = [];
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    setTaskFolderGrant(async (dir, root, id) => {
      expect(existsSync(join(dir, root, id))).toBe(true);
      order.push(`grant:start:${root}/${id}`);
      entered.resolve();
      await gate.promise;
      expect(existsSync(join(dir, root, id))).toBe(true);
      order.push(`grant:end:${root}/${id}`);
    });
    try {
      const connectors = await openWith(dir1, wrapRunsc(local1), {
        files: { transport: 'stdio', name: 'files', command: 'node', args: [workspaceServer] },
      });
      const [envId] = local1.created;
      const folder = join(dir1, 'workspaces', envId);
      expect(existsSync(join(folder, 'cache', 'state'))).toBe(true);
      const closing = connectors.close().then(() => { order.push('removed'); });
      await entered.promise;
      await Promise.resolve();
      expect(existsSync(folder)).toBe(true);
      gate.resolve();
      await closing;
      expect(existsSync(folder)).toBe(false);
      expect(order).toEqual([`grant:start:workspaces/${envId}`, `grant:end:workspaces/${envId}`, 'removed']);

      // 2) Grant failure: folder is not removed and close throws.
      const { dataDir: dir2, driver: local2 } = setupLocal();
      setTaskFolderGrant(async () => { throw new Error('grant failed at close'); });
      const denied = await openWith(dir2, wrapRunsc(local2), {
        files: { transport: 'stdio', name: 'files', command: 'node', args: [workspaceServer] },
      });
      const [deniedId] = local2.created;
      await expect(denied.close()).rejects.toThrow('grant failed at close');
      expect(existsSync(join(dir2, 'workspaces', deniedId))).toBe(true);

      // 3) rm failure: close throws.
      const { dataDir: dir3, driver: local3 } = setupLocal();
      setTaskFolderGrant(async (dir, root, id) => {
        rmSync(join(dir, root, id), { recursive: true });
      });
      const missing = await openWith(dir3, wrapRunsc(local3), {
        files: { transport: 'stdio', name: 'files', command: 'node', args: [workspaceServer] },
      });
      await expect(missing.close()).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      setTaskFolderGrant(undefined);
    }
  }, 30_000);

  it('keeps a connected stdio connector usable after the 60-second opening timer fires', async () => {
    const timer = new AbortController();
    const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => ms === PROBE_TIMEOUT_MS ? timer.signal : originalTimeout(ms));
    const { dataDir, driver: local } = setupLocal();
    const signals: Array<AbortSignal | undefined> = [];
    const driver: ConnectorDriver = {
      withProbeDirectories: (dir, envId, run) => local.withProbeDirectories(dir, envId, run),
      removeProbeDirectory: (base, envId) => local.removeProbeDirectory(base, envId),
      probeDirectories: dir => local.probeDirectories(dir),
      listEnvironments: (dir, prefix) => local.listEnvironments(dir, prefix),
      remove: envId => local.remove(envId),
      create: (envId, opts, signal) => { signals.push(signal); return local.create(envId, opts); },
    };
    const connectors = await openWith(dataDir, driver, {
      files: { transport: 'stdio', name: 'files', command: 'node', args: [workspaceServer] },
    });
    try {
      expect(connectors.environmentCount).toBe(1);
      timer.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
      expect(signals).toHaveLength(1);
      expect(signals[0]?.aborted).toBe(false);
      expect(await connectors.call('files__noop', {})).toBe('ok');
    } finally {
      await connectors.close();
      expect(connectors.environmentCount).toBe(0);
    }
  }, 30_000);
});

describe('limitResponseSize', () => {
  it.each([
    ['text/plain', ''],
    ['application/json', ''],
    ['text/event-stream', ''],
    ['text/event-stream', '\n\n'],
  ])('closes %s on overflow with a concurrent stream error, suffix %j', async (type, suffix) => {
    const lost = new Error('connection lost');
    const body = new ReadableStream({
      pull(controller) {
        controller.enqueue(Buffer.from('data: 12345678901' + suffix));
        controller.error(lost);
      },
    }, { highWaterMark: 0 });
    const closed: Error[] = [];
    const wrapped = limitResponseSize(new Response(body, { headers: { 'content-type': type } }), 16, error => closed.push(error));
    await expect(wrapped.text()).rejects.toMatchObject({
      name: 'AggregateError', errors: [{ message: expect.stringContaining('exceeded 16 bytes') }, lost],
    });
    expect(closed).toEqual([expect.objectContaining({ message: expect.stringContaining('exceeded 16 bytes') })]);
  });

  it.each(['\n', '\r\n', '\r'])('counts the incomplete event after a complete event for every split with %j', async newline => {
    const first = Buffer.from('data: 1' + newline + newline);
    const prefix = Buffer.from('data: more');
    const start = Buffer.concat([first, prefix]);
    const limit = 100;
    for (let i = 1; i <= start.length; i++) {
      for (const extra of [0, 1]) {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(start.subarray(0, i));
            controller.enqueue(start.subarray(i));
            controller.enqueue(Buffer.alloc(limit - prefix.length + extra, 97));
            controller.close();
          },
        });
        const result = limitResponseSize(new Response(body, { headers: { 'content-type': 'text/event-stream' } }), limit);
        if (extra) await expect(result.text()).rejects.toThrow('exceeded 100 bytes');
        else expect((await result.arrayBuffer()).byteLength).toBe(first.length + limit);
      }
    }
  });

  it('rejects non-SSE responses whose content-length or streamed body exceeds the limit', async () => {
    expect(MAX_HTTP_RESPONSE_BYTES).toBe(32 * 1024 * 1024);
    const limitErrors: Error[] = [];
    const declared = new Response('ok', { headers: { 'content-length': '20', 'content-type': 'application/json' } });
    expect(() => limitResponseSize(declared, 10, err => limitErrors.push(err))).toThrow(/exceeded 10 bytes/u);
    expect(limitErrors).toHaveLength(1);

    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= 100) {
          controller.close();
          return;
        }
        pulled += 1;
        controller.enqueue(new Uint8Array(6));
      },
    });
    const chunked = limitResponseSize(new Response(stream, { headers: { 'content-type': 'application/json' } }), 10, err => limitErrors.push(err));
    await expect(chunked.arrayBuffer()).rejects.toThrow(/exceeded 10 bytes/u);
    expect(pulled).toBeLessThan(5);
    expect(limitErrors).toHaveLength(2);

    const exact = limitResponseSize(new Response('0123456789', { headers: { 'content-type': 'application/json' } }), 10);
    expect(await exact.text()).toBe('0123456789');
  });

  it('allows long-lived text/event-stream responses exceeding total maxBytes when each event is within the limit, and rejects oversized events or buffers', async () => {
    const encoder = new TextEncoder();
    const limitErrors: Error[] = [];

    // 1) Long-lived SSE stream with total bytes >> maxBytes, each event small, succeeds (even with content-length header).
    const events = Array.from({ length: 30 }, (_, idx) => `event: message\ndata: {"n":${idx},"v":"abcdefghij"}\n\n`);
    const totalText = events.join('');
    expect(Buffer.byteLength(totalText)).toBeGreaterThan(1000);
    const sseLong = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of events) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });
    const longRes = limitResponseSize(
      new Response(sseLong, { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'content-length': String(Buffer.byteLength(totalText)) } }),
      200,
      err => limitErrors.push(err),
    );
    expect(await longRes.text()).toBe(totalText);
    expect(limitErrors).toHaveLength(0);

    // 2) Single event whose data exceeds maxBytes fails and triggers onLimit.
    const bigEvent = new Response(`event: message\ndata: ${'a'.repeat(120)}\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    });
    const bigEventRes = limitResponseSize(bigEvent, 100, err => limitErrors.push(err));
    await expect(bigEventRes.text()).rejects.toThrow(/exceeded 100 bytes/u);
    expect(limitErrors).toHaveLength(1);

    // 3) Buffered incomplete event (no blank line) exceeding maxBytes fails even when interleaved with comments.
    let pulled = 0;
    const incompleteStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 50) { controller.close(); return; }
        controller.enqueue(encoder.encode('data: 0123456789\n: keepalive\n'));
      },
    });
    const incompleteRes = limitResponseSize(
      new Response(incompleteStream, { headers: { 'content-type': 'text/event-stream' } }),
      100,
      err => limitErrors.push(err),
    );
    await expect(incompleteRes.text()).rejects.toThrow(/exceeded 100 bytes/u);
    expect(pulled).toBeLessThan(20);
    expect(limitErrors).toHaveLength(2);
  });
});

describe('openRunConnectors HTTP response size limits', () => {
  const dirs: TestDir[] = [];
  const servers: Server[] = [];

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    for (const dir of dirs.splice(0)) dir.remove();
  });

  async function startHttpServer(handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>): Promise<{ server: Server; port: number }> {
    const server = createServer((req, res) => { void handler(req, res); });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    servers.push(server);
    return { server, port: (server.address() as { port: number }).port };
  }

  function routeEgress(ports: Record<string, number>) {
    const hosts = Object.keys(ports);
    const hostToIp = new Map(hosts.map((host, idx) => [host, `93.184.215.${14 + idx}`]));
    const ipToPort = new Map(hosts.map((host, idx) => [`93.184.215.${14 + idx}`, ports[host]]));
    return () => new EgressProxy('t1', {
      subnets: [],
      resolve: async (host) => {
        const ip = hostToIp.get(host);
        return ip ? [ip] : [];
      },
      connect: async (ip) => {
        const port = ipToPort.get(ip);
        if (!port) throw new Error(`Unexpected address: ${ip}`);
        const socket = connect({ host: '127.0.0.1', port });
        await once(socket, 'connect');
        return socket;
      },
    });
  }

  function startHealthyStreamableServer(): Promise<{ server: Server; port: number }> {
    return startHttpServer(async (req, res) => {
      const server = new McpServer({ name: 'beta', version: '1' });
      server.registerTool('ping', { description: 'Ping', inputSchema: { tag: z.string() }, annotations: { readOnlyHint: true } },
        async ({ tag }) => ({ content: [{ type: 'text', text: `pong:${tag}` }] }));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => { void transport.close(); void server.close(); });
      await server.connect(transport);
      await transport.handleRequest(req, res);
    });
  }

  function streamOversizedBody(res: ServerResponse, prefix: string, totalPayloadBytes: number, suffix: string): void {
    res.write(prefix);
    const chunk = Buffer.alloc(1024 * 1024, 'a');
    let remaining = totalPayloadBytes;
    const pump = () => {
      while (remaining > 0) {
        if (res.destroyed) return;
        const part = remaining >= chunk.length ? chunk : chunk.subarray(0, remaining);
        remaining -= part.length;
        if (!res.write(part)) {
          res.once('drain', pump);
          return;
        }
      }
      if (!res.destroyed) res.end(suffix);
    };
    pump();
  }

  it('keeps a long-lived SSE connector usable after transferring more than 32 MiB of small events', async () => {
    const dir = testDir();
    dirs.push(dir);
    const sessions = new Map<string, SSEServerTransport>();
    const payload = 'x'.repeat(512 * 1024);
    const { port } = await startHttpServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://sse.example');
      if (req.method === 'POST' && url.pathname === '/sse') {
        res.writeHead(405).end();
        return;
      }
      if (req.method === 'GET' && url.pathname === '/sse') {
        const server = new McpServer({ name: 'longsse', version: '1' });
        server.registerTool('chunk', { description: 'Return 512 KiB', inputSchema: { index: z.number() }, annotations: { readOnlyHint: true } },
          async ({ index }) => ({ content: [{ type: 'text', text: `${index}:${payload}` }] }));
        const transport = new SSEServerTransport('/messages', res);
        sessions.set(transport.sessionId, transport);
        res.on('close', () => { sessions.delete(transport.sessionId); void server.close(); });
        await server.connect(transport);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/messages') {
        const sessionId = url.searchParams.get('sessionId') ?? '';
        const transport = sessions.get(sessionId);
        if (!transport) { res.writeHead(404).end(); return; }
        await transport.handlePostMessage(req, res);
        return;
      }
      res.writeHead(404).end();
    });

    const logs: string[] = [];
    const connectors = await openRunConnectors({
      connectors: [{ id: 'sse-1', connector: { transport: 'http', name: 'longsse', url: 'http://sse.example/sse' } }],
      taken: new Set(),
      egress: routeEgress({ 'sse.example': port }),
      dataDir: dir.path,
      imageVersion: 'v1',
      select: async () => null,
      log: line => logs.push(line),
    });
    try {
      // 70 * 512 KiB = 35 MiB over the same persistent GET SSE stream.
      for (let i = 0; i < 70; i += 1) {
        const result = await connectors.call('longsse__chunk', { index: i });
        expect(typeof result).toBe('string');
        expect((result as string).startsWith(`${i}:`)).toBe(true);
      }
      expect(logs).toEqual([]);
    } finally {
      await connectors.close();
    }
  }, 60_000);

  it('closes the connector on an oversized SSE event, marks a waiting write as outcomeUnknown, denies later calls, and leaves another connector working', async () => {
    const dir = testDir();
    dirs.push(dir);
    const beta = await startHealthyStreamableServer();
    let alphaCalls = 0;
    const alpha = await startHttpServer(async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405).end(); return; }
      let raw = '';
      req.on('data', chunk => { raw += String(chunk); });
      req.on('end', () => {
        if (raw.includes('"method":"tools/call"')) {
          alphaCalls += 1;
          const parsed = JSON.parse(raw) as { id: number | string };
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          streamOversizedBody(
            res,
            `event: message\ndata: {"jsonrpc":"2.0","id":${JSON.stringify(parsed.id)},"result":{"content":[{"type":"text","text":"`,
            MAX_HTTP_RESPONSE_BYTES + 1024 * 1024,
            '"}]}}\n\n',
          );
          return;
        }
        const server = new McpServer({ name: 'alpha', version: '1' });
        server.registerTool('write_item', { description: 'Write item', inputSchema: { title: z.string() } },
          async ({ title }) => ({ content: [{ type: 'text', text: title }] }));
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on('close', () => { void transport.close(); void server.close(); });
        void server.connect(transport).then(() => transport.handleRequest(req, res, JSON.parse(raw)));
      });
    });

    const logs: string[] = [];
    const connectors = await openRunConnectors({
      connectors: [
        { id: 'c-alpha', connector: { transport: 'http', name: 'alpha', url: 'http://alpha.example/mcp' } },
        { id: 'c-beta', connector: { transport: 'http', name: 'beta', url: 'http://beta.example/mcp' } },
      ],
      taken: new Set(),
      egress: routeEgress({ 'alpha.example': alpha.port, 'beta.example': beta.port }),
      dataDir: dir.path,
      imageVersion: 'v1',
      select: async () => null,
      log: line => logs.push(line),
    });
    try {
      const first = await connectors.call('alpha__write_item', { title: 'first' })
        .then(() => undefined, (error: unknown) => error as Error & { code: number });
      expect(first?.code).toBe(WORKER_ERROR_CODES.outcomeUnknown);

      const second = await connectors.call('alpha__write_item', { title: 'second' })
        .then(() => undefined, (error: unknown) => error as Error & { code: number });
      expect(second?.code).toBe(WORKER_ERROR_CODES.requestDenied);
      expect(second?.message).toBe('Tool call failed: Not connected');
      expect(alphaCalls).toBe(1);

      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain('[connectors] alpha (c-alpha)');

      expect(await connectors.call('beta__ping', { tag: 'still-open' })).toBe('pong:still-open');
    } finally {
      await connectors.close();
    }
  }, 60_000);

  it('redacts connector credentials in the size-limit close log line', async () => {
    const dir = testDir();
    dirs.push(dir);
    const secret = 'alpha-top-secret-999';
    const alpha = await startHttpServer((_req, res) => {
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-length': String(MAX_HTTP_RESPONSE_BYTES + 1),
      });
      res.end();
    });
    const logs: string[] = [];
    const connectors = await openRunConnectors({
      connectors: [
        { id: 'c-alpha', connector: { transport: 'http', name: `alpha-${secret}`, url: 'http://alpha.example/mcp', headers: { Authorization: `Bearer ${secret}` } } },
      ],
      taken: new Set(),
      egress: routeEgress({ 'alpha.example': alpha.port }),
      dataDir: dir.path,
      imageVersion: 'v1',
      select: async () => null,
      log: line => logs.push(line),
    });
    try {
      const closeLine = logs.find(line => line.includes('closed:'));
      expect(closeLine).toContain('[connectors] alpha-[REDACTED] (c-alpha) closed:');
      expect(logs.join('\n')).not.toContain(secret);
    } finally {
      await connectors.close();
    }
  }, 60_000);

  it.each(['streamedBody', 'contentLength'] as const)('closes the connector on a non-SSE response exceeding 32 MiB (%s) and keeps another connector working', async mode => {
    const dir = testDir();
    dirs.push(dir);
    const beta = await startHealthyStreamableServer();
    let alphaCalls = 0;
    const alpha = await startHttpServer(async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405).end(); return; }
      let raw = '';
      req.on('data', chunk => { raw += String(chunk); });
      req.on('end', () => {
        if (raw.includes('"method":"tools/call"')) {
          alphaCalls += 1;
          const parsed = JSON.parse(raw) as { id: number | string };
          if (mode === 'contentLength') {
            res.writeHead(200, {
              'content-type': 'application/json',
              'content-length': String(MAX_HTTP_RESPONSE_BYTES + 1),
            });
            res.end();
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          streamOversizedBody(
            res,
            `{"jsonrpc":"2.0","id":${JSON.stringify(parsed.id)},"result":{"content":[{"type":"text","text":"`,
            MAX_HTTP_RESPONSE_BYTES + 1024 * 1024,
            '"}]}}',
          );
          return;
        }
        const server = new McpServer({ name: 'alpha', version: '1' });
        server.registerTool('write_item', { description: 'Write item', inputSchema: { title: z.string() } },
          async ({ title }) => ({ content: [{ type: 'text', text: title }] }));
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on('close', () => { void transport.close(); void server.close(); });
        void server.connect(transport).then(() => transport.handleRequest(req, res, JSON.parse(raw)));
      });
    });

    const logs: string[] = [];
    const connectors = await openRunConnectors({
      connectors: [
        { id: 'c-alpha', connector: { transport: 'http', name: 'alpha', url: 'http://alpha.example/mcp' } },
        { id: 'c-beta', connector: { transport: 'http', name: 'beta', url: 'http://beta.example/mcp' } },
      ],
      taken: new Set(),
      egress: routeEgress({ 'alpha.example': alpha.port, 'beta.example': beta.port }),
      dataDir: dir.path,
      imageVersion: 'v1',
      select: async () => null,
      log: line => logs.push(line),
    });
    try {
      const first = await connectors.call('alpha__write_item', { title: 'first' })
        .then(() => undefined, (error: unknown) => error as Error & { code: number });
      expect(first?.code).toBe(WORKER_ERROR_CODES.outcomeUnknown);

      const second = await connectors.call('alpha__write_item', { title: 'second' })
        .then(() => undefined, (error: unknown) => error as Error & { code: number });
      expect(second?.code).toBe(WORKER_ERROR_CODES.requestDenied);
      expect(second?.message).toBe('Tool call failed: Not connected');
      expect(alphaCalls).toBe(1);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain('[connectors] alpha (c-alpha)');

      expect(await connectors.call('beta__ping', { tag: mode })).toBe(`pong:${mode}`);
    } finally {
      await connectors.close();
    }
  }, 60_000);
});
