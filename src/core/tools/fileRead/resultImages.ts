import type { ToolResultContent } from '@/types';
import type { ProbeImage } from './documentProbe';

/**
 * One picture of a read_file result, introduced by its label.
 *
 * The label is a one-line text block placed right before the image. A tool
 * result goes out as its text blocks joined into one text (`toolResultToString`)
 * and then its images, on every route, so the model reads all the labels
 * first and the images after them: label and image correspond by their order
 * only, which is also why the manifest names the attached pages in order.
 */
export function labeledImage(label: string, image: ProbeImage): ToolResultContent[] {
  return [
    { type: 'text', text: `[${label}]` },
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: image.data } },
  ];
}

/** A text-only result stays a string; one with pictures becomes blocks, the text first. */
export function withImages(text: string, images: readonly ToolResultContent[]): string | ToolResultContent[] {
  return images.length ? [{ type: 'text', text }, ...images] : text;
}
