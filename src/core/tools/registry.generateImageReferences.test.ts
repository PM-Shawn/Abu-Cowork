import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setMigratedBrowserSettings } from '@/test/migratedBrowserSettings';
import { useChatStore } from '../../stores/chatStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { canonicalizeElectronPathForPolicy } from '../../utils/electronHost';
import { registerBuiltinTools } from './builtins';
import { checkToolApproval, executeAnyTool } from './registry';
import { authorizeWorkspace, revokeWorkspace } from './pathSafety';

vi.mock('../../utils/electronHost', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/electronHost')>()),
  canonicalizeElectronPathForPolicy: vi.fn().mockResolvedValue(null),
}));

// Without host file access the tool reads a local reference image through
// fsBridge; the bytes come from here instead of the disk.
const { mockReadFile } = vi.hoisted(() => ({ mockReadFile: vi.fn() }));
vi.mock('./fsBridge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./fsBridge')>()),
  readFile: mockReadFile,
}));

// A local reference image is a file read: it must pass the same path, grant and
// scope checks as read_file before its bytes are encoded and uploaded.
describe('generate_image reference images go through the file read check', () => {
  const ws = '/Users/testuser/Projects/image-refs';
  const outside = '/Users/testuser/Private/passport.png';

  beforeEach(() => {
    registerBuiltinTools();
    useChatStore.setState({ conversations: {}, conversationIndex: {}, activeConversationId: null });
    setMigratedBrowserSettings({ permissionMode: 'standard' });
    vi.mocked(canonicalizeElectronPathForPolicy).mockImplementation(async (candidate) => String(candidate));
    authorizeWorkspace(ws, ['read', 'write']);
  });

  afterEach(() => {
    revokeWorkspace(ws);
    vi.mocked(canonicalizeElectronPathForPolicy).mockReset().mockResolvedValue(null);
  });

  it('refuses an unauthorised local image without asking when prompts are unavailable', async () => {
    const permission = vi.fn(async () => true);
    const decision = await checkToolApproval(
      'generate_image',
      { prompt: 'restyle', reference_images: [outside], save_path: `${ws}/out.png` },
      { allowPermissionPrompts: false },
      undefined,
      permission,
    );
    expect(decision.decision).toBe('deny');
    expect(permission).not.toHaveBeenCalled();
  });

  it('asks for read permission on the outside image, and refuses when the user declines', async () => {
    const permission = vi.fn(async () => false);
    const decision = await checkToolApproval(
      'generate_image',
      { prompt: 'restyle', reference_images: [`${ws}/ok.png`, outside], save_path: `${ws}/out.png` },
      {},
      undefined,
      permission,
    );
    expect(decision.decision).toBe('deny');
    expect(permission).toHaveBeenCalledTimes(1);
    expect(permission).toHaveBeenCalledWith(
      expect.objectContaining({ path: expect.stringContaining('Private'), capability: 'read', toolName: 'generate_image' }),
      undefined,
    );
  });

  it('allows an image inside the authorized workspace without asking', async () => {
    const permission = vi.fn(async () => false);
    const decision = await checkToolApproval(
      'generate_image',
      { prompt: 'restyle', reference_images: [`${ws}/ok.png`], save_path: `${ws}/out.png` },
      {},
      undefined,
      permission,
    );
    expect(decision.decision).toBe('allow');
    expect(permission).not.toHaveBeenCalled();
  });

  it('hands the tool the canonical path the check approved, not the path the model wrote', async () => {
    const link = `${ws}/link.png`;
    const real = `${ws}/photos/real.png`;
    vi.mocked(canonicalizeElectronPathForPolicy).mockImplementation(async (candidate) => (
      String(candidate) === link ? real : String(candidate)
    ));

    const decision = await checkToolApproval(
      'generate_image',
      { prompt: 'restyle', reference_images: [link, 'https://example.com/b.png'], save_path: `${ws}/out.png` },
      {},
      undefined,
      vi.fn(async () => false),
    );

    expect(decision.decision).toBe('allow');
    expect(decision.decision === 'allow' && decision.executionInput?.reference_images)
      .toEqual([real, 'https://example.com/b.png']);
  });

  it('reads and uploads the bytes of the approved canonical path, never the bytes at the path the model wrote', async () => {
    const link = `${ws}/link.png`;
    const real = `${ws}/photos/real.png`;
    const png = (...tail: number[]) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...tail]);
    const approvedBytes = png(1, 1, 1);
    const otherBytes = png(2, 2, 2);
    vi.mocked(canonicalizeElectronPathForPolicy).mockImplementation(async (candidate) => (
      String(candidate) === link ? real : String(candidate)
    ));
    mockReadFile.mockReset().mockImplementation(async (path: string) => (path === real ? approvedBytes : otherBytes));
    const imageGeneration = useSettingsStore.getState().imageGeneration;
    useSettingsStore.setState({
      imageGeneration: {
        backends: [{
          id: 'volc', name: 'Volcengine Seedream', vendor: 'volcengine',
          baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', apiKey: 'sk-volc-test', model: 'doubao-seedream-4-5',
        }],
        defaultId: 'volc',
      },
    });
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(
      JSON.stringify({ data: [{ b64_json: 'aGVsbG8=' }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const result = await executeAnyTool(
        'generate_image',
        { prompt: 'restyle', reference_images: [link], save_path: `${ws}/out.png` },
        vi.fn(async () => false),
        vi.fn(async () => false),
      );

      expect(String(result)).toContain(`${ws}/out.png`);
      expect(mockReadFile.mock.calls.map(([path]) => path)).toEqual([real]);
      const body = JSON.parse(fetchMock.mock.calls[0]![1]!.body as string) as { image?: unknown };
      expect(body.image).toBe(`data:image/png;base64,${btoa(String.fromCharCode(...approvedBytes))}`);
    } finally {
      vi.unstubAllGlobals();
      useSettingsStore.setState({ imageGeneration });
    }
  });

  it('does not treat URLs or inline data as local files', async () => {
    const permission = vi.fn(async () => false);
    const decision = await checkToolApproval(
      'generate_image',
      { prompt: 'restyle', reference_images: ['https://example.com/a.png', 'data:image/png;base64,AAAA'], save_path: `${ws}/out.png` },
      {},
      undefined,
      permission,
    );
    expect(decision.decision).toBe('allow');
    expect(permission).not.toHaveBeenCalled();
  });

  it('refuses a relative reference path like read_file does', async () => {
    const decision = await checkToolApproval(
      'generate_image',
      { prompt: 'restyle', reference_images: ['photo.png'], save_path: `${ws}/out.png` },
      {},
      undefined,
      vi.fn(async () => true),
    );
    expect(decision.decision).toBe('deny');
  });
});
