import {
  acquireEnvironment, connectorEnvironmentLimits, CONNECTOR_MEMORY_BYTES, environmentId, environmentLimits, inspectEnvironment, occupiedContainerName,
  MissingEnvironmentLayer, proxyEnvironment, removeProbeDirectory, throwFailures, validateLimits, withCleanup, withProbeDirectory, type CreateOptions,
  environmentParameters, type EnvHandle, type EnvironmentBinding, type EnvironmentDirectory, type EnvironmentStatus, type ImageKind, type RuntimeEnvDriver, type Workspace,
} from './driver';
import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, readlinkSync, rmdirSync, unlinkSync } from 'node:fs';
import { chmod, link, lstat, mkdir, readdir, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { posix } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { isDeepStrictEqual, parseArgs, promisify } from 'node:util';
import { get } from 'node:http';
import { duplexPair } from 'node:stream';
import { json } from 'node:stream/consumers';
import { attachEnvironment } from './frames';
import { refreshSkills, verifySkills } from './skills';
import { EgressProxy } from './egressProxy';
import { markServiceError, markSpawnError } from './temporaryErrors';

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

function workspaceMount(data: DataMount, workspace: Workspace) {
  if (!['upload', 'empty', 'cloudFolder'].includes(workspace.kind)) throw new Error('Invalid workspace kind');
  const folder = workspace.kind === 'cloudFolder' ? 'cloud-folders' : 'workspaces';
  // Docker gives an empty folder of a volume the owner and mode of the image's folder unless told not to.
  return mountSource(data, folder + '/' + environmentId(workspace.id)) + ('volume' in data ? ',volume-nocopy' : '') + ',dst=/workspace';
}

export function dockerCreateArgs(
  id: string, runtime: 'runsc' | 'runc', version: string, imageKind: ImageKind, workspace: Workspace,
  totalBytes: number, supportsQuota: boolean, data: DataMount = { hostDirectory: '/var/lib/abu' }, upperBytes = 20 * 2 ** 30,
  directoryId?: string,
): string[] {
  const hostLimits = environmentLimits(totalBytes);
  const { memoryBytes, cpus, pids } = imageKind === 'connector' ? connectorEnvironmentLimits() : hostLimits;
  if (runtime !== 'runsc' && runtime !== 'runc') throw new Error('Invalid task runtime');
  if (imageKind !== 'task' && imageKind !== 'connector') throw new Error('Invalid image kind');
  return [
    'create', '--interactive', '--pull=never', '--name', containerName(id, directoryId), `--runtime=${runtime}`, '--network=none',
    `--cpus=${cpus}`, `--pids-limit=${pids}`, `--memory=${memoryBytes}`, `--memory-swap=${memoryBytes}`,
    '--user=0:0', '--cap-drop=ALL', ...supervisorCapabilities.map(cap => '--cap-add=' + cap),
    '--security-opt=no-new-privileges', ...(supportsQuota ? ['--storage-opt=size=' + (upperBytes === 20 * 2 ** 30 ? '20g' : upperBytes)] : []),
    '--mount', workspaceMount(data, workspace),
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
const directoryLabel = 'org.abu.dataDirectoryId';
const bindingLabel = 'org.abu.binding';
const workspaceKindLabel = 'org.abu.workspaceKind';
// Local removals normally finish in under a second. Allow ten seconds for a busy engine
// or a large writable layer, polling at most ten times a second during recovery.
const removalTimeoutMs = 10_000;
const removalPollMs = 100;
function containerName(id: string, directoryId?: string) {
  return directoryId ? 'abu-' + directoryId + '-' + environmentId(id) : environmentId(id);
}
const handles = new Map<string, Promise<EnvHandle>>();
const attachments = new WeakMap<Promise<EnvHandle>, { containerId: string; connect(): Promise<void>; close(): void }>();
interface ConfiguredMount {
  Type: 'bind' | 'volume'; Source: string; Target: string; ReadOnly?: boolean; VolumeOptions?: { NoCopy?: boolean; Subpath?: string };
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

class ForeignContainer extends Error {}
class MissingContainer extends Error {}
class ChangedContainer extends Error {
  readonly recorded: EnvironmentBinding;
  constructor(recorded: EnvironmentBinding) {
    super('Environment binding changed');
    this.recorded = recorded;
  }
}
/** This server's container, created under requirements that have changed since; it is replaced. */
class OutdatedContainer extends ChangedContainer {
  readonly containerId: string;
  constructor(recorded: EnvironmentBinding, containerId: string, field: string) {
    super(recorded);
    this.message = 'Docker configuration mismatch: ' + field;
    this.containerId = containerId;
  }
}

function verifyConfig(container: Container, runtime: string, data: DataMount, id: string, name: string, options?: EnvironmentBinding) {
  const args: unknown = JSON.parse(container.Config.Labels[bindingLabel]);
  if (!Array.isArray(args) || !args.every((arg): arg is string => typeof arg === 'string')) throw new ForeignContainer('Invalid Docker binding');
  const { values } = parseArgs({ args, strict: false, allowPositionals: true, options: {
    mount: { type: 'string', multiple: true }, env: { type: 'string', multiple: true }, name: { type: 'string' },
  } });
  // The labels above the call and the binding below say whose container this is. A container
  // of this server that differs from the current requirements is replaced, never kept in use.
  let outdated: string | undefined;
  function check(field: string, matches: boolean) {
    if (!matches) outdated ??= field;
  }
  const expected = new Set(values.mount);
  const image = /^abu-(task|connector):([a-zA-Z0-9][a-zA-Z0-9-]{0,127})$/u.exec(args[args.length - 1]);
  if (!image || values.name !== name ||
      !expected.has(mountSource(data, `images/${image[2]}/envd`) + ',dst=/usr/local/bin/envd,readonly') ||
      !expected.has(mountSource(data, `envs/${id}/skills`) + ',dst=/opt/abu-skills,readonly')) {
    throw new ForeignContainer('Environment binding changed');
  }
  const host = container.HostConfig;
  if (!host || !Array.isArray(host.Mounts) || !Array.isArray(container.Mounts)) throw new ForeignContainer('Invalid Docker container');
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
  const networks = Object.keys(container.NetworkSettings?.Networks ?? {});
  check('Networks', networks.every(name => name === 'none') &&
    (!['running', 'paused'].includes(container.State.Status) || networks.length === 1));
  check('Mounts', values.mount?.length === 3 && expected.size === 3 && container.Mounts.length === 3 && host.Mounts.length === 3);
  for (const spec of host.Mounts) {
    const effective = container.Mounts.find(m => m.Destination === spec.Target);
    const source = spec.Type === 'volume' ? effective?.Name : effective?.Source;
    const volume = spec.Type === 'volume'
      ? ',volume-subpath=' + spec.VolumeOptions?.Subpath + (spec.VolumeOptions?.NoCopy ? ',volume-nocopy' : '') : '';
    const serialized = 'type=' + spec.Type + ',src=' + spec.Source + volume + ',dst=' + spec.Target + (spec.ReadOnly ? ',readonly' : '');
    check('Mounts', effective?.Type === spec.Type && effective.RW === !spec.ReadOnly && source === spec.Source && expected.delete(serialized));
  }
  const mount = host.Mounts.find(spec => spec.Target === '/workspace');
  const source = mount?.Type === 'volume' ? mount.VolumeOptions?.Subpath : mount?.Source;
  if (!source) throw new ForeignContainer('Invalid workspace mount');
  // Older labels encode upload and empty as the same workspaces/ mount.
  const folder = posix.basename(posix.dirname(source));
  const kind = container.Config.Labels[workspaceKindLabel] ??
    (folder === 'cloud-folders' ? 'cloudFolder' : options?.workspace.kind === 'empty' ? 'empty' : 'upload');
  if (kind !== 'upload' && kind !== 'empty' && kind !== 'cloudFolder') throw new ForeignContainer('Invalid workspace kind');
  const workspaceId = posix.basename(source);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-]{0,127}$/u.test(workspaceId)) throw new ForeignContainer('Invalid workspace mount');
  const workspace: Workspace = { kind, id: workspaceId };
  if (!values.mount?.includes(workspaceMount(data, workspace))) {
    throw new ForeignContainer(outdated ? 'Docker configuration mismatch: ' + outdated : 'Environment binding changed');
  }
  const isConnector = image[1] === 'connector';
  const recorded: EnvironmentBinding = { workspace, imageKind: isConnector ? 'connector' : 'task', imageVersion: image[2] };
  if (outdated) {
    throw options && !isDeepStrictEqual(environmentParameters(options), recorded)
      ? new ChangedContainer(recorded) : new OutdatedContainer(recorded, container.Id, outdated);
  }

  // Docker keeps the creation labels after an in-place memory update.
  function checkLimit(field: string, matches: boolean) {
    if (!matches) throw new Error('Docker configuration mismatch: ' + field);
  }
  checkLimit('Memory', host.Memory > 0 && host.Memory <= 4 * 2 ** 30 && (!isConnector || host.Memory === CONNECTOR_MEMORY_BYTES));
  checkLimit('MemorySwap', host.MemorySwap === host.Memory);
  checkLimit('NanoCpus', host.NanoCpus > 0 && host.NanoCpus === Number(values.cpus) * 1e9 && (!isConnector || host.NanoCpus === 1e9));
  checkLimit('PidsLimit', host.PidsLimit > 0 && String(host.PidsLimit) === values['pids-limit']);
  const storage = Object.entries(host.StorageOpt ?? {});
  checkLimit('StorageOpt', values['storage-opt'] === undefined ? !storage.length :
    storage.length === 1 && storage[0].join('=') === values['storage-opt']);
  if (options && !isDeepStrictEqual(environmentParameters(options), recorded)) throw new ChangedContainer(recorded);
  return recorded.imageVersion;
}

export class DockerDriver implements RuntimeEnvDriver {
  readonly totalMemoryBytes: number;
  private readonly runtime: 'runsc' | 'runc';
  private readonly quota: boolean;
  private readonly mount: DataMount;
  private readonly socket: string;
  private readonly dataDir: string;
  private readonly agents = new Map<string, Promise<void>>();
  private directory?: EnvironmentDirectory;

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
    const { stdout } = await dockerExec('docker', ['--host', 'unix://' + this.socket, ...args], { signal }).then(undefined, (error: unknown) => {
      markSpawnError(error);
      throw error;
    });
    return stdout.trim();
  }

  bindDataDirectory(directory: EnvironmentDirectory) {
    if (this.directory && this.directory.id !== directory.id) throw new Error('Docker data directory changed');
    this.directory = directory;
  }

  private name(id: string) {
    return containerName(id, this.directory?.usesLegacyName(id) ? undefined : this.directory?.id);
  }

  private key(id: string) {
    return this.socket + '/' + (this.directory?.id ?? '') + '/' + mountSource(this.mount, `envs/${environmentId(id)}/skills`);
  }

  private request(path: string, signal?: AbortSignal) {
    return new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      get({ socketPath: this.socket, path, signal }, response => {
        response.once('error', markServiceError);
        resolve(response);
      }).once('error', error => {
        markServiceError(error);
        reject(error);
      });
    });
  }

  private async readContainer(name: string, signal?: AbortSignal) {
    const response = await this.request('/containers/' + name + '/json', signal);
    if (response.statusCode !== 200) {
      response.destroy();
      if (response.statusCode === 404) return new MissingContainer('Docker container is missing');
      throw new Error('Docker inspection failed: ' + response.statusCode);
    }
    return await json(response) as Container;
  }

  private async waitForRemoval(name: string, removingId: string, signal?: AbortSignal) {
    const deadline = new AbortController();
    const pending = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
    const timeout = setTimeout(() => deadline.abort(new Error('Docker container removal timed out')), removalTimeoutMs);
    try {
      for (;;) {
        await new Promise(resolve => setTimeout(resolve, removalPollMs));
        pending.throwIfAborted();
        const current = await this.readContainer(name, pending);
        if (current instanceof MissingContainer) return current;
        if (current.Id !== removingId) return new ForeignContainer('Docker container ID changed');
        if (current.State.Status !== 'removing') return current;
      }
    } finally { clearTimeout(timeout); }
  }

  private async lookup(id: string, expectedId?: string, options?: EnvironmentBinding, signal?: AbortSignal) {
    const name = this.name(id);
    const initial = await this.readContainer(name, signal);
    if (initial instanceof MissingContainer) return initial;
    const container = initial.State.Status === 'removing' ? await this.waitForRemoval(name, initial.Id, signal) : initial;
    if (container instanceof Error) return container;
    if (container.Config.Labels?.[taskLabel] !== id || !/^[0-9a-f]{64}$/u.test(container.Id)) {
      return new ForeignContainer('Unexpected Docker container');
    }
    if (expectedId && container.Id !== expectedId) return new ForeignContainer('Docker container ID changed');
    const labels = container.Config.Labels;
    if (!labels[bindingLabel] || labels[directoryLabel] !== (name === id ? undefined : this.directory?.id)) {
      return new ForeignContainer('Environment binding changed');
    }
    // Only a malformed binding is foreign. Parsing the Docker response must succeed first.
    const [result] = await Promise.allSettled([Promise.try(verifyConfig, container, this.runtime, this.mount, id, name, options)]);
    if (result.status === 'fulfilled') return { ...container, imageVersion: result.value };
    if (result.reason instanceof SyntaxError) return new ForeignContainer('Invalid Docker binding');
    if (result.reason instanceof ForeignContainer || result.reason instanceof ChangedContainer) return result.reason;
    throw result.reason;
  }

  private async inspect(id: string, expectedId?: string, options?: EnvironmentBinding, signal?: AbortSignal) {
    const container = await this.lookup(id, expectedId, options, signal);
    if (container instanceof Error) throw container;
    return container;
  }

  private inspectOwner<T>(id: string, expected: EnvironmentBinding | undefined,
    action: (container: Container | MissingContainer | ForeignContainer | ChangedContainer, expire: () => void) => Promise<T>) {
    const key = this.key(id);
    return inspectEnvironment(key, async expire => {
      const cached = handles.get(key);
      const attachment = cached && attachments.get(cached);
      return action(await this.lookup(id, attachment?.containerId, expected), () => {
        expire();
        attachment?.close();
      });
    });
  }

  status(id: string, expected?: EnvironmentBinding): Promise<EnvironmentStatus> {
    return this.inspectOwner<EnvironmentStatus>(id, expected, async (container, expire) => {
      if (container instanceof Error) {
        expire();
        if (container instanceof ChangedContainer) return { status: 'changed', recorded: container.recorded };
        await this.removeSkills(id);
        if (this.directory?.usesLegacyName(id)) this.directory.releaseLegacyName(id);
        return container instanceof MissingContainer ? 'missing' : 'foreign';
      }
      const { State } = container;
      switch (State.Status) {
        case 'running': case 'paused': return State.Status;
        case 'created': case 'exited':
          expire();
          return 'reclaimed' as const;
        default: throw new Error('Unexpected Docker container state: ' + State.Status);
      }
    });
  }

  remove(id: string, expected?: EnvironmentBinding) {
    return this.inspectOwner(id, expected, async (container, expire) => {
      const outdated = container instanceof OutdatedContainer ? container : undefined;
      if (container instanceof ForeignContainer || (container instanceof ChangedContainer && !outdated)) throw container;
      if (!(container instanceof MissingContainer)) {
        const containerId = outdated ? outdated.containerId : (container as Container).Id;
        const [removed] = await Promise.allSettled([this.docker('rm', '--force', containerId)]);
        if (removed.status === 'rejected') {
          const after = await this.lookup(id, containerId);
          if (after instanceof Error && !(after instanceof OutdatedContainer)) {
            if (!(after instanceof MissingContainer)) throw after;
          } else throw removed.reason;
        }
      }
      expire();
      await this.removeSkills(id);
      if (this.directory?.usesLegacyName(id)) this.directory.releaseLegacyName(id);
    });
  }

  async create(id: string, opts: CreateOptions, signal?: AbortSignal) {
    const key = this.key(id);
    if (handles.has(key)) {
      const state = await this.status(id, opts);
      if (state === 'missing' && opts.layer === 'existing') throw new MissingEnvironmentLayer();
      if (state === 'foreign') throw new Error(occupiedContainerName);
      if (typeof state !== 'string') throw new ChangedContainer(state.recorded);
      if ((state !== 'reclaimed' && state !== 'missing') || handles.has(key)) throw new Error('Environment already exists');
    }
    return this.remember(id, () => this.createContainer(id, opts, signal));
  }

  withProbeDirectories<T>(dataDir: string, id: string, run: () => Promise<T>) {
    const envs = posix.join(dataDir, 'envs');
    return withProbeDirectory(posix.join(dataDir, 'workspaces'), id, () => withCleanup(async () => {
      await mkdir(posix.join(envs, id, 'skills'), { recursive: true, mode: 0o755 });
      return await run();
    }, () => removeProbeDirectory(envs, id)));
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
    const key = this.key(id);
    const promise = acquireEnvironment(key, acquire);
    handles.set(key, promise);
    void promise.then(undefined, () => { if (handles.get(key) === promise) handles.delete(key); });
    return promise;
  }

  private skillsPaths(id: string) {
    const root = posix.join(this.dataDir, 'envs');
    const bundle = posix.join(root, environmentId(id));
    const skills = posix.join(bundle, 'skills');
    const marker = posix.join(bundle, '.abu-skills-owner');
    const pending = posix.join(bundle, '.abu-skills-pending');
    const identity = [this.directory?.id ?? null, mountSource(this.mount, `envs/${id}/skills`)];
    const owner = (path: string) => {
      const info = lstatSync(path, { bigint: true });
      if (!info.isDirectory()) throw new Error('Invalid skills directory');
      return JSON.stringify([...identity, String(info.dev), String(info.ino)]);
    };
    return { root, bundle, skills, marker, pending, identity, owner };
  }

  private recoverSkills(id: string) {
    const entry = this.skillsPaths(id);
    const { root, bundle, skills, marker, pending, identity, owner } = entry;
    for (const path of [root, bundle]) {
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (!info) return;
      if (!info.isDirectory()) throw new Error('Invalid environment directory');
    }
    const prefix = '.abu-skills-' + createHash('sha256').update(owner(bundle)).digest('hex') + '-';
    const intent = lstatSync(pending, { throwIfNoEntry: false });
    if (intent) {
      if (!intent.isSymbolicLink()) throw new Error('Invalid skills creation record');
      const name = readlinkSync(pending);
      if (!name.startsWith(prefix) || !/^[a-f0-9]{32}$/u.test(name.slice(prefix.length))) throw new Error('Invalid skills creation record');
      const stage = posix.join(bundle, name);
      if (lstatSync(stage, { throwIfNoEntry: false })) {
        const expected = Buffer.from(owner(stage));
        const published = lstatSync(marker, { throwIfNoEntry: false });
        if (published && (!published.isFile() || published.size !== expected.length || !expected.equals(readFileSync(marker)))) {
          throw new Error('Unexpected skills staging directory');
        }
        const draft = posix.join(stage, 'owner');
        const file = lstatSync(draft, { throwIfNoEntry: false });
        if (file) {
          const linked = published && file.dev === published.dev && file.ino === published.ino;
          if (!file.isFile() || file.nlink !== (linked ? 2 : 1) || file.size > expected.length
            || !expected.subarray(0, file.size).equals(readFileSync(draft))) {
            throw new Error('Unexpected skills owner draft');
          }
          unlinkSync(draft);
        }
        if (published) unlinkSync(marker);
        rmdirSync(stage);
      }
      unlinkSync(pending);
    }
    const directory = lstatSync(skills, { throwIfNoEntry: false });
    const file = lstatSync(marker, { throwIfNoEntry: false });
    let owned = false;
    // dev and ino each fit in 20 decimal digits.
    if (file?.isFile() && file.nlink === 1 && file.size <= Buffer.byteLength(JSON.stringify(identity)) + 46) {
      const content = readFileSync(marker, 'utf8');
      if (directory) {
        owned = directory.isDirectory() && content === owner(skills);
      } else {
        // The final unlink can be retried after the directory and its inode are gone.
        const record: unknown = JSON.parse(content);
        if (Array.isArray(record) && record.length === 4 && record[0] === identity[0] && record[1] === identity[1]
          && record.slice(2).every(value => typeof value === 'string' && /^(0|[1-9]\d*)$/u.test(value))
          && JSON.stringify(record) === content) unlinkSync(marker);
      }
    }
    return { ...entry, prefix, directory, owned };
  }

  verifySkills(id: string, runId: string) {
    const entry = this.recoverSkills(id);
    if (!entry?.owned) throw new Error('Skills ownership changed');
    verifySkills(entry.skills, runId);
  }

  private async removeSkills(id: string, entry = this.recoverSkills(id)) {
    if (!entry?.owned) return;
    await rm(entry.skills, { recursive: true });
    await rm(entry.marker);
  }

  private async prepareSkills(id: string, existing: boolean) {
    const { root, bundle } = this.skillsPaths(id);
    for (const path of [root, bundle]) {
      await mkdir(path, { recursive: true, mode: 0o755 });
      if (!lstatSync(path).isDirectory()) throw new Error('Invalid environment directory');
    }
    const entry = this.recoverSkills(id);
    if (!entry) throw new Error('Missing environment directory');
    const { directory, marker, owner, pending, prefix, skills } = entry;
    if (directory && !directory.isDirectory()) throw new Error('Invalid skills directory');
    if (!entry.owned && lstatSync(marker, { throwIfNoEntry: false })) throw new Error('Unexpected skills owner');
    if (directory) {
      if (existing || !entry.owned) return;
      await this.removeSkills(id, entry);
    }

    // A symlink publishes the entire intent atomically. Its target is validated as a
    // single name bound to this bundle and is never traversed through the link.
    const name = prefix + randomBytes(16).toString('hex');
    const stage = posix.join(bundle, name);
    const draft = posix.join(stage, 'owner');
    if (lstatSync(stage, { throwIfNoEntry: false })) throw new Error('Unexpected skills staging directory');
    await symlink(name, pending);
    await mkdir(stage, { mode: 0o755 });
    const expected = owner(stage);
    await writeFile(draft, expected, { flag: 'wx' });
    await link(draft, marker);
    await unlink(draft);
    if (owner(stage) !== expected) throw new Error('Unexpected skills staging directory');
    if (lstatSync(skills, { throwIfNoEntry: false })) throw new Error('Unexpected skills directory');
    await rename(stage, skills);
    await unlink(pending);
  }

  // Docker Desktop can lose the next bind mount if its parent is recreated between runs.
  removeConversationDirectory(id: string) {
    const entry = this.recoverSkills(id);
    if (entry && !readdirSync(entry.bundle).length) rmdirSync(entry.bundle);
  }

  private async createContainer(id: string, opts: CreateOptions, signal?: AbortSignal) {
    validateLimits(opts.limits, this.totalMemoryBytes, opts.imageKind);
    let container = await this.lookup(id, undefined, opts, signal);
    if (container instanceof MissingContainer && opts.layer === 'existing') throw new MissingEnvironmentLayer();
    if (container instanceof MissingContainer && this.directory?.usesLegacyName(id)) {
      this.directory.releaseLegacyName(id);
      container = await this.lookup(id, undefined, opts, signal);
    }
    if (container instanceof ForeignContainer) throw new Error(occupiedContainerName + ': ' + container.message, { cause: container });
    if (container instanceof ChangedContainer) throw container;
    const existing = container instanceof MissingContainer ? undefined : container;
    await this.prepareSkills(id, !!existing);
    let containerId: string;
    if (existing) {
      if (!['created', 'exited'].includes(existing.State.Status)) {
        throw new Error('Environment already exists or binding changed');
      }
      await this.agent(existing.imageVersion);
      containerId = existing.Id;
      const { memoryBytes } = opts.limits;
      if (existing.HostConfig.Memory !== memoryBytes) {
        await this.command(['update', '--memory=' + memoryBytes, '--memory-swap=' + memoryBytes, containerId], signal);
        const updated = await this.inspect(id, containerId, opts, signal);
        if (updated.HostConfig.Memory !== memoryBytes) throw new Error('Docker memory update failed');
      }
    } else {
      const args = dockerCreateArgs(id, this.runtime, opts.imageVersion, opts.imageKind, opts.workspace,
        this.totalMemoryBytes, this.quota, this.mount, opts.limits.upperBytes, this.directory?.id);
      const binding = JSON.stringify(args);
      args.splice(-1, 0, '--label', taskLabel + '=' + id, '--label', bindingLabel + '=' + binding,
        '--label', workspaceKindLabel + '=' + opts.workspace.kind);
      if (this.directory) args.splice(-1, 0, '--label', directoryLabel + '=' + this.directory.id);
      await this.agent(opts.imageVersion);
      signal?.throwIfAborted();
      // Keep the create receipt even after cancellation so cleanup addresses the allocated container.
      containerId = await this.docker(...args);
    }
    let ready = false;
    return withCleanup(async () => {
      if (!existing) {
        const created = await this.inspect(id, containerId, opts, signal);
        if (created.HostConfig.Memory !== opts.limits.memoryBytes) throw new Error('Docker configuration mismatch: Memory');
      }
      const [start] = await Promise.allSettled([this.command(['start', containerId], signal)]);
      if (start.status === 'rejected') {
        signal?.throwIfAborted();
        if ((await this.inspect(id, containerId, opts, signal)).State.Status !== 'running') throw start.reason;
      }
      await this.ownRoot(containerId, signal);
      const handle = await this.attach(id, containerId, signal);
      ready = true;
      return handle;
    }, async () => {
      if (!ready) {
        if (existing) {
          const { State } = await this.inspect(id, containerId, opts);
          if (State.Status === 'running' || State.Status === 'paused') await this.docker('stop', '-t', '0', containerId);
        } else await this.docker('rm', '--force', containerId);
      }
    });
  }

  // Docker gives each container a root directory of its own, owned by root. After every start and
  // before the first attach, while envd is the only process, a privileged exec gives `/` to the task
  // user. It runs only the static envd that the data directory mounts read-only, so nothing the task
  // left in its root runs with privileges. A failed restart stops the original container.
  private async ownRoot(containerId: string, signal?: AbortSignal) {
    await this.command(['exec', '--privileged', '--user', '0:0', containerId, '/usr/local/bin/envd', 'own-root'], signal);
  }

  private async memory(containerId: string): Promise<number> {
    // Docker exposes cgroup v2 memory.current as memory_stats.usage.
    const stats = await this.request('/containers/' + containerId + '/stats?stream=false&one-shot=true');
    if (stats.statusCode !== 200) { stats.destroy(); throw new Error('Cannot read container memory'); }
    const { memory_stats } = await json(stats) as { memory_stats: { usage: number } };
    if (!Number.isSafeInteger(memory_stats.usage) || memory_stats.usage < 0) throw new Error('Invalid cgroup usage');
    return memory_stats.usage;
  }

  async open(id: string) {
    const key = this.key(id);
    const cached = handles.get(key);
    if (!cached) return this.remember(id, () => this.attach(id));
    const handle = await cached;
    return this.inspectOwner(id, undefined, async (container, expire) => {
      if (container instanceof Error) throw container;
      if (handles.get(key) !== cached) throw new Error('Environment handle expired');
      if (!['running', 'paused'].includes(container.State.Status)) {
        expire();
        throw new Error('Environment is stopped');
      }
      if (container.State.Status === 'running') await attachments.get(cached)!.connect();
      return handle;
    });
  }

  destroy(id: string, expected?: EnvironmentBinding): Promise<void> {
    return this.remove(id, expected);
  }

  private async attach(id: string, expectedId?: string, signal?: AbortSignal) {
    const { Id: containerId, State } = await this.inspect(id, expectedId, undefined, signal);
    if (!['running', 'paused'].includes(State.Status)) throw new Error('Environment is stopped');
    const [wire, transport] = duplexPair();
    const attach = () => {
      const child = spawn('docker', ['--host', 'unix://' + this.socket, 'attach', '--sig-proxy=false', '--detach-keys=', containerId],
        { stdio: ['pipe', 'pipe', 'inherit'] });
      child.once('error', error => {
        markSpawnError(error);
        wire.destroy(error);
      });
      // A process that did not start may have no pipes; its error follows.
      if (child.pid === undefined) return;
      child.stdin.once('error', error => wire.destroy(error));
      child.once('close', code => {
        if (code !== 0 && !wire.destroyed) wire.destroy(new Error('Docker attach exited with ' + code));
      });
      wire.once('close', () => { child.kill(); });
      transport.pipe(child.stdin);
      child.stdout.pipe(transport);
    };
    const key = this.key(id);
    const owner = handles.get(key)!;
    const forget = () => { if (handles.get(key) === owner) handles.delete(key); };
    wire.once('close', forget);
    let attached = false;
    const connect = async () => {
      if (!attached) { attach(); attached = true; }
      await ready;
    };
    const action = async (...args: string[]) => { await this.docker(...args, containerId); };
    const transition = async (command: 'pause' | 'unpause', target: 'paused' | 'running') => {
      const [result] = await Promise.allSettled([action(command)]);
      if (result.status === 'rejected' && (await this.inspect(id, containerId)).State.Status !== target) throw result.reason;
    };
    let removed = false;
    const handle = attachEnvironment(wire, {
      refreshSkills: async sources => {
        const entry = this.recoverSkills(id);
        if (removed || !entry?.owned) throw new Error('Skills ownership changed');
        await refreshSkills(entry.skills, sources);
      },
      memoryCurrent: () => this.memory(containerId),
      pause: () => transition('pause', 'paused'),
      resume: async () => {
        const current = await this.inspect(id, containerId);
        if (current.State.Status !== 'running') await transition('unpause', 'running');
        await connect();
      },
      reclaim: async () => {
        // SIGKILL also releases a frozen cgroup for container shutdown.
        await action('kill', '--signal=KILL');
        await action('wait');
        forget();
        wire.destroy();
      },
      destroy: async () => {
        if (!removed) {
          await action('rm', '--force');
          removed = true;
          forget();
          wire.destroy();
        }
        await this.removeSkills(id);
      },
    }, new EgressProxy(id));
    const ready = handle.ready();
    attachments.set(owner, { containerId, connect, close: () => { forget(); wire.destroy(); } });
    void ready.then(undefined, error => wire.destroy(error));
    if (State.Status === 'running') {
      const onAbort = () => { wire.destroy(abortError(signal!)); };
      if (signal?.aborted) {
        onAbort();
        await ready;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        await connect();
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
    }
    return handle;
  }
}
