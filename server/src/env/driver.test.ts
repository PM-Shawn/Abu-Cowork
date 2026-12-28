import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { testDir } from '../testing/fixtures';
import { DockerDriver } from './dockerDriver';
import { RunscDriver } from './runscDriver';
import { setTaskFolderGrant } from './taskFolders';
import { describe, expect, it } from 'vitest';
import { connectorEnvironmentLimits, environmentId, environmentLimits, proxyEnvironment, validateLimits } from './driver';
import { dockerCreateArgs, taskRuntime } from './dockerDriver';
import { decodeFrames, encodeFrame } from './frames';
import { permittedAddresses } from './egressProxy';

const gib = 2 ** 30;

describe('environment limits and launch arguments', () => {
  it.each(['docker', 'runsc'])('owns the temporary connector mount sources for %s', async kind => {
    const dir = testDir();
    try {
      mkdirSync(join(dir.path, 'workspaces'));
      // Only envctl needs traversal rights for the runsc bundle parent.
      mkdirSync(join(dir.path, 'envs'), { mode: kind === 'docker' ? 0o700 : 0 });
      const workspace = join(dir.path, 'workspaces', 'probe');
      const bundle = join(dir.path, 'envs', 'probe');
      const driver = kind === 'runsc' ? new RunscDriver() : new DockerDriver('runc', 4 * gib, false, { volume: 'data' }, 'socket');
      await driver.withProbeDirectories(dir.path, 'probe', async () => {
        expect(existsSync(workspace)).toBe(true);
        expect(statSync(workspace).mode & 0o7777).toBe(0o2770);
        expect(existsSync(join(bundle, 'skills'))).toBe(kind === 'docker');
        mkdirSync(join(workspace, 'cache'));
        writeFileSync(join(workspace, 'cache', 'state'), 'x');
      });
      expect(existsSync(workspace)).toBe(false);
      expect(existsSync(bundle)).toBe(false);
    } finally {
      chmodSync(join(dir.path, 'envs'), 0o700);
      dir.remove();
    }
  });
  it('gives a runsc probe folder setgid mode and waits for grant completion before removing it', async () => {
    const dir = testDir();
    const order: string[] = [];
    let gate = Promise.withResolvers<void>();
    let entered = Promise.withResolvers<void>();
    setTaskFolderGrant(async (dataDir, root, id) => {
      expect(existsSync(join(dataDir, root, id))).toBe(true);
      order.push(`grant:start:${root}/${id}`);
      entered.resolve();
      await gate.promise;
      expect(existsSync(join(dataDir, root, id))).toBe(true);
      order.push(`grant:end:${root}/${id}`);
    });
    try {
      mkdirSync(join(dir.path, 'envs'), { mode: 0 });
      const driver = new RunscDriver();
      const probePath = join(dir.path, 'workspaces', 'probe');
      const runDone = driver.withProbeDirectories(dir.path, 'probe', async () => {
        const folder = statSync(probePath);
        expect(folder.mode & 0o7777).toBe(0o2770);
        if (process.platform === 'linux') expect(folder.gid).toBe(process.getegid!());
        mkdirSync(join(probePath, 'cache'));
        writeFileSync(join(probePath, 'cache', 'state'), 'x');
        expect(order).toEqual([]);
      }).then(() => { order.push('removed:probe'); });
      await entered.promise;
      await Promise.resolve();
      expect(existsSync(probePath)).toBe(true);
      gate.resolve();
      await runDone;
      expect(existsSync(probePath)).toBe(false);
      expect(order).toEqual([
        'grant:start:workspaces/probe',
        'grant:end:workspaces/probe',
        'removed:probe',
      ]);

      // Leftover folder removal on daemon startup uses the same grant-then-remove order.
      order.length = 0;
      gate = Promise.withResolvers<void>();
      entered = Promise.withResolvers<void>();
      const leftover = join(dir.path, 'workspaces', 'connector-left');
      mkdirSync(join(leftover, 'cache'), { recursive: true });
      writeFileSync(join(leftover, 'cache', 'state'), 'x');
      const removeDone = driver.removeProbeDirectory(join(dir.path, 'workspaces'), 'connector-left')
        .then(() => { order.push('removed:connector-left'); });
      await entered.promise;
      await Promise.resolve();
      expect(existsSync(leftover)).toBe(true);
      gate.resolve();
      await removeDone;
      expect(existsSync(leftover)).toBe(false);
      expect(order).toEqual([
        'grant:start:workspaces/connector-left',
        'grant:end:workspaces/connector-left',
        'removed:connector-left',
      ]);
    } finally {
      setTaskFolderGrant(undefined);
      chmodSync(join(dir.path, 'envs'), 0o700);
      dir.remove();
    }
  });
  it('leaves the probe folder intact and rethrows when grant fails', async () => {
    const dir = testDir();
    setTaskFolderGrant(async () => { throw new Error('envctl grant denied'); });
    try {
      mkdirSync(join(dir.path, 'envs'), { mode: 0 });
      const driver = new RunscDriver();
      const probePath = join(dir.path, 'workspaces', 'probe-fail');
      await expect(driver.withProbeDirectories(dir.path, 'probe-fail', async () => {
        writeFileSync(join(probePath, 'note'), 'x');
      })).rejects.toThrow('envctl grant denied');
      expect(existsSync(probePath)).toBe(true);

      const leftover = join(dir.path, 'workspaces', 'connector-fail');
      mkdirSync(leftover, { recursive: true });
      await expect(driver.removeProbeDirectory(join(dir.path, 'workspaces'), 'connector-fail'))
        .rejects.toThrow('envctl grant denied');
      expect(existsSync(leftover)).toBe(true);
    } finally {
      setTaskFolderGrant(undefined);
      chmodSync(join(dir.path, 'envs'), 0o700);
      dir.remove();
    }
  });
  it('rethrows when rm fails to remove a probe directory', async () => {
    const dir = testDir();
    const locked = join(dir.path, 'workspaces', 'connector-locked', 'cache');
    try {
      const driver = new RunscDriver();
      await expect(driver.removeProbeDirectory(join(dir.path, 'workspaces'), 'connector-missing'))
        .rejects.toMatchObject({ code: 'ENOENT' });

      if (typeof process.getuid === 'function' && process.getuid() !== 0) {
        mkdirSync(locked, { recursive: true });
        writeFileSync(join(locked, 'state'), 'x');
        chmodSync(locked, 0o555);
        await expect(driver.removeProbeDirectory(join(dir.path, 'workspaces'), 'connector-locked'))
          .rejects.toThrow();
        expect(existsSync(join(dir.path, 'workspaces', 'connector-locked'))).toBe(true);
      }
    } finally {
      if (existsSync(locked)) chmodSync(locked, 0o755);
      dir.remove();
    }
  });
  it('gives connector environments 1 CPU and 1 GiB memory, separate from task limits', () => {
    expect(connectorEnvironmentLimits()).toEqual({ cpus: 1, pids: 1024, memoryBytes: gib, upperBytes: 20 * gib });
    validateLimits(connectorEnvironmentLimits(), 4 * gib, 'connector');
    expect(() => validateLimits(environmentLimits(4 * gib), 4 * gib, 'connector')).toThrow();
    expect(() => validateLimits(connectorEnvironmentLimits(), 4 * gib, 'task')).toThrow();
  });
  it('reserves one GiB for the host and caps each task at four GiB', () => {
    expect(environmentLimits(3 * gib)).toEqual({ cpus: 2, memoryBytes: 2 * gib, pids: 1024, upperBytes: 20 * gib });
    expect(environmentLimits(8 * gib).memoryBytes).toBe(4 * gib);
    for (const total of [0, gib, -1, NaN, Infinity, 1.5]) expect(() => environmentLimits(total)).toThrow();
  });
  it('uses persistent overlay writes and disables external networking', () => {
    const args = dockerCreateArgs('task-1', 'runsc', 'v1', 'task', { kind: 'upload', id: 'files' }, 3 * gib, true);
    for (const option of ['--pids-limit=1024', '--network=none', '--cpus=2', '--memory=2147483648', '--memory-swap=2147483648', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--storage-opt=size=20g']) expect(args).toContain(option);
    expect(args.join(' ')).toContain('/var/lib/abu/workspaces/files');
    expect(args.join(' ')).toContain('/opt/abu-skills,readonly');
    for (const flag of ['--user=0:0', '--cap-add=SETUID', '--cap-add=SETGID', '--cap-add=KILL']) expect(args).toContain(flag);
  });
  it('creates environments from the images installed with the server and never pulls one', () => {
    const args = dockerCreateArgs('task-1', 'runc', 'v1', 'task', { kind: 'empty', id: 'files' }, 3 * gib, false);
    expect(args).toContain('--pull=never');
    expect(args.indexOf('--pull=never')).toBeLessThan(args.indexOf('abu-task:v1'));
  });
  it('requires the selected runtime and mounts only the workspace subdirectory of a named volume', () => {
    expect(taskRuntime('runsc', ['runc', 'runsc'])).toBe('runsc');
    expect(() => taskRuntime('runsc', ['runc'])).toThrow();
    expect(() => taskRuntime('other', ['other'])).toThrow();
    const args = dockerCreateArgs('task-1', 'runc', 'v1', 'task', { kind: 'cloudFolder', id: 'shared' }, 8 * gib, false, { volume: 'abu-data' });
    expect(args).toContain('type=volume,src=abu-data,volume-subpath=cloud-folders/shared,volume-nocopy,dst=/workspace');
    expect(args).not.toContain('--storage-opt=size=20g');
  });
  it('sets both spellings for each proxy and enables Node fetch', () => {
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'] as const) {
      expect(proxyEnvironment[key]).toBe(proxyEnvironment[key.toLowerCase() as keyof typeof proxyEnvironment]);
    }
    expect(proxyEnvironment.http_proxy).toBe('http://127.0.0.1:3128');
    expect(proxyEnvironment.NODE_USE_ENV_PROXY).toBe('1');
  });
  it('keeps the server volume subpath for both task mounts', () => {
    const args = dockerCreateArgs('task', 'runsc', 'v1', 'task', { kind: 'upload', id: 'files' }, 3 * gib, false,
      { volume: 'abu-data', subpath: 'servers/one' });
    expect(args).toContain('type=volume,src=abu-data,volume-subpath=servers/one/workspaces/files,volume-nocopy,dst=/workspace');
    expect(args).toContain('type=volume,src=abu-data,volume-subpath=servers/one/envs/task/skills,dst=/opt/abu-skills,readonly');
    expect(args).toContain('type=volume,src=abu-data,volume-subpath=servers/one/images/v1/envd,dst=/usr/local/bin/envd,readonly');
  });
  it('starts every container with the agent kept beside the image, mounted read-only', () => {
    const args = dockerCreateArgs('task', 'runc', 'v1', 'task', { kind: 'upload', id: 'files' }, 3 * gib, false, { hostDirectory: '/srv/abu' });
    expect(args).toContain('type=bind,src=/srv/abu/images/v1/envd,dst=/usr/local/bin/envd,readonly');
    expect(args.filter(arg => arg === '--mount')).toHaveLength(3);
  });
  it('starts a task in the task image and a connector in the connector image with 1 CPU and 1 GiB memory', () => {
    const workspace = { kind: 'empty' as const, id: 'probe' };
    expect(dockerCreateArgs('probe', 'runc', 'v1', 'task', workspace, 8 * gib, false).at(-1)).toBe('abu-task:v1');
    const connector = dockerCreateArgs('probe', 'runc', 'v1', 'connector', workspace, 8 * gib, false);
    expect(connector.at(-1)).toBe('abu-connector:v1');
    expect(connector).toContain('--cpus=1');
    expect(connector).toContain(`--memory=${gib}`);
    expect(connector).toContain(`--memory-swap=${gib}`);
    expect(connector).toContain('type=bind,src=/var/lib/abu/images/v1/envd,dst=/usr/local/bin/envd,readonly');
    expect(() => dockerCreateArgs('probe', 'runc', 'v1', 'other' as 'task', workspace, 8 * gib, false)).toThrow('Invalid image kind');
  });
  it('refuses changed CPU, PID, memory and upper directory limits', () => {
    const limits = environmentLimits(3 * gib);
    for (const changes of [{ cpus: 1 }, { pids: 4 }, { memoryBytes: 1 }, { upperBytes: 64 * 2 ** 20 - 1 },
      { upperBytes: 20 * gib + 1 }, { upperBytes: NaN }]) {
      expect(() => validateLimits({ ...limits, ...changes } as typeof limits, 3 * gib)).toThrow();
    }
    validateLimits({ ...limits, upperBytes: 64 * 2 ** 20 }, 3 * gib);
  });
  it.each(['', '..', 'a/b', '-option', 'a\n', 'a'.repeat(129)])('refuses invalid identifiers %j', id => {
    expect(() => environmentId(id)).toThrow();
  });
  it('refuses invalid Docker mount sources and identifiers', () => {
    const workspace = { kind: 'upload' as const, id: 'files' };
    for (const mount of [{ volume: '-outside' }, { volume: 'x,dst=/etc' }, { volume: 'data', subpath: '../outside' },
      { volume: 'data', subpath: 'a,dst=/etc' }, { hostDirectory: '/' },
      { hostDirectory: 'relative' }, { hostDirectory: '/base/../etc' }, { hostDirectory: '/base,other' }]) {
      expect(() => dockerCreateArgs('task', 'runc', 'v1', 'task', workspace, 8 * gib, false, mount)).toThrow();
    }
    expect(() => dockerCreateArgs('task', 'runc', '../bad', 'task', workspace, 8 * gib, false)).toThrow();
  });
});

describe('environment frames', () => {
  it('preserves partial headers, payloads and consecutive frames', () => {
    const frame = { channel: 1, id: 0x1020304, payload: Buffer.from('ok') };
    const bytes = encodeFrame(frame);
    expect(bytes.toString('hex')).toBe('0000000701010203046f6b');
    for (let n = 0; n < bytes.length; n++) {
      expect(decodeFrames(Buffer.concat([bytes, bytes.subarray(0, n)]))).toEqual({ frames: [frame], rest: bytes.subarray(0, n) });
    }
  });
  it('rejects invalid lengths and unknown channels', () => {
    for (const hex of ['00000000', 'ffffffff', '00000005ff00000001']) expect(() => decodeFrames(Buffer.from(hex, 'hex'))).toThrow();
  });
});

describe('egress address selection', () => {
  it.each(['bad/24', '10.0.0.0', '10.0.0.0/24/1', '10.0.0.0/a', '10.0.0.0/33'])('rejects invalid host subnet %s', cidr => {
    expect(() => permittedAddresses(['1.1.1.1'], [cidr])).toThrow();
  });
  it('returns the validated numeric addresses for the outbound connection', () => {
    expect(permittedAddresses(['1.1.1.1', '2606:4700:4700::1111'], [])).toEqual(['1.1.1.1', '2606:4700:4700::1111']);
    expect(permittedAddresses(['::ffff:1.1.1.1'], [])).toEqual(['::ffff:1.1.1.1']);
  });
  it.each(['127.1.2.3', '169.254.169.254', '10.0.0.1', '172.22.3.2', '192.168.1.1', '::', '::1', 'fe80::1', 'fd00::1', '::ffff:a00:1', '8.8.8.7', 'localhost'])('filters the denied DNS address %s', address => {
    expect(permittedAddresses(['1.1.1.1', address], ['8.8.8.0/24'])).toEqual(['1.1.1.1']);
    expect(permittedAddresses([address], ['8.8.8.0/24'])).toEqual([]);
  });
});

describe('environment image recipes', () => {
  it('pins the BuildKit builder image by digest', () => {
    const workflow = readFileSync(new URL('../../../.github/workflows/cloud-environment.yml', import.meta.url), 'utf8');
    expect(workflow).toMatch(/docker buildx create [^\n]*--driver-opt image=moby\/buildkit@sha256:[0-9a-f]{64}\b/u);
  });
  it.each(['task', 'connector'])('starts the %s image supervisor and sets every proxy', name => {
    const recipe = readFileSync(new URL(`../../image/${name}.Dockerfile`, import.meta.url), 'utf8');
    expect(recipe).toContain('USER 0:0');
    const bases = recipe.match(/^FROM .+$/gmu) ?? [];
    expect(bases).toHaveLength(name === 'task' ? 4 : 2);
    for (const base of bases) expect(base).toMatch(/@sha256:[0-9a-f]{64}(?: AS (?:builder|proot|task))?$/u);
    expect(recipe).toContain('--require-hashes');
    expect(recipe).toContain('debian.sources');
    expect(recipe).toContain('ENTRYPOINT ["/usr/local/bin/envd"]');
    for (const key of Object.keys(proxyEnvironment)) expect(recipe).toContain(`${key}=`);
  });
});
