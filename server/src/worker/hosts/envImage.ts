import { fileTypeFromBuffer } from 'file-type';
import sharp from 'sharp';
import { FileOperationDenied } from '@/core/tools/fileOperation';

// The limits of the desktop's image processing (electron/native-helper/src/file_operation.rs).
const MAX_DIMENSION = 16_384;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_IMAGE_WORK_BYTES = 256 * 1024 * 1024;
/** The formats the desktop decodes, by the name sharp gives them. */
const INPUT_FORMATS = new Set(['png', 'jpeg', 'gif', 'tiff']);
/** Magic-byte MIME types accepted before invoking sharp, aligned with `INPUT_FORMATS`. */
const MAGIC_MIME_FORMATS = new Map<string, string>([
  ['image/png', 'png'],
  ['image/jpeg', 'jpeg'],
  ['image/gif', 'gif'],
  ['image/tiff', 'tiff'],
]);
const SAMPLE_BYTES: Partial<Record<string, number>> = { uchar: 1, char: 1, ushort: 2, short: 2, uint: 4, int: 4, float: 4 };

function refused(): never {
  throw new FileOperationDenied('File operation is no longer authorized or its target changed');
}

function dimension(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_DIMENSION) refused();
  return value;
}

/**
 * Scales an image to `width`, keeping its proportions, and returns it as PNG: the `fit-width`
 * operation of the desktop's image processing, with the same formats, limits and resampling
 * (Lanczos3, to the exact size; EXIF orientation is left as it is).
 */
export async function fitImageToWidth(bytes: Uint8Array, params: Record<string, unknown>): Promise<Uint8Array> {
  const width = dimension(params.width);
  if (bytes.byteLength > MAX_BYTES) refused();
  const detected = await fileTypeFromBuffer(bytes);
  const detectedFormat = detected ? MAGIC_MIME_FORMATS.get(detected.mime) : undefined;
  if (!detectedFormat || !INPUT_FORMATS.has(detectedFormat)) refused();
  const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const options = { limitInputPixels: MAX_DIMENSION * MAX_DIMENSION, failOn: 'warning' } as const;
  const metadata = await sharp(input, options).metadata();
  if (!INPUT_FORMATS.has(metadata.format) || metadata.format !== detectedFormat) refused();
  const sourceWidth = dimension(metadata.width);
  const sourceHeight = dimension(metadata.height);
  const sampleBytes = SAMPLE_BYTES[metadata.depth ?? ''] ?? refused();
  const pixelBytes = metadata.channels * sampleBytes;
  const decodedBytes = sourceWidth * sourceHeight * pixelBytes;
  if (decodedBytes > MAX_BYTES) refused();
  const height = dimension(Math.max(1, Math.floor(sourceHeight * width / sourceWidth)));
  const outputPixels = width * height;
  // Source pixels, scaled pixels, the encoder's conversion and the resampling intermediate.
  const workBytes = decodedBytes + outputPixels * pixelBytes + outputPixels * 4 + sourceWidth * height * 16;
  if (workBytes > MAX_IMAGE_WORK_BYTES) refused();
  // The desktop writes the samples it decoded: grey stays grey, 16 bits stay 16 bits.
  const grey = metadata.space === 'b-w' || metadata.space === 'grey16';
  const wide = sampleBytes > 1;
  const scaled = await sharp(input, options)
    .resize(width, height, { fit: 'fill', kernel: 'lanczos3' })
    .toColourspace(grey ? (wide ? 'grey16' : 'b-w') : (wide ? 'rgb16' : 'srgb'))
    .png()
    .toBuffer();
  if (scaled.byteLength > MAX_BYTES) refused();
  return new Uint8Array(scaled.buffer, scaled.byteOffset, scaled.byteLength);
}
