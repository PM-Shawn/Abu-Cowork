import { once } from 'node:events';
import { request, validateHeaderName, validateHeaderValue, type IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import type { Duplex } from 'node:stream';
import { connect as connectTls } from 'node:tls';
import { FETCH_BODY_BYTES, WORKER_ERROR_CODES } from '@abu/protocol/worker';

export interface EnvFetchRequest {
  rejectCrossOrigin?: boolean;
  toolUseId: string;
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
}

/** How long one request may take and how much it may carry. Only the daemon chooses them. */
export interface EnvFetchLimits {
  timeoutMs: number;
  requestBytes: number;
  responseBytes: number;
  urlLength: number;
}

const WORKER_LIMITS: EnvFetchLimits = {
  timeoutMs: 60_000, requestBytes: FETCH_BODY_BYTES, responseBytes: FETCH_BODY_BYTES, urlLength: 2000,
};
const MAX_REDIRECTS = 20;
const managedHeaders = new Set(['host', 'connection', 'transfer-encoding', 'content-length', 'expect',
  'upgrade', 'proxy-authorization', 'proxy-connection', 'trailer', 'te', 'keep-alive']);

async function connectToTarget(url: URL, dial: (target: URL) => Promise<Duplex | undefined>, signal: AbortSignal) {
  let socket: Duplex | undefined;
  const connection = dial(url).then(async stream => {
    if (!stream) throw new Error('Egress address denied');
    socket = stream;
    if (signal.aborted) {
      socket.destroy();
      signal.throwIfAborted();
    }
    if (url.protocol === 'https:') {
      const host = url.hostname.replace(/^\[|\]$/gu, '');
      const tls = connectTls({ socket, host, ...(isIP(host) ? {} : { servername: host }), rejectUnauthorized: true });
      socket = tls;
      await once(tls, 'secureConnect', { signal });
    }
    return socket;
  });
  let abort: () => void;
  const aborted = new Promise<never>((_, reject) => {
    abort = () => { socket?.destroy(); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
  try { return await Promise.race([connection, aborted]); }
  finally { signal.removeEventListener('abort', abort!); }
}

/** Uses the environment's numeric-address dial for all HTTP and TLS connections. */
export async function fetchThroughEgress(
  input: EnvFetchRequest, dial: (target: URL) => Promise<Duplex | undefined>, limits: EnvFetchLimits = WORKER_LIMITS,
) {
  const signal = AbortSignal.timeout(limits.timeoutMs);
  let unknown = false;
  try {
    let url = new URL(input.url);
    let method = input.method.toUpperCase();
    if (!['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH'].includes(method)) throw new Error('Unsupported HTTP method');
    let headers: Record<string, string> = Object.create(null);
    for (const [name, value] of Object.entries(input.headers)) {
      validateHeaderName(name);
      validateHeaderValue(name, value);
      if (!managedHeaders.has(name.toLowerCase())) headers[name.toLowerCase()] = value;
    }
    if (input.body && input.body.length > 4 * Math.ceil(limits.requestBytes / 3)) {
      throw new Error(`Request body exceeds ${limits.requestBytes / 1024 / 1024} MiB`);
    }
    let body = input.body === undefined ? undefined : Buffer.from(input.body, 'base64');
    if (body && (body.length > limits.requestBytes || ['GET', 'HEAD'].includes(method))) throw new Error('Invalid request body');
    for (let redirects = 0; ; redirects++) {
      signal.throwIfAborted();
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > limits.urlLength) {
        throw new Error('Invalid HTTP destination');
      }
      const socket = await connectToTarget(url, dial, signal);
      try {
        const req = request({
          method, hostname: url.hostname, path: url.pathname + url.search, headers: {
            ...headers, host: url.host, connection: 'close', ...(body ? { 'content-length': String(body.length) } : {}),
          }, signal, createConnection: () => socket,
        });
        const response = new Promise<IncomingMessage>((resolve, reject) => {
          req.once('error', reject);
          req.once('response', reply => {
            req.on('error', error => reply.destroy(error));
            resolve(reply);
          });
        });
        unknown = true;
        req.end(body);
        const res = await response;
        unknown = false;
        const status = res.statusCode!;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
          if (redirects >= MAX_REDIRECTS) throw new Error('Too many redirects');
          const next = new URL(res.headers.location, url);
          if (next.origin !== url.origin) {
            if (input.rejectCrossOrigin) throw new Error('Cross-origin redirect denied');
            // Only carry representation headers across origins.
            headers = Object.fromEntries(Object.entries(headers).filter(([name]) => ['accept', 'accept-language', 'content-type'].includes(name)));
          }
          if ((status === 303 && method !== 'HEAD') || ([301, 302].includes(status) && method === 'POST')) {
            method = 'GET'; body = undefined; delete headers['content-type'];
          }
          url = next;
          res.destroy();
          continue;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        let truncated = false;
        // Only a 4xx says by itself that the request was not carried out.
        unknown = status < 400 || status >= 500;
        for await (const chunk of res) {
          const remaining = limits.responseBytes - size;
          if (chunk.length > remaining) {
            chunks.push(chunk.subarray(0, remaining));
            truncated = true;
            break;
          }
          size += chunk.length;
          chunks.push(chunk);
        }
        return { status, truncated, finalUrl: url.href, body: Buffer.concat(chunks).toString('base64'),
          headers: Object.fromEntries(Object.entries(res.headers).flatMap(([k, v]) => v === undefined ? [] : [[k, Array.isArray(v) ? v.join(', ') : v]])) };
      } finally { socket.destroy(); }
    }
  } catch (cause) {
    throw Object.assign(new Error(cause instanceof Error ? cause.message : String(cause), { cause }),
      { code: unknown ? WORKER_ERROR_CODES.outcomeUnknown : WORKER_ERROR_CODES.requestDenied });
  }
}
