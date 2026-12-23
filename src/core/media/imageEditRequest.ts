import type { ImageGenBackend } from '@/types/provider';
import type { ImageEditAttachment, ImageEditRequest } from '@/types/media';

/** The longest instructions the supported services take. */
export const MAX_IMAGE_EDIT_PROMPT_CHARS = 32_000;

/** The instructions of an edit in words: what the person typed, their comments, and what the pictures after the first one mean. */
export function imageEditPrompt(request: Pick<ImageEditRequest, 'prompt' | 'comments'>, hasReference: boolean, referenceSelection = false): string {
  return [request.prompt,
    ...request.comments.flatMap((comment, index) => comment.text.trim()
      ? [`Comment ${index + 1} at (${comment.point.x}, ${comment.point.y}) in normalized source coordinates: ${comment.text}`] : []),
    'Apply the requested edit to the first image. Annotation marks only describe edit instructions; exclude them from the finished image.',
    ...(hasReference ? ['The second image is an annotated reference of the first image. Use it to understand the requested changes.'] : []),
    ...(referenceSelection ? ['The blue highlighted area in the second image selects where to apply the edit. Preserve the rest of the first image. Remove the blue selection tint and all annotation marks from the finished image.'] : []),
  ].join('\n');
}

/**
 * The one request of an edit for a service `imageEditCapabilities` supports. `images` holds the
 * attachments of the edit as data URIs, by their kind. Seedream reads the selection from the
 * annotated reference and is sent no mask, so its mask can be left out of `images`.
 */
export function buildImageEditRequest(
  backend: Pick<ImageGenBackend, 'vendor' | 'baseUrl' | 'model'>, request: Pick<ImageEditRequest, 'prompt' | 'comments' | 'attachmentRefs'>,
  images: Partial<Record<ImageEditAttachment['kind'], string>>,
): { url: string; body: Record<string, unknown> } {
  const { source, reference, mask, markup } = images;
  if (!source) throw new Error('Image edit has no source image');
  const seedream = backend.vendor === 'volcengine';
  const prompt = imageEditPrompt(request, Boolean(reference), seedream && request.attachmentRefs.some(({ kind }) => kind === 'mask'));
  if (prompt.length > MAX_IMAGE_EDIT_PROMPT_CHARS) throw new Error('Image instructions exceed the service limit');
  const pictures = [source, ...(reference ? [reference] : [])];
  if (seedream) {
    return { url: backend.baseUrl, body: {
      model: backend.model, prompt, image: pictures, output_format: 'png', response_format: 'b64_json', size: '2K',
      ...(backend.model.includes('-lite') ? { sequential_image_generation: 'disabled' } : {}),
    } };
  }
  return { url: 'https://api.openai.com/v1/images/edits', body: {
    model: backend.model, prompt, images: pictures.map(image_url => ({ image_url })), n: 1, output_format: 'png', size: 'auto',
    ...(mask ? { mask: { image_url: mask } } : {}),
    ...(markup ? { markup: { image_url: markup } } : {}),
  } };
}
