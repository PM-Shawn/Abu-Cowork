import { z } from 'zod';
import { normalizeBrowserOrigin } from '@/core/permissions/browserToolPolicy';
import { parseApprovedUploadFiles } from '../../../abu-browser-bridge/src/locators';

const origin = z.string().refine(value => normalizeBrowserOrigin(value) === value,
  'An approved browser origin must be an HTTP(S) origin');
const fileId = z.union([z.number().finite().nonnegative(), z.string().regex(/^(?:0|[1-9][0-9]*)$/)]);
const file = z.strictObject({
  path: z.string().min(1), name: z.string().min(1), size: z.number().int().nonnegative(),
  mtimeMs: z.number().int().nonnegative(), ino: fileId.optional(), dev: fileId.optional(),
});
const schema = z.strictObject({
  unattended: z.boolean(),
  expectedOrigin: origin.optional(),
  popupOrigin: origin.optional(),
  expectedFrameOrigins: z.record(z.string().regex(/^f\d+$/), origin).optional(),
  approvedUploadFiles: z.array(file).refine(value => parseApprovedUploadFiles(value) !== null,
    'The approved upload list must include bounded files and their original identities').optional(),
  createIfEmpty: z.literal(false).optional(),
  framesForTab: z.number().int().positive().optional(),
});

/** Supplied by the trusted executor for this exact final tool invocation. */
export type RuntimeBrowserAuthorization = Readonly<z.infer<typeof schema>>;

/** Copy the grant before asynchronous work; model arguments never enter it. */
export function captureRuntimeBrowserAuthorization(raw: unknown): RuntimeBrowserAuthorization {
  const grant = schema.parse(raw);
  if (grant.expectedFrameOrigins) Object.freeze(grant.expectedFrameOrigins);
  if (grant.approvedUploadFiles) {
    for (const approved of grant.approvedUploadFiles) Object.freeze(approved);
    Object.freeze(grant.approvedUploadFiles);
  }
  return Object.freeze(grant);
}
