import { describe, it, expect, beforeEach, vi } from 'vitest';
import { generateImageTool } from './mediaTools';
import { getI18n } from '../../../i18n';
import { useSettingsStore } from '../../../stores/settingsStore';
import type { ImageGenBackend } from '../../../types/provider';

// generate_image resolves its backend from the independent imageGeneration
// config (design doc §3.1, "C-a" — getDefaultImageBackend), fully decoupled
// from chat providers/models, and talks to a generic OpenAI-shape
// /images/generations endpoint via getTauriFetch(). In this test environment
// window.__TAURI_INTERNALS__ is undefined, so getTauriFetch() resolves to
// globalThis.fetch — stub that directly rather than mocking the tauri-fetch
// module.
const realFetch = globalThis.fetch;
const mockFetch = vi.fn();

const FAKE_B64 = 'aGVsbG8td29ybGQ='; // "hello-world"

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function imageGenBackend(overrides: Partial<ImageGenBackend> = {}): ImageGenBackend {
  return {
    id: 'volc',
    name: 'Volcengine Seedream',
    vendor: 'volcengine',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    apiKey: 'sk-volc-test',
    model: 'doubao-seedream-4-5',
    ...overrides,
  };
}

describe('generateImageTool', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    vi.stubGlobal('fetch', mockFetch);
    mockFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith('data:')) {
        // Base64 → bytes decode step in mediaTools.ts uses fetch(data:...) —
        // delegate to the real fetch, which supports data: URLs natively.
        return realFetch(url);
      }
      return jsonResponse({ data: [{ b64_json: FAKE_B64 }] });
    });

    useSettingsStore.setState({
      imageGeneration: { backends: [imageGenBackend()], defaultId: 'volc' },
    });
  });

  it('returns a text summary containing the saved path (no base64 image block)', async () => {
    // The saved file renders inline via ImagePreviewCard (workflowExtractor
    // matches this text), so the tool must NOT also return a base64 image block
    // — that would double the image AND push the full 2048x2048 base64 into the
    // LLM context.
    const result = await generateImageTool.execute(
      { prompt: 'a cat wearing sunglasses', save_path: '/tmp/abu-test/cat.png' },
    );

    expect(typeof result).toBe('string');
    expect(result as string).toContain('/tmp/abu-test/cat.png');
  });

  it('POSTs to {normalizedBase}/images/generations, not a hardcoded /v1/ prefix', async () => {
    await generateImageTool.execute({ prompt: 'test', save_path: '/tmp/abu-test/out.png' });

    // ark base already ends in /api/v3 (matches /v\d+$/) — resolveOpenAIBaseUrl
    // must NOT append another /v1 segment on top of it.
    const genCall = mockFetch.mock.calls.find(([u]) => String(u).includes('/images/generations'));
    expect(genCall).toBeDefined();
    expect(String(genCall![0])).toBe('https://ark.cn-beijing.volces.com/api/v3/images/generations');
  });

  it('POSTs to the Agent Plan base (/api/plan/v3) when the backend is configured with it', async () => {
    useSettingsStore.setState({
      imageGeneration: {
        backends: [imageGenBackend({ id: 'volc-agent', baseUrl: 'https://ark.cn-beijing.volces.com/api/plan/v3' })],
        defaultId: 'volc-agent',
      },
    });

    await generateImageTool.execute({ prompt: 'test', save_path: '/tmp/abu-test/out.png' });

    const genCall = mockFetch.mock.calls.find(([u]) => String(u).includes('/images/generations'));
    expect(genCall).toBeDefined();
    expect(String(genCall![0])).toBe('https://ark.cn-beijing.volces.com/api/plan/v3/images/generations');
  });

  it('does NOT double the path when the backend baseUrl is the full endpoint (as Volcengine docs present it)', async () => {
    // Regression: user pasted the full endpoint URL from the vendor docs.
    // Must not become .../images/generations/v1/images/generations (404).
    useSettingsStore.setState({
      imageGeneration: {
        backends: [imageGenBackend({ id: 'volc-full', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3/images/generations' })],
        defaultId: 'volc-full',
      },
    });

    await generateImageTool.execute({ prompt: 'test', save_path: '/tmp/abu-test/out.png' });

    const genCall = mockFetch.mock.calls.find(([u]) => String(u).includes('/images/generations'));
    expect(genCall).toBeDefined();
    expect(String(genCall![0])).toBe('https://ark.cn-beijing.volces.com/api/v3/images/generations');
  });

  it('uses the default backend model id and apiKey in the request', async () => {
    await generateImageTool.execute({ prompt: 'test', save_path: '/tmp/abu-test/out.png' });

    const genCall = mockFetch.mock.calls.find(([u]) => String(u).includes('/images/generations'));
    expect(genCall).toBeDefined();
    const [, init] = genCall!;
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.model).toBe('doubao-seedream-4-5');
    const headers = (init as RequestInit).headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer sk-volc-test');
  });

  it('omits size from the request body when the caller does not pass one (no hardcoded 1024x1024 default)', async () => {
    // Regression: Seedream requires >=3686400px and rejects the old
    // hardcoded 1024x1024 default outright — size must be optional so the
    // backend can apply its own default.
    await generateImageTool.execute({ prompt: 'test', save_path: '/tmp/abu-test/out.png' });

    const genCall = mockFetch.mock.calls.find(([u]) => String(u).includes('/images/generations'));
    expect(genCall).toBeDefined();
    const [, init] = genCall!;
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body).not.toHaveProperty('size');
  });

  it('includes size in the request body when the caller explicitly passes one', async () => {
    await generateImageTool.execute({ prompt: 'test', size: '2048x2048', save_path: '/tmp/abu-test/out.png' });

    const genCall = mockFetch.mock.calls.find(([u]) => String(u).includes('/images/generations'));
    expect(genCall).toBeDefined();
    const [, init] = genCall!;
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.size).toBe('2048x2048');
  });

  it('appends /v1 for a bare OpenAI-style base URL', async () => {
    useSettingsStore.setState({
      imageGeneration: {
        backends: [imageGenBackend({
          id: 'oai',
          vendor: 'openai',
          baseUrl: 'https://api.openai.com',
          model: 'dall-e-3',
        })],
        defaultId: 'oai',
      },
    });

    await generateImageTool.execute({ prompt: 'test', save_path: '/tmp/abu-test/out.png' });

    const genCall = mockFetch.mock.calls.find(([u]) => String(u).includes('/images/generations'));
    expect(String(genCall![0])).toBe('https://api.openai.com/v1/images/generations');
  });

  it('falls back to backends[0] when defaultId points at nothing (or is unset)', async () => {
    useSettingsStore.setState({
      imageGeneration: { backends: [imageGenBackend({ id: 'only-one' })], defaultId: undefined },
    });

    await generateImageTool.execute({ prompt: 'test', save_path: '/tmp/abu-test/out.png' });

    const genCall = mockFetch.mock.calls.find(([u]) => String(u).includes('/images/generations'));
    expect(genCall).toBeDefined();
  });

  it('returns a guidance error string (not empty/silent) when no image-gen backend is configured and no OpenAI-compatible provider is active', async () => {
    useSettingsStore.setState({
      imageGeneration: { backends: [], defaultId: undefined },
      providers: [],
      activeModel: { providerId: 'nonexistent', modelId: 'nonexistent' },
    });

    const result = await generateImageTool.execute({ prompt: 'test' });

    expect(typeof result).toBe('string');
    expect(result as string).not.toBe('');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('falls back to the active OpenAI-compatible provider (DALL-E 3, api.openai.com) when no image-gen backend is configured (F1 regression)', async () => {
    // Regression: the refactor to independent imageGeneration.backends
    // hard-required an explicit backend and dropped the pre-refactor
    // zero-config fallback (v0.29.0 behavior) — a user who never touched
    // Settings → Image Generation but has an OpenAI-compatible provider
    // active used to be able to generate images for free.
    useSettingsStore.setState({
      imageGeneration: { backends: [], defaultId: undefined },
      providers: [
        {
          id: 'openai', source: 'builtin', name: 'OpenAI', enabled: true,
          apiFormat: 'openai-compatible', baseUrl: 'https://api.openai.com',
          apiKey: 'sk-zero-config-key', models: [{ id: 'gpt-4o', label: 'GPT-4o' }],
          status: 'unchecked', sortOrder: 0,
        },
      ],
      activeModel: { providerId: 'openai', modelId: 'gpt-4o' },
    });

    const result = await generateImageTool.execute({ prompt: 'test', save_path: '/tmp/abu-test/out.png' });

    expect(typeof result).toBe('string');
    expect(result as string).not.toContain('Error');

    const genCall = mockFetch.mock.calls.find(([u]) => String(u).includes('/images/generations'));
    expect(genCall).toBeDefined();
    expect(String(genCall![0])).toBe('https://api.openai.com/v1/images/generations');
    const [, init] = genCall!;
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.model).toBe('dall-e-3');
    const headers = (init as RequestInit).headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer sk-zero-config-key');
  });

  it('surfaces a non-ok API response as a text error, not a thrown exception', async () => {
    mockFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith('data:')) return realFetch(url);
      return new Response('rate limited', { status: 429 });
    });

    const result = await generateImageTool.execute({ prompt: 'test', save_path: '/tmp/abu-test/out.png' });

    expect(typeof result).toBe('string');
    expect(result as string).toContain('429');
    // A 429 is neither a 404/401 nor a chat-endpoint symptom — no
    // misconfiguration hint should be appended.
    expect(result as string).not.toContain('doubao-seedream');
  });

  it('appends the chat-endpoint hint (with the correct /api/v3 URL) when a Volcengine /api/coding/ baseUrl 404s — the V41-migrated misconfig', async () => {
    // Regression: 0.38 users whose legacy auxiliaryServices.imageGen held the
    // ark *chat* endpoint got it migrated verbatim by V41, so generate_image
    // stably returned a bare "Error generating image: 404 " (empty body) —
    // undiagnosable for both the model and the user.
    mockFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith('data:')) return realFetch(url);
      return new Response('', { status: 404 });
    });
    useSettingsStore.setState({
      imageGeneration: {
        // vendor 'custom' — exactly the migrated shape before F5 inference,
        // resolved to volcengine via the ark host.
        backends: [imageGenBackend({ id: 'volc-chat', vendor: 'custom', baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3', model: 'Doubao-Seed-2.0-lite' })],
        defaultId: 'volc-chat',
      },
    });

    const result = await generateImageTool.execute({ prompt: 'test', save_path: '/tmp/abu-test/out.png' });

    expect(result as string).toContain('404');
    expect(result as string).toContain('/api/coding/');
    expect(result as string).toContain('https://ark.cn-beijing.volces.com/api/v3');
  });

  it('appends the generic check-backend hint on a 404 from a correct-shaped endpoint (e.g. chat model on the image endpoint)', async () => {
    mockFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith('data:')) return realFetch(url);
      return new Response('', { status: 404 });
    });

    const result = await generateImageTool.execute({ prompt: 'test', save_path: '/tmp/abu-test/out.png' });

    expect(result as string).toContain('404');
    expect(result as string).toContain('doubao-seedream');
  });

  it('appends the generic check-backend hint on a 401', async () => {
    mockFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith('data:')) return realFetch(url);
      return new Response('unauthorized', { status: 401 });
    });

    const result = await generateImageTool.execute({ prompt: 'test', save_path: '/tmp/abu-test/out.png' });

    expect(result as string).toContain('401');
    expect(result as string).toContain('doubao-seedream');
  });

  describe('Volcengine Ark error codes', () => {
    const tm = () => getI18n().toolResult.media;
    const arkError = (status: number, code: string, message: string) => {
      mockFetch.mockImplementation(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.startsWith('data:')) return realFetch(url);
        return new Response(JSON.stringify({ error: { code, message, param: '', type: 'X' } }), { status });
      });
    };
    const run = async () => generateImageTool.execute({ prompt: 'test', save_path: '/tmp/abu-test/out.png' }) as Promise<string>;

    it('explains SetLimitExceeded as 安心体验 mode or a usage cap, keeping the raw error', async () => {
      arkError(429, 'SetLimitExceeded', 'Your account has reached the set usage limit for the model');
      const result = await run();
      expect(result).toContain('429');
      expect(result).toContain('SetLimitExceeded');
      expect(result).toContain(tm().hintVolcLimitModel);
    });

    it('tells a model usage cap from one endpoint cap by Ark\'s own message, and names both places when only the code is known', async () => {
      arkError(429, 'SetLimitExceeded', 'Your account [2100001234] has reached the set usage limit for the [doubao-seedream-4-0] model, and the model service has been paused. Request id: abc');
      const model = await run();
      expect(model).toContain(tm().hintVolcLimitModel);
      expect(model).not.toContain(tm().hintVolcLimitEndpoint);

      arkError(429, 'SetLimitExceeded', 'Your account [2100001234] has reached the set usage limit for the [ep-20260101000000-abcde] endpoint, and the endpoint service has been paused. Request id: abc');
      const endpoint = await run();
      expect(endpoint).toContain(tm().hintVolcLimitEndpoint);
      expect(endpoint).not.toContain(tm().hintVolcLimitModel);

      arkError(429, 'SetLimitExceeded', '');
      const unknown = await run();
      expect(unknown).toContain(tm().hintVolcLimit);
      expect(unknown).not.toContain(tm().hintVolcLimitModel);
      expect(unknown).not.toContain(tm().hintVolcLimitEndpoint);
    });

    it('does not read a model name that contains the word endpoint as the endpoint cap', async () => {
      arkError(429, 'SetLimitExceeded', 'Your account [1] has reached the set usage limit for the [my-endpoint-model] model, and the model service has been paused.');
      const result = await run();
      expect(result).toContain(tm().hintVolcLimitModel);
      expect(result).not.toContain(tm().hintVolcLimitEndpoint);
    });

    it('explains blocked input text (InputTextRiskDetection) as a moderation rejection', async () => {
      arkError(400, 'InputTextRiskDetection', 'The request could not be processed because the input text includes sensitive content');
      const result = await run();
      expect(result).toContain('InputTextRiskDetection');
      expect(result).toContain(tm().hintVolcSensitive);
      expect(result).not.toContain(tm().hintCheckImageBackend);
    });

    it('names the model to activate on ModelNotOpen instead of the generic check-backend hint', async () => {
      arkError(404, 'ModelNotOpen', 'Your account has not activated the model.');
      const result = await run();
      expect(result).toContain(tm().hintVolcModelNotOpen.replace('{model}', imageGenBackend().model));
      expect(result).not.toContain(tm().hintCheckImageBackend);
    });

    it('points a wrong key at the Ark console instead of the generic hint', async () => {
      arkError(401, 'AuthenticationError', 'The API key in the request is missing or invalid.');
      const result = await run();
      expect(result).toContain(tm().hintVolcBadKey);
      expect(result).not.toContain(tm().hintCheckImageBackend);
    });

    it('explains an overdue account and a moderation rejection', async () => {
      arkError(403, 'AccountOverdueError', 'Your account has an overdue balance.');
      expect(await run()).toContain(tm().hintVolcOverdue);
      arkError(400, 'InputImageSensitiveContentDetected', 'The input image may contain sensitive information.');
      expect(await run()).toContain(tm().hintVolcSensitive);
    });

    it('still reads the code from an error body that is not JSON, and adds nothing to one that names no code', async () => {
      const textError = (status: number, body: string) => {
        mockFetch.mockImplementation(async () => new Response(body, { status }));
      };
      textError(429, 'SetLimitExceeded: usage limit reached');
      expect(await run()).toContain(tm().hintVolcLimit);

      textError(502, '<html><body>Bad Gateway</body></html>');
      const gateway = await run();
      expect(gateway).toContain('502');
      expect(gateway).toContain('Bad Gateway');
      for (const hint of [tm().hintVolcLimit, tm().hintVolcBadKey, tm().hintCheckImageBackend]) {
        expect(gateway).not.toContain(hint);
      }
    });

    it('adds nothing for an Ark code it does not know', async () => {
      arkError(500, 'InternalServiceError', 'boom');
      const result = await run();
      expect(result).toContain('InternalServiceError');
      for (const hint of [tm().hintVolcLimit, tm().hintVolcLimitModel, tm().hintVolcLimitEndpoint, tm().hintVolcOverdue, tm().hintVolcSensitive, tm().hintVolcBadKey, tm().hintCheckImageBackend]) {
        expect(result).not.toContain(hint);
      }
    });
  });

  it('decodes a b64_json response WITHOUT fetching a data: URL (CSP-blocked in the packaged WKWebView build)', async () => {
    // Regression for the "Load failed" image-gen bug: the app CSP allows `data:`
    // under img-src/font-src but NOT connect-src, so `fetch("data:...")` is
    // blocked in the real build and rejects with `TypeError: Load failed`.
    // Decoding must therefore use atob(), never fetch(). We simulate the CSP
    // block by throwing on any data: fetch (as WebKit does) and assert the tool
    // still succeeds — and that it never attempts a data: fetch at all.
    mockFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith('data:')) throw new TypeError('Load failed');
      return jsonResponse({ data: [{ b64_json: FAKE_B64 }] });
    });

    const result = await generateImageTool.execute({ prompt: 'test', save_path: '/tmp/abu-test/out.png' });

    expect(typeof result).toBe('string');
    expect(result as string).not.toContain('Load failed');
    expect(result as string).not.toContain('Error generating image');
    expect(result as string).toContain('/tmp/abu-test/out.png');

    // Prove the decode path is network-free: no fetch was made to a data: URL.
    const dataUrlCalls = mockFetch.mock.calls.filter(([input]) => {
      const url = typeof input === 'string' ? input : String(input);
      return url.startsWith('data:');
    });
    expect(dataUrlCalls).toHaveLength(0);
  });
});
