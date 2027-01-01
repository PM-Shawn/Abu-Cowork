import * as bmp from 'bmp-ts';
import { fileTypeFromBuffer } from 'file-type';
import sharp, { type Sharp } from 'sharp';
import { FileOperationDenied } from '@/core/tools/fileOperation';

// The operations, formats and limits of the desktop's image processing
// (electron/native-helper/src/file_operation.rs): the same resampling (Lanczos3, to the exact
// size), the first frame of an animation, and EXIF orientation left as it is.
const MAX_DIMENSION = 16_384;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_IMAGE_WORK_BYTES = 256 * 1024 * 1024;
const DEFAULT_QUALITY = 80;
/** Where a BMP header states the length of its color table, and the longest table a color index reaches. */
const BMP_COLORS_OFFSET = 46;
const BMP_MAX_COLORS = 256;

type ImageFormat = 'png' | 'jpeg' | 'gif' | 'bmp' | 'tiff';
/** The formats read, by the MIME type of their magic bytes: nothing else reaches a decoder. */
const INPUT_FORMATS: Partial<Record<string, ImageFormat>> = {
  'image/png': 'png', 'image/jpeg': 'jpeg', 'image/gif': 'gif', 'image/bmp': 'bmp', 'image/tiff': 'tiff',
};
/** The formats `convert` writes, by the names a call may give them. */
const OUTPUT_FORMATS = new Map<string, ImageFormat>([
  ['png', 'png'], ['jpeg', 'jpeg'], ['jpg', 'jpeg'], ['gif', 'gif'], ['bmp', 'bmp'], ['tiff', 'tiff'],
]);
const SAMPLE_BYTES: Partial<Record<string, number>> = { uchar: 1, char: 1, ushort: 2, short: 2, uint: 4, int: 4, float: 4 };
const DECODING = { limitInputPixels: MAX_DIMENSION * MAX_DIMENSION, failOn: 'warning' } as const;

function refused(): never {
  throw new FileOperationDenied('File operation is no longer authorized or its target changed');
}

function whole(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) refused();
  return value;
}
const dimension = (value: unknown) => whole(value, 1, MAX_DIMENSION);

interface SourceImage {
  format: ImageFormat;
  width: number;
  height: number;
  /** Bytes one decoded pixel takes. */
  pixelBytes: number;
  /** The color space that keeps the samples as they were decoded: grey stays grey, 16 bits stay 16 bits. */
  space: 'b-w' | 'grey16' | 'srgb' | 'rgb16';
  image: Sharp;
}

async function openBmp(input: Buffer): Promise<SourceImage> {
  if (input.byteLength < BMP_COLORS_OFFSET + 4 || input.readUInt32LE(BMP_COLORS_OFFSET) > BMP_MAX_COLORS) refused();
  const decoded = bmp.decode(input, { toRGBA: true, maxResolutionInMP: MAX_BYTES / 3 / 1_000_000 });
  const width = dimension(decoded.width);
  const height = dimension(decoded.height);
  const image = sharp(decoded.data, { ...DECODING, raw: { width, height, channels: 4 } });
  const source = { format: 'bmp', width, height, space: 'srgb' } as const;
  if ((decoded.bitPP === 16 || decoded.bitPP === 32) && !(await image.stats()).isOpaque) return { ...source, pixelBytes: 4, image };
  // Formats without transparency decode to an alpha of 0, which has to be gone before the colors are resampled.
  const colors = await image.removeAlpha().raw().toBuffer();
  return { ...source, pixelBytes: 3, image: sharp(colors, { ...DECODING, raw: { width, height, channels: 3 } }) };
}

async function openImage(bytes: Uint8Array): Promise<SourceImage> {
  if (bytes.byteLength > MAX_BYTES) refused();
  const detected = await fileTypeFromBuffer(bytes);
  const format = (detected && INPUT_FORMATS[detected.mime]) ?? refused();
  const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (format === 'bmp') return openBmp(input);
  const image = sharp(input, DECODING);
  const metadata = await image.metadata();
  if (metadata.format !== format) refused();
  const sampleBytes = SAMPLE_BYTES[metadata.depth ?? ''] ?? refused();
  const grey = metadata.space === 'b-w' || metadata.space === 'grey16';
  const wide = sampleBytes > 1;
  return {
    format, width: dimension(metadata.width), height: dimension(metadata.height), pixelBytes: metadata.channels * sampleBytes,
    space: grey ? (wide ? 'grey16' : 'b-w') : (wide ? 'rgb16' : 'srgb'), image,
  };
}

/** Transparency is dropped where the format has none: the colors under it stay. */
async function encode(image: Sharp, format: ImageFormat, space: SourceImage['space'], quality: number, width: number, height: number): Promise<Buffer> {
  switch (format) {
    case 'png': return image.toColourspace(space).png().toBuffer();
    case 'tiff': return image.toColourspace(space).tiff({ compression: 'none' }).toBuffer();
    case 'gif': return image.toColourspace('srgb').gif().toBuffer();
    case 'jpeg': return image.removeAlpha().toColourspace('srgb').jpeg({ quality }).toBuffer();
    case 'bmp': {
      const pixels = await image.removeAlpha().ensureAlpha().toColourspace('srgb').raw({ depth: 'uchar' }).toBuffer();
      // The encoder takes each pixel as alpha, blue, green, red.
      return bmp.encode({ width, height, data: pixels.swap32() }).data;
    }
  }
}

/**
 * Runs one operation on an image and returns the encoded result: `fit-width` scales to `width` in
 * proportion and writes PNG, or JPEG at `quality` when `format` asks for it, `resize` and `crop` keep
 * the format, `convert` writes `format` (PNG when none is named), and `compress` writes JPEG at `quality`.
 */
export async function processImage(bytes: Uint8Array, operation: string, params: Record<string, unknown>): Promise<Uint8Array> {
  const quality = params.quality === undefined ? DEFAULT_QUALITY : whole(params.quality, 1, 100);
  const source = await openImage(bytes);
  let { width, height } = source;
  let format = source.format;
  let area: { left: number; top: number; width: number; height: number } | undefined;
  switch (operation) {
    case 'fit-width':
      width = dimension(params.width);
      height = dimension(Math.max(1, Math.floor(source.height * width / source.width)));
      format = params.format === undefined || params.format === 'png' ? 'png' : params.format === 'jpeg' ? 'jpeg' : refused();
      break;
    case 'resize':
      width = dimension(params.width);
      height = dimension(params.height);
      break;
    case 'crop':
      width = dimension(params.width);
      height = dimension(params.height);
      if (width > source.width || height > source.height) refused();
      area = {
        left: whole(params.x ?? 0, 0, source.width - width), top: whole(params.y ?? 0, 0, source.height - height), width, height,
      };
      break;
    case 'convert':
      format = params.format === undefined ? 'png'
        : (typeof params.format === 'string' ? OUTPUT_FORMATS.get(params.format.toLowerCase()) : undefined) ?? refused();
      break;
    case 'compress':
      format = 'jpeg';
      break;
    default: refused();
  }
  const scales = operation === 'fit-width' || operation === 'resize';
  const decodedBytes = source.width * source.height * source.pixelBytes;
  if (decodedBytes > MAX_BYTES) refused();
  // Source pixels, resulting pixels, the encoder's conversion and the resampling intermediate.
  const workBytes = decodedBytes + width * height * (source.pixelBytes + 4) + (scales ? source.width * height * 16 : 0);
  if (workBytes > MAX_IMAGE_WORK_BYTES) refused();
  const changed = scales ? source.image.resize(width, height, { fit: 'fill', kernel: 'lanczos3' })
    : area ? source.image.extract(area) : source.image;
  const output = await encode(changed, format, source.space, quality, width, height);
  if (output.byteLength > MAX_BYTES) refused();
  return new Uint8Array(output.buffer, output.byteOffset, output.byteLength);
}
