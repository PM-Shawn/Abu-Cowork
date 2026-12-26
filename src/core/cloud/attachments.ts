/**
 * The images and files a person attaches to a cloud task in the composer. They go to the server
 * with the task, into `.abu-attachments/` of the folder the task works in, and the message
 * names them where the task sees that folder (`/workspace`). Write-back leaves that folder out,
 * so nothing appears in the computer's folder that the person did not put there.
 * Relative imports only: the main process loads this file directly.
 */

import { portablePathKey } from '../../../protocol/src/index.ts';
import { CLOUD_ATTACHMENT_DIR, CLOUD_WORKSPACE } from './workspacePaths.ts';

export { CLOUD_ATTACHMENT_DIR, CLOUD_WORKSPACE };

/** A file of this computer sent with the task under `name` in the attachment folder. */
export interface CloudAttachment {
  source: string;
  name: string;
}

export function isCloudAttachmentPath(path: string): boolean {
  return path === CLOUD_ATTACHMENT_DIR || path.startsWith(`${CLOUD_ATTACHMENT_DIR}/`);
}

/** A name that stands for one file in the attachment folder. */
export function isAttachmentName(name: string): boolean {
  return name !== '' && name !== '.' && name !== '..' && !/[/\\\0`\r\n]/u.test(name);
}

const slashes = (path: string) => path.replace(/\\/gu, '/');

function baseName(path: string): string {
  const parts = slashes(path).split('/').filter(Boolean);
  const name = parts[parts.length - 1] ?? '';
  // The message names each attachment in backticks on its own line.
  const cleaned = name.replace(/[`\r\n\0]/gu, '_');
  return isAttachmentName(cleaned) ? cleaned : 'attachment';
}

function numbered(name: string, count: number): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)} (${count})${name.slice(dot)}` : `${name} (${count})`;
}

/** `base`, or that name with a number when `taken` has one some computer holds as the same file. */
function freeName(base: string, taken: Set<string>): string {
  let name = base;
  for (let count = 2; taken.has(portablePathKey(name)); count++) name = numbered(base, count);
  taken.add(portablePathKey(name));
  return name;
}

/** A name for each of `names`, so that all of them can be in one folder. */
export function distinctNames(names: readonly string[]): string[] {
  const taken = new Set<string>();
  return names.map(name => freeName(name, taken));
}

/** The path of `file` inside `folder`, when the folder holds it. */
function inside(folder: string, file: string): string | null {
  const root = slashes(folder).replace(/\/+$/u, '');
  const target = slashes(file);
  return target.startsWith(`${root}/`) ? target.slice(root.length + 1) : null;
}

/**
 * Where the attachments of one task go in its folder. A cloud folder keeps the attachments of
 * every task that worked in it, so each task gets a folder of its own there (`group`).
 */
export function attachmentFolder(group?: string): string {
  return group === undefined ? CLOUD_ATTACHMENT_DIR : `${CLOUD_ATTACHMENT_DIR}/${group}`;
}

/** The group under which the saved results of a conversation that moves to the cloud are sent (`movedResults.ts`). */
export const SAVED_RESULTS_GROUP = 'saved-results';

/** The name of a result saved as a file (`results/<name>` of a conversation). */
export function isSavedResultName(name: string): boolean {
  return /^[A-Za-z0-9_-]+\.txt$/.test(name);
}

/**
 * What goes with the task: a file inside the folder being sent is already there and is only
 * named; any other file is copied into the attachment folder under a name of its own.
 */
export function planCloudAttachments(
  paths: readonly string[],
  folder: string | null,
  group?: string,
): { staged: CloudAttachment[]; paths: string[] } {
  if (group !== undefined && !isAttachmentName(group)) throw new Error('Invalid attachment group');
  const staged: CloudAttachment[] = [];
  const named: string[] = [];
  const taken = new Set<string>();
  for (const source of paths) {
    const relative = folder ? inside(folder, source) : null;
    if (relative !== null) {
      named.push(`${CLOUD_WORKSPACE}/${relative}`);
      continue;
    }
    const name = freeName(baseName(source), taken);
    staged.push({ source, name });
    named.push(`${CLOUD_WORKSPACE}/${attachmentFolder(group)}/${name}`);
  }
  return { staged, paths: named };
}

/** The files of a task's first message among those of the folder sent with it, in the order both sides list them. */
export function firstMessageFiles<File extends { kind: string; path: string }>(files: readonly File[]): (File & { name: string })[] {
  const prefix = `${CLOUD_ATTACHMENT_DIR}/`;
  return files.filter(({ kind, path }) => kind === 'file' && path.startsWith(prefix) && isAttachmentName(path.slice(prefix.length)))
    .map((file) => ({ ...file, name: file.path.slice(prefix.length) }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** The person's words of a message, without the lines `messageWithAttachments` added for its files `names`. */
export function wordsOfMessage(message: string, names: readonly string[]): string {
  const root = `${CLOUD_WORKSPACE}/${CLOUD_ATTACHMENT_DIR}/`;
  const namesFile = (line: string) => {
    const path = /^\[Attachment: `([^`]+)`\]$/u.exec(line)?.[1];
    return path !== undefined && path.startsWith(root) && names.includes(path.slice(path.lastIndexOf('/') + 1));
  };
  const lines = message.split('\n');
  while (lines.length > 0 && namesFile(lines[lines.length - 1])) lines.pop();
  return lines.length === message.split('\n').length ? message : lines.join('\n').trimEnd();
}

/** The message the task gets: the person's words, then one line naming each attachment. */
export function messageWithAttachments(message: string, paths: readonly string[]): string {
  const lines = paths.map((path) => `[Attachment: \`${path}\`]`);
  return [message, lines.join('\n')].filter(Boolean).join('\n\n');
}
