/**
 * What this computer keeps about cloud task transfers until they finish: a folder being sent
 * (`upload`) and results being written back (`writeBack`). The Electron main process stores
 * them in SQLite (`electron/cloud/uploadRecords.cjs`) and checks every read and write against
 * these schemas. Relative imports only: the main process loads this file directly.
 */
import { z } from 'zod';
import { methods } from '../../../protocol/src/index.ts';

const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
const requestId = z.uuidv4();
const uint = z.int().nonnegative();
const decimalId = z.string().regex(/^\d+$/u);

/** A file of the manifest, with the name as the disk spells it (macOS may keep it NFD). */
export const scannedFileSchema = z.strictObject({
  path: z.string().min(1),
  localPath: z.string().min(1),
  kind: z.enum(['file', 'symlink']),
  size: uint,
  sha256,
  mtime: uint,
  executable: z.boolean(),
  chunks: z.array(sha256),
  linkTarget: z.string().min(1).optional(),
  dev: decimalId.optional(),
  ino: decimalId.optional(),
});
export type ScannedFile = z.infer<typeof scannedFileSchema>;

export const excludedFileSchema = z.strictObject({
  path: z.string().min(1),
  reason: z.enum(['sensitive', 'linkOutside', 'special', 'hardLink', 'nameConflict']),
});
export type ExcludedFile = z.infer<typeof excludedFileSchema>;

const folderIdentitySchema = z.strictObject({ device: decimalId, inode: decimalId });
export type FolderIdentity = z.infer<typeof folderIdentitySchema>;

export const folderScanSchema = z.strictObject({
  root: z.string().min(1),
  identity: folderIdentitySchema,
  files: z.array(scannedFileSchema),
  excluded: z.array(excludedFileSchema),
  totalBytes: uint,
});
export type FolderScan = z.infer<typeof folderScanSchema>;

const createParams = methods['tasks.create'].params.shape;
export const cloudTaskRequestSchema = z.strictObject({
  message: createParams.message,
  permissionMode: createParams.permissionMode,
  model: createParams.model,
  goal: createParams.goal,
  teamId: createParams.teamId,
});
export type CloudTaskRequest = z.infer<typeof cloudTaskRequestSchema>;

/** `abandoning`: the upload is being given up (`abortUpload`); it is only given up from then on, never sent. */
export const uploadStateSchema = z.enum(['uploading', 'noSpace', 'created', 'abandoning']);

export const uploadRecordSchema = z.strictObject({
  kind: z.literal('upload'),
  /** The `uploads.begin` request; it names the record. */
  clientRequestId: requestId,
  /** The record of `operations.ts` whose files these are; it alone sends and ends them. */
  opId: z.uuidv4().optional(),
  serverId: z.string().min(1),
  /** The folder of this computer the task works in; null for a task that has only attachments or none. */
  scan: folderScanSchema.nullable(),
  /**
   * A task that sends nothing: it works in a new empty folder or in a cloud folder, and the record
   * keeps only the request that creates it, so a send asked again creates no second task.
   */
  workspace: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('empty') }),
    z.strictObject({ kind: z.literal('cloudFolder'), cloudFolderId: z.string().min(1) }),
  ]).optional(),
  /** The conversation of this computer that sent the task and its message: a restart joins the send to them again. */
  localConversationId: z.string().min(1).optional(),
  messageId: z.string().min(1).optional(),
  /** The attachments, copied under `.abu-attachments/` of a folder of the main process (`attachments.ts`). */
  attachments: folderScanSchema.optional(),
  handoffConversationId: z.string().min(1).optional(),
  /** An existing cloud conversation whose follow-up message these attachments belong to. */
  attachmentConversationId: z.string().min(1).optional(),
  /** The task the upload creates; the files of a later message have none. */
  task: cloudTaskRequestSchema.optional(),
  commitRequestId: requestId,
  createRequestId: requestId,
  /** One request per chunk, kept so a repeat resumes the same server offer. */
  putRequestIds: z.record(sha256, requestId),
  uploadId: z.string().min(1).nullable(),
  /** Chunks the server confirmed. */
  confirmed: z.array(sha256),
  state: uploadStateSchema,
  /** `tasks.create` was sent for the upload: its task may exist whether or not the answer came. */
  creating: z.literal(true).optional(),
  /**
   * The `tasks.abandonCreate` request that gives up the task of a `creating` record. The main
   * process gives it with the mark `abandoning`, so a request whose answer was lost is sent again
   * as the same one.
   */
  abandonRequestId: requestId.optional(),
  space: z.strictObject({ neededBytes: uint, freeBytes: uint }).optional(),
  workspaceId: z.string().min(1).optional(),
  conversationId: z.string().min(1).optional(),
  queuePosition: uint.optional(),
});
export type UploadRecord = z.infer<typeof uploadRecordSchema>;

/** The scans an upload sends: the folder, then the attachments. */
export function uploadScans(record: Pick<UploadRecord, 'scan' | 'attachments'>): FolderScan[] {
  return [record.scan, record.attachments].filter((scan): scan is FolderScan => Boolean(scan));
}

/** The bytes an upload sends. */
export function uploadBytes(record: Pick<UploadRecord, 'scan' | 'attachments'>): number {
  return uploadScans(record).reduce((sum, scan) => sum + scan.totalBytes, 0);
}

/** The fields the renderer changes as an upload moves on; the rest are fixed when it starts. */
export const uploadPatchSchema = uploadRecordSchema.pick({
  putRequestIds: true, uploadId: true, confirmed: true, state: true, creating: true, space: true, workspaceId: true,
  conversationId: true, queuePosition: true, commitRequestId: true,
}).partial().strict();
export type UploadPatch = z.infer<typeof uploadPatchSchema>;

export const fileChangeSchema = methods['results.changes'].result.shape.changes.element;
export type FileChange = z.infer<typeof fileChangeSchema>;
export const appliedFileSchema = methods['results.applied'].params.shape.applied.element;
export type AppliedFile = z.infer<typeof appliedFileSchema>;

export const writeBackRecordSchema = z.strictObject({
  kind: z.literal('writeBack'),
  /** The `results.applied` request; one write-back of one conversation. */
  clientRequestId: requestId,
  serverId: z.string().min(1),
  conversationId: z.string().min(1),
  root: z.string().min(1),
  rootIdentity: folderIdentitySchema.optional(),
  /** The revision of the results `changes` lists; the receipt names it. */
  revision: z.number().int().nonnegative(),
  changes: z.array(fileChangeSchema),
  /** What happened to each file so far, by path; a file listed here is never written again. */
  outcomes: z.record(z.string(), appliedFileSchema),
  /** Names of the files saved beside the originals, by path. */
  asideNames: z.record(z.string(), z.string()),
  /** Links left in the cloud, by path: written here, each would lead through a link of this folder. */
  linksLeft: z.array(z.string()).optional(),
});
export type WriteBackRecord = z.infer<typeof writeBackRecordSchema>;

export const transferRecordSchema = z.discriminatedUnion('kind', [uploadRecordSchema, writeBackRecordSchema]);
export type TransferRecord = z.infer<typeof transferRecordSchema>;
