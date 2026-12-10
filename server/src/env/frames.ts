// u32be length (including channel and request ID), u8 channel, u32be ID, payload.
// 0 control JSON, 1 stdout, 2 stderr, 3 stdin, 4 file bytes, 5 CDP, 6 egress.
export interface EnvFrame { channel: number; id: number; payload: Buffer }
const maxLength = 64 * 1024 * 1024 + 5;

function checkLength(length: number) {
  if (length < 5 || length > maxLength) throw new RangeError('Invalid frame length');
}
function checkChannel(channel: number) {
  if (!Number.isInteger(channel) || channel < 0 || channel > 6) throw new RangeError('Unknown environment channel');
}
export function encodeFrame({ channel, id, payload }: EnvFrame): Buffer {
  checkChannel(channel);
  if (!Number.isInteger(id) || id < 0 || id > 0xffffffff) throw new RangeError('Invalid request ID');
  const length = payload.length + 5;
  checkLength(length);
  const buffer = Buffer.allocUnsafe(4 + length);
  buffer.writeUInt32BE(length);
  buffer.writeUInt8(channel, 4);
  buffer.writeUInt32BE(id, 5);
  payload.copy(buffer, 9);
  return buffer;
}
export function decodeFrames(buffer: Buffer): { frames: EnvFrame[]; rest: Buffer } {
  const frames: EnvFrame[] = [];
  let offset = 0;
  while (buffer.length - offset >= 4) {
    const length = buffer.readUInt32BE(offset);
    checkLength(length);
    if (buffer.length - offset < length + 4) break;
    const channel = buffer.readUInt8(offset + 4);
    checkChannel(channel);
    const end = offset + 4 + length;
    frames.push({ channel, id: buffer.readUInt32BE(offset + 5), payload: buffer.subarray(offset + 9, end) });
    offset = end;
  }
  return { frames, rest: buffer.subarray(offset) };
}
