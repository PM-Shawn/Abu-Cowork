import sharp, { type Sharp } from 'sharp';
import { describe, expect, it } from 'vitest';
import { FileOperationDenied } from '@/core/tools/fileOperation';
import { fitImageToWidth } from './envImage';

function plain(width: number, height: number, channels: 1 | 3 | 4 = 3) {
  const image = sharp({ create: { width, height, channels: channels === 4 ? 4 : 3, background: { r: 200, g: 120, b: 40, alpha: 1 } } });
  return channels === 1 ? image.toColourspace('b-w') : image;
}

async function shape(bytes: Uint8Array) {
  const { format, width, height, channels } = await sharp(bytes).metadata();
  return { format, width, height, channels };
}

describe('fitImageToWidth', () => {
  it('scales to the width asked for, keeps the proportions rounded down, and writes PNG', async () => {
    const jpeg = await plain(2400, 1799).jpeg().toBuffer();
    expect(await shape(await fitImageToWidth(jpeg, { width: 1280 }))).toEqual({ format: 'png', width: 1280, height: 959, channels: 3 });
  });

  it('keeps the channels of the image, and makes a narrower image wider as the desktop does', async () => {
    const gray = await plain(640, 10, 1).png().toBuffer();
    expect(await shape(await fitImageToWidth(gray, { width: 1280 }))).toMatchObject({ width: 1280, height: 20, channels: 1 });
    const alpha = await plain(3000, 1, 4).png().toBuffer();
    expect(await shape(await fitImageToWidth(alpha, { width: 1280 }))).toMatchObject({ width: 1280, height: 1, channels: 4 });
    const deep = await plain(40, 20).toColourspace('rgb16').png().toBuffer();
    expect((await sharp(deep).metadata()).depth).toBe('ushort');
    expect(await sharp(await fitImageToWidth(deep, { width: 20 })).metadata()).toMatchObject({ width: 20, height: 10, channels: 3, depth: 'ushort' });
  });

  it('reads PNG, JPEG, GIF and TIFF, and refuses the formats the desktop does not read', async () => {
    for (const encode of [(image: Sharp) => image.png(), (image: Sharp) => image.jpeg(),
      (image: Sharp) => image.gif(), (image: Sharp) => image.tiff()]) {
      expect((await shape(await fitImageToWidth(await encode(plain(20, 10)).toBuffer(), { width: 10 }))).width).toBe(10);
    }
    await expect(fitImageToWidth(await plain(20, 10).webp().toBuffer(), { width: 10 })).rejects.toBeInstanceOf(FileOperationDenied);
  });

  it('refuses a width outside 1 to 16384', async () => {
    const png = await plain(20, 10).png().toBuffer();
    for (const width of [0, 16_385, 1.5, '1280', undefined]) {
      await expect(fitImageToWidth(png, { width })).rejects.toBeInstanceOf(FileOperationDenied);
    }
  });

  it('refuses an image wider than 16384, and one whose pixels take more than 64 MiB', async () => {
    await expect(fitImageToWidth(await plain(16_385, 1).png().toBuffer(), { width: 100 })).rejects.toThrow();
    // 5000 × 5000 × 3 bytes is about 71.5 MiB.
    await expect(fitImageToWidth(await plain(5000, 5000).png().toBuffer(), { width: 100 })).rejects.toBeInstanceOf(FileOperationDenied);
  });

  it('refuses work over 256 MiB, counting the resampling of every source column', async () => {
    // 16000 × 1000 × 3 bytes decoded, and 16000 × 1000 × 16 bytes for the resampling.
    const wide = await plain(16_000, 1000).png().toBuffer();
    await expect(fitImageToWidth(wide, { width: 16_000 })).rejects.toBeInstanceOf(FileOperationDenied);
    expect((await shape(await fitImageToWidth(wide, { width: 1280 }))).width).toBe(1280);
  });

  it('refuses bytes that are no image', async () => {
    await expect(fitImageToWidth(new TextEncoder().encode('not an image'), { width: 10 })).rejects.toBeInstanceOf(FileOperationDenied);
  });

  it('refuses SVG and malformed XML before passing bytes to sharp', async () => {
    const malformedSvg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1" &broken/></svg>');
    await expect(fitImageToWidth(malformedSvg, { width: 50 })).rejects.toBeInstanceOf(FileOperationDenied);

    const billionLaughsSvg = new TextEncoder().encode(`<?xml version="1.0"?>
<!DOCTYPE lolz [
 <!ENTITY lol "lol">
 <!ENTITY lol1 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">
]>
<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><text>&lol1;</text></svg>`);
    await expect(fitImageToWidth(billionLaughsSvg, { width: 10 })).rejects.toBeInstanceOf(FileOperationDenied);

    const normalSvg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100"/></svg>');
    await expect(fitImageToWidth(normalSvg, { width: 50 })).rejects.toBeInstanceOf(FileOperationDenied);
  });
});
