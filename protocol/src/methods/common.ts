import { z } from 'zod';

export const id = z.string().min(1);
export const name = z.string().min(1);
export const uint = z.int().nonnegative();
export const timestamp = uint;
export const versionNumber = z.int().positive();
export const jsonValue = z.json();
export const jsonObject = z.record(z.string(), jsonValue);
export const sha256 = z.string().regex(/^[0-9a-f]{64}$/i);
export const base64 = z.base64().min(1);
export const clientRequestId = z.uuidv4();
/** An expert of a run: the id of the call that started it, followed by `:` and its place when the call started a batch. */
export const expertName = z.string().min(1).max(512);
export const empty = z.strictObject({}).default({});
export const ack = z.strictObject({ ok: z.literal(true) });

export function mutation<Shape extends z.ZodRawShape>(shape: Shape) {
  return z.strictObject({ ...shape, clientRequestId });
}

export const transfer = z.strictObject({
  transferId: id,
  kind: z.enum(['upload', 'download', 'writeBack', 'backup', 'restore', 'screencast', 'toolResult']),
  offset: uint,
});
