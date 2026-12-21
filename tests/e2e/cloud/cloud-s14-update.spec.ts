/**
 * S14 更新云端, in the real Electron shell against a real supervised server and a loopback signed
 * release server (scripts/release-server.mjs `bundlePrograms`). Covers update availability and
 * one-click update, waiting for running tasks vs updating now, automatic updates while idle, and
 * automatic rollback to the pre-update data snapshot when a new version fails to start.
 */
import { expect, test } from '@playwright/test';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import type { ElectronApplication, Page } from 'playwright';
import {
  closeAbuElectron,
  configureLocalMockProvider,
  createElectronDataRoot,
  pressWhenSettled,
  removeElectronDataRoot,
  REPO_ROOT,
  type ElectronDataRoot,
} from '../electronHelpers';
import { startOpenAiMock, type OpenAiMock } from '../openAiMock';
import {
  buildTaskImage,
  chooseRunLocation,
  cloudTaskModel,
  closeSettings,
  eventually,
  openAbu,
  openCloudSettings,
  requireDocker,
  saveEvidence,
  sendMessage,
  type CloudStep,
} from './cloudHelpers';

const PORT = 27889;
const TASK_TIMEOUT = 90_000;
const READY_TIMEOUT = 45_000;
const NEW_VERSION = '99.0.0';
const ENV_IMAGE_VERSION = 'e2e';
const CODE_PATTERN = /[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}/;
const EVIDENCE_ROOT = path.join(REPO_ROOT, '.agent', 'e2e-evidence');
const CURRENT_VERSION = (JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string }).version;
const run = promisify(execFile);
// Under systemd the version switch goes through the root update helper (server/src/update/host.ts),
// which install.sh sets up on a Linux server; the cases that switch versions run where it listens.
const UPDATE_HELPER_SOCKET = '/run/abu-update.sock';
const SWITCH_NEEDS_HELPER = `switching versions under systemd needs the update helper at ${UPDATE_HELPER_SOCKET}, which only a Linux server installed by install.sh has`;

// RFC 8032 Ed25519 test key pair used solely for the loopback test release server.
const RELEASE_JWK = {
  kty: 'OKP',
  crv: 'Ed25519',
  x: '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo',
  d: 'nWGxne_9WmC6hEr0kuwsxERJxWl7MmkZcDusAxyuf2A',
} as const;
const RELEASE_PRIVATE_KEY = createPrivateKey({ format: 'jwk', key: RELEASE_JWK });
const RELEASE_PUBLIC_KEY_B64 = createPublicKey({ format: 'jwk', key: RELEASE_JWK })
  .export({ type: 'spki', format: 'der' })
  .toString('base64');

const SCRIPTS: Record<string, CloudStep[]> = {
  更新期间的任务: [
    { tool: 'run_command', input: { command: 'sleep 25' } },
    { tool: 'write_file', input: { path: 'after-update.md', content: '更新后继续完成\n' } },
    { reply: '更新期间的任务做完了。' },
  ],
  自动更新等待的任务: [
    { tool: 'run_command', input: { command: 'sleep 40' } },
    { reply: '等待的任务做完了。' },
  ],
};

interface ReleaseServer {
  baseUrl: string;
  setPublishedVersion(version: string): void;
  close(): Promise<void>;
}

/** Loopback HTTP release server serving Ed25519-signed `latest.json`, `latest.json.sig` and `.tar.zst` files. */
async function startReleaseServer(initialVersion: string): Promise<ReleaseServer> {
  const arch = process.arch === 'x64' ? 'x64' : 'arm64';
  const payload = Buffer.from('abu-e2e-signed-release-artifact');
  const payloadSha = createHash('sha256').update(payload).digest('hex');
  let publishedVersion = initialVersion;
  let manifestCounter = 0;

  const buildSignedManifest = (version: string) => {
    const files: Record<string, { version: string; size: number; sha256: string }> = {};
    for (const kind of ['server', 'task', 'connector'] as const) {
      const name = `abu-${kind}-${version}-linux-${arch}${kind === 'server' ? '' : '-rootfs'}.tar.zst`;
      files[name] = { version, size: payload.length, sha256: payloadSha };
    }
    manifestCounter += 1;
    const issuedAt = new Date(Date.UTC(2026, 11, 12, 0, 0, manifestCounter)).toISOString();
    const raw = Buffer.from(`${JSON.stringify({
      version,
      imageVersion: ENV_IMAGE_VERSION,
      issuedAt,
      envctlProtocol: 1,
      files,
    }, null, 2)}\n`);
    const signature = sign(null, raw, RELEASE_PRIVATE_KEY);
    return { raw, signature, fileNames: new Set(Object.keys(files)) };
  };

  let current = buildSignedManifest(publishedVersion);
  const server = http.createServer((req, res) => {
    const name = (req.url ?? '/').replace(/^\/+/, '');
    if (name === 'latest.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(current.raw);
      return;
    }
    if (name === 'latest.json.sig') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(current.signature);
      return;
    }
    if (current.fileNames.has(name)) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(payload);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    setPublishedVersion(version: string) {
      publishedVersion = version;
      current = buildSignedManifest(publishedVersion);
    },
    async close() {
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    },
  };
}

/** Builds a release-configured server program directory via `scripts/release-server.mjs`. */
async function buildReleaseProgram(targetDir: string, releaseBaseUrl: string): Promise<void> {
  const modulePath = path.join(REPO_ROOT, 'scripts', 'release-server.mjs');
  const mod = await import(modulePath) as {
    bundlePrograms: (program: string, release: { cn: string; global: string; key: string }) => Promise<void>;
  };
  await mod.bundlePrograms(targetDir, { cn: releaseBaseUrl, global: releaseBaseUrl, key: RELEASE_PUBLIC_KEY_B64 });
  fs.mkdirSync(path.join(targetDir, 'node', 'bin'), { recursive: true });
  fs.mkdirSync(path.join(targetDir, 'resources', 'builtin-skills'), { recursive: true });
  fs.symlinkSync(process.execPath, path.join(targetDir, 'node', 'bin', 'node'));
  // bundlePrograms puts playwright-core into the program's node_modules; the packages a release
  // fetches for the server's own platform (sharp and its natives) come from this checkout.
  const modules = path.join(targetDir, 'node_modules');
  fs.mkdirSync(modules, { recursive: true });
  for (const entry of fs.readdirSync(path.join(REPO_ROOT, 'node_modules'))) {
    if (!fs.existsSync(path.join(modules, entry))) fs.symlinkSync(path.join(REPO_ROOT, 'node_modules', entry), path.join(modules, entry));
  }
  fs.writeFileSync(path.join(targetDir, 'image.env'), `ABU_ENV_IMAGE_VERSION=${ENV_IMAGE_VERSION}\n`);
}

/** Expands the sidebar if an active conversation collapsed it, then opens 「设置 → 云端」. */
async function openCloudSettingsPanel(page: Page): Promise<void> {
  const showSidebar = page.getByRole('button', { name: '显示侧栏', exact: true });
  if (await showSidebar.isVisible()) await showSidebar.click();
  await openCloudSettings(page);
}

/** Stages a pre-update snapshot, pending marker, and `previous`/`current` symlinks matching the server update layout. */
function stagePendingUpdate(installDir: string, dataDir: string, fromVersion: string, toVersion: string): void {
  const updateDir = path.join(dataDir, 'update');
  const snapshotDir = path.join(updateDir, `snapshot-${fromVersion}`);
  fs.rmSync(snapshotDir, { recursive: true, force: true });
  fs.mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(dataDir, 'abu.db'));
  try {
    db.prepare('VACUUM INTO ?').run(path.join(snapshotDir, 'abu.db'));
  } finally {
    db.close();
  }
  const masterKey = path.join(dataDir, 'secrets', 'master.key');
  if (fs.existsSync(masterKey)) fs.copyFileSync(masterKey, path.join(snapshotDir, 'master.key'));
  const marker = JSON.stringify({ from: fromVersion, to: toVersion });
  fs.writeFileSync(path.join(snapshotDir, 'release.json'), marker, { mode: 0o600 });
  fs.writeFileSync(path.join(updateDir, 'pending'), marker, { mode: 0o600 });

  const stageDir = fs.mkdtempSync(path.join(installDir, '.activate-'));
  try {
    fs.symlinkSync(path.join('versions', fromVersion), path.join(stageDir, 'previous'));
    fs.renameSync(path.join(stageDir, 'previous'), path.join(installDir, 'previous'));
    fs.symlinkSync(path.join('versions', toVersion), path.join(stageDir, 'current'));
    fs.renameSync(path.join(stageDir, 'current'), path.join(installDir, 'current'));
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

class SupervisedCloudServer {
  readonly installDir: string;
  readonly dataDir: string;
  readonly adminSocket: string;
  readonly logFile: string;
  readonly currentDir: string;
  readonly supervisorProgram: string;
  readonly adminGroup = execFileSync('id', ['-gn'], { encoding: 'utf8' }).trim();
  private proc: ChildProcess | undefined;

  constructor(
    readonly root: string,
    readonly port: number,
    readonly systemdMode: boolean,
  ) {
    this.installDir = path.join(root, 'opt');
    this.dataDir = path.join(root, 'srv');
    this.adminSocket = path.join(root, 'a', 'admin.sock');
    this.currentDir = path.join(this.installDir, 'versions', CURRENT_VERSION);
    this.supervisorProgram = path.join(this.currentDir, 'supervisor', 'abu-supervisor.mjs');
    fs.mkdirSync(EVIDENCE_ROOT, { recursive: true });
    this.logFile = path.join(EVIDENCE_ROOT, `server-s14-${path.basename(root)}.log`);
  }

  private env(): NodeJS.ProcessEnv {
    return {
      ...process.env,
      ABU_INSTALL_DIR: this.installDir,
      ABU_DATA_DIR: this.dataDir,
      ABU_ADMIN_SOCKET: this.adminSocket,
      // The installer's `abu` group does not exist on this computer; the supervisor passes the
      // daemon this group of the current user instead.
      ABU_ADMIN_GROUP: this.adminGroup,
      ABU_PORT: String(this.port),
      ABU_ENV_IMAGE_VERSION: ENV_IMAGE_VERSION,
      ABU_TASK_RUNTIME: 'runc',
      ABU_HOST_DATA_DIR: this.dataDir,
      ABU_SUPERVISOR_SYSTEMD: this.systemdMode ? '1' : '0',
    };
  }

  async install(releaseBaseUrl: string): Promise<void> {
    fs.mkdirSync(this.dataDir, { recursive: true });
    await buildReleaseProgram(this.currentDir, releaseBaseUrl);
    fs.symlinkSync(`versions/${CURRENT_VERSION}`, path.join(this.installDir, 'current'));
  }

  abu(...args: string[]): string {
    return execFileSync(process.execPath, [path.join(this.currentDir, 'bin', 'abu-server.mjs'), ...args], {
      cwd: REPO_ROOT,
      env: this.env(),
      encoding: 'utf8',
    });
  }

  async start(): Promise<void> {
    if (this.proc) throw new Error('The supervised cloud server is already running');
    const log = fs.openSync(this.logFile, 'a');
    const proc = spawn(process.execPath, [this.supervisorProgram], {
      cwd: REPO_ROOT,
      env: this.env(),
      stdio: ['ignore', log, log],
    });
    fs.closeSync(log);
    this.proc = proc;
    const exited = once(proc, 'exit').then(([code]) => {
      throw new Error(`The supervised server exited with ${String(code)} while starting; see ${this.logFile}`);
    });
    const ready = run(process.execPath, [path.join(this.currentDir, 'bin', 'abu-server.mjs'), 'status', '--wait'], {
      cwd: REPO_ROOT,
      env: this.env(),
    });
    await Promise.race([ready, exited]);
    exited.catch(() => {});
  }

  async stop(): Promise<void> {
    const proc = this.proc;
    this.proc = undefined;
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      const exited = once(proc, 'exit');
      proc.kill('SIGTERM');
      await exited;
    }
    const listing = execFileSync('docker', [
      'container', 'ls', '-a', '--no-trunc', '--filter', 'label=org.abu.environment', '--format', '{{.ID}} {{.Label "org.abu.binding"}}',
    ], { encoding: 'utf8' });
    for (const line of listing.split('\n').filter(Boolean)) {
      const separator = line.indexOf(' ');
      const binding = JSON.parse(line.slice(separator + 1)) as string[];
      if (binding.some((arg) => arg.includes(`src=${this.dataDir}${path.sep}`))) {
        execFileSync('docker', ['container', 'rm', '--force', line.slice(0, separator)], { stdio: 'ignore' });
      }
    }
  }

  currentCode(): string {
    const match = CODE_PATTERN.exec(this.abu('pair', '--print-current'));
    if (!match) throw new Error('The server shows no pairing code');
    return match[0];
  }

  status(): { version: string; connectedDevices: number } {
    return JSON.parse(this.abu('status')) as { version: string; connectedDevices: number };
  }

  query<T>(sql: string, ...params: (string | number | null)[]): T[] {
    const db = new DatabaseSync(path.join(this.dataDir, 'abu.db'), { readOnly: true });
    try {
      return db.prepare(sql).all(...params) as T[];
    } finally {
      db.close();
    }
  }
}

async function pairSupervised(page: Page, server: SupervisedCloudServer): Promise<void> {
  await openCloudSettings(page);
  await page.getByRole('button', { name: '连接服务器' }).click();
  const dialog = page.getByTestId('cloud-connect-page');
  await expect(dialog.getByRole('switch', { name: '使用自己的地址' })).toBeChecked();
  await dialog.getByLabel('地址', { exact: true }).fill(`127.0.0.1:${server.port}`);
  await dialog.getByLabel('配对码', { exact: true }).fill(server.currentCode());
  await dialog.getByRole('button', { name: '连接' }).click();
  await expect(dialog.getByRole('heading', { name: '要带到云端的东西' })).toBeVisible({ timeout: READY_TIMEOUT });
  await pressWhenSettled(dialog.getByRole('button', { name: '带到云端' }));
  await pressWhenSettled(dialog.getByRole('button', { name: '完成' }));
  await expect(dialog).toBeHidden();
  await closeSettings(page);
}

async function waitForTaskFinished(target: SupervisedCloudServer, title: string, timeout = TASK_TIMEOUT): Promise<void> {
  await eventually(() => target.query<{ state: string }>(
    `SELECT r.state FROM runs r JOIN conversations c ON c.id = r.conversation_id
     WHERE c.location = 'cloud' AND c.title LIKE ? ORDER BY r.rowid DESC LIMIT 1`, `${title}%`,
  )[0]?.state === 'finished', `the cloud task 「${title}」 finishes on the server`, timeout);
}

let app: ElectronApplication | undefined;
let dataRoot: ElectronDataRoot | undefined;
let server: SupervisedCloudServer | undefined;
let releaseServer: ReleaseServer | undefined;
let mock: OpenAiMock | undefined;

async function prepare({
  initialVersion = NEW_VERSION,
  systemdMode = true,
  withModel = false,
}: {
  initialVersion?: string;
  systemdMode?: boolean;
  withModel?: boolean;
} = {}): Promise<Page> {
  dataRoot = createElectronDataRoot();
  releaseServer = await startReleaseServer(initialVersion);
  if (withModel) mock = await startOpenAiMock(cloudTaskModel(SCRIPTS));
  server = new SupervisedCloudServer(dataRoot.rootDir, PORT, systemdMode);
  await server.install(releaseServer.baseUrl);
  await server.start();
  const opened = await openAbu(dataRoot);
  app = opened.app;
  const page = opened.page;
  if (mock) await configureLocalMockProvider(page, mock.baseUrl, { supportsTools: true, permissionMode: 'autonomous' });
  await pairSupervised(page, server);
  return page;
}

test.describe('S14 更新云端', () => {
  test.describe.configure({ timeout: 240_000 });

  test.beforeAll(() => {
    requireDocker();
    buildTaskImage();
  });

  test.afterEach(async () => {
    if (app) await closeAbuElectron(app);
    app = undefined;
    await server?.stop();
    server = undefined;
    await releaseServer?.close();
    releaseServer = undefined;
    await mock?.close();
    mock = undefined;
    if (dataRoot) removeElectronDataRoot(dataRoot);
    dataRoot = undefined;
  });

  test('S14 Given a newer version of Abu is available on the server, Then 「云端有新版本」 shows on this computer and clicking 「更新云端」 updates the server', async () => {
    test.skip(!fs.existsSync(UPDATE_HELPER_SOCKET), SWITCH_NEEDS_HELPER);
    const page = await prepare({ initialVersion: NEW_VERSION, systemdMode: true });
    await openCloudSettingsPanel(page);
    await expect(page.getByText('云端有新版本', { exact: true })).toBeVisible({ timeout: TASK_TIMEOUT });
    const startButton = page.getByRole('button', { name: '更新云端', exact: true });
    await expect(startButton).toBeVisible();
    await saveEvidence(page, 's14-update-available');

    await startButton.click();
    await eventually(
      () => fs.existsSync(path.join(server!.dataDir, 'update', `snapshot-${CURRENT_VERSION}`, 'abu.db')),
      'the server saves a pre-update data snapshot',
      TASK_TIMEOUT,
    );
    await eventually(
      () => server!.status().version === NEW_VERSION,
      'the server activates and starts the new version',
      TASK_TIMEOUT,
    );
  });

  test('S14 Given a task is running when 「更新云端」 is clicked, Then 「等任务做完后更新」 shows and 「现在更新」 pauses the task and resumes it after the update', async () => {
    test.skip(!fs.existsSync(UPDATE_HELPER_SOCKET), SWITCH_NEEDS_HELPER);
    const page = await prepare({ initialVersion: NEW_VERSION, systemdMode: true, withModel: true });
    await chooseRunLocation(page, '云端');
    await sendMessage(page, '更新期间的任务');
    await eventually(
      () => server!.query<{ state: string }>("SELECT state FROM runs WHERE state = 'running'").length === 1,
      'the task is running on the server',
      TASK_TIMEOUT,
    );

    await openCloudSettingsPanel(page);
    await expect(page.getByText('云端有新版本', { exact: true })).toBeVisible({ timeout: TASK_TIMEOUT });
    await page.getByRole('button', { name: '更新云端', exact: true }).click();
    await expect(page.getByText('等任务做完后更新', { exact: true })).toBeVisible({ timeout: TASK_TIMEOUT });
    const nowButton = page.getByRole('button', { name: '现在更新', exact: true });
    await expect(nowButton).toBeVisible();
    await saveEvidence(page, 's14-waiting-for-tasks');

    // While waiting for tasks, the running task is still running uninterrupted.
    expect(server!.query<{ state: string }>("SELECT state FROM runs WHERE state = 'running'")).toHaveLength(1);

    await nowButton.click();
    await eventually(
      () => server!.status().version === NEW_VERSION,
      'the server installs the new version after pausing the task at a step boundary',
      TASK_TIMEOUT,
    );
    await waitForTaskFinished(server!, '更新期间的任务', TASK_TIMEOUT);
  });

  test('S14 Given 「自动更新云端」 is off by default and then turned on in 设置 → 云端, Then a new version installs automatically only when no task is running', async () => {
    const page = await prepare({ initialVersion: CURRENT_VERSION, systemdMode: true, withModel: true });
    await openCloudSettings(page);
    const autoSwitch = page.getByRole('switch', { name: '自动更新云端' });
    await expect(autoSwitch).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(autoSwitch).not.toBeChecked();
    await autoSwitch.click();
    await expect(autoSwitch).toBeChecked();
    await eventually(
      () => server!.query<{ value: string }>("SELECT value FROM settings WHERE key = 'autoUpdate'")[0]?.value === 'true',
      'autoUpdate is persisted on the server',
    );
    await closeSettings(page);

    // Start a running task, then publish a newer version on the release server.
    await chooseRunLocation(page, '云端');
    await sendMessage(page, '自动更新等待的任务');
    await eventually(
      () => server!.query<{ state: string }>("SELECT state FROM runs WHERE state = 'running'").length === 1,
      'the task is running before the new release is published',
      TASK_TIMEOUT,
    );
    releaseServer!.setPublishedVersion(NEW_VERSION);

    // Wait for the server's update poll to notice the new release while the task is still running.
    await eventually(
      () => server!.query<{ state: string; to_version: string }>('SELECT state, to_version FROM updates ORDER BY rowid DESC LIMIT 1')[0]?.to_version === NEW_VERSION,
      'the server discovers the new release',
      TASK_TIMEOUT,
    );
    const duringRun = server!.query<{ state: string }>('SELECT state FROM updates ORDER BY rowid DESC LIMIT 1')[0];
    expect(duringRun.state).toBe('available');
    expect(fs.existsSync(path.join(server!.dataDir, 'update', `snapshot-${CURRENT_VERSION}`))).toBe(false);

    // Once the running task finishes, automatic update proceeds without user intervention. This
    // computer has no update helper, so the switch fails and the server restores the pre-update
    // snapshot at once; the update's records stay in the restored database.
    await waitForTaskFinished(server!, '自动更新等待的任务', TASK_TIMEOUT);
    await eventually(
      () => server!.query<{ state: string }>('SELECT state FROM updates ORDER BY rowid DESC LIMIT 1')[0]?.state === 'rolledBack',
      'automatic update starts once no task is running and ends restored from its snapshot',
      TASK_TIMEOUT,
    );
    const steps = server!.query<{ state: string; started_at: number }>(
      'SELECT state, started_at FROM updates WHERE to_version = ? ORDER BY rowid', NEW_VERSION,
    );
    expect(steps.map((step) => step.state)).toEqual(['available', 'downloading', 'installing', 'rolledBack']);
    const [ended] = server!.query<{ ended_at: number }>(
      `SELECT r.ended_at FROM runs r JOIN conversations c ON c.id = r.conversation_id
       WHERE c.title LIKE ? ORDER BY r.rowid DESC LIMIT 1`, '自动更新等待的任务%',
    );
    expect(steps[1].started_at).toBeGreaterThanOrEqual(ended.ended_at);
    // Only the restore of `snapshot-<from>/abu.db` writes the rollback record, into the copy it restores.
    const [rollback] = server!.query<{ value: string }>("SELECT value FROM settings WHERE key = 'lastRollback'");
    expect(JSON.parse(rollback.value)).toMatchObject({ fromVersion: CURRENT_VERSION, toVersion: NEW_VERSION });
  });

  test('S14 Given a data snapshot is saved before updating, When the new version fails to start, Then the server automatically restores the previous version and reminds this computer', async () => {
    const page = await prepare({ initialVersion: CURRENT_VERSION, systemdMode: false });

    // Create a cloud folder before the update so we can prove pre-update data survives rollback.
    await openCloudSettings(page);
    await page.getByTestId('cloud-folders-panel').getByRole('button', { name: '新建云端文件夹' }).click();
    const dialog = page.getByRole('dialog', { name: '新建云端文件夹' });
    await dialog.getByLabel('文件夹名称').fill('更新前的资料');
    await dialog.getByRole('button', { name: '创建', exact: true }).click();
    await expect(dialog).toBeHidden();
    await closeSettings(page);

    const [epochBefore] = server!.query<{ value: string }>("SELECT value FROM settings WHERE key = 'dataEpoch'");

    // Stage a failing new version under `install/versions/99.0.0`, save a pre-update snapshot and
    // pending marker, switch `current` to it, and restart the real supervisor.
    await server!.stop();
    const brokenDir = path.join(server!.installDir, 'versions', NEW_VERSION);
    fs.mkdirSync(path.join(brokenDir, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(brokenDir, 'node', 'bin'), { recursive: true });
    fs.mkdirSync(path.join(brokenDir, 'resources', 'builtin-skills'), { recursive: true });
    fs.symlinkSync(process.execPath, path.join(brokenDir, 'node', 'bin', 'node'));
    fs.writeFileSync(path.join(brokenDir, 'image.env'), `ABU_ENV_IMAGE_VERSION=${ENV_IMAGE_VERSION}\n`);
    fs.writeFileSync(path.join(brokenDir, 'bin', 'abu-server.mjs'), 'process.exitCode = 2;\n');
    stagePendingUpdate(server!.installDir, server!.dataDir, CURRENT_VERSION, NEW_VERSION);

    // Starting the supervisor tries 99.0.0, observes exit code 2 before health report, restores
    // `current` to CURRENT_VERSION, restores the snapshot with a new `dataEpoch`, and starts it.
    await server!.start();
    expect(fs.realpathSync(path.join(server!.installDir, 'current'))).toBe(fs.realpathSync(server!.currentDir));
    expect(fs.existsSync(path.join(server!.dataDir, 'update', 'pending'))).toBe(false);
    expect(server!.query<{ name: string }>('SELECT name FROM cloud_folders WHERE deleted_at IS NULL')).toEqual([{ name: '更新前的资料' }]);
    const [epochAfter] = server!.query<{ value: string }>("SELECT value FROM settings WHERE key = 'dataEpoch'");
    expect(epochAfter.value).not.toBe(epochBefore.value);

    // Settings → Cloud shows the rollback notice on reconnect.
    await openCloudSettings(page);
    await expect(page.getByText('新版本启动失败，已恢复上一个版本', { exact: true })).toBeVisible({ timeout: TASK_TIMEOUT });
    await saveEvidence(page, 's14-rolled-back');

    // PRD S14: the user is also reminded on this computer without having to open Settings.
    await expect(page.getByRole('region', { name: '通知' }).getByText(/新版本启动失败，已恢复上一个版本/)).toBeVisible({ timeout: 10_000 });
  });
});
