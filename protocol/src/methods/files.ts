import { z } from 'zod';
import { portablePathKey } from '../libraryFiles.mjs';
import { ack, clientRequestId, empty, id, mutation, sha256, timestamp, transfer, uint } from './common.ts';

const relativePath = z.string().min(1).refine((path) =>
  !/^[a-z]:/iu.test(path) && !path.includes('\\') && !path.includes('\u0000') && !path.startsWith('/'), {
  message: 'Expected a relative path with slash separators',
});
export const filePath = relativePath.refine((path) =>
  path.split('/').every((part) => part !== '' && part !== '.' && part !== '..'), {
  message: 'Expected a canonical relative file path',
});

function linkStaysInFolder(path: string, target: string): boolean {
  let depth = path.split('/').length - 1;
  for (const part of target.split('/')) {
    if (part === '..') depth -= 1;
    else if (part !== '' && part !== '.') depth += 1;
    if (depth < 0) return false;
  }
  return true;
}

/**
 * The way from each link of `entries` to its target passes through no other link of `entries`:
 * every folder on that way is a real folder, so the target leads where `linkStaysInFolder` counts
 * it. A link reached through another link (`q -> p/..` beside `p -> .`) can lead out of the
 * folder. Names compare as some computer holds them as one (`portablePathKey`): a disk that
 * does not tell case apart follows `P/..` through the link `p`.
 */
export function linksPassNoLink(entries: ReadonlyArray<{ path: string; linkTarget?: string }>): boolean {
  const links = new Set(entries.filter((entry) => entry.linkTarget !== undefined).map((entry) => portablePathKey(entry.path)));
  return entries.every((entry) => {
    if (entry.linkTarget === undefined) return true;
    const reached = entry.path.split('/').slice(0, -1);
    for (const part of entry.linkTarget.split('/').filter((step) => step !== '' && step !== '.').slice(0, -1)) {
      if (part === '..') reached.pop();
      else {
        reached.push(part);
        if (links.has(portablePathKey(reached.join('/')))) return false;
      }
    }
    return true;
  });
}

const manifestFields = {
  path: filePath,
  size: uint,
  sha256,
  mtime: timestamp,
  executable: z.boolean(),
  chunks: z.array(sha256),
};
const uploadFile = z.discriminatedUnion('kind', [
  z.strictObject({ ...manifestFields, kind: z.literal('file') }),
  z.strictObject({ ...manifestFields, kind: z.literal('symlink'), linkTarget: relativePath }),
]).refine((file) => {
  if (file.kind === 'file') return file.chunks.length === Math.ceil(file.size / (4 * 1024 * 1024));
  return linkStaysInFolder(file.path, file.linkTarget);
}, { message: 'Expected one digest per 4 MiB file chunk or a link target inside the folder' });

const changeFields = { path: filePath, size: uint, executable: z.boolean() };
const writtenFields = { ...changeFields, newSha256: sha256, linkTarget: relativePath.optional() };
export const fileChanges = z.array(z.discriminatedUnion('kind', [
  z.strictObject({ ...writtenFields, kind: z.literal('created'), baseSha256: z.null().optional() }),
  z.strictObject({ ...writtenFields, kind: z.literal('modified'), baseSha256: sha256 }),
  z.strictObject({ ...changeFields, kind: z.literal('deleted'), baseSha256: sha256, newSha256: z.null().optional() }),
]).refine((change) => !('linkTarget' in change) || change.linkTarget === undefined ||
  linkStaysInFolder(change.path, change.linkTarget), { message: 'Expected a link target inside the folder' }))
  .refine((changes) => linksPassNoLink(changes.map((change) => ({ path: change.path, linkTarget: 'linkTarget' in change ? change.linkTarget : undefined }))),
    { message: 'Expected no link reached through another link' });
/** The longest name of an excluded result, in UTF-8 bytes. */
export const MAX_EXCLUDED_NAME_BYTES = 1024;
const utf8 = new TextEncoder();
/**
 * An entry of the task folder that stays on the server, with why: names a computer may hold as
 * one file (`portablePathKey`), a file with another hard link, a link out of the folder, neither
 * file, folder nor link, or a name not every computer can hold (`isPortableName`). `name` is its
 * path in the folder, cut to `MAX_EXCLUDED_NAME_BYTES`, for showing only: it may be a name no
 * computer can write, so it is never checked as a path and never used for a file operation.
 */
export const excludedResult = z.strictObject({
  name: z.string().min(1).refine((name) => utf8.encode(name).length <= MAX_EXCLUDED_NAME_BYTES,
    { message: `Expected at most ${MAX_EXCLUDED_NAME_BYTES} bytes` }),
  reason: z.enum(['nameConflict', 'hardLink', 'linkOutside', 'special', 'unportableName']),
});
const resultRevision = uint;
const appliedFile = z.discriminatedUnion('outcome', [
  z.strictObject({ path: filePath, outcome: z.literal('written'), newSha256: sha256 }),
  z.strictObject({ path: filePath, outcome: z.enum(['deleted', 'savedAside', 'skipped']), newSha256: sha256.optional() }),
]);
const cloudFolder = z.strictObject({ id, name: z.string().min(1), createdAt: timestamp });
const folderFile = z.strictObject({ path: filePath, size: uint, sha256, mtime: timestamp, executable: z.boolean() });
const uploadTransfer = transfer.extend({ kind: z.literal('upload') });
const downloadTransfer = transfer.extend({ kind: z.literal('download') });

/** The most test data one speed test sends; the server refuses more (tech plan §11.1). */
export const MAX_SPEED_TEST_BYTES = 1024 ** 3;

export const fileMethods = {
  // Before sending (tech plan §11.1): the server's free space, and with `speedTest` an upload
  // the computer fills with test data for 2 seconds and the server throws away.
  'uploads.estimate': {
    params: z.strictObject({ speedTest: z.boolean() }),
    result: z.strictObject({ freeBytes: uint, capacityKind: z.enum(['disk', 'plan']), speedTest: uploadTransfer.optional() }),
  },
  /**
   * A folder that does not fit in the free space (`uploadSpaceNeeded`) is answered with
   * `noSpace` and the space it needs; nothing of a new upload is kept then. With
   * `conversationId`, the files are the attachments of a later message of that cloud task, all
   * under one `.abu-attachments/<group>/`, and the commit puts them into the task's folder.
   */
  'uploads.begin': {
    params: mutation({
      files: z.array(uploadFile).refine((files) => linksPassNoLink(files.map((file) => ({
        path: file.path, linkTarget: file.kind === 'symlink' ? file.linkTarget : undefined,
      }))), { message: 'Expected no link reached through another link' }),
      conversationId: id.optional(),
    }),
    result: z.union([
      z.strictObject({ uploadId: id, missing: z.array(sha256), freeBytes: uint, capacityKind: z.enum(['disk', 'plan']) }),
      z.strictObject({ noSpace: z.literal(true), neededBytes: uint, freeBytes: uint, capacityKind: z.enum(['disk', 'plan']) }),
    ]),
  },
  'uploads.put': { params: mutation({ uploadId: id, chunkSha256: sha256 }), result: uploadTransfer },
  'uploads.commit': { params: mutation({ uploadId: id }), result: z.strictObject({ workspaceId: id }) },
  /**
   * The computer gives up an upload it began: an upload not yet committed, or a folder committed
   * for no task yet, is removed with what it kept, and leaves room for another. Attachments
   * already committed into a conversation and a folder a task works in stay. An upload that is
   * already gone is answered the same. The upload is named by its `uploadId`, or, when the
   * answer of `uploads.begin` never arrived, by the `clientRequestId` of that request
   * (`beginRequestId`); a request that began nothing is answered the same.
   */
  'uploads.abort': {
    params: z.union([mutation({ uploadId: id }), mutation({ beginRequestId: clientRequestId })]),
    result: ack,
  },
  /**
   * The computer has no more use for what it uploaded with the `uploads.begin` `beginRequestId`
   * (servers advertising `inputs`). `released`: nothing of it is used, it is removed, and the
   * request begins no upload any more. `taken`: a task or a sent message uses it, and it stays.
   * `busy`: it is being committed, and nothing changed.
   */
  'uploads.release': {
    params: z.strictObject({ beginRequestId: clientRequestId }),
    result: z.strictObject({ state: z.enum(['released', 'taken', 'busy']) }),
  },
  /**
   * `revision` counts the runs whose results the folder holds; each run that ends adds one.
   * `runId` is the last run that ended, whose reply shows what the write-back changed. `runIds`
   * are the runs that ended since the last receipt, in order: the changes are theirs.
   */
  'results.changes': {
    params: z.strictObject({ conversationId: id }),
    result: z.strictObject({ revision: resultRevision, runId: id.optional(), runIds: z.array(id).optional(), changes: fileChanges, excluded: z.array(excludedResult) }),
  },
  'results.get': {
    params: z.strictObject({ conversationId: id, path: filePath }),
    result: transfer.extend({ kind: z.enum(['download', 'writeBack']), revision: resultRevision, sha256, size: uint }),
  },
  /**
   * Taken only from the computer the task came from. A receipt for an earlier `revision` than
   * the current one is answered as handled and changes nothing.
   */
  'results.applied': {
    params: mutation({ conversationId: id, revision: resultRevision, applied: z.array(appliedFile) }),
    result: ack,
  },
  'cloudFolders.list': { params: empty, result: z.strictObject({ items: z.array(cloudFolder) }) },
  'cloudFolders.create': {
    params: mutation({ name: z.string().min(1) }),
    result: z.strictObject({ folderId: id }),
  },
  'cloudFolders.delete': { params: mutation({ folderId: id }), result: ack },
  'cloudFolders.files.list': {
    params: z.strictObject({ folderId: id, path: filePath.optional() }),
    result: z.strictObject({ items: z.array(folderFile) }),
  },
  // `conversationId` and `messageId` (servers advertising `inputs`): the message the file is attached
  // to. The conversation of a task that is still to be created is named as well.
  'cloudFolders.files.put': {
    params: mutation({ folderId: id, ...folderFile.shape, conversationId: id.optional(), messageId: id.optional() })
      .refine(({ conversationId, messageId }) => (conversationId === undefined) === (messageId === undefined), {
        message: 'An attachment names its conversation and its message',
      }),
    result: uploadTransfer,
  },
  'cloudFolders.files.get': {
    params: z.strictObject({ folderId: id, path: filePath }),
    result: downloadTransfer,
  },
  'cloudFolders.files.delete': { params: mutation({ folderId: id, path: filePath }), result: ack },
};
