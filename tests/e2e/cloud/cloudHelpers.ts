/**
 * A real cloud server for the cloud-run Electron specs (W17).
 *
 * The bundled `abu` program (`scripts/build-server.mjs` → `server/dist/abu.mjs`, with its worker
 * `server/dist/abu-worker.mjs`) runs as a daemon on loopback with no connection service. Task
 * environments use Docker with the runc runtime (Docker Desktop on macOS) and the image
 * `abu-task:e2e` (tests/e2e/cloud/task-image.Dockerfile), stdio connectors run in
 * `abu-connector:e2e` (tests/e2e/cloud/connector-image.Dockerfile), and the desktop pairs through
 * 「使用自己的地址」. The worker runs on this computer, so it reaches the loopback model of a spec.
 *
 * The daemon reads these variables (server/src/daemon/main.ts, server/src/env/select.ts):
 * ABU_DATA_DIR, ABU_ADMIN_SOCKET, ABU_PORT, ABU_ENV_IMAGE_VERSION, ABU_RESOURCE_DIR,
 * ABU_TASK_RUNTIME and ABU_HOST_DATA_DIR (the daemon is no container, so Docker mounts the
 * data directory from the host path). ABU_WEBHOOK_ORIGIN is set when a spec needs webhook
 * addresses without a connection service.
 */
import { expect } from '@playwright/test';
import { execFile, execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import type { ElectronApplication, Locator, Page } from 'playwright';
import { dismissFirstRunOverlays, launchAbuElectron, pressWhenSettled, REPO_ROOT, type ElectronDataRoot } from '../electronHelpers';
import type { MockReplyPlan, MockRequest } from '../openAiMock';

const READY_TIMEOUT = 45_000;
const SERVER_PROGRAM = path.join(REPO_ROOT, 'server', 'dist', 'abu.mjs');
const EVIDENCE_ROOT = path.join(REPO_ROOT, '.agent', 'e2e-evidence');
const CODE_PATTERN = /[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}/;
const CHAT_PLACEHOLDER = '想让阿布帮你做点什么？';
/** The environment image the daemon creates task environments from: `abu-task:e2e`. */
const ENV_IMAGE_VERSION = 'e2e';
const TASK_IMAGE_DOCKERFILE = path.join('tests', 'e2e', 'cloud', 'task-image.Dockerfile');
const CONNECTOR_IMAGE_DOCKERFILE = path.join('tests', 'e2e', 'cloud', 'connector-image.Dockerfile');
const run = promisify(execFile);

/** Use the daemon's own wait transactions at a boundary between two published events. */
export async function withWaitStore<T>(server: CloudServer, work: (
  store: import('../../../server/src/store/store').Store,
  waits: typeof import('../../../server/src/daemon/waits'),
) => T): Promise<T> {
  const { runnerImport } = await import('vite');
  // The server source imports shared code through `@/`, as the server bundle resolves it.
  const config = { configFile: false as const, resolve: { alias: [{ find: /^@\//, replacement: `${path.join(REPO_ROOT, 'src')}/` }] } };
  const { module: { openStore } } = await runnerImport<typeof import('../../../server/src/store/store')>(
    path.join(REPO_ROOT, 'server/src/store/store.ts'), config,
  );
  const { module: waits } = await runnerImport<typeof import('../../../server/src/daemon/waits')>(
    path.join(REPO_ROOT, 'server/src/daemon/waits.ts'), config,
  );
  const store = openStore(path.join(server.dataDir, 'abu.db'));
  try {
    return work(store, waits);
  } finally {
    store.close();
  }
}

/** Builds the server program and its task worker once per spec file. */
export function buildCloudServer(): void {
  execFileSync(process.execPath, ['scripts/build-server.mjs'], { cwd: REPO_ROOT, stdio: 'ignore' });
  execFileSync(process.execPath, ['scripts/build-worker.mjs'], { cwd: REPO_ROOT, stdio: 'ignore' });
}

/** Builds the task image the specs that run a task need; Docker's build cache makes a repeat quick. */
export function buildTaskImage(): void {
  execFileSync('docker', ['build', '--quiet', '-f', TASK_IMAGE_DOCKERFILE, '-t', `abu-task:${ENV_IMAGE_VERSION}`, '.'], {
    cwd: REPO_ROOT, stdio: 'ignore', timeout: 600_000,
  });
}

/** The program of report-connector.ts, as `buildConnectorImage` bundles it. */
export const REPORT_CONNECTOR = path.join(REPO_ROOT, '.agent', 'e2e-connector', 'report-connector.mjs');

/**
 * Builds the connector image the server starts stdio connectors in, with the spec connector
 * report-connector.ts bundled to `/opt/abu-test/report-connector.mjs`.
 */
export async function buildConnectorImage(): Promise<void> {
  const { build } = await import('esbuild');
  const bundle = path.dirname(REPORT_CONNECTOR);
  fs.rmSync(bundle, { recursive: true, force: true });
  await build({
    entryPoints: [path.join(REPO_ROOT, 'tests', 'e2e', 'cloud', 'report-connector.ts')],
    outfile: REPORT_CONNECTOR,
    bundle: true, platform: 'node', format: 'esm', target: 'node24', logLevel: 'silent',
  });
  execFileSync('docker', [
    'build', '--quiet', '-f', CONNECTOR_IMAGE_DOCKERFILE, '--build-context', `connector=${bundle}`,
    '-t', `abu-connector:${ENV_IMAGE_VERSION}`, '.',
  ], { cwd: REPO_ROOT, stdio: 'ignore', timeout: 600_000 });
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
  /** The bundled server program to run; `server/dist/abu.mjs` unless a spec built another one. */
  program?: string;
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

  private get program(): string {
    return this.options.program ?? SERVER_PROGRAM;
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
    return execFileSync(process.execPath, [this.program, ...args], { cwd: REPO_ROOT, env: this.env(), encoding: 'utf8' });
  }

  async start(): Promise<void> {
    if (this.daemon) throw new Error('The cloud server is already running');
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(path.join(this.resourceDir, 'builtin-skills'), { recursive: true });
    const log = fs.openSync(this.logFile, 'a');
    const group = execFileSync('id', ['-gn'], { encoding: 'utf8' }).trim();
    const daemon = spawn(process.execPath, [this.program, 'daemon', '--admin-group', group], {
      cwd: REPO_ROOT, env: this.env(), stdio: ['ignore', log, log],
    });
    fs.closeSync(log);
    this.daemon = daemon;
    const exited = once(daemon, 'exit').then(([code]) => {
      throw new Error(`The cloud server exited with ${String(code)} while starting; see ${this.logFile}`);
    });
    const ready = run(process.execPath, [this.program, 'status', '--wait'], { cwd: REPO_ROOT, env: this.env() });
    await Promise.race([ready, exited]);
    exited.catch(() => {});
  }

  private async stopDaemon(daemon: ChildProcess): Promise<void> {
    this.daemon = undefined;
    if (daemon.exitCode === null && daemon.signalCode === null) {
      const exited = once(daemon, 'exit');
      daemon.kill('SIGTERM');
      await exited;
    }
  }

  /**
   * Ends the process of the next task as soon as it has been given its message, before the
   * conversation holds that message. No other task may run.
   */
  async killNextWorker(): Promise<void> {
    if (!this.daemon?.pid) throw new Error('The cloud server is not running');
    const daemon = String(this.daemon.pid);
    let worker = 0;
    await expect.poll(() => {
      worker = Number(spawnSync('pgrep', ['-P', daemon, '-f', 'worker'], { encoding: 'utf8' }).stdout.trim());
      return worker > 0;
    }, { message: 'a task starts', timeout: 90_000, intervals: [20] }).toBe(true);
    // The message is saved within milliseconds of its start, so nothing else runs in this process until then.
    const end = performance.now() + 20_000;
    while (!this.query("SELECT message_id FROM inputs WHERE state = 'running'").length) {
      if (performance.now() > end) throw new Error('The task was given no message');
    }
    process.kill(worker, 'SIGKILL');
  }

  /**
   * As soon as an upload that `start` leads to has begun, the daemon answers nothing until `work`
   * has ended, and then goes on with what it was asked.
   */
  async withUploadHalted(start: () => Promise<void>, work: () => Promise<void>): Promise<void> {
    if (!this.daemon) throw new Error('The cloud server is not running');
    const { daemon } = this;
    const uploads = () => this.query('SELECT id FROM uploads').length;
    const before = uploads();
    await start();
    // Nothing else runs in this process meanwhile, so the upload is caught before it ends.
    const end = performance.now() + 30_000;
    while (uploads() === before) {
      if (performance.now() > end) throw new Error('No upload began');
    }
    daemon.kill('SIGSTOP');
    try {
      await work();
    } finally {
      daemon.kill('SIGCONT');
    }
  }

  /** Restarts the daemon as an update or a restart of its service does: the task containers stay. */
  async restart(): Promise<void> {
    if (!this.daemon) throw new Error('The cloud server is not running');
    await this.stopDaemon(this.daemon);
    await this.start();
  }

  /** Stops the daemon and removes the task containers it created under this data directory. */
  async stop(): Promise<void> {
    if (!this.daemon) return;
    await this.stopDaemon(this.daemon);
    // One listing, with the create arguments the daemon labels each environment with: other servers'
    // environments, which their own daemons or tests may remove meanwhile, are never looked up again.
    const listing = execFileSync('docker', [
      'container', 'ls', '-a', '--no-trunc', '--filter', 'label=org.abu.environment', '--filter', 'label=org.abu.binding',
      '--format', '{{.ID}} {{.Label "org.abu.environment"}} {{.Label "org.abu.binding"}}',
    ], { encoding: 'utf8' });
    for (const line of listing.split('\n').filter(Boolean)) {
      const [container, environment, ...args] = line.split(' ');
      const binding = JSON.parse(args.join(' ')) as string[];
      const skills = `type=bind,src=${this.dataDir}/envs/${environment}/skills,dst=/opt/abu-skills,readonly`;
      if (binding.some((arg, index) => arg === '--mount' && binding[index + 1] === skills)) {
        execFileSync('docker', ['container', 'rm', '--force', container], { stdio: 'ignore' });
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
  await expect(dialog.getByRole('switch', { name: '使用自己的地址' })).toBeChecked();
  await dialog.getByLabel('地址', { exact: true }).fill(`127.0.0.1:${server.port}`);
  await dialog.getByLabel('配对码', { exact: true }).fill(code);
  await dialog.getByRole('button', { name: '连接' }).click();
  return dialog;
}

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

/** Pairs, carries 「要带到云端的东西」 to the server and closes the settings window. */
export async function pairAndCarry(page: Page, server: CloudServer, code = server.currentCode()): Promise<void> {
  const dialog = await pairWithOwnAddress(page, server, code);
  await expect(dialog.getByRole('heading', { name: '要带到云端的东西' })).toBeVisible({ timeout: READY_TIMEOUT });
  await pressWhenSettled(dialog.getByRole('button', { name: '带到云端' }));
  // The server starts each connector once before it takes it.
  const done = dialog.getByRole('button', { name: '完成' });
  await expect(done).toBeVisible({ timeout: READY_TIMEOUT });
  await pressWhenSettled(done);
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

/** One step of a scripted cloud task: a tool call the model makes, or the reply that ends the turn. */
export type CloudStep = { tool: string; input: Record<string, unknown> } | { reply: string };

interface ChatMessage { role?: string; content?: unknown }

function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => (typeof part === 'object' && part !== null && typeof (part as { text?: unknown }).text === 'string'
    ? (part as { text: string }).text
    : '')).join('');
}

/** The messages of a request without the last one Abu adds for itself: the state of a plan or a goal, or a note of its own. */
export function conversationOf(request: MockRequest): ChatMessage[] {
  const { messages = [] } = request.body as { messages?: ChatMessage[] };
  const last = messages.at(-1);
  return last?.role === 'user' && /^<(?:runtime-context|harness-note)>/.test(messageText(last.content)) ? messages.slice(0, -1) : messages;
}

/**
 * Loopback model replies for cloud tasks. A request that offers tools and whose latest user message
 * holds a key of `scripts` gets the step after the tool results that follow that message, so a
 * restarted or repeated request gets the same step again. Any other request (a title, a summary)
 * gets a short reply.
 */
export function cloudTaskModel(scripts: Record<string, CloudStep[]>): ((request: MockRequest) => MockReplyPlan)[] {
  const answer = (request: MockRequest): MockReplyPlan => {
    const body = request.body as { tools?: unknown[] };
    const messages = conversationOf(request);
    const lastUser = messages.map((message) => message.role).lastIndexOf('user');
    const text = lastUser >= 0 ? messageText(messages[lastUser].content) : '';
    const key = Object.keys(scripts).find((marker) => text.includes(marker));
    // The completion checks locate the conversation by the scenario's marker.
    if (key && !body.tools?.length && text.includes('<first_message>')) return { kind: 'complete', responseText: key };
    if (!key || !body.tools?.length) return { kind: 'complete', responseText: '云端任务' };
    const done = messages.slice(lastUser + 1).filter((message) => message.role === 'tool').length;
    const step = scripts[key][done];
    if (!step) throw new Error(`The script of ${key} has no step ${done}`);
    return 'reply' in step
      ? { kind: 'complete', responseText: step.reply }
      : { kind: 'tool-call', toolCallId: `call-${key}-${done}`, toolName: step.tool, arguments: step.input };
  };
  return Array.from({ length: 400 }, () => answer);
}

/** Waits until the server's last run of the cloud conversation whose title (its first message) starts with `title` has finished. */
export async function cloudTaskFinished(server: CloudServer, title: string, timeout = 90_000): Promise<void> {
  await eventually(() => server.query<{ state: string }>(
    `SELECT r.state FROM runs r JOIN conversations c ON c.id = r.conversation_id
     WHERE c.location = 'cloud' AND c.title LIKE ? ORDER BY r.rowid DESC LIMIT 1`, `${title}%`,
  )[0]?.state === 'finished', `the cloud task 「${title}」 finishes on the server`, timeout);
}

/** The run location under the composer: 「这台电脑」 or 「云端」. */
export function runLocation(page: Page): Locator {
  return page.getByRole('combobox', { name: '在哪里运行' });
}

export async function chooseRunLocation(page: Page, location: '这台电脑' | '云端'): Promise<void> {
  await runLocation(page).click();
  await page.getByRole('option', { name: location }).click();
  await expect(runLocation(page)).toHaveText(new RegExp(location));
}

/** Makes the main process's open dialog answer with `selected`, for the folder and file pickers. */
export async function answerOpenDialog(app: ElectronApplication, selected: string[]): Promise<void> {
  await app.evaluate(({ dialog }, filePaths) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths })) as typeof dialog.showOpenDialog;
  }, selected);
}

/** Picks a folder of this computer for the new task with the composer's folder chooser. */
export async function chooseComposerFolder(app: ElectronApplication, page: Page, folder: string): Promise<void> {
  await answerOpenDialog(app, [folder]);
  const chooser = page.getByRole('button', { name: '选择工作区' });
  // With cloud folders or recent folders to offer, the chooser is a menu; otherwise it opens the dialog.
  const menu = await chooser.getAttribute('aria-haspopup') === 'menu';
  await chooser.click();
  if (menu) await page.getByRole('menuitem', { name: /^选择(其他)?文件夹/ }).click();
  // A folder the app has no access to yet asks for it, as for a task on this computer.
  const grant = page.getByRole('alertdialog', { name: '工作区访问权限' });
  await expect(grant).toContainText(folder);
  await pressWhenSettled(grant.getByRole('button', { name: '允许本次会话', exact: true }));
  await expect(grant).toBeHidden();
  await expect(page.getByRole('button', { name: path.basename(folder) }).first()).toBeVisible();
}

/**
 * 「新任务」 in the title bar. A conversation in view hides the sidebar in the narrow test window,
 * so its own 「新任务」 is off screen; the title bar's comes last in the page.
 */
export async function startNewTask(page: Page): Promise<void> {
  await page.getByRole('button', { name: '新任务', exact: true }).last().click();
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
}

/** Types a message into the composer and sends it with Enter. */
export async function sendMessage(page: Page, text: string): Promise<void> {
  const composer = page.getByPlaceholder(CHAT_PLACEHOLDER);
  await composer.fill(text);
  await expect(page.getByRole('button', { name: '正在扫描文件夹，扫完就能发送' })).toHaveCount(0);
  await composer.press('Enter');
}

/** What a cloud task's conversation shows above the composer: its state, and the question where its results go. */
export function cloudTaskStatus(page: Page): Locator {
  return page.getByTestId('cloud-task-status');
}

/** The card, in the reply, of the files a write-back changed. */
export function writeBackCard(page: Page): Locator {
  return page.getByRole('main').getByTestId('changed-files-card');
}

/** The files a reply of a task without a folder offers. */
export function cloudReplyFiles(page: Page): Locator {
  return page.getByRole('main').getByTestId('cloud-reply-files');
}

/** Makes a folder of this computer for a cloud task, with the files given. */
export function makeFolder(root: string, name: string, files: Record<string, string>): string {
  const folder = path.join(root, name);
  for (const [relative, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(folder, relative)), { recursive: true });
    fs.writeFileSync(path.join(folder, relative), content);
  }
  fs.mkdirSync(folder, { recursive: true });
  return folder;
}
