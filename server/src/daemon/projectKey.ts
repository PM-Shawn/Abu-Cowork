import { createHash } from 'node:crypto';
import { resolveProjectKey } from '@/core/memdir/projectKey';

export function workerProject(row: {
  workspace_kind: string | null;
  workspace_id: string | null;
  origin_path: string | null;
}): { projectKey?: string } {
  if (row.workspace_kind === 'upload' && row.origin_path) return { projectKey: resolveProjectKey(row.origin_path) };
  if (row.workspace_kind !== 'cloudFolder') return {};
  if (!row.workspace_id) throw new Error('Missing cloud folder identity');
  // Desktop keys cannot contain underscores. The digest preserves case distinctions on Windows.
  return { projectKey: 'cloud_folder_' + createHash('sha256').update(row.workspace_id).digest('hex') };
}
