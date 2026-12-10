/**
 * A real cloud server for the cloud-run Electron specs (W17).
 *
 * The bundled `abu` program (`scripts/build-server.mjs` → `server/dist/abu.mjs`) runs as a
 * daemon on loopback with no connection service. Task environments use Docker with the runc
 * runtime (Docker Desktop on macOS), and the desktop pairs through 「使用自己的地址」.
 *
 * The daemon reads these variables (server/src/daemon/main.ts, server/src/env/select.ts):
 * ABU_DATA_DIR, ABU_ADMIN_SOCKET, ABU_PORT, ABU_ENV_IMAGE_VERSION, ABU_RESOURCE_DIR,
 * ABU_TASK_RUNTIME and ABU_HOST_DATA_DIR (the daemon is no container, so Docker mounts the
 * data directory from the host path). ABU_WEBHOOK_ORIGIN is set when a spec needs webhook
 * addresses without a connection service.
 */
import { expect } from '@playwright/test';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import type { ElectronApplication, Locator, Page } from 'playwright';
import { dismissFirstRunOverlays, launchAbuElectron, pressWhenSettled, REPO_ROOT, type ElectronDataRoot } from './electronHelpers';

const READY_TIMEOUT = 45_000;
const SERVER_PROGRAM = path.join(REPO_ROOT, 'server', 'dist', 'abu.mjs');
const EVIDENCE_ROOT = path.join(REPO_ROOT, '.agent', 'e2e-evidence');
const CODE_PATTERN = /[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}/;
const CHAT_PLACEHOLDER = '想让阿布帮你做点什么？';
/** The environment image the daemon would create task environments from. No spec here runs a task. */
const ENV_IMAGE_VERSION = 'e2e';
const run = promisify(execFile);

/** Builds the server program once per spec file. */
export function buildCloudServer(): void {
  execFileSync(process.execPath, ['scripts/build-server.mjs'], { cwd: REPO_ROOT, stdio: 'ignore' });
}

/** Docker must answer before the daemon starts: the daemon selects its environment driver at startup. */
export function requireDocker(): void {
  const info = JSON.parse(execFileSync('docker', ['info', '--format', '{{json .}}'], { encoding: 'utf8', timeout: 60_000 })) as {
    CgroupVersion: string; Runtimes: Record<string, unknown>;
  };
  if (info.CgroupVersion !== '2' || !('runc' in info.Runtimes)) throw new Error('Docker needs cgroup v2 and the runc runtime');
}

export interface CloudServerOptions {
  port: number;
  webhookOrigin?: string;
}

export class CloudServer {
  readonly dataDir: string;
  readonly adminSocket: string;
  readonly resourceDir: string;
  readonly logFile: string;
  private daemon: ChildProcess | undefined;

  constructor(readonly root: string, private readonly options: CloudServerOptions) {
    this.dataDir = path.join(root, 'srv');
    // Unix socket paths are limited to 104 bytes on macOS, and the daemon sets this directory's group and mode.
    this.adminSocket = path.join(root, 'a', 'admin.sock');
    this.resourceDir = path.join(root, 'srv-resources');
    fs.mkdirSync(EVIDENCE_ROOT, { recursive: true });
    this.logFile = path.join(EVIDENCE_ROOT, `server-${path.basename(root)}.log`);
  }

  get port(): number {
    return this.options.port;
  }

  /** The library the server keeps for its tasks: memory, skills and experts. */
  get libraryDir(): string {
    return path.join(this.dataDir, 'home', '.abu');
  }

  private env(): NodeJS.ProcessEnv {
    return {
      ...process.env,
      ABU_DATA_DIR: this.dataDir,
      ABU_ADMIN_SOCKET: this.adminSocket,
      ABU_PORT: String(this.options.port),
      ABU_ENV_IMAGE_VERSION: ENV_IMAGE_VERSION,
      ABU_RESOURCE_DIR: this.resourceDir,
      ABU_TASK_RUNTIME: 'runc',
      ABU_HOST_DATA_DIR: this.dataDir,
      ...(this.options.webhookOrigin ? { ABU_WEBHOOK_ORIGIN: this.options.webhookOrigin } : {}),
    };
  }

  /** Runs the `abu` command against this server and returns what it printed. */
  abu(...args: string[]): string {
    return execFileSync(process.execPath, [SERVER_PROGRAM, ...args], { cwd: REPO_ROOT, env: this.env(), encoding: 'utf8' });
  }

  async start(): Promise<void> {
    if (this.daemon) throw new Error('The cloud server is already running');
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(path.join(this.resourceDir, 'builtin-skills'), { recursive: true });
    const log = fs.openSync(this.logFile, 'a');
    const group = execFileSync('id', ['-gn'], { encoding: 'utf8' }).trim();
    const daemon = spawn(process.execPath, [SERVER_PROGRAM, 'daemon', '--admin-group', group], {
      cwd: REPO_ROOT, env: this.env(), stdio: ['ignore', log, log],
    });
    fs.closeSync(log);
    this.daemon = daemon;
    const exited = once(daemon, 'exit').then(([code]) => {
      throw new Error(`The cloud server exited with ${String(code)} while starting; see ${this.logFile}`);
    });
    const ready = run(process.execPath, [SERVER_PROGRAM, 'status', '--wait'], { cwd: REPO_ROOT, env: this.env() });
    await Promise.race([ready, exited]);
    exited.catch(() => {});
  }

  /** Stops the daemon and removes the task containers it created under this data directory. */
  async stop(): Promise<void> {
    const daemon = this.daemon;
    if (!daemon) return;
    this.daemon = undefined;
    if (daemon.exitCode === null && daemon.signalCode === null) {
      const exited = once(daemon, 'exit');
      daemon.kill('SIGTERM');
      await exited;
    }
    const ids = execFileSync('docker', ['container', 'ls', '-aq', '--filter', 'label=org.abu.environment'], { encoding: 'utf8' })
      .split('\n').filter(Boolean);
    for (const id of ids) {
      const [container] = JSON.parse(execFileSync('docker', ['container', 'inspect', id], { encoding: 'utf8' })) as
        { Mounts: { Source: string }[] }[];
      if (container.Mounts.some(mount => mount.Source.startsWith(this.dataDir + path.sep))) {
        execFileSync('docker', ['container', 'rm', '--force', id], { stdio: 'ignore' });
      }
    }
  }

  /** The pairing code the server shows right now. */
  currentCode(): string {
    const match = CODE_PATTERN.exec(this.abu('pair', '--print-current'));
    if (!match) throw new Error('The server shows no pairing code');
    return match[0];
  }

  /** A fresh pairing code, as `abu pair` prints it on the server. */
  newCode(): string {
    const match = CODE_PATTERN.exec(this.abu('pair'));
    if (!match) throw new Error('abu pair printed no pairing code');
    return match[0];
  }

  /** Reads the server database while the daemon runs (WAL readers do not block it). */
  query<T>(sql: string, ...params: (string | number | null)[]): T[] {
    const db = new DatabaseSync(path.join(this.dataDir, 'abu.db'), { readOnly: true });
    try {
      return db.prepare(sql).all(...params) as T[];
    } finally {
      db.close();
    }
  }
}

/** The library of an isolated Electron data root: `<appData>/Home/.abu` (electron/main.cjs). */
export function desktopLibraryDir(dataRoot: ElectronDataRoot): string {
  return path.join(dataRoot.appDataDir, 'Home', '.abu');
}

export function writeLibraryFile(root: string, relative: string, content: string): void {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** Launches Abu on `dataRoot` and waits for the composer with the first-run overlays dismissed. */
export async function openAbu(dataRoot: ElectronDataRoot): Promise<{ app: ElectronApplication; page: Page }> {
  const { app } = await launchAbuElectron(dataRoot);
  const page = await app.firstWindow({ timeout: READY_TIMEOUT });
  await page.waitForLoadState('domcontentloaded');
  await expect(page.getByPlaceholder(CHAT_PLACEHOLDER)).toBeVisible({ timeout: READY_TIMEOUT });
  await dismissFirstRunOverlays(page);
  return { app, page };
}

/**
 * Merges fields into persisted renderer stores (`{ state, version }` blobs) and reloads, so Abu
 * starts with them. A store that has written nothing yet gets `version` from `created`.
 */
export async function patchPersistedStores(
  page: Page,
  patches: Record<string, { state: Record<string, unknown>; created?: number }>,
): Promise<void> {
  await Promise.all([page.waitForEvent('load'), page.evaluate(async (values) => {
    await navigator.locks.request('abu-browser-permission-config-v2', () => {
      for (const [key, { state, created }] of Object.entries(values)) {
        const raw = window.localStorage.getItem(key);
        if (!raw && created === undefined) throw new Error(`${key} was not initialized`);
        const persisted = raw ? JSON.parse(raw) as { state: Record<string, unknown>; version: number } : { state: {}, version: created! };
        Object.assign(persisted.state, state);
        window.localStorage.setItem(key, JSON.stringify(persisted));
      }
      window.location.reload();
    });
  }, patches)]);
  await expect(page.getByPlaceholder(CHAT_PLACEHOLDER)).toBeVisible({ timeout: READY_TIMEOUT });
}

/** 「设置 → 云端」. */
export async function openCloudSettings(page: Page): Promise<void> {
  await page.getByRole('button', { name: /^(我|Me|登录 \/ 注册|Sign in \/ Sign up)$/ }).first().click();
  await page.getByRole('menuitem', { name: /^(设置|Settings)$/ }).click();
  await page.getByRole('navigation', { name: '设置' }).getByRole('button', { name: '云端' }).click();
}

/** Closes the settings window. */
export async function closeSettings(page: Page): Promise<void> {
  await page.keyboard.press('Escape');
  await expect(page.getByRole('navigation', { name: '设置' })).toBeHidden();
}

/**
 * Pairs through 「设置 → 云端 → 连接服务器」 with 「使用自己的地址」 and returns the dialog,
 * which shows 「要带到云端的东西」 once this computer is connected.
 */
export async function pairWithOwnAddress(page: Page, server: CloudServer, code = server.currentCode()): Promise<Locator> {
  await openCloudSettings(page);
  await page.getByRole('button', { name: '连接服务器' }).click();
  const dialog = page.getByTestId('cloud-connect-page');
  await dialog.getByRole('switch', { name: '使用自己的地址' }).click();
  await dialog.getByLabel('地址', { exact: true }).fill(`127.0.0.1:${server.port}`);
  await dialog.getByLabel('配对码', { exact: true }).fill(code);
  await dialog.getByRole('button', { name: '连接' }).click();
  return dialog;
}

/** The browser connector every Abu desktop sets up for itself (src/core/agent/mcpDiscovery.ts). */
export const BUNDLED_CONNECTOR = 'abu-browser-bridge';

/** Unticks connectors on 「要带到云端的东西」, so they stay on this computer. */
export async function keepConnectorsHere(dialog: Locator, ...names: string[]): Promise<void> {
  const section = dialog.getByRole('button', { name: /^连接器/ });
  if (await section.getAttribute('aria-expanded') !== 'true') await section.click();
  for (const name of names) {
    const box = dialog.getByRole('checkbox', { name, exact: true });
    await box.click();
    await expect(box).not.toBeChecked();
  }
}

/**
 * Pairs, carries 「要带到云端的东西」 to the server and closes the settings window. The bundled
 * browser connector stays on this computer: a test server has no connector image to start it in.
 */
export async function pairAndCarry(page: Page, server: CloudServer, code = server.currentCode()): Promise<void> {
  const dialog = await pairWithOwnAddress(page, server, code);
  await expect(dialog.getByRole('heading', { name: '要带到云端的东西' })).toBeVisible({ timeout: READY_TIMEOUT });
  await keepConnectorsHere(dialog, BUNDLED_CONNECTOR);
  await pressWhenSettled(dialog.getByRole('button', { name: '带到云端' }));
  await pressWhenSettled(dialog.getByRole('button', { name: '完成' }));
  await expect(dialog).toBeHidden();
  await closeSettings(page);
}

/** Waits until `check` holds, for library files that arrive through the one-second sync loop. */
export async function eventually(check: () => boolean, message: string, timeout = 30_000): Promise<void> {
  await expect.poll(check, { message, timeout }).toBe(true);
}

/** Saves a screenshot as evidence for the person who reviews the run. */
export async function saveEvidence(page: Page, name: string): Promise<void> {
  fs.mkdirSync(EVIDENCE_ROOT, { recursive: true });
  await page.screenshot({ path: path.join(EVIDENCE_ROOT, `${name}.png`) });
}
