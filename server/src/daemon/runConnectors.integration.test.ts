import * as fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { connect } from 'node:net';
import path from 'node:path';
import { build } from 'esbuild';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { buildWorker } from '../../../scripts/build-worker.mjs';
import { EgressProxy } from '../env/egressProxy';
import { MethodRouter } from '../link/session';
import { registerDevice } from '../store/devices';
import { newRequestId } from '../testing/linkFixture';
import type { Connector, ConnectorProbe } from './connectors';
import { registerHandoffMethods } from './handoff';
import { createMigration } from './migration';
import { openFileSession } from './testing/fileServer';
import { pendingItems } from './waits';
import { heldAnswer, runOf, script, startRunFixture, stateIs, toolResults, until, type RunFixture } from './testing/runFixture';

// Runs with the connectors desktops brought to the server: real worker processes, a real
// MCP server over HTTP reached through the task environment's egress, and a real stdio MCP
// server started in a local stand-in for the connector environment.

const scratch = path.join(process.cwd(), '.agent', 'daemon-connector-tests');
const workerPath = path.join(scratch, 'worker.mjs');
const stdioServerPath = path.join(scratch, 'stdio-connector.cjs');
const HTTP_SECRET = 'http-secret-marker';
const STDIO_SECRET = 'stdio-secret-marker';
const PUBLIC_ADDRESS = '93.184.215.14';
const PRIVATE_ADDRESS = '10.20.30.40';
const clientRequestId = '00000000-0000-4000-8000-000000000001';

const fixtures: RunFixture[] = [];
let issues: Server;
let issuesPort: number;
let created: string[];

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
  // The HTTP connector: it answers only with its credential.
  issues = createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${HTTP_SECRET}`) { response.writeHead(401).end(); return; }
    const server = new McpServer({ name: 'issues', version: '1' });
    server.registerTool('search_issues', { description: 'Search issues', inputSchema: { query: z.string() }, annotations: { readOnlyHint: true } },
      async ({ query }) => ({ content: [{ type: 'text', text: `#12 Login fails (${query})` }] }));
    server.registerTool('create_issue', { description: 'Create an issue', inputSchema: { title: z.string() } },
      async ({ title }) => { created.push(title); return { content: [{ type: 'text', text: `Created #13 ${title}` }] }; });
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
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
});

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.close();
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

async function open(answer: Parameters<typeof startRunFixture>[0]['answer']): Promise<RunFixture> {
  const fixture = await startRunFixture({ workerPath, scratch, answer, egress });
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
  return (fixture.model.calls[index].tools ?? []).map(tool => tool.function.name);
}

describe('connectors in cloud runs', () => {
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
    await until(fixture, stateIs(fixture, 'login', 'finished'));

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

    const connectorTools = toolNames(fixture).filter(name => name.includes('__') && !name.startsWith('device_'));
    expect(connectorTools.sort()).toEqual(['issues__create_issue', 'issues__search_issues']);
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
});
