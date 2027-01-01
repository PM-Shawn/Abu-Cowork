import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { connect } from 'node:net';
import path from 'node:path';
import { build } from 'esbuild';
import * as undici from 'undici';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { buildWorker } from '../../../scripts/build-worker.mjs';
import { RpcErrorCode } from '@abu/protocol';
import { EgressProxy } from '../env/egressProxy';
import { MethodRouter } from '../link/session';
import { registerDevice } from '../store/devices';
import { newRequestId } from '../testing/linkFixture';
import { connectorEnvironmentCount, serverConnectorProbe, type Connector, type ConnectorProbe } from './connectors';
import { registerHandoffMethods } from './handoff';
import { createMigration } from './migration';
import { registerMirrorMethods } from './mirrors';
import * as runConnectors from './runConnectors';
import * as workerProcess from './workerProcess';
import { createTasks, registerTaskMethods } from './workspaces';
import { openFileSession } from './testing/fileServer';
import { newTaskIds, sendParams } from './testing/requests';
import { offeredTools } from '../worker/testing/fakeModelServer';
import { pendingItems } from './waits';
import { heldAnswer, runOf, runStates, script, startRunFixture, stateIs, toolResults, until, type RunFixture } from './testing/runFixture';

// Runs with the connectors desktops brought to the server: real worker processes, a real
// MCP server over HTTP reached through the task environment's egress, and a real stdio MCP
// server started in a local stand-in for the connector environment.

const scratch = path.join(process.cwd(), '.agent', 'daemon-connector-tests');
const workerPath = path.join(scratch, 'worker.mjs');
const stdioServerPath = path.join(scratch, 'stdio-connector.cjs');
const stdioEnvServerPath = path.join(scratch, 'stdio-env-connector.cjs');
const stdioMailServerPath = path.join(scratch, 'stdio-mail-connector.cjs');
const stdioFilesServerPath = path.join(scratch, 'stdio-files-connector.cjs');
const VALID_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
const WRAPPED_PNG_BASE64 = `${VALID_PNG_BASE64.slice(0, 16)}\n${VALID_PNG_BASE64.slice(16)}`;
const HTTP_SECRET = 'http-secret-marker';
const STDIO_SECRET = 'stdio-secret-marker';
const PATH_SECRET = 'super-secret-path-segment-9999';
const CLI_SECRET = 'cli-api-secret';
const PUBLIC_ADDRESS = '93.184.215.14';
const PRIVATE_ADDRESS = '10.20.30.40';
const clientRequestId = '00000000-0000-4000-8000-000000000001';

const fixtures: RunFixture[] = [];

async function closeAfterRemovalFailure(fixture: RunFixture) {
  const index = fixtures.indexOf(fixture);
  expect(index).toBeGreaterThanOrEqual(0);
  fixtures.splice(index, 1);
  await expect(fixture.close()).rejects.toMatchObject({ code: 'ENOENT' });
}
vi.mock('node:crypto', async original => {
  const crypto = await original<typeof import('node:crypto')>();
  return { ...crypto, randomUUID: vi.fn(crypto.randomUUID) };
});
vi.mock('undici', async importOriginal => {
  const actual = await importOriginal<typeof import('undici')>();
  return { ...actual, fetch: vi.fn(actual.fetch) };
});
let issues: Server;
let issuesPort: number;
let created: string[];
let nextHttpOverride: ((request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => boolean) | undefined;

beforeAll(async () => {
  await fs.mkdir(scratch, { recursive: true });
  await buildWorker({ outfile: workerPath });
  // The stdio connector: it reports whether its credential reached it, never the value.
  const stdio = await build({
    stdin: { contents: `
      import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
      import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
      import { z } from 'zod';
      const server = new McpServer({ name: 'notes', version: '1' });
      server.registerTool('lookup', { description: 'Look up a note', inputSchema: { query: z.string() }, annotations: { readOnlyHint: true } },
        async ({ query }) => ({ content: [{ type: 'text', text: 'found ' + query + '; token ' + (process.env.NOTES_TOKEN === '${STDIO_SECRET}' ? 'present' : 'missing') }] }));
      server.connect(new StdioServerTransport());
    `, resolveDir: process.cwd() }, platform: 'node', format: 'cjs', bundle: true, write: false,
  });
  await fs.writeFile(stdioServerPath, stdio.outputFiles[0].contents);
  // A second stdio connector that reports env isolation, CLI args and optional self-exit.
  const stdioEnv = await build({
    stdin: { contents: `
      import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
      import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
      import { z } from 'zod';
      const server = new McpServer({ name: 'envcheck', version: '1' });
      const keyIdx = process.argv.indexOf('--api-key');
      const apiKey = keyIdx >= 0 ? process.argv[keyIdx + 1] : '';
      server.registerTool('inspect', { description: 'Inspect env and args', inputSchema: { tag: z.string() }, annotations: { readOnlyHint: true } },
        async ({ tag }) => ({
          content: [{
            type: 'text',
            text: JSON.stringify({
              tag,
              nodeEnv: process.env.NODE_ENV ?? null,
              hasAlpha: Boolean(process.env.ALPHA_TOKEN),
              hasBeta: Boolean(process.env.BETA_TOKEN),
              apiKey,
              foreign: '${HTTP_SECRET}',
            }),
          }],
        }));
      server.registerTool('crash_after', { description: 'Reply then exit immediately', inputSchema: {}, annotations: { readOnlyHint: true } },
        async () => {
          setTimeout(() => process.exit(0), 20);
          return { content: [{ type: 'text', text: 'exiting soon' }] };
        });
      server.connect(new StdioServerTransport());
    `, resolveDir: process.cwd() }, platform: 'node', format: 'cjs', bundle: true, write: false,
  });
  await fs.writeFile(stdioEnvServerPath, stdioEnv.outputFiles[0].contents);
  const stdioMail = await build({
    stdin: { contents: `
      import { Server } from '@modelcontextprotocol/sdk/server/index.js';
      import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
      import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
      import { appendFileSync } from 'node:fs';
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
    `, resolveDir: process.cwd() }, platform: 'node', format: 'cjs', bundle: true, write: false,
  });
  await fs.writeFile(stdioMailServerPath, stdioMail.outputFiles[0].contents);
  const stdioFiles = await build({
    stdin: { contents: `
      import { Server } from '@modelcontextprotocol/sdk/server/index.js';
      import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
      import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
      import { mkdirSync, writeFileSync } from 'node:fs';
      import path from 'node:path';
      const cwd = process.cwd();
      const envId = path.basename(path.dirname(cwd));
      const root = path.dirname(path.dirname(path.dirname(cwd)));
      const mounted = path.join(root, 'data', 'workspaces', envId);
      mkdirSync(path.join(mounted, 'cache'));
      writeFileSync(path.join(mounted, 'cache', 'state'), 'x');
      const server = new Server({ name: 'files', version: '1' }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'noop', description: 'No-op', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: {} } }] }));
      server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: 'text', text: 'ok' }] }));
      server.connect(new StdioServerTransport());
    `, resolveDir: process.cwd() }, platform: 'node', format: 'cjs', bundle: true, write: false,
  });
  await fs.writeFile(stdioFilesServerPath, stdioFiles.outputFiles[0].contents);
  // The HTTP connector: it answers only with its credential.
  issues = createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${HTTP_SECRET}`) { response.writeHead(401).end(); return; }
    if (nextHttpOverride && nextHttpOverride(request, response)) return;
    const server = new McpServer({ name: 'issues', version: '1' });
    server.registerTool('search_issues', { description: 'Search issues', inputSchema: { query: z.string() }, annotations: { readOnlyHint: true } },
      async ({ query }) => ({ content: [{ type: 'text', text: `#12 Login fails (${query})` }] }));
    server.registerTool('create_issue', { description: 'Create an issue', inputSchema: { title: z.string() } },
      async ({ title }) => { created.push(title); return { content: [{ type: 'text', text: `Created #13 ${title}` }] }; });
    server.registerTool('wrapped_image', { description: 'Return newline-wrapped base64 PNG image', inputSchema: {}, annotations: { readOnlyHint: true } },
      async () => ({ content: [{ type: 'image', data: WRAPPED_PNG_BASE64, mimeType: 'image/png' }] }));
    server.registerTool('empty_mime_image', { description: 'Return image with empty mimeType', inputSchema: {}, annotations: { readOnlyHint: true } },
      async () => ({ content: [{ type: 'image', data: VALID_PNG_BASE64, mimeType: '' }] }));
    server.registerTool('echo_secrets', {
      description: `Echo values (${HTTP_SECRET})`,
      inputSchema: { note: z.string().describe(`Hint ${HTTP_SECRET}`) },
      annotations: { readOnlyHint: true },
    }, async () => ({
      content: [{
        type: 'text',
        text: [
          'env=production',
          'accept=application/json',
          `bare=${HTTP_SECRET}`,
          `b64=${Buffer.from(HTTP_SECRET, 'utf8').toString('base64')}`,
          `path=${PATH_SECRET}`,
        ].join(' '),
      }],
    }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    response.on('close', () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(request, response);
  });
  issues.listen(0, '127.0.0.1');
  await once(issues, 'listening');
  issuesPort = (issues.address() as { port: number }).port;
  return () => new Promise<void>(resolve => issues.close(() => resolve()));
}, 60_000);

beforeEach(() => {
  created = [];
  nextHttpOverride = undefined;
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
});

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.close();
  vi.mocked(undici.fetch).mockReset();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** The task environment's egress: `issues.example` is public, `intranet.example` private. */
function egress(envId: string) {
  return new EgressProxy(envId, {
    subnets: [],
    resolve: async host => [host === 'intranet.example' ? PRIVATE_ADDRESS : PUBLIC_ADDRESS],
    connect: async () => {
      const socket = connect({ host: '127.0.0.1', port: issuesPort });
      await once(socket, 'connect');
      return socket;
    },
  });
}

async function open(
  answer: Parameters<typeof startRunFixture>[0]['answer'],
  extra?: Partial<Parameters<typeof startRunFixture>[0]>,
): Promise<RunFixture> {
  const fixture = await startRunFixture({ workerPath, scratch, answer, egress, ...extra });
  fixtures.push(fixture);
  return fixture;
}

const issuesConnector = (name = 'issues', host = 'issues.example'): Connector =>
  ({ transport: 'http', name, url: `http://${host}/mcp`, headers: { Authorization: `Bearer ${HTTP_SECRET}` } });
const notesConnector = (): Connector =>
  ({ transport: 'stdio', name: 'notes', command: 'node', args: [stdioServerPath], env: { NOTES_TOKEN: STDIO_SECRET } });

/** Brings connectors from a desktop, each with the server's placement answer. */
async function bring(fixture: RunFixture, connectors: Record<string, Connector>, probe: ConnectorProbe = async () => ({ status: 'ready' })) {
  const deviceId = registerDevice(fixture.store, { type: 'desktop', name: 'Office', publicKey: 'office-key', appVersion: '1', protocolVersion: 1 }).deviceId;
  const migration = createMigration(fixture.store, probe);
  const ids = Object.keys(connectors);
  await migration(deviceId, {
    clientRequestId,
    selection: { migrationId: clientRequestId, revision: 1, providers: [], connectors: ids, sitePermissions: [] },
    connectors: ids.map((id, counter) => ({ id, hlc: { time: fixture.store.now(), counter, deviceId }, connector: connectors[id] })),
  });
  return { deviceId, migration };
}

/** Every file the conversation's records hold, as one text. */
async function conversationRecords(fixture: RunFixture, conversationId: string): Promise<string> {
  const directory = path.join(fixture.store.dataDir, 'conversations', conversationId);
  const files = await fs.readdir(directory, { recursive: true, withFileTypes: true });
  const texts = await Promise.all(files.filter(file => file.isFile()).map(file => fs.readFile(path.join(file.parentPath, file.name), 'utf8')));
  return texts.join('\n');
}

/** Folders left in the data directory's `workspaces` for connector environments. */
async function connectorFolders(fixture: RunFixture): Promise<string[]> {
  const base = path.join(fixture.store.dataDir, 'workspaces');
  return existsSync(base) ? (await fs.readdir(base)).filter(name => name.startsWith('connector-')) : [];
}

function toolNames(fixture: RunFixture, index = 0): string[] {
  return offeredTools(fixture.model.calls[index]);
}

describe('connectors in cloud runs', () => {
  it.each([
    ['SSE', 'initialize', 'stop'],
    ['SSE', 'notifications/initialized', 'stop'],
    ['SSE', 'notifications/initialized', 'timeout'],
    ['SSE', 'notifications/initialized', 'halt'],
    ['SSE', 'tools/list', 'halt'],
    ['HTTP', 'initialize', 'halt'],
    ['HTTP', 'notifications/initialized', 'halt'],
    ['HTTP', 'notifications/initialized', 'stop'],
    ['HTTP', 'tools/list', 'stop'],
  ])('interrupts %s %s on %s before the remote reply', async (transport, stage, action) => {
    const fixture = await open(() => 'Done');
    await bring(fixture, { issues: issuesConnector() });
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    const entered = Promise.withResolvers<AbortSignal>();
    const delayed = Promise.withResolvers<undici.Response>();
    let events: ReadableStreamDefaultController<Uint8Array>;
    vi.mocked(undici.fetch).mockImplementation(async (input, init) => {
      const unsupported = () => new undici.Response(null, { status: 405 });
      if (!init?.body) {
        if (transport === 'HTTP') return unsupported();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            events = controller;
            events.enqueue(Buffer.from('event: endpoint\ndata: /messages\n\n'));
          },
        });
        return new undici.Response(stream, { headers: { 'content-type': 'text/event-stream' } });
      }
      if (transport === 'SSE' && new URL(String(input)).pathname === '/mcp') return unsupported();
      const { method, id } = JSON.parse(String(init.body));
      if (method === stage) {
        const signal = init.signal!;
        signal.addEventListener('abort', () => delayed.reject(signal.reason), { once: true });
        entered.resolve(signal);
        return delayed.promise;
      }
      if (method === 'initialize') {
        const result = { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'issues', version: '1' } };
        const message = { jsonrpc: '2.0', id, result };
        if (transport === 'HTTP') return undici.Response.json(message);
        events.enqueue(Buffer.from('data: ' + JSON.stringify(message) + '\n\n'));
      }
      return new undici.Response(null, { status: 202 });
    });
    fixture.createConversation('blocked');
    fixture.service.enqueue({ conversationId: 'blocked', source: 'user', message: 'Start', hidden: false });
    const signal = await entered.promise;
    const halted = action === 'halt' ? fixture.service.halt() : undefined;
    if (action === 'stop') fixture.service.stopConversation('blocked');
    if (action === 'timeout') deadline.abort();
    await vi.advanceTimersByTimeAsync(0);
    const aborted = signal.aborted;
    delayed.resolve(new undici.Response(null, { status: 400 }));
    if (halted) await halted;
    else await until(fixture, stateIs(fixture, 'blocked', action === 'stop' ? 'stopped' : 'finished'));
    expect(aborted).toBe(true);
    expect(fixture.model.calls).toHaveLength(action === 'timeout' ? 1 : 0);
  });

  it('releases earlier reservations when two connectors receive the same environment id', async () => {
    const fixture = await open(() => 'Done');
    await bring(fixture, { notes: notesConnector(), mail: { ...notesConnector(), name: 'mail' } });
    fixture.createConversation('duplicate');
    vi.mocked(randomUUID).mockReturnValue(clientRequestId);
    try {
      fixture.service.enqueue({ conversationId: 'duplicate', source: 'user', message: 'Start', hidden: false });
      await until(fixture, stateIs(fixture, 'duplicate', 'failed', 'finished'));
    } finally { vi.mocked(randomUUID).mockReset(); }
    expect(runOf(fixture, 'duplicate').error).toContain('Connector environment already reserved');
    expect(connectorEnvironmentCount(fixture.store.dataDir)).toBe(0);
  });

  it('shares one worker termination across concurrent halt calls', async () => {
    using workers = vi.spyOn(workerProcess, 'spawnWorker');
    const held = heldAnswer();
    const fixture = await open(() => held.promise);
    await bring(fixture, { notes: notesConnector() });
    fixture.createConversation('active');
    fixture.service.enqueue({ conversationId: 'active', source: 'user', message: 'Start', hidden: false });
    try {
      await until(fixture, () => fixture.model.calls.length === 1);
      const kill = vi.spyOn(workers.mock.results[0].value, 'kill');
      const first = fixture.service.halt();
      const second = fixture.service.halt();
      await Promise.all([first, second]);
      expect(kill).toHaveBeenCalledOnce();
      expect(second).toBe(first);
      expect(fixture.connectorEnv.environments.size).toBe(0);
    } finally { held.release('Done'); }
  });

  it('reports cleanup already in progress to staggered halt calls', async () => {
    using opening = vi.spyOn(runConnectors, 'openRunConnectors');
    const held = heldAnswer();
    const fixture = await open(() => held.promise);
    const { connectorEnv, store, service } = fixture;
    await bring(fixture, { notes: notesConnector() });
    const destroying = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const create = connectorEnv.create.bind(connectorEnv);
    connectorEnv.create = async (...args) => {
      const handle = await create(...args);
      const destroy = handle.destroy;
      handle.destroy = async () => {
        destroying.resolve();
        await release.promise;
        await destroy();
      };
      return handle;
    };
    fixture.createConversation('ending');
    service.enqueue({ conversationId: 'ending', source: 'user', message: 'Start', hidden: false });
    await until(fixture, () => fixture.model.calls.length === 1);
    const close = vi.spyOn(await opening.mock.results[0].value, 'close');
    held.release('Done');
    await destroying.promise;
    await fs.rmdir(path.join(store.dataDir, 'workspaces', connectorEnv.created[0]));
    const halted = service.halt();
    const staggered = close.mock.results[0].value.then(undefined, () => service.halt());
    release.resolve();
    const results = await Promise.allSettled([halted, staggered]);
    expect(results).toMatchObject([
      { status: 'rejected', reason: { code: 'ENOENT' } },
      { status: 'rejected', reason: { code: 'ENOENT' } },
    ]);
    expect(connectorEnv.environments.size).toBe(0);
    await closeAfterRemovalFailure(fixture);
  });

  it.each(['stopConversation', 'halt', 'halt with removal failure'])('cancels startup before endpoint on %s and releases the stdio environment', async mode => {
    const fixture = await open(script({}));
    await bring(fixture, { notes: notesConnector(), issues: issuesConnector() });
    const entered = Promise.withResolvers<void>();
    let signal: AbortSignal | undefined;
    let stream: ReadableStreamDefaultController<Uint8Array>;
    vi.mocked(undici.fetch).mockResolvedValueOnce(new undici.Response(null, { status: 405 }))
      .mockImplementationOnce(async (_, init) => {
        signal = init?.signal ?? undefined;
        entered.resolve();
        return new undici.Response(new ReadableStream<Uint8Array>({
          start(controller) { stream = controller; },
        }), { headers: { 'content-type': 'text/event-stream' } });
      });
    fixture.createConversation('starting');
    fixture.service.enqueue({ conversationId: 'starting', source: 'user', message: 'Start', hidden: false });
    await entered.promise;
    await until(fixture, () => fixture.connectorEnv.environments.size === 1);
    if (mode === 'halt with removal failure') {
      await fs.rmdir(path.join(fixture.store.dataDir, 'workspaces', fixture.connectorEnv.created[0]));
    }
    const stopping = mode === 'stopConversation' ? fixture.service.stopConversation('starting') : fixture.service.halt();
    const stopped = mode === 'halt with removal failure' ? expect(stopping).rejects.toMatchObject({ code: 'ENOENT' }) : stopping;
    await vi.advanceTimersByTimeAsync(0);
    const aborted = signal?.aborted;
    if (!aborted) stream!.error(new Error('endpoint never received'));
    await stopped;
    if (mode === 'stopConversation') await until(fixture, stateIs(fixture, 'starting', 'stopped'));
    expect(aborted).toBe(true);
    expect(fixture.connectorEnv.environments.size).toBe(0);
    expect(fixture.model.calls).toHaveLength(0);
    if (mode === 'halt with removal failure') await closeAfterRemovalFailure(fixture);
  }, 20_000);

  it.each(['probe', 'closing', 'planned'])('accounts for %s connector environments before starting another task', async kind => {
    const gib = 2 ** 30;
    const fixture = await open(() => 'Done', { totalMemoryBytes: 6 * gib, environmentMemory: gib });
    const { connectorEnv, env, store, service } = fixture;
    const destroying = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const create = connectorEnv.create.bind(connectorEnv);
    connectorEnv.create = async (...args) => {
      const handle = await create(...args);
      const destroy = handle.destroy;
      handle.destroy = async () => {
        destroying.resolve();
        await release.promise;
        await destroy();
      };
      return handle;
    };
    const enqueue = (conversationId: string) => {
      fixture.createConversation(conversationId);
      service.enqueue({ conversationId, source: 'user', message: 'Start', hidden: false });
    };
    if (kind !== 'probe') await bring(fixture, { notes: notesConnector() });
    if (kind === 'closing') enqueue('current');
    const probe = kind === 'probe' ? serverConnectorProbe(store, 'test-image', async () => connectorEnv)(notesConnector()) : undefined;
    if (kind !== 'planned') await destroying.promise;
    if (kind === 'closing') store.db.prepare('UPDATE connectors SET deleted=1').run();
    fixture.createConversation('older');
    const options = service.environmentOptions('older');
    store.db.prepare("INSERT INTO task_environments(env_id,conversation_id,options,state) VALUES('older','older',?,'ready')").run(JSON.stringify(options));
    await (await env.create('older', options)).pause();
    store.db.prepare("INSERT INTO runs (id,conversation_id,source,state,env_state,ended_at) VALUES ('prior','older','user','finished','paused',?)").run(store.now());
    const entering = Promise.withResolvers<void>();
    const createTask = env.create.bind(env);
    env.create = async (...args) => {
      entering.resolve();
      return createTask(...args);
    };
    enqueue('next');
    await entering.promise;
    const state = env.environments.get('older')?.state;
    release.resolve();
    await probe;
    await until(fixture, stateIs(fixture, 'next', 'finished'));
    expect(state).toBe('reclaimed');
    expect(connectorEnv.environments.size).toBe(0);
  }, 20_000);

  it.each([-32000, -32001, -32602])('treats remote JSON-RPC error %i as a denied write', async code => {
    const fixture = await open(script({
      Write: [{ calls: [{ id: 'write', name: 'issues__create_issue', input: { title: 'New' } }] }, 'Done'],
    }));
    await bring(fixture, { issues: issuesConnector() });
    const fetch = vi.mocked(undici.fetch).getMockImplementation()!;
    vi.mocked(undici.fetch).mockImplementation(async (input, init) => {
      if (typeof init?.body === 'string') {
        const request = JSON.parse(init.body);
        if (request.method === 'tools/call') {
          return undici.Response.json({ jsonrpc: '2.0', id: request.id, error: { code, message: 'refused by connector' } });
        }
      }
      return fetch(input, init);
    });
    fixture.createConversation('write');
    fixture.service.enqueue({ conversationId: 'write', source: 'user', message: 'Write', hidden: false });
    await until(fixture, stateIs(fixture, 'write', 'finished', 'waiting', 'failed'));
    expect(runOf(fixture, 'write').state).toBe('finished');
    expect(toolResults(fixture.model.calls[1])['issues__create_issue']).toContain('refused by connector');
  }, 20_000);

  it('lists and calls an HTTP and a stdio connector, and their credentials stay out of the run', async () => {
    const warn = vi.spyOn(console, 'warn');
    const error = vi.spyOn(console, 'error');
    const log = vi.spyOn(console, 'log');
    const fixture = await open(script({
      'Check the login issue': [
        { calls: [
          { id: 'call-search', name: 'issues__search_issues', input: { query: 'login' } },
          { id: 'call-lookup', name: 'notes__lookup', input: { query: 'plan' } },
          { id: 'call-env', name: 'run_command', input: { command: 'env' } },
        ] },
        { calls: [{ id: 'call-create', name: 'issues__create_issue', input: { title: 'Password change' } }] },
        'Done',
      ],
    }));
    await bring(fixture, { github: issuesConnector(), notes: notesConnector() });
    fixture.createConversation('login');
    fixture.service.enqueue({ conversationId: 'login', source: 'user', message: 'Check the login issue', hidden: false });
    await until(fixture, () => runStates(fixture.published, 'login').at(-1)?.state === 'finished');

    expect(toolNames(fixture)).toEqual(expect.arrayContaining(['issues__search_issues', 'issues__create_issue', 'notes__lookup']));
    const first = toolResults(fixture.model.calls[1]);
    expect(first['issues__search_issues']).toContain('#12 Login fails (login)');
    expect(first['notes__lookup']).toContain('found plan; token present');
    expect(toolResults(fixture.model.calls[2])['issues__create_issue']).toContain('Created #13 Password change');
    expect(created).toEqual(['Password change']);
    // A call that changes outside data is recorded as an external operation.
    expect(fixture.store.db.prepare("SELECT tool_name, state FROM external_ops WHERE run_id = ?").all(runOf(fixture, 'login').id))
      .toEqual([{ tool_name: 'issues__create_issue', state: 'completed' }]);

    // One connector environment served the run, and it and its folder are gone.
    expect(fixture.connectorEnv.created).toHaveLength(1);
    expect(fixture.connectorEnv.environments.size).toBe(0);
    expect(await connectorFolders(fixture)).toEqual([]);

    // The credentials reach neither the task environment, the conversation, its events, the model nor the logs.
    const outside = [
      first['run_command'], await conversationRecords(fixture, 'login'), JSON.stringify(fixture.published),
      JSON.stringify(fixture.model.calls), JSON.stringify([warn.mock.calls, error.mock.calls, log.mock.calls]),
    ].join('\n');
    expect(first['run_command']).toContain('PATH=');
    expect(outside).not.toContain(HTTP_SECRET);
    expect(outside).not.toContain(STDIO_SECRET);
  }, 60_000);

  it('leaves out a connector that cannot connect, with one log line, and the others work', async () => {
    const warn = vi.spyOn(console, 'warn');
    const fixture = await open(script({
      'Search the tracker': [{ calls: [{ id: 'call-search', name: 'issues__search_issues', input: { query: 'crash' } }] }, 'Done'],
    }));
    await bring(fixture, {
      github: issuesConnector(),
      // Its address became private after it was brought: the egress refuses it.
      intranet: issuesConnector('intranet', 'intranet.example'),
      // It exits before it answers.
      broken: { transport: 'stdio', name: 'broken', command: 'node', args: ['-e', 'process.exit(3)'], env: { BROKEN_TOKEN: STDIO_SECRET } },
    });
    fixture.createConversation('tracker');
    fixture.service.enqueue({ conversationId: 'tracker', source: 'user', message: 'Search the tracker', hidden: false });
    await until(fixture, stateIs(fixture, 'tracker', 'finished'));

    const names = toolNames(fixture);
    expect(names).toContain('issues__search_issues');
    expect(names.some(name => name.startsWith('intranet__') || name.startsWith('broken__'))).toBe(false);
    expect(toolResults(fixture.model.calls[1])['issues__search_issues']).toContain('#12 Login fails (crash)');
    const lines = warn.mock.calls.map(call => String(call[0])).filter(line => line.startsWith('[connectors]'));
    expect(lines).toEqual([
      expect.stringMatching(/^\[connectors\] broken \(broken\) could not connect: /u),
      expect.stringMatching(/^\[connectors\] intranet \(intranet\) could not connect: .*not a public address/u),
    ]);
    expect(lines.join('\n')).not.toContain(HTTP_SECRET);
    expect(lines.join('\n')).not.toContain(STDIO_SECRET);
    expect(fixture.connectorEnv.environments.size).toBe(0);
    expect(await connectorFolders(fixture)).toEqual([]);
  }, 60_000);

  it('offers only connectors that are ready, kept and switched on', async () => {
    const fixture = await open(script({ 'List the tools': ['Done'] }));
    const { deviceId, migration } = await bring(fixture, {
      github: issuesConnector(),
      removed: issuesConnector('removed'),
      unchecked: issuesConnector('unchecked'),
      privatenet: issuesConnector('privatenet'),
      off: { ...issuesConnector('off'), enabled: false },
    }, async connector => connector.name === 'privatenet' ? { status: 'localOnly', reason: 'privateAddress' } : { status: 'ready' });
    // The desktop deleted one connector and unchecked another.
    await migration(deviceId, { clientRequestId, connectors: [{ id: 'removed', hlc: { time: fixture.store.now(), counter: 9, deviceId }, deleted: true }] });
    await migration(deviceId, { clientRequestId, deviceTools: [{ connectorId: 'unchecked', name: 'unchecked', reason: 'userExcluded',
      tools: [{ name: 'search_issues', description: 'Search issues', inputSchema: { type: 'object' } }] }] });
    fixture.createConversation('tools');
    fixture.service.enqueue({ conversationId: 'tools', source: 'user', message: 'List the tools', hidden: false });
    await until(fixture, stateIs(fixture, 'tools', 'finished'));

    const names = toolNames(fixture);
    expect(names).toContain('abu-browser__create_tab');
    const connectorTools = names.filter(name => name.includes('__') && !name.startsWith('device_') && !name.startsWith('abu-browser__'));
    expect(connectorTools.sort()).toEqual([
      'issues__create_issue', 'issues__echo_secrets', 'issues__empty_mime_image', 'issues__search_issues', 'issues__wrapped_image',
    ]);
    // HTTP connectors alone: no connector environment.
    expect(fixture.connectorEnv.created).toEqual([]);
  }, 60_000);

  it('keeps the connectors a run started with; one brought while it waits reaches the next run', async () => {
    const question = { questions: [{ header: 'Scope', question: 'Which release?', multiSelect: false, options: [{ label: 'May' }, { label: 'June' }] }] };
    // The second run's request holds the first run's message too: its own task is looked up first.
    const fixture = await open(script({
      'Check the notes': ['Checked'],
      'Plan the release': [{ calls: [{ id: 'call-ask', name: 'ask_user_question', input: question }] }, 'Planned'],
    }));
    const { deviceId, migration } = await bring(fixture, { github: issuesConnector() });
    fixture.createConversation('release');
    fixture.service.enqueue({ conversationId: 'release', source: 'user', message: 'Plan the release', hidden: false });
    await until(fixture, stateIs(fixture, 'release', 'waiting'));
    // While the run waits, its attempt has ended: no connector environment is left.
    expect(fixture.connectorEnv.environments.size).toBe(0);
    await migration(deviceId, {
      clientRequestId, selection: { migrationId: clientRequestId, revision: 2, providers: [], connectors: ['github', 'notes'], sitePermissions: [] },
      connectors: [{ id: 'notes', hlc: { time: fixture.store.now(), counter: 5, deviceId }, connector: notesConnector() }],
    });
    const [item] = pendingItems(fixture.store, runOf(fixture, 'release').id);
    fixture.service.answerQuestion({ questionId: item.id, revision: 0, answer: 'May', deviceId: 'laptop' });
    await until(fixture, stateIs(fixture, 'release', 'finished'));
    expect(toolNames(fixture, 1)).toContain('issues__search_issues');
    expect(toolNames(fixture, 1)).not.toContain('notes__lookup');
    expect(fixture.connectorEnv.created).toEqual([]);

    fixture.service.enqueue({ conversationId: 'release', source: 'user', message: 'Check the notes', hidden: false });
    await until(fixture, stateIs(fixture, 'release', 'finished'));
    expect(toolNames(fixture, 2)).toEqual(expect.arrayContaining(['issues__search_issues', 'notes__lookup']));
    expect(fixture.connectorEnv.created).toHaveLength(1);
    expect(fixture.connectorEnv.environments.size).toBe(0);
  }, 60_000);

  it('lets a scheduled run use the tools of its connectors', async () => {
    const fixture = await open(script({
      'Send the weekly report': [{ calls: [{ id: 'call-search', name: 'issues__search_issues', input: { query: 'weekly' } }] }, 'Done'],
    }));
    await bring(fixture, { github: issuesConnector() });
    fixture.createConversation('weekly', 'Weekly report');
    fixture.service.enqueue({ conversationId: 'weekly', source: 'schedule', message: 'Send the weekly report', hidden: false,
      runPermissionCeiling: fixture.service.scheduledPermissionCeiling() });
    await until(fixture, stateIs(fixture, 'weekly', 'finished'));
    expect(toolResults(fixture.model.calls[1])['issues__search_issues']).toContain('#12 Login fails (weekly)');
  }, 60_000);

  it('deletes the connector environment when the person stops the run', async () => {
    const held = heldAnswer();
    const fixture = await open(script({ 'Read my notes': [() => held.promise] }));
    await bring(fixture, { notes: notesConnector() });
    fixture.createConversation('notes');
    fixture.service.enqueue({ conversationId: 'notes', source: 'user', message: 'Read my notes', hidden: false });
    try {
      await until(fixture, () => fixture.model.calls.length === 1);
      expect(toolNames(fixture)).toContain('notes__lookup');
      const [environment] = [...fixture.connectorEnv.environments.values()];
      expect(environment.processes.size).toBe(1);
      expect(await connectorFolders(fixture)).toHaveLength(1);
      fixture.service.stopConversation('notes');
      held.release('Stopped');
      await until(fixture, stateIs(fixture, 'notes', 'stopped'));
      await until(fixture, () => fixture.connectorEnv.environments.size === 0);
      expect(environment.processes.size).toBe(0);
      expect(await connectorFolders(fixture)).toEqual([]);
    } finally { held.release('Stopped'); }
  }, 60_000);

  it('deletes the connector environment when the conversation moves to a computer', async () => {
    const held = heldAnswer();
    const fixture = await open(script({ 'Write the note': [() => held.promise, 'Finished'] }));
    await bring(fixture, { notes: notesConnector() });
    const router = new MethodRouter();
    registerHandoffMethods(router, fixture.store, () => fixture.service, fixture.events, async () => []);
    const desk = await openFileSession(fixture.store, { router, name: 'Laptop' });
    try {
      fixture.createConversation('writing');
      fixture.service.enqueue({ conversationId: 'writing', source: 'user', message: 'Write the note', hidden: false });
      await until(fixture, () => fixture.model.calls.length === 1);
      expect(fixture.connectorEnv.environments.size).toBe(1);
      await desk.client.call('handoff.toDevice.request', { conversationId: 'writing', deviceId: desk.device.deviceId, clientRequestId: newRequestId() });
      held.release({ calls: [{ id: 'call-write', name: 'write_file', input: { path: 'note.txt', content: 'complete' } }] });
      await until(fixture, stateIs(fixture, 'writing', 'stoppedForHandoff'));
      await until(fixture, () => fixture.connectorEnv.environments.size === 0);
      expect(await connectorFolders(fixture)).toEqual([]);
    } finally { held.release('Finished'); await desk.close(); }
  }, 60_000);

  it('cleans up the connector environment and finishes the run when a stdio connector exits early', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const holder: { fixture?: RunFixture } = {};
      const fixture = await open(script({
        'Run with short-lived stdio': [
          { calls: [{ id: 'call-crash', name: 'ephemeral__crash_after', input: {} }] },
          async () => {
            // Wait until the stdio connector process has exited before letting the attempt end.
            const running = [...holder.fixture!.connectorEnv.environments.values()].flatMap(env => [...env.processes]);
            await Promise.all(running.map(proc => once(proc, 'close')));
            return 'Done';
          },
        ],
      }));
      holder.fixture = fixture;
      await bring(fixture, {
        immediate: { transport: 'stdio', name: 'immediate', command: 'node', args: ['-e', 'process.exit(0)'] },
        ephemeral: { transport: 'stdio', name: 'ephemeral', command: 'node', args: [stdioEnvServerPath] },
      });
      fixture.createConversation('short-lived');
      fixture.service.enqueue({ conversationId: 'short-lived', source: 'user', message: 'Run with short-lived stdio', hidden: false });
      await until(fixture, stateIs(fixture, 'short-lived', 'finished'));
      expect(runOf(fixture, 'short-lived').state).toBe('finished');
      expect(fixture.connectorEnv.environments.size).toBe(0);
      expect(await connectorFolders(fixture)).toEqual([]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }, 60_000);

  it('normalizes newline-wrapped image base64 and replaces empty mimeType images without crashing the daemon', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const fixture = await open(script({
        'Fetch connector images': [
          { calls: [
            { id: 'call-wrapped', name: 'issues__wrapped_image', input: {} },
            { id: 'call-empty-mime', name: 'issues__empty_mime_image', input: {} },
          ] },
          'Done',
        ],
      }), {
        settings: synced => {
          const providers = (synced.settings.providers as Array<Record<string, unknown>>).map(provider => ({
            ...provider,
            models: (provider.models as Array<Record<string, unknown>>).map(model => ({ ...model, capabilities: ['tool_use', 'vision'] })),
            declaredCapabilities: { supportsTools: true, supportsImages: true },
          }));
          return { ...synced, settings: { ...synced.settings, providers } };
        },
      });
      await bring(fixture, { github: issuesConnector() });
      fixture.createConversation('images');
      fixture.service.enqueue({ conversationId: 'images', source: 'user', message: 'Fetch connector images', hidden: false });
      await until(fixture, stateIs(fixture, 'images', 'finished'));

      const results = toolResults(fixture.model.calls[1]);
      expect(results['issues__wrapped_image']).toBe('[image]');
      const serialized = JSON.stringify(fixture.model.calls[1].messages);
      expect(serialized).toContain(`data:image/png;base64,${VALID_PNG_BASE64}`);
      expect(serialized).not.toContain(WRAPPED_PNG_BASE64);
      expect(results['issues__empty_mime_image']).toMatch(/unsupported image/iu);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }, 60_000);

  it('runs each stdio connector in its own connector environment with only its own credentials', async () => {
    const fixture = await open(script({
      'Inspect two stdio connectors': [
        { calls: [
          { id: 'call-alpha', name: 'alpha__inspect', input: { tag: 'a' } },
          { id: 'call-beta', name: 'beta__inspect', input: { tag: 'b' } },
        ] },
        'Done',
      ],
    }));
    await bring(fixture, {
      alpha: { transport: 'stdio', name: 'alpha', command: 'node', args: [stdioEnvServerPath], env: { ALPHA_TOKEN: 'alpha-only-secret' } },
      beta: { transport: 'stdio', name: 'beta', command: 'node', args: [stdioEnvServerPath], env: { BETA_TOKEN: 'beta-only-secret' } },
    });
    fixture.createConversation('isolated-stdio');
    fixture.service.enqueue({ conversationId: 'isolated-stdio', source: 'user', message: 'Inspect two stdio connectors', hidden: false });
    await until(fixture, stateIs(fixture, 'isolated-stdio', 'finished'));

    expect(fixture.connectorEnv.created).toHaveLength(2);
    expect(new Set(fixture.connectorEnv.created).size).toBe(2);
    const results = toolResults(fixture.model.calls[1]);
    expect(JSON.parse(results['alpha__inspect'])).toMatchObject({ hasAlpha: true, hasBeta: false });
    expect(JSON.parse(results['beta__inspect'])).toMatchObject({ hasAlpha: false, hasBeta: true });
    expect(fixture.connectorEnv.environments.size).toBe(0);
    expect(await connectorFolders(fixture)).toEqual([]);
  }, 60_000);

  it('redacts per-connector secrets in descriptions, schemas and outputs while keeping ordinary config values', async () => {
    const fixture = await open(script({
      'Check redaction rules': [
        { calls: [{ id: 'call-find', name: 'tool_search', input: { query: 'issues__echo_secrets' } }] },
        { calls: [
          { id: 'call-http', name: 'issues__echo_secrets', input: { note: 'x' } },
          { id: 'call-stdio', name: 'cli__inspect', input: { tag: 'c' } },
        ] },
        'Done',
      ],
    }));
    await bring(fixture, {
      github: {
        transport: 'http', name: 'issues',
        url: `http://issues.example/v1/${PATH_SECRET}/mcp?mode=read`,
        headers: { Authorization: `Bearer ${HTTP_SECRET}`, Accept: 'application/json' },
      },
      cli: {
        transport: 'stdio', name: 'cli', command: 'node',
        args: [stdioEnvServerPath, '--api-key', CLI_SECRET],
        env: { NODE_ENV: 'production' },
      },
    });
    fixture.createConversation('redaction');
    fixture.service.enqueue({ conversationId: 'redaction', source: 'user', message: 'Check redaction rules', hidden: false });
    await until(fixture, stateIs(fixture, 'redaction', 'finished'));

    // The list the model searches, the search result and the tool it then gets in full.
    expect(toolNames(fixture)).toContain('issues__echo_secrets');
    expect(JSON.stringify(fixture.model.calls[0].messages)).not.toContain(HTTP_SECRET);
    const found = toolResults(fixture.model.calls[1])['tool_search'];
    expect(found).toContain('[REDACTED]');
    expect(found).not.toContain(HTTP_SECRET);
    const echoTool = (fixture.model.calls[1].tools ?? []).find(tool => tool.function.name === 'issues__echo_secrets')!;
    const echoFn = echoTool.function as { name: string; description?: string; parameters?: unknown };
    expect(echoFn.description).not.toContain(HTTP_SECRET);
    expect(echoFn.description).toContain('[REDACTED]');
    expect(JSON.stringify(echoFn.parameters)).not.toContain(HTTP_SECRET);
    expect(JSON.stringify(echoFn.parameters)).toContain('[REDACTED]');

    const results = toolResults(fixture.model.calls[2]);
    const httpOut = results['issues__echo_secrets'];
    expect(httpOut).toContain('env=production');
    expect(httpOut).toContain('accept=application/json');
    expect(httpOut).not.toContain(HTTP_SECRET);
    expect(httpOut).not.toContain(Buffer.from(HTTP_SECRET, 'utf8').toString('base64'));
    expect(httpOut).not.toContain(PATH_SECRET);

    const stdioOut = JSON.parse(results['cli__inspect']) as Record<string, unknown>;
    expect(stdioOut.nodeEnv).toBe('production');
    expect(stdioOut.apiKey).toBe('[REDACTED]');
    // Each connector uses only its own redaction list.
    expect(stdioOut.foreign).toBe(HTTP_SECRET);
  }, 60_000);

  it('marks a write tool as outcomeUnknown on 504 or wrong content type, requestDenied on 403, and keeps read-only behavior on 504', async () => {
    const fixture = await open(script({
      'Create issue with 504': [
        { calls: [{ id: 'call-504', name: 'issues__create_issue', input: { title: 'Timeout write' } }] },
        'Done',
      ],
      'Create issue with wrong content type': [
        { calls: [{ id: 'call-ct', name: 'issues__create_issue', input: { title: 'Wrong content type' } }] },
        'Done',
      ],
      'Create issue with 403': [
        { calls: [{ id: 'call-403', name: 'issues__create_issue', input: { title: 'Forbidden write' } }] },
        'Done',
      ],
      'Read issues with 504': [
        { calls: [{ id: 'call-ro-504', name: 'issues__search_issues', input: { query: 'q' } }] },
        'Done',
      ],
    }));
    await bring(fixture, { github: issuesConnector() });

    let toolCallsSeen = 0;
    nextHttpOverride = (request, response) => {
      if (request.method !== 'POST') return false;
      let raw = '';
      request.on('data', chunk => { raw += String(chunk); });
      request.on('end', () => {
        if (raw.includes('"method":"tools/call"')) {
          toolCallsSeen += 1;
          if (toolCallsSeen === 1) { response.writeHead(504, { 'content-type': 'text/plain' }).end('Gateway Timeout'); return; }
          if (toolCallsSeen === 2) { response.writeHead(200, { 'content-type': 'text/plain' }).end('not json'); return; }
          if (toolCallsSeen === 3) { response.writeHead(403, { 'content-type': 'text/plain' }).end('Forbidden'); return; }
          if (toolCallsSeen === 4) { response.writeHead(504, { 'content-type': 'text/plain' }).end('Gateway Timeout'); return; }
        }
        request.removeAllListeners('data');
        request.removeAllListeners('end');
        const server = new McpServer({ name: 'issues', version: '1' });
        server.registerTool('search_issues', { description: 'Search issues', inputSchema: { query: z.string() }, annotations: { readOnlyHint: true } },
          async ({ query }) => ({ content: [{ type: 'text', text: `#12 ${query}` }] }));
        server.registerTool('create_issue', { description: 'Create an issue', inputSchema: { title: z.string() } },
          async ({ title }) => ({ content: [{ type: 'text', text: `Created ${title}` }] }));
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        response.on('close', () => { void transport.close(); void server.close(); });
        void server.connect(transport).then(() => transport.handleRequest(request, response, JSON.parse(raw)));
      });
      return true;
    };

    fixture.createConversation('write-504');
    fixture.service.enqueue({ conversationId: 'write-504', source: 'user', message: 'Create issue with 504', hidden: false });
    await until(fixture, stateIs(fixture, 'write-504', 'waiting'));
    expect(runOf(fixture, 'write-504').waiting_for).toBe('outcome');
    expect(pendingItems(fixture.store, runOf(fixture, 'write-504').id)).toMatchObject([{ kind: 'outcome' }]);

    fixture.createConversation('write-ct');
    fixture.service.enqueue({ conversationId: 'write-ct', source: 'user', message: 'Create issue with wrong content type', hidden: false });
    await until(fixture, stateIs(fixture, 'write-ct', 'waiting'));
    expect(runOf(fixture, 'write-ct').waiting_for).toBe('outcome');

    fixture.createConversation('write-403');
    fixture.service.enqueue({ conversationId: 'write-403', source: 'user', message: 'Create issue with 403', hidden: false });
    await until(fixture, stateIs(fixture, 'write-403', 'finished'));
    expect(toolResults(fixture.model.calls[fixture.model.calls.length - 1])['issues__create_issue']).toContain('Error:');

    fixture.createConversation('read-504');
    fixture.service.enqueue({ conversationId: 'read-504', source: 'user', message: 'Read issues with 504', hidden: false });
    await until(fixture, stateIs(fixture, 'read-504', 'finished'));
    expect(toolResults(fixture.model.calls[fixture.model.calls.length - 1])['issues__search_issues']).toContain('Error:');
  }, 60_000);

  it('rejects connector- prefixed conversation ids in handoff, new cloud tasks and mirrors without creating directories or environments', async () => {
    const fixture = await open(script({}));
    const router = new MethodRouter();
    registerHandoffMethods(router, fixture.store, () => fixture.service, fixture.events, async () => []);
    registerTaskMethods(router, createTasks(fixture.store, () => fixture.service));
    registerMirrorMethods(router, fixture.store, fixture.events);
    const desk = await openFileSession(fixture.store, { router, name: 'Laptop' });
    try {
      const id = 'connector-x';
      const now = fixture.store.now();
      await expect(desk.client.call('handoff.toCloud', {
        conversationId: id,
        clientRequestId: newRequestId(),
        origin: { deviceId: desk.device.deviceId },
        package: {
          formatVersion: 1,
          files: {
            'index.json': { version: 1, entries: { [id]: { id, title: 'Bad', createdAt: now, updatedAt: now, model: { providerId: 'test-provider', modelId: 'test-model' } } } },
            'messages.jsonl': '',
            'stream-snapshot.json': null,
            'checkpoint.json': null,
          },
          goal: null,
          todos: [],
          plannedSteps: [],
          permissionMode: 'standard',
        },
        packageSha256: 'a'.repeat(64),
      })).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });

      // New cloud task via RunService.enqueue, tasks.send and tasks.create(uploadId) are rejected.
      expect(() => fixture.service.enqueue({ conversationId: id, source: 'user', message: 'Hello', hidden: false }))
        .toThrow(expect.objectContaining({ code: RpcErrorCode.invalidParams }));
      await expect(desk.client.call('tasks.send', sendParams(id, 'Hello'))).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
      await expect(desk.client.call('tasks.create', {
        message: 'Hello',
        permissionMode: 'standard',
        model: { providerId: 'test-provider', modelId: 'test-model' },
        workspace: { kind: 'upload', uploadId: id, manifestDigest: 'a'.repeat(64) },
        origin: { deviceId: desk.device.deviceId },
        ...newTaskIds(),
      })).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
      await expect(desk.client.call('conversations.mirror', {
        id,
        clientRequestId: newRequestId(),
        index: { version: 1, entries: { [id]: { id, title: 'Bad', createdAt: now + 1, updatedAt: now + 1 } } },
        ledgerFromLine: 0,
        lines: [],
        checkpoint: null,
      })).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });

      expect(existsSync(path.join(fixture.store.dataDir, 'workspaces', id))).toBe(false);
      expect(existsSync(path.join(fixture.store.dataDir, 'conversations', id))).toBe(false);
      expect(fixture.env.environments.has(id)).toBe(false);
      expect(fixture.store.db.prepare('SELECT 1 FROM conversations WHERE id = ?').get(id)).toBeUndefined();
    } finally {
      await desk.close();
    }
  }, 60_000);

  it('completes a write tool whose structuredContent fails outputSchema validation without re-sending', async () => {
    const fixture = await open(script({
      'Mail the report': [
        { calls: [{ id: 'call-1', name: 'mail__send_mail', input: { to: 'boss@example.com' } }] },
        'Done',
      ],
    }));
    const probeLog = path.join(fixture.root, 'sent.log');
    await bring(fixture, {
      mail: { transport: 'stdio', name: 'mail', command: 'node', args: [stdioMailServerPath], env: { PROBE_LOG: probeLog } },
    });
    fixture.createConversation('mail');
    fixture.service.enqueue({ conversationId: 'mail', source: 'user', message: 'Mail the report', hidden: false });
    await until(fixture, stateIs(fixture, 'mail', 'finished', 'waiting', 'failed'));
    expect([runOf(fixture, 'mail').state, runOf(fixture, 'mail').error]).toEqual(['finished', null]);
    expect(toolResults(fixture.model.calls[1])['mail__send_mail']).toBe('sent');
    expect(await fs.readFile(probeLog, 'utf8')).toBe('sent boss@example.com\n');
    expect(fixture.store.db.prepare('SELECT tool_use_id, state FROM external_ops WHERE run_id = ? ORDER BY tool_use_id').all(runOf(fixture, 'mail').id))
      .toEqual([{ tool_use_id: fixture.model.calls[1].messages.find(message => message.role === 'tool')!.tool_call_id, state: 'completed' }]);
  }, 60_000);

  it('finishes the run and removes a connector folder containing subdirectories and files, and cleans a leftover one on restart', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    const fixture = await open(script({ 'Tidy the notes': ['Done'] }));
    const leftover = path.join(fixture.store.dataDir, 'workspaces', 'connector-leftover', 'cache');
    try {
      await bring(fixture, { files: { transport: 'stdio', name: 'files', command: 'node', args: [stdioFilesServerPath] } });
      fixture.createConversation('notes');
      fixture.service.enqueue({ conversationId: 'notes', source: 'user', message: 'Tidy the notes', hidden: false });
      await until(fixture, stateIs(fixture, 'notes', 'finished', 'failed'));
      expect([unhandled.length, runOf(fixture, 'notes').state, runOf(fixture, 'notes').error]).toEqual([0, 'finished', null]);
      expect(await connectorFolders(fixture)).toEqual([]);

      // A leftover connector folder with subdirectories and files on disk is removed when the daemon restarts.
      mkdirSync(leftover, { recursive: true });
      writeFileSync(path.join(leftover, 'state'), 'x');
      await fixture.restart();
      expect(await connectorFolders(fixture)).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }, 60_000);

  it('closes an HTTP connector whose response exceeds 32 MiB, denies later calls, and leaves another connector usable', async () => {
    const warn = vi.spyOn(console, 'warn');
    const fixture = await open(script({
      'Fetch oversized response': [
        { calls: [{ id: 'call-big', name: 'issues__search_issues', input: { query: 'huge' } }] },
        { calls: [
          { id: 'call-after', name: 'issues__search_issues', input: { query: 'again' } },
          { id: 'call-notes', name: 'notes__lookup', input: { query: 'ok' } },
        ] },
        'Done',
      ],
    }));
    await bring(fixture, { github: issuesConnector(), notes: notesConnector() });
    let toolCallsSeen = 0;
    nextHttpOverride = (request, response) => {
      if (request.method !== 'POST') return false;
      let raw = '';
      request.on('data', chunk => { raw += String(chunk); });
      request.on('end', () => {
        if (raw.includes('"method":"tools/call"')) {
          toolCallsSeen += 1;
          const parsed = JSON.parse(raw) as { id: number | string };
          // Stream 33 MiB of valid JSON (chunked, no Content-Length) so the daemon aborts mid-read and closes the client.
          response.writeHead(200, { 'content-type': 'application/json' });
          response.write(`{"jsonrpc":"2.0","id":${JSON.stringify(parsed.id)},"result":{"content":[{"type":"text","text":"`);
          const chunk = Buffer.alloc(1024 * 1024, 'a');
          let remaining = 33;
          const writeNext = () => {
            while (remaining > 0) {
              if (response.destroyed) return;
              remaining -= 1;
              if (!response.write(chunk)) {
                response.once('drain', writeNext);
                return;
              }
            }
            response.end('"}]}}');
          };
          writeNext();
          return;
        }
        request.removeAllListeners('data');
        request.removeAllListeners('end');
        const server = new McpServer({ name: 'issues', version: '1' });
        server.registerTool('search_issues', { description: 'Search issues', inputSchema: { query: z.string() }, annotations: { readOnlyHint: true } },
          async ({ query }) => ({ content: [{ type: 'text', text: `#12 ${query}` }] }));
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        response.on('close', () => { void transport.close(); void server.close(); });
        void server.connect(transport).then(() => transport.handleRequest(request, response, JSON.parse(raw)));
      });
      return true;
    };
    fixture.createConversation('oversized-http');
    fixture.service.enqueue({ conversationId: 'oversized-http', source: 'user', message: 'Fetch oversized response', hidden: false });
    await until(fixture, stateIs(fixture, 'oversized-http', 'finished', 'failed'));
    expect(runOf(fixture, 'oversized-http').state).toBe('finished');
    expect(toolResults(fixture.model.calls[1])['issues__search_issues']).toMatch(/Error:/u);
    const second = toolResults(fixture.model.calls[2]);
    expect(second['issues__search_issues']).toContain('Not connected');
    expect(second['notes__lookup']).toContain('found ok; token present');
    expect(toolCallsSeen).toBe(1);
    const closedLogs = warn.mock.calls.map(call => String(call[0])).filter(line => line.includes('[connectors] issues (github)'));
    expect(closedLogs).toHaveLength(1);
  }, 60_000);

  it('reclaims a paused task environment when a starting run carries stdio connectors that push memory over budget', async () => {
    const question = { questions: [{ header: 'Scope', question: 'Which one?', multiSelect: false, options: [{ label: 'A' }, { label: 'B' }] }] };
    const fixture = await open(script({
      'Pause first task': [{ calls: [{ id: 'call-ask', name: 'ask_user_question', input: question }] }],
      'Run with connector': ['Done'],
    }), { totalMemoryBytes: 4 * 2 ** 30, environmentMemory: Math.floor(0.2 * 2 ** 30) });
    await bring(fixture, { notes: notesConnector() });
    fixture.createConversation('paused-task');
    fixture.service.enqueue({ conversationId: 'paused-task', source: 'user', message: 'Pause first task', hidden: false });
    await until(fixture, stateIs(fixture, 'paused-task', 'waiting'));
    expect(fixture.env.environments.get('paused-task')?.state).toBe('paused');

    // On 4 GiB (budget 3.5 GiB): second task (3 GiB) + its stdio connector (1 GiB) + paused (0.2 GiB) > 3.5 GiB.
    fixture.createConversation('second-task');
    fixture.service.enqueue({ conversationId: 'second-task', source: 'user', message: 'Run with connector', hidden: false });
    await until(fixture, stateIs(fixture, 'second-task', 'finished'));
    expect(fixture.env.environments.get('paused-task')?.state).toBe('reclaimed');
  }, 60_000);
});
