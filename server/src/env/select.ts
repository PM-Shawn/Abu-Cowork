import { execFile, execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { hostname } from 'node:os';
import { posix } from 'node:path';
import { DockerDriver, taskRuntime, type DataMount } from './dockerDriver';
import { cancelledBy } from './driver';
import { envctlSocket, RunscDriver } from './runscDriver';
import { permittedAddresses } from './egressProxy';

/**
 * envctl and Docker with runsc isolate task system calls behind gVisor's user-space kernel.
 * Docker with runc uses the host Linux kernel with namespaces, dropped capabilities and cgroups.
 * The task user owns the environment's root file system, `/` included, and installs software
 * with apt, pip and npm without privileges. Every start mounts the agent read-only at
 * /usr/local/bin/envd from a copy outside that file system: the installer places it for envctl,
 * the Docker driver copies it out of the task image. Reclaim and recreation retain that
 * environment's writable layer. Register Docker's runsc runtime with --overlay2=none to keep
 * those writes in the container layer. Set ABU_DOCKER_STORAGE_QUOTA=1 on a quota-capable storage
 * driver to enforce the writable-layer limit. envctl applies project quotas where supported.
 * ABU_HOST_SUBNETS adds host CIDRs to the interfaces visible to the server on each connection.
 */
function localDriver() {
  const ctl = statSync(envctlSocket, { throwIfNoEntry: false });
  if (ctl) {
    if (!ctl.isSocket()) throw new Error('Invalid envctl socket');
    return new RunscDriver();
  }
}

const socket = '/var/run/docker.sock';
const infoArgs = ['--host', 'unix://' + socket, 'info', '--format', '{{json .}}'];
const inspectArgs = () => ['--host', 'unix://' + socket, 'container', 'inspect', '--format',
  '{"mounts":{{json .Mounts}},"configured":{{json .HostConfig.Mounts}}}', hostname()];

function configuredMount() {
  if (process.env.ABU_DATA_VOLUME) return { volume: process.env.ABU_DATA_VOLUME };
  if (process.env.ABU_HOST_DATA_DIR) return { hostDirectory: process.env.ABU_HOST_DATA_DIR };
}

function dockerDriver(raw: string, mount: () => DataMount, dataDir?: string) {
  const info = JSON.parse(raw);
  const runtime = taskRuntime(process.env.ABU_TASK_RUNTIME, Object.keys(info.Runtimes));
  if (info.CgroupVersion !== '2') throw new Error('Docker requires cgroup v2');
  if (process.env.ABU_HOST_SUBNETS !== undefined) permittedAddresses([], process.env.ABU_HOST_SUBNETS.split(','));
  return new DockerDriver(runtime, info.MemTotal, process.env.ABU_DOCKER_STORAGE_QUOTA === '1', mount(), socket, dataDir);
}

/** `dataDir` is the server's data directory, where the Docker driver keeps the agent of each task image. */
export function selectEnvDriver(dataDir?: string) {
  const local = localDriver();
  if (local) return local;
  const info = execFileSync('docker', infoArgs, { encoding: 'utf8' });
  return dockerDriver(info, () => configuredMount() ?? discoverDataMount(execFileSync('docker', inspectArgs(), { encoding: 'utf8' })), dataDir);
}

export async function selectProbeDriver(signal: AbortSignal, remaining: () => number, dataDir?: string) {
  const local = localDriver();
  if (local) return local;
  const query = (args: string[]) => new Promise<string | null>((resolve, reject) => {
    const timeout = remaining();
    if (signal.aborted || timeout <= 0) { resolve(null); return; }
    execFile('docker', args, { signal, timeout, killSignal: 'SIGKILL', encoding: 'utf8' }, (error, stdout) => {
      if (error) {
        if (cancelledBy(signal, error)) resolve(null);
        else if (error.killed && error.signal === 'SIGKILL' && error.code == null) {
          reject(Object.assign(new Error('Docker driver selection timed out', { cause: error }), { name: 'TimeoutError' }));
        } else reject(error);
        return;
      }
      resolve(signal.aborted || remaining() <= 0 ? null : stdout);
    });
  });
  const info = await query(infoArgs);
  if (info === null) return null;
  const mount = configuredMount();
  if (mount) return dockerDriver(info, () => mount, dataDir);
  const inspection = await query(inspectArgs());
  return inspection === null ? null : dockerDriver(info, () => discoverDataMount(inspection, dataDir), dataDir);
}

function discoverDataMount(raw: string, directory = process.env.ABU_DATA_DIR ?? '/var/lib/abu') {
  const { mounts, configured }: {
    mounts: { Destination: string; Type: string; Name?: string; Source: string; RW: boolean }[];
    configured: { Target: string; VolumeOptions?: { Subpath?: string } }[] | null;
  } = JSON.parse(raw);
  const data = posix.resolve(directory);
  const nested = mounts.find(entry => /^(?:workspaces|cloud-folders|envs)(?:\/|$)/u.test(posix.relative(data, entry.Destination)));
  if (nested) throw new Error('Nested Docker data mount requires a single shared data source: ' + nested.Destination);
  const mount = mounts.filter(entry => data === entry.Destination || data.startsWith(posix.join(entry.Destination, '/')))
    .sort((a, b) => b.Destination.length - a.Destination.length)[0];
  const suffix = mount && posix.relative(mount.Destination, data);
  if (mount?.RW && mount.Type === 'volume' && mount.Name) {
    const subpath = configured?.find(spec => spec.Target === mount.Destination)?.VolumeOptions?.Subpath;
    return { volume: mount.Name, subpath: [subpath, suffix].filter(Boolean).join('/') || undefined };
  }
  if (mount?.RW && mount.Type === 'bind') return { hostDirectory: posix.join(mount.Source, suffix) };
  throw new Error('Docker server requires a writable data volume or bind mount for ' + data);
}
