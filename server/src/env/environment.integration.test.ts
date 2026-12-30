import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Script } from 'node:vm';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, rm, truncate, writeFile } from 'node:fs/promises';
import { hostname, totalmem } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { text } from 'node:stream/consumers';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { environmentLimits, type EnvHandle } from './driver';
import { layerBytes, layerUsageScript } from './dockerDriver';
import { takeEgressDomains } from './egressProxy';
import { debPaths, packageFixture, wheelName } from './packageFixture';
import { cgroupState, envctlSocket, envctlUsage, RunscDriver } from './runscDriver';
import { selectEnvDriver, selectProbeDriver } from './select';
import { serverConnectorProbe } from '../daemon/connectors';
import { openRunConnectors } from '../daemon/runConnectors';
import { cdpTransport } from '../worker/hosts/nodeBrowserLifecycle';

const execFileAsync = promisify(execFile);
const workspaceBase = '/var/lib/abu/workspaces';
const home = (path: string) => ({ root: 'home' as const, path });
const workspace = (path: string) => ({ root: 'workspace' as const, path });
const scanner = fileURLToPath(new URL('./markerScan.py', import.meta.url));

// The installer places the connector image beside the task image of the same version.
it.runIf(process.platform === 'linux' && process.env.ABU_TEST_DOCKER_SERVER !== '1' && Boolean(process.env.ABU_TEST_IMAGE_VERSION))(
  'probes a stdio connector in the installed environment and cleans both mount sources', { timeout: 120_000 }, async () => {
    const fixture = await build({
      stdin: { contents: `
        import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
        import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
        const server = new McpServer({ name: 'fixture', version: '1' });
        server.registerTool('example', {}, async () => ({ content: [] }));
        server.connect(new StdioServerTransport());
      `, resolveDir: process.cwd() }, platform: 'node', format: 'cjs', bundle: true, write: false,
    });
    let envId: string | undefined;
    const probe = serverConnectorProbe({ dataDir: '/var/lib/abu' }, process.env.ABU_TEST_IMAGE_VERSION, async (signal, remaining) => {
      const driver = await selectProbeDriver(signal, remaining);
      if (!driver) throw new Error('Driver selection timed out');
      const prepare = driver.withProbeDirectories.bind(driver);
      vi.spyOn(driver, 'withProbeDirectories').mockImplementation((base, id, run) => prepare(base, id, async () => {
        envId = id;
        await writeFile(join(workspaceBase, id, 'fixture.cjs'), fixture.outputFiles[0].contents, { mode: 0o644 });
        return run();
      }));
      return driver;
    });
    expect(await probe({ transport: 'stdio', name: 'Fixture', command: 'node', args: ['/workspace/fixture.cjs'] }))
      .toEqual({ status: 'ready' });
    expect(envId).toBeDefined();
    expect(existsSync(join(workspaceBase, envId!))).toBe(false);
    expect(existsSync(join('/var/lib/abu/envs', envId!))).toBe(false);
  });

it.skipIf(process.platform === 'win32')('detects the test marker in readable files and environment records', async () => {
  await mkdir('.agent', { recursive: true });
  const root = await mkdtemp(resolve('.agent/w6-scan-'));
  onTestFinished(async () => { await rm(root, { recursive: true }); });
  await mkdir(join(root, 'proc/123'), { recursive: true });
  const file = join(root, 'package');
  const environ = join(root, 'proc/123/environ');
  const marker = 'w6-fixture-credential';
  await writeFile(file, Buffer.concat([Buffer.alloc(1024 * 1024 - 1), Buffer.from(marker)]));
  await writeFile(environ, 'CONTROL=' + marker + '\0');
  const scan = () => execFileAsync('python3', [scanner, root]);
  const failure = await scan().then(() => { throw new Error('Scanner accepted the control marker'); },
    (error: { code: number; stdout: string }) => error);
  expect(failure.code).toBe(1);
  expect(JSON.parse(failure.stdout)).toMatchObject({ files: [file], environments: [environ] });
  await writeFile(file, 'public');
  await writeFile(environ, 'CONTROL=public\0');
  expect(JSON.parse((await scan()).stdout)).toMatchObject({ files: [], environments: [], filesRead: 1, environmentsRead: 1 });
});

it.skipIf(process.platform === 'win32')('measures a writable layer by allocated blocks once per inode with the throwaway container script', async () => {
  await mkdir('.agent', { recursive: true });
  const root = await mkdtemp(resolve('.agent/w15-layer-'));
  onTestFinished(async () => { await rm(root, { recursive: true }); });
  const sparse = join(root, 'sparse');
  await writeFile(sparse, '');
  await truncate(sparse, 7 * 2 ** 30);
  await link(sparse, join(root, 'link'));
  await writeFile(join(root, 'data'), Buffer.alloc(2 ** 20, 1));
  const expected = (await Promise.all([root, sparse, join(root, 'data')].map(path => lstat(path)))).reduce((sum, stat) => sum + stat.blocks * 512, 0);
  const { stdout } = await execFileAsync(process.execPath, ['-e', layerUsageScript, root]);
  expect(Number(stdout)).toBe(expected);
  expect(Number(stdout)).toBeLessThan(2 * 2 ** 20 + 64 * 1024);
});

// The throwaway container is Linux, where the script reads a directory only through its descriptor.
it.runIf(process.platform === 'linux')('measures a writable layer while a task swaps a directory for a link or a file, and counts nothing outside it', async () => {
  await mkdir('.agent', { recursive: true });
  const root = await mkdtemp(resolve('.agent/w15-layer-'));
  onTestFinished(async () => { await rm(root, { recursive: true }); });
  const layer = join(root, 'layer'), outside = join(root, 'outside');
  await mkdir(join(layer, 'node_modules'), { recursive: true });
  await mkdir(outside);
  await writeFile(join(outside, 'large'), Buffer.alloc(16 * 2 ** 20, 1));
  const churn = spawn(process.execPath, ['-e', `
    const { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
    const [modules, outside] = process.argv.slice(1);
    const real = modules + '/pkg', parked = modules + '/pkg.real', link = modules + '/pkg.link';
    mkdirSync(real);
    writeFileSync(real + '/index.js', 'task file');
    process.send('ready');
    for (;;) {
      symlinkSync(outside, link);
      renameSync(real, parked);
      renameSync(link, real);
      rmSync(real);
      writeFileSync(real, 'file');
      rmSync(real);
      renameSync(parked, real);
    }`, join(layer, 'node_modules'), outside], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  onTestFinished(() => { churn.kill(); });
  await once(churn, 'message');
  // The script as the throwaway container runs it, many times within one process.
  const script = new Script(layerUsageScript);
  const require = createRequire(import.meta.url);
  for (let run = 0; run < 5000; run++) {
    let output = '';
    script.runInNewContext({ require, process: { platform: process.platform, argv: ['node', layer], stdout: { write: (text: string) => { output = text; } } } });
    expect(output).toMatch(/^\d+$/u);
    expect(Number(output)).toBeLessThan(16 * 2 ** 20);
  }
}, 120_000);

// ABU_DOCKER_TEST_IMAGE names a local image that contains node, for example node:22.18.0-bookworm.
it.runIf(Boolean(process.env.ABU_DOCKER_TEST_IMAGE))('reads an overlay2 writable layer from a throwaway container, private folders included', { timeout: 120_000 }, async () => {
  const image = process.env.ABU_DOCKER_TEST_IMAGE!;
  const name = 'abu-w15-layer-' + process.pid;
  const docker = async (args: string[]) => (await execFileAsync('docker', args)).stdout.trim();
  await docker(['run', '-d', '--name', name, '--user', '1000:1000', image, 'sleep', '600']);
  onTestFinished(async () => { await docker(['rm', '-f', name]); });
  await docker(['exec', name, 'sh', '-c', 'mkdir -m 700 /tmp/private && truncate -s 1G /tmp/private/sparse && ln /tmp/private/sparse /tmp/private/link && head -c 8388608 /dev/zero > /tmp/private/data && sync']);
  const [container] = JSON.parse(await docker(['container', 'inspect', name]));
  expect(container.GraphDriver.Name).toBe('overlay2');
  const apparent = Number(await docker(['container', 'inspect', '--size', '--format', '{{.SizeRw}}', name]));
  expect(apparent).toBeGreaterThan(2 ** 30);
  const measured = await layerBytes(docker, image, container.GraphDriver.Data.UpperDir);
  expect(measured).toBeGreaterThanOrEqual(8 * 2 ** 20);
  expect(measured).toBeLessThan(9 * 2 ** 20);
});

async function run(env: EnvHandle, cmd: string[], vars: Record<string, string> = {}) {
  const task = env.exec(cmd, { cwd: '/workspace', env: vars });
  const [stdout, stderr, code] = await Promise.all([text(task.stdout), text(task.stderr), task.exit]);
  return { stdout, stderr, code };
}
async function checked(env: EnvHandle, cmd: string[], vars?: Record<string, string>) {
  const result = await run(env, cmd, vars);
  expect(result.code, result.stderr).toBe(0);
  return result.stdout.trim();
}

async function checkBrowserIsolation(env: EnvHandle) {
  const pipe = env.cdp();
  await mkdir('.agent', { recursive: true });
  const browser = await chromium.connectOverCDP(cdpTransport(pipe), { noDefaults: true, timeout: 30_000, artifactsDir: resolve('.agent') });
  try {
    expect(browser.version()).toMatch(/^\d+\./u);
    expect(await checked(env, ['id', '-un'])).toBe('abu');
    expect(await checked(env, ['sh', '-c', 'cat /proc/self/status'])).toMatch(/^CapEff:\s+0+$/mu);
    expect(await checked(env, ['stat', '-c', '%u %a', '/home/abu-browser'])).toBe('1001 700');
    const denied = await run(env, ['ls', '/home/abu-browser/profile']);
    expect(denied.code).toBeGreaterThan(0);
    expect(denied.stderr).toContain('Permission denied');
    const pid = await checked(env, ['pgrep', '-u', '1001', '-o', '-f', '--', '--remote-debugging-pipe']);
    const flags = await checked(env, ['cat', '/proc/' + pid + '/cmdline']);
    expect(flags.split('\0')).toContain('--user-data-dir=/home/abu-browser/profile');
    expect(flags).not.toContain('--remote-debugging-port');
    const descriptor = await run(env, ['readlink', '-v', '/proc/' + pid + '/fd/3']);
    expect(descriptor.code).toBeGreaterThan(0);
    expect(descriptor.stderr).toContain('Permission denied');
    expect((await run(env, ['curl', '--noproxy', '*', '--silent', 'http://127.0.0.1:9222/json/version'])).code).toBe(7);
    const library = await checked(env, ['find', '/opt/abu-browser-libs', '-name', 'libnss3.so', '-print', '-quit']);
    expect(library).toContain('libnss3.so');
    expect(await checked(env, ['stat', '-c', '%u', library])).toBe('0');
    const write = await run(env, ['sh', '-c', ': >> "$1"', 'sh', library]);
    expect(write.code).toBeGreaterThan(0);
    expect(write.stderr).toContain('Permission denied');

    const directory = '.abu/browser-downloads/fixture';
    await env.file.mkdir(home(directory));
    const page = await browser.newPage({ acceptDownloads: true });
    const session = await page.context().newCDPSession(page);
    const { targetInfo } = await session.send('Target.getTargetInfo');
    await session.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', eventsEnabled: true,
      browserContextId: targetInfo.browserContextId, downloadPath: '/home/abu/' + directory });
    await page.setContent('<a download="file.txt" href="data:text/plain,downloaded">Download</a>');
    const pending = page.waitForEvent('download');
    await page.getByRole('link').click();
    expect(await (await pending).failure()).toBeNull();
    const [entry] = await env.file.list(home(directory));
    expect(Buffer.from(await env.file.read(home(directory + '/' + entry.name))).toString()).toBe('downloaded');
    await env.file.remove(home(directory + '/' + entry.name));

    // Chromium copies each font file into shared memory, and those of the Chinese fonts are larger together than /dev/shm (64 MiB).
    const text = ['sans-serif', 'serif', 'monospace'].flatMap(family => ['400', '700'].map(weight =>
      `<p style="font-family: 'Noto Sans CJK SC', ${family}; font-weight: ${weight}">阿布</p>`
      + `<p style="font-family: 'Noto Serif CJK SC', ${family}; font-weight: ${weight}">阿布</p>`));
    await page.setContent(text.join(''));
    expect(await page.screenshot()).toBeInstanceOf(Buffer);
    expect(browser.isConnected()).toBe(true);
  } finally {
    await browser.close();
    pipe.destroy();
  }
}

it.runIf(process.platform === 'linux' && process.env.ABU_TEST_DOCKER_SERVER === '1')(
  'reads the documented server volume workspace and isolates Chromium from task commands', { timeout: 120_000 }, async () => {
    const docker = ['--host', 'unix:///var/run/docker.sock'];
    const mounts = await execFileAsync('docker', [...docker, 'container', 'inspect', '--format', '{{json .Mounts}}', hostname()]);
    expect(JSON.parse(mounts.stdout)).toContainEqual(expect.objectContaining({
      Destination: '/var/lib/abu', Type: 'volume', Name: 'abu-data', RW: true,
    }));
    const dir = await mkdtemp(join(workspaceBase, 'w6-volume-'));
    const id = basename(dir);
    const skills = join('/var/lib/abu/envs', id, 'skills');
    onTestFinished(async () => {
      await rm(dir, { recursive: true });
      await rm(join('/var/lib/abu/envs', id), { recursive: true, force: true });
    });
    await mkdir(skills, { recursive: true });
    await chmod(dir, 0o755);
    await writeFile(join(dir, 'origin'), 'abu-data workspace', { mode: 0o644 });
    await chmod(join(dir, 'origin'), 0o644);
    const { stdout } = await execFileAsync('docker', [...docker, 'info', '--format', '{{.MemTotal}}']);
    expect(existsSync(envctlSocket)).toBe(false);
    for (const key of ['ABU_DATA_VOLUME', 'ABU_HOST_DATA_DIR', 'ABU_HOST_SUBNETS']) vi.stubEnv(key, undefined);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const imageVersion = process.env.ABU_TEST_IMAGE_VERSION;
    if (!imageVersion) throw new Error('ABU_TEST_IMAGE_VERSION must name the installed task image');
    const env = await selectEnvDriver().create(id, { workspace: { kind: 'upload', id }, imageVersion, imageKind: 'task',
      limits: environmentLimits(Number(stdout.trim())) });
    try {
      expect(Buffer.from(await env.file.read(workspace('origin'))).toString()).toBe('abu-data workspace');
      await checkBrowserIsolation(env);
    } finally {
      await env.destroy();
    }
  });

const installed = process.platform === 'linux' && process.env.ABU_TEST_DOCKER_SERVER !== '1' &&
  (Boolean(process.env.ABU_TEST_IMAGE_VERSION) || existsSync(envctlSocket));
describe.runIf(installed)('Linux W6 isolation', { timeout: 120_000 }, () => {
  let scratch: string;
  let packages: Awaited<ReturnType<typeof packageFixture>>;
  let driver: RunscDriver;
  let imageVersion: string;
  beforeAll(async () => {
    if (!process.env.ABU_TEST_IMAGE_VERSION) throw new Error('ABU_TEST_IMAGE_VERSION must name the installed task rootfs');
    imageVersion = process.env.ABU_TEST_IMAGE_VERSION;
    await mkdir('.agent', { recursive: true });
    scratch = await mkdtemp(resolve('.agent/w6-linux-'));
    packages = await packageFixture(scratch);
    driver = new RunscDriver(packages.proxy);
  });
  afterAll(async () => { if (scratch) await rm(scratch, { recursive: true, force: true }); });

  async function fixture(upperBytes = 20 * 2 ** 30) {
    const dir = await mkdtemp(join(workspaceBase, 'w6-test-'));
    const id = basename(dir);
    const opts = { workspace: { kind: 'empty' as const, id }, imageVersion, imageKind: 'task' as const, limits: { ...environmentLimits(totalmem()), upperBytes } };
    let env: EnvHandle | undefined;
    onTestFinished(async () => {
      if (env) await env.destroy();
      await rm(dir, { recursive: true });
      takeEgressDomains(id);
    });
    // As the daemon makes every task folder: setgid, so what a task creates keeps the abu group.
    await chmod(dir, 0o2770);
    env = await driver.create(id, opts);
    return { dir, id, env, opts, recreate: async () => env = await driver.create(id, opts) };
  }

  it('runs a run\'s stdio connector in a connector environment it deletes, with the credential outside the task environment', { timeout: 600_000 }, async () => {
    const secret = 'w6-fixture-credential';
    const { env } = await fixture();
    const lines: string[] = [];
    let connectorEnvId: string | undefined;
    const connectors = await openRunConnectors({
      connectors: [{ id: 'everything', connector: {
        transport: 'stdio', name: 'everything', command: 'npx', args: ['-y', '@modelcontextprotocol/server-everything'], env: { EVERYTHING_TOKEN: secret },
      } }],
      taken: new Set(), egress: () => { throw new Error('The run has no HTTP connector'); }, dataDir: '/var/lib/abu', imageVersion,
      select: async (signal, remaining, dataDir) => {
        const selected = await selectProbeDriver(signal, remaining, dataDir);
        if (!selected) throw new Error('Driver selection timed out');
        const prepare = selected.withProbeDirectories.bind(selected);
        vi.spyOn(selected, 'withProbeDirectories').mockImplementation((base, id, start) => prepare(base, id, () => { connectorEnvId = id; return start(); }));
        return selected;
      },
      log: line => lines.push(line),
    });
    try {
      expect(lines).toEqual([]);
      expect(connectors.tools.map(tool => tool.name)).toContain('everything__echo');
      expect(await connectors.call('everything__echo', { message: 'hello from the run' })).toContain('hello from the run');
      // While the connector runs with its credential, the task environment holds it nowhere.
      const scan = ['python3', '-c', await readFile(scanner, 'utf8'), '/'];
      const control = await run(env, scan, { W6_SCAN_CONTROL: secret });
      expect(control.code, control.stderr).toBe(1);
      expect(JSON.parse(await checked(env, scan))).toMatchObject({ files: [], environments: [] });
    } finally {
      await connectors.close();
    }
    expect(connectorEnvId).toBeDefined();
    expect(existsSync(join(workspaceBase, connectorEnvId!))).toBe(false);
    expect(existsSync(join('/var/lib/abu/envs', connectorEnvId!))).toBe(false);
  });

  it('starts as uid 1000 and owns the 0755 root directory', async () => {
    const { env } = await fixture();
    expect(await checked(env, ['id', '-u'])).toBe('1000');
    expect(await checked(env, ['ls', '/'])).toContain('workspace');
    expect(await checked(env, ['stat', '-c', '%U:%G %a', '/'])).toBe('abu:abu 755');
  });

  it('gives the task user every entry of the root file system', { timeout: 600_000 }, async () => {
    const { env } = await fixture();
    // /usr/local/bin/envd is the root-owned agent of images/<version>/envd, bound read-only over the root file system by design.
    const mounts = ['/proc', '/sys', '/dev', '/workspace', '/opt/abu-skills', '/usr/local/bin/envd', '/etc/hosts', '/etc/hostname', '/etc/resolv.conf',
      '/home/abu-browser', '/opt/abu-browser-libs', '/opt/playwright'];
    const others = await checked(env, ['find', '/', '-xdev', '(', ...mounts.flatMap(path => ['-o', '-path', path]).slice(1), ')', '-prune',
      '-o', '(', '!', '-user', 'abu', '-o', '-type', 'd', '!', '-perm', '-u=rwx', ')', '-print']);
    expect(others).toBe('');
    // gVisor and the Linux kernel report a missing name in the task's own directories the same way.
    const missing = 'import os, sys\nfor path in sys.argv[1:]:\n    for remove in (os.unlink, os.rmdir):\n' +
      '        try: remove(path)\n        except OSError as error: print(error.errno)';
    expect(await checked(env, ['python3', '-c', missing, '/usr.dpkg-tmp', '/usr/games/none.dpkg-tmp'])).toBe('2\n2\n2\n2');
  });

  it.each(['workspace', 'home'] as const)('creates and moves files and directories under new names in %s', async root => {
    const { env } = await fixture();
    const at = (path: string) => ({ root, path });
    const names = async () => (await env.file.list(at('w6-names'))).map(entry => entry.name);
    await env.file.mkdir(at('w6-names'));
    await env.file.write(at('w6-names/created'), Buffer.from('first'));
    expect(await names()).toEqual(['created']);
    await env.file.rename(at('w6-names/created'), 'w6-names/moved');
    expect(Buffer.from(await env.file.read(at('w6-names/moved'))).toString()).toBe('first');
    await env.file.mkdir(at('w6-names/folder'));
    await env.file.write(at('w6-names/folder/note'), Buffer.from('nested'));
    await env.file.rename(at('w6-names/folder'), 'w6-names/renamed');
    expect(Buffer.from(await env.file.read(at('w6-names/renamed/note'))).toString()).toBe('nested');
    expect(await names()).toEqual(['moved', 'renamed']);
    await env.file.mkdir(at('w6-names/other'));
    await expect(env.file.rename(at('w6-names/other'), 'w6-names/renamed')).rejects.toThrow(/\(os error \d+\)$/u);
    expect(Buffer.from(await env.file.read(at('w6-names/renamed/note'))).toString()).toBe('nested');
    expect(await names()).toEqual(['moved', 'other', 'renamed']);
  });

  it('serves Chromium over envd while protecting its files and pipe from task commands', async () => {
    await checkBrowserIsolation((await fixture()).env);
  });

  it('isolates files and processes between two environments', async () => {
    const a = await fixture(), b = await fixture();
    await a.env.file.write(workspace('first'), Buffer.from('first'));
    await b.env.file.write(workspace('second'), Buffer.from('second'));
    for (const [owner, other, own, missing] of [[a, b, 'first', 'second'], [b, a, 'second', 'first']] as const) {
      const readOwn = async () => Buffer.from(await owner.env.file.read(workspace(own))).toString();
      expect(await readOwn()).toBe(own);
      await expect(owner.env.file.read(workspace(missing))).rejects.toThrow(/\(os error 2\)$/u);
      expect(await readOwn()).toBe(own);
      const job = owner.env.exec(['bash', '-c', 'exec -a w6-private-process cat'], { cwd: '/', env: {}, stdin: true });
      job.stdin!.write('ready\n');
      const stream = job.stdout.iterator({ destroyOnReturn: false });
      expect((await stream.next()).value.toString()).toContain('ready');
      await stream.return?.();
      const scan = 'import glob; print(any(open(p,"rb").read().split(b"\\0")[0] == b"w6-private-process" for p in glob.glob("/proc/[0-9]*/cmdline")))';
      expect(await checked(owner.env, ['python3', '-c', scan])).toBe('True');
      expect(await checked(other.env, ['python3', '-c', scan])).toBe('False');
      await job.terminate();
      expect(await job.exit).toBe(137);
    }
  });

  it('limits memory allocation and reports memory.current', async () => {
    const { env, opts, id } = await fixture();
    const observer = await fixture();
    // The environment's cgroup directory is 0700 root; envctl reports its limits and counters.
    expect(await cgroupState(id)).toMatchObject({
      memoryMax: String(opts.limits.memoryBytes), cpuMax: '200000 100000', pidsMax: String(opts.limits.pids),
    });
    const oomKills = async () => (await cgroupState(id)).oomKills;
    const before = await oomKills();
    expect(await env.memoryCurrent()).toBeGreaterThan(0);
    const allocation = 'import sys; blocks = [bytearray(1024*1024) for _ in range(int(sys.argv[1]) + 16)]';
    const result = await run(env, ['python3', '-c', allocation, String(Math.ceil(opts.limits.memoryBytes / 2 ** 20))])
      .then(result => result, (error: Error) => ({ code: null, stderr: error.message }));
    const after = await oomKills();
    if (result.code === 1) expect(result.stderr).toContain('MemoryError');
    else {
      expect([137, null]).toContain(result.code);
      expect(after).toBeGreaterThan(before);
    }
    expect(await checked(observer.env, ['echo', 'running'])).toBe('running');
  });

  it.each(['169.254.169.254', '127.0.0.1', '11.22.33.7'])('refuses the protected address %s', async address => {
    const { env } = await fixture();
    expect(await checked(env, ['curl', '--noproxy', '', '-sS', '-o', '/dev/null', '-w', '%{http_code}', 'http://' + address])).toBe('403');
  });

  it('keeps the daemon model key outside task files and process environments', { timeout: 600_000 }, async () => {
    const secret = 'w6-fixture-credential';
    vi.stubEnv('ABU_TEST_MODEL_KEY', secret);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    await writeFile(join(scratch, 'host-marker'), secret, { mode: 0o600 });
    expect(await readFile(join(scratch, 'host-marker'), 'utf8')).toBe(process.env.ABU_TEST_MODEL_KEY);
    const { env } = await fixture();
    const scan = ['python3', '-c', await readFile(scanner, 'utf8'), '/'];
    await checked(env, ['sh', '-c', 'printf %s "$1" > /etc/w6-scan-control', 'sh', secret]);
    await checked(env, ['sh', '-c', 'touch /workspace/unreadable && chmod 000 /workspace/unreadable']);
    const control = await run(env, scan, { W6_SCAN_CONTROL: secret });
    expect(control.code, control.stderr).toBe(1);
    const positive = JSON.parse(control.stdout);
    expect(positive.files).toEqual(['/etc/w6-scan-control']);
    expect(positive.environments.length).toBeGreaterThan(0);
    await checked(env, ['rm', '/etc/w6-scan-control']);
    const clean = JSON.parse(await checked(env, scan));
    expect(clean).toMatchObject({ files: [], environments: [] });
    expect(clean.filesRead).toBeGreaterThan(0);
    expect(clean.environmentsRead).toBeGreaterThan(0);
    expect(clean.unreadable).toContain('/workspace/unreadable');
  });

  it('rejects file operations through a workspace symlink to /etc', async () => {
    const { env } = await fixture();
    await env.file.write(workspace('known'), Buffer.from('workspace content'));
    const readKnown = async () => Buffer.from(await env.file.read(workspace('known'))).toString();
    expect(await readKnown()).toBe('workspace content');
    await checked(env, ['ln', '-s', '/etc', '/workspace/x']);
    await expect(env.file.read(workspace('x/passwd'))).rejects.toThrow(/\(os error (?:20|40)\)$/u);
    expect(await readKnown()).toBe('workspace content');
  });

  it('writes and reads back a file of the largest size a file request carries', async () => {
    const { env } = await fixture();
    // envd's MAX_READ: the reply frame is larger than the socket buffer, so envd waits for room while it writes.
    const bytes = Buffer.alloc(64 * 2 ** 20, 'r');
    bytes.write('end', bytes.length - 3);
    await env.file.write(workspace('largest'), bytes);
    expect(Buffer.from(await env.file.read(workspace('largest'))).equals(bytes)).toBe(true);
    expect(await checked(env, ['stat', '-c', '%s', '/workspace/largest'])).toBe(String(bytes.length));
  });

  it('freezes pending command input until resume', async () => {
    const { env, dir } = await fixture();
    const observer = await fixture();
    const task = env.exec(['sh', '-c', 'echo ready; read -r line && printf %s "$line" > progress'], { cwd: '/workspace', env: {}, stdin: true });
    const output = task.stdout.iterator({ destroyOnReturn: false });
    expect((await output.next()).value.toString().trim()).toBe('ready');
    await output.return?.();
    await env.pause();
    task.stdin!.end('continued\n');
    expect(await checked(observer.env, ['echo', 'running'])).toBe('running');
    await expect(readFile(join(dir, 'progress'))).rejects.toMatchObject({ code: 'ENOENT' });
    await env.resume();
    expect(await task.exit).toBe(0);
    expect(await readFile(join(dir, 'progress'), 'utf8')).toBe('continued');
  });

  it('reattaches after the controller exits, preserves its background command and opens a new Chromium CDP session', async () => {
    const dir = await mkdtemp(join(workspaceBase, 'w6-restart-'));
    const id = basename(dir);
    await chmod(dir, 0o2770);
    onTestFinished(async () => { await rm(dir, { recursive: true }); });
    const module = join(scratch, 'pause.mjs');
    await build({ stdin: { contents: `
      import {RunscDriver} from './server/src/env/runscDriver';
      import {environmentLimits} from './server/src/env/driver';
      import {cdpTransport} from './server/src/worker/hosts/nodeBrowserLifecycle';
      import {chromium} from 'playwright-core';
      import {once} from 'node:events';
      import {totalmem} from 'node:os';
      const [id,imageVersion]=process.argv.slice(2);
      const env=await new RunscDriver().create(id,{workspace:{kind:'empty',id},imageVersion,imageKind:'task',limits:environmentLimits(totalmem())});
      try {
        await env.file.write({root:'home',path:'before-pause'},Buffer.from('retained'));
        const browser=await chromium.connectOverCDP(cdpTransport(env.cdp()),{noDefaults:true,artifactsDir:process.argv[4],timeout:30000});
        await browser.newPage();
        const command=env.exec(['sh','-c','echo $$; exec cat'],{cwd:'/workspace',env:{},stdin:true});
        const [pid]=await once(command.stdout,'data');
        await env.file.write({root:'home',path:'background-pid'},pid);
        await env.pause();
        process.kill(process.pid,'SIGKILL');
      } finally { await env.destroy(); }
    `, resolveDir: process.cwd() }, outfile: module, platform: 'node', bundle: true, packages: 'external', format: 'esm' });
    await expect(execFileAsync(process.execPath, [module, id, imageVersion, scratch])).rejects.toMatchObject({ signal: 'SIGKILL' });
    const reopened = await driver.open(id);
    onTestFinished(async () => { await reopened.destroy(); });
    let completed = false;
    const saved = reopened.file.read(home('before-pause')).then(bytes => { completed = true; return bytes; });
    const observer = await fixture();
    expect(await checked(observer.env, ['echo', 'running'])).toBe('running');
    expect(completed).toBe(false);
    await reopened.resume();
    expect(Buffer.from(await saved).toString()).toBe('retained');
    const pid = Buffer.from(await reopened.file.read(home('background-pid'))).toString().trim();
    expect(pid).toMatch(/^\d+$/u);
    expect(await checked(reopened, ['kill', '-0', pid])).toBe('');
    expect((await run(reopened, ['pgrep', '-u', '1001', '-f', '--', '--remote-debugging-pipe'])).code).toBe(1);
    const browser = await chromium.connectOverCDP(cdpTransport(reopened.cdp()), { noDefaults: true, artifactsDir: scratch, timeout: 30_000 });
    try {
      const page = await browser.newPage();
      await page.setContent('<title>Reattached</title>');
      expect(await page.title()).toBe('Reattached');
    } finally { await browser.close(); }
  });

  it('retains installed Python packages and home files after reclaim and recreation', async () => {
    const f = await fixture();
    await checked(f.env, ['pip', 'install', '--no-index', '--no-deps', 'http://w6.test/' + wheelName]);
    await f.env.file.write(home('saved'), Buffer.from('persisted'));
    await checked(f.env, ['sh', '-c', 'echo config > /etc/w6-probe && echo installed > /usr/share/w6-probe']);
    await f.env.reclaim();
    const restored = await f.recreate();
    expect(await checked(restored, ['python', '-c', 'import w6probe; print(w6probe.value)'])).toBe('42');
    expect(Buffer.from(await restored.file.read(home('saved'))).toString()).toBe('persisted');
    expect(await checked(restored, ['cat', '/etc/w6-probe', '/usr/share/w6-probe'])).toBe('config\ninstalled');
  });

  it('keeps its mount points and its agent whatever the task tries, and is recreated inside its own root', { timeout: 600_000 }, async () => {
    const f = await fixture();
    const other = await fixture();
    const hostEntries = async () => ({ root: (await readdir('/')).sort(), etc: (await readdir('/etc')).sort() });
    const before = await hostEntries();
    // The overlay root refuses to rename a directory of the image (redirect_dir=off), a mount point cannot be
    // removed or moved, and the agent and the skills folder lie in directories of root outside the task's root,
    // so no step can take any of them out of its place.
    const attempts = [
      'import errno, json, os',
      'def attempt(action, *paths):',
      '    try: getattr(os, action)(*paths)',
      '    except OSError as error: return errno.errorcode[error.errno]',
      '    return "done"',
      'print(json.dumps({',
      '    "rename /usr/local/bin": attempt("rename", "/usr/local/bin", "/usr/local/bin-moved"),',
      '    "rename /opt": attempt("rename", "/opt", "/opt-moved"),',
      '    "remove /usr/local/bin/envd": attempt("remove", "/usr/local/bin/envd"),',
      '    "rename /usr/local/bin/envd": attempt("rename", "/usr/local/bin/envd", "/usr/local/bin/envd-moved"),',
      '    "rmdir /workspace": attempt("rmdir", "/workspace"),',
      '    "rename /workspace": attempt("rename", "/workspace", "/workspace-moved"),',
      '    "rename /opt/abu-skills": attempt("rename", "/opt/abu-skills", "/opt/abu-skills-moved"),',
      '}))',
    ].join('\n');
    expect(JSON.parse(await checked(f.env, ['python', '-c', attempts]))).toEqual({
      'rename /usr/local/bin': 'EXDEV', 'rename /opt': 'EXDEV',
      'remove /usr/local/bin/envd': 'EACCES', 'rename /usr/local/bin/envd': 'EACCES',
      'rmdir /workspace': 'EBUSY', 'rename /workspace': 'EBUSY', 'rename /opt/abu-skills': 'EACCES',
    });
    expect(await checked(f.env, ['/usr/bin/stat', '-c', '%F', '/workspace', '/opt/abu-skills', '/usr/local/bin/envd']))
      .toBe('directory\ndirectory\nregular file');
    expect(await checked(f.env, ['/bin/sh', '-c', 'echo running'])).toBe('running');
    await f.env.reclaim();
    const restored = await f.recreate();
    expect(await checked(restored, ['/usr/bin/id', '-u'])).toBe('1000');
    expect(await checked(restored, ['/usr/bin/stat', '-c', '%F', '/workspace', '/opt/abu-skills', '/usr/local/bin/envd']))
      .toBe('directory\ndirectory\nregular file');
    await restored.file.write(workspace('w6-agent-marker'), Buffer.from('inside'));
    await checked(restored, ['/bin/sh', '-c', 'echo task > /workspace/w6-task-marker']);
    expect(await readFile(join(f.dir, 'w6-agent-marker'), 'utf8')).toBe('inside');
    expect(await readFile(join(f.dir, 'w6-task-marker'), 'utf8')).toBe('task\n');
    // The agent at its path is the installed program, and the task cannot change or remove it.
    expect(await checked(restored, ['/bin/sh', '-c', 'head -c 4 /usr/local/bin/envd | od -An -tx1'])).toBe('7f 45 4c 46');
    for (const command of ['echo changed > /usr/local/bin/envd', 'rm /usr/local/bin/envd', 'chmod 777 /usr/local/bin/envd']) {
      expect((await run(restored, ['/bin/sh', '-c', command])).code, command).toBeGreaterThan(0);
    }
    expect((await run(restored, ['/bin/sh', '-c', 'echo changed > /opt/abu-skills/w6-skill'])).code).toBeGreaterThan(0);
    expect(await hostEntries()).toEqual(before);
    expect(await checked(other.env, ['/bin/sh', '-c', 'echo ok && ls /workspace'])).toBe('ok');
  });

  it('recreates and deletes an environment at the same cost whatever tree the task left in its root', { timeout: 900_000 }, async () => {
    const f = await fixture();
    const other = await fixture();
    // In its home the task leaves a tree deeper than a process may hold directories open, beside many files.
    // It grows at its top, so every path the task names stays short. The sandbox holds each level it made
    // open, up to the limit of the service (65536), so the tree takes two sandboxes.
    const deepen = 'for i in range(35000): os.mkdir("top"); os.rename("d", "top/d"); os.rename("top", "d")';
    await checked(f.env, ['python', '-c', [
      'import os', 'os.makedirs("/home/abu/deep/d")', 'os.chdir("/home/abu/deep")',
      'for i in range(200000): open("f%d" % i, "w").close()', deepen,
    ].join('\n')]);
    await f.env.reclaim();
    const second = await f.recreate();
    await checked(second, ['python', '-c', ['import os', 'os.chdir("/home/abu/deep")', deepen].join('\n')]);
    await second.reclaim();
    const requests: number[] = [];
    let recreating = true;
    const watching = (async () => {
      while (recreating) {
        const started = performance.now();
        await other.env.memoryCurrent();
        requests.push(performance.now() - started);
      }
    })();
    const started = performance.now();
    const restored = await f.recreate();
    const recreated = performance.now() - started;
    recreating = false;
    await watching;
    expect(recreated).toBeLessThan(15_000);
    expect(Math.max(...requests)).toBeLessThan(5_000);
    expect(await checked(restored, ['/bin/sh', '-c', 'head -c 4 /usr/local/bin/envd | od -An -tx1'])).toBe('7f 45 4c 46');
    // The home keeps the tree across recreation, and no mount point needed restoring.
    expect(await checked(restored, ['/bin/sh', '-c', 'ls -f /home/abu/deep | wc -l'])).toBe('200003');
    expect(await checked(restored, ['/bin/sh', '-c', 'ls -a /usr/local/bin | grep -c "^\\.abu-replaced-" || true'])).toBe('0');
    const removing = performance.now();
    await restored.destroy();
    expect(performance.now() - removing).toBeLessThan(15_000);
    expect(existsSync(join('/var/lib/abu/envs', f.id))).toBe(false);
    expect(await checked(other.env, ['/bin/sh', '-c', 'echo ok'])).toBe('ok');
    // The identifier is free at once, while the old bundle is still being deleted.
    expect(await checked(await f.recreate(), ['/bin/sh', '-c', 'test ! -e /home/abu/deep && echo empty'])).toBe('empty');
  });

  it('enforces the 64 MiB upper directory project quota', async context => {
    const mount = await execFileAsync('findmnt', ['-no', 'OPTIONS', '-T', '/var/lib/abu/envs']);
    context.skip(!/(?:^|,)(?:pquota|prjquota)(?:,|$)/u.test(mount.stdout.trim()), 'Filesystem has no project quotas');
    const { env } = await fixture(64 * 2 ** 20);
    const result = await run(env, ['dd', 'if=/dev/zero', 'of=/home/abu/quota', 'bs=1M', 'count=65', 'conv=fsync']);
    expect(result.code).toBeGreaterThan(0);
    expect(result.stderr).toMatch(/quota exceeded|No space left/iu);
  });

  it('measures the writable layer and the task folder by their project quota usage, removed files a task still holds open included', async context => {
    const mount = await execFileAsync('findmnt', ['-no', 'OPTIONS', '-T', '/var/lib/abu/envs']);
    context.skip(!/(?:^|,)(?:pquota|prjquota)(?:,|$)/u.test(mount.stdout.trim()), 'Filesystem has no project quotas');
    const ended: Promise<string>[] = [];
    // Hooks run last registered first: this one runs once the fixture's environment is deleted,
    // which ends the holder.
    onTestFinished(async () => { expect(await Promise.all(ended)).toEqual(['Environment disconnected']); });
    const { env, id } = await fixture();
    const before = await envctlUsage({ envId: id });
    expect(before.includesWorkspace).toBe(true);
    const holder = env.exec(['sh', '-c', [
      'exec 3>/home/abu/held 4>/workspace/held',
      'dd if=/dev/zero bs=1M count=8 conv=fsync >&3 2>/dev/null', 'dd if=/dev/zero bs=1M count=8 conv=fsync >&4 2>/dev/null',
      'rm /home/abu/held /workspace/held', 'echo ready', 'exec sleep 600',
    ].join('; ')], { cwd: '/workspace', env: {} });
    ended.push(holder.exit.then(code => `exit ${code}`, (error: Error) => error.message));
    await new Promise<void>(resolve => holder.stdout.on('data', (chunk: Buffer) => { if (chunk.toString().includes('ready')) resolve(); }));
    expect((await envctlUsage({ envId: id })).bytes - before.bytes).toBeGreaterThanOrEqual(16 * 2 ** 20);
  });

  it('installs apt, pip and npm packages and runs HTTPS Git, curl and Node fetch through the proxy', async () => {
    const { env, id } = await fixture();
    await env.file.write(home('cert.pem'), packages.cert);
    await env.file.write(home('w6.list'), Buffer.from('deb [trusted=yes] http://w6.test/apt ./\n'));
    const apt = ['apt-get', '-o', 'Dir::Etc::sourcelist=/home/abu/w6.list', '-o', 'Dir::Etc::sourceparts=-'];
    await checked(env, [...apt, 'update']);
    const install = await run(env, [...apt, 'install', '-y', 'w6probe']);
    expect(install.code, install.stderr).toBe(0);
    expect(install.stdout + install.stderr).not.toContain('Permission denied');
    expect(await checked(env, ['dpkg-query', '-W', 'w6probe'])).toContain('1.0');
    expect(await checked(env, ['cat', ...debPaths.map(path => '/' + path)])).toBe(debPaths.map(() => 'w6-debian').join('\n'));
    expect(await checked(env, ['cat', '/var/log/dpkg.log'])).toContain('status installed w6probe:all 1.0');
    await checked(env, [...apt, 'remove', '-y', 'w6probe']);
    expect((await run(env, ['ls', ...debPaths.map(path => '/' + path)])).code).toBeGreaterThan(0);
    const requests = () => packages.takeRequests(id);
    expect(requests()).toContain('http /apt/w6probe.deb');
    await checked(env, ['pip', 'install', '--no-index', '--no-deps', 'http://w6.test/' + wheelName]);
    expect(await checked(env, ['python', '-c', 'import w6probe; print(w6probe.value)'])).toBe('42');
    expect(requests()).toContain('http /' + wheelName);
    await checked(env, ['npm', 'install', '--prefix', '/home/abu/w6-npm', '--no-audit', '--no-fund', 'http://w6.test/npm.tgz']);
    expect(await checked(env, ['node', '-p', 'require("/home/abu/w6-npm/node_modules/w6probe")'])).toBe('w6-npm');
    expect(requests()).toContain('http /npm.tgz');
    await checked(env, ['git', 'clone', 'https://w6.test/repo.git', '/home/abu/w6-repo'], { GIT_SSL_CAINFO: '/home/abu/cert.pem' });
    expect(await checked(env, ['git', '-C', '/home/abu/w6-repo', 'rev-parse', 'HEAD'])).toBe(packages.commit);
    expect(await checked(env, ['cat', '/home/abu/w6-repo/payload'])).toBe('w6-git');
    expect(requests()).toContain('https /repo.git/info/refs');
    expect(await checked(env, ['curl', '-fsS', 'http://w6.test/curl-http'])).toBe('curl-http');
    expect(requests()).toEqual(['http /curl-http']);
    expect(await checked(env, ['curl', '--cacert', '/home/abu/cert.pem', '-fsS', 'https://w6.test/curl-https'])).toBe('curl-https');
    expect(requests()).toEqual(['https /curl-https']);
    expect(await checked(env, ['node', '-e', 'console.log(await (await fetch("http://w6.test/node")).text())'])).toBe('node');
    expect(requests()).toEqual(['http /node']);
    const domains = takeEgressDomains(id);
    expect(Object.keys(domains)).toEqual(['w6.test']);
    expect(domains['w6.test']).toBeGreaterThanOrEqual(7);
  });
});
