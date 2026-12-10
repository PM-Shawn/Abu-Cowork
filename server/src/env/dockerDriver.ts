import { environmentId, environmentLimits, proxyEnvironment, type Workspace } from './driver';
import { posix } from 'node:path';

export const dockerRuntimeArgs = ['--overlay2=none'] as const;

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
  totalBytes: number, supportsQuota: boolean, data: DataMount = { hostDirectory: '/var/lib/abu' },
): string[] {
  const { memoryBytes, cpus, pids } = environmentLimits(totalBytes);
  if (runtime !== 'runsc' && runtime !== 'runc') throw new Error('Invalid task runtime');
  if (!['upload', 'empty', 'cloudFolder'].includes(workspace.kind)) throw new Error('Invalid workspace kind');
  const folder = workspace.kind === 'cloudFolder' ? 'cloud-folders' : 'workspaces';
  return [
    'create', '--interactive', '--name', environmentId(id), `--runtime=${runtime}`, '--network=none',
    `--cpus=${cpus}`, `--pids-limit=${pids}`, `--memory=${memoryBytes}`, `--memory-swap=${memoryBytes}`,
    '--cap-drop=ALL', '--security-opt=no-new-privileges', ...(supportsQuota ? ['--storage-opt=size=20g'] : []),
    '--mount', `${mountSource(data, `${folder}/${environmentId(workspace.id)}`)},dst=/workspace`,
    '--mount', `${mountSource(data, `envs/${id}/skills`)},dst=/opt/abu-skills,readonly`,
    ...Object.entries(proxyEnvironment).flatMap(([key, value]) => ['--env', `${key}=${value}`]),
    `abu-task:${environmentId(version)}`,
  ];
}
