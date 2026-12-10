import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { DockerDriver, taskRuntime } from './dockerDriver';
import type { EnvDriver } from './driver';
import { envctlSocket, RunscDriver } from './runscDriver';
import { permittedAddresses } from './egressProxy';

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
  if (!process.env.ABU_HOST_SUBNETS) throw new Error('Set ABU_HOST_SUBNETS to the Docker host interface CIDRs');
  permittedAddresses([], process.env.ABU_HOST_SUBNETS.split(','));
  const mount = process.env.ABU_DATA_VOLUME ? { volume: process.env.ABU_DATA_VOLUME } :
    { hostDirectory: process.env.ABU_HOST_DATA_DIR ?? '/var/lib/abu' };
  return new DockerDriver(runtime, info.MemTotal, process.env.ABU_DOCKER_STORAGE_QUOTA === '1', mount, socket);
}
