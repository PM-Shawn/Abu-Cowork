import type { ToolResultContent } from '@/types';
import { imageLabelBlock } from '@/core/llm/toolResultImageCaptions';
import type { ProbeImage } from './documentProbe';

/**
 * One picture of a read_file result, introduced by its label.
 *
 * The label is the one-line text block `imageLabelBlock` writes, placed right
 * before the image in the result (core/llm/toolResultImageCaptions.ts holds
 * the convention and says what each route sends: the message normalizer reads
 * the block back as `PreparedImage.label`; the OpenAI-compatible and Ollama
 * serializers, which re-send tool images in a separate message, write it into
 * the caption of its image; on the Claude route the labels reach the model in
 * the result's text, ahead of all its images, and match them by order only).
 */
export function labeledImage(label: string, image: ProbeImage): ToolResultContent[] {
  return [
    imageLabelBlock(label),
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: image.data } },
  ];
}

/** A text-only result stays a string; one with pictures becomes blocks, the text first. */
export function withImages(text: string, images: readonly ToolResultContent[]): string | ToolResultContent[] {
  return images.length ? [{ type: 'text', text }, ...images] : text;
}
