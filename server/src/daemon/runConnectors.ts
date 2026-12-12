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
import type { ToolResult, ToolResultContent } from '@/types';
import type { EnvDriver, EnvHandle, ExecSession } from '../env/driver';
import type { EgressProxy } from '../env/egressProxy';
import { createNodeSecretRedactor } from '../worker/hosts/nodeSecretRedactor';
import {
  CONNECTOR_ENVIRONMENT_PREFIX, connectorEnvironment, PROBE_TIMEOUT_MS, startStdioConnector, stdioClient,
  type Connector, type HttpConnector, type StdioConnector,
} from './connectors';

// The connectors brought to the server, connected for one attempt of a run (tech plan §3.1–3.2:
// the daemon holds the MCP clients). HTTP connectors connect from the daemon through the
// egress dial of the task environment; each stdio connector runs in its own connector
// environment that the attempt owns. Credentials stay in the daemon and in that environment:
// the worker gets redacted tool definitions and results.

/** The timeout of one tool call when the connector sets none, as on the desktop. */
const CALL_TIMEOUT_MS = 30_000;
/** Credential values shorter than this are left in texts, where they would match ordinary words. */
const SECRET_MIN_LENGTH = 4;
/** Values of at least this length are treated as credentials regardless of key name. */
const LONG_SECRET_MIN_LENGTH = 20;
const SENSITIVE_NAME = /(key|token|secret|auth|password|passwd|pwd|cookie|session|credential|private|signature|sig)/i;
const AUTH_SCHEME = /^(?:bearer|basic|token)\s+(\S.*)$/i;
const ALLOWED_IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const UNSUPPORTED_IMAGE_TEXT = 'This tool returned an unsupported image.';

type SecretRedactor = ReturnType<typeof createNodeSecretRedactor>;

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
  /** Redacts connector credentials from daemon-side diagnostic lines. */
  redact(text: string): string;
  /** Closes every connection and deletes every connector environment with its directory. */
  close(): Promise<void>;
}

interface Route {
  client: Client;
  tool: string;
  description: McpToolDescription;
  timeout: number;
  redactor: SecretRedactor;
}

interface StdioSandbox {
  client: Client;
  close(): Promise<void>;
}

function addSecret(target: Set<string>, value: string): void {
  if (value.length < SECRET_MIN_LENGTH) return;
  target.add(value);
  const encoded = encodeURIComponent(value);
  if (encoded !== value) target.add(encoded);
  const base64 = Buffer.from(value, 'utf8').toString('base64');
  if (base64 !== value) target.add(base64);
}

function recordCandidate(target: Set<string>, name: string | undefined, value: string): void {
  const trimmed = value.trim();
  const auth = AUTH_SCHEME.exec(trimmed);
  if (auth) {
    addSecret(target, trimmed);
    addSecret(target, auth[1].trim());
    if (value !== trimmed) addSecret(target, value);
    return;
  }
  if ((name !== undefined && SENSITIVE_NAME.test(name)) || value.length >= LONG_SECRET_MIN_LENGTH) {
    addSecret(target, value);
  }
}

/** Collects the credential values (and their base64 / URI-encoded forms) of one connector. */
export function connectorSecrets(connector: Connector): string[] {
  const target = new Set<string>();
  if (connector.transport === 'stdio') {
    for (const [key, value] of Object.entries(connector.env ?? {})) recordCandidate(target, key, value);
    const args = connector.args ?? [];
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg.startsWith('--')) {
        const eq = arg.indexOf('=');
        if (eq > 2) {
          recordCandidate(target, arg.slice(0, eq), arg.slice(eq + 1));
          continue;
        }
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          recordCandidate(target, arg, next);
          i += 1;
          continue;
        }
      }
      recordCandidate(target, undefined, arg);
    }
    return [...target];
  }
  for (const [key, value] of Object.entries(connector.headers ?? {})) recordCandidate(target, key, value);
  const url = new URL(connector.url);
  if (url.password) addSecret(target, url.password);
  for (const [key, value] of url.searchParams.entries()) recordCandidate(target, key, value);
  for (const segment of url.pathname.split('/').filter(Boolean)) recordCandidate(target, undefined, segment);
  return [...target];
}

function isHttpClientError(code: unknown): boolean {
  return typeof code === 'number' && code >= 400 && code < 500;
}

/** Transport and protocol failures: the connector refused (it answered) or no answer came. */
export function connectorCallAnswered(error: unknown): boolean {
  if (error instanceof McpError) return error.code !== ErrorCode.ConnectionClosed && error.code !== ErrorCode.RequestTimeout;
  if (error instanceof StreamableHTTPError || error instanceof SseError) return isHttpClientError(error.code);
  if (error instanceof Error) {
    const match = /^Error POSTing to endpoint \(HTTP (\d{3})\):/u.exec(error.message);
    if (match) return isHttpClientError(Number(match[1]));
  }
  return false;
}

/**
 * Converts a remote MCP tool result into a protocol-valid ToolResult: re-encodes image data
 * as standard base64, replaces unsupported or empty images with explanatory text, and redacts
 * text blocks without touching image payloads.
 */
export function sanitizeConnectorResult(raw: McpCallResult, redact: (text: string) => string): ToolResult {
  const normalized: McpCallResult = raw.content && Array.isArray(raw.content)
    ? {
      ...raw,
      content: raw.content.map((item) => {
        if (item.type !== 'image') return item;
        const mediaType = typeof item.mimeType === 'string' ? item.mimeType : '';
        const bytes = typeof item.data === 'string' ? Buffer.from(item.data, 'base64') : Buffer.alloc(0);
        if (!ALLOWED_IMAGE_MEDIA_TYPES.has(mediaType) || bytes.length === 0) {
          return { type: 'text', text: UNSUPPORTED_IMAGE_TEXT };
        }
        return { type: 'image', mimeType: mediaType, data: bytes.toString('base64') };
      }),
    }
    : raw;
  const converted = toToolResult(normalized);
  if (typeof converted === 'string') return redact(converted);
  return converted.map((block): ToolResultContent =>
    block.type === 'text' ? { type: 'text', text: redact(block.text) } : block);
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

async function settleClosures(tasks: readonly Promise<void>[]): Promise<void> {
  const results = await Promise.allSettled(tasks);
  const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (failed) throw failed.reason;
}

/**
 * Connects the run's connectors, each on its own: one that fails leaves a log line and no
 * tools, and the others and the run go on.
 */
export async function openRunConnectors(options: RunConnectorOptions): Promise<RunConnectors> {
  const enabled = options.connectors.filter(entry => entry.connector.enabled !== false);
  const redactors = enabled.map(entry => {
    const redactor = createNodeSecretRedactor();
    redactor.add(connectorSecrets(entry.connector));
    return redactor;
  });
  const stop = new AbortController();
  const opening = AbortSignal.any([stop.signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]);
  const end = performance.now() + PROBE_TIMEOUT_MS;
  const remaining = () => Math.max(0, Math.ceil(end - performance.now()));
  const httpClients: Client[] = [];
  const agents: Agent[] = [];
  const sandboxes: Array<{ close(): Promise<void> }> = [];
  const entrySandboxes: Array<{ close(): Promise<void> } | undefined> = enabled.map(() => undefined);

  let selectedDriver: Promise<ConnectorDriver> | undefined;
  const getDriver = () => selectedDriver ??= (async () => {
    const driver = await options.select(opening, remaining, options.dataDir);
    if (!driver) throw new Error('This server runs no connector environments');
    return driver;
  })();

  async function openStdioSandbox(index: number, connector: StdioConnector): Promise<StdioSandbox> {
    const driver = await getDriver();
    const id = CONNECTOR_ENVIRONMENT_PREFIX + randomUUID();
    const released = Promise.withResolvers<void>();
    const handle = Promise.withResolvers<EnvHandle>();
    let created = false;
    const lifetime = driver.withProbeDirectories(options.dataDir, id, async () => {
      const env = await driver.create(id, connectorEnvironment(id, options.imageVersion), opening);
      created = true;
      handle.resolve(env);
      try {
        await released.promise;
      } finally {
        await env.destroy();
      }
    });
    // Before the environment exists its failure is this connector's failure.
    lifetime.then(undefined, handle.reject);

    const state: { client?: Client; proc?: ExecSession; exited: boolean } = { exited: false };
    let closing: Promise<void> | undefined;
    const close = () => closing ??= (async () => {
      try {
        if (state.client) await state.client.close();
        if (state.proc && !state.exited) {
          const runningProc = state.proc;
          await runningProc.terminate().then(undefined, async (error: unknown) => {
            if (state.exited) return;
            // envd removes a finished process before emitting its exit frame.
            if (error instanceof Error && error.message === 'Unknown command') {
              await runningProc.exit.then(() => undefined, () => undefined);
              return;
            }
            throw error;
          });
        }
      } finally {
        released.resolve();
        // A failure before the environment existed was this connector's failure, logged below.
        await lifetime.then(undefined, (error: unknown) => { if (created) throw error; });
      }
    })();
    const sandbox = { close };
    sandboxes.push(sandbox);
    entrySandboxes[index] = sandbox;

    const env = await handle.promise;
    const proc = startStdioConnector(env, connector);
    state.proc = proc;
    const markExited = () => { state.exited = true; };
    void proc.exit.then(markExited, markExited);
    const stdio = stdioClient(proc);
    state.client = stdio.client;
    await stdio.client.connect(stdio.transport, { signal: opening, timeout: remaining() });
    return { client: stdio.client, close };
  }

  async function connectHttp(connector: HttpConnector): Promise<Client> {
    const url = new URL(connector.url);
    const { fetch, agent } = egressFetch(options.egress(), url);
    agents.push(agent);
    const transportOptions = { fetch, requestInit: connector.headers ? { headers: connector.headers } : undefined };
    // As on the desktop: Streamable HTTP, then the older SSE transport.
    const streamable = new Client({ name: 'Abu', version: '1.0.0' });
    httpClients.push(streamable);
    const streamableError = await streamable.connect(new StreamableHTTPClientTransport(url, transportOptions), { signal: opening, timeout: remaining() })
      .then(() => undefined, (error: unknown) => error);
    if (streamableError === undefined) return streamable;
    await streamable.close();
    const sse = new Client({ name: 'Abu', version: '1.0.0' });
    httpClients.push(sse);
    await sse.connect(new SSEClientTransport(url, transportOptions), { signal: opening, timeout: remaining() }).then(undefined, (error: unknown) => {
      const text = (value: unknown) => value instanceof Error ? value.message : String(value);
      throw new Error(`StreamableHTTP: ${text(streamableError)}; SSE: ${text(error)}`, { cause: error });
    });
    return sse;
  }

  async function connect(entry: MigratedConnector, index: number): Promise<{ entry: MigratedConnector; client: Client; tools: Awaited<ReturnType<Client['listTools']>>['tools'] }> {
    const client = entry.connector.transport === 'stdio'
      ? (await openStdioSandbox(index, entry.connector)).client
      : await connectHttp(entry.connector);
    const listed = await client.listTools(undefined, { signal: opening, timeout: remaining() });
    return { entry, client, tools: listed.tools };
  }

  let closing: Promise<void> | undefined;
  function closeAll(): Promise<void> {
    return closing ??= (async () => {
      stop.abort();
      await settleClosures([
        ...httpClients.map(client => client.close()),
        ...agents.map(agent => agent.close()),
        ...sandboxes.map(sandbox => sandbox.close()),
      ]);
    })();
  }

  const routes = new Map<string, Route>();
  const failedSandboxes: Array<{ close(): Promise<void> }> = [];
  const outcomes = await Promise.allSettled(enabled.map((entry, index) => connect(entry, index)));
  outcomes.forEach((outcome, index) => {
    const { id, connector } = enabled[index];
    const redactor = redactors[index];
    if (outcome.status === 'rejected') {
      const reason = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
      options.log(`[connectors] ${connector.name} (${id}) could not connect: ${redactor.text(reason)}`);
      const failedSandbox = entrySandboxes[index];
      if (failedSandbox) failedSandboxes.push(failedSandbox);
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
      routes.set(description.name, { client: outcome.value.client, tool: tool.name, description, timeout: connector.timeout ?? CALL_TIMEOUT_MS, redactor });
    }
  });

  if (failedSandboxes.length > 0) {
    await settleClosures(failedSandboxes.map(sandbox => sandbox.close())).then(undefined, async (error: unknown) => {
      await Promise.allSettled([closeAll()]);
      throw error;
    });
  }

  const tools: ServerToolDefinition[] = [...routes.values()].map(({ description, redactor }) => ({
    name: description.name,
    description: redactor.text(description.description),
    // The JSON copy drops undefined keys and converts null-prototype objects from the redactor.
    inputSchema: JSON.parse(JSON.stringify(
      redactor.value(JSON.parse(JSON.stringify(description.inputSchema))),
    )) as ServerToolDefinition['inputSchema'],
    location: 'server',
    externalEffect: description.externalEffect === 'none' ? 'none' : 'always',
  }));

  return {
    tools,
    async call(name, input) {
      const route = routes.get(name);
      if (!route) throw failure(`This connector tool was not offered to the run: ${name}`, WORKER_ERROR_CODES.requestDenied);
      const result = await route.client.callTool(
        { name: route.tool, arguments: coerceNumericArgs(route.description, input) }, undefined, { timeout: route.timeout },
      ).then(undefined, (error: unknown) => {
        const reason = route.redactor.text(error instanceof Error ? error.message : String(error));
        const unknown = route.description.externalEffect !== 'none' && !connectorCallAnswered(error);
        throw failure(`Tool call failed: ${reason}`, unknown ? WORKER_ERROR_CODES.outcomeUnknown : WORKER_ERROR_CODES.requestDenied);
      });
      return sanitizeConnectorResult(result as McpCallResult, text => route.redactor.text(text));
    },
    redact(text) {
      let current = text;
      for (const redactor of redactors) current = redactor.text(current);
      return current;
    },
    close: closeAll,
  };
}
