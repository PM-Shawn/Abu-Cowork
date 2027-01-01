import { describe, expect, it } from 'vitest';
import { buildImageEditRequest, MAX_IMAGE_EDIT_PROMPT_CHARS } from './imageEditRequest';

const comment = (text: string) => ({ id: text || 'empty', point: { x: 0.25, y: 0.5 }, text });
const request = { prompt: 'Make the sky blue', comments: [comment('A bird here'), comment(' ')], attachmentRefs: [] };
const mask = { kind: 'mask' as const, fileRef: { originalPath: '/mask.png' }, mimeType: 'image/png' as const, width: 8, height: 8, byteLength: 1 };
const openai = { vendor: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-image-2.5-flare' } as const;
const seedream = { vendor: 'volcengine', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3/images/generations', model: 'doubao-seedream-5-0-lite' } as const;

describe('buildImageEditRequest', () => {
  it('sends OpenAI the source, the reference, the mask and the markup in their own fields', () => {
    const { url, body } = buildImageEditRequest(openai, request, { source: 'S', reference: 'R', mask: 'M', markup: 'K' });
    expect(url).toBe('https://api.openai.com/v1/images/edits');
    expect(body).toMatchObject({
      model: openai.model, images: [{ image_url: 'S' }, { image_url: 'R' }], mask: { image_url: 'M' }, markup: { image_url: 'K' },
      n: 1, output_format: 'png', size: 'auto',
    });
    expect(body.prompt).not.toContain('blue highlighted area');
  });

  it('sends Seedream the pictures in one list, and the selection in words', () => {
    const { url, body } = buildImageEditRequest(seedream, { ...request, attachmentRefs: [mask] }, { source: 'S', reference: 'R' });
    expect(url).toBe(seedream.baseUrl);
    expect(body).toMatchObject({ image: ['S', 'R'], response_format: 'b64_json', size: '2K', sequential_image_generation: 'disabled' });
    expect(body).not.toHaveProperty('mask');
    expect(body.prompt).toContain('The blue highlighted area in the second image selects where to apply the edit.');
  });

  it('names the place of every written comment and skips an empty one', () => {
    const { prompt } = buildImageEditRequest(openai, request, { source: 'S' }).body;
    expect(prompt).toContain('Make the sky blue\nComment 1 at (0.25, 0.5) in normalized source coordinates: A bird here');
    expect(prompt).not.toContain('Comment 2');
    expect(prompt).not.toContain('second image');
  });

  it('refuses an edit without its source, and instructions the services do not take', () => {
    expect(() => buildImageEditRequest(openai, request, {})).toThrow('no source image');
    expect(() => buildImageEditRequest(openai, { prompt: 'x'.repeat(MAX_IMAGE_EDIT_PROMPT_CHARS), comments: [], attachmentRefs: [] }, { source: 'S' })).toThrow('exceed');
  });
});
