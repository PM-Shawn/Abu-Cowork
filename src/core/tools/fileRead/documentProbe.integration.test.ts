import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { zipSync } from 'fflate';
import type { ToolExecutionContext } from '@/types';
import type { ToolFileAccess } from '@/core/tools/fileOperation';
import { readImageView } from './imageView';
import { readOffice } from './officeRead';
import type { DocumentReadParams } from './readParams';
import {
  DOCUMENT_PROBE_SCRIPT,
  type ImageViewProbe,
  type OfficeImageProbe,
  type PdfReadProbe,
  type PdfViewProbe,
  type RasterViewProbe,
} from './documentProbe';

/**
 * The probe program itself, run on files the test writes to a temporary
 * folder. The interpreter is OFFICE_SKILLS_PYTHON when set: CI sets it to the
 * bundled Python in the macOS Electron job (.github/workflows/e2e.yml), and
 * then nothing is skipped, so a runtime without pypdfium2 or Pillow fails.
 * Without the variable it is this machine's Python, and the tests are skipped
 * where that has no pypdfium2 or Pillow (the Linux unit-test job, for one).
 */
const bundledPython = process.env.OFFICE_SKILLS_PYTHON;
const python = bundledPython || (process.platform === 'win32' ? 'python' : 'python3');
const hasLibraries = Boolean(bundledPython) || spawnSync(python, ['-c', 'import pypdfium2, PIL'], { encoding: 'utf8' }).status === 0;

/**
 * A one-page 600×800 PDF from a content stream. With `scan`, a page-sized
 * picture lies under the content, as on a scanned page.
 */
function buildPdf(content: string, scan = false): Buffer {
  const resources = `/Font << /F1 5 0 R >>${scan ? ' /XObject << /Im1 6 0 R >>' : ''}`;
  const stream = `${scan ? 'q 600 0 0 800 0 0 cm /Im1 Do Q\n' : ''}${content}`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << ${resources} >> >>`,
    `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ...(scan ? ['<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 1 >>\nstream\n\xff\nendstream'] : []),
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

/** A one-page PDF: a heading at the top left, a total at the bottom right, and 40 lines. */
function samplePdf(): Buffer {
  const lines = Array.from({ length: 40 }, (_, i) => `${50 + i * 10} 300 m ${50 + i * 10} 500 l S`).join('\n');
  return buildPdf(`BT /F1 24 Tf 50 740 Td (Invoice 12345) Tj ET\nBT /F1 12 Tf 420 60 Td (Total due 678.90) Tj ET\n${lines}\n`);
}

/**
 * Six lines of text, "Clause 1 …" at the top to "Clause 6 …" at the bottom,
 * written in the order 4, 1, 5, 2, 6, 3 (or top to bottom with `inOrder`); the
 * last line in two pieces. With `scan`, invisible over a page-sized picture,
 * as a scanner's OCR layer.
 */
function clausesPdf(scan: boolean, inOrder = false): Buffer {
  const mode = scan ? '3 Tr ' : '';
  const line = (n: number) => n === 6
    ? `BT ${mode}/F1 12 Tf 50 200 Td (Clause 6 ends) Tj ET\nBT ${mode}/F1 12 Tf 300 200 Td (the term) Tj ET`
    : `BT ${mode}/F1 12 Tf 50 ${700 - (n - 1) * 100} Td (Clause ${n} text) Tj ET`;
  const order = inOrder ? [1, 2, 3, 4, 5, 6] : [4, 1, 5, 2, 6, 3];
  return buildPdf(`${order.map(line).join('\n')}\n`, scan);
}

/** A PDF of 600×800 pages, one content stream each. */
function pagesPdf(streams: string[]): Buffer {
  const kids = streams.map((_, i) => `${6 + i * 2} 0 R`).join(' ');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${kids}] /Count ${streams.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Producer (test) >>',
    '<< >>',
    ...streams.flatMap((stream, i) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents ${7 + i * 2} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
    ]),
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

/** A 40×20 PNG, left half black, right half white. */
function samplePng(): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(40, 0);
  header.writeUInt32BE(20, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.concat(Array.from({ length: 20 }, () => Buffer.concat([
    Buffer.from([0]),
    Buffer.alloc(20 * 3, 0),
    Buffer.alloc(20 * 3, 255),
  ])));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

describe.skipIf(!hasLibraries)('the probe program on generated files', () => {
  let dir = '';
  const run = <T>(operation: string, options: Record<string, unknown>, file: string): T & { ok: boolean; error?: string; message?: string } => {
    const out = spawnSync(python, ['-c', DOCUMENT_PROBE_SCRIPT, operation, JSON.stringify(options), file], { cwd: dir, encoding: 'utf8', timeout: 30_000 });
    expect(out.status).toBe(0);
    return JSON.parse(out.stdout);
  };

  beforeAll(() => {
    // The first start of a freshly unpacked interpreter and the first load of its libraries are
    // slow: paid here, under the hook's time limit, and a missing library fails with its name.
    const warm = spawnSync(python, ['-c', 'import pypdfium2, PIL'], { encoding: 'utf8' });
    if (warm.status !== 0) throw new Error(`${python} cannot import pypdfium2 and PIL: ${warm.stderr || warm.error?.message}`);
    dir = mkdtempSync(join(tmpdir(), 'probe-'));
    writeFileSync(join(dir, 'two-pages.pdf'), pagesPdf(['BT /F1 12 Tf 50 700 Td (page one) Tj ET\n', 'BT /F1 12 Tf 50 700 Td (page two) Tj ET\n']));
    writeFileSync(join(dir, 'input.pdf'), samplePdf());
    writeFileSync(join(dir, 'input.png'), samplePng());
    writeFileSync(join(dir, 'input.docx'), zipSync({ 'word/media/image1.png': new Uint8Array(samplePng()) }));
    writeFileSync(join(dir, 'ocr.pdf'), clausesPdf(true));
    writeFileSync(join(dir, 'ocr-in-order.pdf'), clausesPdf(true, true));
    writeFileSync(join(dir, 'drawn.pdf'), clausesPdf(false));
    // Page 1 holds 400 lines of 300 letters in 1 pt type (120,000 characters), page 2 a few words.
    const dense = Array.from({ length: 400 }, (_, i) => `BT /F1 1 Tf 40 ${800 - i} Td (${'abc'.repeat(100)}) Tj ET`).join('\n');
    writeFileSync(join(dir, 'dense.pdf'), pagesPdf([`${dense}\n`, 'BT /F1 12 Tf 50 700 Td (page two) Tj ET\n']));
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  describe('pdf-read when the render of one page raises', () => {
    /** The program with its page renderer replaced by one that raises `raised` on its second call. */
    const withFailingRender = (raised: string) => DOCUMENT_PROBE_SCRIPT.replace(
      /\ntry:\n(?= +\{'pdf-read')/,
      `\n_render, _calls = render_page, []\ndef render_page(*a, **k):\n    _calls.append(1)\n    if len(_calls) == 2:\n        raise ${raised}\n    return _render(*a, **k)\ntry:\n`,
    );
    const read = (program: string) => {
      const out = spawnSync(python, ['-c', program, 'pdf-read', JSON.stringify({ pages: [[1, 2]], render: true, side: 300 }), join(dir, 'two-pages.pdf')], { cwd: dir, encoding: 'utf8', timeout: 30_000 });
      expect(out.status).toBe(0);
      return JSON.parse(out.stdout) as PdfReadProbe & { ok: boolean; error?: string; message?: string };
    };

    it('lists the page with pdfium\'s error and still reads and renders the other page', () => {
      const program = withFailingRender("__import__('pypdfium2').PdfiumError('Failed to render page.')");
      expect(program).not.toBe(DOCUMENT_PROBE_SCRIPT);
      const result = read(program);
      expect(result.ok).toBe(true);
      expect(result.list.map((page) => page.text)).toEqual(['page one', 'page two']);
      expect(result.list[0].img?.data.length).toBeGreaterThan(100);
      expect(result.list[0].skip).toBeUndefined();
      expect(result.list[1].img).toBeUndefined();
      expect(result.list[1].skip).toBe('error: Failed to render page.');
    });

    it('fails the whole read for any other exception: a defect of the program is no fact about one page', () => {
      const result = read(withFailingRender("TypeError('unsupported operand')"));
      expect(result).toEqual({ ok: false, error: 'TypeError', message: 'unsupported operand' });
    });
  });

  it('pdf-read: the page facts, its text and a render with rulers', () => {
    const read = run<PdfReadProbe>('pdf-read', { render: true, render_all_at_most: 3, side: 400 }, join(dir, 'input.pdf'));
    expect(read.ok).toBe(true);
    expect(read.pages).toBe(1);
    const [page] = read.list;
    expect(page).toMatchObject({ n: 1, w: 600, h: 800, garbled: false, ocr: false, images: 0, image_share: 0, paths: 40 });
    expect(page.chars).toBeGreaterThanOrEqual(26);
    expect(page.text).toContain('Invoice 12345');
    expect(page.img?.data.startsWith('/9j/')).toBe(true);
    // 300 × 400 page render, plus the rulers' margins.
    expect(page.img?.w).toBe(300 + 44);
    expect(page.img?.h).toBe(400 + 26);
  });

  it('pdf-read: renders nothing for a longer document than asked, and refuses pages outside it', () => {
    const read = run<PdfReadProbe>('pdf-read', { render: true, render_all_at_most: 0, side: 400 }, join(dir, 'input.pdf'));
    expect(read.list[0].img).toBeUndefined();
    const refused = run<PdfReadProbe>('pdf-read', { pages: [[5, 6]] }, join(dir, 'input.pdf'));
    expect(refused).toMatchObject({ ok: false, error: 'ValueError', message: expect.stringContaining('has 1 pages') });
  });

  it('pdf-view: a region enlarged, with the text layer inside it only', () => {
    const view = run<PdfViewProbe>('pdf-view', { region: [0.5, 0.8, 1, 1], side: 600 }, join(dir, 'input.pdf'));
    expect(view.ok).toBe(true);
    expect(view.text).toContain('Total due 678.90');
    expect(view.text).not.toContain('Invoice');
    expect(view.img?.w).toBe(600 + 44);
    expect(view.rulers).toEqual([[0.5, 1], [0.8, 1]]);
  });

  it('pdf-view: turns the page first, then cuts the region off the turned page', () => {
    const turned = run<PdfViewProbe>('pdf-view', { rotate: 90, side: 400 }, join(dir, 'input.pdf'));
    expect(turned.rulers).toEqual([[0, 1], [0, 1]]);
    expect(turned.img?.w).toBe(400 + 44);
    expect(turned.img?.h).toBe(300 + 26);
    // Turned a quarter clockwise, the total at the original bottom right sits at the bottom left.
    const corner = run<PdfViewProbe>('pdf-view', { rotate: 90, region: [0, 0.5, 0.3, 1], side: 400 }, join(dir, 'input.pdf'));
    expect(corner.text).toContain('Total due 678.90');
    expect(corner.text).not.toContain('Invoice');
    expect(corner.rulers).toEqual([[0, 0.3], [0.5, 1]]);
    const upsideDown = run<PdfViewProbe>('pdf-view', { rotate: 180, region: [0, 0, 0.5, 0.2], side: 400 }, join(dir, 'input.pdf'));
    expect(upsideDown.text).toContain('Total due 678.90');
    // Turned a quarter counter-clockwise, the heading at the original top left sits at the bottom left.
    const counter = run<PdfViewProbe>('pdf-view', { rotate: 270, region: [0, 0.5, 0.3, 1], side: 400 }, join(dir, 'input.pdf'));
    expect(counter.text).toContain('Invoice 12345');
  });

  it('pdf-read: gives an OCR layer written in no order as lines sorted by their place on the page', () => {
    const [page] = run<PdfReadProbe>('pdf-read', {}, join(dir, 'ocr.pdf')).list;
    expect(page.ocr).toBe(true);
    expect(page.text).toBe('Clause 1 text\nClause 2 text\nClause 3 text\nClause 4 text\nClause 5 text\nClause 6 ends the term');
  });

  it('pdf-read: keeps the order of an OCR layer written top to bottom, and of any text that is not OCR', () => {
    const inOrder = run<PdfReadProbe>('pdf-read', {}, join(dir, 'ocr-in-order.pdf')).list[0];
    expect(inOrder.ocr).toBe(true);
    expect(inOrder.text?.indexOf('Clause 1')).toBeLessThan(inOrder.text?.indexOf('Clause 2') ?? -1);
    const drawn = run<PdfReadProbe>('pdf-read', {}, join(dir, 'drawn.pdf')).list[0];
    expect(drawn.ocr).toBe(false);
    // Text a program drew where it wanted keeps the order it was drawn in.
    expect(drawn.text?.indexOf('Clause 4')).toBeLessThan(drawn.text?.indexOf('Clause 1') ?? -1);
  });

  it('pdf-view: the sorted OCR lines inside the region only, on a turned page too', () => {
    const view = run<PdfViewProbe>('pdf-view', { region: [0, 0.3, 1, 0.65], render: false }, join(dir, 'ocr.pdf'));
    expect(view.text).toBe('Clause 3 text\nClause 4 text\nClause 5 text');
    // Turned a quarter clockwise, the page's lower half lies on the left.
    const turned = run<PdfViewProbe>('pdf-view', { rotate: 90, region: [0, 0, 0.45, 1], render: false }, join(dir, 'ocr.pdf'));
    expect(turned.text).toBe('Clause 5 text\nClause 6 ends the term');
  });

  it('image-view and office-image: crop, enlarge and turn a picture', () => {
    const view = run<RasterViewProbe>('image-view', { region: [0.5, 0, 1, 1], side: 80 }, join(dir, 'input.png'));
    expect(view).toMatchObject({ ok: true, format: 'PNG', size: [40, 20], region: [0.5, 0, 1, 1] });
    expect(view.img?.w).toBe(80 + 44);
    const office = run<OfficeImageProbe>('office-image', { parts: ['word/media/image1.png', 'word/media/missing.png'], rotate: 90, side: 40 }, join(dir, 'input.docx'));
    const [first, second] = office.views;
    expect((first as ImageViewProbe).size).toEqual([40, 20]);
    expect((first as ImageViewProbe).img?.h).toBe(40 + 26);
    expect(second).toEqual({ error: expect.stringMatching(/^KeyError/) });
  });

  describe('office-image when something goes wrong', () => {
    const rels = '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + [1, 2].map((n) => `<Relationship Id="rId${n}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image${n}.png"/>`).join('')
      + '</Relationships>';
    const body = '<w:document><w:body><w:p><w:r><w:t>Body text</w:t></w:r><w:r><w:drawing><a:blip r:embed="rId1"/></w:drawing></w:r>'
      + '<w:r><w:drawing><a:blip r:embed="rId2"/></w:drawing></w:r></w:p></w:body></w:document>';
    /** A Word file with two pictures in its text; the second is a real picture or bytes that are none. */
    const writeDocx = (name: string, second: Uint8Array) => {
      const text = (value: string) => new TextEncoder().encode(value);
      writeFileSync(join(dir, name), zipSync({
        'word/document.xml': text(body), 'word/_rels/document.xml.rels': text(rels),
        'word/media/image1.png': new Uint8Array(samplePng()), 'word/media/image2.png': second,
      }));
      return join(dir, name);
    };
    /** read_file's Office read on the real program; `program` replaces the program for a planted defect. */
    const readWith = (file: string, program?: string) => {
      const runProcessor = async (path: string, _python: string, args: readonly (string | null)[]) => {
        const out = spawnSync(python, args.map((arg, i) => (i === 1 && program ? program : arg ?? path)), { cwd: dir, encoding: 'utf8', timeout: 30_000 });
        return { code: out.status ?? 1, stdout: out.stdout, stderr: out.stderr };
      };
      const bytes = new Uint8Array(readFileSync(file));
      const files = { readFile: async () => bytes, stat: async () => ({ size: bytes.length, isFile: true, isDirectory: false }), runProcessor } as unknown as ToolFileAccess;
      return readOffice(file, { pages: null, region: null, rotate: 0, imageIndex: null, textOffset: 0 }, { files } as ToolExecutionContext);
    };
    const manifestOf = (outcome: Awaited<ReturnType<typeof readOffice>>) => {
      if (outcome.kind !== 'done' || typeof outcome.result === 'string') throw new Error('expected text and pictures');
      return { text: (outcome.result[0] as { text: string }).text, images: outcome.result.filter((block) => block.type === 'image').length };
    };

    it('keeps the text and the other picture, and names the picture whose data is no picture', async () => {
      const read = manifestOf(await readWith(writeDocx('one-bad.docx', new TextEncoder().encode('not a picture at all'))));
      expect(read.text).toContain('Body text');
      expect(read.text).toContain('Attached below, in this order: Image 1.');
      expect(read.text).toMatch(/Could not be attached: Image 2: UnidentifiedImageError: /);
      expect(read.images).toBe(1);
    });

    it('fails the read for a defect of the renderer past a picture\'s opening, where the same file reads with the program as it is', async () => {
      const file = writeDocx('two-good.docx', new Uint8Array(samplePng()));
      expect(manifestOf(await readWith(file))).toMatchObject({ images: 2, text: expect.stringContaining('Attached below, in this order: Image 1, Image 2.') });
      const program = DOCUMENT_PROBE_SCRIPT.replace(/\ntry:\n(?= +\{'pdf-read')/, "\ndef rulers(*a):\n    raise OSError('planted in the renderer, past the opening')\ntry:\n");
      expect(program).not.toBe(DOCUMENT_PROBE_SCRIPT);
      await expect(readWith(file, program)).rejects.toThrow('The document reader (the bundled Python) failed (OSError: planted in the renderer, past the opening)');
    });

    it.each([
      ['an option of the wrong type for one picture', { parts: ['word/media/image1.png'], side: 'wide' }],
      ['options of the wrong type for the whole run', { parts: 'x', side: 1, render_seconds: 'a' }],
    ])('answers with the exception itself, not with a picture that could not be attached: %s', (_case, options) => {
      expect(run<OfficeImageProbe>('office-image', options, join(dir, 'input.docx'))).toMatchObject({ ok: false, error: 'TypeError' });
    });
  });

  describe('image-view when something goes wrong', () => {
    /** read_file's picture view on the real program; `program` replaces the program for a planted defect. */
    const viewWith = (file: string, program?: string) => {
      const runProcessor = async (path: string, _python: string, args: readonly (string | null)[]) => {
        const argv = args.map((arg, i) => (i === 1 && program ? program : arg ?? path));
        const out = spawnSync(python, argv, { cwd: dir, encoding: 'utf8', timeout: 30_000 });
        return { code: out.status ?? 1, stdout: out.stdout, stderr: out.stderr };
      };
      const files = { stat: async () => ({ size: 100 }), runProcessor } as unknown as ToolFileAccess;
      return readImageView(file, { rotate: 90 } as DocumentReadParams, { files } as ToolExecutionContext);
    };

    it('says the picture could not be opened for a PNG cut off after its header, and for a file that is no picture', async () => {
      writeFileSync(join(dir, 'cut.png'), samplePng().subarray(0, 60));
      writeFileSync(join(dir, 'text.png'), 'not a picture at all');
      expect(await viewWith(join(dir, 'cut.png'))).toEqual({ kind: 'done', result: expect.stringMatching(/^Error: The picture could not be opened \((OSError|SyntaxError|EOFError|ValueError)\b.*\)\.$/s) });
      expect(await viewWith(join(dir, 'text.png'))).toEqual({ kind: 'done', result: expect.stringMatching(/^Error: The picture could not be opened \(UnidentifiedImageError: .*\)\.$/s) });
    });

    it('reports a defect in the viewer\'s own arithmetic as the exception it is, not as a picture that could not be opened', () => {
      // A valid picture and an option of the wrong type: the division by `side` raises TypeError.
      const answer = run<RasterViewProbe>('image-view', { side: 'wide' }, join(dir, 'input.png'));
      expect(answer).toMatchObject({ ok: false, error: 'TypeError' });
    });

    it('throws for a defect past the opening of a valid picture, through read_file\'s picture view', async () => {
      const program = DOCUMENT_PROBE_SCRIPT.replace(/\ntry:\n(?= +\{'pdf-read')/, "\ndef rulers(*a):\n    raise OSError('planted in the viewer, past the opening')\ntry:\n");
      expect(program).not.toBe(DOCUMENT_PROBE_SCRIPT);
      await expect(viewWith(join(dir, 'input.png'), program))
        .rejects.toThrow('The document reader (the bundled Python) failed (OSError: planted in the viewer, past the opening)');
      // The same picture with the program as it is: a view.
      expect(await viewWith(join(dir, 'input.png'))).toMatchObject({ kind: 'done', result: expect.arrayContaining([expect.objectContaining({ type: 'image' })]) });
    });
  });

  it('image-view: a file that is no picture gets Pillow\'s own answer', () => {
    writeFileSync(join(dir, 'text.png'), 'not a picture at all');
    expect(run<RasterViewProbe>('image-view', {}, join(dir, 'text.png'))).toMatchObject({ ok: false, error: 'Unopenable', message: expect.stringMatching(/^UnidentifiedImageError: /) });
  });

  it('image-view: the size of a JPEG is the file\'s own, upright, also when it is decoded at a fraction of it', () => {
    // 400×300; turned.jpg is stored the same way with EXIF orientation 6 (shown turned a quarter clockwise).
    const made = spawnSync(python, ['-c', [
      'import sys', 'from PIL import Image', "im = Image.new('RGB', (400, 300), 'white')",
      "im.save(sys.argv[1] + '/photo.jpg')", 'exif = Image.Exif()', 'exif[0x0112] = 6',
      "im.save(sys.argv[1] + '/turned.jpg', exif=exif.tobytes())",
    ].join('\n'), dir], { encoding: 'utf8' });
    expect(made.status).toBe(0);
    // side 80: Pillow decodes the whole picture at half size (200×150).
    expect(run<RasterViewProbe>('image-view', { side: 80 }, join(dir, 'photo.jpg')).size).toEqual([400, 300]);
    expect(run<RasterViewProbe>('image-view', { side: 80 }, join(dir, 'turned.jpg')).size).toEqual([300, 400]);
    expect(run<RasterViewProbe>('image-view', { region: [0, 0, 0.25, 0.25], side: 80 }, join(dir, 'turned.jpg')).size).toEqual([300, 400]);
  });

  it('image-view: opens a multi-picture MPO photo, which Pillow reads with its JPEG opener', () => {
    const made = spawnSync(python, ['-c', [
      'import sys', 'from PIL import Image', "im = Image.new('RGB', (64, 48), 'white')",
      "im.save(sys.argv[1] + '/pair.mpo', save_all=True, append_images=[Image.new('RGB', (64, 48), 'black')])",
    ].join('\n'), dir], { encoding: 'utf8' });
    expect(made.status).toBe(0);
    expect(run<RasterViewProbe>('image-view', { side: 64 }, join(dir, 'pair.mpo'))).toMatchObject({ ok: true, format: 'MPO', size: [64, 48] });
  });

  it('pdf-read: a page longer than the text budget is continued inside that page, and later pages stay reachable', () => {
    const file = join(dir, 'dense.pdf');
    const whole = run<PdfReadProbe>('pdf-read', { text_chars: 10_000_000, text_bytes: 10_000_000 }, file);
    const full = whole.list[0].text!;
    expect(full.replace(/\s/g, '').length).toBe(120_000);
    const options = { text_chars: 100_000, text_bytes: 10_000_000 };
    const first = run<PdfReadProbe>('pdf-read', options, file);
    expect(first.text_cut_at).toBe(1);
    expect(first.text_cut_from).toBe(100_000);
    expect(first.list[0].text).toBe(full.slice(0, 100_000));
    // The continuation starts where the last chunk ended, not at the page's start.
    const second = run<PdfReadProbe>('pdf-read', { ...options, pages: [[1, null]], text_from: first.text_cut_from }, file);
    expect(second.list[0].text).toBe(full.slice(100_000));
    expect(first.list[0].text! + second.list[0].text!).toBe(full);
    // Nothing is left of page 1 and the budget has room, so page 2 follows in the same read.
    expect(second.text_cut_at).toBeNull();
    expect(second.list.map((p) => p.n)).toEqual([1, 2]);
    expect(second.list[1].text).toContain('page two');
  });

  it('pdf-read: a continuation that is cut again names the next position, again within the same page', () => {
    const file = join(dir, 'dense.pdf');
    const options = { text_chars: 50_000, text_bytes: 10_000_000 };
    const first = run<PdfReadProbe>('pdf-read', options, file);
    const second = run<PdfReadProbe>('pdf-read', { ...options, pages: [[1, null]], text_from: first.text_cut_from }, file);
    expect(first.text_cut_from).toBe(50_000);
    expect(second.text_cut_at).toBe(1);
    expect(second.text_cut_from).toBe(100_000);
    const third = run<PdfReadProbe>('pdf-read', { ...options, pages: [[1, null]], text_from: second.text_cut_from }, file);
    expect(third.text_cut_at).toBeNull();
    expect(third.list.map((p) => p.n)).toEqual([1, 2]);
  });

  it('pdf-view: a region holding more text than the limit says that its text was cut, and a smaller region does not', () => {
    const file = join(dir, 'dense.pdf');
    const whole = run<PdfViewProbe>('pdf-view', { page: 1, region: [0, 0, 1, 1], render: false }, file);
    expect(whole.text.length).toBe(20_000);
    expect(whole.text_cut).toBe(true);
    expect(whole.text_chars).toBeGreaterThan(120_000);
    const top = run<PdfViewProbe>('pdf-view', { page: 1, region: [0, 0, 1, 0.04], render: false }, file);
    expect(top.text_cut).toBe(false);
    expect(top.text_chars).toBe(top.text.length);
    expect(top.text.startsWith('abcabc')).toBe(true);
    // The limit is the caller's to set.
    expect(run<PdfViewProbe>('pdf-view', { page: 1, region: [0, 0, 1, 0.04], render: false, text_chars: 1000 }, file)).toMatchObject({ text_cut: true });
  });
});
