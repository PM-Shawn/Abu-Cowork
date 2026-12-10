import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { hostname, totalmem } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { text } from 'node:stream/consumers';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { environmentLimits, type EnvHandle } from './driver';
import { takeEgressDomains } from './egressProxy';
import { packageFixture, wheelName } from './packageFixture';
import { envctlSocket, RunscDriver } from './runscDriver';
import { selectEnvDriver, selectProbeDriver } from './select';
import { serverConnectorProbe } from '../daemon/connectors';
import { cdpTransport } from '../worker/hosts/nodeBrowserLifecycle';

const execFileAsync = promisify(execFile);
const workspaceBase = '/var/lib/abu/workspaces';
const home = (path: string) => ({ root: 'home' as const, path });
const workspace = (path: string) => ({ root: 'workspace' as const, path });
const scanner = fileURLToPath(new URL('./markerScan.py', import.meta.url));

it.runIf(process.platform === 'linux' && Boolean(process.env.ABU_CONNECTOR_IMAGE_VERSION))(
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
    const probe = serverConnectorProbe({ dataDir: '/var/lib/abu' }, async (signal, remaining) => {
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
    const env = await selectEnvDriver().create(id, { workspace: { kind: 'upload', id }, imageVersion,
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
    const opts = { workspace: { kind: 'empty' as const, id }, imageVersion, limits: { ...environmentLimits(totalmem()), upperBytes } };
    let env: EnvHandle | undefined;
    onTestFinished(async () => {
      if (env) await env.destroy();
      await rm(dir, { recursive: true });
      takeEgressDomains(id);
    });
    await chmod(dir, 0o770);
    env = await driver.create(id, opts);
    return { dir, id, env, opts, recreate: async () => env = await driver.create(id, opts) };
  }

  it('starts as uid 1000 and can list the 0755 overlay root', async () => {
    const { env } = await fixture();
    expect(await checked(env, ['id', '-u'])).toBe('1000');
    expect(await checked(env, ['ls', '/'])).toContain('workspace');
    expect(await checked(env, ['stat', '-c', '%a', '/'])).toBe('755');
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
    const cgroup = join('/sys/fs/cgroup/system.slice/abu-envctl.service', id);
    expect((await readFile(join(cgroup, 'memory.max'), 'utf8')).trim()).toBe(String(opts.limits.memoryBytes));
    const oomKills = async () => {
      const events = await readFile(join(cgroup, 'memory.events'), 'utf8');
      const value = /^oom_kill (\d+)$/mu.exec(events);
      if (!value) throw new Error('Missing oom_kill counter');
      return Number(value[1]);
    };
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
    await chmod(dir, 0o770);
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
      const env=await new RunscDriver().create(id,{workspace:{kind:'empty',id},imageVersion,limits:environmentLimits(totalmem())});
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

  it('enforces the 64 MiB upper directory project quota', async context => {
    const mount = await execFileAsync('findmnt', ['-no', 'OPTIONS', '-T', '/var/lib/abu/envs']);
    context.skip(!/(?:^|,)(?:pquota|prjquota)(?:,|$)/u.test(mount.stdout.trim()), 'Filesystem has no project quotas');
    const { env } = await fixture(64 * 2 ** 20);
    const result = await run(env, ['dd', 'if=/dev/zero', 'of=/home/abu/quota', 'bs=1M', 'count=65', 'conv=fsync']);
    expect(result.code).toBeGreaterThan(0);
    expect(result.stderr).toMatch(/quota exceeded|No space left/iu);
  });

  it('installs apt, pip and npm packages and runs HTTPS Git, curl and Node fetch through the proxy', async () => {
    const { env, id } = await fixture();
    await env.file.write(home('cert.pem'), packages.cert);
    await env.file.write(home('w6.list'), Buffer.from('deb [trusted=yes] http://w6.test/apt ./\n'));
    const apt = ['apt-get', '-o', 'Dir::Etc::sourcelist=/home/abu/w6.list', '-o', 'Dir::Etc::sourceparts=-'];
    await checked(env, [...apt, 'update']);
    await checked(env, [...apt, 'install', '-y', 'w6probe']);
    expect(await checked(env, ['dpkg-query', '-W', 'w6probe'])).toContain('1.0');
    expect(await checked(env, ['cat', '/usr/share/w6probe/payload'])).toBe('w6-debian');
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
