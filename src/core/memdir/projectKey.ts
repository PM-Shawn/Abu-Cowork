const MAX_SANITIZED_LENGTH = 200;

function djb2Hash(s: string): number {
  let hash = 5381;
  for (let i = 0; i < s.length; i++) {
    hash = ((hash << 5) + hash + s.charCodeAt(i)) | 0;
  }
  return hash;
}

/** Convert a workspace path into the existing project directory name. */
export function sanitizePath(name: string): string {
  const sanitized = name.replace(/[^a-zA-Z0-9]/g, '-');
  if (sanitized.length <= MAX_SANITIZED_LENGTH) {
    return sanitized;
  }
  const hash = Math.abs(djb2Hash(name)).toString(36);
  return `${sanitized.slice(0, MAX_SANITIZED_LENGTH)}-${hash}`;
}

/** Resolve the same project directory from a supplied key or a workspace path. */
export function resolveProjectKey(workspacePath?: string | null, projectKey?: string): string | undefined {
  if (projectKey !== undefined) {
    if (!/^[a-zA-Z0-9_-]+$/.test(projectKey)) throw new Error('Invalid project key');
    return projectKey;
  }
  return workspacePath ? sanitizePath(workspacePath.replaceAll('\\', '/')) : undefined;
}
