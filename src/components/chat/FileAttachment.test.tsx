// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { act, render, cleanup, screen, fireEvent, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { openPath, revealItemInDir } from '@tauri-apps/plugin-opener';
import { initLanguage } from '@/i18n';
import { DesignSystemProvider } from '@/components/ds/provider';
import { useToastStore } from '@/stores/toastStore';
import { useRenderMemoryStore } from '@/stores/renderMemoryStore';
import { OPEN_REFUSED_RUNS_BY_DEFAULT } from '@/utils/openWithDefaultApp';
import { loadLocalImage } from '@/utils/pathUtils';

const previewRenders = vi.fn();
const openPreview = vi.fn();

// Every render of a card reads the preview store once, so this counts card renders.
vi.mock('@/stores/previewStore', () => ({
  usePreviewStore: (select: (state: { openPreview: typeof openPreview }) => unknown) => {
    previewRenders();
    return select({ openPreview });
  },
}));

vi.mock('@/utils/pathUtils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/pathUtils')>()),
  loadLocalImage: vi.fn(async () => 'blob:chart'),
}));

vi.mock('@/core/session/outputSnapshots', () => ({
  resolveFileSource: vi.fn(async (_conversationId: unknown, filePath: string) => ({ status: 'available', path: filePath })),
}));

// The global setup mock of the opener has no `revealItemInDir`.
vi.mock('@tauri-apps/plugin-opener', () => ({
  openUrl: vi.fn().mockResolvedValue(undefined),
  openPath: vi.fn().mockResolvedValue(undefined),
  revealItemInDir: vi.fn().mockResolvedValue(undefined),
}));

const { default: FileAttachment, ImagePreviewCard, ImageThumbnail } = await import('./FileAttachment');

beforeEach(() => { initLanguage('en-US'); });

afterEach(() => {
  cleanup();
  previewRenders.mockClear();
  openPreview.mockClear();
  vi.mocked(openPath).mockReset().mockResolvedValue(undefined);
  vi.mocked(revealItemInDir).mockClear();
  useToastStore.setState({ toasts: [] });
  useRenderMemoryStore.setState({ imageSizes: {} });
});

// Stands in for a finished message group that re-renders while a later reply streams:
// `tick` changes, the card's own props do not.
function Group({ tick, children }: { tick: number; children: ReactNode }) {
  return <DesignSystemProvider><span data-tick={tick} />{children}</DesignSystemProvider>;
}

describe('ImageThumbnail', () => {
  beforeEach(() => { vi.mocked(loadLocalImage).mockClear(); });

  it.each([
    '//host/share/a.png',
    '\\\\host\\share\\a.png',
    '\\\\?\\UNC\\host\\share\\a.png',
    '//?/UNC/host/share/a.png',
    'file://host/share/a.png',
    'FILE:///C:/work/a.png',
    '/\\host/share/a.png',
    '\\/host/share/a.png',
    ' \\\\host\\share\\a.png',
    '\u0001//host/share/a.png',
  ])('reads no image from a network share (%s)', async (src) => {
    const createElement = vi.spyOn(document, 'createElement');
    const { container } = render(<ImageThumbnail src={src} />);
    const createdImage = createElement.mock.calls.some(([tag]) => tag === 'img');
    createElement.mockRestore();
    await act(async () => {});
    expect(loadLocalImage).not.toHaveBeenCalled();
    expect(createdImage).toBe(false);
    expect(container.querySelector('img')).toBeNull();
  });

  it.each([
    ['/workspace/a.png', 'blob:chart'],
    ['C:/work/a.png', 'blob:chart'],
    ['https://example.com/a.png', 'https://example.com/a.png'],
    ['data:image/png;base64,AAAA', 'data:image/png;base64,AAAA'],
  ])('still shows a local image and a web image (%s)', async (src, expected) => {
    const { container } = render(<ImageThumbnail src={src} />);
    await act(async () => {});
    expect(container.querySelector('img')).toHaveAttribute('src', expected);
    if (expected === 'blob:chart') expect(loadLocalImage).toHaveBeenCalledWith(src);
    else expect(loadLocalImage).not.toHaveBeenCalled();
  });
});

describe('ImagePreviewCard', () => {
  it('skips re-rendering while a later reply streams', async () => {
    const { rerender } = render(<Group tick={0}><ImagePreviewCard filePath="/workspace/chart.png" /></Group>);
    await screen.findByRole('img', { name: 'chart.png' });
    const settled = previewRenders.mock.calls.length;
    rerender(<Group tick={1}><ImagePreviewCard filePath="/workspace/chart.png" /></Group>);
    rerender(<Group tick={2}><ImagePreviewCard filePath="/workspace/chart.png" /></Group>);
    expect(previewRenders.mock.calls.length).toBe(settled);
  });

  it('takes the size it showed before at once when it mounts again, before the image is read', async () => {
    const first = render(<Group tick={0}><ImagePreviewCard filePath="/workspace/wide.png" /></Group>);
    const img = await screen.findByRole('img', { name: 'wide.png' });
    Object.defineProperty(img, 'naturalWidth', { value: 800 });
    Object.defineProperty(img, 'naturalHeight', { value: 400 });
    fireEvent.load(img);
    first.unmount();

    vi.mocked(loadLocalImage).mockImplementationOnce(() => new Promise<string>(() => {}));
    render(<Group tick={0}><ImagePreviewCard filePath="/workspace/wide.png" /></Group>);

    // 800×400 fitted into the 200×200 thumbnail box.
    const placeholder = screen.getByTitle('Click to preview').firstElementChild as HTMLElement;
    expect(placeholder.style.width).toBe('200px');
    expect(placeholder.style.height).toBe('100px');
  });

  it('gives the image its known size before it decodes', async () => {
    const first = render(<Group tick={0}><ImagePreviewCard filePath="/workspace/tall.png" /></Group>);
    const img = await screen.findByRole('img', { name: 'tall.png' });
    Object.defineProperty(img, 'naturalWidth', { value: 100 });
    Object.defineProperty(img, 'naturalHeight', { value: 300 });
    fireEvent.load(img);
    first.unmount();

    render(<Group tick={0}><ImagePreviewCard filePath="/workspace/tall.png" /></Group>);

    const again = await screen.findByRole('img', { name: 'tall.png' });
    // A style, since the base stylesheet's `height: auto` overrides size attributes.
    expect(again.style.width).toBe('67px');
    expect(again.style.height).toBe('200px');
    expect(useRenderMemoryStore.getState().imageSizes['/workspace/tall.png']).toEqual({ w: 100, h: 300 });
  });

  it('sizes the placeholder from the size remembered in an earlier launch', () => {
    useRenderMemoryStore.getState().rememberImageSize('/workspace/wide.png', { w: 400, h: 200 });
    vi.mocked(loadLocalImage).mockImplementationOnce(() => new Promise<string>(() => {}));
    render(<Group tick={0}><ImagePreviewCard filePath="/workspace/wide.png" /></Group>);

    const placeholder = screen.getByTitle('Click to preview').firstElementChild as HTMLElement;
    expect(placeholder.style.width).toBe('200px');
    expect(placeholder.style.height).toBe('100px');
  });

  it('keeps the placeholder until the image is decoded', async () => {
    let decoded: () => void = () => {};
    const decode = vi.spyOn(HTMLImageElement.prototype, 'decode')
      .mockImplementation(() => new Promise<void>((resolve) => { decoded = resolve; }));
    try {
      render(<Group tick={0}><ImagePreviewCard filePath="/workspace/slow.png" /></Group>);
      await waitFor(() => expect(decode).toHaveBeenCalled());
      expect(screen.queryByRole('img', { name: 'slow.png' })).toBeNull();
      decoded();
      expect(await screen.findByRole('img', { name: 'slow.png' })).not.toBeNull();
    } finally {
      decode.mockRestore();
    }
  });

  it('offers editing and saving through the thumbnail action overlay', async () => {
    render(<Group tick={0}><ImagePreviewCard filePath="/workspace/chart.png" /></Group>);
    await screen.findByRole('img', { name: 'chart.png' });
    const edit = screen.getByRole('button', { name: 'Edit image' });
    const save = screen.getByRole('button', { name: 'Save as…' });
    const actions = edit.parentElement!;
    expect(save.parentElement).toBe(actions);
    expect(actions.parentElement).toHaveClass('opacity-0', 'group-hover/card:opacity-100', 'group-focus-within/card:opacity-100');
    fireEvent.click(save);
    const { save: saveDialog } = await import('@tauri-apps/plugin-dialog');
    expect(saveDialog).toHaveBeenCalledWith({ defaultPath: 'chart.png' });
  });
});

describe('FileAttachment open action', () => {
  it('opens a document with its default application', async () => {
    render(<Group tick={0}><FileAttachment filePath="/workspace/report.pdf" /></Group>);
    fireEvent.click(await screen.findByRole('button', { name: 'Open with Preview' }));
    await waitFor(() => expect(openPath).toHaveBeenCalledWith('/workspace/report.pdf'));
    expect(screen.queryByRole('button', { name: 'Show in File Manager' })).toBeNull();
  });

  it.each(['/workspace/setup.command', '/workspace/Tool.app', 'C:\\workspace\\setup.exe', 'C:\\workspace\\run.bat', '/workspace/job.py', '/workspace/job.sh', '/workspace/deploy'])(
    'only shows %s in the file manager',
    async (filePath) => {
      render(<Group tick={0}><FileAttachment filePath={filePath} /></Group>);
      const reveal = await screen.findByRole('button', { name: 'Show in File Manager' });
      expect(screen.queryByRole('button', { name: /^Open/ })).toBeNull();
      fireEvent.click(reveal);
      await waitFor(() => expect(revealItemInDir).toHaveBeenCalledWith(filePath));
      expect(openPath).not.toHaveBeenCalled();
    },
  );

  it('offers only the file manager once the main process has refused to open the file', async () => {
    vi.mocked(openPath).mockRejectedValue(new Error(`Error invoking remote method 'tauri:invoke': Error: ${OPEN_REFUSED_RUNS_BY_DEFAULT}`));
    render(<Group tick={0}><FileAttachment filePath="/workspace/report.pdf" /></Group>);
    fireEvent.click(await screen.findByRole('button', { name: 'Open with Preview' }));

    const reveal = await screen.findByRole('button', { name: 'Show in File Manager' });
    expect(screen.queryByRole('button', { name: /^Open/ })).toBeNull();
    expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ type: 'error', title: 'Failed to open file', message: 'Could not open this file in a local app' }),
    ]);
    fireEvent.click(reveal);
    await waitFor(() => expect(revealItemInDir).toHaveBeenCalledWith('/workspace/report.pdf'));
  });

  it('keeps the open action after a failure that is no refusal', async () => {
    vi.mocked(openPath).mockRejectedValue(new Error('No application is set to open the file'));
    render(<Group tick={0}><FileAttachment filePath="/workspace/report.pdf" /></Group>);
    fireEvent.click(await screen.findByRole('button', { name: 'Open with Preview' }));
    await waitFor(() => expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ type: 'error', title: 'Failed to open file', message: 'No application is set to open the file' }),
    ]));
    expect(screen.getByRole('button', { name: 'Open with Preview' })).toBeInTheDocument();
  });

  it('gives a presented file the system would run one button, the file manager', async () => {
    render(<Group tick={0}><FileAttachment filePath="/workspace/setup.command" declared /></Group>);
    fireEvent.click(screen.getByRole('button', { name: 'Show in File Manager' }));
    await waitFor(() => expect(revealItemInDir).toHaveBeenCalledWith('/workspace/setup.command'));
    expect(screen.queryByRole('button', { name: /^Open/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Show in folder' })).toBeNull();
    expect(openPath).not.toHaveBeenCalled();
  });
});

describe('FileAttachment for a presented file', () => {
  it('reads the given path without looking for a snapshot', async () => {
    const { resolveFileSource } = await import('@/core/session/outputSnapshots');
    vi.mocked(resolveFileSource).mockClear();

    render(<Group tick={0}><FileAttachment filePath="/workspace/report.docx" description="Quarterly report" declared /></Group>);

    expect(screen.getByTitle('report.docx')).toHaveTextContent('report');
    expect(screen.getByText('Quarterly report')).toBeInTheDocument();
    expect(screen.queryByText('Document · DOCX')).toBeNull();
    expect(screen.getByRole('button', { name: 'Open with Word' })).toBeInTheDocument();
    expect(resolveFileSource).not.toHaveBeenCalled();
  });

  it('shows the file type when the agent gave no description', () => {
    render(<Group tick={0}><FileAttachment filePath="/workspace/report.docx" declared /></Group>);

    expect(screen.getByText('Document · DOCX')).toBeInTheDocument();
  });

  it('shows the file in its folder from the button beside the open button', async () => {
    const { revealItemInDir } = await import('@tauri-apps/plugin-opener');
    vi.mocked(revealItemInDir).mockClear();
    render(<Group tick={0}><FileAttachment filePath="/workspace/report.docx" declared /></Group>);

    const reveal = screen.getByRole('button', { name: 'Show in folder' });
    expect(reveal.querySelector('svg.lucide-folder-open')).not.toBeNull();
    fireEvent.click(reveal);

    await waitFor(() => expect(revealItemInDir).toHaveBeenCalledWith('/workspace/report.docx'));
  });
});

describe('FileAttachment without the declared flag', () => {
  it('has no button that shows the file in its folder', async () => {
    render(<Group tick={0}><FileAttachment filePath="/workspace/report.docx" /></Group>);

    await screen.findByText('Document · DOCX');
    expect(screen.queryByRole('button', { name: 'Show in folder' })).toBeNull();
  });

  it('resolves the file through the snapshot lookup and shows the file type', async () => {
    const { resolveFileSource } = await import('@/core/session/outputSnapshots');
    vi.mocked(resolveFileSource).mockClear();

    render(<Group tick={0}><FileAttachment filePath="/workspace/report.docx" /></Group>);

    expect(await screen.findByText('Document · DOCX')).toBeInTheDocument();
    expect(resolveFileSource).toHaveBeenCalledWith(undefined, '/workspace/report.docx', null);
  });

  it('opens a file at its own path in the preview with no mark', async () => {
    const { resolveFileSource } = await import('@/core/session/outputSnapshots');
    vi.mocked(resolveFileSource).mockResolvedValueOnce({ status: 'available', path: '/workspace/notes.md', isFromSnapshot: false });
    render(<Group tick={0}><FileAttachment filePath="/workspace/notes.md" /></Group>);

    fireEvent.click(await screen.findByTitle('Click to preview'));

    expect(openPreview.mock.calls).toEqual([['/workspace/notes.md']]);
  });

  it('opens the kept copy of a file that is gone from its path, and says which file it is a copy of', async () => {
    const copy = '/data/conversations/c1/outputs/files/ab12/notes.md';
    const { resolveFileSource } = await import('@/core/session/outputSnapshots');
    vi.mocked(resolveFileSource).mockResolvedValueOnce({ status: 'available', path: copy, isFromSnapshot: true });
    render(<Group tick={0}><FileAttachment filePath="/workspace/notes.md" /></Group>);

    fireEvent.click(await screen.findByTitle('Click to preview'));

    expect(openPreview.mock.calls).toEqual([[copy, { keptCopyOf: '/workspace/notes.md' }]]);
  });
});

describe('FileAttachment image card', () => {
  it('is named by the file name once', async () => {
    render(<Group tick={0}><FileAttachment filePath="/workspace/chart.png" /></Group>);
    const card = await screen.findByRole('button', { name: 'chart.png' });
    expect(card.querySelector('img')).toHaveAttribute('alt', '');
  });
});
