import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { hostname } from 'node:os';
import { DockerDriver, taskRuntime } from './dockerDriver';
import type { EnvDriver } from './driver';
import { envctlSocket, RunscDriver } from './runscDriver';
import { permittedAddresses } from './egressProxy';

/**
 * envctl and Docker with runsc isolate task system calls behind gVisor's user-space kernel.
 * Docker with runc uses the host Linux kernel with namespaces, dropped capabilities and cgroups.
 * The task user can install software under /etc and /usr. Reclaim and recreation retain that
 * environment's writable layer. Register Docker's runsc runtime with --overlay2=none to keep
 * those writes in the container layer. Set ABU_DOCKER_STORAGE_QUOTA=1 on a quota-capable storage
 * driver to enforce the writable-layer limit. envctl applies project quotas where supported.
 * ABU_HOST_SUBNETS adds host CIDRs to the interfaces visible to the server on each connection.
 */
export function selectEnvDriver(): EnvDriver {
  const ctl = statSync(envctlSocket, { throwIfNoEntry: false });
  if (ctl) {
    if (!ctl.isSocket()) throw new Error('Invalid envctl socket');
    return new RunscDriver();
  }
  const socket = '/var/run/docker.sock';
  const info = JSON.parse(execFileSync('docker', ['--host', 'unix://' + socket, 'info', '--format', '{{json .}}'], { encoding: 'utf8' }));
  const runtime = taskRuntime(process.env.ABU_TASK_RUNTIME, Object.keys(info.Runtimes));
  if (info.CgroupVersion !== '2') throw new Error('Docker requires cgroup v2');
  if (process.env.ABU_HOST_SUBNETS !== undefined) permittedAddresses([], process.env.ABU_HOST_SUBNETS.split(','));
  const mount = process.env.ABU_DATA_VOLUME ? { volume: process.env.ABU_DATA_VOLUME } :
    process.env.ABU_HOST_DATA_DIR ? { hostDirectory: process.env.ABU_HOST_DATA_DIR } : discoverDataMount(socket);
  return new DockerDriver(runtime, info.MemTotal, process.env.ABU_DOCKER_STORAGE_QUOTA === '1', mount, socket);
}

function discoverDataMount(socket: string) {
  const { mounts, configured }: {
    mounts: { Destination: string; Type: string; Name?: string; Source: string; RW: boolean }[];
    configured: { Target: string; VolumeOptions?: { Subpath?: string } }[] | null;
  } = JSON.parse(
    execFileSync('docker', ['--host', 'unix://' + socket, 'container', 'inspect', '--format',
      '{"mounts":{{json .Mounts}},"configured":{{json .HostConfig.Mounts}}}', hostname()], { encoding: 'utf8' }),
  );
  const nested = mounts.find(entry => /^\/var\/lib\/abu\/(?:workspaces|cloud-folders|envs)(?:\/|$)/u.test(entry.Destination));
  if (nested) throw new Error('Nested Docker data mount requires a single shared data source: ' + nested.Destination);
  const mount = mounts.find(entry => entry.Destination === '/var/lib/abu');
  if (mount?.RW && mount.Type === 'volume' && mount.Name) {
    const subpath = configured?.find(spec => spec.Target === mount.Destination)?.VolumeOptions?.Subpath;
    return { volume: mount.Name, subpath };
  }
  if (mount?.RW && mount.Type === 'bind') return { hostDirectory: mount.Source };
  throw new Error('Docker server requires a writable data volume or bind mount at /var/lib/abu');
}
