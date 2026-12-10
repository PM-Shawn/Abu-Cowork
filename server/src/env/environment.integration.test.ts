import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { totalmem } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { text } from 'node:stream/consumers';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { environmentLimits, type EnvHandle } from './driver';
import { takeEgressDomains } from './egressProxy';
import { packageFixture, wheelName } from './packageFixture';
import { envctlSocket, RunscDriver } from './runscDriver';

const execFileAsync = promisify(execFile);
const workspaceBase = '/var/lib/abu/workspaces';
const home = (path: string) => ({ root: 'home' as const, path });
const workspace = (path: string) => ({ root: 'workspace' as const, path });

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

const installed = process.platform === 'linux' && (Boolean(process.env.ABU_TEST_IMAGE_VERSION) || existsSync(envctlSocket));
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

  it('isolates files and processes between two environments', async () => {
    const a = await fixture(), b = await fixture();
    await a.env.file.write(workspace('first'), Buffer.from('private'));
    await b.env.file.write(workspace('second'), Buffer.from('private'));
    for (const [owner, other, missing] of [[a, b, 'first'], [b, a, 'second']] as const) {
      await expect(other.env.file.read(workspace(missing))).rejects.toThrow();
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
    const { env, opts } = await fixture();
    const observer = await fixture();
    const oomKills = async () => {
      const events = await readFile('/sys/fs/cgroup/system.slice/abu-envctl.service/memory.events', 'utf8');
      const value = /^oom_kill (\d+)$/mu.exec(events);
      if (!value) throw new Error('Missing oom_kill counter');
      return Number(value[1]);
    };
    const before = await oomKills();
    expect(await env.memoryCurrent()).toBeGreaterThan(0);
    const allocation = 'import sys; blocks = [bytearray(1024*1024) for _ in range(int(sys.argv[1]) + 16)]';
    const result = await run(env, ['python3', '-c', allocation, String(Math.ceil(opts.limits.memoryBytes / 2 ** 20))])
      .then(result => result, (error: Error) => ({ code: null, stderr: error.message }));
    if (result.code === 1) expect(result.stderr).toContain('MemoryError');
    else {
      expect([137, null]).toContain(result.code);
      expect(await oomKills()).toBeGreaterThan(before);
    }
    expect(await checked(observer.env, ['echo', 'running'])).toBe('running');
  });

  it.each(['169.254.169.254', '127.0.0.1', '11.22.33.7'])('refuses the protected address %s', async address => {
    const { env } = await fixture();
    expect(await checked(env, ['curl', '--noproxy', '', '-sS', '-o', '/dev/null', '-w', '%{http_code}', 'http://' + address])).toBe('403');
  });

  it('keeps the daemon model key outside task files and process environments', async () => {
    const secret = 'w6-fixture-credential';
    vi.stubEnv('ABU_TEST_MODEL_KEY', secret);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const other = await fixture();
    await writeFile(join(other.dir, 'model-key'), secret);
    const { env } = await fixture();
    expect((await run(env, ['test', '-e', join(other.dir, 'model-key')])).code).toBe(1);
    const command = 'import glob,os,sys; needle=sys.argv[1].encode(); paths=glob.glob("/proc/[0-9]*/environ"); ' +
      'paths += [os.path.join(root,n) for base in ["/workspace","/home/abu"] for root,_,names in os.walk(base) for n in names]; ' +
      'print(any(needle in open(p,"rb").read() for p in paths if os.access(p,os.R_OK)))';
    expect(await checked(env, ['python3', '-c', command, secret])).toBe('False');
  });

  it('rejects file operations through a workspace symlink to /etc', async () => {
    const { env } = await fixture();
    await checked(env, ['ln', '-s', '/etc', '/workspace/x']);
    await expect(env.file.read(workspace('x/passwd'))).rejects.toThrow();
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

  it('opens a paused environment after the controlling process exits', async () => {
    const dir = await mkdtemp(join(workspaceBase, 'w6-restart-'));
    const id = basename(dir);
    await chmod(dir, 0o770);
    onTestFinished(async () => { await rm(dir, { recursive: true }); });
    const module = join(scratch, 'pause.mjs');
    await build({ stdin: { contents: `
      import {RunscDriver} from './server/src/env/runscDriver';
      import {environmentLimits} from './server/src/env/driver';
      import {totalmem} from 'node:os';
      const [id,imageVersion]=process.argv.slice(2);
      const env=await new RunscDriver().create(id,{workspace:{kind:'empty',id},imageVersion,limits:environmentLimits(totalmem())});
      await env.file.write({root:'home',path:'before-pause'},Buffer.from('retained'));
      await env.pause();
      process.exit(0);
    `, resolveDir: process.cwd() }, outfile: module, platform: 'node', bundle: true, format: 'esm' });
    await execFileAsync(process.execPath, [module, id, imageVersion]);
    const reopened = await driver.open(id);
    onTestFinished(async () => { await reopened.destroy(); });
    let completed = false;
    const saved = reopened.file.read(home('before-pause')).then(bytes => { completed = true; return bytes; });
    const observer = await fixture();
    expect(await checked(observer.env, ['echo', 'running'])).toBe('running');
    expect(completed).toBe(false);
    await reopened.resume();
    expect(Buffer.from(await saved).toString()).toBe('retained');
  });

  it('retains installed Python packages and home files after reclaim and recreation', async () => {
    const f = await fixture();
    await checked(f.env, ['pip', 'install', '--no-index', '--no-deps', 'http://w6.test/' + wheelName]);
    await f.env.file.write(home('saved'), Buffer.from('persisted'));
    await f.env.reclaim();
    const restored = await f.recreate();
    expect(await checked(restored, ['python', '-c', 'import w6probe; print(w6probe.value)'])).toBe('42');
    expect(Buffer.from(await restored.file.read(home('saved'))).toString()).toBe('persisted');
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
    await checked(env, ['pip', 'install', '--no-index', '--no-deps', 'http://w6.test/' + wheelName]);
    await checked(env, ['npm', 'install', '--prefix', '/home/abu/w6-npm', '--no-audit', '--no-fund', 'http://w6.test/npm.tgz']);
    await checked(env, ['git', 'clone', 'https://w6.test/repo.git', '/home/abu/w6-repo'], { GIT_SSL_CAINFO: '/home/abu/cert.pem' });
    expect(await checked(env, ['curl', '-fsS', 'http://w6.test/ok'])).toBe('w6-ok');
    expect(await checked(env, ['curl', '--cacert', '/home/abu/cert.pem', '-fsS', 'https://w6.test/ok'])).toBe('w6-ok');
    expect(await checked(env, ['node', '-e', 'console.log(await (await fetch("http://w6.test/ok")).text())'])).toBe('w6-ok');
    const domains = takeEgressDomains(id);
    expect(Object.keys(domains)).toEqual(['w6.test']);
    expect(domains['w6.test']).toBeGreaterThanOrEqual(7);
  });
});
