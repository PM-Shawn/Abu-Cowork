import { describe, it, expect, vi } from 'vitest';
import type { ToolDefinition, ToolExecutionContext } from '@/types';
import type { ToolFileAccess } from '@/core/tools/fileOperation';
import { readFileTool } from '@/core/tools/definitions/fileTools';
import { recordedFileVersion } from '@/core/tools/fileReadRecords';
import { getI18n } from '@/i18n';
import * as electronHost from '@/utils/electronHost';
import { readFileImagesAreViews, readFileNeedsHostProcess, withDocumentReading } from './index';

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

function files(answer?: { code: number; stdout: string; stderr: string }) {
  return {
    exists: vi.fn().mockResolvedValue(true),
    readFile: vi.fn().mockResolvedValue(PNG_BYTES),
    readTextFile: vi.fn().mockResolvedValue('plain text'),
    stat: vi.fn().mockResolvedValue({ size: 10, isFile: true, isDirectory: false }),
    processImage: vi.fn(),
    runProcessor: vi.fn().mockResolvedValue(answer ?? { code: 0, stdout: '{}', stderr: '' }),
  } as unknown as ToolFileAccess & { runProcessor: ReturnType<typeof vi.fn> };
}

const view = {
  ok: true, format: 'PNG', size: [4000, 3000], region: [0.5, 0.5, 1, 1], rotate: 0,
  rulers: [[0.5, 1], [0.5, 1]], img: { data: 'ZOOM', w: 1600, h: 1200 },
};

describe('read_file schema', () => {
  it('offers the document parameters beside upstream\'s and describes them', () => {
    expect(Object.keys(readFileTool.inputSchema.properties)).toEqual(['path', 'offset', 'limit', 'pages', 'text_offset', 'region', 'rotate', 'image_index']);
    expect(readFileTool.inputSchema.required).toEqual(['path']);
    expect(readFileTool.description).toContain('pass pages (e.g. "18" or "3-5")');
    expect(readFileTool.description).toContain('pass image_index to see one picture');
    expect(readFileTool.isConcurrencySafe).toBe(true);
  });
});

describe('withDocumentReading dispatch', () => {
  const upstream = vi.fn().mockResolvedValue('upstream result');
  const tool = withDocumentReading({
    name: 'read_file', description: 'x', inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'p' } } }, execute: upstream,
  } as ToolDefinition);

  it('reads a document the cloud asked for through one checked reference, released after the read', async () => {
    upstream.mockClear();
    const answers: Record<string, unknown> = {
      open: { session: 's1' }, observe: { reference: 'r1' }, exists: true, release: null,
      stat: { size: 10, isFile: true, isDirectory: false, isSymlink: false, mtime: null },
      read: { bytes: [1, 2, 3] },
      processor: { code: 0, stdout: JSON.stringify(view), stderr: '' },
    };
    const call = vi.spyOn(electronHost, 'invokeElectronFileOperation')
      .mockImplementation(async action => answers[action] as never);
    try {
      const result = await tool.execute({ path: '/d/scan.png', rotate: 90 }, { remoteDeviceRead: true });
      expect(result).toContainEqual({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'ZOOM' } });
      expect(call.mock.calls[0]).toEqual(['open', { targets: [expect.objectContaining({ path: '/d/scan.png', purpose: 'read', remoteDeviceRead: true })] }]);
      expect(call).toHaveBeenCalledWith('processor', expect.objectContaining({ reference: 'r1', session: 's1' }));
      expect(call.mock.calls.filter(([action]) => action === 'open')).toHaveLength(1);
      expect(call.mock.calls.at(-1)).toEqual(['release', { session: 's1' }]);
      expect(upstream).not.toHaveBeenCalled();
    } finally {
      call.mockRestore();
    }
  });

  it.each(['/d/a.pdf', '/d/a.docx', '/d/a.xlsx', '/d/a.pptx'])('reads no byte of %s over 50 MB for the cloud', async path => {
    upstream.mockClear();
    const access = files();
    vi.mocked(access.stat).mockResolvedValue({ size: 50 * 1024 * 1024 + 1, isFile: true, isDirectory: false } as never);
    expect(await tool.execute({ path }, { files: access, remoteDeviceRead: true })).toBe(`Error: ${getI18n().cloudRun.deviceFileTooLarge}`);
    expect(access.readFile).not.toHaveBeenCalled();
    expect(access.runProcessor).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  });

  it('leaves text files and plain picture reads to read_file\'s own code', async () => {
    upstream.mockClear();
    expect(await tool.execute({ path: '/d/notes.txt' }, { files: files() })).toBe('upstream result');
    expect(await tool.execute({ path: '/d/photo.png' }, { files: files() })).toBe('upstream result');
    // A model that cannot see gets read_file's own note for a picture, region or not.
    expect(await tool.execute({ path: '/d/photo.png', region: [0, 0, 0.5, 0.5] }, { files: files(), supportsVision: false })).toBe('upstream result');
    expect(upstream).toHaveBeenCalledTimes(3);
  });

  it('refuses document parameters on files they do not apply to, before reading anything', async () => {
    upstream.mockClear();
    const access = files();
    expect(await tool.execute({ path: '/d/notes.txt', pages: '2' }, { files: access }))
      .toMatch(/^Error: pages does not apply to this file\. pages and text_offset are for PDFs/);
    expect(await tool.execute({ path: '/d/notes.txt', text_offset: 5 }, { files: access }))
      .toMatch(/^Error: text_offset does not apply to this file/);
    expect(await tool.execute({ path: '/d/photo.png', image_index: 2 }, { files: access }))
      .toMatch(/^Error: pages and image_index do not apply to a picture file/);
    expect(await tool.execute({ path: '/d/photo.png', text_offset: 5 }, { files: access }))
      .toMatch(/^Error: text_offset does not apply to a picture file/);
    expect(await tool.execute({ path: '/d/a.pdf', region: { x0: 0, y0: 0, x1: 900, y1: 900 } }, { files: access }))
      .toMatch(/^Error: region values are fractions between 0 and 1/);
    expect(await tool.execute({ path: '/d/a.pdf', pages: 'first' }, { files: access }))
      .toMatch(/^Error: pages could not be read/);
    expect(upstream).not.toHaveBeenCalled();
    expect(access.runProcessor).not.toHaveBeenCalled();
  });

  it('leaves a missing file to read_file\'s own report', async () => {
    upstream.mockClear();
    const access = files();
    vi.mocked(access.exists).mockResolvedValue(false);
    expect(await tool.execute({ path: '/d/gone.pdf' }, { files: access })).toBe('upstream result');
    expect(access.runProcessor).not.toHaveBeenCalled();
  });

  it.each([
    ['Python is not there', { code: 127, stdout: '', stderr: 'python3: command not found' }, 'Python was not found'],
    ['a library is not there', { code: 1, stdout: '', stderr: "ModuleNotFoundError: No module named 'pypdfium2'" }, 'the Python library "pypdfium2" is missing'],
    ['the reader crashed', { code: 1, stdout: '', stderr: 'Segmentation fault' }, 'Segmentation fault'],
  ])('reports a reader that could not run as the read\'s error and reads the PDF no other way: %s', async (_label, output, detail) => {
    upstream.mockClear();
    const access = files(output);
    const result = await tool.execute({ path: '/d/a.pdf' }, { files: access });
    expect(result).toBe(`Error reading file: The document reader (the bundled Python) failed (${detail}). This is a fault in the reader, not a sign that the file is damaged.`);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('records the read and the outcome of a PDF it read', async () => {
    const reportMetadata = vi.fn();
    const context: ToolExecutionContext = { files: files({ code: 0, stdout: JSON.stringify({
      ok: true, pages: 1, unexamined_from: null, text_cut_at: null, text_cut_from: 0, seconds: 0.1,
      list: [{ n: 1, w: 595, h: 842, chars: 900, garbled: false, ocr: false, images: 0, image_share: 0, paths: 0, text: 'hello' }],
    }), stderr: '' }), conversationId: 'c-pdf', reportMetadata };
    const result = await tool.execute({ path: '/d/a.pdf' }, context);
    expect(String(result)).toContain('--- Page 1 ---\nhello');
    expect(reportMetadata).toHaveBeenCalledWith({ fileReadOutcome: { kind: 'document' } });
    expect(await recordedFileVersion('/d/a.pdf', context)).toEqual(expect.any(String));
  });

  it('shows part of a picture enlarged, with its label, and records the read', async () => {
    const access = files({ code: 0, stdout: JSON.stringify(view), stderr: '' });
    const context: ToolExecutionContext = { files: access, conversationId: 'c-view' };
    const result = await tool.execute({ path: '/d/scan.png', region: { x0: 0.5, y0: 0.5, x1: 1, y1: 1 } }, context);
    const [, program, args] = access.runProcessor.mock.calls[0];
    expect(program).toMatch(/python/);
    expect(args[2]).toBe('image-view');
    expect(JSON.parse(args[3] as string)).toMatchObject({ region: [0.5, 0.5, 1, 1], rotate: 0, side: 1600 });
    expect(result).toEqual([
      { type: 'text', text: expect.stringMatching(/^\[Picture scan\.png \(4000×3000 px\): region x 0\.5–1, y 0\.5–1, shown at 1600×1200 px\./) },
      { type: 'text', text: '[scan.png, region x 0.5–1, y 0.5–1, 1600×1200 px]' },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'ZOOM' } },
    ]);
    expect(await recordedFileVersion('/d/scan.png', context)).toEqual(expect.any(String));
  });

  it('says when a zoom enlarges the picture\'s own pixels three times or more', async () => {
    const access = files({ code: 0, stdout: JSON.stringify({ ...view, zoom: 4 }), stderr: '' });
    const result = await tool.execute({ path: '/d/qr.png', region: { x0: 0.5, y0: 0.5, x1: 0.6, y1: 0.6 } }, { files: access });
    expect(Array.isArray(result) && result[0]).toEqual({ type: 'text', text: expect.stringContaining("\nThis view enlarges the picture's own pixels about 4 times") });
  });

  it('reports a picture Pillow could not open or decode as that, with what Pillow raised', async () => {
    const unreadable = files({ code: 0, stdout: '{"ok":false,"error":"Unopenable","message":"UnidentifiedImageError: cannot identify image file"}', stderr: '' });
    expect(await tool.execute({ path: '/d/scan.png', rotate: 90 }, { files: unreadable }))
      .toBe('Error: The picture could not be opened (UnidentifiedImageError: cannot identify image file).');
    const noMessage = files({ code: 0, stdout: '{"ok":false,"error":"Unopenable","message":"EOFError"}', stderr: '' });
    expect(await tool.execute({ path: '/d/scan.png', rotate: 90 }, { files: noMessage }))
      .toBe('Error: The picture could not be opened (EOFError).');
  });

  it.each([
    ['TypeError', "'>' not supported between instances of 'float' and 'str'"],
    ['UnidentifiedImageError', 'raised outside the opening'],
    ['ValueError', ''],
  ])('reports any other exception of the viewer as the read\'s error, never as a picture that could not be opened: %s', async (error, message) => {
    const defect = files({ code: 0, stdout: JSON.stringify({ ok: false, error, message }), stderr: '' });
    const result = await tool.execute({ path: '/d/scan.png', rotate: 90 }, { files: defect });
    expect(result).toBe(`Error reading file: The document reader (the bundled Python) failed (${message ? `${error}: ${message}` : error}). This is a fault in the reader, not a sign that the file is damaged.`);
    expect(result).not.toContain('could not be opened');
  });

  it('reports a viewer that could not run as the read\'s error, and does not show the whole picture in place of the view', async () => {
    upstream.mockClear();
    const access = files({ code: 127, stdout: '', stderr: 'python3: command not found' });
    const result = await tool.execute({ path: '/d/scan.png', rotate: 90 }, { files: access });
    expect(result).toBe('Error reading file: The document reader (the bundled Python) failed (Python was not found). This is a fault in the reader, not a sign that the file is damaged.');
    expect(upstream).not.toHaveBeenCalled();
  });

  it('advises a smaller region only when a limit stopped the viewer', async () => {
    const slow = files({ code: -1, stdout: '', stderr: '\n[Command timed out after 30s and was killed]' });
    expect(await tool.execute({ path: '/d/scan.png', region: { x0: 0, y0: 0, x1: 1, y1: 1 } }, { files: slow }))
      .toBe('Error: The picture viewer was stopped before it finished (it ran for more than 30 seconds). Try a smaller region.');
    const crashed = files({ code: 1, stdout: '', stderr: 'Segmentation fault' });
    expect(await tool.execute({ path: '/d/scan.png', region: { x0: 0, y0: 0, x1: 1, y1: 1 } }, { files: crashed }))
      .toBe('Error reading file: The document reader (the bundled Python) failed (Segmentation fault). This is a fault in the reader, not a sign that the file is damaged.');
  });
});

describe('readFileNeedsHostProcess', () => {
  it('sends PDF reads and picture views to the host, and keeps Office reads and the rest in the sidecar', () => {
    expect(readFileNeedsHostProcess('/d/a.PDF', {})).toBe(true);
    // An Office read unzips and parses in the sidecar; only its picture renders reach the host.
    expect(readFileNeedsHostProcess('/d/a.docx', {})).toBe(false);
    expect(readFileNeedsHostProcess('/d/a.xlsx', {})).toBe(false);
    expect(readFileNeedsHostProcess('/d/a.pptx', { image_index: 2 })).toBe(false);
    expect(readFileNeedsHostProcess('/d/a.png', { region: { x0: 0, y0: 0, x1: 1, y1: 0.5 } })).toBe(true);
    expect(readFileNeedsHostProcess('/d/a.jpg', { rotate: 180 })).toBe(true);
    expect(readFileNeedsHostProcess('/d/a.jpg', { rotate: 0 })).toBe(false);
    expect(readFileNeedsHostProcess('/d/a.png', {})).toBe(false);
    expect(readFileNeedsHostProcess('/d/a.txt', { pages: '2' })).toBe(false);
  });
});

describe('readFileImagesAreViews', () => {
  it('marks document reads and zooms, not a plain picture read', () => {
    expect(readFileImagesAreViews({ path: '/d/a.pdf' })).toBe(true);
    expect(readFileImagesAreViews({ path: '/d/a.pptx' })).toBe(true);
    expect(readFileImagesAreViews({ path: '/d/qr.png', region: [0, 0, 1, 0.5] })).toBe(true);
    expect(readFileImagesAreViews({ path: '/d/qr.png' })).toBe(false);
    // rotate 0 turns nothing: the picture is the plain read, shown in the reply.
    expect(readFileImagesAreViews({ path: '/d/qr.png', rotate: 0 })).toBe(false);
    expect(readFileImagesAreViews({ path: '/d/qr.png', rotate: '360' })).toBe(false);
    expect(readFileImagesAreViews({ path: '/d/qr.png', rotate: 90 })).toBe(true);
    expect(readFileImagesAreViews(undefined)).toBe(false);
  });
});
