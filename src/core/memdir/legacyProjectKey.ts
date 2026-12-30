/** Preserve the exact spelling passed to the legacy directory writer. */
export function sanitizePath(workspacePath: string): string {
  const name = workspacePath.replace(/\\/g, '/');
  const sanitized = name.replace(/[^a-zA-Z0-9]/g, '-');
  if (sanitized.length <= 200) return sanitized;
  let hash = 5381;
  for (let i = 0; i < name.length; i++) {
    hash = ((hash << 5) + hash + name.charCodeAt(i)) | 0;
  }
  return `${sanitized.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
}
