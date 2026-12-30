import { z } from 'zod';
import { ProtocolError } from './errors.ts';
import { base64 } from './methods/common.ts';

export const PAIR_TCP_PORT = 7810;
const MAX_FRAME_LENGTH = 16 * 1024;
const PREFIX_LENGTH = 4;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export const pairChannel = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{4}$/);
// Answer to `join`. A channel that does not exist, was used or has expired is `unavailable`,
// so a joiner cannot tell which channel numbers are registered.
export const pairChannelState = z.enum(['waiting', 'unavailable', 'offline']);
const pairFrameSchema = z.discriminatedUnion('t', [
  z.strictObject({ t: z.literal('join'), channel: pairChannel }),
  z.strictObject({ t: z.literal('status'), state: pairChannelState }),
  z.strictObject({ t: z.literal('spake2'), message: base64 }),
  z.strictObject({ t: z.literal('confirm'), confirmation: base64 }),
  z.strictObject({ t: z.literal('sealed'), nonce: base64, ciphertext: base64 }),
]);

export type PairFrame = z.infer<typeof pairFrameSchema>;

function validatePairFrame(frame: unknown): PairFrame {
  const parsed = pairFrameSchema.safeParse(frame);
  if (!parsed.success) throw new ProtocolError('Invalid pair frame', { cause: parsed.error });
  return parsed.data;
}

function validateLength(length: number): void {
  if (length === 0 || length > MAX_FRAME_LENGTH) {
    throw new ProtocolError(`Invalid pair frame length: ${length}`);
  }
}

export function encodePairFrame(frame: PairFrame): Uint8Array {
  const payload = encoder.encode(JSON.stringify(validatePairFrame(frame)));
  validateLength(payload.byteLength);
  const bytes = new Uint8Array(PREFIX_LENGTH + payload.byteLength);
  new DataView(bytes.buffer).setUint32(0, payload.byteLength);
  bytes.set(payload, PREFIX_LENGTH);
  return bytes;
}

export function decodePairFrames(buffer: Uint8Array): { frames: PairFrame[]; rest: Uint8Array } {
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const frames: PairFrame[] = [];
  let offset = 0;
  while (offset + PREFIX_LENGTH <= buffer.byteLength) {
    const length = view.getUint32(offset);
    validateLength(length);
    const end = offset + PREFIX_LENGTH + length;
    if (end > buffer.byteLength) break;
    const raw: unknown = JSON.parse(decoder.decode(buffer.subarray(offset + PREFIX_LENGTH, end)));
    frames.push(validatePairFrame(raw));
    offset = end;
  }
  return { frames, rest: buffer.subarray(offset) };
}

export function channelGroup(channel: string): 'cn' | 'global' {
  if (!/^[0-9A-HJKMNP-TV-Z]/.test(channel)) throw new ProtocolError('Invalid pairing channel');
  return /^[0-9A-F]/.test(channel) ? 'cn' : 'global';
}
