/**
 * Helpers for the real-Electron-app E2E smoke suite (tests/e2e/smoke.spec.ts).
 *
 * These launch the ACTUAL `electron/main.cjs` entry point via Playwright's
 * `_electron` API — the same code path as `npm run electron:dev` — not a
 * headless IPC harness. See electron/main.cjs for the full launch story.
 */
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { expect } from '@playwright/test';
import { _electron as electron, type ElectronApplication, type Locator, type Page } from 'playwright';

/**
 * Repo root. The npm script (`test:e2e:electron`) always invokes `playwright
 * test` from the repo root, so `process.cwd()` is reliable here — avoids the
 * __dirname-under-ESM footgun (package.json has `"type": "module"`).
 */
export const REPO_ROOT = process.cwd();
export const MAIN_ENTRY = path.join(REPO_ROOT, 'electron', 'main.cjs');
const MAIN_PROCESS_RECORDER = path.join(REPO_ROOT, 'tests', 'e2e', 'mainProcessRecorder.cjs');
const E2E_APP_DATA_ROOT_ENV = 'ABU_E2E_APP_DATA_ROOT';
const E2E_SIDECAR_CRASH_TOKEN_ENV = 'ABU_E2E_SIDECAR_CRASH_TOKEN';
const SIDECAR_ID = 'abu-sidecar';
const { withoutLiveEvalCredential } = createRequire(import.meta.url)('../../scripts/computer-use-live-eval.cjs') as {
  withoutLiveEvalCredential: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
};
const READY_TIMEOUT = 45_000;
const CHAT_PLACEHOLDER = '想让阿布帮你做点什么？';

export interface ElectronDataRoot {
  rootDir: string;
  userDataDir: string;
  appDataDir: string;
  sidecarCrashToken: string;
}

export interface LaunchedApp extends ElectronDataRoot {
  app: ElectronApplication;
}

export interface LaunchOptions {
  /** OS temporary directory for native filesystem-policy scenarios. Defaults to the isolated data root. */
  temporaryDirectory?: string;
  /**
   * Extra main-process env for a single launch: the gated #549 test hooks
   * (`ABU_E2E_MCP_WRITE_LIMIT_BYTES`, `ABU_E2E_SIDECAR_SPAWN_DELAY_MS`), which
   * electron/e2eTestHooks.cjs reads only in an unpackaged build, and
   * `NODE_EXTRA_CA_CERTS` for a spec that serves a loopback HTTPS address.
   */
  extraEnv?: Record<string, string>;
  /**
   * Inject tests/e2e/mainProcessRecorder.cjs into the main process ahead of
   * electron/main.cjs, so `firstShowRecordFor()` can report where a window was
   * the moment it was first revealed and `windowListenerRegistered()` can read
   * the host's live event subscriptions. Opt-in: only the specs that assert on
   * a window's first frame or must sequence a main-process action after a
   * renderer's `listen()` need it.
   */
  recordMainProcess?: boolean;
  /** Load a test lifecycle controller before the application's main module. */
  mainProcessPreload?: string;
}

/** One window's first reveal, as tests/e2e/mainProcessRecorderCore.cjs saw it. */
export interface WindowShowRecord {
  id: number;
  shownBounds: { x: number; y: number; width: number; height: number } | null;
}

/**
 * Create a unique root that contains the Chromium profile and Electron appData
 * parent separately. Keep this root alive until the test has finished every
 * launch that needs it; a persistence test can pass it to launchAbuElectron()
 * again after closing its first app instance.
 */
export function createElectronDataRoot(): ElectronDataRoot {
  const temporaryRoot = path.join(REPO_ROOT, '.agent', 'e2e');
  fs.mkdirSync(temporaryRoot, { recursive: true });
  const rootDir = fs.realpathSync(fs.mkdtempSync(path.join(temporaryRoot, 'run-')));
  return {
    rootDir,
    userDataDir: path.join(rootDir, 'user-data'),
    appDataDir: path.join(rootDir, 'app-data'),
    sidecarCrashToken: randomUUID(),
  };
}

/** Best-effort cleanup after a test has completed all launches using this root. */
export function removeElectronDataRoot(dataRoot: ElectronDataRoot): void {
  try {
    fs.rmSync(dataRoot.rootDir, { recursive: true, force: true });
  } catch {
    // best-effort cleanup only
  }
}

/**
 * Child env for the Electron launch. Starts from process.env, then strips
 * every `*_proxy` / `*_PROXY` variable and pins NO_PROXY to loopback, keeping
 * the launch hermetic against the developer shell's proxy state: the suite
 * only ever talks to per-test localhost mock servers, so no spec legitimately
 * needs a proxy, while a shell `http_proxy` (e.g. a local Clash on
 * 127.0.0.1:7897) was observed on 2026-08-30 to stall the sidecar's loopback
 * SSE stream until the 90s test timeout. Stripping (rather than only setting
 * NO_PROXY) also covers HTTP clients that honor `http_proxy` but not
 * `no_proxy`. CI runners set no proxy vars, so this is a no-op there.
 */
function buildLaunchEnv(
  dataRoot: ElectronDataRoot,
  extraEnv: Record<string, string> = {},
  temporaryDirectory = dataRoot.rootDir,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/_proxy$/i.test(key)) delete env[key];
  }
  env.NO_PROXY = '127.0.0.1,localhost';
  env.no_proxy = '127.0.0.1,localhost';
  env.TMPDIR = temporaryDirectory;
  env.TEMP = temporaryDirectory;
  env.TMP = temporaryDirectory;
  env[E2E_APP_DATA_ROOT_ENV] = dataRoot.appDataDir;
  env[E2E_SIDECAR_CRASH_TOKEN_ENV] = dataRoot.sidecarCrashToken;
  // Native modal dialogs cannot be driven by Playwright. On hosts where
  // the OS grants Computer Use permissions (hosted CI runners), the CU
  // approval prompts would block a headless run forever — this makes them
  // auto-DECLINE (fail-closed; see tauriHost.cjs).
  env.ABU_E2E_DECLINE_CU_APPROVALS = '1';
  // Reveal windows with showInactive() (and hide the macOS Dock icon) so a
  // full suite run — ~40 launches — does not steal focus on a developer
  // machine. Windows are still real and rendered: drag-region and
  // browser-view specs depend on that. See electron/windowShowPolicy.cjs.
  env.ABU_E2E_QUIET_WINDOW = '1';
  return { ...env, ...extraEnv };
}

/**
 * Launch electron/main.cjs with fully isolated Chromium userData and appData.
 *
 * `--lang=zh-CN` pins the renderer's `navigator.language` (and therefore the
 * i18n system's resolved locale — see src/i18n/index.ts detectSystemLocale)
 * to zh-CN regardless of the host OS language. The suite asserts the zh-CN
 * UI; without this, an English-locale host (hosted CI runners, contributors'
 * machines) renders the en-US UI and every Chinese-text locator times out.
 *
 * main.cjs calls `app.requestSingleInstanceLock()`; if a second instance's
 * lock loses the race against an already-running instance sharing the same
 * userData dir, it calls `app.quit()` and NO window is ever created. Chromium/
 * Electron honors `--user-data-dir` as a full override of the userData path
 * (independent of `app.setName('abu-electron-dev')`), so a fresh temp dir per
 * test data root guarantees this test always wins the lock, and Chromium-profile-backed
 * state (localStorage — the `abu-settings` store, onboarding/disclaimer flags)
 * starts fresh every run.
 *
 * main.cjs reads ABU_E2E_APP_DATA_ROOT before app readiness and uses it only
 * for non-packaged builds, so the renderer-facing appData subfolder and any
 * Electron service using app.getPath('appData') remain inside this same root.
 */
export async function launchAbuElectron(
  dataRoot = createElectronDataRoot(),
  options: LaunchOptions = {},
): Promise<LaunchedApp> {
  fs.mkdirSync(dataRoot.userDataDir, { recursive: true });
  fs.mkdirSync(dataRoot.appDataDir, { recursive: true });
  const temporaryDirectory = options.temporaryDirectory ?? dataRoot.rootDir;
  const environment = withoutLiveEvalCredential(buildLaunchEnv(dataRoot, options.extraEnv, temporaryDirectory));
  const app = await electron.launch({
    args: [
      // `-r` modules are required BEFORE the entry point, so a recorder
      // installed here sees every window the app ever creates. Playwright's own
      // loader is unshifted ahead of these args the same way.
      ...(options.recordMainProcess ? ['-r', MAIN_PROCESS_RECORDER] : []),
      ...(options.mainProcessPreload ? ['-r', options.mainProcessPreload] : []),
      MAIN_ENTRY,
      `--user-data-dir=${dataRoot.userDataDir}`,
      '--lang=zh-CN',
    ],
    cwd: REPO_ROOT,
    // buildLaunchEnv isolates the profile and strips proxies; the live-eval
    // credential must never reach a launched shell either.
    env: Object.fromEntries(Object.entries(environment).filter((pair): pair is [string, string] => pair[1] !== undefined)),
    timeout: 60_000,
  });
  await app.evaluate(({ app }, temporaryRoot) => {
    app.setPath('temp', temporaryRoot);
  }, temporaryDirectory);
  // Spread FIRST: a caller relaunching with a previous LaunchedApp (which the
  // doc above invites, and which already carries an `app` key) would otherwise
  // have the stale, already-exited app spread over the new one — producing an
  // ElectronApplication whose process() throws and a firstWindow() that hangs
  // until timeout.
  return { ...dataRoot, app };
}

/**
 * The first-reveal record for the currently-open window whose URL ends with
 * `urlSuffix` (e.g. '/pet.html'), or null when no such window is open.
 *
 * The live window is matched by URL — settled by the time a spec asserts — and
 * the record is looked up by `BrowserWindow.id`. The record is complete as
 * soon as the app has called `show()` / `showInactive()` on the window
 * (mainProcessRecorderCore.cjs captures at the call, not at Electron's
 * asynchronous macOS `show` event), so a spec may read it the moment
 * `isVisible()` reports true. Requires
 * `launchAbuElectron(root, { recordMainProcess: true })`; without it the
 * recorder is absent and this throws rather than reporting a missing window as
 * if it were a product regression.
 */
export async function firstShowRecordFor(
  app: ElectronApplication,
  urlSuffix: string,
): Promise<WindowShowRecord | null> {
  return app.evaluate(({ BrowserWindow }, suffix) => {
    const records = (globalThis as typeof globalThis & {
      __abuWindowShowRecords?: WindowShowRecord[];
    }).__abuWindowShowRecords;
    if (!records) {
      throw new Error(
        'mainProcessRecorder.cjs was not injected — launch with { recordMainProcess: true }',
      );
    }
    const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith(suffix));
    if (!win) return null;
    return records.find((record) => record.id === win.id) ?? null;
  }, urlSuffix);
}

/**
 * Whether the renderer of the currently-open window whose URL ends with
 * `urlSuffix` currently holds a `listen(event)` subscription in the Tauri
 * bridge. Reads electron/tauriHost.cjs's live registry — the same map its
 * `deliver()` consults, pruned on `unlisten` and on renderer reload — so a
 * true answer means a main-process emit of `event` reaches this renderer now.
 *
 * Main-process window events (`tauri://move`, …) are delivered only to
 * subscriptions that already exist, so a spec that triggers one right after
 * the window appears must poll this first: the renderer's `listen()` is an
 * IPC round-trip issued from a React effect, and under load it can trail the
 * window's reveal by seconds (electron/guiHost.cjs `showWhenReady` reveals on
 * a 1.5 s timeout even if the renderer has not painted). Returns false while
 * no such window is open. Requires `launchAbuElectron(root, { recordMainProcess: true })`.
 */
export async function windowListenerRegistered(
  app: ElectronApplication,
  urlSuffix: string,
  event: string,
): Promise<boolean> {
  return app.evaluate(({ BrowserWindow }, { suffix, name }) => {
    const tauriHostForE2E = (globalThis as typeof globalThis & {
      __abuTauriHostForE2E?: () => { __test: { subscribedEvents: (sender: unknown) => string[] } };
    }).__abuTauriHostForE2E;
    if (!tauriHostForE2E) {
      throw new Error(
        'mainProcessRecorder.cjs was not injected — launch with { recordMainProcess: true }',
      );
    }
    const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith(suffix));
    if (!win) return false;
    return tauriHostForE2E().__test.subscribedEvents(win.webContents).includes(name);
  }, { suffix: urlSuffix, name: event });
}

// A design-system approval or question takes no pointer press for a moment after it appears,
// returns or is uncovered (`data-ds-settling` on its box). Wait for that moment to pass before
// pressing one of its buttons. The box that holds the button is the one that is asked: a question
// over an approval is pressed while the approval under it still holds presses back. It fails when
// the mark never clears.
export async function pressWhenSettled(locator: Locator): Promise<void> {
  await expect(locator).toBeVisible();
  await expect(locator.locator('xpath=ancestor::*[@data-ds-settling]')).toHaveCount(0);
  await locator.click();
}

/**
 * Persist the common first-run acknowledgements used by Electron E2E journeys.
 * `apps` saves an explicit opt-in for the Apps experiment.
 */
export async function dismissFirstRunOverlays(page: Page, options: { apps?: boolean } = {}): Promise<void> {
  // Settings writes are serialized now. Seed under the same lock and reload
  // before returning control, so a queued pre-seed save cannot restore overlays.
  await Promise.all([page.waitForEvent('load'), page.evaluate(async (apps) => {
    await navigator.locks.request('abu-browser-permission-config-v2', () => {
      const raw = window.localStorage.getItem('abu-settings');
      if (!raw) throw new Error('abu-settings was not initialized before E2E configuration');
      const persisted = JSON.parse(raw) as { state: Record<string, unknown>; version: number };
      Object.assign(persisted.state, {
        guideShown: true, guideOpen: false,
        hasAcknowledgedDisclaimer: true, hasRunSensitiveAudit_v015: true,
      });
      if (apps) persisted.state.labs = { ...(persisted.state.labs as Record<string, boolean> | undefined), apps: true };
      window.localStorage.setItem('abu-settings', JSON.stringify(persisted));
      window.location.reload();
    });
  }, options.apps === true)]);
  await expect(page.getByPlaceholder(/^(想让阿布帮你做点什么？|What can Abu help you with\?)$/)).toBeVisible({ timeout: READY_TIMEOUT });
}

/**
 * Open the 任务摘要 tab of a new task in a sidebar project, whose 所有文件 section lists the
 * project folder: 新任务 on the project row, the title bar's panel button (the task has no
 * message yet), then 任务摘要 on the launcher. No model is asked anything.
 */
export async function openTaskSummaryOfProject(page: Page, projectName: string): Promise<void> {
  await page.getByRole('group', { name: projectName, exact: true })
    .getByRole('button', { name: '新任务', exact: true }).click();
  await page.getByRole('button', { name: '显示面板', exact: true }).click();
  await expect(page.getByText('从这里开始', { exact: true })).toBeVisible({ timeout: READY_TIMEOUT });
  await page.getByRole('button', { name: /^任务摘要/ }).click();
  await expect(page.getByRole('tab', { name: '任务摘要', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('region', { name: '所有文件', exact: true })).toBeVisible();
}

export interface LocalMockProviderOptions {
  apiKey?: string;
  /**
   * The model's 上下文长度 (per-model maxInputTokens). Defaults to 128000 so
   * a loopback provider keeps the window specs were written against; `null`
   * leaves it blank so the app has to find the window itself.
   */
  contextWindowSize?: number | null;
  /** Additional models offered by the same provider, after the default one. */
  extraModels?: ReadonlyArray<{ id: string; label: string }>;
  maxOutputTokens?: number;
  modelId?: string;
  modelLabel?: string;
  permissionMode?: 'standard' | 'autonomous' | null;
  providerId?: string;
  providerName?: string;
  supportsReasoning?: boolean | null;
  supportsTools?: boolean;
  /** The model's 能看图 checkbox; omitted leaves it undeclared. */
  supportsImages?: boolean;
  /** Turn computer use on before the reload. */
  computerUseEnabled?: boolean;
  /**
   * 'builtin' configures one of the app's own provider entries (pass its id,
   * e.g. 'lmstudio' or 'ollama', as providerId). Defaults to 'custom'.
   */
  providerSource?: 'custom' | 'builtin';
  /** Keep the other provider entries (disabled built-ins included) instead of replacing them all. */
  keepOtherProviders?: boolean;
}

/** Configure an isolated loopback provider while preserving each spec's metadata. */
export async function configureLocalMockProvider(
  page: Page,
  baseUrl: string,
  options: LocalMockProviderOptions = {},
): Promise<void> {
  const {
    apiKey = 'abu-e2e-test-key-not-a-real-secret',
    contextWindowSize = 128_000,
    extraModels = [],
    maxOutputTokens,
    modelId = 'abu-e2e-local-model',
    modelLabel = 'Abu E2E deterministic model',
    permissionMode = null,
    providerId = 'abu-e2e-local-provider',
    providerName = 'Abu E2E loopback mock',
    supportsReasoning = false,
    supportsTools = false,
    supportsImages,
    computerUseEnabled = false,
    providerSource = 'custom',
    keepOtherProviders = false,
  } = options;

  await Promise.all([page.waitForEvent('load'), page.evaluate(async (configuration) => {
    await navigator.locks.request('abu-browser-permission-config-v2', () => {
    const raw = window.localStorage.getItem('abu-settings');
    if (!raw) throw new Error('abu-settings was not initialized before E2E configuration');
    const persisted = JSON.parse(raw) as { state: Record<string, unknown>; version: number };
    const state = persisted.state;
    const declaredCapabilities = {
      supportsTools: configuration.supportsTools,
      ...(configuration.supportsReasoning === null ? {} : { supportsReasoning: configuration.supportsReasoning }),
      ...(configuration.contextWindowSize === null ? {} : { maxInputTokens: configuration.contextWindowSize }),
      ...(configuration.supportsImages === undefined ? {} : { supportsImages: configuration.supportsImages }),
    };

    const otherProviders = configuration.keepOtherProviders && Array.isArray(state.providers)
      ? (state.providers as Array<{ id?: unknown }>).filter((provider) => provider.id !== configuration.providerId)
      : [];
    state.providers = [...otherProviders, {
      id: configuration.providerId,
      source: configuration.providerSource,
      name: configuration.providerName,
      enabled: true,
      apiFormat: 'openai-compatible',
      baseUrl: configuration.baseUrl,
      apiKey: configuration.apiKey,
      models: [
        { id: configuration.modelId, label: configuration.modelLabel },
        ...configuration.extraModels,
      ].map((model) => ({ ...model, isCustom: true, declaredCapabilities })),
      defaultModelId: configuration.modelId,
      status: 'verified',
      sortOrder: 0,
      userAdded: true,
      declaredCapabilities,
    }];
    state.activeModel = { providerId: configuration.providerId, modelId: configuration.modelId };
    state.recentModels = [];
    state.favoriteModels = [];
    state.guideShown = true;
    state.guideOpen = false;
    state.hasAcknowledgedDisclaimer = true;
    state.hasRunSensitiveAudit_v015 = true;
    if (configuration.permissionMode !== null) state.permissionMode = configuration.permissionMode;
    if (configuration.maxOutputTokens !== undefined) state.maxOutputTokens = configuration.maxOutputTokens;
    if (configuration.computerUseEnabled) state.computerUseEnabled = true;

    // Write `persisted` back whole, version untouched. Stamping a literal here
    // (this line carried a stale `version: 42` through four store bumps) makes
    // zustand replay the migration chain over the state we just injected on the
    // reload below — so a future migrate branch that rewrites one of these
    // fields would silently clobber every spec's provider setup.
    window.localStorage.setItem('abu-settings', JSON.stringify(persisted));
    window.location.reload();
    });
  }, {
    apiKey,
    baseUrl,
    contextWindowSize,
    extraModels,
    maxOutputTokens,
    modelId,
    modelLabel,
    permissionMode,
    providerId,
    providerName,
    supportsReasoning,
    supportsTools,
    supportsImages,
    computerUseEnabled,
    providerSource,
    keepOtherProviders,
  })]);
  await expect(page.getByPlaceholder(CHAT_PLACEHOLDER)).toBeVisible({ timeout: READY_TIMEOUT });
}

/**
 * Close the app while preserving its data root for a possible relaunch.
 *
 * No orphan sidecar to chase down here: the frontend spawns the sidecar via
 * mcp_spawn, routed to electron/mcpBridge.cjs, whose own `process.on('exit', ...)`
 * / SIGINT/SIGTERM/SIGHUP guards SIGKILL every child it spawned when the
 * Electron process itself exits (see mcpBridge.cjs "No orphans" section) — so
 * closing the Electron app here is sufficient, nothing extra to kill.
 */
export async function closeAbuElectron(app: ElectronApplication): Promise<void> {
  const child = app.process();
  const mainPid = await electronMainPid(app);

  // Ask Electron itself to quit so main.cjs's before-quit path tears down
  // browser views, PTYs, helpers, and sidecars. ElectronApplication.close()
  // can otherwise close the BrowserWindow first; Abu's preventable
  // close-request handler may intentionally keep that window alive.
  // A spec that closes the app has nobody to answer the question a quit asks
  // while a conversation is running. The quit is announced the way the OS
  // announces the end of a session, which asks nothing and still saves.
  try {
    await app.evaluate(({ app: electronApp, powerMonitor }) => {
      powerMonitor.emit('shutdown');
      electronApp.quit();
    });
  } catch {
    // The transport commonly closes before evaluate receives its result.
  }
  if (await waitForChildClose(child, 5_000)) return;

  await forceReleaseLaunch(child, mainPid);
}

/**
 * Terminate the exact Electron process without running the renderer's graceful
 * shutdown path. The main process still receives SIGTERM, so its no-orphan
 * guards kill the sidecar and other child processes before exiting.
 */
export async function terminateAbuElectron(app: ElectronApplication): Promise<void> {
  const child = app.process();
  const mainPid = await electronMainPid(app);
  killLaunch(child, mainPid, 'SIGTERM');
  if (await waitForChildClose(child, 5_000)) return;
  killLaunch(child, mainPid, 'SIGKILL');
  if (await waitForChildClose(child, 2_000)) return;
  detachChildStdio(child);
  await waitForChildClose(child, 2_000);
}

/**
 * Ask the isolated E2E sidecar to terminate itself. The launch-specific token
 * is available only to this test and the child process; production launches
 * never enable the method. Self-termination avoids any external PID lookup or
 * PID-reuse window that could target an unrelated process.
 */
export async function crashAbuSidecarForE2E(page: Page, sidecarCrashToken: string): Promise<void> {
  await page.evaluate(async ({ id, token }) => {
    const internals = (
      window as Window & {
        __TAURI_INTERNALS__?: {
          invoke: (command: string, args?: unknown) => Promise<unknown>;
        };
      }
    ).__TAURI_INTERNALS__;
    if (!internals) throw new Error('Electron IPC bridge is unavailable');
    await internals.invoke('mcp_write', {
      id,
      message: JSON.stringify({
        jsonrpc: '2.0',
        method: 'e2e.crash',
        params: { token },
      }),
    });
  }, { id: SIDECAR_ID, token: sidecarCrashToken });
}

type LaunchedProcess = ReturnType<ElectronApplication['process']>;

/**
 * The pid of the Electron MAIN process — NOT always `app.process().pid`.
 *
 * playwright-core's Electron launcher sets `shell: true` on Windows and hands
 * the whole command line to `cmd.exe`, so there `app.process()` is that shell
 * wrapper and Electron is its child. Signalling only the wrapper (what this
 * file used to do) leaves Electron running with no parent: it keeps the
 * launch's single-instance lock, so the next launch on the same data root
 * never gets a window, and it holds the inherited write ends of the launch's
 * stdio pipes, so Playwright never sees the process close. On macOS/Linux
 * Playwright spawns Electron directly and this is the same pid as
 * `app.process().pid`, so killing both below is one redundant signal.
 *
 * Returns null if the app is already unreachable — the caller then falls back
 * to signalling the process handle it does have.
 */
async function electronMainPid(app: ElectronApplication): Promise<number | null> {
  try {
    return await app.evaluate(() => process.pid);
  } catch {
    return null;
  }
}

/** Signal this launch's Electron main first, then the process handle we hold. */
function killLaunch(
  child: LaunchedProcess,
  mainPid: number | null,
  signal: 'SIGTERM' | 'SIGKILL',
): void {
  // Order matters on Windows: killing the `cmd.exe` wrapper first severs the
  // parent link and leaves Electron behind as an orphan. Both targets are
  // exact pids from this launch — never a name/pattern that could match a
  // user's own app.
  if (mainPid !== null) {
    try {
      process.kill(mainPid, signal);
    } catch {
      // Already gone, or never ours to signal.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Already gone.
  }
}

/**
 * Stop waiting on stdio pipes the OS never released.
 *
 * Last resort for the Windows shutdown this escalation exists for: the
 * Electron main process reports as terminated (`Process.HasExited`) yet its
 * process object lingers with a single thread, so the inherited write ends of
 * the launch's stdout/stderr pipes are never closed and Node never sees EOF.
 * Destroying OUR read ends lets Node finish the child's `'close'` bookkeeping
 * without touching any process.
 */
function detachChildStdio(child: LaunchedProcess): void {
  for (const stream of child.stdio) {
    try {
      stream?.destroy();
    } catch {
      // Best-effort: a stream that refuses to close is already not blocking us.
    }
  }
}

/** Bounded escalation for a launch that did not close on its own. */
async function forceReleaseLaunch(child: LaunchedProcess, mainPid: number | null): Promise<void> {
  // Windows has no signal semantics — both names reach TerminateProcess — so a
  // SIGTERM grace round would only add dead time to every close.
  if (process.platform !== 'win32') {
    killLaunch(child, mainPid, 'SIGTERM');
    if (await waitForChildClose(child, 3_000)) return;
  }
  killLaunch(child, mainPid, 'SIGKILL');
  if (await waitForChildClose(child, 2_000)) return;
  detachChildStdio(child);
  await waitForChildClose(child, 2_000);
}

/** Whether Node has already emitted `'close'` for this child. */
function hasChildClosed(child: LaunchedProcess): boolean {
  const exited = child.exitCode !== null || child.signalCode !== null;
  return exited && child.stdio.every((stream) => !stream || stream.destroyed);
}

/**
 * Wait for the launched process to CLOSE, not merely to exit.
 *
 * Playwright's worker teardown waits on this same child's `'close'` event
 * (playwright-core processLauncher's `waitForCleanup`, which only resolves
 * inside `spawnedProcess.once('close', ...)`), and Node emits `'close'` only
 * once the process has exited AND every stdio pipe has reached EOF. Returning
 * here on `'exit'` alone therefore handed the worker a launch it still
 * considered live, and the worker then blocked for the full project timeout —
 * the "Worker teardown timeout of 90000ms exceeded" that failed otherwise
 * green Windows runs.
 */
function waitForChildClose(child: LaunchedProcess, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (hasChildClosed(child)) {
      resolve(true);
      return;
    }
    const timer = setTimeout(() => {
      child.removeListener('close', onClose);
      resolve(false);
    }, timeoutMs);
    const onClose = () => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once('close', onClose);
  });
}

/**
 * Resolve the OS drag region at a viewport point, the way Chromium actually
 * builds it: walk the layout tree in DOCUMENT order, unioning `drag` rects and
 * subtracting `no-drag` ones. The LAST writer covering the point wins —
 * stacking order (`z-index`, `elementsFromPoint`) does NOT decide it.
 *
 * Modelling this with `elementsFromPoint` instead shipped a real regression:
 * the floating macOS window controls sit earlier in the DOM than the cards, so
 * a card's own drag row unioned straight back over them and killed their
 * clicks, while a stacking-order test reported them healthy.
 */
export async function appRegionAt(page: Page, x: number, y: number): Promise<string> {
  return page.evaluate(({ px, py }) => {
    let state = 'none';
    for (const element of document.querySelectorAll('*')) {
      const region = getComputedStyle(element).getPropertyValue('-webkit-app-region');
      if (region !== 'drag' && region !== 'no-drag') continue;
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      if (px < rect.left || px > rect.right || py < rect.top || py > rect.bottom) continue;
      state = region;
    }
    return state;
  }, { px: x, py: y });
}
