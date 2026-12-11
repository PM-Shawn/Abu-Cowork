import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import { isIP, type Socket } from 'node:net';
import { join } from 'node:path';
import { connect as connectTls } from 'node:tls';
import { Agent, fetch as undiciFetch } from 'undici';
import { Client } from '@modelcontextprotocol/sdk/client';
import { SSEClientTransport, SseError } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { WORKER_ERROR_CODES, type ServerToolDefinition } from '@abu/protocol/worker';
import { isAppOnlyTool } from '@/core/mcp/appResources';
import { coerceNumericArgs, describeMcpTool, toToolResult, type McpCallResult, type McpToolDescription } from '@/core/mcp/toolDefinition';
import type { ToolResult } from '@/types';
import type { EnvDriver, EnvHandle, ExecSession } from '../env/driver';
import type { EgressProxy } from '../env/egressProxy';
import { createNodeSecretRedactor } from '../worker/hosts/nodeSecretRedactor';
import {
  CONNECTOR_ENVIRONMENT_PREFIX, connectorEnvironment, PROBE_TIMEOUT_MS, startStdioConnector, stdioClient,
  type Connector, type HttpConnector, type StdioConnector,
} from './connectors';

// The connectors brought to the server, connected for one attempt of a run (tech plan §3.2:
// the daemon holds the MCP clients). HTTP connectors connect from the daemon through the
// egress dial of the task environment; stdio connectors run in one connector environment
// that the attempt owns. Credentials stay in the daemon and in that environment: the worker
// gets tool definitions and results.

/** The timeout of one tool call when the connector sets none, as on the desktop. */
const CALL_TIMEOUT_MS = 30_000;
/** Credential values shorter than this are left in error texts, where they would match ordinary words. */
const SECRET_MIN_LENGTH = 4;

export interface MigratedConnector { id: string; connector: Connector }

/** The driver of the connector environment: the probe's driver (envctl or Docker). */
export interface ConnectorDriver {
  withProbeDirectories<T>(dataDir: string, envId: string, run: () => Promise<T>): Promise<T>;
  create(envId: string, opts: Parameters<EnvDriver['create']>[1], signal?: AbortSignal): Promise<EnvHandle>;
  /** The folders in the data directory where `withProbeDirectories` makes an environment's directories. */
  probeDirectories(dataDir: string): string[];
  /** The ids of the environments the driver holds that start with `prefix`, in any state. */
  listEnvironments(dataDir: string, prefix: string): Promise<string[]>;
  /** Deletes the environment `envId`, one that `listEnvironments` gave, in any state. */
  remove(envId: string): Promise<void>;
}
export type SelectConnectorDriver = (signal: AbortSignal, remaining: () => number, dataDir?: string) => Promise<ConnectorDriver | null | undefined>;

export interface RunConnectorOptions {
  connectors: readonly MigratedConnector[];
  /** Names the run already offers (its device tools); a connector tool never takes one. */
  taken: ReadonlySet<string>;
  /** The egress of the run's task environment, for HTTP connectors. */
  egress: () => EgressProxy;
  dataDir: string;
  imageVersion: string;
  select: SelectConnectorDriver;
  /** One line per connector that could not connect or tool that was left out. */
  log: (line: string) => void;
}

export interface RunConnectors {
  readonly tools: readonly ServerToolDefinition[];
  /** Fails with `requestDenied` or `outcomeUnknown` (protocol `connector.call`). */
  call(name: string, input: Record<string, unknown>): Promise<ToolResult>;
  /** Closes every connection and deletes the connector environment with its directory. */
  close(): Promise<void>;
}

interface Route {
  client: Client;
  tool: string;
  description: McpToolDescription;
  timeout: number;
}

interface Connection {
  client: Client;
  process?: ExecSession;
}

function secretsOf(connector: Connector): string[] {
  if (connector.transport === 'stdio') return Object.values(connector.env ?? {});
  const url = new URL(connector.url);
  return [...Object.values(connector.headers ?? {}), connector.url, url.username, url.password,
    ...[...url.searchParams.values()]].filter(Boolean);
}

/** Transport and protocol failures: the connector refused (it answered) or no answer came. */
function answered(error: unknown): boolean {
  if (error instanceof McpError) return error.code !== ErrorCode.ConnectionClosed && error.code !== ErrorCode.RequestTimeout;
  return error instanceof StreamableHTTPError || error instanceof SseError;
}

function failure(message: string, code: number): Error {
  return Object.assign(new Error(message), { code });
}

function portOf(url: { protocol: string; port: string }): number {
  return Number(url.port || (url.protocol === 'https:' ? 443 : 80));
}

/**
 * The fetch of one HTTP connector: each connection goes through the egress dial, so only a
 * public address is reached, and only the connector's own host, so a redirect elsewhere
 * carries none of its headers.
 */
function egressFetch(egress: EgressProxy, origin: URL): { fetch: FetchLike; agent: Agent } {
  const agent = new Agent({
    connect: (options, callback) => {
      const open = async (): Promise<Socket> => {
        if (options.hostname !== origin.hostname) throw new Error('The connector redirected to another host');
        const target = new URL(`${options.protocol}//${options.hostname}:${portOf(options)}`);
        const socket = await egress.open(target);
        if (!socket) throw new Error('The connector address is not a public address');
        if (target.protocol !== 'https:') return socket as Socket;
        const host = target.hostname.replace(/^\[|\]$/gu, '');
        const tls = connectTls({ socket, host, ...(isIP(host) ? {} : { servername: host }), ALPNProtocols: ['http/1.1'], rejectUnauthorized: true });
        await once(tls, 'secureConnect');
        return tls;
      };
      open().then(socket => callback(null, socket), (error: unknown) => callback(error instanceof Error ? error : new Error(String(error)), null));
    },
  });
  const fetch = ((input: string | URL, init?: RequestInit) =>
    undiciFetch(input, { ...(init as Parameters<typeof undiciFetch>[1]), dispatcher: agent })) as unknown as FetchLike;
  return { fetch, agent };
}

/**
 * Connects the run's connectors, each on its own: one that fails leaves a log line and no
 * tools, and the others and the run go on.
 */
/**
 * Deletes what connector environments an earlier daemon left behind: the environments and their
 * directories. Each belongs to one attempt or one probe, and a daemon that starts has neither.
 */
export async function removeLeftoverConnectors(dataDir: string, select: SelectConnectorDriver, log: (line: string) => void): Promise<void> {
  const end = performance.now() + PROBE_TIMEOUT_MS;
  const driver = await select(AbortSignal.timeout(PROBE_TIMEOUT_MS), () => Math.max(0, Math.ceil(end - performance.now())), dataDir);
  if (!driver) throw new Error('The connector environment driver did not answer, so leftover connector environments remain');
  for (const id of await driver.listEnvironments(dataDir, CONNECTOR_ENVIRONMENT_PREFIX)) {
    await driver.remove(id);
    log(`[connectors] removed connector environment ${id}, left by an earlier daemon`);
  }
  for (const base of driver.probeDirectories(dataDir)) {
    if (!existsSync(base)) continue;
    for (const name of await readdir(base)) {
      if (name.startsWith(CONNECTOR_ENVIRONMENT_PREFIX)) await rm(join(base, name), { recursive: true });
    }
  }
}

export async function openRunConnectors(options: RunConnectorOptions): Promise<RunConnectors> {
  const redactor = createNodeSecretRedactor();
  const enabled = options.connectors.filter(entry => entry.connector.enabled !== false);
  redactor.add(enabled.flatMap(entry => secretsOf(entry.connector)).filter(secret => secret.length >= SECRET_MIN_LENGTH));
  const stop = new AbortController();
  const opening = AbortSignal.any([stop.signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]);
  const end = performance.now() + PROBE_TIMEOUT_MS;
  const remaining = () => Math.max(0, Math.ceil(end - performance.now()));
  const connections: Connection[] = [];
  const agents: Agent[] = [];

  // The attempt's one connector environment, created for its first stdio connector.
  let environment: Promise<EnvHandle> | undefined;
  let lifetime: Promise<void> | undefined;
  let created = false;
  const released = Promise.withResolvers<void>();
  const connectorEnvironmentHandle = () => environment ??= (async () => {
    const driver = await options.select(opening, remaining, options.dataDir);
    if (!driver) throw new Error('This server runs no connector environments');
    const id = CONNECTOR_ENVIRONMENT_PREFIX + randomUUID();
    const handle = Promise.withResolvers<EnvHandle>();
    lifetime = driver.withProbeDirectories(options.dataDir, id, async () => {
      const env = await driver.create(id, connectorEnvironment(id, options.imageVersion), opening);
      created = true;
      handle.resolve(env);
      try {
        await released.promise;
      } finally {
        await env.destroy();
      }
    });
    // Before the environment exists its failure is each stdio connector's failure.
    lifetime.then(undefined, handle.reject);
    return handle.promise;
  })();

  async function connectStdio(connector: StdioConnector): Promise<Connection> {
    const env = await connectorEnvironmentHandle();
    const process = startStdioConnector(env, connector);
    const { client, transport } = stdioClient(process);
    connections.push({ client, process });
    await client.connect(transport, { signal: opening, timeout: remaining() });
    return { client, process };
  }

  async function connectHttp(connector: HttpConnector): Promise<Connection> {
    const url = new URL(connector.url);
    const { fetch, agent } = egressFetch(options.egress(), url);
    agents.push(agent);
    const transportOptions = { fetch, requestInit: connector.headers ? { headers: connector.headers } : undefined };
    // As on the desktop: Streamable HTTP, then the older SSE transport.
    const streamable = new Client({ name: 'Abu', version: '1.0.0' });
    connections.push({ client: streamable });
    const streamableError = await streamable.connect(new StreamableHTTPClientTransport(url, transportOptions), { signal: opening, timeout: remaining() })
      .then(() => undefined, (error: unknown) => error);
    if (streamableError === undefined) return { client: streamable };
    await streamable.close();
    const sse = new Client({ name: 'Abu', version: '1.0.0' });
    connections.push({ client: sse });
    await sse.connect(new SSEClientTransport(url, transportOptions), { signal: opening, timeout: remaining() }).then(undefined, (error: unknown) => {
      const text = (value: unknown) => value instanceof Error ? value.message : String(value);
      throw new Error(`StreamableHTTP: ${text(streamableError)}; SSE: ${text(error)}`, { cause: error });
    });
    return { client: sse };
  }

  async function connect(entry: MigratedConnector): Promise<{ entry: MigratedConnector; client: Client; tools: Awaited<ReturnType<Client['listTools']>>['tools'] }> {
    const { client } = entry.connector.transport === 'stdio' ? await connectStdio(entry.connector) : await connectHttp(entry.connector);
    const listed = await client.listTools(undefined, { signal: opening, timeout: remaining() });
    return { entry, client, tools: listed.tools };
  }

  const routes = new Map<string, Route>();
  const outcomes = await Promise.allSettled(enabled.map(connect));
  outcomes.forEach((outcome, index) => {
    const { id, connector } = enabled[index];
    if (outcome.status === 'rejected') {
      const reason = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
      options.log(`[connectors] ${connector.name} (${id}) could not connect: ${redactor.text(reason)}`);
      return;
    }
    for (const tool of outcome.value.tools) {
      const description = describeMcpTool(connector.name, tool);
      // App-only tools stay out of the model's tool table, as on the desktop.
      if (isAppOnlyTool(description.ui)) continue;
      if (options.taken.has(description.name) || routes.has(description.name)) {
        options.log(`[connectors] ${connector.name} (${id}) left out ${description.name}: another tool of the run has this name`);
        continue;
      }
      routes.set(description.name, { client: outcome.value.client, tool: tool.name, description, timeout: connector.timeout ?? CALL_TIMEOUT_MS });
    }
  });

  const tools: ServerToolDefinition[] = [...routes.values()].map(({ description }) => ({
    name: description.name,
    description: description.description,
    // The JSON copy drops the keys the MCP schema left undefined.
    inputSchema: JSON.parse(JSON.stringify(description.inputSchema)) as ServerToolDefinition['inputSchema'],
    location: 'server',
    externalEffect: description.externalEffect === 'none' ? 'none' : 'always',
  }));

  let closing: Promise<void> | undefined;
  return {
    tools,
    async call(name, input) {
      const route = routes.get(name);
      if (!route) throw failure(`This connector tool was not offered to the run: ${name}`, WORKER_ERROR_CODES.requestDenied);
      const result = await route.client.callTool(
        { name: route.tool, arguments: coerceNumericArgs(route.description, input) }, undefined, { timeout: route.timeout },
      ).then(undefined, (error: unknown) => {
        const reason = redactor.text(error instanceof Error ? error.message : String(error));
        const unknown = route.description.externalEffect !== 'none' && !answered(error);
        throw failure(`Tool call failed: ${reason}`, unknown ? WORKER_ERROR_CODES.outcomeUnknown : WORKER_ERROR_CODES.requestDenied);
      });
      return redactor.value(toToolResult(result as McpCallResult));
    },
    close() {
      return closing ??= (async () => {
        stop.abort();
        await Promise.all(connections.map(connection => connection.client.close()));
        await Promise.all(connections.map(connection => connection.process?.terminate()));
        await Promise.all(agents.map(agent => agent.close()));
        released.resolve();
        // A failure before the environment existed was each stdio connector's failure, logged above.
        await lifetime?.then(undefined, (error: unknown) => { if (created) throw error; });
      })();
    },
  };
}
