import { createHash } from 'node:crypto';
import { projectKey } from '@/core/memdir/projectKey';

export function workerProject(row: {
  workspace_kind: string | null;
  workspace_id: string | null;
  origin_path: string | null;
}): { projectKey?: string } {
  if (row.workspace_kind === 'upload' && row.origin_path) return { projectKey: projectKey(row.origin_path) };
  if (row.workspace_kind !== 'cloudFolder') return {};
  if (!row.workspace_id) throw new Error('Missing cloud folder identity');
  // Cloud folders keep their own prefix and case-sensitive identity across desktop upgrades.
  return { projectKey: 'cloud_folder_' + createHash('sha256').update(row.workspace_id).digest('hex') };
}
