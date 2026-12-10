import { acquireEnvironment, environmentId, environmentLimits, proxyEnvironment, validateLimits, type EnvDriver, type EnvHandle, type Workspace } from './driver';
import { posix } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { get } from 'node:http';
import { duplexPair } from 'node:stream';
import { json } from 'node:stream/consumers';
import { attachEnvironment } from './frames';
import { EgressProxy } from './egressProxy';

export function taskRuntime(configured: string | undefined, installed: readonly string[]): 'runsc' | 'runc' {
  if (configured !== 'runsc' && configured !== 'runc') throw new Error('ABU_TASK_RUNTIME must specify runsc or runc');
  if (!installed.includes(configured)) throw new Error(`Docker runtime is unavailable: ${configured}`);
  return configured;
}

type DataMount = { volume: string } | { hostDirectory: string };

function mountSource(data: DataMount, subpath: string): string {
  if ('volume' in data) {
    if (!/^[a-zA-Z0-9]/u.test(data.volume) || /[^a-zA-Z0-9_.-]/u.test(data.volume)) throw new Error('Invalid Docker volume name');
    return `type=volume,src=${data.volume},volume-subpath=${subpath}`;
  }
  const dir = data.hostDirectory;
  if (!posix.isAbsolute(dir) || dir === '/' || posix.normalize(dir) !== dir || /[,"\r\n\0]/u.test(dir)) throw new Error('Invalid host data directory');
  return `type=bind,src=${posix.join(dir, subpath)}`;
}

export function dockerCreateArgs(
  id: string, runtime: 'runsc' | 'runc', version: string, workspace: Workspace,
  totalBytes: number, supportsQuota: boolean, data: DataMount = { hostDirectory: '/var/lib/abu' }, upperBytes = 20 * 2 ** 30,
): string[] {
  const { memoryBytes, cpus, pids } = environmentLimits(totalBytes);
  if (runtime !== 'runsc' && runtime !== 'runc') throw new Error('Invalid task runtime');
  if (!['upload', 'empty', 'cloudFolder'].includes(workspace.kind)) throw new Error('Invalid workspace kind');
  const folder = workspace.kind === 'cloudFolder' ? 'cloud-folders' : 'workspaces';
  return [
    'create', '--interactive', '--name', environmentId(id), `--runtime=${runtime}`, '--network=none',
    `--cpus=${cpus}`, `--pids-limit=${pids}`, `--memory=${memoryBytes}`, `--memory-swap=${memoryBytes}`,
    '--cap-drop=ALL', '--security-opt=no-new-privileges', ...(supportsQuota ? ['--storage-opt=size=' + (upperBytes === 20 * 2 ** 30 ? '20g' : upperBytes)] : []),
    '--mount', `${mountSource(data, `${folder}/${environmentId(workspace.id)}`)},dst=/workspace`,
    '--mount', `${mountSource(data, `envs/${id}/skills`)},dst=/opt/abu-skills,readonly`,
    ...Object.entries(proxyEnvironment).flatMap(([key, value]) => ['--env', `${key}=${value}`]),
    `abu-task:${environmentId(version)}`,
  ];
}

const dockerExec = promisify(execFile);
const taskLabel = 'org.abu.environment';
const bindingLabel = 'org.abu.binding';
const handles = new Map<string, Promise<EnvHandle>>();
interface Container {
  Id: string;
  State: { Status: string };
  Config: { Labels: Record<string, string> };
}

export class DockerDriver implements EnvDriver {
  private readonly runtime: 'runsc' | 'runc';
  private readonly total: number;
  private readonly quota: boolean;
  private readonly mount: DataMount;
  private readonly socket: string;

  constructor(runtime: 'runsc' | 'runc', total: number, quota: boolean, mount: DataMount, socket: string) {
    this.runtime = runtime;
    this.total = total;
    this.quota = quota;
    this.mount = mount;
    this.socket = socket;
  }

  private async docker(...args: string[]) {
    return (await dockerExec('docker', ['--host', 'unix://' + this.socket, ...args])).stdout.trim();
  }

  private async inspect(id: string): Promise<Container> {
    const [container]: Container[] = JSON.parse(await this.docker('container', 'inspect', environmentId(id)));
    if (!container || container.Config.Labels?.[taskLabel] !== id || !/^[0-9a-f]{64}$/u.test(container.Id)) {
      throw new Error('Unexpected Docker container');
    }
    return container;
  }

  create(id: string, opts: Parameters<EnvDriver['create']>[1]) {
    if (handles.has(this.socket + '/' + id)) return Promise.reject(new Error('Environment already exists'));
    return this.remember(id, () => this.createContainer(id, opts));
  }

  private remember(id: string, acquire: () => Promise<EnvHandle>) {
    const key = this.socket + '/' + id;
    const promise = acquireEnvironment(key, acquire);
    handles.set(key, promise);
    void promise.then(undefined, () => { if (handles.get(key) === promise) handles.delete(key); });
    return promise;
  }

  private async createContainer(id: string, opts: Parameters<EnvDriver['create']>[1]) {
    validateLimits(opts.limits, this.total);
    const args = dockerCreateArgs(id, this.runtime, opts.imageVersion, opts.workspace, this.total, this.quota, this.mount, opts.limits.upperBytes);
    const binding = JSON.stringify(args);
    args.splice(-1, 0, '--label', taskLabel + '=' + id, '--label', bindingLabel + '=' + binding);
    const existing = await this.docker('container', 'ls', '--all', '--quiet', '--filter', 'name=^/' + id + '$');
    let containerId: string;
    if (existing) {
      const container = await this.inspect(id);
      if (container.Config.Labels[bindingLabel] !== binding || !['created', 'exited'].includes(container.State.Status)) {
        throw new Error('Environment already exists or binding changed');
      }
      containerId = container.Id;
    } else {
      containerId = await this.docker(...args);
    }
    let ready = false;
    try {
      await this.docker('start', containerId);
      const handle = await this.attach(id);
      ready = true;
      return handle;
    } finally {
      if (!ready) {
        if (existing) await this.docker('stop', '-t', '0', containerId);
        else await this.docker('rm', '--force', containerId);
      }
    }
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

  open(id: string) {
    return handles.get(this.socket + '/' + id) ?? this.remember(id, () => this.attach(id));
  }

  private async attach(id: string) {
    const { Id: containerId, State } = await this.inspect(id);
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
    const owner = handles.get(key);
    const forget = () => { if (handles.get(key) === owner) handles.delete(key); };
    wire.once('close', forget);
    let attached = State.Status === 'running';
    const action = async (...args: string[]) => { await this.docker(...args, containerId); };
    const handle = attachEnvironment(wire, {
      memoryCurrent: () => this.memory(containerId),
      pause: () => action('pause'),
      resume: async () => {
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
    if (attached) { attach(); await ready; }
    return handle;
  }
}
