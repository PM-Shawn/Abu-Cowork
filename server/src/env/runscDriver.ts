import { environmentId } from './driver';

export function runscArgs(action: 'create' | 'start' | 'pause' | 'resume' | 'delete', envId: string): string[] {
  const id = environmentId(envId);
  const flags = ['--root', '/run/abu-envctl/runsc', '--platform=systrap', '--network=none', '--overlay2=none'];
  switch (action) {
    case 'create': return [...flags, 'create', '--bundle', `/var/lib/abu/envs/${id}`, id];
    case 'delete': return [...flags, 'delete', '--force', id];
    case 'start':
    case 'pause':
    case 'resume': return [...flags, action, id];
    default: throw new Error('Unknown runsc operation');
  }
}
