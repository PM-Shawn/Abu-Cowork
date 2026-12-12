import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { isIP, type Socket } from 'node:net';
import { connect as connectTls } from 'node:tls';
import { createParser } from 'eventsource-parser';
import { fileTypeFromBuffer } from 'file-type';
import { Agent, fetch as undiciFetch } from 'undici';
import { Client } from '@modelcontextprotocol/sdk/client';
import { SSEClientTransport, SseError } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import { CallToolResultSchema, ErrorCode, McpError, type RequestId } from '@modelcontextprotocol/sdk/types.js';
import { WORKER_ERROR_CODES, type ServerToolDefinition } from '@abu/protocol/worker';
import { isAppOnlyTool } from '@/core/mcp/appResources';
import { coerceNumericArgs, describeMcpTool, toToolResult, type McpCallResult, type McpToolDescription } from '@/core/mcp/toolDefinition';
import type { ToolResult } from '@/types';
import { throwFailures, withCleanup, type EnvDriver, type EnvHandle, type ExecSession } from '../env/driver';
import type { EgressProxy } from '../env/egressProxy';
import { createNodeSecretRedactor } from '../worker/hosts/nodeSecretRedactor';
import {
  CONNECTOR_ENVIRONMENT_PREFIX, connectorEnvironment, PROBE_TIMEOUT_MS, reserveConnectorEnvironment, startStdioConnector, stdioClient,
  type Connector, type HttpConnector, type StdioConnector,
} from './connectors';

// The connectors brought to the server, connected for one attempt of a run (tech plan §3.1–3.2:
// the daemon holds the MCP clients). HTTP connectors connect from the daemon through the
// egress dial of the task environment; each stdio connector runs in its own connector
// environment that the attempt owns. Credentials stay in the daemon and in that environment:
// the worker gets redacted tool definitions and results.

/** The timeout of one tool call when the connector sets none, as on the desktop. */
const CALL_TIMEOUT_MS = 30_000;
/** Credential values under sensitive names shorter than this are left in texts. */
const SECRET_MIN_LENGTH = 6;
/** PIN values of at least this length are treated as credentials. */
const PIN_SECRET_MIN_LENGTH = 4;
/** Values of at least this length are treated as credentials regardless of key name. */
const LONG_SECRET_MIN_LENGTH = 20;
const SENSITIVE_WORDS = new Set([
  'key', 'keys',
  'token', 'tokens',
  'secret', 'secrets',
  'auth', 'authorization',
  'password', 'passwords', 'pass', 'passwd', 'pwd', 'passphrase', 'passphrases',
  'pin', 'pins',
  'cookie', 'cookies',
  'session',
  'credential', 'credentials',
  'private',
  'signature', 'signatures', 'sig',
]);
const PIN_WORDS = new Set(['pin', 'pins']);
const AUTH_SCHEME = /^(?:bearer|basic|token)\s+(\S.*)$/i;
const ALLOWED_IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
const MAX_IMAGES_PER_RESULT = 8;
/** Maximum HTTP response body accepted from an HTTP connector in the daemon. */
export const MAX_HTTP_RESPONSE_BYTES = 32 * 1024 * 1024;
const UNSUPPORTED_IMAGE_TEXT = 'This tool returned an unsupported image.';
const IMAGE_TOO_LARGE_TEXT = 'This tool returned an image larger than 6 MiB.';
const TOO_MANY_IMAGES_TEXT = 'This tool returned more than 8 images; additional images were omitted.';

type SecretRedactor = ReturnType<typeof createNodeSecretRedactor>;

export interface MigratedConnector { id: string; connector: Connector }
type Reservation = ReturnType<typeof reserveConnectorEnvironment>;

/** The driver of the connector environment: the probe's driver (envctl or Docker). */
export interface ConnectorDriver {
  withProbeDirectories<T>(dataDir: string, envId: string, run: () => Promise<T>): Promise<T>;
  /** Deletes one temporary directory created by `withProbeDirectories` under `base`. */
  removeProbeDirectory(base: string, envId: string): Promise<void>;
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
  reservations?: ReadonlyMap<string, Reservation>;
  signal?: AbortSignal;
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
  /** Number of live connector environments currently held by this attempt. */
  readonly environmentCount: number;
  /** Fails with `requestDenied` or `outcomeUnknown` (protocol `connector.call`). */
  call(name: string, input: Record<string, unknown>): Promise<ToolResult>;
  /** Redacts connector credentials from daemon-side diagnostic lines. */
  redact(text: string): string;
  /** Closes every connection and deletes every connector environment with its directory. */
  close(): Promise<void>;
}

interface Route {
  client: Client;
  responses: ReturnType<typeof trackResponses>;
  tool: string;
  description: McpToolDescription;
  timeout: number;
  redactor: SecretRedactor;
}

/** The SDK assigns ids in request() and uses the same McpError codes for local and remote failures. */
function trackResponses(client: Client) {
  const transport = client.transport;
  if (!transport) throw new Error('Not connected');
  const send = transport.send.bind(transport);
  const receive = transport.onmessage;
  type Call = { id?: RequestId; remoteError: boolean };
  const outgoing = new WeakMap<object, Call>();
  const pending = new Map<RequestId, Call>();
  transport.send = (message, options) => {
    if ('method' in message && message.method === 'tools/call' && 'id' in message && message.params) {
      const call = outgoing.get(message.params);
      if (call) {
        call.id = message.id;
        pending.set(message.id, call);
      }
    }
    return send(message, options);
  };
  transport.onmessage = (message, extra) => {
    if ('error' in message && message.id != null) {
      const call = pending.get(message.id);
      if (call) call.remoteError = true;
    }
    receive?.(message, extra);
  };
  return (params: object) => {
    const call: Call = { remoteError: false };
    outgoing.set(params, call);
    return {
      get remoteError() { return call.remoteError; },
      done() {
        outgoing.delete(params);
        if (call.id !== undefined) pending.delete(call.id);
      },
    };
  };
}

interface StdioSandbox {
  client: Client;
  close(): Promise<void>;
}

function nameWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/gu, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/gu, '$1_$2')
    .split(/[_\-.]+/u)
    .filter(Boolean)
    .map(word => word.toLowerCase());
}

function addSecret(target: Set<string>, value: string, minLength = SECRET_MIN_LENGTH): void {
  if (value.length < minLength) return;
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
    addSecret(target, trimmed, SECRET_MIN_LENGTH);
    addSecret(target, auth[1].trim(), SECRET_MIN_LENGTH);
    if (value !== trimmed) addSecret(target, value, SECRET_MIN_LENGTH);
    return;
  }
  if (name !== undefined) {
    const words = nameWords(name);
    if (words.some(word => PIN_WORDS.has(word))) {
      addSecret(target, value, PIN_SECRET_MIN_LENGTH);
      return;
    }
    if (words.some(word => SENSITIVE_WORDS.has(word))) {
      addSecret(target, value, SECRET_MIN_LENGTH);
      return;
    }
  }
  if (value.length >= LONG_SECRET_MIN_LENGTH) {
    addSecret(target, value, SECRET_MIN_LENGTH);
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

type SchemaPosition = 'schema' | 'map' | 'dependencies' | 'names';
const schemaMaps = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas']);
const subschemas = new Set([
  'allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else', 'items', 'prefixItems', 'additionalItems',
  'additionalProperties', 'contains', 'propertyNames', 'unevaluatedItems', 'unevaluatedProperties',
]);

/** Only schema keywords introduce property references. Examples and defaults are ordinary values. */
function childPosition(parent: SchemaPosition | undefined, key: string): SchemaPosition | undefined {
  if (parent === 'map') return 'schema';
  if (parent === 'dependencies') return 'names';
  if (parent !== 'schema') return;
  if (key === 'required') return 'names';
  if (key === 'dependentRequired') return 'dependencies';
  if (schemaMaps.has(key)) return 'map';
  if (subschemas.has(key)) return 'schema';
}

function redactStringValues(value: unknown, redact: (text: string) => string, position?: SchemaPosition): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(item =>
    position === 'names' && typeof item === 'string' ? item : redactStringValues(item, redact, position),
  );
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) =>
    [key, redactStringValues(item, redact, childPosition(position, key))],
  ));
}

/** Transport and protocol failures: the connector refused (or the request was never sent) vs outcome unknown. */
export function connectorCallAnswered(error: unknown): boolean {
  if (error instanceof McpError) return error.code !== ErrorCode.ConnectionClosed && error.code !== ErrorCode.RequestTimeout;
  if (error instanceof StreamableHTTPError || error instanceof SseError) return isHttpClientError(error.code);
  if (error instanceof Error) {
    if (error.message === 'Not connected') return true;
    const match = /^Error POSTing to endpoint \(HTTP (\d{3})\):/u.exec(error.message);
    if (match) return isHttpClientError(Number(match[1]));
  }
  return false;
}

/**
 * Converts a remote MCP tool result into a protocol-valid ToolResult: verifies image headers with
 * `file-type` against declared PNG/JPEG/GIF/WebP types, caps each image at 6 MiB and each result
 * at 8 images, ignores `structuredContent`, and redacts string values without touching object keys
 * or image bytes.
 */
export async function sanitizeConnectorResult(raw: McpCallResult, redact: (text: string) => string): Promise<ToolResult> {
  if (raw.content && Array.isArray(raw.content)) {
    let acceptedImages = 0;
    const content: NonNullable<McpCallResult['content']> = [];
    for (const item of raw.content) {
      if (item.type === 'image') {
        if (acceptedImages >= MAX_IMAGES_PER_RESULT) {
          content.push({ type: 'text', text: TOO_MANY_IMAGES_TEXT });
          continue;
        }
        const mediaType = typeof item.mimeType === 'string' ? item.mimeType : '';
        const bytes = typeof item.data === 'string' ? Buffer.from(item.data, 'base64') : Buffer.alloc(0);
        if (bytes.length > MAX_IMAGE_BYTES) {
          content.push({ type: 'text', text: IMAGE_TOO_LARGE_TEXT });
          continue;
        }
        if (!ALLOWED_IMAGE_MEDIA_TYPES.has(mediaType) || bytes.length === 0) {
          content.push({ type: 'text', text: UNSUPPORTED_IMAGE_TEXT });
          continue;
        }
        const detected = await fileTypeFromBuffer(bytes);
        if (detected?.mime !== mediaType) {
          content.push({ type: 'text', text: UNSUPPORTED_IMAGE_TEXT });
          continue;
        }
        acceptedImages += 1;
        content.push({ type: 'image', mimeType: mediaType, data: bytes.toString('base64') });
        continue;
      }
      if (item.type === 'text') {
        content.push({ ...item, text: redact(item.text ?? '') });
        continue;
      }
      content.push(redactStringValues(item, redact) as NonNullable<McpCallResult['content']>[number]);
    }
    return toToolResult({ content });
  }
  return toToolResult(redactStringValues(raw, redact) as McpCallResult);
}

function failure(message: string, code: number): Error {
  return Object.assign(new Error(message), { code });
}

function portOf(url: { protocol: string; port: string }): number {
  return Number(url.port || (url.protocol === 'https:' ? 443 : 80));
}

function isEventStream(response: Response): boolean {
  const header = response.headers.get('content-type');
  if (!header) return false;
  return header.split(';', 1)[0].trim().toLowerCase() === 'text/event-stream';
}

function limitEventStream(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  onLimit?: (error: Error) => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let pendingBytes = 0;
  let lineBytes = 0;
  let afterCR = false;
  let consumed = false;
  let queuedFragments: Uint8Array[] = [];
  let queuedBytes = 0;
  let limitError: Error | undefined;
  const exceed = () => {
    limitError ??= new Error(`The connector response exceeded ${maxBytes} bytes`);
  };
  const consumeLine = () => { consumed = true; };
  const parser = createParser({
    onEvent(event) {
      if (Buffer.byteLength(event.data, 'utf8') > maxBytes) exceed();
      pendingBytes = 0;
    },
    onComment: consumeLine,
    onRetry: consumeLine,
    onError: consumeLine,
  });
  // Feed one line at a time so a synchronous parser callback can only consume bytes
  // through that line. Normalize delimiters for the parser, counting the original bytes.
  const feedChecked = (bytes: Uint8Array): boolean => {
    let offset = 0;
    for (let i = 0; i < bytes.length; i++) {
      const byte = bytes[i];
      if (afterCR) {
        afterCR = false;
        if (byte === 10) {
          if (!consumed) pendingBytes++;
          if (pendingBytes > maxBytes) return false;
          offset = i + 1;
          continue;
        }
      }
      if (byte !== 10 && byte !== 13) continue;
      afterCR = byte === 13;
      lineBytes += i - offset;
      if (pendingBytes + lineBytes > maxBytes) return false;
      consumed = lineBytes === 0;
      const line = decoder.decode(bytes.subarray(offset, i + 1), { stream: true });
      parser.feed(afterCR ? line.slice(0, -1) + '\n' : line);
      if (lineBytes === 0) pendingBytes = 0;
      if (!consumed) pendingBytes += lineBytes + 1;
      if (limitError || pendingBytes > maxBytes) return false;
      lineBytes = 0;
      offset = i + 1;
    }
    lineBytes += bytes.length - offset;
    if (pendingBytes + lineBytes > maxBytes) return false;
    if (offset < bytes.length) parser.feed(decoder.decode(bytes.subarray(offset), { stream: true }));
    return true;
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          let flushed: Uint8Array | undefined;
          if (queuedFragments.length > 0) {
            flushed = queuedFragments.length === 1 ? queuedFragments[0] : Buffer.concat(queuedFragments, queuedBytes);
            queuedFragments = [];
            queuedBytes = 0;
            if (!feedChecked(flushed)) {
              exceed();
              onLimit?.(limitError!);
              controller.error(limitError);
              return;
            }
          }
          const tail = decoder.decode();
          if (tail) parser.feed(tail);
          if (limitError || pendingBytes > maxBytes) {
            exceed();
            onLimit?.(limitError!);
            controller.error(limitError);
            return;
          }
          if (flushed) controller.enqueue(flushed);
          controller.close();
          return;
        }
        // Hold chunks that contain no line break until a break arrives so the parser does not
        // re-scan a multi-megabyte incomplete line on every TCP read.
        if (!value.includes(0x0a) && !value.includes(0x0d)) {
          if (pendingBytes + lineBytes + queuedBytes + value.byteLength > maxBytes) {
            exceed();
            queuedFragments = [];
            queuedBytes = 0;
            await reader.cancel(limitError);
            onLimit?.(limitError!);
            controller.error(limitError);
            return;
          }
          queuedFragments.push(value);
          queuedBytes += value.byteLength;
          continue;
        }
        const combined = queuedFragments.length === 0
          ? value
          : Buffer.concat([...queuedFragments, value], queuedBytes + value.byteLength);
        queuedFragments = [];
        queuedBytes = 0;
        if (!feedChecked(combined)) {
          exceed();
          await reader.cancel(limitError);
          onLimit?.(limitError!);
          controller.error(limitError);
          return;
        }
        controller.enqueue(combined);
        return;
      }
    },
    cancel(reason) {
      queuedFragments = [];
      queuedBytes = 0;
      return reader.cancel(reason);
    },
  });
}

/**
 * Wraps an HTTP response with a size cap: `text/event-stream` responses are checked per event
 * (each event's `data` and any incomplete buffered content at most `maxBytes`); other responses
 * are capped across the entire body and rejected upfront when `content-length` exceeds `maxBytes`.
 */
export function limitResponseSize(
  response: Response,
  maxBytes = MAX_HTTP_RESPONSE_BYTES,
  onLimit?: (error: Error) => void,
): Response {
  if (isEventStream(response)) {
    if (!response.body || [204, 205, 304].includes(response.status)) return response;
    return new Response(limitEventStream(response.body, maxBytes, onLimit), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }
  const lengthHeader = response.headers.get('content-length');
  if (lengthHeader !== null) {
    const declared = Number(lengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      void response.body?.cancel();
      const error = new Error(`The connector response exceeded ${maxBytes} bytes`);
      onLimit?.(error);
      throw error;
    }
  }
  if (!response.body || [204, 205, 304].includes(response.status)) return response;
  const reader = response.body.getReader();
  let received = 0;
  const limited = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      received += value.byteLength;
      if (received > maxBytes) {
        const error = new Error(`The connector response exceeded ${maxBytes} bytes`);
        await reader.cancel(error);
        onLimit?.(error);
        controller.error(error);
        return;
      }
      controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return new Response(limited, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/**
 * The fetch of one HTTP connector: each connection goes through the egress dial, so only a
 * public address is reached, only the connector's own host, and every response body is capped
 * at 32 MiB.
 */
function egressFetch(
  egress: EgressProxy,
  origin: URL,
  onLimit?: (error: Error) => void,
): { fetch: FetchLike; agent: Agent } {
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
  const fetch = (async (input: string | URL, init?: RequestInit) => {
    const response = await undiciFetch(input, { ...(init as Parameters<typeof undiciFetch>[1]), dispatcher: agent });
    return limitResponseSize(response as unknown as Response, MAX_HTTP_RESPONSE_BYTES, onLimit);
  }) as unknown as FetchLike;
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
      if (name.startsWith(CONNECTOR_ENVIRONMENT_PREFIX)) await driver.removeProbeDirectory(base, name);
    }
  }
}

async function settleClosures(tasks: readonly Promise<void>[]): Promise<void> {
  throwFailures(await Promise.allSettled(tasks));
}

/**
 * A failed MCP handshake omits that connector. Environment and cleanup failures reach the caller.
 */
export async function openRunConnectors(options: RunConnectorOptions): Promise<RunConnectors> {
  const enabled = options.connectors.filter(entry => entry.connector.enabled !== false);
  const redactors = enabled.map(entry => {
    const redactor = createNodeSecretRedactor();
    redactor.add(connectorSecrets(entry.connector));
    return redactor;
  });
  const stop = new AbortController();
  const openingTimeout = AbortSignal.timeout(PROBE_TIMEOUT_MS);
  const openingController = new AbortController();
  const abortOpening = () => {
    if (!openingController.signal.aborted) openingController.abort(openingTimeout.reason);
  };
  openingTimeout.addEventListener('abort', abortOpening, { once: true });
  const opening = AbortSignal.any([stop.signal, openingController.signal, ...(options.signal ? [options.signal] : [])]);
  const end = performance.now() + PROBE_TIMEOUT_MS;
  const remaining = () => Math.max(0, Math.ceil(end - performance.now()));
  const connections = new Map<number, () => Promise<void>>();
  const reservations: Reservation[] = [];
  const exceeded = new Set<number>();

  let selectedDriver: Promise<ConnectorDriver> | undefined;
  const getDriver = () => selectedDriver ??= (async () => {
    const driver = await options.select(opening, remaining, options.dataDir);
    if (!driver) throw new Error('This server runs no connector environments');
    return driver;
  })();

  async function openStdioSandbox(index: number, connector: StdioConnector): Promise<StdioSandbox> {
    const reservation = options.reservations?.get(enabled[index].id) ?? reserveConnectorEnvironment(options.dataDir);
    reservations.push(reservation);
    const [selected] = await Promise.allSettled([getDriver()]);
    if (selected.status === 'rejected' || opening.aborted) reservation.releaseUnused();
    opening.throwIfAborted();
    if (selected.status === 'rejected') throw selected.reason;
    const driver = selected.value;
    const { id } = reservation;
    const released = Promise.withResolvers<void>();
    const handle = Promise.withResolvers<EnvHandle>();
    let allocationFailure: PromiseRejectedResult | undefined;
    const lifetime = driver.withProbeDirectories(options.dataDir, id, async () => {
      const [allocation] = await Promise.allSettled([driver.create(id, connectorEnvironment(id, options.imageVersion), opening)]);
      if (allocation.status === 'rejected') {
        allocationFailure = allocation;
        reservation.releaseUnused();
        handle.reject(allocation.reason);
        return;
      }
      return reservation.use(allocation.value, () => {
        handle.resolve(allocation.value);
        return released.promise;
      });
    }).finally(reservation.releaseUnused);
    lifetime.then(undefined, handle.reject);

    const state: { client?: Client; proc?: ExecSession; exited: boolean } = { exited: false };
    let closing: Promise<void> | undefined;
    const close = () => closing ??= withCleanup(async () => {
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
    }, async () => {
      released.resolve();
      await lifetime;
      if (allocationFailure && !opening.aborted) throw allocationFailure.reason;
    });
    connections.set(index, close);

    const env = await handle.promise;
    opening.throwIfAborted();
    const proc = startStdioConnector(env, connector);
    state.proc = proc;
    const markExited = () => { state.exited = true; };
    void proc.exit.then(markExited, markExited);
    const stdio = stdioClient(proc);
    state.client = stdio.client;
    await stdio.client.connect(stdio.transport, { signal: opening, timeout: remaining() });
    return { client: stdio.client, close };
  }

  async function connectHttp(index: number, connector: HttpConnector, redactor: SecretRedactor): Promise<Client> {
    const { id } = enabled[index];
    const url = new URL(connector.url);
    const limit = new AbortController();
    const signal = AbortSignal.any([opening, limit.signal]);
    let activeClient = new Client({ name: 'Abu', version: '1.0.0' });
    let closing: Promise<void> | undefined;
    const onLimit = (error: Error) => {
      if (limit.signal.aborted) return;
      exceeded.add(index);
      options.log(`[connectors] ${redactor.text(connector.name)} (${id}) closed: ${redactor.text(error.message)}`);
      limit.abort(error);
      closing = activeClient.close();
    };
    const { fetch, agent } = egressFetch(options.egress(), url, onLimit);
    connections.set(index, () => settleClosures([closing ?? activeClient.close(), agent.destroy()]));
    const transportOptions = { fetch, requestInit: connector.headers ? { headers: connector.headers } : undefined };
    // As on the desktop: Streamable HTTP, then the older SSE transport.
    const streamableError = await activeClient.connect(new StreamableHTTPClientTransport(url, transportOptions), { signal, timeout: remaining() })
      .then(() => undefined, (error: unknown) => error);
    if (streamableError === undefined) return activeClient;
    signal.throwIfAborted();
    await activeClient.close();
    signal.throwIfAborted();
    activeClient = new Client({ name: 'Abu', version: '1.0.0' });
    const transport = new SSEClientTransport(url, transportOptions);
    // The SDK only applies request timeouts after start() receives the endpoint.
    // Closing EventSource alone leaves that first wait pending.
    const start = transport.start.bind(transport);
    transport.start = async () => {
      signal.throwIfAborted();
      const cancelled = Promise.withResolvers<never>();
      const abort = () => cancelled.reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      try {
        await Promise.race([start(), cancelled.promise]);
      } finally {
        signal.removeEventListener('abort', abort);
      }
    };
    await activeClient.connect(transport, { signal, timeout: remaining() }).then(undefined, (error: unknown) => {
      const text = (value: unknown) => value instanceof Error ? value.message : String(value);
      throw new Error(`StreamableHTTP: ${text(streamableError)}; SSE: ${text(error)}`, { cause: error });
    });
    return activeClient;
  }

  async function connect(entry: MigratedConnector, index: number): Promise<{
    entry: MigratedConnector;
    client: Client;
    responses: ReturnType<typeof trackResponses>;
    tools: Awaited<ReturnType<Client['listTools']>>['tools'];
  }> {
    opening.throwIfAborted();
    const client = entry.connector.transport === 'stdio'
      ? (await openStdioSandbox(index, entry.connector)).client
      : await connectHttp(index, entry.connector, redactors[index]);
    const responses = trackResponses(client);
    const listed = await client.listTools(undefined, { signal: opening, timeout: remaining() });
    return { entry, client, responses, tools: listed.tools };
  }

  let closing: Promise<void> | undefined;
  function closeAll(): Promise<void> {
    return closing ??= (async () => {
      openingTimeout.removeEventListener('abort', abortOpening);
      stop.abort();
      await settleClosures([...connections.values()].map(close => close()));
    })();
  }

  const routes = new Map<string, Route>();
  const failedConnections: Promise<void>[] = [];
  let outcomes: PromiseSettledResult<Awaited<ReturnType<typeof connect>>>[];
  try {
    outcomes = await Promise.allSettled(enabled.map((entry, index) => connect(entry, index)));
  } finally {
    // Once opening finishes, the 60-second opening timer no longer aborts established environments.
    openingTimeout.removeEventListener('abort', abortOpening);
  }
  outcomes.forEach((outcome, index) => {
    const { id, connector } = enabled[index];
    const redactor = redactors[index];
    if (outcome.status === 'rejected') {
      const reason = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
      if (!exceeded.has(index) && !options.signal?.aborted) {
        options.log(`[connectors] ${redactor.text(connector.name)} (${id}) could not connect: ${redactor.text(reason)}`);
      }
      const close = connections.get(index);
      if (close) {
        connections.delete(index);
        failedConnections.push(close());
      }
      return;
    }
    const { responses } = outcome.value;
    for (const tool of outcome.value.tools) {
      const description = describeMcpTool(connector.name, tool);
      // App-only tools stay out of the model's tool table, as on the desktop.
      if (isAppOnlyTool(description.ui)) continue;
      if (redactor.text(description.name) !== description.name) {
        options.log(`[connectors] ${redactor.text(connector.name)} (${id}) left out ${redactor.text(description.name)}: tool name contains a connector credential`);
        continue;
      }
      if (options.taken.has(description.name) || routes.has(description.name)) {
        options.log(`[connectors] ${redactor.text(connector.name)} (${id}) left out ${redactor.text(description.name)}: another tool of the run has this name`);
        continue;
      }
      routes.set(description.name, {
        client: outcome.value.client, responses, tool: tool.name, description,
        timeout: connector.timeout ?? CALL_TIMEOUT_MS, redactor,
      });
    }
  });

  // All stdio connectors share the driver selection. Report its failure once.
  const resources = await Promise.allSettled([
    ...failedConnections,
    ...(selectedDriver && !opening.aborted ? [selectedDriver] : []),
  ]);
  if (options.signal?.aborted || resources.some(result => result.status === 'rejected')) {
    throwFailures([...resources, ...await Promise.allSettled([closeAll()])]);
  }

  const tools: ServerToolDefinition[] = [...routes.values()].map(({ description, redactor }) => ({
    name: description.name,
    description: redactor.text(description.description),
    // Redact string values only so JSON Schema property keys and required names stay valid.
    inputSchema: redactStringValues(
      JSON.parse(JSON.stringify(description.inputSchema)),
      text => redactor.text(text),
      'schema',
    ) as ServerToolDefinition['inputSchema'],
    location: 'server',
    externalEffect: description.externalEffect === 'none' ? 'none' : 'always',
  }));

  return {
    tools,
    get environmentCount() { return reservations.filter(reservation => reservation.held).length; },
    async call(name, input) {
      const route = routes.get(name);
      if (!route) throw failure(`This connector tool was not offered to the run: ${name}`, WORKER_ERROR_CODES.requestDenied);
      // Call `tools/call` via `client.request` so client-side `outputSchema` mismatches do not
      // reject a tool call that already ran on the connector.
      const params = { name: route.tool, arguments: coerceNumericArgs(route.description, input) };
      const response = route.responses(params);
      const result = await route.client.request(
        { method: 'tools/call', params },
        CallToolResultSchema,
        { signal: stop.signal, timeout: route.timeout },
      ).then(undefined, (error: unknown) => {
        const reason = route.redactor.text(error instanceof Error ? error.message : String(error));
        const unknown = route.description.externalEffect !== 'none' && !response.remoteError && !connectorCallAnswered(error);
        throw failure(`Tool call failed: ${reason}`, unknown ? WORKER_ERROR_CODES.outcomeUnknown : WORKER_ERROR_CODES.requestDenied);
      }).finally(response.done);
      return await sanitizeConnectorResult(result as McpCallResult, text => route.redactor.text(text));
    },
    redact(text) {
      let current = text;
      for (const redactor of redactors) current = redactor.text(current);
      return current;
    },
    close: closeAll,
  };
}
