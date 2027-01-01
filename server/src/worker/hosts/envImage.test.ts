import * as bmp from 'bmp-ts';
import sharp, { type Sharp } from 'sharp';
import { describe, expect, it } from 'vitest';
import { FileOperationDenied } from '@/core/tools/fileOperation';
import { processImage } from './envImage';

const COLOR = { r: 200, g: 120, b: 40 };
const fitWidth = (bytes: Uint8Array, params: Record<string, unknown>) => processImage(bytes, 'fit-width', params);

function plain(width: number, height: number, channels: 1 | 3 | 4 = 3) {
  const image = sharp({ create: { width, height, channels: channels === 4 ? 4 : 3, background: { ...COLOR, alpha: 1 } } });
  return channels === 1 ? image.toColourspace('b-w') : image;
}

async function shape(bytes: Uint8Array) {
  const { format, width, height, channels } = await sharp(bytes).metadata();
  return { format, width, height, channels };
}

/** The red, green and blue of one pixel. */
async function pixel(bytes: Uint8Array, left: number, top: number) {
  return [...await sharp(bytes).removeAlpha().toColourspace('srgb').extract({ left, top, width: 1, height: 1 }).raw().toBuffer()];
}

/** Four columns of 10 pixels: red, green, blue, white. */
function columns(): Sharp {
  const colors = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 255]];
  const data = Buffer.from(Array.from({ length: 20 }, () => Array.from({ length: 40 }, (_, x) => colors[Math.floor(x / 10)])).flat(2));
  return sharp(data, { raw: { width: 40, height: 20, channels: 3 } });
}

/** `width` × `height` pixels of one color as a BMP of `bitPP` bits. */
function bmpOf(width: number, height: number, bitPP: 8 | 24 | 32 = 24): Buffer {
  return bmp.encode({
    width, height, bitPP, data: Buffer.from(Array.from({ length: width * height }, () => [255, COLOR.b, COLOR.g, COLOR.r]).flat()),
    ...(bitPP === 8 && { palette: [{ red: 0, green: 0, blue: 0, quad: 0 }, { red: COLOR.r, green: COLOR.g, blue: COLOR.b, quad: 0 }] }),
  }).data;
}

describe('fit-width', () => {
  it('scales to the width asked for, keeps the proportions rounded down, and writes PNG', async () => {
    const jpeg = await plain(2400, 1799).jpeg().toBuffer();
    expect(await shape(await fitWidth(jpeg, { width: 1280 }))).toEqual({ format: 'png', width: 1280, height: 959, channels: 3 });
  });

  it('writes a JPEG when asked, so a photo is not turned into a larger PNG, and refuses other formats', async () => {
    const photo = await plain(2400, 1800).jpeg().toBuffer();
    expect(await shape(await fitWidth(photo, { width: 2000, format: 'jpeg', quality: 85 }))).toEqual({ format: 'jpeg', width: 2000, height: 1500, channels: 3 });
    const clear = await plain(40, 20, 4).png().toBuffer();
    expect(await shape(await fitWidth(clear, { width: 20, format: 'jpeg', quality: 75 }))).toMatchObject({ format: 'jpeg', channels: 3 });
    expect(await shape(await fitWidth(photo, { width: 20, format: 'png' }))).toMatchObject({ format: 'png', width: 20 });
    for (const format of ['webp', 'gif', 'JPEG', 3, null]) {
      await expect(fitWidth(photo, { width: 20, format })).rejects.toBeInstanceOf(FileOperationDenied);
    }
  });

  it('keeps the channels of the image, and makes a narrower image wider as the desktop does', async () => {
    const gray = await plain(640, 10, 1).png().toBuffer();
    expect(await shape(await fitWidth(gray, { width: 1280 }))).toMatchObject({ width: 1280, height: 20, channels: 1 });
    const alpha = await plain(3000, 1, 4).png().toBuffer();
    expect(await shape(await fitWidth(alpha, { width: 1280 }))).toMatchObject({ width: 1280, height: 1, channels: 4 });
    const deep = await plain(40, 20).toColourspace('rgb16').png().toBuffer();
    expect((await sharp(deep).metadata()).depth).toBe('ushort');
    expect(await sharp(await fitWidth(deep, { width: 20 })).metadata()).toMatchObject({ width: 20, height: 10, channels: 3, depth: 'ushort' });
  });

  it('reads PNG, JPEG, GIF, TIFF and BMP, and refuses the formats the desktop does not read', async () => {
    for (const encode of [(image: Sharp) => image.png(), (image: Sharp) => image.jpeg(),
      (image: Sharp) => image.gif(), (image: Sharp) => image.tiff()]) {
      expect((await shape(await fitWidth(await encode(plain(20, 10)).toBuffer(), { width: 10 }))).width).toBe(10);
    }
    expect(await shape(await fitWidth(bmpOf(20, 10), { width: 10 }))).toEqual({ format: 'png', width: 10, height: 5, channels: 3 });
    await expect(fitWidth(await plain(20, 10).webp().toBuffer(), { width: 10 })).rejects.toBeInstanceOf(FileOperationDenied);
  });

  it('refuses a width outside 1 to 16384', async () => {
    const png = await plain(20, 10).png().toBuffer();
    for (const width of [0, 16_385, 1.5, '1280', undefined]) {
      await expect(fitWidth(png, { width })).rejects.toBeInstanceOf(FileOperationDenied);
    }
  });

  it('refuses an image wider than 16384, and one whose pixels take more than 64 MiB', async () => {
    await expect(fitWidth(await plain(16_385, 1).png().toBuffer(), { width: 100 })).rejects.toThrow();
    // 5000 × 5000 × 3 bytes is about 71.5 MiB.
    await expect(fitWidth(await plain(5000, 5000).png().toBuffer(), { width: 100 })).rejects.toBeInstanceOf(FileOperationDenied);
  });

  it('refuses work over 256 MiB, counting the resampling of every source column', async () => {
    // 16000 × 1000 × 3 bytes decoded, and 16000 × 1000 × 16 bytes for the resampling.
    const wide = await plain(16_000, 1000).png().toBuffer();
    await expect(fitWidth(wide, { width: 16_000 })).rejects.toBeInstanceOf(FileOperationDenied);
    expect((await shape(await fitWidth(wide, { width: 1280 }))).width).toBe(1280);
  });

  it('refuses bytes that are no image', async () => {
    await expect(fitWidth(new TextEncoder().encode('not an image'), { width: 10 })).rejects.toBeInstanceOf(FileOperationDenied);
  });

  it('refuses SVG and malformed XML before passing bytes to sharp', async () => {
    const malformedSvg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1" &broken/></svg>');
    await expect(fitWidth(malformedSvg, { width: 50 })).rejects.toBeInstanceOf(FileOperationDenied);

    const billionLaughsSvg = new TextEncoder().encode(`<?xml version="1.0"?>
<!DOCTYPE lolz [
 <!ENTITY lol "lol">
 <!ENTITY lol1 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">
]>
<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><text>&lol1;</text></svg>`);
    await expect(fitWidth(billionLaughsSvg, { width: 10 })).rejects.toBeInstanceOf(FileOperationDenied);

    const normalSvg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100"/></svg>');
    await expect(fitWidth(normalSvg, { width: 50 })).rejects.toBeInstanceOf(FileOperationDenied);
  });
});

describe('resize and crop', () => {
  it('resizes to the exact size and keeps the format', async () => {
    for (const [format, bytes] of [
      ['png', await plain(20, 10).png().toBuffer()], ['jpeg', await plain(20, 10).jpeg().toBuffer()],
      ['gif', await plain(20, 10).gif().toBuffer()], ['tiff', await plain(20, 10).tiff().toBuffer()],
    ] as const) {
      expect(await shape(await processImage(bytes, 'resize', { width: 30, height: 40 }))).toMatchObject({ format, width: 30, height: 40 });
    }
    const resized = bmp.decode(Buffer.from(await processImage(bmpOf(20, 10), 'resize', { width: 7, height: 5 })), { toRGBA: true });
    expect([resized.width, resized.height, ...resized.data.subarray(0, 3)]).toEqual([7, 5, COLOR.r, COLOR.g, COLOR.b]);
  });

  it('crops the area asked for, from the top left corner when no offset is given', async () => {
    const png = await columns().png().toBuffer();
    const middle = await processImage(png, 'crop', { width: 10, height: 5, x: 20, y: 15 });
    expect(await shape(middle)).toMatchObject({ format: 'png', width: 10, height: 5 });
    expect(await pixel(middle, 0, 0)).toEqual([0, 0, 255]);
    expect(await pixel(await processImage(png, 'crop', { width: 10, height: 5 }), 9, 4)).toEqual([255, 0, 0]);
  });

  it.each([
    { width: 41, height: 5 }, { width: 10, height: 21 }, { width: 10, height: 5, x: 31 }, { width: 10, height: 5, y: 16 },
    { width: 10, height: 5, x: -1 }, { width: 10, height: 5, x: 1.5 }, { width: 10, height: 5, x: '1' },
  ])('refuses an area outside the picture: %o', async params => {
    await expect(processImage(await columns().png().toBuffer(), 'crop', params)).rejects.toBeInstanceOf(FileOperationDenied);
  });
});

describe('convert and compress', () => {
  it.each([['png', 'png'], ['JPEG', 'jpeg'], ['jpg', 'jpeg'], ['gif', 'gif'], ['tiff', 'tiff'], [undefined, 'png']] as const)(
    'converts to %s', async (format, expected) => {
      const converted = await processImage(await columns().jpeg({ quality: 100 }).toBuffer(), 'convert', { format });
      expect(await shape(converted)).toMatchObject({ format: expected, width: 40, height: 20 });
    });

  it('writes a BMP every reader opens, and reads it back', async () => {
    const converted = Buffer.from(await processImage(await columns().png().toBuffer(), 'convert', { format: 'bmp' }));
    const decoded = bmp.decode(converted, { toRGBA: true });
    expect([decoded.width, decoded.height, decoded.bitPP]).toEqual([40, 20, 24]);
    const back = await processImage(converted, 'convert', { format: 'png' });
    expect(await Promise.all([5, 15, 25, 35].map(x => pixel(back, x, 10)))).toEqual([[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 255]]);
  });

  it.each([8, 24, 32] as const)('reads a BMP of %s bits per pixel', async bits => {
    const png = await processImage(bmpOf(9, 6, bits), 'convert', {});
    expect(await shape(png)).toEqual({ format: 'png', width: 9, height: 6, channels: 3 });
    expect(await pixel(png, 8, 5)).toEqual([COLOR.r, COLOR.g, COLOR.b]);
  });

  it('keeps the colors under transparency where the format has none', async () => {
    const clear = await sharp({ create: { width: 4, height: 4, channels: 4, background: { ...COLOR, alpha: 0 } } }).png().toBuffer();
    const converted = await processImage(clear, 'convert', { format: 'bmp' });
    expect([...bmp.decode(Buffer.from(converted), { toRGBA: true }).data.subarray(0, 3)]).toEqual([COLOR.r, COLOR.g, COLOR.b]);
  });

  it('writes a smaller JPEG at a lower quality', async () => {
    const noise = await sharp({ create: { width: 200, height: 200, channels: 3, background: 'white', noise: { type: 'gaussian', mean: 128, sigma: 40 } } })
      .png().toBuffer();
    const [low, normal, high] = await Promise.all([{ quality: 10 }, {}, { quality: 100 }].map(params => processImage(noise, 'compress', params)));
    expect((await shape(low)).format).toBe('jpeg');
    expect(low.length).toBeLessThan(normal.length);
    expect(normal.length).toBeLessThan(high.length);
  });

  it('refuses a format it does not write, a quality outside 1 to 100, and an operation it does not know', async () => {
    const png = await plain(4, 4).png().toBuffer();
    for (const [operation, params] of [
      ['convert', { format: 'webp' }], ['convert', { format: 'constructor' }], ['convert', { format: 3 }],
      ['compress', { quality: 0 }], ['compress', { quality: 101 }], ['compress', { quality: 50.5 }], ['rotate', {}],
    ] as const) await expect(processImage(png, operation, params)).rejects.toBeInstanceOf(FileOperationDenied);
  });
});

describe('BMP limits', () => {
  it('refuses a color table no pixel can reach, before the table is read', async () => {
    const bytes = bmpOf(4, 4);
    bytes.writeUInt32LE(0xffff_ffff, 46);
    await expect(processImage(bytes, 'convert', {})).rejects.toBeInstanceOf(FileOperationDenied);
  });

  it('refuses a picture whose pixels are not in the file', async () => {
    const bytes = bmpOf(4, 4);
    bytes.writeUInt32LE(16_000, 18);
    await expect(processImage(bytes, 'convert', {})).rejects.toThrow();
    await expect(processImage(bytes.subarray(0, 30), 'convert', {})).rejects.toBeInstanceOf(FileOperationDenied);
  });
});
