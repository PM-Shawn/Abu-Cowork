/**
 * S15 备份和恢复, in the real Electron shell against real servers
 * (tests/e2e/cloud/cloudHelpers.ts). Covers manual backup content and encryption, first-time
 * backup password and password rotation, automatic daily backup retention (7 auto backups),
 * syncing the latest auto copy to this computer, rejecting wrong passwords and corrupted archives,
 * restoring with an undo point and undoing a restore, and restoring onto a new server.
 */
import { expect, test } from '@playwright/test';
import { Decrypter } from 'age-encryption';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { Parser as TarParser, type ReadEntry } from 'tar';
import type { ElectronApplication, Locator, Page } from 'playwright';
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
  answerOpenDialog,
  buildCloudServer,
  buildTaskImage,
  chooseComposerFolder,
  chooseRunLocation,
  cloudTaskModel,
  closeSettings,
  desktopLibraryDir,
  eventually,
  makeFolder,
  openAbu,
  openCloudSettings,
  requireDocker,
  saveEvidence,
  sendMessage,
  writeLibraryFile,
  type CloudStep,
} from './cloudHelpers';

const PORT_ONE = 27890;
const PORT_TWO = 27891;
const TASK_TIMEOUT = 90_000;
const READY_TIMEOUT = 45_000;
const ENV_IMAGE_VERSION = 'e2e';
const SERVER_PROGRAM = path.join(REPO_ROOT, 'server', 'dist', 'abu.mjs');
const EVIDENCE_ROOT = path.join(REPO_ROOT, '.agent', 'e2e-evidence');
const CODE_PATTERN = /[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}/;
const PASSWORD_ONE = 'backup-passphrase-one-2026';
const PASSWORD_TWO = 'backup-passphrase-two-2026';
const run = promisify(execFile);

const SCRIPTS: Record<string, CloudStep[]> = {
  生成备份测试内容: [
    { tool: 'write_file', input: { path: 'result.md', content: '备份里的任务结果\n' } },
    { reply: '备份测试任务完成了。' },
  ],
  整理报销单: [{ reply: '报销单整理好了。' }],
  再核对一次金额: [{ reply: '金额核对好了。' }],
};

/** Stubs the Electron main process save dialog so 「立即备份」 writes to `filePath`. */
async function answerSaveDialog(app: ElectronApplication, filePath: string): Promise<void> {
  await app.evaluate(({ dialog }, target) => {
    dialog.showSaveDialog = (async () => ({ canceled: false, filePath: target })) as typeof dialog.showSaveDialog;
  }, filePath);
}

/**
 * A real cloud server that restarts when the daemon exits with status 1 after `backup.restore` or
 * `backup.undoRestore`, matching systemd `Restart=on-failure`.
 */
class RestartableCloudServer {
  readonly dataDir: string;
  readonly adminSocket: string;
  readonly resourceDir: string;
  readonly logFile: string;
  private daemon: ChildProcess | undefined;
  private stopping = false;
  private restarts = 0;
  private timeZone: string | undefined;

  constructor(readonly root: string, readonly port: number, timeZone?: string) {
    this.dataDir = path.join(root, 'srv');
    this.adminSocket = path.join(root, 'a', 'admin.sock');
    this.resourceDir = path.join(root, 'srv-resources');
    this.timeZone = timeZone;
    fs.mkdirSync(EVIDENCE_ROOT, { recursive: true });
    this.logFile = path.join(EVIDENCE_ROOT, `server-s15-${path.basename(root)}.log`);
  }

  get restartCount(): number {
    return this.restarts;
  }

  setTimeZone(timeZone: string | undefined): void {
    this.timeZone = timeZone;
  }

  private env(): NodeJS.ProcessEnv {
    return {
      ...process.env,
      ...(this.timeZone ? { TZ: this.timeZone } : {}),
      ABU_DATA_DIR: this.dataDir,
      ABU_ADMIN_SOCKET: this.adminSocket,
      ABU_PORT: String(this.port),
      ABU_ENV_IMAGE_VERSION: ENV_IMAGE_VERSION,
      ABU_RESOURCE_DIR: this.resourceDir,
      ABU_TASK_RUNTIME: 'runc',
      ABU_HOST_DATA_DIR: this.dataDir,
    };
  }

  abu(...args: string[]): string {
    return execFileSync(process.execPath, [SERVER_PROGRAM, ...args], { cwd: REPO_ROOT, env: this.env(), encoding: 'utf8' });
  }

  private spawnDaemon(): ChildProcess {
    const log = fs.openSync(this.logFile, 'a');
    const group = execFileSync('id', ['-gn'], { encoding: 'utf8' }).trim();
    const daemon = spawn(process.execPath, [SERVER_PROGRAM, 'daemon', '--admin-group', group], {
      cwd: REPO_ROOT,
      env: this.env(),
      stdio: ['ignore', log, log],
    });
    fs.closeSync(log);
    daemon.on('exit', (code) => {
      if (this.daemon === daemon) this.daemon = undefined;
      if (!this.stopping && code === 1) {
        this.restarts += 1;
        this.daemon = this.spawnDaemon();
      }
    });
    return daemon;
  }

  async start(): Promise<void> {
    if (this.daemon) throw new Error('The cloud server is already running');
    this.stopping = false;
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(path.join(this.resourceDir, 'builtin-skills'), { recursive: true });
    const daemon = this.spawnDaemon();
    this.daemon = daemon;
    const exited = once(daemon, 'exit').then(([code]) => {
      throw new Error(`The cloud server exited with ${String(code)} while starting; see ${this.logFile}`);
    });
    const ready = run(process.execPath, [SERVER_PROGRAM, 'status', '--wait'], { cwd: REPO_ROOT, env: this.env() });
    await Promise.race([ready, exited]);
    exited.catch(() => {});
  }

  async waitReady(): Promise<void> {
    await run(process.execPath, [SERVER_PROGRAM, 'status', '--wait'], { cwd: REPO_ROOT, env: this.env() });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const daemon = this.daemon;
    this.daemon = undefined;
    if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
      const exited = once(daemon, 'exit');
      daemon.kill('SIGTERM');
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

  newCode(): string {
    const match = CODE_PATTERN.exec(this.abu('pair'));
    if (!match) throw new Error('abu pair printed no pairing code');
    return match[0];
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

interface Desktop {
  app: ElectronApplication | undefined;
  page: Page;
  dataRoot: ElectronDataRoot;
}

const desktops: Desktop[] = [];
const servers: RestartableCloudServer[] = [];
const serverRoots: ElectronDataRoot[] = [];
let mock: OpenAiMock | undefined;

/** Chooses a POSIX TZ string whose current wall-clock hour is inside (`>= 3`) or before (`01`) the 03:00 auto-backup window. */
function autoBackupWindowTz(mode: 'open' | 'closed'): string {
  const db = new DatabaseSync(':memory:');
  try {
    const { hour } = db.prepare("SELECT CAST(strftime('%H', 'now') AS INTEGER) AS hour").get() as { hour: number };
    if (mode === 'open') return hour < 3 ? 'Etc/GMT-8' : 'UTC';
    const rawOffset = 1 - hour;
    const offset = rawOffset < -12 ? rawOffset + 24 : rawOffset;
    if (offset === 0) return 'UTC';
    return offset > 0 ? `Etc/GMT-${offset}` : `Etc/GMT+${-offset}`;
  } finally {
    db.close();
  }
}

async function startServer(port: number, timeZone?: string): Promise<RestartableCloudServer> {
  const root = createElectronDataRoot();
  serverRoots.push(root);
  const srv = new RestartableCloudServer(root.rootDir, port, timeZone);
  servers.push(srv);
  await srv.start();
  return srv;
}

/** Expands the sidebar if an active conversation collapsed it, then opens 「设置 → 云端」. */
async function openCloudSettingsPanel(page: Page): Promise<void> {
  const showSidebar = page.getByRole('button', { name: '显示侧栏', exact: true });
  if (await showSidebar.isVisible()) await showSidebar.click();
  await openCloudSettings(page);
}

async function pairDesktop(srv: RestartableCloudServer, opts: {
  code?: string;
  withModel?: boolean;
  seedLibrary?: (libDir: string) => void;
} = {}): Promise<Desktop> {
  const dataRoot = createElectronDataRoot();
  if (opts.seedLibrary) opts.seedLibrary(desktopLibraryDir(dataRoot));
  const { app, page } = await openAbu(dataRoot);
  const desktop = { app, page, dataRoot };
  desktops.push(desktop);
  if (opts.withModel && mock) {
    await configureLocalMockProvider(page, mock.baseUrl, { supportsTools: true, permissionMode: 'autonomous' });
  }
  await pairToServer(page, srv, opts.code ?? srv.newCode());
  return desktop;
}

async function pairToServer(page: Page, srv: RestartableCloudServer, code: string): Promise<void> {
  await openCloudSettings(page);
  await page.getByRole('button', { name: '连接服务器' }).click();
  const dialog = page.getByTestId('cloud-connect-page');
  await expect(dialog.getByRole('switch', { name: '使用自己的地址' })).toBeChecked();
  await dialog.getByLabel('地址', { exact: true }).fill(`127.0.0.1:${srv.port}`);
  await dialog.getByLabel('配对码', { exact: true }).fill(code);
  await dialog.getByRole('button', { name: '连接' }).click();
  await expect(dialog.getByRole('heading', { name: '要带到云端的东西' })).toBeVisible({ timeout: READY_TIMEOUT });
  await pressWhenSettled(dialog.getByRole('button', { name: '带到云端' }));
  await pressWhenSettled(dialog.getByRole('button', { name: '完成' }));
  await expect(dialog).toBeHidden();
  await closeSettings(page);
}

function backupSection(page: Page): Locator {
  return page.getByTestId('cloud-settings').locator('section').filter({
    has: page.getByRole('heading', { name: '备份', exact: true }),
  });
}

async function createCloudFolder(page: Page, name: string, files: string[] = [], app?: ElectronApplication): Promise<void> {
  await openCloudSettings(page);
  await page.getByTestId('cloud-folders-panel').getByRole('button', { name: '新建云端文件夹' }).click();
  const dialog = page.getByRole('dialog', { name: '新建云端文件夹' });
  await dialog.getByLabel('文件夹名称').fill(name);
  await dialog.getByRole('button', { name: '创建', exact: true }).click();
  await expect(dialog).toBeHidden();
  if (files.length > 0 && app) {
    await answerOpenDialog(app, files);
    await page.getByTestId('cloud-folder-files-panel').getByRole('button', { name: '上传文件' }).click();
    for (const file of files) {
      await expect(page.getByTestId('cloud-folder-files-panel').getByText(path.basename(file), { exact: true })).toBeVisible({ timeout: TASK_TIMEOUT });
    }
  }
  await closeSettings(page);
}

async function waitForTaskFinished(srv: RestartableCloudServer, title: string): Promise<void> {
  await eventually(() => srv.query<{ state: string }>(
    `SELECT r.state FROM runs r JOIN conversations c ON c.id = r.conversation_id
     WHERE c.location = 'cloud' AND c.title LIKE ? ORDER BY r.rowid DESC LIMIT 1`, `${title}%`,
  )[0]?.state === 'finished', `the cloud task 「${title}」 finishes on the server`, TASK_TIMEOUT);
}

/** Creates a real backup on the running server through `abu backup create`. */
function createBackupOnServer(srv: RestartableCloudServer): { id: string; path: string } {
  return JSON.parse(srv.abu('backup', 'create')) as { id: string; path: string };
}

/** Waits for the copy of an automatic backup in `folder`; a failure says what the server offered and what this computer did. */
async function waitForAutoCopy(srv: RestartableCloudServer, page: Page, folder: string, message: string, isDone: (copies: string[]) => boolean) {
  const copies = () => fs.readdirSync(folder).filter((name) => name.endsWith('.abubackup'));
  await eventually(() => isDone(copies()), message, TASK_TIMEOUT).catch(async (error: unknown) => {
    const state = {
      copies: copies(),
      offered: srv.query('SELECT id, kind, sequence, created_at FROM backups'),
      ...await page.evaluate(async () => ({
        records: Object.fromEntries(Object.entries(localStorage).filter(([key]) => key.startsWith('abu-backup'))),
        locks: await navigator.locks.query(),
      })),
      errors: (await page.pageErrors()).map(String),
      console: (await page.consoleMessages()).map((entry) => `${entry.type()}: ${entry.text()}`).slice(-40),
    };
    throw new Error(`${message}: ${JSON.stringify(state, null, 1)}`, { cause: error });
  });
}

/** Moves staged backups into `backups/auto/` with fixed timestamps while the server is stopped. */
function promoteBackupsToAuto(
  srv: RestartableCloudServer,
  entries: { id: string; sourcePath: string; createdAtMs: number }[],
  { resetAutoAttemptDay = false, clearExistingAuto = false } = {},
): void {
  const autoDir = path.join(srv.dataDir, 'backups', 'auto');
  fs.mkdirSync(autoDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(srv.dataDir, 'abu.db'));
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (clearExistingAuto) {
        const existing = db.prepare("SELECT path FROM backups WHERE kind = 'auto'").all() as { path: string }[];
        for (const row of existing) fs.rmSync(row.path, { force: true });
        db.prepare("DELETE FROM backups WHERE kind = 'auto'").run();
      }
      for (const entry of entries) {
        const destPath = path.join(autoDir, `${entry.id}.abubackup`);
        fs.renameSync(entry.sourcePath, destPath);
        db.prepare("UPDATE backups SET kind = 'auto', path = ?, created_at = ? WHERE id = ?")
          .run(destPath, entry.createdAtMs, entry.id);
      }
      if (resetAutoAttemptDay) {
        db.prepare("DELETE FROM settings WHERE key = 'backupAutoAttemptDay'").run();
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }
}

async function parseTarBuffer(bytes: Buffer, onEntry: (entry: ReadEntry, content: Buffer) => void): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const parser = new TarParser({
      strict: true,
      onReadEntry(entry) {
        const chunks: Buffer[] = [];
        entry.on('data', (chunk: Buffer) => chunks.push(chunk));
        entry.on('end', () => {
          try {
            onEntry(entry, Buffer.concat(chunks));
          } catch (error) {
            parser.emit('error', error);
          }
        });
        entry.resume();
      },
    });
    parser.on('error', reject);
    parser.on('end', resolve);
    parser.end(bytes);
  });
}

/** Verifies `.abubackup` outer layout, unlocks and decrypts `payload.age`, unpacks it, and validates `manifest.json`. */
async function readArchiveLayoutAndVerify(archivePath: string, password: string, unpackDir: string): Promise<{
  outerEntries: string[];
  payloadEntries: string[];
}> {
  const outerEntries: string[] = [];
  let formatBytes: Buffer | undefined;
  let identityBytes: Buffer | undefined;
  let payloadBytes: Buffer | undefined;
  await parseTarBuffer(fs.readFileSync(archivePath), (entry, content) => {
    outerEntries.push(entry.path);
    if (entry.path === 'format.json') formatBytes = content;
    else if (entry.path === 'identity.age') identityBytes = content;
    else if (entry.path === 'payload.age') payloadBytes = content;
  });
  if (!formatBytes || !identityBytes || !payloadBytes) throw new Error('Incomplete backup archive');

  const format = JSON.parse(formatBytes.toString('utf8')) as { version: number; backupId: string; entryCount: number };
  expect(format.version).toBe(2);

  const identityDecrypter = new Decrypter();
  identityDecrypter.addPassphrase(password);
  const identity = await identityDecrypter.decrypt(identityBytes, 'text');

  const payloadDecrypter = new Decrypter();
  payloadDecrypter.addIdentity(identity);
  const payloadGz = await payloadDecrypter.decrypt(payloadBytes);
  const payloadTar = gunzipSync(payloadGz);

  fs.mkdirSync(unpackDir, { recursive: true, mode: 0o700 });
  const extracted: { path: string; type: string; size: number; sha256: string; link?: string }[] = [];
  let manifest: {
    backupId?: string;
    members: { path: string; type: string; size: number; sha256: string; link?: string }[];
  } | undefined;
  let entryCount = 0;

  await parseTarBuffer(payloadTar, (entry, content) => {
    if (manifest) throw new Error('Backup manifest must be last');
    entryCount += 1;
    if (entry.path === 'manifest.json') {
      manifest = JSON.parse(content.toString('utf8')) as typeof manifest;
      return;
    }
    const relPath = entry.path.replace(/\/$/, '');
    const target = path.join(unpackDir, relPath);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    if (entry.type === 'Directory') {
      fs.mkdirSync(target, { recursive: true, mode: 0o700 });
      extracted.push({ path: relPath, type: 'Directory', size: 0, sha256: createHash('sha256').update('').digest('hex') });
    } else if (entry.type === 'SymbolicLink') {
      const link = entry.linkpath ?? '';
      extracted.push({ path: relPath, type: 'SymbolicLink', size: 0, sha256: createHash('sha256').update(link).digest('hex'), link });
    } else if (entry.type === 'File') {
      fs.writeFileSync(target, content, { mode: 0o600 });
      extracted.push({
        path: relPath,
        type: 'File',
        size: content.length,
        sha256: createHash('sha256').update(content).digest('hex'),
      });
    } else {
      throw new Error(`Unsupported backup member type: ${entry.type}`);
    }
  });

  if (!manifest) throw new Error('Missing backup manifest.json');
  expect(manifest.backupId).toBe(format.backupId);
  expect(entryCount).toBe(format.entryCount);
  expect(manifest.members.length).toBe(extracted.length);
  for (const [index, member] of extracted.entries()) {
    const expected = manifest.members[index];
    expect(expected.path).toBe(member.path);
    expect(expected.type).toBe(member.type);
    expect(expected.size).toBe(member.size);
    expect(expected.sha256).toBe(member.sha256);
    expect(expected.link).toBe(member.link);
  }
  expect(fs.existsSync(path.join(unpackDir, 'abu.db'))).toBe(true);
  expect(fs.statSync(path.join(unpackDir, 'secrets', 'master.key')).size).toBe(32);

  return { outerEntries, payloadEntries: manifest.members.map((entry) => entry.path) };
}

/** Takes a manual backup via 「设置 → 云端 → 备份 → 立即备份」, setting the password on first use. */
async function takeManualBackup(
  app: ElectronApplication,
  page: Page,
  destination: string,
  firstPassword?: string,
): Promise<void> {
  await answerSaveDialog(app, destination);
  await backupSection(page).getByRole('button', { name: '立即备份', exact: true }).click();
  if (firstPassword) {
    const dialog = page.getByRole('dialog', { name: '备份密码' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAccessibleDescription(/恢复时需要这个密码，阿布无法帮你找回/);
    await dialog.getByLabel('备份密码', { exact: true }).fill(firstPassword);
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await expect(dialog).toBeHidden();
  }
  await eventually(() => fs.existsSync(destination) && fs.statSync(destination).size > 0, `backup written to ${destination}`, TASK_TIMEOUT);
}

/** Restores `archivePath` with `password` via 「设置 → 云端 → 备份 → 从备份恢复」. */
async function triggerRestore(app: ElectronApplication, page: Page, archivePath: string, password: string): Promise<void> {
  await answerOpenDialog(app, [archivePath]);
  await backupSection(page).getByRole('button', { name: '从备份恢复', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '备份密码' });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('备份密码', { exact: true }).fill(password);
  await dialog.getByRole('button', { name: '从备份恢复', exact: true }).click();
  await expect(dialog).toBeHidden();
}

/** Opens 「…（这台电脑上的副本）」 from the sidebar, and gives its rows. */
async function openSavedCopy(page: Page): Promise<Locator> {
  const showSidebar = page.getByRole('button', { name: '显示侧栏', exact: true });
  if (await showSidebar.isVisible()) await showSidebar.click();
  const rows = page.locator('[data-conversation-row]').filter({ hasText: '（这台电脑上的副本）' });
  await expect(rows.first()).toBeVisible({ timeout: TASK_TIMEOUT });
  await expect(rows.first().getByText('副本', { exact: true })).toBeVisible();
  await rows.first().click();
  return rows;
}

test.describe('S15 备份和恢复', () => {
  test.describe.configure({ timeout: 240_000 });

  test.beforeAll(() => {
    requireDocker();
    buildCloudServer();
    buildTaskImage();
  });

  test.afterEach(async () => {
    const openedDesktops = desktops.splice(0);
    for (const desktop of openedDesktops) {
      if (desktop.app) {
        await closeAbuElectron(desktop.app);
        desktop.app = undefined;
      }
    }
    for (const srv of servers.splice(0)) await srv.stop();
    await mock?.close();
    mock = undefined;
    for (const root of [...openedDesktops.map((d) => d.dataRoot), ...serverRoots.splice(0)]) removeElectronDataRoot(root);
  });

  test('S15 Given 「立即备份」 is clicked in 设置 → 云端 → 备份, Then all server content is backed up to the chosen file on this computer', async () => {
    mock = await startOpenAiMock(cloudTaskModel(SCRIPTS));
    const srv = await startServer(PORT_ONE);
    const { app, page, dataRoot } = await pairDesktop(srv, {
      withModel: true,
      seedLibrary: (lib) => {
        writeLibraryFile(lib, 'memory/preferences.md', '备份记忆内容\n');
        writeLibraryFile(lib, 'skills/backup-skill/SKILL.md', '---\nname: backup-skill\ndescription: Backup skill\n---\n');
      },
    });
    // Wait for synced memory and skill to arrive on the server.
    await eventually(() => fs.existsSync(path.join(srv.dataDir, 'home', '.abu', 'memory', 'preferences.md')), 'memory synced to server');

    // Create a cloud folder, a cloud schedule, and a cloud task with result files.
    const folderAsset = makeFolder(dataRoot.rootDir, '云端资产', { '合同.txt': '合同正文\n' });
    await createCloudFolder(page, '备份测试文件夹', [path.join(folderAsset, '合同.txt')], app);

    await page.getByRole('navigation', { name: /^(Main navigation|主导航)$/ }).getByRole('button', { name: /^(自动化|Automation)$/ }).click();
    await page.getByRole('button', { name: /^(定时任务|Scheduled Tasks)$/ }).click();
    await page.getByRole('main').getByRole('button', { name: /^(新建任务|New Task)$/ }).click();
    const schedEditor = page.getByRole('dialog', { name: '新建任务' });
    await schedEditor.getByLabel('任务名称', { exact: true }).fill('备份定时');
    await schedEditor.getByLabel('任务指令', { exact: true }).fill('检查备份');
    await schedEditor.getByRole('button', { name: '保存', exact: true }).click();
    await expect(schedEditor).toBeHidden();

    const taskFolder = makeFolder(dataRoot.rootDir, '任务原文件夹', { '原始.md': '原始文件\n' });
    await page.getByRole('button', { name: '新任务', exact: true }).last().click();
    await chooseRunLocation(page, '云端');
    await chooseComposerFolder(app!, page, taskFolder);
    await sendMessage(page, '生成备份测试内容');
    await waitForTaskFinished(srv, '生成备份测试内容');

    await openCloudSettingsPanel(page);
    const archivePath = path.join(dataRoot.rootDir, 'full-backup.abubackup');
    await takeManualBackup(app!, page, archivePath, PASSWORD_ONE);
    await saveEvidence(page, 's15-manual-backup');

    const unpacked = path.join(dataRoot.rootDir, 'unpacked');
    const { outerEntries, payloadEntries } = await readArchiveLayoutAndVerify(archivePath, PASSWORD_ONE, unpacked);
    expect(outerEntries).toEqual(['format.json', 'identity.age', 'payload.age']);
    expect(payloadEntries.some((entry) => entry === 'abu.db')).toBe(true);
    expect(payloadEntries.some((entry) => entry.endsWith('memory/preferences.md'))).toBe(true);
    expect(payloadEntries.some((entry) => entry.endsWith('skills/backup-skill/SKILL.md'))).toBe(true);
    expect(payloadEntries.some((entry) => entry.endsWith('合同.txt'))).toBe(true);
    expect(payloadEntries.some((entry) => entry.endsWith('result.md'))).toBe(true);

    // The backed-up database keeps schedules and conversations while omitting pairing codes and events.
    const db = new DatabaseSync(path.join(unpacked, 'abu.db'), { readOnly: true });
    try {
      expect(db.prepare('SELECT COUNT(*) AS count FROM schedules').get()).toEqual({ count: 1 });
      expect(db.prepare("SELECT COUNT(*) AS count FROM conversations WHERE title LIKE '生成备份测试内容%'").get()).toEqual({ count: 1 });
      expect(db.prepare('SELECT COUNT(*) AS count FROM pairing_codes').get()).toEqual({ count: 0 });
      expect(db.prepare('SELECT COUNT(*) AS count FROM events').get()).toEqual({ count: 0 });
    } finally {
      db.close();
    }
  });

  test('S15 Given the first backup asks for 「备份密码」, Then subsequent backups reuse it, and changing the password lets earlier backups still restore with the old password', async () => {
    const srv = await startServer(PORT_ONE);
    const { app, page, dataRoot } = await pairDesktop(srv);
    await createCloudFolder(page, '密码前的数据');

    await openCloudSettingsPanel(page);
    const backup1 = path.join(dataRoot.rootDir, 'backup-old-pass.abubackup');
    await takeManualBackup(app!, page, backup1, PASSWORD_ONE);

    // Server stores only recipient public key and encrypted identity, never the password or raw private key.
    const settingsDump = JSON.stringify(srv.query('SELECT key, value FROM settings'));
    expect(settingsDump).not.toContain(PASSWORD_ONE);
    expect(settingsDump).not.toContain('AGE-SECRET-KEY-1');

    // Change the backup password in Settings → Cloud → Backup.
    const section = backupSection(page);
    await section.getByLabel('备份密码', { exact: true }).fill(PASSWORD_TWO);
    await section.getByRole('button', { name: '更改密码', exact: true }).click();
    const currentPrompt = page.getByRole('dialog', { name: '当前备份密码' });
    await expect(currentPrompt).toBeVisible();
    await currentPrompt.getByLabel('备份密码', { exact: true }).fill(PASSWORD_ONE);
    await currentPrompt.getByRole('button', { name: '保存', exact: true }).click();
    await expect(currentPrompt).toBeHidden();

    // Subsequent backup uses the new password without asking to create one again.
    const backup2 = path.join(dataRoot.rootDir, 'backup-new-pass.abubackup');
    await takeManualBackup(app!, page, backup2);
    await readArchiveLayoutAndVerify(backup2, PASSWORD_TWO, path.join(dataRoot.rootDir, 'check-new'));

    // Mutate data, then restore the earlier backup using the original password.
    await closeSettings(page);
    await createCloudFolder(page, '改密码后的新文件夹');
    await openCloudSettingsPanel(page);
    const restartsBefore = srv.restartCount;
    await triggerRestore(app!, page, backup1, PASSWORD_ONE);
    await eventually(() => srv.restartCount > restartsBefore, 'server restarts after restoring older backup with old password', TASK_TIMEOUT);
    await srv.waitReady();

    await eventually(
      () => srv.query<{ name: string }>('SELECT name FROM cloud_folders WHERE deleted_at IS NULL').map((row) => row.name).join(',') === '密码前的数据',
      'older backup restores cleanly with the original password',
      TASK_TIMEOUT,
    );
  });

  test('S15 Given 自动备份 is off by default and then turned on, Then a save folder is chosen and the server keeps only the latest 7 auto backups without deleting manual backups', async () => {
    const srv = await startServer(PORT_ONE, autoBackupWindowTz('closed'));
    const { app, page, dataRoot } = await pairDesktop(srv);
    const autoDir = makeFolder(dataRoot.rootDir, '自动备份目录', {});

    await openCloudSettingsPanel(page);
    const section = backupSection(page);
    const autoSwitch = section.getByRole('switch', { name: '自动备份' });
    await expect(autoSwitch).not.toBeChecked();

    await answerOpenDialog(app!, [autoDir]);
    await autoSwitch.click();
    const dialog = page.getByRole('dialog', { name: '备份密码' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAccessibleDescription(/恢复时需要这个密码，阿布无法帮你找回/);
    await dialog.getByLabel('备份密码', { exact: true }).fill(PASSWORD_ONE);
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(autoSwitch).toBeChecked({ timeout: TASK_TIMEOUT });

    // Create 1 manual backup and 7 prior auto backups, then restart the server inside the daily
    // auto-backup window so the daemon creates the 8th auto backup and prunes the oldest one.
    const manualBackup = createBackupOnServer(srv);
    const seededAuto = Array.from({ length: 7 }, (_, index) => {
      const created = createBackupOnServer(srv);
      return { id: created.id, sourcePath: created.path, createdAtMs: Date.UTC(2026, 11, index + 1, 4, 0, 0) };
    });
    await srv.stop();
    promoteBackupsToAuto(srv, seededAuto, { resetAutoAttemptDay: true, clearExistingAuto: true });
    srv.setTimeZone(autoBackupWindowTz('open'));
    await srv.start();

    await eventually(() => {
      const row = srv.query<{ value: string }>("SELECT value FROM settings WHERE key = 'backupAutoAttemptDay'")[0];
      return Boolean(row && (JSON.parse(row.value) as { done?: boolean }).done);
    }, 'the daemon runs its scheduled auto backup and prunes beyond 7 copies', TASK_TIMEOUT);

    const autoFiles = fs.readdirSync(path.join(srv.dataDir, 'backups', 'auto')).filter((name) => name.endsWith('.abubackup'));
    expect(autoFiles).toHaveLength(7);
    expect(autoFiles).not.toContain(`${seededAuto[0].id}.abubackup`);
    const manualRows = srv.query<{ id: string }>("SELECT id FROM backups WHERE kind = 'manual'");
    expect(manualRows).toEqual([{ id: manualBackup.id }]);
  });

  test('S15 Given 自动备份 is enabled, When this computer connects to the server, Then the latest auto backup is downloaded keeping only one copy and showing 「这台电脑上的备份：某月某日」', async () => {
    const srv = await startServer(PORT_ONE, autoBackupWindowTz('closed'));
    const desktop = await pairDesktop(srv);
    const autoDir = makeFolder(desktop.dataRoot.rootDir, '本机自动备份', { '我的笔记.txt': '不要删我\n' });

    await openCloudSettingsPanel(desktop.page);
    const autoSwitch = backupSection(desktop.page).getByRole('switch', { name: '自动备份' });
    await answerOpenDialog(desktop.app!, [autoDir]);
    await autoSwitch.click();
    const dialog = desktop.page.getByRole('dialog', { name: '备份密码' });
    await dialog.getByLabel('备份密码', { exact: true }).fill(PASSWORD_ONE);
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await expect(autoSwitch).toBeChecked({ timeout: TASK_TIMEOUT });

    // Close desktop, generate day-1 auto backup on server, reopen desktop.
    await closeAbuElectron(desktop.app!);
    desktop.app = undefined;
    const day1 = createBackupOnServer(srv);
    await srv.stop();
    promoteBackupsToAuto(srv, [{ id: day1.id, sourcePath: day1.path, createdAtMs: Date.UTC(2026, 11, 10, 12, 0, 0) }]);
    await srv.start();

    const reopened1 = await openAbu(desktop.dataRoot);
    desktop.app = reopened1.app;
    desktop.page = reopened1.page;
    await waitForAutoCopy(srv, desktop.page, autoDir, 'first auto backup is fetched to this computer', (copies) => copies.length === 1);
    const firstCopy = fs.readdirSync(autoDir).find((name) => name.endsWith('.abubackup'))!;
    expect(fs.readFileSync(path.join(autoDir, '我的笔记.txt'), 'utf8')).toBe('不要删我\n');
    await openCloudSettingsPanel(desktop.page);
    await expect(backupSection(desktop.page).getByText(/^这台电脑上的备份：12月10日$/)).toBeVisible({ timeout: TASK_TIMEOUT });
    await saveEvidence(desktop.page, 's15-auto-backup-date');

    // Close desktop, generate a newer day-2 auto backup on server, reopen desktop.
    await closeAbuElectron(desktop.app);
    desktop.app = undefined;
    const day2 = createBackupOnServer(srv);
    await srv.stop();
    promoteBackupsToAuto(srv, [{ id: day2.id, sourcePath: day2.path, createdAtMs: Date.UTC(2026, 11, 11, 12, 0, 0) }]);
    await srv.start();

    const reopened2 = await openAbu(desktop.dataRoot);
    desktop.app = reopened2.app;
    desktop.page = reopened2.page;
    await waitForAutoCopy(srv, desktop.page, autoDir, 'newer auto backup replaces the older copy on this computer',
      (copies) => copies.length === 1 && copies[0] !== firstCopy);
    expect(fs.readFileSync(path.join(autoDir, '我的笔记.txt'), 'utf8')).toBe('不要删我\n');
    await openCloudSettingsPanel(desktop.page);
    await expect(backupSection(desktop.page).getByText(/^这台电脑上的备份：12月11日$/)).toBeVisible({ timeout: TASK_TIMEOUT });
  });

  test('S15 Given 「从备份恢复」 with a wrong password or corrupted backup file, Then existing data is unchanged and the reason is shown', async () => {
    const srv = await startServer(PORT_ONE);
    const { app, page, dataRoot } = await pairDesktop(srv);
    await createCloudFolder(page, '完好数据');

    await openCloudSettingsPanel(page);
    const archivePath = path.join(dataRoot.rootDir, 'valid.abubackup');
    await takeManualBackup(app!, page, archivePath, PASSWORD_ONE);

    // Wrong password leaves server data unchanged and reports the reason.
    await triggerRestore(app!, page, archivePath, 'wrong-backup-password-0000');
    await expect(backupSection(page).getByRole('alert')).toContainText('备份密码不对', { timeout: TASK_TIMEOUT });
    expect(srv.restartCount).toBe(0);
    expect(srv.query<{ name: string }>('SELECT name FROM cloud_folders WHERE deleted_at IS NULL')).toEqual([{ name: '完好数据' }]);

    // Corrupted backup archive is rejected on inspection before asking for a password, leaving server data unchanged.
    const corruptedPath = path.join(dataRoot.rootDir, 'corrupted.abubackup');
    const bytes = fs.readFileSync(archivePath);
    bytes[bytes.length - 1024] ^= 0xff;
    fs.writeFileSync(corruptedPath, bytes);
    await answerOpenDialog(app!, [corruptedPath]);
    await backupSection(page).getByRole('button', { name: '从备份恢复', exact: true }).click();
    await expect(backupSection(page).getByRole('alert')).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(backupSection(page).getByRole('alert')).not.toContainText('备份密码不对');
    expect(srv.restartCount).toBe(0);
    expect(srv.query<{ name: string }>('SELECT name FROM cloud_folders WHERE deleted_at IS NULL')).toEqual([{ name: '完好数据' }]);
    await saveEvidence(page, 's15-restore-rejected');
  });

  test('S15 Given a valid backup is restored, Then an undo point is created beforehand and 「撤销恢复」 returns the server to its pre-restore state', async () => {
    const srv = await startServer(PORT_ONE);
    const { app, page, dataRoot } = await pairDesktop(srv);
    await createCloudFolder(page, '恢复前就有的甲');

    await openCloudSettingsPanel(page);
    const archivePath = path.join(dataRoot.rootDir, 'point-a.abubackup');
    await takeManualBackup(app!, page, archivePath, PASSWORD_ONE);
    await closeSettings(page);

    // Add newer data after the backup was taken.
    await createCloudFolder(page, '恢复前新增的乙');
    await openCloudSettingsPanel(page);
    const restarts1 = srv.restartCount;
    await triggerRestore(app!, page, archivePath, PASSWORD_ONE);
    await eventually(() => srv.restartCount > restarts1, 'server restarts after restore', TASK_TIMEOUT);
    await srv.waitReady();

    // Server restored to point A and saved an undo point beforehand, named by the time it was taken.
    const undoPoints = () => fs.readdirSync(path.join(srv.dataDir, 'backups', 'undo')).filter((name) => name.endsWith('.tar.gz'));
    expect(undoPoints()).toHaveLength(1);
    const undoPoint = undoPoints()[0];
    const undoDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'long', timeStyle: 'short' })
      .format(Number(undoPoint.slice(0, -'.tar.gz'.length)));
    expect(srv.query<{ name: string }>('SELECT name FROM cloud_folders WHERE deleted_at IS NULL')).toEqual([{ name: '恢复前就有的甲' }]);

    const undoButton = backupSection(page).getByRole('button', { name: '撤销恢复', exact: true });
    await expect(undoButton).toBeVisible({ timeout: TASK_TIMEOUT });
    await saveEvidence(page, 's15-undo-available');

    const restarts2 = srv.restartCount;
    await undoButton.click();
    const confirmDialog = page.getByRole('alertdialog', { name: '撤销恢复？' });
    await expect(confirmDialog).toBeVisible();
    await pressWhenSettled(confirmDialog.getByRole('button', { name: '撤销恢复', exact: true }));
    await eventually(() => srv.restartCount > restarts2, 'server restarts after undo restore', TASK_TIMEOUT);
    await srv.waitReady();

    expect(srv.query<{ name: string }>('SELECT name FROM cloud_folders WHERE deleted_at IS NULL ORDER BY name'))
      .toEqual([{ name: '恢复前就有的甲' }, { name: '恢复前新增的乙' }]);
    // The undo keeps its undo point: once the computer is back, the settings it reads again still offer 「撤销恢复」 to it.
    expect(undoPoints()).toEqual([undoPoint]);
    await eventually(() => srv.abu('devices', 'list').includes('在线'), 'the desktop reconnects after the undo', TASK_TIMEOUT);
    await closeSettings(page);
    await openCloudSettingsPanel(page);
    const undoAgain = backupSection(page).getByRole('button', { name: '撤销恢复', exact: true });
    await expect(undoAgain).toBeVisible({ timeout: TASK_TIMEOUT });
    await undoAgain.click();
    const again = page.getByRole('alertdialog', { name: '撤销恢复？' });
    await expect(again).toContainText(`服务器上的数据会回到 ${undoDate} 恢复之前的样子。`);
    await pressWhenSettled(again.getByRole('button', { name: '取消', exact: true }));
    await expect(again).toHaveCount(0);
    expect(srv.query<{ name: string }>('SELECT name FROM cloud_folders WHERE deleted_at IS NULL ORDER BY name'))
      .toEqual([{ name: '恢复前就有的甲' }, { name: '恢复前新增的乙' }]);
  });

  test('S15 Given a cloud conversation of a restored backup, When 「取回到这台电脑」 is pressed, Then it goes on here', async () => {
    mock = await startOpenAiMock(cloudTaskModel(SCRIPTS));
    const srv = await startServer(PORT_ONE);
    const { app, page, dataRoot } = await pairDesktop(srv, { withModel: true });
    const main = page.getByRole('main');
    await chooseRunLocation(page, '云端');
    await sendMessage(page, '整理报销单');
    await waitForTaskFinished(srv, '整理报销单');
    await expect(main.getByText('报销单整理好了。')).toBeVisible({ timeout: TASK_TIMEOUT });
    const place = () => srv.query<{ location: string; deleted: number | null }>('SELECT location, deleted_at AS deleted FROM conversations');
    expect(place()).toEqual([{ location: 'cloud', deleted: null }]);

    await openCloudSettingsPanel(page);
    const archivePath = path.join(dataRoot.rootDir, 'take-back.abubackup');
    await takeManualBackup(app!, page, archivePath, PASSWORD_ONE);
    const restarts = srv.restartCount;
    await triggerRestore(app!, page, archivePath, PASSWORD_ONE);
    await eventually(() => srv.restartCount > restarts, 'server restarts after restore', TASK_TIMEOUT);
    await srv.waitReady();
    await closeSettings(page);

    // The conversation stays where it is until the person takes it back.
    const takeBack = page.getByTestId('take-back');
    await expect(takeBack).toContainText('服务器恢复过备份，这个对话已暂停。', { timeout: TASK_TIMEOUT });
    expect(place()).toEqual([{ location: 'cloud', deleted: null }]);
    await saveEvidence(page, 's15-take-back');
    await takeBack.getByRole('button', { name: '取回到这台电脑' }).click();
    await expect(takeBack).toHaveCount(0, { timeout: TASK_TIMEOUT });
    await expect(page.getByTestId('conversation-location-badge')).toHaveText('这台电脑', { timeout: TASK_TIMEOUT });
    expect(place()).toEqual([{ location: 'device', deleted: null }]);

    const runs = srv.query('SELECT id FROM runs').length;
    await sendMessage(page, '再核对一次金额');
    await expect(main.getByText('金额核对好了。')).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(main.getByText('报销单整理好了。')).toHaveCount(1);
    expect(srv.query('SELECT id FROM runs')).toHaveLength(runs);
  });

  test('S15 Given a conversation went on after the backup, When that backup is restored, Then what came later is kept in a copy on this computer', async () => {
    mock = await startOpenAiMock(cloudTaskModel(SCRIPTS));
    const srv = await startServer(PORT_ONE);
    const { app, page, dataRoot } = await pairDesktop(srv, { withModel: true });
    const main = page.getByRole('main');
    await chooseRunLocation(page, '云端');
    await sendMessage(page, '整理报销单');
    await waitForTaskFinished(srv, '整理报销单');
    await openCloudSettingsPanel(page);
    const archivePath = path.join(dataRoot.rootDir, 'earlier.abubackup');
    await takeManualBackup(app!, page, archivePath, PASSWORD_ONE);
    await closeSettings(page);
    await sendMessage(page, '再核对一次金额');
    await expect(main.getByText('金额核对好了。')).toBeVisible({ timeout: TASK_TIMEOUT });

    await openCloudSettingsPanel(page);
    const restarts = srv.restartCount;
    await triggerRestore(app!, page, archivePath, PASSWORD_ONE);
    await eventually(() => srv.restartCount > restarts, 'server restarts after restore', TASK_TIMEOUT);
    await srv.waitReady();
    await closeSettings(page);

    // The conversation shows what the server has now.
    await expect(page.getByTestId('take-back')).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(main.getByText('金额核对好了。')).toHaveCount(0, { timeout: TASK_TIMEOUT });
    await expect(main.getByText('报销单整理好了。')).toBeVisible();

    const copy = await openSavedCopy(page);
    await expect(copy).toHaveCount(1);
    await expect(main.getByText('数据发生了变化，这台电脑上还没确认的内容已经另存在这里，不会自动执行。')).toBeVisible();
    await expect(main.getByText('报销单整理好了。')).toBeVisible();
    await expect(main.getByText('金额核对好了。')).toBeVisible();
    await saveEvidence(page, 's15-saved-copy');
    expect(srv.query("SELECT id FROM runs WHERE state <> 'finished'")).toEqual([]);
  });

  test('S15 Given a message that never left, When this computer is paired with another server, Then the message waits in a copy and runs only when he sends it', async () => {
    mock = await startOpenAiMock(cloudTaskModel(SCRIPTS));
    const oldServer = await startServer(PORT_ONE);
    const { page } = await pairDesktop(oldServer, { withModel: true });
    const main = page.getByRole('main');
    await chooseRunLocation(page, '云端');
    await sendMessage(page, '整理报销单');
    await waitForTaskFinished(oldServer, '整理报销单');
    await expect(main.getByText('报销单整理好了。')).toBeVisible({ timeout: TASK_TIMEOUT });
    await oldServer.stop();
    await sendMessage(page, '再核对一次金额');
    await expect(main.getByText('再核对一次金额')).toBeVisible();

    // The computer is removed while it cannot hear of it.
    const database = new DatabaseSync(path.join(oldServer.dataDir, 'abu.db'));
    database.prepare('UPDATE devices SET removed_at = ?').run(Date.now());
    database.close();
    await oldServer.start();
    await openCloudSettingsPanel(page);
    await expect(page.getByText('还没有连接服务器', { exact: true })).toBeVisible({ timeout: TASK_TIMEOUT });
    await closeSettings(page);
    const newServer = await startServer(PORT_TWO);
    await pairToServer(page, newServer, newServer.newCode());

    const copy = await openSavedCopy(page);
    await expect(copy).toHaveCount(1);
    await expect(main.getByText('报销单整理好了。')).toBeVisible();
    const kept = main.getByTestId('cloud-message-notice');
    await expect(kept).toHaveCount(1);
    await expect(main.getByText('金额核对好了。')).toHaveCount(0);
    await saveEvidence(page, 's15-message-of-other-server');
    await kept.getByRole('button', { name: '发送', exact: true }).click();
    await expect(main.getByText('金额核对好了。')).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(kept).toHaveCount(0);
    expect(newServer.query('SELECT id FROM runs')).toEqual([]);
    expect(oldServer.query('SELECT id FROM runs')).toHaveLength(1);
  });

  test('S15 Given he switches to a new server and restores from backup, Then other devices reconnect using the new server pairing code', async () => {
    const oldServer = await startServer(PORT_ONE);
    const desktopA = await pairDesktop(oldServer);
    const desktopB = await pairDesktop(oldServer);

    await createCloudFolder(desktopA.page, '换服务器迁移数据');
    await openCloudSettingsPanel(desktopA.page);
    const archivePath = path.join(desktopA.dataRoot.rootDir, 'migrate.abubackup');
    await takeManualBackup(desktopA.app!, desktopA.page, archivePath, PASSWORD_ONE);
    await closeSettings(desktopA.page);

    // Install and pair a brand-new server with Desktop C, then restore the backup onto it.
    const newServer = await startServer(PORT_TWO);
    const desktopC = await pairDesktop(newServer);
    await openCloudSettingsPanel(desktopC.page);
    const restartsBefore = newServer.restartCount;
    await triggerRestore(desktopC.app!, desktopC.page, archivePath, PASSWORD_ONE);
    await eventually(() => newServer.restartCount > restartsBefore, 'new server restarts after restore', TASK_TIMEOUT);
    await newServer.waitReady();

    // Desktop C stays paired to the new server and sees the restored folder; old devices from Server 1 are removed.
    await expect(desktopC.page.getByTestId('cloud-folders-panel').getByText('换服务器迁移数据')).toBeVisible({ timeout: TASK_TIMEOUT });
    expect(newServer.query<{ count: number }>('SELECT COUNT(*) AS count FROM devices WHERE removed_at IS NULL')[0]!.count).toBe(1);
    expect(newServer.query<{ count: number }>('SELECT COUNT(*) AS count FROM devices WHERE removed_at IS NOT NULL')[0]!.count).toBeGreaterThanOrEqual(2);

    // Unpair Desktop B from the old server, then reconnect it to the new server with the new server's pairing code.
    const oldDevices = oldServer.abu('devices', 'list').trim().split('\n').map((line) => line.split('  '));
    for (const [id] of oldDevices) oldServer.abu('devices', 'remove', id);
    await openCloudSettings(desktopB.page);
    await expect(desktopB.page.getByText('还没有连接服务器', { exact: true })).toBeVisible({ timeout: READY_TIMEOUT });
    await closeSettings(desktopB.page);

    await pairToServer(desktopB.page, newServer, newServer.newCode());
    await openCloudSettings(desktopB.page);
    await expect(desktopB.page.getByTestId('cloud-folders-panel').getByText('换服务器迁移数据')).toBeVisible({ timeout: TASK_TIMEOUT });
    await saveEvidence(desktopB.page, 's15-new-server-repaired');
  });
});
