/**
 * Sidecar Manager — P1-0 process-split skeleton supervisor.
 *
 * Context: step 1 of extracting the agent loop into a headless Node sidecar
 * process (design: docs/2026-07-19-phase1-process-split-design.md §1, §2,
 * §5 "P1-0"). In P1-0 the sidecar (`sidecar/index.mjs`) is an idle
 * newline-delimited-JSON JSON-RPC 2.0 echo/ping skeleton — it does NOT carry
 * any product behavior yet. This module is the shell-side supervisor: spawn
 * it, talk JSON-RPC to it over stdio, and keep it alive.
 *
 * It reuses the existing generic process bridge (`mcp_spawn` / `mcp_write` /
 * `mcp_kill` in src-tauri/src/lib.rs, already used by src/core/mcp/client.ts
 * for MCP stdio servers) instead of adding new Rust commands. That bridge's
 * PATH construction already appends the bundled Node runtime as a fallback,
 * so spawning the literal command `'node'` resolves even on machines with no
 * system Node install.
 *
 * ZERO product behavior depends on this today — every failure path here
 * MUST be fail-soft: log a warning and move on. Nothing in this module may
 * throw out of `startSidecar()` / `stopSidecar()`, and nothing here may
 * surface an error to the UI.
 *
 * ## Start-up
 *
 * Spawn, then `handshake` (`SIDECAR_HANDSHAKE_METHOD`, 30 s budget), then
 * `running`. A spawned process is not yet a sidecar this shell can talk to:
 * the status stays `starting` / `restarting` while the handshake is out, so a
 * send waits (`sidecarReadiness.ts`) instead of dispatching into a process
 * whose protocol is unknown. An answer names the protocol version and the
 * capability list, which `sidecarHasCapability()` reports for as long as that
 * process is `running`. A sidecar without the method (`-32601`), on another
 * protocol version, with a malformed answer, silent past the budget, or one
 * that closed while its answer was on the way is a spawn failure: the process
 * is killed and the restart policy below decides what happens next. Four such
 * failures in a row end on `'failed'` however far apart they are, because one
 * full budget is half the crash-loop window. `selfTestEcho` stays a
 * best-effort latency probe issued after `running`.
 *
 * ## Restart policy (documented per P1-0 spec)
 *
 * A single fixed process id (`abu-sidecar`) is reused across the sidecar's
 * entire lifetime — including every restart — rather than minting a new id
 * per spawn attempt (unlike `TauriStdioTransport` in mcp/client.ts, which
 * mints a unique id per MCP server connection). This lets the host-specific
 * receive channel (Electron's dedicated preload subscription, or Tauri's
 * `mcp-msg-*` / `mcp-err-*` / `mcp-close-*` listeners) be registered ONCE
 * and reused across restarts, but it also means Rust's process table keeps a
 * dead child's entry around until `mcp_kill` is explicitly called (it does
 * not self-clean on unexpected exit) — so every spawn attempt, including the
 * very first one, is preceded by a defensive (best-effort, errors ignored)
 * `mcp_kill` to clear any stale entry before calling `mcp_spawn`.
 *
 * ANY failure — the initial spawn's `invoke('mcp_spawn')` rejecting, an
 * unexpected `mcp-close-abu-sidecar` event, a `mcp-hung-abu-sidecar` event
 * (Electron's main-process heartbeat — see "F1" below), or 3 consecutive
 * renderer-heartbeat ping timeouts (Tauri's own heartbeat — see "F1" below)
 * — is treated identically by
 * `scheduleRestartOrGiveUp()`: it counts as one entry in a rolling 60s
 * window, and unless that window already holds
 * more than `CRASH_LOOP_MAX_RESTARTS` (3) entries, it schedules exactly one
 * respawn attempt (after a small fixed backoff, `RESTART_BACKOFF_MS`, to
 * avoid a tight spawn loop). Once the window exceeds the threshold, the
 * supervisor gives up: status becomes `'failed'`, a single warning is
 * logged, and no further spawn attempts are made until `startSidecar()` is
 * called again from a clean/failed state.
 *
 * This means a spawn failure on the very first `startSidecar()` call does
 * NOT immediately land on `'failed'` — it is retried (as a "restart") up to
 * 3 more times within the 60s window before the supervisor gives up. Callers
 * never see this as a rejected promise: `startSidecar()` always resolves
 * once the first attempt concludes (success or handed off to the internal
 * retry scheduler); check `getSidecarStatus()` for the eventual outcome.
 *
 * ## Known limitation — stale close-event race
 *
 * Because `mcp-close-abu-sidecar` is a single shared event name reused
 * across every spawn generation, a close event from a process we just
 * force-killed ourselves (a `main-heartbeat-hung` or `heartbeat-hung`
 * forced restart via `forceRestartOnHang()`, or the defensive
 * pre-spawn kill) *could* theoretically arrive at the JS side after we've
 * already respawned and observed `status === 'running'` again, and be
 * misread as a fresh unexpected close. This is mitigated by ignoring close
 * events while `status` is `'starting'` or `'restarting'` (i.e. while a kill
 * we just issued is still in flight) or already `'stopped'`/`'failed'`. A
 * stale event arriving *after* that window closes would incorrectly trigger
 * one extra restart — self-healing (the crash-loop guard bounds the damage,
 * and the next heartbeat cycle re-validates real health). Exact
 * correlation would require tagging close events with a spawn generation on
 * the Rust side, which is out of scope for P1-0 (no Rust changes allowed).
 *
 * ## F1 — two-host heartbeat arrangement (gated by `window.__ABU_SHELL__`)
 *
 * The ping/pong liveness check must run on the process that owns the
 * sidecar's stdio, not a UI thread — a stalled renderer (heavy rendering, a
 * big synchronous task) can make a perfectly healthy sidecar's ping
 * "time out" purely because the renderer couldn't process the reply in
 * time, triggering a false restart storm. Every competitor (WorkBuddy,
 * Cursor, ChatGPT/Codex, TRAE) supervises liveness from the process that
 * owns the child's stdio, never from a UI thread.
 *
 * This module is SHARED by two hosts with different capabilities:
 *
 *   - **Electron** (`electron/mcpBridge.cjs`) has a main process that already
 *     owns the sidecar's stdio, so the ping loop runs THERE (opted in via
 *     `heartbeat: true` on the `mcp_spawn` call below) and signals a hang via
 *     the `mcp-hung-abu-sidecar` event.
 *   - **Tauri** (`src-tauri/src/lib.rs` `mcp_spawn`) has NO such main-process
 *     supervisor (verified — Rust's `mcp_spawn` ignores the unknown
 *     `heartbeat` field entirely), so for Tauri this module runs its OWN
 *     jank-tolerant renderer heartbeat (`startHeartbeat`/`runHeartbeat`,
 *     below) exactly as it always has.
 *
 * The host gate is `window.__ABU_SHELL__.mainSupervisesSidecar` — a global
 * `electron/preload.cjs` exposes via `contextBridge` (absent under Tauri).
 * `attemptSpawn()` only calls `startHeartbeat()` when that flag is falsy
 * (Tauri); Electron never starts the renderer heartbeat at all. Electron's
 * dedicated sidecar channel carries `message`/`error`/`close`/`hung`; Tauri
 * registers the original four `mcp-*-abu-sidecar` listeners (where `hung`
 * remains a harmless no-op because Electron's main heartbeat is absent).
 * Death-on-crash detection (`mcp-close-abu-sidecar` → `handleClose()`) is
 * independent of both heartbeat paths and unaffected by any of this.
 *
 * Both heartbeat paths — the renderer heartbeat's failure-threshold branch
 * and the `mcp-hung-abu-sidecar` listener — funnel through the SAME
 * `forceRestartOnHang()` action (guarded by `status === 'running'`), so
 * there is exactly one restart action, never a double-restart from both
 * paths firing at once.
 *
 * Net invariant: Tauri ⇒ renderer heartbeat active, `mcp-hung` never fires;
 * Electron ⇒ renderer heartbeat never started, main heartbeat + `mcp-hung`
 * active. Host-exclusive by the gate, plus the `status` guard as a backstop.
 */

import { invoke } from '@tauri-apps/api/core';
import { finalizeResponse } from './responseFinalization';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { resolveResource, appDataDir, homeDir, resourceDir } from '@tauri-apps/api/path';
import { isTauriEnv } from '@/utils/tauriEnv';
import { createLogger } from '@/core/logging/logger';
import { useEnterpriseStore } from '@/stores/enterpriseStore';
import { snapshotEnterpriseEntitlement } from '@/core/enterprise/entitlement-state';
import {
  getElectronSidecarBridgeSnapshot,
  subscribeElectronSidecarEvents,
  type ElectronSidecarEvent,
} from '@/utils/electronHost';
import { runtimeErrorType, traceRuntimeEvent } from '@/core/observability/runtimeTrace';
import { FIELD_BREAKDOWN_MIN_BYTES, MEASURED_RPC_METHODS, measurePayloadFields } from '@/core/ipc/payloadFieldSizes';
import { reportError } from '@/utils/consoleError';
import { invokeTextCommand } from '@/core/ipc/rawBodyInvoke';
import { parsePayloadTooLargeError } from '@/core/ipc/payloadTooLarge';
import { APP_VERSION } from '@/utils/version';
import {
  SIDECAR_HANDSHAKE_METHOD,
  SIDECAR_PROTOCOL_VERSION,
  SidecarHandshakeError,
  parseSidecarHandshakeResult,
} from './sidecarProtocol';

const logger = createLogger('sidecar');

/** Fixed id shared by every spawn attempt — see module JSDoc "Restart policy". */
const SIDECAR_ID = 'abu-sidecar';

const HEARTBEAT_INTERVAL_MS = 10_000;
const HEARTBEAT_TIMEOUT_MS = 5_000;
const HEARTBEAT_FAILURE_THRESHOLD = 3;
// The renderer heartbeat (Tauri only — see module JSDoc "F1") runs on the
// renderer's event loop. If a heavy synchronous task (e.g. rendering a
// large/animation-heavy preview page) stalls that loop, the ping's reply
// can't be processed in time AND the timeout timer itself fires late — so a
// ping "times out" even though the sidecar is perfectly healthy. A genuinely
// silent sidecar rejects at ~HEARTBEAT_TIMEOUT_MS (the loop is healthy, the
// timer is on time); a jank-induced timeout rejects much later (the timer
// was delayed along with everything else). If the observed round trip
// exceeds the timeout by more than this margin, the verdict is treated as
// inconclusive (renderer stalled) rather than a real failure — otherwise a
// busy renderer force-kills a healthy sidecar and starts a self-sustaining
// restart storm (the respawn's echo/ping can't be processed either while the
// loop is still stalled). Genuine process death is caught separately by
// handleClose().
const HEARTBEAT_JANK_MARGIN_MS = 5_000;
const REQUEST_DEFAULT_TIMEOUT_MS = 5_000;
/**
 * How long the post-spawn handshake may take. Bounded from below by what a
 * slow start legitimately costs — the Node process start plus the evaluation
 * of the sidecar bundle on a cold disk, for which the main-process liveness
 * monitor already tolerates about 35 s of silence
 * (`electron/mcpBridge.cjs`, 3 × 10 s interval + a 5 s ping timeout) — and
 * from above by the 60 s a send waits for the venue
 * (`sidecarReadiness.ts`), which one full budget has to fit inside.
 */
const HANDSHAKE_TIMEOUT_MS = 30_000;
const CRASH_LOOP_WINDOW_MS = 60_000;
const CRASH_LOOP_MAX_RESTARTS = 3;
/** Small fixed delay before a respawn attempt, to avoid a tight spawn loop. */
const RESTART_BACKOFF_MS = 500;

export type SidecarStatus = 'stopped' | 'starting' | 'running' | 'restarting' | 'failed';
export type SidecarConnectionState = 'connected' | 'recovering' | 'failed';

export interface SidecarConnectionEvent {
  state: SidecarConnectionState;
  reason: 'ready' | 'process-close' | 'process-hung' | 'event-gap' | 'event-gap-unrecoverable' | 'crash-loop';
}

interface JSONRPCResponse {
  jsonrpc?: '2.0';
  id?: string | number | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  /** null when the request was sent with timeoutMs: 0 ("no timeout" — see request() JSDoc). */
  timer: ReturnType<typeof setTimeout> | null;
  /** Removes the optional AbortSignal listener once this request settles. */
  cleanupAbort?: () => void;
}

/** Handler for a sidecar→shell JSON-RPC notification (message with `method`, no `id`). */
export type SidecarNotificationHandler = (params: unknown) => void;

/**
 * Handler for a sidecar→shell JSON-RPC REQUEST (message with `method` AND
 * `id`) — the reverse direction of `request()`. Return the result (sent back
 * as `{ result }`); throw to send back `{ error }` (see `handleIncomingRequest`
 * for the throw→error-code mapping). Registered once per method via
 * `onSidecarRequest()` — P1-3a's `tool.invoke` / `hook.emit` reverse channel
 * (subagentRunner.ts) is the first consumer.
 */
export type SidecarRequestHandler = (params: unknown) => Promise<unknown>;

/**
 * Error type a `SidecarRequestHandler` can throw to control the JSON-RPC
 * error code/data sent back to the sidecar (mirrors `RpcError` on the
 * sidecar's own side — see sidecar/src/protocol.ts). Anything else thrown
 * collapses to the generic -32000 with just a message.
 */
export class SidecarRequestError extends Error {
  code: number;
  data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'SidecarRequestError';
    this.code = code;
    this.data = data;
  }
}

/**
 * Rejection error for a request() call whose response carried a JSON-RPC
 * `error` member. Carries the raw `code`/`data` through (unlike a plain
 * Error, which would lose them) so callers — notably
 * `src/core/llm/sidecarAdapter.ts` — can reconstruct a faithful `LLMError`
 * from `sidecar/src/llmHost.ts`'s `errorDataFor()` payload instead of only
 * seeing a flattened message string.
 */
export class SidecarRpcError extends Error {
  code: number;
  data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(`Sidecar error ${code}: ${message}`);
    this.name = 'SidecarRpcError';
    this.code = code;
    this.data = data;
  }
}

// ── Module state (module-scope singleton — one sidecar per app instance) ──

let status: SidecarStatus = 'stopped';
let listenersReady = false;
let unlisteners: UnlistenFn[] = [];
let deliberatelyStopped = true;
let startPromise: Promise<void> | null = null;
let nextRequestId = 1;
const pendingRequests = new Map<number, PendingRequest>();
const connectionHandlers = new Set<(event: SidecarConnectionEvent) => void>();
/** Wake-ups for in-flight waitForSidecarStatus() calls (#549 cold start). */
const statusWaiters = new Set<() => void>();
let lastSidecarSequence = 0;
let lastSidecarGeneration = 0;
let sidecarEventChain: Promise<void> = Promise.resolve();
let lastConnectionEvent: SidecarConnectionEvent | null = null;

/** Capabilities the running sidecar announced in its handshake; empty whenever it is not `running`. */
let sidecarCapabilities: ReadonlySet<string> = new Set();

/**
 * Bumped by every observed process close. `attemptSpawn` reads it on both
 * sides of the handshake: a close can be dispatched in the same synchronous
 * batch as the answer it rides behind (the replay loop in
 * `deliverDedicatedEvent`), and `handleClose` treats a close during
 * `starting` / `restarting` as the echo of our own kill, so without this the
 * answer's continuation would report `running` for a process that is gone.
 */
let closeEpoch = 0;

/**
 * Spawn attempts in a row whose handshake failed. The crash-loop window below
 * counts by wall clock, and a handshake that runs its full budget spaces its
 * failures further apart than that window is wide, so a sidecar that starts
 * but never answers would restart for ever on the window alone. Reset by a
 * handshake that succeeds, by `startSidecar()` and by a deliberate stop.
 */
let consecutiveHandshakeFailures = 0;

/** method -> handlers, for sidecar→shell notifications (llm.event, llm.chatMeta, ...). See onSidecarNotification(). */
const notificationHandlers = new Map<string, Set<SidecarNotificationHandler>>();

/** method -> handler, for sidecar→shell REQUESTS (tool.invoke, hook.emit, ...). See onSidecarRequest(). Single handler per method (unlike notifications' Set) — a request needs exactly one response. */
const requestHandlers = new Map<string, SidecarRequestHandler>();

/** method -> full-state re-push, used after a failed notify (#549). */
const notifyResyncs = new Map<string, () => void>();
/** Methods whose last notify was lost and whose resync has not run yet (#549). */
const dirtyNotifyMethods = new Set<string>();

/** Renderer-heartbeat state (Tauri path only — see module JSDoc "F1"). */
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let heartbeatFailures = 0;

/** Rolling window of restart timestamps — see "Restart policy" in module JSDoc. */
let restartTimestamps: number[] = [];
let crashLoopWarned = false;
let enterpriseEntitlementUnsub: (() => void) | undefined;

function pushEnterpriseEntitlement(): void {
  if (status !== 'running') return;
  notifySidecar('state.enterpriseEntitlement', {
    entitlement: snapshotEnterpriseEntitlement(useEnterpriseStore.getState().mode),
  });
}

function ensureEnterpriseEntitlementSync(): void {
  enterpriseEntitlementUnsub ??= useEnterpriseStore.subscribe(pushEnterpriseEntitlement);
  // A lost entitlement push would leave the sidecar on a stale (possibly more
  // permissive) mirror — re-push the whole snapshot on the next send (#549).
  notifyResyncs.set('state.enterpriseEntitlement', pushEnterpriseEntitlement);
  pushEnterpriseEntitlement();
}

function stopEnterpriseEntitlementSync(): void {
  enterpriseEntitlementUnsub?.();
  enterpriseEntitlementUnsub = undefined;
  // Released with the subscription; ensureEnterpriseEntitlementSync() puts it
  // back on the next start (#549).
  notifyResyncs.delete('state.enterpriseEntitlement');
}

// ── Public API ──

/** Current supervisor state. Exported for future use/tests. */
export function getSidecarStatus(): SidecarStatus {
  return status;
}

/** True while the sidecar is `running` and its handshake listed `capability`. */
export function sidecarHasCapability(capability: string): boolean {
  return status === 'running' && sidecarCapabilities.has(capability);
}

/**
 * The ONLY way production code changes `status` (#549): every transition wakes
 * pending readiness waiters. Assigning `status` directly would leave a
 * cold-start wait hanging for its full timeout. (`__resetForTests` is the one
 * deliberate exception.)
 */
function setStatus(next: SidecarStatus): void {
  if (status === next) return;
  status = next;
  // Copy: a waiter removes itself from the set as it settles.
  for (const waiter of [...statusWaiters]) waiter();
}

export type SidecarWaitOutcome = 'running' | 'failed' | 'timeout' | 'aborted';

/** `stopped` while waiting counts as `failed`: nobody is going to bring it up. */
function settledOutcome(current: SidecarStatus): SidecarWaitOutcome | null {
  if (current === 'running') return 'running';
  if (current === 'failed' || current === 'stopped') return 'failed';
  return null;
}

/**
 * Wait until the supervisor leaves `starting`/`restarting` (#549 cold start).
 * Never starts the sidecar itself — see sidecarReadiness.waitForSidecarVenue.
 */
export function waitForSidecarStatus(timeoutMs: number, signal?: AbortSignal): Promise<SidecarWaitOutcome> {
  const immediate = settledOutcome(status);
  if (immediate) return Promise.resolve(immediate);
  if (signal?.aborted) return Promise.resolve('aborted');
  return new Promise((resolve) => {
    const finish = (outcome: SidecarWaitOutcome): void => {
      clearTimeout(timer);
      statusWaiters.delete(onStatus);
      signal?.removeEventListener('abort', onAbort);
      resolve(outcome);
    };
    const onStatus = (): void => {
      const outcome = settledOutcome(status);
      if (outcome) finish(outcome);
    };
    const onAbort = (): void => finish('aborted');
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    statusWaiters.add(onStatus);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Subscribe to transport recovery state for task-level status/UI projection. */
export function onSidecarConnectionState(
  handler: (event: SidecarConnectionEvent) => void,
): () => void {
  connectionHandlers.add(handler);
  if (lastConnectionEvent) handler(lastConnectionEvent);
  return () => connectionHandlers.delete(handler);
}

/**
 * Start the sidecar. Idempotent — a call while already `'starting'`,
 * `'running'`, or mid-`'restarting'` is a no-op. Never throws: every
 * failure is caught, logged, and handled by the restart policy (see module
 * JSDoc) so the rest of the app starts up exactly as if this were absent.
 */
export async function startSidecar(): Promise<void> {
  if (!isTauriEnv()) return; // web/E2E: no Tauri process bridge available

  if (status === 'starting' || status === 'running' || status === 'restarting') {
    return; // already active, or a restart is already in flight
  }

  deliberatelyStopped = false;
  crashLoopWarned = false;
  restartTimestamps = [];
  consecutiveHandshakeFailures = 0;

  const attempt = attemptSpawn('initial');
  startPromise = attempt.finally(() => {
    startPromise = null;
  });
  await startPromise;
}

/**
 * Deliberate stop: clears timers, unregisters all Tauri event listeners,
 * kills the process via the bridge, and sets status to `'stopped'`. Used by
 * tests today; will also back a future "sidecar off" toggle.
 */
export async function stopSidecar(): Promise<void> {
  deliberatelyStopped = true;
  stopEnterpriseEntitlementSync();
  stopHeartbeat();
  rejectAllPending(new Error('Sidecar stopped'));
  restartTimestamps = [];
  crashLoopWarned = false;
  consecutiveHandshakeFailures = 0;
  sidecarCapabilities = new Set();
  setStatus('stopped');

  for (const unlisten of unlisteners) {
    unlisten();
  }
  unlisteners = [];
  listenersReady = false;

  try {
    await invoke('mcp_kill', { id: SIDECAR_ID });
  } catch (err) {
    logger.warn('Sidecar mcp_kill failed during stop', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

const textEncoder = new TextEncoder();

function stringParam(params: unknown, key: string): string | undefined {
  if (typeof params !== 'object' || params === null) return undefined;
  const value = (params as Record<string, unknown>)[key];
  return typeof value === 'string' && value.length <= 256 ? value : undefined;
}

const ROUTING_META_KEYS = ['runId', 'conversationId', 'clientMessageId', 'payloadDigest'] as const;

/**
 * #549: diagnostic `mcp_write` headers for the raw-body form. They come from
 * the same message as the body, so main-process observability sees exactly
 * what the line carries; `invokeTextCommand` drops any value the main header
 * schema would refuse.
 */
function routingMeta(method: string, rpcId: number | undefined, params: unknown): Record<string, string> {
  const meta: Record<string, string> = { method };
  if (rpcId !== undefined) meta.rpcId = String(rpcId);
  for (const key of ROUTING_META_KEYS) {
    const value = stringParam(params, key);
    if (value) meta[key] = value;
  }
  return meta;
}

/** Write one JSON-RPC line to the sidecar's stdin (raw body in Electron, #549). */
function sendSidecarLine(
  method: string,
  payload: string,
  meta: Record<string, string>,
  encoded?: Uint8Array,
): Promise<void> {
  return invokeTextCommand('mcp_write', { id: SIDECAR_ID }, payload, { method, meta, encoded });
}

/** Diagnostics must never change request settlement (#549 Task 1 review). */
function traceSafely(emit: () => void): void {
  try {
    emit();
  } catch (err) {
    logger.warn('Sidecar RPC trace failed', { error: runtimeErrorType(err) });
  }
}

/**
 * #549 step 0: record how many bytes a growing RPC put on the wire (numbers
 * only; a per-field breakdown once the payload reaches 1 MiB). Called after the
 * write settles so `outcome` reflects whether the bytes actually left.
 */
function traceRpcSent(method: string, rpcId: number, params: unknown, payloadBytes: number, error?: unknown): void {
  if (!MEASURED_RPC_METHODS.has(method)) return;
  traceRuntimeEvent('renderer.sidecar_rpc_sent', {
    method,
    rpcId: String(rpcId),
    runId: stringParam(params, 'runId'),
    payloadBytes,
    outcome: error === undefined ? 'success' : 'error',
    ...(error === undefined ? {} : { errorType: runtimeErrorType(error) }),
    ...(payloadBytes >= FIELD_BREAKDOWN_MIN_BYTES ? measurePayloadFields(params) : {}),
  });
}

/**
 * Send a JSON-RPC request over the bridge and resolve/reject on the
 * correlated response (matched by numeric id) or timeout. Used internally
 * for the post-spawn self-test echo and (Tauri only) the renderer heartbeat
 * ping — see module JSDoc "F1" for why Electron's heartbeat ping instead
 * runs in electron/mcpBridge.cjs; exported so tests can exercise
 * request/response correlation directly, and for real sidecar calls (e.g.
 * `llm.chat`) routed through this transport.
 *
 * `timeoutMs: 0` means NO timeout — used by `llm.chat`, whose response only
 * settles once an entire (potentially multi-minute) streaming call
 * completes; hang protection for that case lives in the adapters' own
 * heartbeat/idle-timeout machinery (see src/core/llm/heartbeat.ts), not
 * here. Pending requests sent with timeoutMs: 0 still reject like any other
 * pending request when the sidecar process closes (rejectAllPending, called
 * from handleClose()) — they are not immune to that.
 *
 * The timer starts before the write, so it covers the IPC transfer, the
 * boundary validation, the stdin pipe and the sidecar's own parse. A caller
 * whose budget has to grow with the body passes a function instead of a
 * number; it is called once with the encoded byte length of this exact
 * request (#549, `agentStartAckBudgetMs`), so nothing is encoded twice.
 */
export function request(
  method: string,
  params: unknown,
  timeoutMs: number | ((encodedBytes: number) => number) = REQUEST_DEFAULT_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<unknown> {
  drainDirtyNotifyResyncs();
  const id = nextRequestId++;
  const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
  const encoded = textEncoder.encode(payload);
  const budgetMs = typeof timeoutMs === 'function' ? timeoutMs(encoded.byteLength) : timeoutMs;

  return new Promise<unknown>((resolve, reject) => {
    const abortError = (): Error => {
      const reason = signal?.reason;
      if (reason instanceof Error) return reason;
      const error = new Error(typeof reason === 'string' ? reason : `Sidecar request "${method}" aborted`);
      error.name = 'AbortError';
      return error;
    };

    if (signal?.aborted) {
      reject(abortError());
      return;
    }

    const timer = budgetMs > 0
      ? setTimeout(() => {
          const entry = pendingRequests.get(id);
          pendingRequests.delete(id);
          entry?.cleanupAbort?.();
          reject(new Error(`Sidecar request "${method}" timed out after ${budgetMs}ms`));
        }, budgetMs)
      : null;

    const onAbort = (): void => {
      const entry = pendingRequests.get(id);
      if (!entry) return;
      if (entry.timer) clearTimeout(entry.timer);
      pendingRequests.delete(id);
      entry.cleanupAbort?.();
      reject(abortError());
    };
    const cleanupAbort = signal
      ? () => signal.removeEventListener('abort', onAbort)
      : undefined;
    signal?.addEventListener('abort', onAbort, { once: true });

    pendingRequests.set(id, { resolve, reject, timer, cleanupAbort });

    sendSidecarLine(method, payload, routingMeta(method, id, params), encoded).then(() => {
      traceSafely(() => traceRpcSent(method, id, params, encoded.byteLength));
    }, (err: unknown) => {
      // Settle first: a throwing tracer must never strand a request (llm.chat
      // has no timeout).
      const entry = pendingRequests.get(id);
      if (entry) {
        if (entry.timer) clearTimeout(entry.timer);
        pendingRequests.delete(id);
        entry.cleanupAbort?.();
      }
      const tooLarge = parsePayloadTooLargeError(err, method);
      if (tooLarge) {
        // Oversize is its own terminal event (numbers only, full breakdown);
        // it replaces renderer.sidecar_rpc_sent for this request.
        traceSafely(() => traceRuntimeEvent('renderer.sidecar_rpc_payload_too_large', {
          method,
          rpcId: String(id),
          runId: stringParam(params, 'runId'),
          payloadBytes: tooLarge.bytes,
          limitBytes: tooLarge.limit,
          outcome: 'error',
          errorType: 'payload_too_large',
          ...measurePayloadFields(params),
        }));
        reject(tooLarge);
        return;
      }
      traceSafely(() => traceRpcSent(method, id, params, encoded.byteLength, err ?? new Error('mcp_write failed')));
      reject(err instanceof Error ? err : new Error(String(err)));
    });
  });
}

/**
 * Register how to re-send the complete (small) state behind a `state.*`
 * notification. If a notify for `method` fails for any reason other than
 * payload_too_large, the resync runs once before the next outbound send —
 * a dropped notification must not leave the sidecar quietly stale (#549).
 *
 * Returns an unregister function that only removes THIS resync (a stale
 * unregister after a replacement cannot clobber the new one), mirroring
 * `onSidecarRequest`'s discipline.
 */
export function registerSidecarNotifyResync(method: string, resync: () => void): () => void {
  notifyResyncs.set(method, resync);
  return () => {
    if (notifyResyncs.get(method) === resync) notifyResyncs.delete(method);
  };
}

/**
 * Run (once) every resync queued by a failed notify. Called at the start of
 * every outbound send, so the re-push rides the next line to the sidecar
 * instead of needing a timer of its own. A throwing resync is contained: it
 * must never break the send that triggered the drain.
 */
function drainDirtyNotifyResyncs(): void {
  if (dirtyNotifyMethods.size === 0) return;
  const methods = [...dirtyNotifyMethods];
  dirtyNotifyMethods.clear();
  for (const method of methods) {
    try {
      notifyResyncs.get(method)?.();
    } catch (err) {
      logger.warn('Sidecar notify resync threw', {
        method,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/**
 * Send a JSON-RPC notification (no `id`, no response expected) to the
 * sidecar — e.g. `llm.abort`. Fire-and-forget: failures are logged, not
 * thrown, matching the rest of this module's fail-soft contract — but never
 * silent (#549): the failure is a runtime event, and a method with a
 * registered resync re-pushes its full state on the next send.
 */
export function notifySidecar(method: string, params: unknown): void {
  drainDirtyNotifyResyncs();
  const payload = JSON.stringify({ jsonrpc: '2.0', method, params });
  sendSidecarLine(method, payload, { method }).catch((err: unknown) => {
    const tooLarge = parsePayloadTooLargeError(err, method);
    traceSafely(() => traceRuntimeEvent('renderer.sidecar_notify_failed', {
      method,
      outcome: 'error',
      errorType: tooLarge ? 'payload_too_large' : runtimeErrorType(err),
      ...(tooLarge ? { payloadBytes: tooLarge.bytes, limitBytes: tooLarge.limit } : {}),
    }));
    logger.warn('Sidecar notify failed', {
      method,
      error: err instanceof Error ? err.message : String(err),
    });
    // An oversize notification could never succeed on a retry, so re-pushing
    // the same state would only burn another write (#549).
    if (!tooLarge && notifyResyncs.has(method)) dirtyNotifyMethods.add(method);
  });
}

/**
 * Subscribe to a sidecar→shell JSON-RPC notification (`llm.event`,
 * `llm.chatMeta`, ...) — messages with a `method` and no `id`. Returns an
 * unsubscribe function. Multiple handlers per method are supported (Set).
 */
export function onSidecarNotification(method: string, handler: SidecarNotificationHandler): () => void {
  let handlers = notificationHandlers.get(method);
  if (!handlers) {
    handlers = new Set();
    notificationHandlers.set(method, handlers);
  }
  handlers.add(handler);
  return () => {
    const current = notificationHandlers.get(method);
    if (!current) return;
    current.delete(handler);
    if (current.size === 0) notificationHandlers.delete(method);
  };
}

/**
 * Register the (single) handler for a sidecar→shell JSON-RPC REQUEST method
 * — the reverse direction of `request()`. Only one handler per method (a
 * request needs exactly one response; unlike notifications there is no
 * fan-out). Registering a second handler for the same method replaces the
 * first — callers that need "register once at module init" discipline
 * (subagentRunner.ts) are responsible for that themselves (idempotent guard).
 * Returns an unsubscribe function that removes the handler IF it is still
 * the currently-registered one (a stale unsubscribe after a replacement
 * won't clobber the new handler).
 */
export function onSidecarRequest(method: string, handler: SidecarRequestHandler): () => void {
  requestHandlers.set(method, handler);
  return () => {
    if (requestHandlers.get(method) === handler) {
      requestHandlers.delete(method);
    }
  };
}

/** Reset all module state for test isolation. Not used by production code. */
export function __resetForTests(): void {
  stopEnterpriseEntitlementSync();
  // Direct assignment on purpose: a reset is not a transition — waiters from
  // the previous test are dropped below, not notified.
  status = 'stopped';
  statusWaiters.clear();
  listenersReady = false;
  unlisteners = [];
  deliberatelyStopped = true;
  startPromise = null;
  nextRequestId = 1;
  for (const entry of pendingRequests.values()) {
    if (entry.timer) clearTimeout(entry.timer);
  }
  pendingRequests.clear();
  notificationHandlers.clear();
  requestHandlers.clear();
  notifyResyncs.clear();
  dirtyNotifyMethods.clear();
  connectionHandlers.clear();
  lastSidecarSequence = 0;
  lastSidecarGeneration = 0;
  sidecarEventChain = Promise.resolve();
  lastConnectionEvent = null;
  sidecarCapabilities = new Set();
  closeEpoch = 0;
  consecutiveHandshakeFailures = 0;
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  heartbeatFailures = 0;
  restartTimestamps = [];
  crashLoopWarned = false;
}

// ── Spawn / restart machinery ──

function handleErrorLine(line: string): void {
  const level = /\]\s*\[(debug|info|warn|error)\]/.exec(line)?.[1];
  if (level === 'debug') logger.debug('Sidecar stderr', { line });
  else if (level === 'info') logger.info('Sidecar stderr', { line });
  else if (level === 'error') logger.error('Sidecar stderr', { line });
  else logger.warn('Sidecar stderr', { line });
}

function publishConnectionState(event: SidecarConnectionEvent): void {
  if (
    lastConnectionEvent?.state === event.state
    && lastConnectionEvent.reason === event.reason
  ) return;
  lastConnectionEvent = event;
  for (const handler of connectionHandlers) {
    try {
      handler(event);
    } catch (err) {
      logger.warn('Sidecar connection-state handler threw', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

function dispatchDedicatedEvent(event: ElectronSidecarEvent): void {
  if (event.sequence <= lastSidecarSequence) return;
  lastSidecarSequence = event.sequence;
  lastSidecarGeneration = event.generation;
  if (event.type === 'message') {
    handleMessage(event.payload);
  } else if (event.type === 'error') {
    handleErrorLine(event.payload);
  } else if (event.type === 'close') {
    publishConnectionState({ state: 'recovering', reason: 'process-close' });
    handleClose();
  } else if (event.type === 'hung') {
    publishConnectionState({ state: 'recovering', reason: 'process-hung' });
    void forceRestartOnHang('main-heartbeat-hung');
  }
}

async function deliverDedicatedEvent(event: ElectronSidecarEvent): Promise<void> {
  if (
    event.sequence <= lastSidecarSequence
    || (lastSidecarGeneration > 0 && event.generation < lastSidecarGeneration)
  ) return;
  // A fresh preload after a full renderer reload has no safe callback/tool
  // context to replay old reverse-RPC requests into. Persisted active runs
  // are finalized by chatStore's reload recovery instead, so establish a
  // new cursor at the first live event and never re-execute historical tool
  // calls from main's replay window.
  if (lastSidecarSequence === 0 && event.sequence > 1) {
    lastSidecarSequence = event.sequence - 1;
    lastSidecarGeneration = event.generation;
  }
  const expectedSequence = lastSidecarSequence + 1;
  if (event.sequence !== expectedSequence) {
    publishConnectionState({ state: 'recovering', reason: 'event-gap' });
    const snapshot = await getElectronSidecarBridgeSnapshot(lastSidecarSequence);
    if (!snapshot) {
      // The current event may itself be a reverse RPC request. Do not execute
      // any suffix of a stream whose missing prefix cannot be reconciled.
      lastSidecarSequence = Math.max(lastSidecarSequence, event.sequence);
      lastSidecarGeneration = Math.max(lastSidecarGeneration, event.generation);
      publishConnectionState({ state: 'failed', reason: 'event-gap-unrecoverable' });
      rejectAllPending(new Error('Sidecar event channel could not reconcile a missing response'));
      return;
    }

    if (snapshot.truncated) {
      // A partial replay can contain local tool/approval requests. Reject the
      // stream before dispatching any of them: applying a suffix could repeat
      // a side effect whose earlier completion frame was the missing event.
      lastSidecarSequence = Math.max(lastSidecarSequence, snapshot.lastSequence, event.sequence);
      lastSidecarGeneration = Math.max(lastSidecarGeneration, snapshot.generation, event.generation);
      publishConnectionState({ state: 'failed', reason: 'event-gap-unrecoverable' });
      rejectAllPending(new Error('Sidecar event channel lost responses before its replay window'));
      return;
    }

    const replay = [...snapshot.events].sort((left, right) => left.sequence - right.sequence);
    for (const replayEvent of replay) dispatchDedicatedEvent(replayEvent);
    if (event.sequence > lastSidecarSequence) dispatchDedicatedEvent(event);
  } else {
    dispatchDedicatedEvent(event);
  }

  if (status === 'running') publishConnectionState({ state: 'connected', reason: 'ready' });
}

async function ensureListeners(): Promise<void> {
  if (listenersReady) return;
  listenersReady = true;

  const unsubscribeDedicated = subscribeElectronSidecarEvents((event) => {
    sidecarEventChain = sidecarEventChain
      .then(() => deliverDedicatedEvent(event))
      .catch((err: unknown) => {
        publishConnectionState({ state: 'failed', reason: 'event-gap-unrecoverable' });
        rejectAllPending(err instanceof Error ? err : new Error(String(err)));
      });
  });
  if (unsubscribeDedicated) {
    unlisteners = [unsubscribeDedicated];
    return;
  }

  const unlistenMsg = await listen<string>(`mcp-msg-${SIDECAR_ID}`, (event) => {
    handleMessage(event.payload);
  });
  const unlistenErr = await listen<string>(`mcp-err-${SIDECAR_ID}`, (event) => {
    // B1 (P1-3d follow-up): sidecar stderr used to be logged at `debug`, i.e.
    // invisible in dev — so EVERY sidecar-internal diagnostic (the memory
    // extractor's `[Memory] …`, any uncaught runtime error, a stray
    // console.log the stdout-guard redirects here) silently vanished. That's
    // the observability gap that made 3d-2's runtime verification impossible.
    // The sidecar logger shim tags each line `[sidecar:mod] [level] …`; route
    // to the matching shell level so real sidecar warn/error surface. An
    // UNTAGGED line (redirected console.log, or a raw thrown error with no
    // level) is surfaced at `warn` — better loud than lost.
    handleErrorLine(event.payload);
  });
  const unlistenClose = await listen<string>(`mcp-close-${SIDECAR_ID}`, () => {
    handleClose();
  });
  // F1 — Electron's main-process liveness heartbeat (electron/mcpBridge.cjs)
  // signals a hung-but-alive sidecar here. Registered unconditionally (both
  // hosts) — under Tauri this event is simply never emitted (no main-process
  // heartbeat exists there; see module JSDoc "F1"), so this listener is a
  // harmless no-op on that host.
  const unlistenHung = await listen<string>(`mcp-hung-${SIDECAR_ID}`, () => {
    void forceRestartOnHang('main-heartbeat-hung');
  });

  unlisteners = [unlistenMsg, unlistenErr, unlistenClose, unlistenHung];
}

async function attemptSpawn(kind: 'initial' | 'restart'): Promise<void> {
  setStatus(kind === 'initial' ? 'starting' : 'restarting');
  sidecarCapabilities = new Set();

  // Listeners must be live before we spawn, so we never miss an early
  // stdout line or an immediate crash.
  await ensureListeners();

  // Defensive: clear any stale process table entry (see "Restart policy" in
  // module JSDoc). No-op — and emits no close event — if nothing was there.
  await invoke('mcp_kill', { id: SIDECAR_ID }).catch(() => {});

  let entryPath: string;
  try {
    entryPath = await resolveResource('sidecar/index.mjs');
  } catch (err) {
    handleSpawnFailure(err, 'resolve-resource-failed');
    return;
  }

  // Bootstrap env vars for sidecar/src/bootstrap.ts — the two Tauri-only
  // directories a plain Node process can't derive itself (appDataDir depends
  // on the app's bundle identifier; resourceDir depends on Tauri's
  // dev-vs-packaged resource resolution). Passed as spawn-time env vars
  // (available synchronously via process.env from the sidecar's very first
  // line — no post-spawn race) rather than a notification; see
  // bootstrap.ts's module doc for the full rationale. Best-effort per this
  // module's own "every failure path MUST be fail-soft" rule: a resolution
  // failure here is logged and the var is simply omitted, never fails the
  // spawn — nothing in the sidecar's CURRENT role depends on these yet.
  const spawnEnv: Record<string, string> = {};
  try {
    spawnEnv.ABU_APP_DATA_DIR = await appDataDir();
  } catch (err) {
    logger.warn('Failed to resolve appDataDir for sidecar bootstrap', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  try {
    spawnEnv.ABU_RESOURCE_DIR = await resourceDir();
  } catch (err) {
    logger.warn('Failed to resolve resourceDir for sidecar bootstrap', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  // Home is derivable in plain Node (os.homedir()), but the SHELL's home can
  // legitimately differ from it: electron/main.cjs redirects
  // app.getPath('home') into the launch-scoped E2E data root so isolated runs
  // never touch the developer's real ~/.abu state. Passing the shell-resolved
  // value keeps sidecar-side ~/.abu paths (memdir, skills) identical to the
  // renderer's BY CONSTRUCTION in every mode — in a normal run it equals
  // os.homedir(), so behavior is unchanged. Fail-soft like the two above:
  // sidecar/src/bootstrap.ts falls back to os.homedir() when absent.
  try {
    spawnEnv.ABU_HOME_DIR = await homeDir();
  } catch (err) {
    logger.warn('Failed to resolve homeDir for sidecar bootstrap', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  try {
    // heartbeat: true opts this child into electron/mcpBridge.cjs's
    // main-process liveness monitor (Electron only — Rust's mcp_spawn
    // ignores this field) — see module JSDoc "F1 — two-host heartbeat
    // arrangement".
    await invoke('mcp_spawn', { id: SIDECAR_ID, command: 'node', args: [entryPath], env: spawnEnv, heartbeat: true });
  } catch (err) {
    handleSpawnFailure(err, 'spawn-failed');
    return;
  }

  // The process exists; whether it is a sidecar this shell can talk to is only
  // known once it answers the handshake. Until then the status stays
  // `starting` / `restarting`, so a send keeps waiting (sidecarReadiness.ts).
  const handshakeStartedAt = Date.now();
  const closeEpochBeforeHandshake = closeEpoch;
  try {
    const answer = parseSidecarHandshakeResult(await request(
      SIDECAR_HANDSHAKE_METHOD,
      { protocolVersion: SIDECAR_PROTOCOL_VERSION, shellVersion: APP_VERSION },
      HANDSHAKE_TIMEOUT_MS,
    ));
    if (closeEpoch !== closeEpochBeforeHandshake) {
      // The process died with its answer already on the way, so the answer is
      // about a process that no longer exists. Typed conversion: an answer
      // that arrived too late is reported as the handshake failure it is.
      throw new Error('Sidecar closed while its handshake was in flight');
    }
    sidecarCapabilities = new Set(answer.capabilities);
    consecutiveHandshakeFailures = 0;
  } catch (err) {
    consecutiveHandshakeFailures += 1;
    // Same ending as a failed spawn: no half-started process is left behind,
    // and the restart policy decides what happens next. Under Electron the
    // kill emits no close event of its own (`electron/mcpBridge.cjs`, a child
    // killed through `mcp_kill` is no longer the registered one); on the Tauri
    // listener path its echo arrives while the status is `starting` /
    // `restarting`, which `handleClose` reads as our own kill. Either way the
    // failure is counted here, once.
    await invoke('mcp_kill', { id: SIDECAR_ID }).catch(() => {});
    handleSpawnFailure(err, handshakeFailureReason(err));
    return;
  }
  // Diagnostics never decide whether this start completes (see `traceSafely`).
  traceSafely(() => traceRuntimeEvent('renderer.sidecar_handshake_completed', {
    sidecarId: SIDECAR_ID,
    stage: 'running',
    outcome: 'success',
    durationMs: Date.now() - handshakeStartedAt,
  }));

  setStatus('running');
  publishConnectionState({ state: 'connected', reason: 'ready' });
  // Seed after every spawn/restart, then stream heartbeat/store changes.
  ensureEnterpriseEntitlementSync();
  // Host gate (see module JSDoc "F1"): only Tauri (no main-process
  // supervisor) runs the renderer heartbeat; Electron's main-process
  // heartbeat + mcp-hung listener handle liveness there instead.
  if (!mainSupervisesSidecar()) {
    startHeartbeat();
  }
  void selfTestEcho();
}

function handshakeFailureReason(err: unknown): string {
  if (err instanceof SidecarRpcError && err.code === -32601) return 'handshake-unsupported';
  if (err instanceof SidecarHandshakeError) {
    return err.code === 'protocol_incompatible' ? 'handshake-incompatible' : 'handshake-malformed';
  }
  return 'handshake-failed';
}

function handleSpawnFailure(err: unknown, reason: string): void {
  logger.warn('Sidecar spawn failed', {
    reason,
    error: err instanceof Error ? err.message : String(err),
  });
  scheduleRestartOrGiveUp(reason);
}

/**
 * Central restart decision point — see "Restart policy" in the module
 * JSDoc. Called on any failure (spawn error, unexpected close, heartbeat
 * hang). Either schedules exactly one respawn attempt, or gives up.
 */
function scheduleRestartOrGiveUp(reason: string): void {
  if (deliberatelyStopped) {
    setStatus('stopped');
    return;
  }

  const now = Date.now();
  restartTimestamps.push(now);
  restartTimestamps = restartTimestamps.filter((t) => now - t <= CRASH_LOOP_WINDOW_MS);

  // Two ways to give up. The rolling window catches a process that dies often
  // and fast. Handshake failures are counted consecutively instead, because a
  // handshake that runs its full budget puts more than the window's width
  // between one failure and the next.
  const windowExhausted = restartTimestamps.length > CRASH_LOOP_MAX_RESTARTS;
  if (windowExhausted || consecutiveHandshakeFailures > CRASH_LOOP_MAX_RESTARTS) {
    const attemptCount = windowExhausted ? restartTimestamps.length : consecutiveHandshakeFailures;
    const summary = windowExhausted
      ? `Sidecar crash-looped: ${attemptCount} restarts within ${CRASH_LOOP_WINDOW_MS}ms`
      : `Sidecar crash-looped: ${attemptCount} starts in a row whose handshake failed`;
    setStatus('failed');
    publishConnectionState({ state: 'failed', reason: 'crash-loop' });
    if (!crashLoopWarned) {
      crashLoopWarned = true;
      logger.warn('Sidecar crash-looped — giving up', { reason, summary });
      traceRuntimeEvent('renderer.sidecar_crash_loop', {
        sidecarId: SIDECAR_ID,
        reason,
        attemptCount,
        outcome: 'error',
        errorType: 'sidecar_crash_loop',
      });
      // Repeated respawns already failed, so the agent runtime is gone for the
      // rest of this session — the one sidecar signal worth a remote report.
      // reportError() no-ops when the user opted out of telemetry.
      reportError('sidecar_crash', reason, undefined, undefined, summary);
    }
    return;
  }

  setStatus('restarting');
  logger.warn('Sidecar restarting', { reason, attempt: restartTimestamps.length });
  // Local-only: a single respawn is routine and recovers on its own, so it is
  // recorded for diagnosis but never reported remotely.
  traceRuntimeEvent('renderer.sidecar_restart_scheduled', {
    sidecarId: SIDECAR_ID,
    reason,
    attemptCount: restartTimestamps.length,
    stage: 'restarting',
    outcome: 'error',
  });
  setTimeout(() => {
    void attemptSpawn('restart');
  }, RESTART_BACKOFF_MS);
}

async function selfTestEcho(): Promise<void> {
  const start = Date.now();
  try {
    await request('echo', { selfTest: true }, REQUEST_DEFAULT_TIMEOUT_MS);
    logger.debug('Sidecar self-test echo round-trip', { latencyMs: Date.now() - start });
  } catch (err) {
    logger.warn('Sidecar self-test echo failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// ── Heartbeat (two hosts, one restart path — see module JSDoc "F1") ──

/**
 * Host gate: true when the ELECTRON main process supervises sidecar
 * liveness itself (electron/mcpBridge.cjs's heartbeat + the
 * `mcp-hung-abu-sidecar` listener below) — in which case this module must
 * NOT also run its own renderer heartbeat. `window.__ABU_SHELL__` is only
 * ever exposed by `electron/preload.cjs`; under Tauri it's simply absent, so
 * this reads `false` there and the renderer heartbeat (below) runs as usual.
 * Read fresh on every call (not cached at module scope) so it reflects the
 * actual current host — real production processes never change host
 * mid-session, but tests toggle it per-case.
 */
function mainSupervisesSidecar(): boolean {
  return (
    typeof window !== 'undefined' &&
    !!(window as unknown as { __ABU_SHELL__?: { mainSupervisesSidecar?: boolean } }).__ABU_SHELL__
      ?.mainSupervisesSidecar
  );
}

function startHeartbeat(): void {
  stopHeartbeat();
  heartbeatFailures = 0;
  heartbeatTimer = setInterval(() => {
    void runHeartbeat();
  }, HEARTBEAT_INTERVAL_MS);
}

function stopHeartbeat(): void {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

/**
 * Tauri-only renderer heartbeat (see module JSDoc "F1" — Electron's
 * equivalent liveness ping runs in electron/mcpBridge.cjs instead, and is
 * never started here since `mainSupervisesSidecar()` gates `startHeartbeat()`
 * out of `attemptSpawn()` on that host).
 */
async function runHeartbeat(): Promise<void> {
  if (status !== 'running') return;
  // Monotonic clock — NOT Date.now(): a wall-clock forward step (NTP correction,
  // sleep/wake) between capturing `start` and measuring `elapsed` must not
  // inflate the reading and misclassify a real on-time failure as jank.
  const start = performance.now();
  try {
    await request('ping', undefined, HEARTBEAT_TIMEOUT_MS);
    heartbeatFailures = 0;
  } catch (err) {
    // Renderer-jank false-positive guard (see HEARTBEAT_JANK_MARGIN_MS): a
    // timeout that took FAR longer than HEARTBEAT_TIMEOUT_MS to reject means the
    // renderer event loop was stalled (the timer itself fired late), not that
    // the sidecar is unresponsive — the reply may have arrived on stdout but
    // couldn't be processed in time. Don't count it as a failure or the busy
    // renderer force-kills a healthy sidecar and starts a restart storm. A real
    // hung sidecar rejects at ~HEARTBEAT_TIMEOUT_MS (loop healthy, timer on
    // time) and still counts; genuine process death is caught by handleClose().
    const elapsed = performance.now() - start;
    if (elapsed > HEARTBEAT_TIMEOUT_MS + HEARTBEAT_JANK_MARGIN_MS) {
      // Inconclusive tick — we could not get a verdict. RESET the consecutive-
      // failure streak rather than leaving a stale count: a masked cycle must not
      // combine with an earlier real failure and a later real failure to trip a
      // spurious restart of a sidecar that may have recovered in between.
      heartbeatFailures = 0;
      logger.warn('Sidecar heartbeat inconclusive — renderer event loop stalled, not counting as failure', {
        elapsedMs: elapsed,
        heartbeatTimeoutMs: HEARTBEAT_TIMEOUT_MS,
      });
      return;
    }
    heartbeatFailures += 1;
    if (heartbeatFailures < HEARTBEAT_FAILURE_THRESHOLD) {
      logger.warn('Sidecar heartbeat failed', {
        failures: heartbeatFailures,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    logger.warn('Sidecar heartbeat threshold exceeded — forcing restart', {
      failures: heartbeatFailures,
    });
    heartbeatFailures = 0;
    await forceRestartOnHang('heartbeat-hung');
  }
}

/**
 * Single shared restart action for BOTH heartbeat paths — the Tauri
 * renderer heartbeat's threshold branch (`runHeartbeat` above) and the
 * `mcp-hung-abu-sidecar` listener (Electron's main-process monitor,
 * `ensureListeners()` below) — so there is exactly one restart action
 * regardless of which host/path triggered it. Guarded to
 * `status === 'running'` so a hang signal that arrives while a restart/stop
 * is already in flight (or after one just completed) doesn't pile on a
 * second, redundant restart.
 */
async function forceRestartOnHang(reason: string): Promise<void> {
  if (status !== 'running') return;
  logger.warn('Sidecar heartbeat hung — forcing restart', { reason });
  stopHeartbeat();
  // Flip to 'restarting' BEFORE killing, so the close event this kill
  // triggers is recognized as self-initiated by handleClose() below.
  setStatus('restarting');
  await invoke('mcp_kill', { id: SIDECAR_ID }).catch(() => {});
  scheduleRestartOrGiveUp(reason);
}

// ── Event handlers ──

function handleMessage(raw: string): void {
  let msg: JSONRPCResponse;
  try {
    msg = JSON.parse(raw) as JSONRPCResponse;
  } catch {
    logger.warn('Sidecar sent malformed message on stdout', { raw });
    return;
  }

  // Incoming REQUEST *from* the sidecar (has `method` AND `id`) — the
  // reverse direction of request()/onSidecarRequest(). Discriminated BEFORE
  // the notification check below so it takes priority when both `method`
  // and `id` are present. Sidecar-minted ids are STRINGS ('sq-N' —
  // sidecar/src/protocol.ts's outbound-request id scheme); our own outbound
  // request ids (nextRequestId, below) are NUMBERS — the two id spaces are
  // disjoint by construction, so a string id here can never collide with a
  // response to a request we sent (the response-correlation branch further
  // below only matches `typeof msg.id === 'number'`).
  if (typeof msg.method === 'string' && msg.id !== undefined) {
    void handleIncomingRequest(msg.method, msg.id, msg.params);
    return;
  }

  // Notification (has `method`, no `id`) — e.g. llm.event / llm.chatMeta.
  // Dispatch to subscribers registered via onSidecarNotification(); drop
  // silently if nobody is listening for this method.
  if (typeof msg.method === 'string' && msg.id === undefined) {
    const handlers = notificationHandlers.get(msg.method);
    if (handlers) {
      for (const handler of handlers) {
        try {
          handler(msg.params);
        } catch (err) {
          logger.warn('Sidecar notification handler threw', {
            method: msg.method,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
    return;
  }

  if (typeof msg.id !== 'number') return; // not a response to a request we sent

  const entry = pendingRequests.get(msg.id);
  if (!entry) return; // no matching pending request (late/duplicate) — ignore

  if (entry.timer) clearTimeout(entry.timer);
  pendingRequests.delete(msg.id);
  entry.cleanupAbort?.();

  if (msg.error) {
    entry.reject(new SidecarRpcError(msg.error.code, msg.error.message, msg.error.data));
  } else {
    entry.resolve(msg.result);
  }
}

/**
 * Dispatch one incoming request from the sidecar to its registered handler
 * and write the JSON-RPC response back over the same `mcp_write` pipe.
 * Unknown method → -32601 (mirrors sidecar/src/main.ts's own unknown-method
 * handling for symmetry). Handler throw → -32000, carrying `.data` through
 * if the thrown error has one (mirrors sidecar/src/protocol.ts's `RpcError`
 * / `errorFromCaught` convention on the other side of the pipe).
 */
async function handleIncomingRequest(
  method: string,
  id: string | number | null,
  params: unknown,
): Promise<void> {
  const handler = requestHandlers.get(method);
  if (!handler) {
    await writeRpcMessage({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }, method);
    return;
  }

  try {
    let result = await handler(params);
    while (true) {
      const finalized = finalizeResponse(result);
      if (finalized instanceof Promise) {
        result = await finalized;
        continue;
      }
      await writeRpcMessage({ jsonrpc: '2.0', id, result: finalized }, method);
      break;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const data = err instanceof SidecarRequestError ? err.data : undefined;
    const code = err instanceof SidecarRequestError ? err.code : -32000;
    await writeRpcMessage({
      jsonrpc: '2.0',
      id,
      error: data !== undefined ? { code, message, data } : { code, message },
    }, method);
  }
}

/**
 * Write one JSON-RPC response to an incoming sidecar request. Fail-soft (it
 * never throws) but never silent (#549): if the response cannot be delivered,
 * the sidecar still gets a small error so its awaiting request settles instead
 * of hanging — on the unbounded `tool.invoke` a missing answer hangs FOREVER,
 * which is the #549 symptom itself. The fallback carries numbers and the
 * method name only — never any part of the result or of the handler's error.
 *
 * `isFallback` says whether THIS payload is already the small substitute. The
 * decision is by intent, not by shape: a `-32601` and a handler-thrown `-32000`
 * both carry `error` yet are ordinary responses whose own body (an arbitrary
 * `err.message`, arbitrary `SidecarRequestError.data`) can itself be refused as
 * oversize, and they need the substitute just as much as a result does.
 */
async function writeRpcMessage(
  payload: { jsonrpc: '2.0'; id: string | number | null; result?: unknown; error?: unknown },
  method: string,
  isFallback = false,
): Promise<void> {
  try {
    await sendSidecarLine(`${method}.response`, JSON.stringify(payload), {});
    return;
  } catch (err) {
    const tooLarge = parsePayloadTooLargeError(err, method);
    traceSafely(() => traceRuntimeEvent('renderer.sidecar_response_write_failed', {
      method,
      rpcId: String(payload.id),
      // Which write was refused: the real answer, or the small substitute for
      // it (the latter means the sidecar got NOTHING for this request).
      stage: isFallback ? 'fallback' : 'response',
      outcome: 'error',
      errorType: tooLarge ? 'payload_too_large' : runtimeErrorType(err),
      ...(tooLarge ? { payloadBytes: tooLarge.bytes, limitBytes: tooLarge.limit } : {}),
    }));
    logger.warn('Failed to write response to an incoming sidecar request', {
      method,
      error: err instanceof Error ? err.message : String(err),
    });
    if (isFallback) return; // this WAS the substitute; don't loop
    const error = tooLarge
      ? {
          code: -32000,
          message: `The result of ${method} is too large to return (${tooLarge.bytes} bytes > ${tooLarge.limit} bytes).`,
          data: { code: 'payload_too_large', bytes: tooLarge.bytes, limit: tooLarge.limit, method },
        }
      : {
          code: -32000,
          message: `The result of ${method} could not be delivered.`,
          data: { code: 'response_write_failed', method },
        };
    await writeRpcMessage({ jsonrpc: '2.0', id: payload.id, error }, method, true);
  }
}

function handleClose(): void {
  closeEpoch += 1;
  sidecarCapabilities = new Set();
  stopHeartbeat();
  rejectAllPending(new Error('Sidecar process closed'));

  if (deliberatelyStopped) {
    setStatus('stopped');
    return;
  }

  if (status === 'starting' || status === 'restarting' || status === 'failed') {
    // Echo of a kill we just issued ourselves (defensive pre-spawn kill or a
    // forceRestartOnHang()-forced kill, from either heartbeat path), or
    // we've already given up — don't double-count this as a new failure. See
    // "Known limitation" in the module JSDoc for the residual race this
    // doesn't fully close.
    return;
  }

  scheduleRestartOrGiveUp('close');
}

function rejectAllPending(err: Error): void {
  for (const entry of pendingRequests.values()) {
    if (entry.timer) clearTimeout(entry.timer);
    entry.cleanupAbort?.();
    entry.reject(err);
  }
  pendingRequests.clear();
}
