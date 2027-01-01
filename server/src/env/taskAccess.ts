import { closeSync, constants, fchmodSync, fchownSync, fstatSync, openSync } from 'node:fs';

/**
 * Tasks write as their own account with the abu group as a supplementary group, so what the
 * daemon puts into a task folder gives that group what the owner has: directories 02770, files
 * 0660 or 0770. The modes are set on the entry itself, whatever umask the daemon runs with.
 */
export function taskFolderMode(type: 'Directory' | 'File', executable: boolean): number {
  return type === 'Directory' ? 0o2770 : executable ? 0o770 : 0o660;
}

/** The account new entries go to: with Docker the daemon runs as root and tasks have no group in common with it. */
let account: { uid: number; gid: number } | undefined;

export function setTaskAccount(next: { uid: number; gid: number } | undefined): void { account = next; }

/** Gives tasks the open directory or file `fd`. One a task put in the place of the daemon's stays as it is. */
export function shareDescriptor(fd: number, executable = false): void {
  const stat = fstatSync(fd);
  if (stat.uid !== process.getuid!()) return;
  if (account) fchownSync(fd, account.uid, account.gid);
  // A change of owner can clear the setgid bit, so the mode comes second.
  fchmodSync(fd, taskFolderMode(stat.isDirectory() ? 'Directory' : 'File', executable));
}

/** Gives tasks the directory or file at `path`; a link there is refused, never followed. */
export function shareEntry(path: string, executable = false): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try { shareDescriptor(fd, executable); } finally { closeSync(fd); }
}
