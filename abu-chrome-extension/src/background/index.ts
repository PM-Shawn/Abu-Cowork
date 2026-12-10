/**
 * Service Worker — Background script for Abu Browser Extension.
 *
 * Responsibilities:
 * 1. Discover bridge WS port + auth token via HTTP discovery endpoint (port 9875)
 * 2. Maintain WebSocket connection to abu-browser-bridge
 * 3. Route commands from bridge to content scripts
 * 4. Handle tab-level operations (get_tabs, navigate, screenshot)
 */

import type { BridgeRequest, BridgeResponse, FrameTree, JsDialogAction } from '../shared/types.js';
import { MAIN_FRAME_REF } from '../shared/types.js';
import { CONTENT_SCRIPT_ACTIONS } from './contentActions.js';
import { noCaptureAreaRefusal } from '../shared/captureArea.js';
import {
  createDownloadTracker,
  downloadResultFor,
  hostOf,
  type DownloadItemLike,
} from './downloads.js';
import {
  ambiguousFrameMessage,
  createFrameStore,
  hostFrameStamp,
  type FrameInjection,
} from './frames.js';
import {
  chromeGetDialogResult,
  chromeHandleDialogResult,
  JS_DIALOG_AUTO_DISMISS_MS,
  pageWorldArmDialogAnswer,
  pageWorldReadDialogState,
  runInPageWorld,
} from './pageDialogs.js';
import {
  TAB_TARGETED_ACTIONS,
  classifyInbound,
  createTabClaimStore,
  isLegacyOwner,
  ownerFromPayload,
  resolveTargetTab,
  tabListingFor,
  type BridgeInbound,
  type TabResolutionDeps,
} from './tabClaims.js';

/**
 * Mirrors `clampDownloadWait` in `abu-browser-bridge/src/locators.ts`.
 *
 * The bridge already clamps, so this is the second lock rather than the first:
 * a payload that reached this worker with an unbounded wait would otherwise
 * hold a service worker open for as long as it liked.
 */
function clampDownloadWait(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 30_000;
  return Math.min(Math.floor(n), 120_000);
}

// Discovery endpoint (fixed port) and fallback WS ports
const DISCOVERY_URL = 'http://127.0.0.1:9875/status';
const FIXED_WS_PORT = 9876;
const RECONNECT_DELAYS = [1000, 2000, 4000, 8000, 15000, 30000];
const CONTENT_SCRIPT_TIMEOUT = 30_000; // 30s timeout for content script responses

let ws: WebSocket | null = null;
let reconnectAttempt = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let isConnecting = false;

// --- Recent operations log (for popup display) ---
const MAX_RECENT_OPS = 20;
const recentOps: { action: string; success: boolean; time: number }[] = [];

function logOp(action: string, success: boolean): void {
  recentOps.unshift({ action, success, time: Date.now() });
  if (recentOps.length > MAX_RECENT_OPS) recentOps.length = MAX_RECENT_OPS;
}

// --- Track the user's last active tab ---
let lastActiveTabId: number | null = null;
let lastActiveWindowId: number | null = null;

// Restore from session storage on SW startup, then backfill if empty
chrome.storage.session.get(['lastActiveTabId', 'lastActiveWindowId'], (result) => {
  if (result.lastActiveTabId) lastActiveTabId = result.lastActiveTabId;
  if (result.lastActiveWindowId) lastActiveWindowId = result.lastActiveWindowId;
  console.log(`[abu-ext] Restored tracking: tab=${lastActiveTabId}, window=${lastActiveWindowId}`);

  // If tracking is empty (extension just installed/reloaded), initialize from current state
  if (!lastActiveTabId || !lastActiveWindowId) {
    chrome.windows.getLastFocused({ populate: true }, (win) => {
      if (win && win.type === 'normal' && win.id && win.tabs) {
        const activeTab = win.tabs.find(t => t.active);
        if (activeTab?.id) {
          saveTracking(activeTab.id, win.id);
          console.log(`[abu-ext] Initialized tracking from getLastFocused: tab=${activeTab.id}, window=${win.id}`);
        }
      }
    });
  }
});

function saveTracking(tabId: number, windowId: number): void {
  lastActiveTabId = tabId;
  lastActiveWindowId = windowId;
  chrome.storage.session.set({ lastActiveTabId: tabId, lastActiveWindowId: windowId });
}

// Only an activation requested by a screenshot is excluded. Consume its event
// once, and always release on update completion/failure; capture/paint waits do
// not mask user switches. Chrome delivers onActivated before update resolves.
const screenshotActivations = new Set<{ tabId: number; windowId: number }>();

async function activateForScreenshot(tabId: number, windowId: number): Promise<void> {
  const activation = { tabId, windowId };
  screenshotActivations.add(activation);
  try {
    await chrome.tabs.update(tabId, { active: true });
  } finally {
    screenshotActivations.delete(activation);
  }
}

chrome.tabs.onActivated.addListener((activeInfo) => {
  const activation = [...screenshotActivations].find(
    pending => pending.tabId === activeInfo.tabId && pending.windowId === activeInfo.windowId,
  );
  if (activation) {
    screenshotActivations.delete(activation);
    return;
  }
  saveTracking(activeInfo.tabId, activeInfo.windowId);
});

chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId !== chrome.windows.WINDOW_ID_NONE) {
    chrome.tabs.query({ active: true, windowId }, (tabs) => {
      if (tabs[0]?.id) {
        saveTracking(tabs[0].id, windowId);
      }
    });
  }
});

// --- Task-level tab claims ---
//
// `lastActiveTabId` above is the USER's tab, and until now it was also what a
// request without an explicit `tabId` acted on — so two tasks could drive the
// same signed-in page and a tabId-less `query_js` followed the user around.
// Requests carry `ownerId`/`runId`; `tabClaims` turns those into per-task tab
// ownership, mirroring `electron/browserHost.cjs` (see tabClaims.ts).
const tabClaims = createTabClaimStore();

const tabResolution: TabResolutionDeps = {
  tabExists: async (tabId) => {
    try {
      await chrome.tabs.get(tabId);
      return true;
    } catch {
      return false;
    }
  },
  // Read on the legacy (no `ownerId`) path only — an owned request never falls
  // back to the user's active tab.
  lastActiveTabId: () => lastActiveTabId,
  now: () => Date.now(),
  log: (message) => console.log(`[abu-ext] ${message}`),
};

// --- Connection State ---

interface ConnectionState {
  connected: boolean;
  lastConnected: number | null;
  reconnecting: boolean;
  port: number | null;
  error: string | null;
  discoveryOk: boolean;
}

const state: ConnectionState = {
  connected: false,
  lastConnected: null,
  reconnecting: false,
  port: null,
  error: null,
  discoveryOk: false,
};

// --- Port Discovery ---

interface DiscoveryResponse {
  wsPort: number;
  pid: number;
  extensionConnected: boolean;
  uptime: number;
  version: string;
  token?: string;
}

// Cached auth token from discovery
let bridgeAuthToken: string | null = null;

/**
 * Query the bridge's HTTP discovery endpoint to find the WS port and auth token.
 */
async function discoverPort(): Promise<number | null> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2000);

    const res = await fetch(DISCOVERY_URL, { signal: controller.signal });
    clearTimeout(timeout);

    if (!res.ok) return null;

    const data: DiscoveryResponse = await res.json();
    state.discoveryOk = true;

    // Cache auth token for WS connection
    if (data.token) {
      bridgeAuthToken = data.token;
    }

    if (data.wsPort) {
      console.log(`[abu-ext] Discovery: bridge on port ${data.wsPort} (pid: ${data.pid}, uptime: ${data.uptime}s)`);
      return data.wsPort;
    }
    return null;
  } catch {
    state.discoveryOk = false;
    return null;
  }
}

// --- WebSocket Connection ---

async function connect(): Promise<void> {
  if (ws && ws.readyState === WebSocket.OPEN) return;
  if (isConnecting) return;

  isConnecting = true;
  state.error = null;

  try {
    // Step 1: Try HTTP discovery to get the WS port + auth token
    const discoveredPort = await discoverPort();
    const port = discoveredPort ?? FIXED_WS_PORT;

    // Step 2: Connect to the single fixed port
    const success = await tryConnectPort(port);
    if (success) {
      isConnecting = false;
      return;
    }

    // Failed
    state.error = 'Bridge not found. Is abu-browser-bridge running?';
    scheduleReconnect();
  } finally {
    isConnecting = false;
  }
}

/**
 * Try connecting to a specific WS port. Returns true if connection opened.
 * Sends auth token via Sec-WebSocket-Protocol header.
 */
function tryConnectPort(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const url = `ws://127.0.0.1:${port}`;

    let socket: WebSocket;
    try {
      // Pass auth token as subprotocol — bridge validates this on connection
      const protocols = bridgeAuthToken ? [bridgeAuthToken] : undefined;
      socket = new WebSocket(url, protocols);
    } catch {
      resolve(false);
      return;
    }

    let resolved = false;
    const connectTimeout = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        socket.close();
        resolve(false);
      }
    }, 3000);

    socket.onopen = () => {
      if (resolved) return;
      resolved = true;
      clearTimeout(connectTimeout);
      console.log(`[abu-ext] Connected to bridge on port ${port}`);
      ws = socket;
      state.connected = true;
      state.lastConnected = Date.now();
      state.reconnecting = false;
      state.port = port;
      state.error = null;
      reconnectAttempt = 0;
      setupSocketHandlers(socket);
      resolve(true);
    };

    socket.onerror = () => {
      if (resolved) return;
      resolved = true;
      clearTimeout(connectTimeout);
      socket.close();
      resolve(false);
    };

    socket.onclose = () => {
      if (resolved) return;
      resolved = true;
      clearTimeout(connectTimeout);
      resolve(false);
    };
  });
}

function setupSocketHandlers(socket: WebSocket): void {
  socket.onmessage = async (event) => {
    try {
      const parsed: unknown = JSON.parse(event.data as string);
      const inbound = classifyInbound(parsed);
      if (inbound.kind !== 'request') {
        handleControlMessage(inbound);
        return;
      }
      const request = parsed as BridgeRequest;
      const response = await handleRequest(request);
      logOp(request.action, response.success);
      socket.send(JSON.stringify(response));
    } catch (err) {
      console.error('[abu-ext] Error handling message:', err);
      try {
        const parsed = JSON.parse(event.data as string);
        const errorMsg = err instanceof Error ? err.message : String(err);
        logOp(parsed.action ?? 'unknown', false);
        socket.send(JSON.stringify({ id: parsed.id, success: false, error: errorMsg }));
      } catch {
        // Can't even parse the request ID
      }
    }
  };

  socket.onclose = (event) => {
    console.log(`[abu-ext] Disconnected (code: ${event.code})`);
    state.connected = false;
    ws = null;
    // Claims only mean something for the bridge connection that minted their
    // owner ids: on close that bridge rejects every pending request of its own
    // (`wsServer.ts`'s `ws.on('close')`), so holding their tabs would only
    // refuse whoever reconnects next.
    tabClaims.releaseAll();
    scheduleReconnect();
  };

  socket.onerror = (err) => {
    console.error('[abu-ext] WebSocket error:', err);
  };
}

/**
 * Bridge → extension control messages. They carry a `type` instead of an
 * `action`, and there is no request id to answer.
 *
 * `release` drops the tab claims a finished run holds. `cancel` is now
 * recognised rather than parsed as a request and answered with
 * `Unknown action: undefined` — actually stopping in-flight content-script work
 * is a separate, already-scheduled item on the browser batch's remaining-work
 * list ("have the extension channel abort in-flight work on cancel") and is
 * deliberately not attempted here.
 */
function handleControlMessage(inbound: Exclude<BridgeInbound, { kind: 'request' }>): void {
  if (inbound.kind === 'release') {
    const dropped = tabClaims.releaseOwner(inbound.ownerId, inbound.runId);
    if (dropped > 0) {
      console.log(`[abu-ext] Released ${dropped} tab claim(s) for ${inbound.ownerId}`);
    }
    return;
  }
  if (inbound.kind === 'cancel') {
    console.log(`[abu-ext] Cancel received for ${inbound.requestId} (in-flight work is not stopped)`);
    return;
  }
  console.log(`[abu-ext] Ignoring unrecognized control message: ${inbound.type}`);
}

function scheduleReconnect(): void {
  if (reconnectTimer) return;
  state.reconnecting = true;
  const delay = RECONNECT_DELAYS[Math.min(reconnectAttempt, RECONNECT_DELAYS.length - 1)];
  console.log(`[abu-ext] Reconnecting in ${delay}ms (attempt ${reconnectAttempt + 1})`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    reconnectAttempt++;
    connect();
  }, delay);
}

// --- Download Tracking (batch-三 T6) ---

/**
 * Downloads used to be a browser-wide list of names, shared by every task and
 * by the user: `get_downloads` returned the last 20 downloads Chrome had seen,
 * whoever started them. T6 replaces it with per-task ownership — see
 * `downloads.ts` for how a download is attributed and what this channel
 * genuinely cannot do about where the file lands.
 */
const downloadTracker = createDownloadTracker({
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  randomId: () => Math.random().toString(36).slice(2, 10),
});

chrome.downloads.onCreated.addListener((item) => {
  downloadTracker.onCreated(item as DownloadItemLike);
});

chrome.downloads.onChanged.addListener((delta) => {
  downloadTracker.onChanged(delta as Parameters<typeof downloadTracker.onChanged>[0]);
});

/**
 * Steer a download Abu asked for into a per-task folder.
 *
 * `suggest()` takes a path RELATIVE to Chrome's own download directory and
 * refuses anything that escapes it, so this cannot reach Abu's app-data
 * folder the way the built-in browser does — `Downloads/Abu/<task>/` is the
 * furthest an extension may go, and it still gives the user one place to look
 * and keeps two tasks' exports apart.
 *
 * A download nobody armed for is left completely alone: the user's own
 * downloads must not be renamed or moved because an extension is installed.
 */
if (chrome.downloads.onDeterminingFilename) {
  chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
    const suggestion = downloadTracker.suggestFilename(item as DownloadItemLike);
    if (suggestion === null) return false;
    suggest({ filename: suggestion, conflictAction: 'uniquify' });
    return true;
  });
}

// --- URL Validation ---

function isAllowedUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

// --- Execution-time origin pin (U5) ---

/**
 * Origin in the exact spelling the other two ends of the pin produce
 * (`normalizeBrowserOrigin` in browserToolPolicy.ts, `normalizedOriginOf` in
 * browserHost.cjs, `normalizedOrigin` in the content script): http(s) only,
 * default ports dropped by URL, trailing FQDN dot stripped. Null for anything
 * else, which the pin treats as a mismatch.
 */
export function normalizedOrigin(href: string | undefined): string | null {
  try {
    const parsed = new URL(String(href ?? ''));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const hostname = parsed.hostname.endsWith('.')
      ? parsed.hostname.slice(0, -1)
      : parsed.hostname;
    if (!hostname) return null;
    return `${parsed.protocol}//${hostname}${parsed.port ? `:${parsed.port}` : ''}`;
  } catch {
    return null;
  }
}

/**
 * The pin for actions that never reach the content script — `execute_js` and
 * the two screenshots, which this worker runs itself (`chrome.scripting`
 * and `chrome.tabs.captureVisibleTab`).
 *
 * Compares the tab's LIVE url (read here, not whatever the gate saw) against
 * the origin the approval was given for. Same rules and the same message as
 * the content script's `assertOriginPin` and the Electron host's: both run
 * modes compare, only the missing-value refusal is unattended-only.
 *
 * `read: true` marks a READ (round-3 R3-A: the screenshots). A read that
 * CARRIES a pin is compared exactly like a state change; a read that carries
 * NO pin keeps its previous path in both run modes — the same split the other
 * two channels make in `ORIGIN_PINNED_READ_ACTIONS`, and for the same reason:
 * whether an unattended run may look at a page with no resolved origin is the
 * gate's question, not this file's.
 *
 * A tab whose url cannot be read at all is a mismatch, not a pass.
 */
export async function assertTabOriginPin(
  tabId: number,
  payload: Record<string, unknown>,
  getTab: (id: number) => Promise<{ url?: string }> = (id) => chrome.tabs.get(id),
  opts: { read?: boolean } = {},
): Promise<void> {
  const expected = typeof payload.expectedOrigin === 'string' ? payload.expectedOrigin : '';
  if (!expected) {
    if (opts.read || payload.unattended !== true) return;
    throw new Error(
      'Refused: this unattended run sent no approved origin for the page, so the action could not be '
      + 'verified against what was authorized. Call get_tabs to re-read where you are, then request this action again.',
    );
  }
  // A tab whose url cannot be read at all falls through as null, which the
  // comparison below treats as a mismatch — never as a pass.
  let current: string | null;
  try {
    current = normalizedOrigin((await getTab(tabId))?.url);
  } catch {
    current = null;
  }
  if (current === expected) return;
  throw new Error(
    `Refused: this tab is no longer on the page this action was approved for (approved ${expected}, `
    + `now ${current ?? 'an unknown page'}). The page moved — a redirect, a script navigation, or a `
    + 'reload. Take a fresh snapshot to re-read the current state before acting again; the earlier '
    + 'approval does not carry over to a different site.',
  );
}

/**
 * The address of a tab, or `''` when Chrome will not say.
 *
 * Its own function because the caller must not care WHY it failed: a tab that
 * closed, a page the extension has no host permission for and a `chrome://`
 * URL all mean the same thing to a download waiter — nothing to match against,
 * so claim nothing (review F2).
 */
async function tabUrl(tabId: number): Promise<string> {
  try {
    const tab = await chrome.tabs.get(tabId);
    return typeof tab.url === 'string' ? tab.url : '';
  } catch {
    return '';
  }
}

// --- Request Handler ---

async function handleRequest(request: BridgeRequest): Promise<BridgeResponse> {
  const { id, action, payload } = request;

  try {
    // Resolve (and, on first use, claim) the target BEFORE any handler runs, so
    // a refusal costs nothing: no tab activated, no content script injected, no
    // page driven. A refusal throws and is reported by the catch below.
    const tabId = TAB_TARGETED_ACTIONS.has(action)
      ? await resolveTargetTab(tabClaims, action, payload, tabResolution)
      : -1;

    switch (action) {
      case 'get_tabs': {
        const [allWindows, tabs, lastFocusedWindow] = await Promise.all([
          chrome.windows.getAll(),
          chrome.tabs.query({}),
          chrome.windows.getLastFocused({ populate: true }),
        ]);

        const normalWindowIds = new Set(
          allWindows.filter(w => w.type === 'normal').map(w => w.id)
        );

        let targetWindowId: number | undefined;
        let strategy = 'none';

        const normalWindows = allWindows.filter(w => w.type === 'normal');
        console.log(`[abu-ext] get_tabs debug:`, {
          tracking: { lastActiveTabId, lastActiveWindowId },
          normalWindows: normalWindows.map(w => ({ id: w.id, focused: w.focused })),
          lastFocusedWindow: { id: lastFocusedWindow.id, type: lastFocusedWindow.type, focused: lastFocusedWindow.focused },
          totalTabs: tabs.length,
        });

        // Strategy 1: event tracking (persisted across SW restarts)
        if (lastActiveWindowId && normalWindowIds.has(lastActiveWindowId)) {
          targetWindowId = lastActiveWindowId;
          strategy = 'tracking';
        }

        // Strategy 2: currently focused normal window
        if (!targetWindowId) {
          const focusedNormal = normalWindows.find(w => w.focused);
          if (focusedNormal?.id) {
            targetWindowId = focusedNormal.id;
            strategy = 'focused';
          }
        }

        // Strategy 3: getLastFocused
        if (!targetWindowId) {
          if (lastFocusedWindow.type === 'normal' && lastFocusedWindow.id) {
            targetWindowId = lastFocusedWindow.id;
            strategy = 'lastFocused';
            const activeInWindow = tabs.find(t => t.active && t.windowId === targetWindowId);
            if (activeInWindow?.id) {
              saveTracking(activeInWindow.id, targetWindowId);
            }
          } else {
            targetWindowId = normalWindows[0]?.id;
            strategy = 'fallback';
          }
        }

        console.log(`[abu-ext] get_tabs result: strategy=${strategy}, targetWindowId=${targetWindowId}`);

        // Which tab this listing may call "the current one" is owner-scoped:
        // an owned caller gets ITS OWN current tab (or none), never the page
        // the user happens to be looking at. `get_tabs` is where a model picks
        // its target, so leaving `lastActiveTabId` in that slot would hand the
        // user's active tab back through the listing — the very retarget
        // `resolveTargetTab` stopped doing. A caller that sent no `ownerId`
        // keeps the pre-claims answer, computed below exactly as before.
        const listing = tabListingFor(
          tabClaims,
          ownerFromPayload(payload),
          tabs.flatMap(t => (t.id === undefined ? [] : [t.id])),
          () => {
            let legacyFocused: number | undefined;
            if (lastActiveTabId) {
              const trackedTab = tabs.find(t => t.id === lastActiveTabId);
              if (trackedTab) {
                legacyFocused = lastActiveTabId;
              }
            }
            if (!legacyFocused && targetWindowId) {
              const activeInTarget = tabs.find(t => t.active && t.windowId === targetWindowId);
              legacyFocused = activeInTarget?.id ?? undefined;
            }
            return legacyFocused ?? null;
          },
        );
        const focusedTabId: number | undefined = listing.currentTabId ?? undefined;

        // Only include tabs from normal windows
        const normalTabs = tabs.filter(t => normalWindowIds.has(t.windowId));

        // Group tabs by window
        const windowGroups: Record<number, typeof normalTabs> = {};
        for (const t of normalTabs) {
          if (!windowGroups[t.windowId]) windowGroups[t.windowId] = [];
          windowGroups[t.windowId].push(t);
        }

        const windows = Object.entries(windowGroups).map(([wid, wTabs]) => {
          const windowId = Number(wid);
          const isCurrent = windowId === targetWindowId;
          return {
            windowId,
            isCurrentWindow: isCurrent,
            // `active` stays Chrome's own truth (which tab the user is looking
            // at in that window); `isCurrentTab` is the owner-scoped one. The
            // ownership marks tell a task which tabs are already being driven,
            // so it does not pick one that would only be refused — and are
            // simply absent for the tabs nobody holds, and for legacy callers.
            tabs: wTabs.map(t => {
              const held = t.id === undefined ? undefined : listing.ownership.get(t.id);
              return {
                tabId: t.id,
                url: t.url ?? '',
                title: t.title ?? '',
                active: t.active,
                isCurrentTab: t.id === focusedTabId,
                ...(held === 'you' ? { ownedByYou: true } : {}),
                ...(held === 'other' ? { ownedByOther: true } : {}),
              };
            }),
          };
        });

        // A frame tree costs one browser round trip, so it is computed only
        // for the tab a caller asked about by name — the APPROVAL GATE, which
        // needs it because a frame-targeted action is authorized against the
        // FRAME's origin, and `batch`'s own between-step re-read when a step
        // targets a region.
        //
        // It used to be computed for the caller's current tab as well, on
        // EVERY listing. `batch` re-reads the tab before every step, so an
        // ordinary 25-step batch that mentions no region paid 25
        // `executeScript` round trips for a frame list nobody asked for
        // (round-2 F6). The model still gets the regions from `snapshot`,
        // which `annotateWithFrames` decorates — that is where it reads the
        // page anyway. Unlike the built-in host there is no free precheck to
        // fall back on here: `webNavigation` is not among this extension's
        // permissions, and adding it would force every user to re-authorize.
        const framesWanted = new Set<number>();
        const askedFor = Number(payload.framesForTabId);
        if (Number.isFinite(askedFor)) framesWanted.add(askedFor);
        const framesByTab = new Map<number, FrameTree>();
        for (const wantedTabId of framesWanted) {
          if (!normalTabs.some((t) => t.id === wantedTabId)) continue;
          const tree = await frameStore.tree(wantedTabId).catch(() => [] as FrameTree);
          if (tree.length > 1) framesByTab.set(wantedTabId, tree);
        }
        for (const win of windows) {
          for (const tab of win.tabs) {
            const tree = tab.tabId === undefined ? undefined : framesByTab.get(tab.tabId);
            if (tree) (tab as { frames?: FrameTree }).frames = tree;
          }
        }

        // Sort: current window first
        windows.sort((a, b) => (b.isCurrentWindow ? 1 : 0) - (a.isCurrentWindow ? 1 : 0));

        const focusedTab = normalTabs.find(t => t.id === focusedTabId);
        const data = {
          summary: {
            totalWindows: Object.keys(windowGroups).length,
            totalTabs: normalTabs.length,
            currentWindowId: targetWindowId,
            currentTabId: focusedTabId,
            currentTabUrl: focusedTab?.url ?? '',
            currentTabTitle: focusedTab?.title ?? '',
            detectionStrategy: strategy,
          },
          windows,
        };
        return { id, success: true, data };
      }

      case 'create_tab': {
        // A task-owned tab in the window the user last used, so a task never
        // has to borrow (and navigate away) one of the user's own tabs.
        const url = typeof payload.url === 'string' ? payload.url : '';
        if (!isAllowedUrl(url)) {
          return { id, success: false, error: 'Invalid URL scheme. Only http: and https: URLs are allowed.' };
        }
        // The approval was given for the destination; refuse anything else
        // (same rule as the built-in browser's create_tab).
        const expected = typeof payload.expectedOrigin === 'string' ? payload.expectedOrigin : '';
        if ((expected && normalizedOrigin(url) !== expected) || (payload.unattended === true && !expected)) {
          return { id, success: false, error: 'Refused: the new tab destination does not match an approved origin.' };
        }
        const owner = ownerFromPayload(payload);
        let windowId: number | undefined;
        if (lastActiveWindowId) {
          const win = await chrome.windows.get(lastActiveWindowId).catch(() => null);
          if (win?.type === 'normal') windowId = lastActiveWindowId;
        }
        const tab = await chrome.tabs.create({ url, active: true, ...(windowId ? { windowId } : {}) });
        if (tab.id === undefined) return { id, success: false, error: 'Chrome did not open the tab.' };
        tabClaims.claim(tab.id, owner, Date.now());
        tabClaims.touch(tab.id, owner);
        tabClaims.markOpened(tab.id, owner);
        tabClaims.noteDriven(tab.id, owner, Date.now());
        return { id, success: true, data: { tabId: tab.id, windowId: tab.windowId, url } };
      }

      case 'close_tab': {
        // Only a tab this conversation's task opened itself, and only while no
        // other conversation holds it now. The user's own tabs are never closed
        // by a task.
        const owner = ownerFromPayload(payload);
        const target = Number(payload.tabId);
        const opener = Number.isInteger(target) ? tabClaims.openedBy(target) : null;
        const holder = Number.isInteger(target) ? tabClaims.holderOf(target) : null;
        if (!opener || isLegacyOwner(owner) || opener.conversationId !== owner.conversationId
          || (holder && holder.conversationId !== owner.conversationId)) {
          return {
            id,
            success: true,
            data: { status: 'requires_user_action', reason: 'This tab was not opened by this task. Leave it open for the user to close.' },
          };
        }
        // No catch: a close that fails is reported as the failure it is, and the
        // tab stays this task's to close.
        await chrome.tabs.remove(target);
        tabClaims.releaseTab(target);
        return { id, success: true, data: { status: 'closed', tabId: target } };
      }

      case 'get_downloads': {
        // Owner-scoped, like the built-in host's: a task sees what IT
        // downloaded and nothing else.
        return {
          id,
          success: true,
          data: downloadTracker.listFor(ownerFromPayload(payload).key),
        };
      }

      // T6 — press an export control and come back with the file.
      case 'download': {
        const owner = ownerFromPayload(payload);
        const timeoutMs = clampDownloadWait(payload.timeoutMs);
        if (payload.action === 'wait') {
          const downloadId = String(payload.downloadId ?? '');
          const known = downloadTracker.find(owner.key, downloadId);
          if (!known) {
            return {
              id,
              success: false,
              error: `No download with id ${downloadId} belongs to this task. Call `
                + 'get_downloads to see the ones it has, or start a new one with action "click".',
            };
          }
          await downloadTracker.awaitDone(downloadId, timeoutMs);
          return { id, success: true, data: downloadResultFor(known) };
        }
        // The waiter is armed BEFORE the click: a small file can finish before
        // `sendToContentScript` returns, and a waiter armed afterwards would
        // miss the download its own click produced.
        //
        // It is armed for ONE SITE — the one this tab is on (review F2).
        // `chrome.downloads` is browser-wide, so a waiter that claims anything
        // claims the user's own downloads too: an export that produced nothing
        // left this armed for up to 120 s, and whatever the user downloaded in
        // that window was renamed into the task's folder and reported to the
        // model as its product. An unreadable tab address claims nothing.
        const clickedSite = hostOf(await tabUrl(tabId));
        const expectation = downloadTracker.expect(owner.key, clickedSite);
        // ONE deadline for both phases, not one each (review F5): the bridge's
        // transport gives up at `waitMs + 15 s`, so waiting `timeoutMs` for
        // the click and another `timeoutMs` for the file reported a working
        // download as an unresponsive browser — and lost the id to poll with.
        const deadline = Date.now() + timeoutMs;
        const remainingMs = () => Math.max(0, deadline - Date.now());
        let claimed;
        try {
          await sendToContentScript(tabId, 'click', {
            locator: payload.locator,
            ...(payload.frameId !== undefined ? { frameId: payload.frameId } : {}),
            ...(payload.expectedOrigin !== undefined
              ? { expectedOrigin: payload.expectedOrigin } : {}),
            ...(payload.unattended === true ? { unattended: true } : {}),
          });
          claimed = await expectation.wait(remainingMs());
        } finally {
          expectation.cancel();
        }
        if (claimed) await downloadTracker.awaitDone(claimed.downloadId, remainingMs());
        return { id, success: true, data: downloadResultFor(claimed) };
      }

      // ## Both screenshots are pinned reads (round-3 R3-A)
      //
      // Round 2 brought the text reads under the execution-time origin pin on
      // both channels, but pixels never reached that code: a screenshot does
      // not go through the content script at all — it is taken here, by
      // `chrome.tabs.captureVisibleTab`. So the highest-bandwidth read of the
      // set was the one still unchecked, on the channel driving the user's
      // REAL logged-in Chrome. A page that drifts between approval and capture
      // put a full screen of the new site into the transcript.
      //
      // The pin is taken AFTER the activation below, not before: activating a
      // background tab and waiting for it to paint is 300ms during which the
      // page can navigate, and the url that matters is the one showing when
      // the pixels are read.
      case 'screenshot': {
        const tab = await chrome.tabs.get(tabId);
        // Activate the target tab first to ensure we capture the right one
        if (!tab.active) {
          await activateForScreenshot(tabId, tab.windowId);
          // Brief wait for tab switch to render
          await new Promise(r => setTimeout(r, 300));
        }
        await assertTabOriginPin(tabId, payload, undefined, { read: true });
        const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
        return { id, success: true, data: dataUrl };
      }

      case 'screenshot_full_page': {
        const tab = await chrome.tabs.get(tabId);
        if (!tab.active) {
          await activateForScreenshot(tabId, tab.windowId);
          await new Promise(r => setTimeout(r, 300));
        }
        // Scrolls the page and stitches many captures, so it is a strictly
        // longer window than `screenshot` — pinned before the first scroll.
        await assertTabOriginPin(tabId, payload, undefined, { read: true });
        const result = await captureFullPage(tabId, tab.windowId);
        return { id, success: true, data: result };
      }

      case 'navigate': {
        const navAction = (payload.action as string) ?? 'goto';
        if (navAction === 'goto' && payload.url) {
          const url = payload.url as string;
          // Validate URL scheme to prevent javascript:/file:/ etc.
          if (!isAllowedUrl(url)) {
            return { id, success: false, error: `Invalid URL scheme. Only http: and https: URLs are allowed.` };
          }
          await chrome.tabs.update(tabId, { url });
        } else if (navAction === 'reload') {
          await chrome.tabs.reload(tabId);
        } else if (navAction === 'back' || navAction === 'forward') {
          // Execute history navigation in page main world
          await chrome.scripting.executeScript({
            target: { tabId },
            func: (dir: string) => { if (dir === 'back') { history.back(); } else { history.forward(); } },
            args: [navAction],
            world: 'MAIN',
          });
        }
        return { id, success: true, data: `Navigation: ${navAction}` };
      }

      // Both dialog cases consume the OWNER-RESOLVED `tabId` from the top of
      // this function (they are in `TAB_TARGETED_ACTIONS`), never
      // `payload.tabId`: reading the payload raw here would let one task read
      // and answer dialogs on a tab another task has claimed — the exact
      // isolation `resolveTargetTab` exists to enforce.
      case 'get_dialog': {
        const state = await runInPageWorld(tabId, pageWorldReadDialogState, []);
        return { id, success: true, data: chromeGetDialogResult(tabId, state) };
      }

      case 'handle_dialog': {
        const dialogAction = payload.action as JsDialogAction;
        if (dialogAction !== 'accept' && dialogAction !== 'dismiss') {
          return { id, success: false, error: "handle_dialog needs action: 'accept' or 'dismiss'." };
        }
        const promptText = typeof payload.promptText === 'string' ? payload.promptText : null;
        const state = await runInPageWorld(
          tabId,
          pageWorldArmDialogAnswer,
          [dialogAction, promptText, JS_DIALOG_AUTO_DISMISS_MS],
        );
        return { id, success: true, data: chromeHandleDialogResult(tabId, dialogAction, state) };
      }

      case 'execute_js': {
        // Execute JS via chrome.scripting.executeScript to bypass CSP restrictions
        const code = payload.code as string;
        // Keep the early refusal, then pin the actual document observed by a
        // read-only ISOLATED probe. tabs.get alone races with navigation; a
        // second tab lookup would have the same race. Chrome supplies the
        // documentId alongside the probe result, outside the page's control.
        await assertTabOriginPin(tabId, payload);
        const documents = await chrome.scripting.executeScript({
          target: { tabId, frameIds: [0] },
          world: 'ISOLATED',
          func: () => ({ url: location.href }),
        });
        const document = documents[0];
        if (documents.length !== 1 || document?.frameId !== 0
          || typeof document.documentId !== 'string' || !document.documentId.trim()
          || typeof document.result?.url !== 'string' || !normalizedOrigin(document.result.url)) {
          throw new Error('Refused: could not verify the page document identity. Take a fresh snapshot before acting again.');
        }
        const observedUrl = document.result.url;
        await assertTabOriginPin(tabId, payload, async () => ({ url: observedUrl }));
        // documentIds avoids ordinary retargeting, but Chromium can resolve a
        // BFCache document through its frame tree node to a new active page.
        // Recheck the native, unforgeable Location origin synchronously in MAIN
        // before eval; no URL/Object helper or await may sit on this boundary.
        // Never retry against the tab or repeat a script after a failure.
        const results = await chrome.scripting.executeScript({
          target: { tabId, documentIds: [document.documentId] },
          func: async (jsCode: string, approvedOrigin: string) => {
            if (location.origin !== approvedOrigin) {
              return { __proto__: null, originMatched: false as const };
            }
            return { __proto__: null, originMatched: true as const, value: await eval(jsCode) };
          },
          args: [code, new URL(observedUrl).origin],
          world: 'MAIN',
        });
        const execution = results[0]?.result;
        // Chrome may resolve with a null result when injected code throws.
        // An explicit envelope distinguishes refusal from a valid null value.
        if (execution?.originMatched === false) {
          throw new Error('Refused: page origin changed before script execution. Take a fresh snapshot before acting again.');
        }
        if (execution?.originMatched !== true) {
          throw new Error('Script execution did not return a result. Take a fresh snapshot before acting again.');
        }
        return { id, success: true, data: execution.value };
      }

      default: {
        // Every action executed by the content script, read from the shared
        // list rather than re-typed as `case` labels — an action missing from
        // it falls through to `Unknown action`, which reads to the model as
        // "the tool is broken" rather than "this channel forgot to route it".
        //
        // `tabId` is the OWNER-RESOLVED one from the top of this function, not
        // `payload.tabId`: every action in this list is in
        // `TAB_TARGETED_ACTIONS`, so it has already passed the claim gate (and
        // the tabId-less `get_html` case has already been given the owner's
        // current tab). Reading the payload again here would be a second,
        // ungated path to the same tab.
        if (!CONTENT_SCRIPT_ACTIONS.has(action)) {
          return { id, success: false, error: `Unknown action: ${action}` };
        }
        const result = await sendToContentScript(tabId, action, payload);
        return { id, success: true, data: result };
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { id, success: false, error: message };
  }
}

// --- Frame addressing ---

/**
 * Read from INSIDE one frame, in the extension's isolated world. `location` is
 * unforgeable and the world is out of the page's reach, so what comes back is
 * the frame's real current address — not the `src` the embedding page wrote.
 *
 * `hidden` answers "can the user see this region at all". It is measured on
 * the frame ELEMENT in the EMBEDDING document, which a frame can reach through
 * `window.frameElement` when its parent is same-origin — and same-origin is
 * exactly the direction that needs it, since a cross-site region is already
 * held by its own site grant and its own origin pin. When the parent is out of
 * reach the frame falls back to its own viewport, which is 0 for a `display:
 * none` or 0×0 region; anything it cannot decide is reported as visible, never
 * guessed.
 *
 * Serialized and injected by `chrome.scripting.executeScript`, so it has to be
 * entirely self-contained — no imports, no closure over this module. The rule
 * it applies is the same one `frameElementIsHidden` applies in the content
 * runtime. The two copies cannot be shared (a serialized function loses every
 * reference to its module), so each half is pinned by its own test:
 * `content/index.test.ts` for the built-in walk, `background/index.test.ts`
 * and `background/frames.test.ts` for this one.
 */
function probeFrameIdentity(): { url: string; origin: string; title: string; hidden?: true } {
  let hidden = false;
  try {
    const el = window.frameElement;
    if (el) {
      const view = el.ownerDocument.defaultView;
      const rect = el.getBoundingClientRect();
      if (!view) {
        hidden = true;
      } else if (rect.width < 2 || rect.height < 2) {
        hidden = true;
      } else if (view.getComputedStyle(el).visibility === 'hidden') {
        hidden = true;
      } else {
        const docLeft = rect.left + (view.scrollX || 0);
        const docTop = rect.top + (view.scrollY || 0);
        hidden = docLeft + rect.width <= 0 || docTop + rect.height <= 0;
      }
    } else if (window !== window.top) {
      hidden = window.innerWidth < 2 || window.innerHeight < 2;
    }
  } catch {
    // A cross-origin parent throws on `frameElement`. Not knowing is not the
    // same as hidden: the region stays routable and its own site grant and
    // origin pin decide whether anything may happen in it.
    hidden = false;
  }
  return {
    url: location.href,
    origin: location.origin,
    title: document.title,
    ...(hidden ? { hidden: true as const } : {}),
  };
}

const frameStore = createFrameStore({
  probeFrames: async (tabId) => (await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: probeFrameIdentity,
  })) as unknown as FrameInjection[],
  normalizeOrigin: normalizedOrigin,
});

/** Locator actions that may be resolved to the frame actually holding the target. */
const LOCATOR_ROUTED_ACTIONS = new Set(['click', 'fill', 'select']);

/** A frame list appended to a failed search, so "not found" is not the last word. */
async function framesHint(tabId: number): Promise<string> {
  try {
    const tree = await frameStore.tree(tabId);
    const others = tree.filter((f) => f.frameId !== MAIN_FRAME_REF);
    if (others.length === 0) return '';
    // `hidden` is said out loud: a region a locator will never be resolved
    // into automatically is one the caller has to name on purpose, and a bare
    // list would leave "why did it not find it there" unanswerable.
    const listed = others.slice(0, 5).map(
      (f) => `${f.frameId} (${f.origin ?? f.url ?? 'unknown'}${f.hidden ? ', hidden' : ''})`,
    );
    return (
      ` This page also has ${others.length} embedded region${others.length === 1 ? '' : 's'}: `
      + `${listed.join(', ')}${others.length > 5 ? ', …' : ''}. `
      + 'A search only covers one document — pass `frameId` to look inside one of these.'
    );
  } catch {
    return '';
  }
}

// --- Content Script Communication ---

const injectedTabs = new Set<number>();

chrome.tabs.onRemoved.addListener((tabId) => {
  injectedTabs.delete(tabId);
  frameStore.forget(tabId);
  // A closed tab belongs to nobody. Without this the claim outlives the page and
  // refuses the next task Chrome hands the same id to.
  tabClaims.releaseTab(tabId);
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading') injectedTabs.delete(tabId);
});
// A page the task is driving often opens its next step in a new tab (a link
// with target=_blank, window.open). That tab came from the task's own click, so
// the task owns it and closes it when done, like a tab it opened with create_tab.
chrome.tabs.onCreated.addListener((tab) => {
  if (tab.id === undefined || tab.openerTabId === undefined) return;
  tabClaims.adoptSpawned(tab.id, tab.openerTabId, Date.now());
});

async function ensureContentScript(tabId: number): Promise<void> {
  if (injectedTabs.has(tabId)) return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['content.js'],
    });
    injectedTabs.add(tabId);
  } catch {
    // Content script may already be injected — still usable
    injectedTabs.add(tabId);
  }
}

async function sendToContentScript(
  tabId: number,
  action: string,
  payload: Record<string, unknown>
): Promise<unknown> {
  await ensureContentScript(tabId);

  // Which frame this action is for. A caller that named one gets exactly that
  // frame (and a refusal if it is gone or has been replaced since it last saw
  // the tree); a caller that named none gets the MAIN frame, deliberately —
  // the old no-frameId broadcast delivered to every frame and kept whichever
  // answered first, so "which element did that click land on" was decided by
  // scheduling.
  const namedFrame = payload.frameId !== undefined;
  const chromeFrameId = namedFrame ? await frameStore.resolve(tabId, payload.frameId) : 0;

  const doSend = (frameId: number, actionName = action, body = payload): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Content script did not respond within ${CONTENT_SCRIPT_TIMEOUT / 1000}s (action: ${actionName})`));
      }, CONTENT_SCRIPT_TIMEOUT);

      chrome.tabs.sendMessage(
        tabId,
        // `__abuFrameId` tells that copy of the runtime which frame it is, so
        // the refs it mints carry the handle a later call can route on. It is
        // stamped HERE, in the worker: the model's payload cannot name it (the
        // bridge builds payloads field by field from the tool schema) and a
        // page cannot see it (isolated world).
        { action: actionName, payload: { ...body, __abuFrameId: hostFrameStamp(frameId) } },
        { frameId },
        (response) => {
          clearTimeout(timer);
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
          } else if (response && response.error) {
            reject(new Error(response.error));
          } else {
            resolve(response?.data ?? response);
          }
        },
      );
    });

  const send = async (frameId: number): Promise<unknown> => {
    try {
      return await doSend(frameId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      // Auto-retry once on "context invalidated" — re-inject content script
      if (msg.includes('context invalidated') || msg.includes('Receiving end does not exist')) {
        console.log(`[abu-ext] Content script stale for tab ${tabId}, re-injecting...`);
        injectedTabs.delete(tabId);
        await ensureContentScript(tabId);
        return doSend(frameId);
      }
      throw err;
    }
  };

  try {
    const result = await send(chromeFrameId);
    return namedFrame ? result : await annotateWithFrames(tabId, action, result);
  } catch (err) {
    if (namedFrame || !isNotFound(err)) throw err;
    return resolveAcrossFrames(tabId, action, payload, doSend, err);
  }
}

function isNotFound(err: unknown): boolean {
  return err instanceof Error && err.message.startsWith('Element not found');
}

/**
 * A locator that named no frame and was not in the main document.
 *
 * Asking every frame "how many does this match" and acting only on a UNIQUE
 * answer is the frame-level form of the rule the locator layer already
 * follows inside one document: never resolve an ambiguous target by position.
 * It also restores — deterministically — what the old broadcast did by
 * accident, which is what keeps a form inside a same-origin iframe working.
 *
 * The origin pin is unaffected and does the security half: the gate approved
 * one origin, so a locator that resolves into a DIFFERENT site's region is
 * refused there by the frame's own pin, with the "ask for this site to be
 * authorized separately" wording.
 */
async function resolveAcrossFrames(
  tabId: number,
  action: string,
  payload: Record<string, unknown>,
  doSend: (frameId: number, actionName?: string, body?: Record<string, unknown>) => Promise<unknown>,
  notFound: unknown,
): Promise<unknown> {
  if (!LOCATOR_ROUTED_ACTIONS.has(action) || payload.locator === undefined) {
    throw await withFramesHint(tabId, notFound);
  }
  let others: number[];
  try {
    // Visible regions only. A page that plants a same-named control in a 0×0
    // or off-screen iframe would otherwise get a UNIQUE match there and steer
    // the click into a document the user cannot see, reported as a success.
    // Naming the frameId explicitly still reaches a hidden region.
    others = await frameStore.otherFrameIds(tabId);
  } catch {
    throw notFound;
  }
  // No VISIBLE region to ask. The hint still goes out — with hidden regions
  // excluded from resolution this is now the ordinary way a page with nothing
  // but hidden frames lands here, and "Element not found" alone would leave
  // the caller with no way to learn the regions exist at all.
  if (others.length === 0) throw await withFramesHint(tabId, notFound);

  const probes = await Promise.all(others.map(async (frameId) => {
    try {
      const counted = await doSend(frameId, 'locate', { locator: payload.locator }) as { matched?: number };
      return { frameId, matched: Number(counted?.matched ?? 0) };
    } catch {
      return { frameId, matched: 0 };
    }
  }));
  const hits = probes.filter((p) => p.matched === 1).map((p) => p.frameId);
  const ambiguous = probes.filter((p) => p.matched > 1).map((p) => p.frameId);

  if (hits.length === 1 && ambiguous.length === 0) return doSend(hits[0]);
  if (hits.length + ambiguous.length > 1 || ambiguous.length === 1) {
    throw new Error(ambiguousFrameMessage(await frameStore.tree(tabId), [...hits, ...ambiguous]));
  }
  throw await withFramesHint(tabId, notFound);
}

async function withFramesHint(tabId: number, err: unknown): Promise<unknown> {
  if (!(err instanceof Error)) return err;
  const hint = await framesHint(tabId);
  return hint ? new Error(err.message + hint) : err;
}

/**
 * Give a main-frame read the frame list it cannot compute for itself.
 *
 * The content runtime only walks child documents in the BUILT-IN browser (one
 * isolated world, main frame only). Here every frame has its own copy and the
 * authoritative list lives in Chrome, so the worker is the only place that can
 * answer "what regions does this page have".
 */
async function annotateWithFrames(tabId: number, action: string, result: unknown): Promise<unknown> {
  if (action !== 'snapshot' && action !== 'find') return result;
  if (typeof result !== 'object' || result === null) return result;
  const record = result as Record<string, unknown> & { frames?: FrameTree; total?: number; message?: string };
  if (action === 'snapshot') {
    const tree = await frameStore.tree(tabId).catch(() => [] as FrameTree);
    return tree.length > 1 ? { ...record, frames: tree } : record;
  }
  if (record.total !== 0) return record;
  const hint = await framesHint(tabId);
  return hint ? { ...record, message: `${record.message ?? ''}${hint}` } : record;
}

// --- Popup Communication ---

// Visibility reports cannot identify user intent: content initialization and
// automation activation also make a page visible. Track native tab/window
// events above instead (including when an old content script still reports).
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {

  if (message.type === 'get_status') {
    sendResponse({
      connected: state.connected,
      lastConnected: state.lastConnected,
      reconnecting: state.reconnecting,
      port: state.port,
      error: state.error,
      discoveryOk: state.discoveryOk,
      authenticated: !!bridgeAuthToken && state.connected,
      recentOps,
    });
    return true;
  }
  if (message.type === 'reconnect') {
    reconnectAttempt = 0;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    state.reconnecting = false;
    connect();
    sendResponse({ ok: true });
    return true;
  }
});

// --- Keep Service Worker alive ---

chrome.alarms.create('keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'keepalive') {
    if (!state.connected && !state.reconnecting && !isConnecting) {
      connect();
    }
  }
});

// --- Full-Page Screenshot ---

let offscreenCreated = false;

async function ensureOffscreen(): Promise<void> {
  if (offscreenCreated) return;
  // Check if already exists (e.g. after SW restart)
  const contexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT as chrome.runtime.ContextType],
  });
  if (contexts.length > 0) {
    offscreenCreated = true;
    return;
  }
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    // BLOBS, not CANVAS: there is no CANVAS in `chrome.offscreen.Reason`, so
    // the old value was `undefined` at runtime and Chrome rejected the whole
    // call ("Invalid type: expected offscreen.Reason, found undefined") —
    // every full-page capture failed, after the page had already been scrolled
    // and every slice captured.
    //
    // No reason in the enum names canvas work, so this picks the closest
    // documented one rather than a literal match. The reason is declarative:
    // per the offscreen docs it determines the document's LIFETIME, and only
    // AUDIO_PLAYBACK carries a limit (closed after 30s without audio), so any
    // other member gives the unbounded lifetime a stitch needs. BLOBS is what
    // shipped extensions doing this same job declare — Anthropic's own Claude
    // extension composites images in an offscreen document under
    // `[AUDIO_PLAYBACK, BLOBS]`. DOM_SCRAPING, the other candidate, is
    // explicitly about embedding an iframe and scraping its DOM, which this
    // document does not do.
    reasons: [chrome.offscreen.Reason.BLOBS],
    justification: 'Stitching full-page screenshot slices on canvas',
  });
  offscreenCreated = true;
}

/**
 * Capture a full-page screenshot by scrolling and stitching viewport slices.
 *
 * Flow:
 * 1. Content script reports page dimensions & hides fixed/sticky elements
 * 2. Background orchestrates scroll → captureVisibleTab loop
 * 3. Offscreen document stitches slices on canvas
 * 4. Content script restores fixed/sticky elements
 */
async function captureFullPage(tabId: number, windowId: number): Promise<string> {
  // Step 1: Get page dimensions and prepare (hide fixed elements)
  const dims = await sendToContentScript(tabId, 'fullpage_prepare', {}) as {
    scrollHeight: number;
    viewportHeight: number;
    viewportWidth: number;
    scrollX: number;
    scrollY: number;
  };

  const { scrollHeight, viewportHeight, viewportWidth, scrollX, scrollY } = dims;
  // Refuse BEFORE the scroll-and-capture loop. A page that measures zero
  // yields zero slices, and the empty list used to travel all the way to the
  // stitcher, where `images[0].naturalWidth` threw `Cannot read properties of
  // undefined` — no explanation for the user, and nothing for the model to act
  // on but the same capture again. Same reasoning and the same wording policy
  // as `canvasLimitRefusal`, applied at the producer so none of the scroll is
  // paid for first.
  const noArea = noCaptureAreaRefusal(scrollHeight, viewportHeight);
  if (noArea) throw new Error(noArea);
  const sliceCount = Math.ceil(scrollHeight / viewportHeight);

  // Step 2: Capture each viewport slice
  const slices: string[] = [];
  try {
    for (let i = 0; i < sliceCount; i++) {
      const scrollTop = i * viewportHeight;
      // Scroll to position via content script (instant, no smooth)
      await sendToContentScript(tabId, 'fullpage_scroll', { scrollTop });
      // Wait for rendering + respect Chrome's captureVisibleTab rate limit (max 2/sec)
      await new Promise(r => setTimeout(r, 600));
      // Capture the visible viewport
      const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
      slices.push(dataUrl);
    }
  } finally {
    // Step 4: Restore original state (fixed elements + scroll position)
    await sendToContentScript(tabId, 'fullpage_restore', { scrollX, scrollY }).catch(() => {
      // Best-effort restore
    });
  }

  // Calculate actual height of last slice
  const lastSliceHeight = scrollHeight - (sliceCount - 1) * viewportHeight;

  // Step 3: Stitch slices in offscreen document
  await ensureOffscreen();
  const stitchResult = await chrome.runtime.sendMessage({
    type: 'stitch',
    slices,
    viewportWidth,
    viewportHeight,
    totalHeight: scrollHeight,
    lastSliceHeight,
  }) as { success: boolean; data?: string; error?: string };

  if (!stitchResult.success) {
    throw new Error(`Stitch failed: ${stitchResult.error}`);
  }

  return stitchResult.data!;
}

// --- Initialize ---
connect();
