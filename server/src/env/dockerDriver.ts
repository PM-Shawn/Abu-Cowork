import {
  acquireEnvironment, connectorEnvironmentLimits, CONNECTOR_MEMORY_BYTES, destroyEnvironment, environmentId, environmentLimits,
  proxyEnvironment, removeProbeDirectory, throwFailures, validateLimits, withCleanup, withProbeDirectory,
  type EnvDriver, type EnvHandle, type ImageKind, type RuntimeEnvDriver, type Workspace,
} from './driver';
import { chmod, lstat, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { posix } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { parseArgs, promisify } from 'node:util';
import { get } from 'node:http';
import { duplexPair } from 'node:stream';
import { json } from 'node:stream/consumers';
import { attachEnvironment } from './frames';
import { EgressProxy } from './egressProxy';

function abortError(signal: AbortSignal): Error {
  return Object.assign(new Error('The operation was aborted', { cause: signal.reason }), { name: 'AbortError' });
}

export function taskRuntime(configured: string | undefined, installed: readonly string[]): 'runsc' | 'runc' {
  if (configured !== 'runsc' && configured !== 'runc') throw new Error('ABU_TASK_RUNTIME must specify runsc or runc');
  if (!installed.includes(configured)) throw new Error(`Docker runtime is unavailable: ${configured}`);
  return configured;
}

export type DataMount = { volume: string; subpath?: string } | { hostDirectory: string };
const supervisorCapabilities = ['SETUID', 'SETGID', 'KILL'];

function mountSource(data: DataMount, subpath: string): string {
  if ('volume' in data) {
    if (!/^[a-zA-Z0-9]/u.test(data.volume) || /[^a-zA-Z0-9_.-]/u.test(data.volume)) throw new Error('Invalid Docker volume name');
    const prefix = data.subpath;
    if (prefix && (prefix.split('/').some(part => !part || part === '.' || part === '..') || /[,"\r\n\0]/u.test(prefix))) {
      throw new Error('Invalid Docker data volume subpath');
    }
    return `type=volume,src=${data.volume},volume-subpath=${prefix ? prefix + '/' : ''}${subpath}`;
  }
  const dir = data.hostDirectory;
  if (!posix.isAbsolute(dir) || dir === '/' || posix.normalize(dir) !== dir || /[,"\r\n\0]/u.test(dir)) throw new Error('Invalid host data directory');
  return `type=bind,src=${posix.join(dir, subpath)}`;
}

export function dockerCreateArgs(
  id: string, runtime: 'runsc' | 'runc', version: string, imageKind: ImageKind, workspace: Workspace,
  totalBytes: number, supportsQuota: boolean, data: DataMount = { hostDirectory: '/var/lib/abu' }, upperBytes = 20 * 2 ** 30,
): string[] {
  const hostLimits = environmentLimits(totalBytes);
  const { memoryBytes, cpus, pids } = imageKind === 'connector' ? connectorEnvironmentLimits() : hostLimits;
  if (runtime !== 'runsc' && runtime !== 'runc') throw new Error('Invalid task runtime');
  if (imageKind !== 'task' && imageKind !== 'connector') throw new Error('Invalid image kind');
  if (!['upload', 'empty', 'cloudFolder'].includes(workspace.kind)) throw new Error('Invalid workspace kind');
  const folder = workspace.kind === 'cloudFolder' ? 'cloud-folders' : 'workspaces';
  return [
    // The images come with the server; a missing one fails at once instead of reaching a registry.
    'create', '--interactive', '--pull=never', '--name', environmentId(id), `--runtime=${runtime}`, '--network=none',
    `--cpus=${cpus}`, `--pids-limit=${pids}`, `--memory=${memoryBytes}`, `--memory-swap=${memoryBytes}`,
    '--user=0:0', '--cap-drop=ALL', ...supervisorCapabilities.map(cap => '--cap-add=' + cap),
    '--security-opt=no-new-privileges', ...(supportsQuota ? ['--storage-opt=size=' + (upperBytes === 20 * 2 ** 30 ? '20g' : upperBytes)] : []),
    '--mount', `${mountSource(data, `${folder}/${environmentId(workspace.id)}`)},dst=/workspace`,
    '--mount', `${mountSource(data, `envs/${id}/skills`)},dst=/opt/abu-skills,readonly`,
    // The agent is the copy the driver keeps beside the image, over whatever the task left at that path.
    '--mount', `${mountSource(data, `images/${environmentId(version)}/envd`)},dst=/usr/local/bin/envd,readonly`,
    ...Object.entries(proxyEnvironment).flatMap(([key, value]) => ['--env', `${key}=${value}`]),
    `abu-${imageKind}:${environmentId(version)}`,
  ];
}

// Same rule as `fileBytes`: allocated blocks, each inode once. Directories are opened with
// O_NOFOLLOW and read through their descriptor; entries a task removed or replaced with another
// type meanwhile are skipped. The container is Linux; the plain path serves development machines.
export const layerUsageScript = `
const { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync } = require('node:fs');
const seen = new Set();
const changed = error => ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code);
const child = (fd, path, name) => (process.platform === 'linux' ? '/proc/self/fd/' + fd : path) + '/' + name;
function count(stat) {
  if (seen.has(stat.ino)) return 0;
  seen.add(stat.ino);
  return stat.blocks * 512;
}
function walk(current, shown) {
  const stat = lstatSync(current);
  if (stat.dev !== top.dev) return 0;
  if (!stat.isDirectory()) return count(stat);
  const fd = openSync(current, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== top.dev) return 0;
    let bytes = count(opened);
    for (const name of readdirSync(child(fd, shown, ''))) {
      try { bytes += walk(child(fd, shown, name), shown + '/' + name); } catch (error) { if (!changed(error)) throw error; }
    }
    return bytes;
  } finally { closeSync(fd); }
}
const top = lstatSync(process.argv[1]);
process.stdout.write(String(walk(process.argv[1], process.argv[1])));
`;

/**
 * Measures an overlay2 writable layer from a throwaway container that sees it read-only. The
 * container runs as root with only the capability to read every directory, and no network.
 */
export async function layerBytes(docker: (args: string[]) => Promise<string>, image: string, upper: string | undefined): Promise<number> {
  if (!upper || !posix.isAbsolute(upper) || posix.normalize(upper) !== upper || /[,"\r\n\0]/u.test(upper)) {
    throw new Error('Docker did not report a valid writable layer directory');
  }
  const output = await docker(['run', '--rm', '--network=none', '--runtime=runc', '--cap-drop=ALL', '--cap-add=DAC_READ_SEARCH',
    '--security-opt=no-new-privileges', '--read-only', '--user=0:0', '--memory=512m', '--pids-limit=16',
    '--mount', `type=bind,src=${upper},dst=/layer,readonly`, '--entrypoint', 'node', image, '-e', layerUsageScript, '/layer']);
  if (!/^\d+$/u.test(output)) throw new Error('Invalid writable layer measurement');
  return Number(output);
}

const dockerExec = promisify(execFile);
const taskLabel = 'org.abu.environment';
const bindingLabel = 'org.abu.binding';
const handles = new Map<string, Promise<EnvHandle>>();
const containerIds = new WeakMap<Promise<EnvHandle>, string>();
interface ConfiguredMount {
  Type: 'bind' | 'volume'; Source: string; Target: string; ReadOnly?: boolean; VolumeOptions?: { Subpath?: string };
}
interface Container {
  Id: string;
  State: { Status: string };
  Config: { Labels: Record<string, string>; Image: string; User: string; WorkingDir: string; Entrypoint: string[]; Cmd: string[] | null };
  GraphDriver?: { Name: string; Data: Record<string, string> | null } | null;
  HostConfig: {
    Runtime: string; Privileged: boolean; CapDrop: string[] | null; CapAdd: string[] | null; SecurityOpt: string[] | null;
    NetworkMode: string; Memory: number; MemorySwap: number; NanoCpus: number; PidsLimit: number;
    StorageOpt?: Record<string, string> | null; Mounts: ConfiguredMount[];
  };
  Mounts: { Type: string; Source: string; Name?: string; Destination: string; RW: boolean }[];
  NetworkSettings: { Networks: Record<string, unknown> };
}

function verifyConfig(container: Container, runtime: string) {
  const args = JSON.parse(container.Config.Labels[bindingLabel]);
  if (!Array.isArray(args) || !args.every(arg => typeof arg === 'string')) throw new Error('Invalid Docker binding');
  const { values } = parseArgs({ args, strict: false, allowPositionals: true, options: {
    mount: { type: 'string', multiple: true }, env: { type: 'string', multiple: true }, name: { type: 'string' },
  } });
  function check(field: string, matches: boolean) {
    if (!matches) throw new Error('Docker configuration mismatch: ' + field);
  }
  const host = container.HostConfig;
  check('HostConfig', !!host);
  check('Runtime', host.Runtime === runtime && host.Runtime === values.runtime);
  check('Privileged', host.Privileged === false);
  check('CapDrop', host.CapDrop?.length === 1 && ['ALL', 'CAP_ALL'].includes(host.CapDrop[0]));
  check('CapAdd', host.CapAdd?.length === supervisorCapabilities.length &&
    supervisorCapabilities.every(cap => host.CapAdd?.some(entry => entry === cap || entry === 'CAP_' + cap)));
  check('User', container.Config.User === '0:0' && values.user === '0:0');
  check('WorkingDir', container.Config.WorkingDir === '/');
  check('isolated accounts image', container.Config.Labels['org.abu.isolated-accounts'] === '1');
  check('Entrypoint', container.Config.Entrypoint?.length === 1 && container.Config.Entrypoint[0] === '/usr/local/bin/envd' &&
    !container.Config.Cmd?.length);
  check('SecurityOpt', host.SecurityOpt?.length === 1 && ['no-new-privileges', 'no-new-privileges:true'].includes(host.SecurityOpt[0]));
  check('NetworkMode', host.NetworkMode === 'none');
  const networks = Object.keys(container.NetworkSettings.Networks ?? {});
  check('Networks', networks.every(name => name === 'none') &&
    (!['running', 'paused'].includes(container.State.Status) || networks.length === 1));
  const image = args.at(-1) ?? '';
  const isConnector = image.startsWith('abu-connector:');
  const expectedCpus = isConnector ? 1 : 2;
  check('Memory', host.Memory > 0 && String(host.Memory) === values.memory && (!isConnector || host.Memory === CONNECTOR_MEMORY_BYTES));
  check('MemorySwap', host.MemorySwap === host.Memory && String(host.MemorySwap) === values['memory-swap']);
  check('NanoCpus', host.NanoCpus === expectedCpus * 1e9 && values.cpus === String(expectedCpus));
  check('PidsLimit', host.PidsLimit === 1024 && values['pids-limit'] === '1024');
  const storage = Object.entries(host.StorageOpt ?? {});
  check('StorageOpt', values['storage-opt'] === undefined ? !storage.length :
    storage.length === 1 && storage[0].join('=') === values['storage-opt']);
  const expected = new Set(values.mount);
  check('Mounts', expected.size === 3 && container.Mounts?.length === 3 && host.Mounts?.length === 3);
  for (const spec of host.Mounts) {
    const effective = container.Mounts.find(m => m.Destination === spec.Target);
    const source = spec.Type === 'volume' ? effective?.Name : effective?.Source;
    const subpath = spec.Type === 'volume' ? ',volume-subpath=' + spec.VolumeOptions?.Subpath : '';
    const serialized = 'type=' + spec.Type + ',src=' + spec.Source + subpath + ',dst=' + spec.Target + (spec.ReadOnly ? ',readonly' : '');
    check('Mounts', effective?.Type === spec.Type && effective.RW === !spec.ReadOnly && source === spec.Source && expected.delete(serialized));
  }
}

export class DockerDriver implements RuntimeEnvDriver {
  readonly totalMemoryBytes: number;
  private readonly runtime: 'runsc' | 'runc';
  private readonly quota: boolean;
  private readonly mount: DataMount;
  private readonly socket: string;
  private readonly dataDir: string;
  private readonly agents = new Map<string, Promise<void>>();

  /** `dataDir` is the server's own path of the data directory that `mount` names for Docker. */
  constructor(runtime: 'runsc' | 'runc', total: number, quota: boolean, mount: DataMount, socket: string, dataDir = '/var/lib/abu') {
    this.dataDir = dataDir;
    this.runtime = runtime;
    this.totalMemoryBytes = total;
    this.quota = quota;
    this.mount = mount;
    this.socket = socket;
  }

  private async docker(...args: string[]) {
    return this.command(args);
  }

  /**
   * Allocated bytes of a task container's writable layer. Docker's overlay2 driver reports the
   * layer at file length, so a sparse file counts at its full size; a throwaway container reads
   * the layer instead. Snapshotter-backed storage reports allocated blocks per inode itself.
   */
  async writableBytes(id: string): Promise<number> {
    const container = await this.inspect(id);
    const value = container.GraphDriver?.Name === 'overlay2'
      ? await layerBytes(args => this.command(args), container.Config.Image, container.GraphDriver.Data?.UpperDir)
      : Number(await this.command(['container', 'inspect', '--size', '--format', '{{.SizeRw}}', container.Id]));
    if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid Docker writable layer size');
    return value;
  }

  private async command(args: string[], signal?: AbortSignal) {
    signal?.throwIfAborted();
    return (await dockerExec('docker', ['--host', 'unix://' + this.socket, ...args], { signal })).stdout.trim();
  }

  private async inspect(id: string, expectedId?: string, expectedBinding?: string, signal?: AbortSignal): Promise<Container> {
    const [container]: Container[] = JSON.parse(await this.command(['container', 'inspect', environmentId(id)], signal));
    if (!container || container.Config.Labels?.[taskLabel] !== id || !/^[0-9a-f]{64}$/u.test(container.Id)) {
      throw new Error('Unexpected Docker container');
    }
    if (expectedId && container.Id !== expectedId) throw new Error('Docker container ID changed');
    if (expectedBinding && container.Config.Labels[bindingLabel] !== expectedBinding) throw new Error('Environment binding changed');
    verifyConfig(container, this.runtime);
    return container;
  }

  create(id: string, opts: Parameters<EnvDriver['create']>[1], signal?: AbortSignal) {
    if (handles.has(this.socket + '/' + id)) return Promise.reject(new Error('Environment already exists'));
    return this.remember(id, () => this.createContainer(id, opts, signal));
  }

  withProbeDirectories<T>(dataDir: string, id: string, run: () => Promise<T>) {
    return withProbeDirectory(posix.join(dataDir, 'workspaces'), id, () =>
      withProbeDirectory(posix.join(dataDir, 'envs'), id, async bundle => {
        await mkdir(posix.join(bundle, 'skills'), { mode: 0o755 });
        return await run();
      }));
  }
  removeProbeDirectory(base: string, id: string) {
    return removeProbeDirectory(base, id);
  }
  probeDirectories(dataDir: string) {
    return [posix.join(dataDir, 'workspaces'), posix.join(dataDir, 'envs')];
  }
  /** Every environment is a container labelled with its id, from creation until deletion. */
  async listEnvironments(_dataDir: string, prefix: string) {
    const labels = await this.docker('container', 'ls', '--all', '--filter', 'label=' + taskLabel, '--format', `{{.Label "${taskLabel}"}}`);
    return labels.split('\n').filter(id => id.startsWith(prefix));
  }
  async remove(envId: string) {
    const [container]: Container[] = JSON.parse(await this.docker('container', 'inspect', environmentId(envId)));
    if (!container || container.Config.Labels?.[taskLabel] !== envId || !/^[0-9a-f]{64}$/u.test(container.Id)) {
      throw new Error('Unexpected Docker container');
    }
    await this.docker('rm', '--force', container.Id);
  }

  // Every container starts the agent from a copy in the data directory, where no task mount
  // reaches it. The copy comes out of the task image the first time a version is used.
  private agent(version: string) {
    let placed = this.agents.get(version);
    if (!placed) {
      placed = this.placeAgent(version);
      this.agents.set(version, placed);
      void placed.then(undefined, () => { if (this.agents.get(version) === placed) this.agents.delete(version); });
    }
    return placed;
  }

  private async placeAgent(version: string) {
    const image = `abu-task:${environmentId(version)}`;
    const directory = posix.join(this.dataDir, 'images', version);
    const target = posix.join(directory, 'envd');
    const check = async (path: string) => {
      const info = await lstat(path);
      if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o022) !== 0) throw new Error('Invalid envd in ' + image);
    };
    await mkdir(directory, { recursive: true, mode: 0o755 });
    if ((await readdir(directory)).includes('envd')) { await check(target); return; }
    const source = await this.docker('create', '--pull=never', '--network=none', image);
    if (!/^[0-9a-f]{64}$/u.test(source)) throw new Error('Unexpected Docker container identifier');
    const staged = posix.join(directory, '.envd-' + source.slice(0, 12));
    return withCleanup(async () => {
      await this.docker('cp', source + ':/usr/local/bin/envd', staged);
      await check(staged);
      await chmod(staged, 0o555);
      await rename(staged, target);
    }, async () => {
      throwFailures(await Promise.allSettled([
        rm(staged, { recursive: true, force: true }),
        this.docker('rm', '--force', source),
      ]));
    });
  }

  private remember(id: string, acquire: () => Promise<EnvHandle>) {
    const key = this.socket + '/' + id;
    const promise = acquireEnvironment(key, acquire);
    handles.set(key, promise);
    void promise.then(undefined, () => { if (handles.get(key) === promise) handles.delete(key); });
    return promise;
  }

  private async createContainer(id: string, opts: Parameters<EnvDriver['create']>[1], signal?: AbortSignal) {
    validateLimits(opts.limits, this.totalMemoryBytes, opts.imageKind);
    const args = dockerCreateArgs(id, this.runtime, opts.imageVersion, opts.imageKind, opts.workspace, this.totalMemoryBytes, this.quota, this.mount, opts.limits.upperBytes);
    const binding = JSON.stringify(args);
    args.splice(-1, 0, '--label', taskLabel + '=' + id, '--label', bindingLabel + '=' + binding);
    const existing = await this.command(['container', 'ls', '--all', '--quiet', '--filter', 'name=^/' + id + '$'], signal);
    // Docker refuses a bind source that does not exist; the skills folder of a new environment
    // exists from here on, as envctl makes it for runsc. The task folder comes from the server.
    await mkdir(posix.join(this.dataDir, 'envs', environmentId(id), 'skills'), { recursive: true, mode: 0o755 });
    let containerId: string;
    if (existing) {
      const container = await this.inspect(id, undefined, binding, signal);
      if (!['created', 'exited'].includes(container.State.Status)) {
        throw new Error('Environment already exists or binding changed');
      }
      await this.agent(opts.imageVersion);
      containerId = container.Id;
    } else {
      await this.agent(opts.imageVersion);
      signal?.throwIfAborted();
      // Keep the create receipt even after cancellation so cleanup addresses the allocated container.
      containerId = await this.docker(...args);
    }
    let ready = false, rootUnowned = false;
    return withCleanup(async () => {
      if (!existing) await this.inspect(id, containerId, binding, signal);
      await this.command(['start', containerId], signal);
      rootUnowned = true;
      await this.ownRoot(containerId, signal);
      rootUnowned = false;
      const handle = await this.attach(id, containerId, signal);
      ready = true;
      return handle;
    }, async () => {
      if (!ready) {
        if (existing && !rootUnowned) await this.docker('stop', '-t', '0', containerId);
        else await this.docker('rm', '--force', containerId);
      }
    });
  }

  // Docker gives each container a root directory of its own, owned by root. After every start and
  // before the first attach, while envd is the only process, a privileged exec gives `/` to the task
  // user. It runs only the static envd that the data directory mounts read-only, so nothing the task
  // left in its root runs with privileges. A container whose root it cannot give is removed.
  private async ownRoot(containerId: string, signal?: AbortSignal) {
    await this.command(['exec', '--privileged', '--user', '0:0', containerId, '/usr/local/bin/envd', 'own-root'], signal);
  }

  private async memory(containerId: string): Promise<number> {
    // Docker exposes cgroup v2 memory.current as memory_stats.usage.
    const stats = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      get({ socketPath: this.socket, path: '/containers/' + containerId + '/stats?stream=false&one-shot=true' }, resolve).once('error', reject);
    });
    if (stats.statusCode !== 200) { stats.destroy(); throw new Error('Cannot read container memory'); }
    const { memory_stats } = await json(stats) as { memory_stats: { usage: number } };
    if (!Number.isSafeInteger(memory_stats.usage) || memory_stats.usage < 0) throw new Error('Invalid cgroup usage');
    return memory_stats.usage;
  }

  async open(id: string) {
    const cached = handles.get(this.socket + '/' + id);
    if (!cached) return this.remember(id, () => this.attach(id));
    const handle = await cached;
    const container = await this.inspect(id, containerIds.get(cached));
    if (!['running', 'paused'].includes(container.State.Status)) throw new Error('Environment is stopped');
    return handle;
  }

  destroy(id: string): Promise<void> {
    environmentId(id);
    const key = this.socket + '/' + id;
    const owner = handles.get(key);
    return destroyEnvironment(key, async () => {
      const found = await this.docker('container', 'ls', '--all', '--quiet', '--filter', 'name=^/' + id + '$');
      if (found) {
        const container = await this.inspect(id);
        await this.docker('rm', '--force', container.Id);
      }
      if (handles.get(key) === owner) handles.delete(key);
    });
  }

  private async attach(id: string, expectedId?: string, signal?: AbortSignal) {
    const { Id: containerId, State } = await this.inspect(id, expectedId, undefined, signal);
    if (!['running', 'paused'].includes(State.Status)) throw new Error('Environment is stopped');
    const [wire, transport] = duplexPair();
    const attach = () => {
      const child = spawn('docker', ['--host', 'unix://' + this.socket, 'attach', '--sig-proxy=false', '--detach-keys=', containerId],
        { stdio: ['pipe', 'pipe', 'inherit'] });
      child.once('error', error => wire.destroy(error));
      child.stdin.once('error', error => wire.destroy(error));
      child.once('close', code => {
        if (code !== 0 && !wire.destroyed) wire.destroy(new Error('Docker attach exited with ' + code));
      });
      wire.once('close', () => { child.kill(); });
      transport.pipe(child.stdin);
      child.stdout.pipe(transport);
    };
    const key = this.socket + '/' + id;
    const owner = handles.get(key)!;
    containerIds.set(owner, containerId);
    const forget = () => { if (handles.get(key) === owner) handles.delete(key); };
    wire.once('close', forget);
    let attached = State.Status === 'running';
    const action = async (...args: string[]) => { await this.docker(...args, containerId); };
    const handle = attachEnvironment(wire, {
      memoryCurrent: () => this.memory(containerId),
      pause: () => action('pause'),
      resume: async () => {
        await this.inspect(id, containerId);
        await action('unpause');
        if (!attached) { attach(); attached = true; }
        await ready;
      },
      reclaim: async () => {
        // SIGKILL also releases a frozen cgroup for container shutdown.
        await action('kill', '--signal=KILL');
        await action('wait');
        forget();
        wire.destroy();
      },
      destroy: async () => { await action('rm', '--force'); forget(); wire.destroy(); },
    }, new EgressProxy(id));
    const ready = handle.ready();
    void ready.then(undefined, error => wire.destroy(error));
    if (attached) {
      const onAbort = () => { wire.destroy(abortError(signal!)); };
      if (signal?.aborted) {
        onAbort();
        await ready;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        attach();
        await ready;
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
    }
    return handle;
  }
}
