import { describe, expect, it, vi } from 'vitest';
import type { ImageGenBackend } from '@/types/provider';
import { borrowedImageBackend, defaultImageBackend } from './backendChoice';
import { generateImage, type ImageGenHost, type ImageGenJob } from './generate';

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');

const openai: ImageGenBackend = { id: 'o', name: 'OpenAI', vendor: 'openai', baseUrl: 'https://api.openai.com', apiKey: 'key-o', model: 'gpt-image-2.5-flare' };
const seedream: ImageGenBackend = {
  id: 'v', name: 'Seedream', vendor: 'volcengine', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', apiKey: 'key-v', model: 'doubao-seedream-5-0-lite',
};

function setup(answer: () => Response = () => Response.json({ data: [{ b64_json: base64(PNG) }] })) {
  const fetch = vi.fn(async () => answer());
  const readFile = vi.fn(async () => PNG);
  const host = { fetch, readFile, stage: operation => operation() } as ImageGenHost & { fetch: typeof fetch; readFile: typeof readFile };
  const run = (job: Partial<ImageGenJob>) => generateImage({ backend: openai, prompt: 'a cat', style: 'vivid', watermark: true, references: [], ...job }, host);
  const sent = (index = 0) => fetch.mock.calls[index] as unknown as [string, { headers: Record<string, string>; body: string } | undefined];
  return { fetch, readFile, run, sent };
}

describe('generateImage', () => {
  it('sends one request with the key of the backend and returns the picture of the answer', async () => {
    const { fetch, run, sent } = setup();
    expect(await run({})).toEqual({ bytes: PNG, references: 0 });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = sent();
    expect(url).toBe('https://api.openai.com/v1/images/generations');
    expect(init!.headers.Authorization).toBe('Bearer key-o');
    expect(JSON.parse(init!.body)).toMatchObject({ model: 'gpt-image-2.5-flare', prompt: 'a cat' });
  });

  it('downloads a picture the service answers by address', async () => {
    const answers = [Response.json({ data: [{ url: 'https://cdn.example/a.png', revised_prompt: 'a tabby cat' }] }), new Response(PNG)];
    const { run, sent } = setup(() => answers.shift()!);
    expect(await run({})).toEqual({ bytes: PNG, revisedPrompt: 'a tabby cat', references: 0 });
    expect(sent(1)).toEqual(['https://cdn.example/a.png']);
  });

  it('inlines reference files and passes addresses through, in order', async () => {
    const { run, sent, readFile } = setup();
    expect(await run({ backend: seedream, references: ['/workspace/a.jpg', 'https://example.org/b.png'] })).toMatchObject({ references: 2 });
    expect(readFile).toHaveBeenCalledExactlyOnceWith('/workspace/a.jpg');
    // The type comes from the bytes, whatever the file is called.
    expect(JSON.parse(sent()[1]!.body).image).toEqual([`data:image/png;base64,${base64(PNG)}`, 'https://example.org/b.png']);
  });

  it.each([
    ['no backend', { backend: null }, { kind: 'noBackend' }],
    ['a vendor that takes no references', { references: ['/a.png'] }, { kind: 'referencesUnsupported', vendor: 'openai' }],
    ['more references than the model takes', { backend: seedream, references: Array.from({ length: 30 }, (_, i) => `/${i}.png`) }, { kind: 'tooManyReferences', count: 30 }],
  ])('sends nothing for %s', async (_, job, failure) => {
    const { fetch, readFile, run } = setup();
    expect(await run(job)).toMatchObject({ failure });
    expect(readFile).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['cannot be read', async () => { throw new Error('ENOENT'); }, { kind: 'referenceUnreadable', path: '/a.png', error: 'ENOENT' }],
    ['is over 20 MB', async () => new Uint8Array(20 * 1024 * 1024 + 1), { kind: 'referenceTooLarge', path: '/a.png', maxMb: 20 }],
    ['is no image', async () => new TextEncoder().encode('BMW notes'), { kind: 'referenceType', path: '/a.png' }],
  ])('sends nothing when a reference %s', async (_, read, failure) => {
    const { fetch, readFile, run } = setup();
    readFile.mockImplementation(read as () => Promise<typeof PNG>);
    expect(await run({ backend: seedream, references: ['/a.png'] })).toMatchObject({ failure });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reports a refusal with the setting to check, and an answer without a picture', async () => {
    expect(await setup(() => new Response('', { status: 404 })).run({}))
      .toEqual({ failure: { kind: 'refused', status: 404, text: '', model: openai.model, hint: 'checkBackend' } });
    expect(await setup(() => new Response('busy', { status: 429 })).run({}))
      .toEqual({ failure: { kind: 'refused', status: 429, text: 'busy', model: openai.model } });
    expect(await setup(() => Response.json({ data: [] })).run({})).toEqual({ failure: { kind: 'noImageData' } });
  });

  it('leaves an error of the request to the caller, who knows whether the picture may have been paid for', async () => {
    await expect(setup(() => { throw new Error('socket closed'); }).run({})).rejects.toThrow('socket closed');
  });
});

describe('the backend a picture is made with', () => {
  it('is the default one, else the first, else none', () => {
    expect(defaultImageBackend([openai, seedream], 'v')).toBe(seedream);
    expect(defaultImageBackend([openai, seedream], 'gone')).toBe(openai);
    expect(defaultImageBackend([], 'v')).toBeNull();
  });

  it('borrows the key of an OpenAI-compatible model service only', () => {
    expect(borrowedImageBackend({ apiFormat: 'openai-compatible', apiKey: 'k' })).toMatchObject({ baseUrl: 'https://api.openai.com', model: 'dall-e-3', apiKey: 'k' });
    expect(borrowedImageBackend({ apiFormat: 'openai-compatible', apiKey: '' })).toBeNull();
    expect(borrowedImageBackend({ apiFormat: 'anthropic', apiKey: 'k' })).toBeNull();
    expect(borrowedImageBackend(undefined)).toBeNull();
  });
});
