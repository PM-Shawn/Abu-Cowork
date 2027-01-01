import { z } from 'zod';

export const MAX_SCREEN_FRAME_BYTES = 12 * 1024 * 1024;
const positive = z.int().positive();
export const ScreencastFrameHeaderSchema = z.strictObject({
  frameId: z.int().nonnegative(), size: positive.max(MAX_SCREEN_FRAME_BYTES), width: positive, height: positive,
  url: z.url(), focusOrigin: z.string().refine(value => URL.canParse(value) && new URL(value).origin === value).nullable(),
});
