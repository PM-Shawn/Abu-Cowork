/**
 * Real Electron + real native browser view coverage for the two journeys PR-C
 * (feat/browser-runtime-correctness-c) exists to fix:
 *
 *   1. Run a browser task in conversation A, switch to conversation B, then
 *      switch back to A — the native view must survive (same tab id, same
 *      page), stay invisible to B the whole time, and its URL must not
 *      regress to `about:blank`.
 *   2. Collapse the right panel while a browser task is live, then expand it
 *      again — same survival contract, no conversation switch involved.
 *
 * Both are blind spots today: on unpatched `dev` the adopted tab either gets
 * reassigned to whichever conversation is on screen, or its native view is
 * torn down and rebuilt as a blank tab. These specs fail on `dev` and pass on
 * this branch.
 *
 * Mirrors tests/e2e/tool-approval.spec.ts's conventions: a loopback-only
 * OpenAI-compatible SSE mock (no real credential/network endpoint), the real
 * `electron/main.cjs` entry point via Playwright's `_electron`, and
 * `nativeBrowserViewStates()` as ground truth for the actual native
 * WebContentsView (not just the React tab strip).
 *
 * The one addition over tool-approval.spec.ts: `abu-browser__navigate` needs
 * a `tabId` obtained from the PRECEDING `abu-browser__get_tabs` tool result,
 * and that id (a live Electron `webContents.id`) is not known until runtime.
 * `MockReplyPlanEntry` therefore allows a reply to be a function of the
 * request body actually received, so the second tool call can read the first
 * one's result out of the conversation history the mock server already has.
 */
import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { ElectronApplication, Page } from 'playwright';
import {
  closeAbuElectron,
  configureLocalMockProvider,
  createElectronDataRoot,
  launchAbuElectron,
  pressWhenSettled,
  removeElectronDataRoot,
  type ElectronDataRoot,
} from './electronHelpers';
import { answerTitleRequest, isTitleRequest } from './openAiMock';

const READY_TIMEOUT = 45_000;
const CHAT_PLACEHOLDER = '想让阿布帮你做点什么？';
const TEST_API_KEY = 'abu-e2e-browser-lifecycle-not-a-real-secret';
const TEST_MODEL_ID = 'abu-e2e-browser-lifecycle-model';
const PROVIDER_ID = 'abu-e2e-browser-lifecycle-provider';
const LOCAL_MOCK_PROVIDER_OPTIONS = {
  apiKey: TEST_API_KEY,
  modelId: TEST_MODEL_ID,
  modelLabel: 'Abu E2E deterministic browser-lifecycle model',
  permissionMode: 'standard',
  providerId: PROVIDER_ID,
  providerName: 'Abu E2E loopback browser-lifecycle provider',
  supportsReasoning: null,
  supportsTools: true,
} as const;

interface MockRequest {
  authorization: string | undefined;
  body: unknown;
  pathname: string;
  purpose: 'compression' | 'memory' | 'task' | 'title';
}

type MockReplyPlan =
  | {
      kind: 'tool-call';
      arguments: Record<string, unknown>;
      toolCallId: string;
      toolName: string;
    }
  | { kind: 'complete'; responseText: string };

/**
 * A reply may be computed from the request body the mock just received —
 * needed for the `navigate` call, whose `tabId` argument only exists once the
 * `get_tabs` result (already appended to this request's message history) is
 * on the wire.
 */
type MockReplyPlanEntry = MockReplyPlan | ((body: unknown) => MockReplyPlan | Promise<MockReplyPlan>);

interface OpenAiMock {
  baseUrl: string;
  close: () => Promise<void>;
  requests: MockRequest[];
}

interface OpenAiRequestMessage {
  role?: unknown;
  content?: unknown;
}

function sseChunk(delta: Record<string, unknown>, finishReason: string | null): string {
  return `data: ${JSON.stringify({
    id: 'chatcmpl-abu-e2e-browser-lifecycle',
    object: 'chat.completion.chunk',
    created: 0,
    model: TEST_MODEL_ID,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`;
}

function toolCallSse(plan: Extract<MockReplyPlan, { kind: 'tool-call' }>): string {
  return sseChunk({
    tool_calls: [{
      index: 0,
      id: plan.toolCallId,
      type: 'function',
      function: { name: plan.toolName, arguments: JSON.stringify(plan.arguments) },
    }],
  }, null) + sseChunk({}, 'tool_calls') + 'data: [DONE]\n\n';
}

function completeSse(responseText: string): string {
  return sseChunk({ content: responseText }, null) + sseChunk({}, 'stop') + 'data: [DONE]\n\n';
}

/**
 * Background requests the agent loop fires on its own — memory extraction
 * after a turn, and context compression once a conversation grows — that are
 * unrelated to the scripted tool-call/complete sequence below. Classified the
 * same way tests/e2e/task-lifecycle.spec.ts does, by sniffing the system/user
 * prompt content each one sends, so they get an innocuous canned reply
 * instead of silently consuming a slot in `replyPlans` and desyncing every
 * request after them.
 */
function isMemoryExtractionRequest(body: unknown): boolean {
  if (!body || typeof body !== 'object' || !('messages' in body)) return false;
  const messages = (body as { messages?: unknown }).messages;
  return Array.isArray(messages) && messages.some((message) => {
    if (!message || typeof message !== 'object') return false;
    const candidate = message as { content?: unknown; role?: unknown };
    return candidate.role === 'system'
      && typeof candidate.content === 'string'
      && candidate.content.includes('你是一个记忆提取助手');
  });
}

function isCompressionRequest(body: unknown): boolean {
  if (!body || typeof body !== 'object' || !('messages' in body)) return false;
  const messages = (body as { messages?: unknown }).messages;
  return Array.isArray(messages) && messages.some((message) => {
    if (!message || typeof message !== 'object') return false;
    const content = (message as { content?: unknown }).content;
    return typeof content === 'string' && content.startsWith('Stop working on the task for a moment.');
  });
}

async function startOpenAiMock(replyPlans: readonly MockReplyPlanEntry[]): Promise<OpenAiMock> {
  const requests: MockRequest[] = [];
  let taskRequestCount = 0;
  const activeResponses = new Set<ServerResponse>();
  const server = createServer(async (req, res) => {
    activeResponses.add(res);
    res.once('close', () => activeResponses.delete(res));

    const requestUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    let rawBody = '';
    for await (const chunk of req) rawBody += String(chunk);

    let body: unknown = rawBody;
    try {
      body = JSON.parse(rawBody);
    } catch {
      // Preserve malformed input for diagnostics without accepting it as valid.
    }

    if (req.method !== 'POST' || requestUrl.pathname !== '/v1/chat/completions') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unexpected local E2E mock route' }));
      return;
    }

    const purpose = isTitleRequest(body)
      ? 'title'
      : isMemoryExtractionRequest(body)
        ? 'memory'
        : isCompressionRequest(body)
          ? 'compression'
          : 'task';
    requests.push({
      authorization: req.headers.authorization,
      body,
      pathname: requestUrl.pathname,
      purpose,
    });

    if (purpose === 'title') {
      // The conversation's model-written title: answered apart from the
      // scripted sequence, so it neither counts as a task turn nor uses up a plan.
      answerTitleRequest(body, res);
      return;
    }
    if (purpose === 'memory') {
      res.writeHead(200, {
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'content-type': 'text/event-stream; charset=utf-8',
      });
      res.end(completeSse('[]'));
      return;
    }
    if (purpose === 'compression') {
      res.writeHead(200, {
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'content-type': 'text/event-stream; charset=utf-8',
      });
      res.end(completeSse('Abu E2E compacted conversation summary.'));
      return;
    }

    const rawPlan = replyPlans[taskRequestCount++];
    if (!rawPlan) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unexpected extra local E2E mock request' }));
      return;
    }
    const replyPlan = typeof rawPlan === 'function' ? await rawPlan(body) : rawPlan;

    res.writeHead(200, {
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'content-type': 'text/event-stream; charset=utf-8',
    });
    res.end(replyPlan.kind === 'tool-call' ? toolCallSse(replyPlan) : completeSse(replyPlan.responseText));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    // Loopback only: the mock must never listen on an externally reachable interface.
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    await closeServer(server, activeResponses);
    throw new Error('The local OpenAI-compatible mock did not receive a TCP port');
  }

  return {
    // Numeric IPv4 spelling of 127.0.0.1, matching tool-approval.spec.ts: it
    // avoids the adapter's literal-loopback => Ollama heuristic so the real
    // SSE/tools path is used.
    baseUrl: `http://2130706433:${address.port}/v1`,
    close: () => closeServer(server, activeResponses),
    requests,
  };
}

/** The scripted tool-call/complete sequence only, excluding background title/memory/compression noise. */
function taskRequests(mock: OpenAiMock): MockRequest[] {
  return mock.requests.filter((request) => request.purpose === 'task');
}

function closeServer(server: Server, activeResponses: ReadonlySet<ServerResponse>): Promise<void> {
  for (const response of activeResponses) response.destroy();
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      server.closeAllConnections?.();
      reject(new Error('Timed out closing local OpenAI E2E mock'));
    }, 5_000);
    server.close((error) => {
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve();
    });
    server.closeAllConnections?.();
  });
}

/**
 * Pull the `currentTabId` a preceding `abu-browser__get_tabs` tool result put
 * into this request's message history, so a subsequent `navigate` call can
 * target the same live tab. The tool result is JSON (`JSON.stringify(data,
 * null, 2)`, see electron/browser-runtime's `formatResult`), so a small regex
 * avoids depending on the adapter's exact message-content shape.
 */
function extractCurrentTabId(body: unknown): number {
  const messages = (body as { messages?: OpenAiRequestMessage[] } | null)?.messages ?? [];
  const toolMessage = messages.find((message) =>
    message.role === 'tool'
    && typeof message.content === 'string'
    && message.content.includes('"currentTabId"')
  );
  if (!toolMessage) {
    throw new Error('Expected an abu-browser__get_tabs tool result in the request body');
  }
  const match = /"currentTabId":\s*(\d+)/.exec(String(toolMessage.content));
  if (!match) {
    throw new Error('Could not find currentTabId in the get_tabs tool result');
  }
  return Number(match[1]);
}

/**
 * Pull a `ref` out of the preceding `abu-browser__find` tool result, so the
 * next `click` can target the element `find` actually reported. Same regex
 * approach (and same reason) as `extractCurrentTabId` above: the ref is a
 * runtime id from the live page's element registry.
 */
function extractFoundRef(body: unknown): string {
  const messages = (body as { messages?: OpenAiRequestMessage[] } | null)?.messages ?? [];
  const toolMessage = messages.find((message) =>
    message.role === 'tool'
    && typeof message.content === 'string'
    && message.content.includes('"matches"')
  );
  if (!toolMessage) {
    throw new Error('Expected an abu-browser__find tool result in the request body');
  }
  const match = /"ref":\s*"(e\d+)"/.exec(String(toolMessage.content));
  if (!match) {
    throw new Error(`find returned no ref to click: ${String(toolMessage.content).slice(0, 400)}`);
  }
  return match[1];
}

/**
 * Pull the saved path out of an `abu-browser__download` tool result, so the
 * journey can open the file the run says it produced. Same regex approach (and
 * the same reason) as `extractCurrentTabId`: the path is chosen at runtime,
 * inside Abu's per-task download root.
 */
function extractDownloadPath(body: unknown): string {
  const messages = (body as { messages?: OpenAiRequestMessage[] } | null)?.messages ?? [];
  const toolMessage = messages.find((message) =>
    message.role === 'tool'
    && typeof message.content === 'string'
    && message.content.includes('"downloadId"')
  );
  if (!toolMessage) {
    throw new Error('Expected an abu-browser__download tool result in the request body');
  }
  const parsed = JSON.parse(String(toolMessage.content)) as {
    complete?: boolean; download?: { path?: string }; message?: string;
  };
  if (parsed.complete !== true || typeof parsed.download?.path !== 'string') {
    throw new Error(`download did not finish: ${String(toolMessage.content).slice(0, 400)}`);
  }
  return parsed.download.path;
}

/** A tiny loopback HTTP fixture the agent can navigate the real browser view to. */
interface FixturePage {
  url: string;
  host: string;
  close: () => Promise<void>;
}

/**
 * One extra route the fixture serves besides the page itself — how a download
 * journey gets a real `Content-Disposition` attachment off a real HTTP server
 * instead of a `data:` URL Chromium would treat differently.
 */
interface FixtureRoute {
  headers: Record<string, string>;
  body: string;
}

async function startFixturePage(
  marker: string,
  bodyHtml?: string,
  routes?: Record<string, FixtureRoute>,
): Promise<FixturePage> {
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const route = routes?.[pathname];
    if (route) {
      res.writeHead(200, route.headers);
      res.end(route.body);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>${marker}</title></head><body>`
      + `<h1>${marker}</h1>${bodyHtml ?? ''}</body></html>`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo | null;
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('The local fixture page did not receive a TCP port');
  }
  const url = `http://127.0.0.1:${address.port}/`;
  return {
    url,
    host: new URL(url).host,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function waitForApp(page: Page): Promise<void> {
  await page.waitForLoadState('domcontentloaded');
  await expect(page.getByPlaceholder(CHAT_PLACEHOLDER)).toBeVisible({ timeout: READY_TIMEOUT });
}

/** Ground truth for the real native WebContentsView the React tab strip merely reflects. */
async function nativeBrowserViewStates(
  electronApp: ElectronApplication,
): Promise<Array<{ url: string; visible: boolean }>> {
  return electronApp.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    if (!window || window.isDestroyed()) return [];
    return window.contentView.children.flatMap((child) => {
      const candidate = child as unknown as {
        getVisible?: () => boolean;
        webContents?: {
          getURL: () => string;
          isDestroyed: () => boolean;
        };
      };
      if (
        typeof candidate.getVisible !== 'function'
        || !candidate.webContents
        || candidate.webContents.isDestroyed()
      ) {
        return [];
      }
      return [{
        url: candidate.webContents.getURL(),
        visible: candidate.getVisible(),
      }];
    });
  });
}

/**
 * Stamp a variable into the LIVE DOCUMENT behind the fixture's native view.
 *
 * A surviving URL is not proof of a surviving page: a view that was torn down
 * and rebuilt, or silently reloaded, comes back showing the same URL with a
 * fresh document — and everything an agent actually cares about (scroll
 * position, a half-filled form, a logged-in session's in-page state) is gone.
 * An in-page variable is destroyed by both, so this is the assertion that tells
 * "the same document is still here" apart from "something is showing that URL".
 */
async function stampLivePageMarker(
  electronApp: ElectronApplication,
  fixtureUrl: string,
  marker: string,
): Promise<void> {
  const stamped = await electronApp.evaluate(async ({ BrowserWindow }, payload) => {
    const window = BrowserWindow.getAllWindows()[0];
    if (!window || window.isDestroyed()) return false;
    for (const child of window.contentView.children) {
      const contents = (child as unknown as {
        webContents?: {
          getURL: () => string;
          isDestroyed: () => boolean;
          executeJavaScript: (code: string) => Promise<unknown>;
        };
      }).webContents;
      if (!contents || contents.isDestroyed() || contents.getURL() !== payload.fixtureUrl) continue;
      await contents.executeJavaScript(
        `window.__abuE2eLivePageMarker = ${JSON.stringify(payload.marker)}; true`,
      );
      return true;
    }
    return false;
  }, { fixtureUrl, marker });
  if (!stamped) throw new Error('No native view was showing the fixture page to stamp');
}

/** Read that variable back; null when the document (or the view) is gone. */
async function readLivePageMarker(
  electronApp: ElectronApplication,
  fixtureUrl: string,
): Promise<string | null> {
  return electronApp.evaluate(async ({ BrowserWindow }, url) => {
    const window = BrowserWindow.getAllWindows()[0];
    if (!window || window.isDestroyed()) return null;
    for (const child of window.contentView.children) {
      const contents = (child as unknown as {
        webContents?: {
          getURL: () => string;
          isDestroyed: () => boolean;
          executeJavaScript: (code: string) => Promise<unknown>;
        };
      }).webContents;
      if (!contents || contents.isDestroyed() || contents.getURL() !== url) continue;
      const value = await contents.executeJavaScript('window.__abuE2eLivePageMarker ?? null');
      return typeof value === 'string' ? value : null;
    }
    return null;
  }, fixtureUrl);
}

/** Find our fixture's native view state, or null while it hasn't been created (yet). */
async function ourNativeViewState(
  electronApp: ElectronApplication,
  fixtureUrl: string,
): Promise<{ url: string; visible: boolean } | null> {
  const states = await nativeBrowserViewStates(electronApp);
  return states.find((state) => state.url === fixtureUrl) ?? null;
}

/** Where the native view for `fixtureUrl` is painted, in window content coordinates. */
async function ourNativeViewBounds(
  electronApp: ElectronApplication,
  fixtureUrl: string,
): Promise<{ x: number; y: number; width: number; height: number } | null> {
  return electronApp.evaluate(({ BrowserWindow }, url) => {
    const window = BrowserWindow.getAllWindows()[0];
    if (!window || window.isDestroyed()) return null;
    for (const child of window.contentView.children) {
      const candidate = child as unknown as {
        getBounds?: () => { x: number; y: number; width: number; height: number };
        webContents?: { getURL: () => string; isDestroyed: () => boolean };
      };
      if (
        typeof candidate.getBounds === 'function'
        && candidate.webContents
        && !candidate.webContents.isDestroyed()
        && candidate.webContents.getURL() === url
      ) {
        return candidate.getBounds();
      }
    }
    return null;
  }, fixtureUrl);
}

async function configureBrowserAsking(page: Page) {
  await Promise.all([page.waitForEvent('load'), page.evaluate(() => {
    const value = JSON.parse(localStorage.getItem('abu-settings')!);
    value.state.browserPermissionConfigV2 = { schemaVersion: 2, defaults: { browse: 'ask', upload: 'ask', script: 'ask' }, sites: {}, embeddedSites: {} };
    localStorage.setItem('abu-settings', JSON.stringify(value));
    location.reload();
  })]);
  await waitForApp(page);
}

function browserConfirmHeading(page: Page) {
  return page.getByRole('heading', { name: /^(浏览器操作确认|Confirm browser action)$/ });
}

/**
 * The upload's own heading (acceptance F5).
 *
 * An upload is asked with its own wording — how many files, and to which host
 * — so it does NOT show 「浏览器操作确认」 and must not be found by the helper
 * above. Matched loosely on the host, since the fixture's loopback port is
 * assigned per run.
 */
function browserUploadHeading(page: Page) {
  return page.getByRole('heading', { name: /^(上传 \d+ 个文件到 |Upload \d+ files? to )/ });
}

/** 「确认上传」 — the upload's own verb, in place of the generic 「确认执行」. */
function browserUploadConfirmButton(page: Page) {
  return page.getByRole('button', {
    name: /^(仅本次上传|This upload only)$/,
  });
}

function browserAllowSiteButton(page: Page) {
  return page.getByRole('button', { name: /^(以后允许在此网站浏览|Always allow browsing on this site)$/ });
}

/** Approve just the currently displayed browser action. */
function browserConfirmButton(page: Page) {
  return page.getByRole('button', {
    name: /^(仅允许这次|Allow this time only)$/,
  });
}

function showPanelToggle(page: Page) {
  return page.getByRole('button', { name: /^(显示面板|Show panel)$/i });
}

function hidePanelButton(page: Page) {
  return page.getByRole('button', { name: /^(隐藏面板|Hide panel)$/i });
}

/**
 * Whether a locator is genuinely clickable right now — actionable per
 * Playwright's own checks (visible, stable, receives pointer events at its
 * center — not just occluded by another element), without performing the
 * click. Needed because the sidebar's zero-width auto-collapsed container
 * only clips PAINT (`overflow: hidden`): the "New Task" button inside it
 * still reports a real, non-zero `getBoundingClientRect()` (Chromium doesn't
 * reflow a fixed-width child to fit a shrunk flex ancestor), so neither
 * `isVisible()` nor `boundingBox()` can tell the collapsed state apart from
 * the expanded one — only an actionability probe (which also checks hit
 * targeting at that point) catches it, the same way the click itself would.
 */
async function isReallyClickable(locator: ReturnType<Page['locator']>, timeout = 300): Promise<boolean> {
  try {
    await locator.click({ timeout, trial: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * A browser tab appearing for the first time in a conversation auto-collapses
 * the LEFT sidebar to make room (RightPanel.tsx's wide-content auto-expand
 * effect) — the sidebar's own "New Task" button and conversation list then
 * sit behind a zero-width, `overflow: hidden` container that clips them out
 * of the paint (see `isReallyClickable`). Re-expand via the always-present
 * title-bar toggle before any test step needs the sidebar (e.g. clicking a
 * past conversation); a no-op when it is already expanded (the toggle's
 * aria-label flips to "hide sidebar"). Polls briefly since the auto-collapse
 * effect can still be in flight a moment after the tab strip first shows the
 * fixture page.
 */
async function ensureSidebarExpanded(page: Page): Promise<void> {
  const showSidebar = page.getByRole('button', { name: /^(显示侧栏|Show sidebar)$/ });
  const sidebarNewTask = page.locator('[data-sidebar-action="new-task"]');
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (await isReallyClickable(sidebarNewTask)) return;
    if (await showSidebar.isVisible().catch(() => false)) {
      await showSidebar.click();
    }
    await page.waitForTimeout(150);
  }
}

async function clickNewTask(page: Page): Promise<void> {
  await ensureSidebarExpanded(page);
  await page.locator('[data-sidebar-action="new-task"]').click();
}

/** The workspace tab-strip row for the tab currently titled with this fixture's host. */
function browserTabRow(page: Page, host: string) {
  return page.locator('[data-abu-workspace-tabs] [data-tab-id]', { hasText: host });
}

/**
 * `runAgentLoopDispatched` (src/core/agent/agentLoopRunner.ts) is the promise
 * `ChatInput` awaits before releasing its per-draft-key "send in flight"
 * lock, and it does not resolve until the WHOLE turn (every tool call, the
 * final answer, post-turn bookkeeping) is done — not just once the final
 * answer is visible on screen, which can render slightly earlier via the
 * streaming store update. Every "new task" send in these specs reuses the
 * SAME lock key (there is no conversation id yet), so pressing Enter right
 * after the previous turn's answer appears can still race that lock and get
 * rejected with a "still pending" toast.
 *
 * Ground truth for "did this send actually go out" is the mock server
 * receiving a new task-classified request — NOT the toast's visibility,
 * which can still read `true` for a moment after a *later* retry has already
 * succeeded (the earlier toast is merely still fading out) and would
 * otherwise cause a spurious extra retry that dispatches the message twice.
 */
async function sendComposerMessage(page: Page, mock: OpenAiMock, text: string): Promise<void> {
  const input = page.getByPlaceholder(CHAT_PLACEHOLDER);
  const before = taskRequests(mock).length;
  const messages = page.locator('[data-message-id]').getByText(text, { exact: true });
  const messagesBefore = await messages.count();
  const accepted = async () => taskRequests(mock).length > before
    || await messages.count() > messagesBefore;
  const waitForDispatch = async () => {
    await expect.poll(() => taskRequests(mock).length, { timeout: READY_TIMEOUT }).toBeGreaterThan(before);
  };
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (await accepted()) {
      await waitForDispatch();
      return;
    }
    try {
      await input.fill(text, { timeout: 1_000 });
      await input.press('Enter', { timeout: 1_000 });
    } catch (error) {
      // Acceptance can change the placeholder during fill/press itself. Only
      // an actual new message or HTTP request permits waiting instead of failing.
      if (!await accepted()) throw error;
      await waitForDispatch();
      return;
    }
    const attemptDeadline = Date.now() + 1_000;
    while (Date.now() < attemptDeadline) {
      if (await accepted()) {
        await waitForDispatch();
        return;
      }
      await page.waitForTimeout(50);
    }
  }
  throw new Error(`Composer refused to send "${text}" after repeated retries (still pending)`);
}

let app: ElectronApplication | undefined;
let dataRoot: ElectronDataRoot | undefined;
let mock: OpenAiMock | undefined;
let fixture: FixturePage | undefined;

test.describe('Electron browser view lifecycle E2E', () => {
  test.afterEach(async () => {
    if (app) {
      await closeAbuElectron(app);
      app = undefined;
    }
    if (mock) {
      await mock.close();
      mock = undefined;
    }
    if (fixture) {
      await fixture.close();
      fixture = undefined;
    }
    if (dataRoot) {
      removeElectronDataRoot(dataRoot);
      dataRoot = undefined;
    }
  });

  test('keeps two explicitly created article tabs available for comparison', async () => {
    fixture = await startFixturePage('two-articles');
    dataRoot = createElectronDataRoot();
    const firstUrl = `${fixture.url}?article=one`;
    const secondUrl = `${fixture.url}?article=two`;
    const finished = 'two-article-comparison-complete';
    mock = await startOpenAiMock([
      { kind: 'tool-call', arguments: { url: firstUrl }, toolCallId: 'article-one', toolName: 'abu-browser__create_tab' },
      { kind: 'tool-call', arguments: { url: secondUrl }, toolCallId: 'article-two', toolName: 'abu-browser__create_tab' },
      { kind: 'complete', responseText: finished },
    ]);
    app = (await launchAbuElectron(dataRoot)).app;
    const page = await app.firstWindow({ timeout: READY_TIMEOUT });
    await waitForApp(page);
    await configureLocalMockProvider(page, mock.baseUrl, LOCAL_MOCK_PROVIDER_OPTIONS);
    await configureBrowserAsking(page);
    await sendComposerMessage(page, mock, '打开两篇网页，分别保留标签供我比较');
    await expect(browserConfirmHeading(page)).toBeVisible({ timeout: READY_TIMEOUT });
    await pressWhenSettled(browserAllowSiteButton(page));
    await expect(page.getByText(finished, { exact: true })).toBeVisible({ timeout: READY_TIMEOUT });
    const lastRequest = taskRequests(mock).at(-1)?.body as { messages?: Array<{ role?: string; content?: unknown }> };
    const toolResults = lastRequest.messages?.filter((message) => message.role === 'tool') ?? [];
    expect(toolResults).toHaveLength(2);
    for (const result of toolResults) expect(JSON.stringify(result.content)).toContain('tabId');
    const tabs = browserTabRow(page, fixture.host);
    await expect(tabs).toHaveCount(2, { timeout: READY_TIMEOUT });
    await expect.poll(async () => (await ourNativeViewState(app!, firstUrl)) !== null).toBe(true);
    // Creating another tab need not steal focus from the current page. Both
    // native views must exist, and selecting either must reveal that page.
    await expect.poll(async () => (await ourNativeViewState(app!, secondUrl)) !== null).toBe(true);
    await tabs.nth(0).click();
    await expect.poll(async () => (await ourNativeViewState(app!, firstUrl))?.visible ?? false).toBe(true);
    await tabs.nth(1).click();
    await expect.poll(async () => (await ourNativeViewState(app!, secondUrl))?.visible ?? false).toBe(true);
  });

  for (const mode of ['post', 'opener', 'keyboard', 'manual', '307', '308', 'slow'] as const) {
  test(`native POST popup preserves boundaries: ${mode}`, async () => {
    const requests: Array<{ method?: string; url?: string; body: string; referrer?: string; cookie?: string }> = [];
    let redirectedRequests = 0;
    const other = createServer((_req, res) => { redirectedRequests += 1; res.end('unapproved'); });
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
    const otherUrl = `http://127.0.0.1:${(other.address() as AddressInfo).port}/receive`;
    const server = createServer((req, res) => {
      // A character split across two chunks decodes whole only when the stream decodes it.
      req.setEncoding('utf8');
      let body = '';
      req.on('data', (chunk: string) => { body += chunk; });
      req.on('end', () => {
        requests.push({ method: req.method, url: req.url, body, referrer: req.headers.referer, cookie: req.headers.cookie });
        if (req.url === '/result' && mode === 'slow') return; // no response: CDP initialization must remain cancellable
        if (req.url === '/result' && (mode === '307' || mode === '308')) {
          res.writeHead(Number(mode), { location: otherUrl });
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'popupSession=retained; Path=/' });
        res.end(`<html><title>native-popup-fixture</title><body><form method="POST" action="/result" target="_blank" ${mode === 'opener' ? 'rel="opener"' : ''}><input name="message" value="retained body" ${mode === 'keyboard' ? 'autofocus' : ''}><button type="submit" ${mode !== 'keyboard' ? 'autofocus' : ''}>Open result</button></form></body></html>`);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    fixture = { url, host: new URL(url).host, close: async () => { await new Promise<void>((resolve) => server.close(() => resolve())); await new Promise<void>((resolve) => other.close(() => resolve())); } };
    dataRoot = createElectronDataRoot();
    const finished = 'native-popup-post-complete';
    mock = await startOpenAiMock([
      { kind: 'tool-call', arguments: { url }, toolCallId: 'popup-source', toolName: 'abu-browser__create_tab' },
      { kind: 'tool-call', arguments: {}, toolCallId: 'popup-tabs', toolName: 'abu-browser__list_tabs' },
      ...(mode === 'keyboard' ? [
        { key: 'a', modifiers: [process.platform === 'darwin' ? 'meta' : 'ctrl'] },
        { key: 'x', modifiers: ['shift'] },
        { key: 'Tab', modifiers: [] },
      ].map((keys, index): Parameters<typeof startOpenAiMock>[0][number] => (body) => ({
        kind: 'tool-call', arguments: { tabId: extractCurrentTabId(body), ...keys },
        toolCallId: `popup-edit-${index}`, toolName: 'abu-browser__keyboard',
      })) : []),
      ...(mode === 'manual' ? [] : [(body: unknown): MockReplyPlan => ({ kind: 'tool-call', arguments: { tabId: extractCurrentTabId(body), ...(mode === 'keyboard' ? { key: 'Enter' } : { locator: JSON.stringify({ css: 'button' }) }) }, toolCallId: 'popup-click', toolName: mode === 'keyboard' ? 'abu-browser__keyboard' : 'abu-browser__click' })]),
      { kind: 'tool-call', arguments: {}, toolCallId: 'popup-after', toolName: 'abu-browser__list_tabs' },
      { kind: 'complete', responseText: finished },
    ]);
    app = (await launchAbuElectron(dataRoot)).app;
    const page = await app.firstWindow({ timeout: READY_TIMEOUT });
    await waitForApp(page);
    await configureLocalMockProvider(page, mock.baseUrl, LOCAL_MOCK_PROVIDER_OPTIONS);
    await configureBrowserAsking(page);
    await sendComposerMessage(page, mock, '打开网页，点击按钮并保留提交结果的新标签');
    await expect(browserConfirmHeading(page)).toBeVisible({ timeout: READY_TIMEOUT });
    await pressWhenSettled(browserAllowSiteButton(page));
    await expect(page.getByText(finished, { exact: true })).toBeVisible({ timeout: READY_TIMEOUT });
    if (mode === 'manual') {
      await page.getByRole('button', { name: '接管', exact: true }).click();
      await expect(page.getByRole('button', { name: '交回阿布', exact: true })).toBeEnabled();
      const draft = await app!.evaluate(async ({ webContents }, target) => {
        const source = webContents.getAllWebContents().find((wc) => wc.getURL() === target)!;
        return source.executeJavaScript('document.querySelector("input").value');
      }, url);
      expect(draft).toBe('retained body');
      await app!.evaluate(({ webContents, dialog }, target) => {
        const original = dialog.showMessageBoxSync;
        dialog.showMessageBoxSync = ((...args: unknown[]) => {
          dialog.showMessageBoxSync = original;
          const options = args[1] as { detail: string; defaultId: number; cancelId: number };
          if (!options.detail.includes(`${target}result`) || options.defaultId !== 0 || options.cancelId !== 0) throw new Error('Unsafe popup confirmation');
          return 1; // deterministic human confirmation, native POST remains real
        }) as typeof dialog.showMessageBoxSync;
        const source = webContents.getAllWebContents().find((wc) => wc.getURL() === target)!;
        void source.executeJavaScript('document.querySelector("form").requestSubmit()');
      }, url);
    }
    const history = taskRequests(mock).at(-1)?.body as { messages?: Array<{ role?: string; content?: unknown }> };
    const results = history.messages?.filter((message) => message.role === 'tool') ?? [];
    await expect.poll(() => requests.filter((entry) => entry.url === '/result'), { message: JSON.stringify(results) }).toHaveLength(1);
    expect(requests.find((entry) => entry.url === '/result')).toMatchObject({ method: 'POST', body: mode === 'keyboard' ? 'message=X' : 'message=retained+body', referrer: url, cookie: 'popupSession=retained' });
    if (mode === '307' || mode === '308') {
      // No document was delivered before the refused redirect. Remove the
      // unpublished empty child; explain the refusal on the preserved source.
      await expect(page.getByRole('status').filter({ hasText: '新窗口已阻止' })).toBeVisible();
      await expect(browserTabRow(page, fixture.host)).toHaveCount(1);
      expect(redirectedRequests).toBe(0);
      expect(await ourNativeViewState(app!, url)).toMatchObject({ visible: true });
      return;
    }
    if (mode === 'slow') {
      // The source remains usable for trusted takeover even while its hidden
      // native child has no response and cannot ACK renderer CDP commands.
      await expect(browserTabRow(page, fixture.host)).toHaveCount(1);
      await page.getByRole('button', { name: '接管', exact: true }).click();
      await expect(page.getByRole('button', { name: '交回阿布', exact: true })).toBeEnabled();
      expect(requests.filter((entry) => entry.url === '/result')).toHaveLength(1);
      expect(await ourNativeViewState(app!, url)).toMatchObject({ visible: true });
      return;
    }
    await expect(browserTabRow(page, fixture.host)).toHaveCount(2, { timeout: READY_TIMEOUT });
    expect(await ourNativeViewState(app!, url)).not.toBeNull();
    expect(await ourNativeViewState(app!, url)).toMatchObject({ visible: true });
    await expect.poll(async () => (await ourNativeViewState(app!, `${url}result`)) !== null).toBe(true);
    const nativeSemantics = await app!.evaluate(async ({ webContents }, target) => {
      const child = webContents.getAllWebContents().find((wc) => wc.getURL() === target);
      if (!child) throw new Error('Missing native popup');
      return { opener: await child.executeJavaScript('window.opener !== null'), partition: child.session.getStoragePath() };
    }, `${url}result`);
    expect(nativeSemantics.opener).toBe(mode === 'opener');
    expect(nativeSemantics.partition).toContain('abu-browser');

    await browserTabRow(page, fixture.host).nth(1).click();
    await expect.poll(async () => (await ourNativeViewState(app!, `${url}result`))?.visible).toBe(true);
    expect(requests.filter((entry) => entry.url === '/result')).toHaveLength(1);
    if (mode === 'manual') {
      await expect(page.getByRole('button', { name: '交回阿布', exact: true })).toBeVisible();
      await page.getByRole('button', { name: '交回阿布', exact: true }).click();
      await expect(page.getByRole('button', { name: '接管', exact: true })).toBeEnabled();
    }
    if (mode === 'post') {
      await app!.evaluate(({ webContents }, target) => {
        const child = webContents.getAllWebContents().find((wc) => wc.getURL() === target);
        if (!child) throw new Error('Missing self-closing popup');
        void child.executeJavaScript('window.close()').catch(() => {});
      }, `${url}result`);
      await expect(browserTabRow(page, fixture.host)).toHaveCount(1);
      expect(await ourNativeViewState(app!, url)).not.toBeNull();
    }
  });
  }

  for (const veto of [false, true]) {
    test(`safe close ${veto ? 'preserves a native beforeunload veto' : 'removes only an unused background tab'}`, async () => {
      fixture = await startFixturePage('safe-close');
      dataRoot = createElectronDataRoot();
      const firstUrl = `${fixture.url}?page=retained`;
      const secondUrl = `${fixture.url}?page=unused`;
      const finished = 'safe-close-complete';
      mock = await startOpenAiMock([
        { kind: 'tool-call', arguments: { url: firstUrl }, toolCallId: 'retained', toolName: 'abu-browser__create_tab' },
        { kind: 'tool-call', arguments: { url: secondUrl }, toolCallId: 'unused', toolName: 'abu-browser__create_tab' },
        async (body) => {
          const messages = (body as { messages: OpenAiRequestMessage[] }).messages;
          const created = messages.filter((message) => message.role === 'tool').at(-1);
          const match = /"tabId":\s*(\d+)/.exec(String(created?.content));
          if (!match) throw new Error('Missing created tab id');
          if (veto) {
            // Install a real page veto with native user activation, without
            // showing the tab or going through the AI's execute_js tool.
            await app!.evaluate(async ({ webContents }, id) => {
              const wc = webContents.fromId(id);
              if (!wc) throw new Error('Missing native background tab');
              await wc.executeJavaScript('window.onbeforeunload = () => false; true', true);
            }, Number(match[1]));
          }
          return { kind: 'tool-call', arguments: { tabId: Number(match[1]) }, toolCallId: 'close-unused', toolName: 'abu-browser__close_tab' };
        },
        { kind: 'complete', responseText: finished },
      ]);
      app = (await launchAbuElectron(dataRoot)).app;
      const page = await app.firstWindow({ timeout: READY_TIMEOUT });
      await waitForApp(page);
      await configureLocalMockProvider(page, mock.baseUrl, LOCAL_MOCK_PROVIDER_OPTIONS);
      await configureBrowserAsking(page);
      // Observe dialogs without Playwright auto-dismissing the native veto.
      const observeDialogs = (target: Page) => target.on('dialog', () => {});
      app.on('window', observeDialogs);
      for (const known of app.windows()) observeDialogs(known);
      await sendComposerMessage(page, mock, '保留第一篇网页，关闭后台未使用的第二篇');
      await expect(browserConfirmHeading(page)).toBeVisible({ timeout: READY_TIMEOUT });
      await pressWhenSettled(browserAllowSiteButton(page));
      await expect(page.getByText(finished, { exact: true })).toBeVisible({ timeout: READY_TIMEOUT });
      const last = taskRequests(mock).at(-1)?.body as { messages: OpenAiRequestMessage[] };
      const result = last.messages.filter((message) => message.role === 'tool').at(-1);
      expect(String(result?.content)).toContain(veto ? 'requires_user_action' : 'closed');
      if (veto) expect(String(result?.content)).toContain('page prevented closing');
      await expect(browserTabRow(page, fixture.host)).toHaveCount(veto ? 2 : 1);
      expect(await ourNativeViewState(app, firstUrl)).not.toBeNull();
      expect((await ourNativeViewState(app, secondUrl)) !== null).toBe(veto);
    });
  }

  test('stopping a browser task cancels its unfinished native page load', async () => {
    fixture = await startFixturePage('navigation-cancellation');
    dataRoot = createElectronDataRoot(); app = (await launchAbuElectron(dataRoot)).app;
    const page = await app.firstWindow({timeout:READY_TIMEOUT}); await waitForApp(page);
    const result = await app.evaluate(async ({app,webContents},url) => {
      const require = process.getBuiltinModule('module').createRequire(`${app.getAppPath()}/main.cjs`);
      const host = require('./browserHost.cjs');
      const before = new Set(webContents.getAllWebContents().map(contents=>contents.id));
      host.browserDispatch(null,'browser_create',{id:'cancel-navigation',url,x:400,y:60,width:600,height:500});
      const contents = webContents.getAllWebContents().find(contents=>!before.has(contents.id))!;
      await new Promise<void>(resolve=>contents.once('did-finish-load',()=>resolve()));
      let arrived!:()=>void;
      const requested = new Promise<void>(resolve=>{arrived=resolve;});
      const server = require('node:http').createServer((_request: unknown,response: import('node:http').ServerResponse)=>{
        response.writeHead(200,{'content-type':'text/html'}); response.flushHeaders();
        response.write('<script>history.pushState(null, "", "#loading")</script>' + ' '.repeat(2048)); arrived();
      });
      await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
      try {
        const controller = new AbortController();
        const inPage = new Promise<void>(resolve=>contents.once('did-navigate-in-page',()=>resolve()));
        const pending = host.performBrowserAutomation('navigate',{ownerId:'cancel-native-load',tabId:contents.id,url:`http://127.0.0.1:${server.address().port}/slow`},{signal:controller.signal})
          .then(()=>false,()=>true);
        await requested; await inPage; controller.abort();
        const rejected = await pending;
        return {rejected,loading:contents.isLoading(),destroyed:contents.isDestroyed()};
      } finally { server.closeAllConnections(); await new Promise<void>(resolve=>server.close(resolve)); }
    },fixture.url);
    expect(result).toEqual({rejected:true,loading:false,destroyed:false});
  });

  test('cross-origin form approval names its region and permits the real embedded input', async () => {
    fixture = await startFixturePage('cross-origin-approval', '<iframe id="form"></iframe><script>const u = new URL("/form", location.href); u.hostname = "localhost"; document.querySelector("iframe").src = u.href;</script>', {
      '/form': {headers:{'content-type':'text/html'},body:'<input id="name" aria-label="Name">'},
    });
    dataRoot = createElectronDataRoot();
    const regionFrom = (body: unknown): string => {
      const messages = (body as {messages:OpenAiRequestMessage[]}).messages;
      for (const message of [...messages].reverse()) {
        if (message.role !== 'tool' || typeof message.content !== 'string') continue;
        const match = /"frameId":\s*"(f\d+)"[^}]*"origin":\s*"http:\/\/localhost/.exec(message.content);
        if (match) return match[1];
      }
      throw new Error('Expected a native cross-origin region in the snapshot result');
    };
    mock = await startOpenAiMock([
      {kind:'tool-call',arguments:{},toolCallId:'region-list',toolName:'abu-browser__get_tabs'},
      (body) => ({kind:'tool-call',arguments:{tabId:extractCurrentTabId(body),url:fixture!.url},toolCallId:'region-open',toolName:'abu-browser__navigate'}),
      (body) => ({kind:'tool-call',arguments:{tabId:extractCurrentTabId(body)},toolCallId:'region-observe-page',toolName:'abu-browser__snapshot'}),
      (body) => ({kind:'tool-call',arguments:{tabId:extractCurrentTabId(body),frameId:regionFrom(body)},toolCallId:'region-observe-form',toolName:'abu-browser__snapshot'}),
      (body) => ({kind:'tool-call',arguments:{tabId:extractCurrentTabId(body),frameId:regionFrom(body),locator:JSON.stringify({css:'#name'}),value:'Approved through UI'},toolCallId:'region-fill',toolName:'abu-browser__fill'}),
      {kind:'complete',responseText:'cross-origin-form-complete'},
    ]);
    app = (await launchAbuElectron(dataRoot)).app;
    const page = await app.firstWindow({timeout:READY_TIMEOUT}); await waitForApp(page);
    await configureLocalMockProvider(page,mock.baseUrl,LOCAL_MOCK_PROVIDER_OPTIONS); await configureBrowserAsking(page);
    await sendComposerMessage(page,mock,'填写嵌入表单里的姓名');
    await expect(browserConfirmHeading(page)).toBeVisible({timeout:READY_TIMEOUT});
    await pressWhenSettled(browserAllowSiteButton(page));
    await expect(browserConfirmHeading(page)).toBeVisible({timeout:READY_TIMEOUT});
    await expect(page.locator('code').filter({hasText:'abu-browser__snapshot (http://localhost:'})).toContainText('localhost');
    await pressWhenSettled(browserAllowSiteButton(page));
    await expect(page.getByText('cross-origin-form-complete',{exact:true})).toBeVisible({timeout:READY_TIMEOUT});
    const value = await app.evaluate(async ({webContents}, url) => {
      const contents = webContents.getAllWebContents().find(contents => contents.getURL() === url)!;
      const frame = contents.mainFrame.frames.find(frame => frame.origin.includes('localhost'))!;
      return frame.executeJavaScript('document.querySelector("#name").value');
    },fixture.url);
    expect(value).toBe('Approved through UI');
  });

  test('native picker cancellation lasts between actions and manual takeover restores control', async () => {
    fixture = await startFixturePage('native-picker-guard', '<input id="file" type="file"><button id="arm">Arm</button>', {
      '/frame': { headers: { 'content-type': 'text/html' }, body: '<input id="file" type="file"><input id="name" aria-label="Name">' },
    });
    dataRoot = createElectronDataRoot();
    app = (await launchAbuElectron(dataRoot)).app;
    const page = await app.firstWindow({ timeout: READY_TIMEOUT });
    await waitForApp(page);
    const result = await app.evaluate(async ({ app, webContents, BrowserWindow }, url) => {
      const require = process.getBuiltinModule('module').createRequire(`${app.getAppPath()}/main.cjs`);
      const host = require('./browserHost.cjs');
      const id = 'acceptance-picker-page';
      const before = new Set(webContents.getAllWebContents().map(contents => contents.id));
      host.browserDispatch(null, 'browser_create', { id, url, x: 400, y: 60, width: 600, height: 500 });
      const tabId = webContents.getAllWebContents().find(contents => !before.has(contents.id))!.id;
      const contents = webContents.fromId(tabId)!;
      await new Promise<void>(resolve => contents.once('did-finish-load', () => resolve()));
      BrowserWindow.getAllWindows()[0].show();
      BrowserWindow.getAllWindows()[0].focus();
      contents.focus();
      await host.performBrowserAutomation('click', { ownerId: 'picker-acceptance', tabId, locator: { css: '#arm' } }).catch((error: Error) => { throw new Error('picker arm stage: ' + error.message); });
      const attachedAfterAction = contents.debugger.isAttached();
      // Each call has real user activation in a visible native view. A positive
      // interception error, not a timeout or hidden-window refusal, is required.
      const errors: string[] = [];
      for (const method of ['showOpenFilePicker', 'showSaveFilePicker', 'showDirectoryPicker']) {
        errors.push(await contents.executeJavaScript(`window.${method}().then(() => 'RESOLVED', e => e.name + ':' + e.message)`, true));
      }
      const inputCancelled = await contents.executeJavaScript(`new Promise(resolve => {
        const input = document.querySelector('#file');
        input.addEventListener('cancel', () => resolve(true), {once:true});
        input.click();
      })`, true);
      // Attach both same-process and cross-site regions AFTER the tool ends.
      await contents.executeJavaScript(`Promise.all(['127.0.0.1', 'localhost'].map(host => new Promise(resolve => {
        const frame = document.createElement('iframe');
        const target = new URL('/frame', location.href); target.hostname = host;
        frame.onload = () => resolve(true); frame.src = target.href; document.body.append(frame);
      })))`);
      const frameChecks = [];
      for (const frame of contents.mainFrame.frames) {
        const cancelled = await frame.executeJavaScript(`new Promise(resolve => {
          const input = document.querySelector('#file');
          input.addEventListener('cancel', () => resolve(true), {once:true}); input.click();
        })`, true);
        frameChecks.push({cancelled, origin: frame.origin, processId: frame.processId});
      }
      const regions = await host.performBrowserAutomation('get_tabs', {ownerId:'picker-acceptance', framesForTabId:tabId});
      const cross = regions.windows[0].tabs.find((tab: {tabId:number}) => tab.tabId === tabId).frames.find((frame: {origin:string}) => frame.origin?.includes('localhost'));
      if (!cross) throw new Error('Native region discovery: ' + JSON.stringify({regions, tree: await contents.debugger.sendCommand('Page.getFrameTree'), targets: await contents.debugger.sendCommand('Target.getTargets')}));
      let unapprovedRegionRejected = false;
      try { await host.performBrowserAutomation('fill', {ownerId:'picker-acceptance', tabId, frameId:cross.frameId, expectedOrigin:new URL(url).origin, locator:{css:'#name'}, value:'WRONG'}); }
      catch (error) { unapprovedRegionRejected = String(error).includes('approved'); }
      const crossShot = await host.performBrowserAutomation('snapshot', {ownerId:'picker-acceptance', tabId, frameId:cross.frameId, expectedOrigin:cross.origin});
      await host.performBrowserAutomation('fill', {ownerId:'picker-acceptance', tabId, frameId:cross.frameId, expectedOrigin:cross.origin, locator:{css:'#name'}, value:'Approved region'});
      const crossFrame = contents.mainFrame.frames.find(frame => frame.origin.includes('localhost'))!;
      const crossValue = await crossFrame.executeJavaScript('document.querySelector("#name").value');
      // Start a 30-second native wait, then take over after its CDP command
      // is dispatched into the isolated world. The wait must actually clean
      // up; a renderer-side Promise.race would leave takeover draining it.
      let waiting!: () => void;
      const armedWait = new Promise<void>(resolve => { waiting = resolve; });
      const originalSend = contents.debugger.sendCommand.bind(contents.debugger);
      contents.debugger.sendCommand = ((method: string, params?: Record<string, unknown>, session?: string) => {
        const result = originalSend(method, params, session);
        if (method === 'Runtime.evaluate' && String(params?.expression).includes('"wait_for"')) waiting();
        return result;
      }) as typeof contents.debugger.sendCommand;
      const pendingWait = host.performBrowserAutomation('wait_for', {ownerId:'picker-acceptance', tabId, frameId:cross.frameId, expectedOrigin:cross.origin,
        condition:{type:'appear', locator:{css:'#not-created'}}, timeout:30000}).then(() => 'unexpected-success', (error: Error) => error.message);
      await armedWait;
      const take = await host.browserDispatch(null, 'browser_control', { id, action: 'take' });
      const waitOutcome = await pendingWait;
      contents.debugger.sendCommand = originalSend;
      const detachedOnTake = !contents.debugger.isAttached();
      const handedBack = host.browserDispatch(null, 'browser_control', { id, action: 'release' });
      let refusedWrite = false;
      try { await host.performBrowserAutomation('click', { ownerId: 'picker-acceptance', tabId, locator: { css: '#arm' } }); }
      catch (error) { refusedWrite = String(error).includes('Observe'); }
      await host.performBrowserAutomation('snapshot', { ownerId: 'picker-acceptance', tabId }).catch((error: Error) => { throw new Error('handback observe stage: ' + error.message); });
      await host.performBrowserAutomation('click', { ownerId: 'picker-acceptance', tabId, locator: { css: '#arm' } }).catch((error: Error) => { throw new Error('handback write stage: ' + error.message); });
      return { waitOutcome, errors, inputCancelled, unapprovedRegionRejected, crossValue, crossShot, frameChecks, mainProcessId: contents.mainFrame.processId, attachedAfterAction, take, detachedOnTake, handedBack, refusedWrite, rearmed: contents.debugger.isAttached() };
    }, fixture.url);
    expect(result.attachedAfterAction).toBe(true);
    for (const error of result.errors) expect(error).toMatch(/AbortError:.*Intercepted by Page.setInterceptFileChooserDialog/);
    expect(result.inputCancelled).toBe(true);
    expect(result.unapprovedRegionRejected).toBe(true);
    expect(result.crossValue).toBe('Approved region');
    expect(result.crossShot).toHaveProperty('elements');
    expect(result.frameChecks).toHaveLength(2);
    for (const frame of result.frameChecks) expect(frame.cancelled).toBe(true);
    expect(result.frameChecks.find(frame => frame.origin.includes('localhost'))?.processId).not.toBe(result.mainProcessId);
    expect(result.waitOutcome).toMatch(/control|cancelled/);
    expect(result.take).toBe('human');
    expect(result.detachedOnTake).toBe(true);
    expect(result.handedBack).toBe('ai');
    expect(result.refusedWrite).toBe(true);
    expect(result.rearmed).toBe(true);
  });

  test('a finished child keeps its result page but cannot issue late browser work', async () => {
    fixture = await startFixturePage('child-deliverable');
    dataRoot = createElectronDataRoot();
    mock = await startOpenAiMock([
      { kind: 'tool-call', arguments: { url: fixture.url }, toolCallId: 'main-page', toolName: 'abu-browser__create_tab' },
      { kind: 'complete', responseText: 'child-lifecycle-ready' },
    ]);
    app = (await launchAbuElectron(dataRoot)).app;
    const page = await app.firstWindow({ timeout: READY_TIMEOUT });
    await waitForApp(page);
    await configureLocalMockProvider(page, mock.baseUrl, LOCAL_MOCK_PROVIDER_OPTIONS);
    await configureBrowserAsking(page);
    await sendComposerMessage(page, mock, '打开网页并保留子任务结果');
    await expect(browserConfirmHeading(page)).toBeVisible({ timeout: READY_TIMEOUT });
    await pressWhenSettled(browserAllowSiteButton(page));
    await expect(page.getByText('child-lifecycle-ready', { exact: true })).toBeVisible({ timeout: READY_TIMEOUT });
    const childUrl = `${fixture.url}?child=result`;
    const result = await app.evaluate(async ({ app }, url) => {
      // Real Electron host/transport/native view; deterministic scheduler only.
      const require = process.getBuiltinModule('module').createRequire(`${app.getAppPath()}/main.cjs`);
      const host = require('./browserHost.cjs');
      const transport = await require('./browserAutomationHost.cjs').ensureBrowserAutomationServer();
      const ownerId = 'acceptance-native-child';
      const runId = 'acceptance-child';
      host.browserDispatch(null, 'browser_register_run', { conversationId: ownerId, runKey: runId });
      const send = async (action: string, payload: Record<string, unknown>) => {
        const response = await fetch(transport.endpoint, {
          method: 'POST', headers: { Authorization: `Bearer ${transport.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ action, payload }),
        });
        return response.json();
      };
      const created = await send('create_tab', { ownerId, runId, url });
      if (!created.success) throw new Error(JSON.stringify(created));
      const tabId = created.data.tabId;
      const kept = await send('retain_tab', { ownerId, runId, tabId });
      if (!kept.success) throw new Error(JSON.stringify(kept));
      await host.browserDispatch(null, 'browser_dispose_owner', { conversationId: ownerId, runKey: runId });
      const late = await send('get_tabs', { ownerId, runId, createIfEmpty: false });
      const main = await send('get_tabs', { ownerId, createIfEmpty: false });
      return { rejected: !late.success, listed: JSON.stringify(main).includes(url), tabId };
    }, childUrl);
    expect(result.rejected).toBe(true);
    expect(result.listed).toBe(true);
    expect(await ourNativeViewState(app, childUrl)).not.toBeNull();
  });

  test('keeps the same browser tab and page alive across a conversation switch and back', async () => {
    const responseA = `abu-e2e-lifecycle-a-complete-${randomUUID()}`;
    const responseB = `abu-e2e-lifecycle-b-complete-${randomUUID()}`;
    const getTabsCallId = `call-get-tabs-${randomUUID()}`;
    const navigateCallId = `call-navigate-${randomUUID()}`;
    fixture = await startFixturePage(`abu-e2e-lifecycle-switch-${randomUUID()}`);
    dataRoot = createElectronDataRoot();

    mock = await startOpenAiMock([
      {
        kind: 'tool-call',
        arguments: {},
        toolCallId: getTabsCallId,
        toolName: 'abu-browser__get_tabs',
      },
      (body) => ({
        kind: 'tool-call',
        arguments: { tabId: extractCurrentTabId(body), url: fixture!.url },
        toolCallId: navigateCallId,
        toolName: 'abu-browser__navigate',
      }),
      { kind: 'complete', responseText: responseA },
      { kind: 'complete', responseText: responseB },
    ]);

    const launched = await launchAbuElectron(dataRoot);
    app = launched.app;
    const page = await app.firstWindow({ timeout: READY_TIMEOUT });
    await waitForApp(page);
    await configureLocalMockProvider(page, mock.baseUrl, LOCAL_MOCK_PROVIDER_OPTIONS);
    await configureBrowserAsking(page);

    // --- Conversation A: run a browser task that lands on the fixture page ---
    const promptA = `abu-e2e-lc-a-${randomUUID().slice(0, 8)}`;
    await sendComposerMessage(page, mock, promptA);

    await expect.poll(() => taskRequests(mock!).length, { timeout: READY_TIMEOUT }).toBe(2);
    await expect(browserConfirmHeading(page)).toBeVisible({ timeout: READY_TIMEOUT });
    await pressWhenSettled(browserAllowSiteButton(page));

    await expect.poll(() => taskRequests(mock!).length, { timeout: READY_TIMEOUT }).toBe(3);
    await expect(page.getByText(responseA, { exact: true })).toBeVisible({ timeout: READY_TIMEOUT });

    // The tab strip shows the real page (never regressed to about:blank / the
    // "new tab" placeholder), and the native view actually loaded it.
    const tabInA = browserTabRow(page, fixture.host);
    await expect(tabInA).toHaveCount(1, { timeout: READY_TIMEOUT });
    const tabId = await tabInA.getAttribute('data-tab-id');
    expect(tabId).toBeTruthy();
    await expect.poll(
      async () => (await ourNativeViewState(app!, fixture!.url))?.visible ?? null,
      { timeout: READY_TIMEOUT },
    ).toBe(true);

    // Stamp the live document, so the round trip below has to prove the PAGE
    // survived, not just that something is showing the same URL.
    const liveMarker = `abu-e2e-live-page-${randomUUID()}`;
    await stampLivePageMarker(app, fixture.url, liveMarker);
    expect(await readLivePageMarker(app, fixture.url)).toBe(liveMarker);

    // Observe real PTY lifetime without replacing its behavior.
    await app.evaluate(({ app }) => {
      const require = process.getBuiltinModule('module').createRequire(`${app.getAppPath()}/main.cjs`);
      const pty = require('node-pty');
      const original = pty.spawn;
      const records: { pid: number; exited: boolean }[] = [];
      (globalThis as unknown as { panelPtys: typeof records }).panelPtys = records;
      pty.spawn = (...args: unknown[]) => {
        const terminal = original(...args);
        const record = { pid: terminal.pid as number, exited: false };
        records.push(record);
        terminal.onExit(() => { record.exited = true; });
        return terminal;
      };
    });
    await page.getByRole('button', { name: /^(新建标签页|New tab)$/ }).click();
    await page.getByRole('menuitem', { name: /^(新建终端|New Terminal)$/ }).click();
    const terminalTab = page.getByRole('tab', { name: /^(终端|Terminal)$/ });
    await expect(terminalTab).toHaveAttribute('aria-selected', 'true');
    const terminalId = await terminalTab.locator('..').getAttribute('data-tab-id');
    await expect.poll(() => app!.evaluate(() =>
      (globalThis as unknown as { panelPtys: { pid: number; exited: boolean }[] }).panelPtys.length,
    )).toBe(1);
    const terminalBefore = await app.evaluate(() =>
      (globalThis as unknown as { panelPtys: { pid: number; exited: boolean }[] }).panelPtys,
    );

    // --- Switch to a brand-new conversation B ---
    await clickNewTask(page);
    const promptB = `abu-e2e-lc-b-${randomUUID().slice(0, 8)}`;
    await sendComposerMessage(page, mock, promptB);

    await expect.poll(() => taskRequests(mock!).length, { timeout: READY_TIMEOUT }).toBe(4);
    await expect(page.getByText(responseB, { exact: true })).toBeVisible({ timeout: READY_TIMEOUT });

    await expect(page.getByRole('tab', { name: /^(终端|Terminal)$/ })).toHaveCount(0);
    // B must never see A's tab...
    await expect(browserTabRow(page, fixture.host)).toHaveCount(0);
    await expect(page.locator(`[data-abu-workspace-tabs] [data-tab-id="${tabId}"]`)).toHaveCount(0);
    // ...but the native view is still alive (hidden, not destroyed/reset) — a
    // surviving background task, not a killed one.
    await expect.poll(
      async () => (await ourNativeViewState(app!, fixture!.url))?.visible ?? null,
      { timeout: READY_TIMEOUT },
    ).toBe(false);

    // --- Switch back to A ---
    await ensureSidebarExpanded(page);
    await page.getByText(promptA, { exact: true }).click();

    const tabInAAgain = page.locator(`[data-abu-workspace-tabs] [data-tab-id="${tabId}"]`);
    await expect(tabInAAgain).toHaveCount(1, { timeout: READY_TIMEOUT });
    // Same tab id, and its title is still the fixture host — not "about:blank"
    // and not the generic "new tab" placeholder a rebuilt tab would show.
    await expect(tabInAAgain).toContainText(fixture.host);

    // Returning restores the expanded panel without another toggle click.
    await expect(page.locator('[data-abu-right-panel]')).toBeVisible();
    const returnedTerminal = page.locator(`[data-abu-workspace-tabs] [data-tab-id="${terminalId}"]`).getByRole('tab');
    await expect(returnedTerminal).toHaveAttribute('aria-selected', 'true');
    expect(await app.evaluate(() =>
      (globalThis as unknown as { panelPtys: { pid: number; exited: boolean }[] }).panelPtys,
    )).toEqual(terminalBefore);
    expect(terminalBefore[0].exited).toBe(false);
    await tabInAAgain.getByRole('tab').click();
    await expect.poll(
      async () => (await ourNativeViewState(app!, fixture!.url))?.visible ?? null,
      { timeout: READY_TIMEOUT },
    ).toBe(true);
    // Exactly one native view ever loaded the fixture URL — the agent was
    // never handed a rebuilt tab that had to reload it.
    const finalStates = await nativeBrowserViewStates(app!);
    expect(finalStates.filter((state) => state.url === fixture!.url)).toHaveLength(1);
    // ...and it is the SAME DOCUMENT: a silent reload would have wiped this.
    expect(await readLivePageMarker(app!, fixture.url)).toBe(liveMarker);
    // Explicit collapse is remembered as well, rather than force-opening A.
    await page.getByRole('button', { name: /^(隐藏面板|Hide panel)$/ }).click();
    await ensureSidebarExpanded(page);
    await page.getByText(promptB, { exact: true }).click();
    await page.getByText(promptA, { exact: true }).click();
    await expect(page.locator('[data-abu-right-panel]')).toBeHidden();
    await showPanelToggle(page).click();
    await expect(tabInAAgain.getByRole('tab')).toHaveAttribute('aria-selected', 'true');

  });

  test('finds a plain HTML button by role and name, then clicks the ref it handed back', async () => {
    // The T1 journey end to end, in the real Electron browser against a real
    // page: `{role:"button", name:"保存"}` on a page whose button carries no
    // ARIA attributes at all — the exact locator that used to come back
    // "Element not found" and send the model off to execute_js — then a click
    // on the ref `find` reported, verified by the page's own click handler.
    const responseA = `abu-e2e-find-click-complete-${randomUUID()}`;
    const getTabsCallId = `call-get-tabs-${randomUUID()}`;
    const navigateCallId = `call-navigate-${randomUUID()}`;
    const findCallId = `call-find-${randomUUID()}`;
    const clickCallId = `call-click-${randomUUID()}`;
    fixture = await startFixturePage(
      `abu-e2e-find-click-${randomUUID()}`,
      // No role=, no aria-label, no data-testid: ordinary office-form HTML.
      // The decoy shares a class with the target, so a css locator would be
      // ambiguous and only the accessible name separates them.
      '<button class="btn" id="cancel">取消</button>'
      + '<button class="btn" id="save" onclick="window.__abuE2eLivePageMarker = \'saved\'">保存</button>',
    );
    dataRoot = createElectronDataRoot();

    mock = await startOpenAiMock([
      {
        kind: 'tool-call',
        arguments: {},
        toolCallId: getTabsCallId,
        toolName: 'abu-browser__get_tabs',
      },
      (body) => ({
        kind: 'tool-call',
        arguments: { tabId: extractCurrentTabId(body), url: fixture!.url },
        toolCallId: navigateCallId,
        toolName: 'abu-browser__navigate',
      }),
      (body) => ({
        kind: 'tool-call',
        arguments: {
          tabId: extractCurrentTabId(body),
          query: JSON.stringify({ role: 'button', name: '保存' }),
        },
        toolCallId: findCallId,
        toolName: 'abu-browser__find',
      }),
      (body) => ({
        kind: 'tool-call',
        arguments: {
          tabId: extractCurrentTabId(body),
          locator: JSON.stringify({ ref: extractFoundRef(body) }),
        },
        toolCallId: clickCallId,
        toolName: 'abu-browser__click',
      }),
      { kind: 'complete', responseText: responseA },
    ]);

    const launched = await launchAbuElectron(dataRoot);
    app = launched.app;
    const page = await app.firstWindow({ timeout: READY_TIMEOUT });
    await waitForApp(page);
    await configureLocalMockProvider(page, mock.baseUrl, LOCAL_MOCK_PROVIDER_OPTIONS);
    await configureBrowserAsking(page);

    const prompt = `abu-e2e-find-${randomUUID().slice(0, 8)}`;
    await sendComposerMessage(page, mock, prompt);

    // navigate is state-changing, so it asks. One approval covers the rest of
    // the turn (BROWSER_GRANT_TTL_MS), and `find` — being read-only — must not
    // add an ask of its own.
    await expect.poll(() => taskRequests(mock!).length, { timeout: READY_TIMEOUT }).toBe(2);
    await expect(browserConfirmHeading(page)).toBeVisible({ timeout: READY_TIMEOUT });
    await pressWhenSettled(browserAllowSiteButton(page));

    await expect(page.getByText(responseA, { exact: true })).toBeVisible({ timeout: READY_TIMEOUT });
    await expect.poll(() => taskRequests(mock!).length, { timeout: READY_TIMEOUT }).toBe(5);

    // The click landed on 保存 — the page's own handler says so. A wrong
    // target (取消, the decoy sharing its class) leaves this unset.
    expect(await readLivePageMarker(app!, fixture.url)).toBe('saved');

    // And the find result the model saw actually described that button.
    const findResult = taskRequests(mock!)
      .flatMap((request) => ((request.body as { messages?: OpenAiRequestMessage[] }).messages ?? []))
      .map((message) => String(message.content ?? ''))
      .find((content) => content.includes('"matches"'));
    expect(findResult).toBeTruthy();
    expect(findResult).toContain('"role": "button"');
    // `accessibleName`, not `name`: snapshot's `name` is the HTML attribute.
    expect(findResult).toContain('"accessibleName": "保存"');
    expect(findResult).toContain('"id": "save"');
    // Exactly one match: the decoy is a button too, but it is not called 保存.
    expect(findResult).toContain('"total": 1');
  });

  test('fills a whole form and submits it in ONE batch call, on the ref find handed back', async () => {
    // The T2 journey end to end, in the real Electron browser against a real
    // page: find the first field, then one `batch` that fills two fields,
    // clicks submit and waits for the page's own confirmation — four page
    // actions, one tool call, and an explicit saved browse rule.
    const responseA = `abu-e2e-batch-complete-${randomUUID()}`;
    const getTabsCallId = `call-get-tabs-${randomUUID()}`;
    const navigateCallId = `call-navigate-${randomUUID()}`;
    const findCallId = `call-find-${randomUUID()}`;
    const batchCallId = `call-batch-${randomUUID()}`;
    fixture = await startFixturePage(
      `abu-e2e-batch-${randomUUID()}`,
      // An ordinary office form: labels, no ARIA, and a submit handler that
      // records what it actually received.
      '<form id="f">'
      + '<label for="no">设备编号</label><input id="no">'
      + '<label for="owner">负责人</label><input id="owner">'
      + '<button type="submit">提交</button>'
      + '</form><div id="done"></div>'
      + '<script>document.getElementById("f").addEventListener("submit", function (e) {'
      + ' e.preventDefault();'
      + ' window.__abuE2eLivePageMarker = document.getElementById("no").value + "|" + document.getElementById("owner").value;'
      + ' document.getElementById("done").textContent = "保存成功";'
      + '});</script>',
    );
    dataRoot = createElectronDataRoot();

    mock = await startOpenAiMock([
      {
        kind: 'tool-call',
        arguments: {},
        toolCallId: getTabsCallId,
        toolName: 'abu-browser__get_tabs',
      },
      (body) => ({
        kind: 'tool-call',
        arguments: { tabId: extractCurrentTabId(body), url: fixture!.url },
        toolCallId: navigateCallId,
        toolName: 'abu-browser__navigate',
      }),
      (body) => ({
        kind: 'tool-call',
        arguments: {
          tabId: extractCurrentTabId(body),
          query: JSON.stringify({ label: '设备编号' }),
        },
        toolCallId: findCallId,
        toolName: 'abu-browser__find',
      }),
      (body) => ({
        kind: 'tool-call',
        arguments: {
          tabId: extractCurrentTabId(body),
          steps: JSON.stringify([
            // The ref `find` just reported — the find→batch handoff.
            { action: 'fill', locator: { ref: extractFoundRef(body) }, value: 'EQ-001' },
            { action: 'fill', locator: { css: '#owner' }, value: '张三' },
            { action: 'click', locator: { role: 'button', name: '提交' } },
            {
              action: 'wait_for',
              condition: { type: 'textContains', locator: { css: '#done' }, text: '保存成功' },
              timeout: 5000,
            },
          ]),
        },
        toolCallId: batchCallId,
        toolName: 'abu-browser__batch',
      }),
      { kind: 'complete', responseText: responseA },
    ]);

    const launched = await launchAbuElectron(dataRoot);
    app = launched.app;
    const page = await app.firstWindow({ timeout: READY_TIMEOUT });
    await waitForApp(page);
    await configureLocalMockProvider(page, mock.baseUrl, LOCAL_MOCK_PROVIDER_OPTIONS);
    await configureBrowserAsking(page);

    const prompt = `abu-e2e-batch-${randomUUID().slice(0, 8)}`;
    await sendComposerMessage(page, mock, prompt);

    // navigate asks; that one approval covers the rest of the turn, so the
    // four page actions inside the batch must not add a second dialog.
    await expect.poll(() => taskRequests(mock!).length, { timeout: READY_TIMEOUT }).toBe(2);
    await expect(browserConfirmHeading(page)).toBeVisible({ timeout: READY_TIMEOUT });
    await pressWhenSettled(browserAllowSiteButton(page));

    await expect(page.getByText(responseA, { exact: true })).toBeVisible({ timeout: READY_TIMEOUT });
    await expect.poll(() => taskRequests(mock!).length, { timeout: READY_TIMEOUT }).toBe(5);
    await expect(browserConfirmHeading(page)).toBeHidden();

    // The form was really submitted, with the values the batch typed — the
    // page's own submit handler is what wrote this.
    expect(await readLivePageMarker(app!, fixture.url)).toBe('EQ-001|张三');

    // And the envelope the model saw says all four steps ran, in order.
    const batchResult = taskRequests(mock!)
      .flatMap((request) => ((request.body as { messages?: OpenAiRequestMessage[] }).messages ?? []))
      .map((message) => String(message.content ?? ''))
      .find((content) => content.includes('"completedSteps"'));
    expect(batchResult).toBeTruthy();
    const envelope = JSON.parse(batchResult!) as {
      completedSteps: Array<{ action: string; ok: boolean }>;
      remainingSteps: number;
      origin: string;
      stopped?: string;
    };
    expect(envelope.completedSteps.map((s) => s.action)).toEqual(['fill', 'fill', 'click', 'wait_for']);
    expect(envelope.completedSteps.every((s) => s.ok)).toBe(true);
    expect(envelope.remainingSteps).toBe(0);
    expect(envelope.stopped).toBeUndefined();
    expect(envelope.origin).toBe(new URL(fixture.url).origin);
  });

  test('reads and answers the confirm() a real page put in front of the submit', async () => {
    // T3 end to end in the real Electron browser: the click reaches the page,
    // the page opens a confirm, and the tab is suspended inside it. The click
    // must come back saying so (not sit out its transport timeout), the model
    // must be able to READ the dialog, and accepting it must let the page's own
    // submit handler finish.
    const responseA = `abu-e2e-dialog-complete-${randomUUID()}`;
    const getTabsCallId = `call-get-tabs-${randomUUID()}`;
    const navigateCallId = `call-navigate-${randomUUID()}`;
    const clickCallId = `call-click-${randomUUID()}`;
    const readCallId = `call-get-dialog-${randomUUID()}`;
    const handleCallId = `call-handle-dialog-${randomUUID()}`;
    fixture = await startFixturePage(
      `abu-e2e-dialog-${randomUUID()}`,
      '<form id="f"><input id="no" value="EQ-001">'
      + '<button type="submit">提交</button></form><div id="done"></div>'
      + '<script>document.getElementById("f").addEventListener("submit", function (e) {'
      + ' e.preventDefault();'
      + ' if (!confirm("确定要提交吗")) {'
      + '  document.getElementById("done").textContent = "已取消";'
      + '  window.__abuE2eLivePageMarker = "cancelled";'
      + '  return;'
      + ' }'
      + ' window.__abuE2eLivePageMarker = "submitted:" + document.getElementById("no").value;'
      + ' document.getElementById("done").textContent = "保存成功";'
      + '});</script>',
    );
    dataRoot = createElectronDataRoot();

    mock = await startOpenAiMock([
      {
        kind: 'tool-call',
        arguments: {},
        toolCallId: getTabsCallId,
        toolName: 'abu-browser__get_tabs',
      },
      (body) => ({
        kind: 'tool-call',
        arguments: { tabId: extractCurrentTabId(body), url: fixture!.url },
        toolCallId: navigateCallId,
        toolName: 'abu-browser__navigate',
      }),
      (body) => ({
        kind: 'tool-call',
        arguments: {
          tabId: extractCurrentTabId(body),
          locator: JSON.stringify({ role: 'button', name: '提交' }),
        },
        toolCallId: clickCallId,
        toolName: 'abu-browser__click',
      }),
      (body) => ({
        kind: 'tool-call',
        arguments: { tabId: extractCurrentTabId(body) },
        toolCallId: readCallId,
        toolName: 'abu-browser__get_dialog',
      }),
      (body) => ({
        kind: 'tool-call',
        arguments: { tabId: extractCurrentTabId(body), action: 'accept' },
        toolCallId: handleCallId,
        toolName: 'abu-browser__handle_dialog',
      }),
      { kind: 'complete', responseText: responseA },
    ]);

    const launched = await launchAbuElectron(dataRoot);
    app = launched.app;
    const page = await app.firstWindow({ timeout: READY_TIMEOUT });
    await waitForApp(page);
    await configureLocalMockProvider(page, mock.baseUrl, LOCAL_MOCK_PROVIDER_OPTIONS);
    await configureBrowserAsking(page);

    // Playwright DISMISSES every JavaScript dialog on a page it controls unless
    // that page has a `dialog` listener, and its Electron connection attaches
    // to the automation WebContentsView too. Without these no-op listeners the
    // confirm under test is cancelled by the test harness ~300ms after it
    // opens, and this file would be asserting Playwright's behavior, not Abu's.
    const keepDialogsOpen = (target: Page) => target.on('dialog', () => {});
    app.on('window', keepDialogsOpen);
    for (const known of app.windows()) keepDialogsOpen(known);

    const prompt = `abu-e2e-dialog-${randomUUID().slice(0, 8)}`;
    await sendComposerMessage(page, mock, prompt);

    // Each action is approved once. In particular, neither navigating nor
    // pressing Submit authorizes answering the page's own confirm dialog.
    for (const [requestCount, tool] of [[2, 'navigate'], [3, 'click'], [4, 'get_dialog'], [5, 'handle_dialog']] as const) {
      await expect.poll(() => taskRequests(mock!).length, { timeout: READY_TIMEOUT }).toBe(requestCount);
      await expect(browserConfirmHeading(page)).toBeVisible({ timeout: READY_TIMEOUT });
      await expect(page.getByText(new RegExp(`abu-browser__${tool}`)).last()).toBeVisible();
      await pressWhenSettled(browserConfirmButton(page));
    }

    await expect(page.getByText(responseA, { exact: true })).toBeVisible({ timeout: READY_TIMEOUT });
    await expect.poll(() => taskRequests(mock!).length, { timeout: READY_TIMEOUT }).toBe(6);

    const toolResults = taskRequests(mock!)
      .flatMap((request) => ((request.body as { messages?: OpenAiRequestMessage[] }).messages ?? []))
      .filter((message) => message.role === 'tool')
      .map((message) => String(message.content ?? ''));

    // 1. The click did not hang and did not lie: it named the dialog.
    const clickResult = toolResults.find((text) => text.includes('blocked by a JavaScript dialog'));
    expect(clickResult).toBeTruthy();
    expect(clickResult).toContain('(confirm)');
    expect(clickResult).toContain('确定要提交吗');

    // 2. get_dialog read it, and labelled the page's words as the page's.
    const readResult = toolResults.find((text) => text.includes('"pending": true'));
    expect(readResult, JSON.stringify(toolResults)).toBeTruthy();
    expect(readResult).toContain('"type": "confirm"');
    expect(readResult).toContain('确定要提交吗');
    expect(readResult).toContain('written by the web page, not by the user');

    // 3. Accepting it let the page's own submit handler run to the end.
    const handledResult = toolResults.find((text) => text.includes('"handled": true'));
    expect(handledResult).toBeTruthy();
    await expect
      .poll(() => readLivePageMarker(app!, fixture!.url), { timeout: READY_TIMEOUT })
      .toBe('submitted:EQ-001');
  });

  test('keeps the same browser tab and page alive across collapsing and expanding the right panel', async () => {
    const responseA = `abu-e2e-lifecycle-collapse-complete-${randomUUID()}`;
    const getTabsCallId = `call-get-tabs-${randomUUID()}`;
    const navigateCallId = `call-navigate-${randomUUID()}`;
    fixture = await startFixturePage(`abu-e2e-lifecycle-collapse-${randomUUID()}`);
    dataRoot = createElectronDataRoot();

    mock = await startOpenAiMock([
      {
        kind: 'tool-call',
        arguments: {},
        toolCallId: getTabsCallId,
        toolName: 'abu-browser__get_tabs',
      },
      (body) => ({
        kind: 'tool-call',
        arguments: { tabId: extractCurrentTabId(body), url: fixture!.url },
        toolCallId: navigateCallId,
        toolName: 'abu-browser__navigate',
      }),
      { kind: 'complete', responseText: responseA },
    ]);

    const launched = await launchAbuElectron(dataRoot);
    app = launched.app;
    const page = await app.firstWindow({ timeout: READY_TIMEOUT });
    await waitForApp(page);
    await configureLocalMockProvider(page, mock.baseUrl, LOCAL_MOCK_PROVIDER_OPTIONS);
    await configureBrowserAsking(page);

    const prompt = `abu-e2e-lc-c-${randomUUID().slice(0, 8)}`;
    await sendComposerMessage(page, mock, prompt);

    await expect.poll(() => taskRequests(mock!).length, { timeout: READY_TIMEOUT }).toBe(2);
    await expect(browserConfirmHeading(page)).toBeVisible({ timeout: READY_TIMEOUT });
    await pressWhenSettled(browserAllowSiteButton(page));

    await expect.poll(() => taskRequests(mock!).length, { timeout: READY_TIMEOUT }).toBe(3);
    await expect(page.getByText(responseA, { exact: true })).toBeVisible({ timeout: READY_TIMEOUT });

    const tab = browserTabRow(page, fixture.host);
    await expect(tab).toHaveCount(1, { timeout: READY_TIMEOUT });
    const tabId = await tab.getAttribute('data-tab-id');
    expect(tabId).toBeTruthy();
    // Same-conversation "wide content appeared" auto-expands the panel, so
    // the view should already be on screen at this point.
    await expect.poll(
      async () => (await ourNativeViewState(app!, fixture!.url))?.visible ?? null,
      { timeout: READY_TIMEOUT },
    ).toBe(true);

    // --- Collapse the right panel ---
    await hidePanelButton(page).click();
    await expect(page.locator('[data-abu-right-panel]')).toBeHidden({ timeout: READY_TIMEOUT });
    await expect.poll(
      async () => (await ourNativeViewState(app!, fixture!.url))?.visible ?? null,
      { timeout: READY_TIMEOUT },
    ).toBe(false);
    // The tab itself is untouched while collapsed — hidden, not destroyed.
    const tabWhileCollapsed = page.locator(`[data-abu-workspace-tabs] [data-tab-id="${tabId}"]`);
    await expect(tabWhileCollapsed).toHaveCount(1);
    await expect(tabWhileCollapsed).toContainText(fixture.host);

    // --- Expand the right panel again ---
    await showPanelToggle(page).click();
    await expect(page.locator('[data-abu-right-panel]')).toBeVisible({ timeout: READY_TIMEOUT });

    const tabAfterExpand = page.locator(`[data-abu-workspace-tabs] [data-tab-id="${tabId}"]`);
    await expect(tabAfterExpand).toHaveCount(1, { timeout: READY_TIMEOUT });
    await expect(tabAfterExpand).toContainText(fixture.host);
    await expect.poll(
      async () => (await ourNativeViewState(app!, fixture!.url))?.visible ?? null,
      { timeout: READY_TIMEOUT },
    ).toBe(true);
    const finalStates = await nativeBrowserViewStates(app!);
    expect(finalStates.filter((state) => state.url === fixture!.url)).toHaveLength(1);

    // --- A dialog over the browser tab ---
    // The native view paints above the page, so it is hidden for as long as a dialog is up
    // (`App.tsx` hands the design-system provider's `onModalChange` to the preview store).
    await page.getByRole('button', { name: /^(搜索对话\.\.\.|Search chats\.\.\.)$/ }).first().click();
    await expect(page.getByRole('dialog')).toBeVisible({ timeout: READY_TIMEOUT });
    await expect.poll(
      async () => (await ourNativeViewState(app!, fixture!.url))?.visible ?? null,
      { timeout: READY_TIMEOUT },
    ).toBe(false);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: READY_TIMEOUT });
    await expect.poll(
      async () => (await ourNativeViewState(app!, fixture!.url))?.visible ?? null,
      { timeout: READY_TIMEOUT },
    ).toBe(true);
  });

  test('keeps the divider between the chat and a browser tab out from under the native view', async () => {
    const responseA = `abu-e2e-lifecycle-divider-complete-${randomUUID()}`;
    fixture = await startFixturePage(`abu-e2e-lifecycle-divider-${randomUUID()}`);
    dataRoot = createElectronDataRoot();

    mock = await startOpenAiMock([
      {
        kind: 'tool-call',
        arguments: {},
        toolCallId: `call-get-tabs-${randomUUID()}`,
        toolName: 'abu-browser__get_tabs',
      },
      (body) => ({
        kind: 'tool-call',
        arguments: { tabId: extractCurrentTabId(body), url: fixture!.url },
        toolCallId: `call-navigate-${randomUUID()}`,
        toolName: 'abu-browser__navigate',
      }),
      { kind: 'complete', responseText: responseA },
    ]);

    const launched = await launchAbuElectron(dataRoot);
    app = launched.app;
    const page = await app.firstWindow({ timeout: READY_TIMEOUT });
    await waitForApp(page);
    await configureLocalMockProvider(page, mock.baseUrl, LOCAL_MOCK_PROVIDER_OPTIONS);
    await configureBrowserAsking(page);

    await sendComposerMessage(page, mock, `abu-e2e-lc-d-${randomUUID().slice(0, 8)}`);
    await expect.poll(() => taskRequests(mock!).length, { timeout: READY_TIMEOUT }).toBe(2);
    await expect(browserConfirmHeading(page)).toBeVisible({ timeout: READY_TIMEOUT });
    await pressWhenSettled(browserAllowSiteButton(page));
    await expect(page.getByText(responseA, { exact: true })).toBeVisible({ timeout: READY_TIMEOUT });
    await expect.poll(
      async () => (await ourNativeViewState(app!, fixture!.url))?.visible ?? null,
      { timeout: READY_TIMEOUT },
    ).toBe(true);

    const layout = async () => {
      const view = await ourNativeViewBounds(app!, fixture!.url);
      const dom = await page.evaluate(() => {
        const box = (selector: string) => {
          const rect = document.querySelector(selector)!.getBoundingClientRect();
          return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
        };
        const handle = document.querySelector('div.cursor-col-resize')!;
        return {
          chat: box('[data-abu-panel-container] > main'),
          panel: box('[data-abu-right-panel]'),
          handle: box('div.cursor-col-resize'),
          handleAppRegion: getComputedStyle(handle).getPropertyValue('-webkit-app-region'),
        };
      });
      return { view, ...dom };
    };

    // The native view settles on the placeholder's rect a frame after the panel opens.
    await expect.poll(async () => {
      const { view, panel } = await layout();
      return view ? view.x - Math.round(panel.left) : null;
    }, { timeout: READY_TIMEOUT }).toBeGreaterThan(0);

    const before = await layout();
    // The handle spans the gap from the chat card to the panel's edge, and the
    // native view starts where the handle ends, so no part of it is covered.
    expect(before.handle.left).toBeCloseTo(before.chat.right, 0);
    expect(before.handle.right).toBeGreaterThan(before.panel.left);
    expect(before.view!.x).toBeGreaterThanOrEqual(Math.round(before.handle.right));
    expect(before.handle.top).toBeLessThanOrEqual(before.view!.y);
    expect(before.handle.bottom).toBeGreaterThanOrEqual(before.view!.y + before.view!.height - 1);
    expect(before.handleAppRegion).toBe('no-drag');

    // Drag from halfway down, beside the native view: the chat column widens and
    // the native view follows the panel without reaching back over the handle.
    const startX = (before.handle.left + before.handle.right) / 2;
    const y = (before.view!.y + before.view!.y + before.view!.height) / 2;
    await page.mouse.move(startX, y);
    await page.mouse.down();
    await page.mouse.move(startX + 60, y, { steps: 6 });
    await page.mouse.up();

    await expect.poll(async () => Math.round((await layout()).chat.right - before.chat.right), {
      timeout: READY_TIMEOUT,
    }).toBe(60);
    await expect.poll(async () => {
      const { view, handle } = await layout();
      return view ? view.x - Math.round(handle.right) : null;
    }, { timeout: READY_TIMEOUT }).toBeGreaterThanOrEqual(0);
  });

  /**
   * T5 — a real `<input type="file">` on a real page, filled from a real file
   * on disk, in the real Electron browser.
   *
   * The claim the unit tests cannot make: no operating-system file picker is
   * drawn at any point. Nothing in `browserHost.cjs` calls `showOpenDialog`,
   * and the page's own chooser is intercepted while automation drives the tab
   * — but "no native modal appeared" is only observable from out here, and its
   * failure mode is a hang rather than a wrong value: a real picker would
   * suspend this run until a human clicked it, and the test would time out.
   *
   * The file lives under the system temp root, which `pathSafety` treats as
   * readable without a permission prompt — the upload gate's own authorization
   * check is the subject of `registry.browserUploadGate.test.ts`, not of this
   * journey.
   */
  test('attaches a real file to a real file input, with no OS file picker anywhere', async () => {
    const response = `abu-e2e-upload-complete-${randomUUID()}`;
    const getTabsCallId = `call-get-tabs-${randomUUID()}`;
    const navigateCallId = `call-navigate-${randomUUID()}`;
    const uploadCallId = `call-upload-${randomUUID()}`;
    // A Chinese name with a space in it — the shape the field reports were
    // about, and the one a naive path split gets wrong.
    dataRoot = createElectronDataRoot();
    const uploadDir = mkdtempSync(join(dataRoot.rootDir, 'upload-'));
    const uploadName = '排班表 2026.csv';
    const uploadPath = join(uploadDir, uploadName);
    writeFileSync(uploadPath, 'name,shift\nabu,late\n');

    fixture = await startFixturePage(
      `abu-e2e-upload-${randomUUID()}`,
      // The page reports back what its OWN input ended up holding, so the
      // assertion reads the page's truth rather than the tool's summary.
      '<input type="file" id="attach" '
      + 'onchange="window.__abuE2eLivePageMarker = this.files[0] ? this.files[0].name : \'(empty)\'" />',
    );
    mock = await startOpenAiMock([
      { kind: 'tool-call', arguments: {}, toolCallId: getTabsCallId, toolName: 'abu-browser__get_tabs' },
      (body) => ({
        kind: 'tool-call',
        arguments: { tabId: extractCurrentTabId(body), url: fixture!.url },
        toolCallId: navigateCallId,
        toolName: 'abu-browser__navigate',
      }),
      (body) => ({
        kind: 'tool-call',
        arguments: {
          tabId: extractCurrentTabId(body),
          target: JSON.stringify({ css: 'input[type=file]' }),
          files: JSON.stringify([{ path: uploadPath }]),
        },
        toolCallId: uploadCallId,
        toolName: 'abu-browser__upload_file',
      }),
      { kind: 'complete', responseText: response },
    ]);

    try {
      const launched = await launchAbuElectron(dataRoot);
      app = launched.app;
      const page = await app.firstWindow({ timeout: READY_TIMEOUT });
      await waitForApp(page);
      await configureLocalMockProvider(page, mock.baseUrl, LOCAL_MOCK_PROVIDER_OPTIONS);
    await configureBrowserAsking(page);

      await sendComposerMessage(page, mock, `abu-e2e-up-${randomUUID().slice(0, 8)}`);

      // navigate asks first.
      await expect.poll(() => taskRequests(mock!).length, { timeout: READY_TIMEOUT }).toBe(2);
      await expect(browserConfirmHeading(page)).toBeVisible({ timeout: READY_TIMEOUT });
      await pressWhenSettled(browserAllowSiteButton(page));

      // Then the upload asks on its own — and the question NAMES the file, in
      // the spelling the user wrote it, which is the whole point of freezing
      // the resolved list before anybody is asked.
      //
      // It asks in its OWN words (acceptance F5): 「上传 1 个文件到 <host>」
      // over 「确认上传」, not 「浏览器操作确认」 over 「确认执行」, and with
      // no `abu-browser__upload_file` anywhere on the box. Asserted in the
      // real shell because the string a person actually reads is assembled
      // from three tiers — the gate's resolved file list, the ask's `kind`,
      // and the dialog's own wording — and each was individually plausible
      // while the box still said the tool's name.
      await expect.poll(() => taskRequests(mock!).length, { timeout: READY_TIMEOUT }).toBe(3);
      await expect(browserUploadHeading(page)).toBeVisible({ timeout: READY_TIMEOUT });
      await expect(browserConfirmHeading(page)).toBeHidden();
      await expect(page.getByText(uploadName, { exact: false })).toBeVisible({ timeout: READY_TIMEOUT });
      await expect(page.getByText('abu-browser__upload_file', { exact: false })).toHaveCount(0);
      await pressWhenSettled(browserUploadConfirmButton(page));

      await expect.poll(() => taskRequests(mock!).length, { timeout: READY_TIMEOUT }).toBe(4);
      await expect(page.getByText(response, { exact: true })).toBeVisible({ timeout: READY_TIMEOUT });

      // The PAGE's own onchange fired, and the field holds the file. If a
      // native picker had opened instead, this run would have hung above.
      expect(await readLivePageMarker(app!, fixture.url)).toBe(uploadName);
    } finally {
      rmSync(uploadDir, { recursive: true, force: true });
    }
  });

  /**
   * T6 — click a real download link on a real page and come back with the
   * FILE: where it landed, and that its bytes are the server's.
   *
   * Two things only this level can show. The file is written under Abu's own
   * per-task root rather than the browser's default folder — so the assertion
   * reads the path out of the tool result and then opens it. And no "Save as"
   * window appears: `setSavePath` is what suppresses it, and a run that lost
   * that would hang here exactly the way a file picker would.
   */
  test('clicks a real download link and comes back with the file on disk', async () => {
    const response = `abu-e2e-download-complete-${randomUUID()}`;
    const getTabsCallId = `call-get-tabs-${randomUUID()}`;
    const navigateCallId = `call-navigate-${randomUUID()}`;
    const downloadCallId = `call-download-${randomUUID()}`;
    const exported = 'name,shift\nabu,early\n';

    fixture = await startFixturePage(
      `abu-e2e-download-${randomUUID()}`,
      '<a id="export" href="/export.csv">导出</a>',
      {
        '/export.csv': {
          headers: {
            'content-type': 'text/csv; charset=utf-8',
            // The header a real export sends, and the one whose file name is
            // attacker-controlled — hence `safeDownloadFileName`. RFC 5987
            // form because a raw non-ASCII header value is not transmissible
            // (Node refuses to write one), which is also why real servers use
            // it: the Chinese name has to survive the whole trip to be worth
            // asserting on.
            'content-disposition':
              "attachment; filename=\"export.csv\"; filename*=UTF-8''%E6%8E%92%E7%8F%AD%E8%A1%A8.csv",
          },
          body: exported,
        },
      },
    );
    dataRoot = createElectronDataRoot();

    mock = await startOpenAiMock([
      { kind: 'tool-call', arguments: {}, toolCallId: getTabsCallId, toolName: 'abu-browser__get_tabs' },
      (body) => ({
        kind: 'tool-call',
        arguments: { tabId: extractCurrentTabId(body), url: fixture!.url },
        toolCallId: navigateCallId,
        toolName: 'abu-browser__navigate',
      }),
      (body) => ({
        kind: 'tool-call',
        arguments: {
          tabId: extractCurrentTabId(body),
          action: 'click',
          locator: JSON.stringify({ css: '#export' }),
          timeoutMs: 15_000,
        },
        toolCallId: downloadCallId,
        toolName: 'abu-browser__download',
      }),
      { kind: 'complete', responseText: response },
    ]);

    const launched = await launchAbuElectron(dataRoot);
    app = launched.app;
    const page = await app.firstWindow({ timeout: READY_TIMEOUT });
    await waitForApp(page);
    await configureLocalMockProvider(page, mock.baseUrl, LOCAL_MOCK_PROVIDER_OPTIONS);
    await configureBrowserAsking(page);

    await sendComposerMessage(page, mock, `abu-e2e-dl-${randomUUID().slice(0, 8)}`);

    await expect.poll(() => taskRequests(mock!).length, { timeout: READY_TIMEOUT }).toBe(2);
    await expect(browserConfirmHeading(page)).toBeVisible({ timeout: READY_TIMEOUT });
    await pressWhenSettled(browserAllowSiteButton(page));

    // `download` is an `interactive` action — it presses a control — so it
    // uses the saved browse rule the user just explicitly granted, exactly the
    // way the second click of any two-step form does. No second dialog, and
    // the run reaches its answer on its own.
    await expect.poll(() => taskRequests(mock!).length, { timeout: READY_TIMEOUT }).toBe(4);
    await expect(browserConfirmHeading(page)).toBeHidden();
    await expect(page.getByText(response, { exact: true })).toBeVisible({ timeout: READY_TIMEOUT });

    const savedPath = extractDownloadPath(taskRequests(mock!)[3].body);
    // Abu's own folder, under the name derived from the header — and the
    // bytes the server actually sent.
    expect(savedPath).toContain('browser-downloads');
    expect(savedPath.endsWith('排班表.csv')).toBe(true);
    expect(readFileSync(savedPath, 'utf8')).toBe(exported);

    /*
      ...and the person who asked for it gets somewhere to click (acceptance
      F3). Until this existed the file reached the disk and the conversation
      said nothing about it: the path lived only in a tool result buried in
      the transcript, and the report card had three emitters, all of them
      unattended. The card that appears here carries the FILES and nothing
      else — no outcome badge, no 「访问过的网站」 — because the person watched
      the run and needs the file, not an account of it.
    */
    const downloadsCard = page.getByRole('region', { name: /^(下载到的文件|Files it downloaded)$/ });
    await expect(downloadsCard).toBeVisible({ timeout: READY_TIMEOUT });
    await expect(downloadsCard.getByText('排班表.csv', { exact: false })).toBeVisible();
    await expect(page.getByText(/^(浏览器任务报告|Browser task report)$/)).toHaveCount(0);
    // And the row really is a pair of controls, not a line of text: both the
    // name and 「在文件夹中显示」 are reachable. They are not CLICKED here —
    // one opens Finder — but which path each is handed is pinned at the
    // component level (`BrowserRunReportCard.test.tsx`).
    await expect(downloadsCard.getByRole('button', { name: /排班表\.csv/ })).toBeEnabled();
    await expect(
      downloadsCard.getByRole('button', { name: /^(在文件夹中显示|Show in folder)$/ }),
    ).toBeEnabled();
    await ensureSidebarExpanded(page);
    await page.getByRole('button', { name: /^(我|Me|登录 \/ 注册|Sign in \/ Sign up)$/ }).click();
    await page.getByRole('menuitem', { name: /^(设置|Settings)$/ }).click();
    await page.getByRole('button', { name: /^(能力|Capabilities)$/ }).click();
    await page.getByRole('button', { name: /^(阿布内置浏览器|Abu built-in browser)/ }).click();
    await page.getByRole('button', { name: /^(下载记录|Download history)$/ }).click();
    await expect(page.getByRole('button', { name: /排班表\.csv/ }).last()).toBeEnabled();
    await page.screenshot({ path: 'test-results/browser-alpha-real-download-history.png' });
  });
});
