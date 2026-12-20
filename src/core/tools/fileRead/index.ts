import type { ToolDefinition, ToolParameter, ToolResult } from '@/types';
import { getI18n } from '@/i18n';
import { DEVICE_READ_MAX_BYTES, withDeviceReadAccess, type ReadFileContext } from '@/core/tools/fileOperationHost';
import { isToolResultError } from '@/core/agent/toolResultErrors';
import { recordFileVersion } from '@/core/tools/fileReadRecords';
import { sha256Hex } from '@/core/session/turnUndoRecord';
import { exists, readFile as readBinFile, stat } from '../fsBridge';
import { getFileExtension } from '../helpers/toolHelpers';
import { readImageView } from './imageView';
import { readOffice } from './officeRead';
import { readPdf, type DocumentReadOutcome } from './pdfRead';
import { asksForView, parseDocumentReadParams } from './readParams';

/**
 * read_file's reading of documents and of parts of pictures.
 *
 * `withDocumentReading` wraps the existing read_file definition: PDFs, Word,
 * Excel and PowerPoint files, and region or rotated views of raster pictures,
 * are read here; every other read (a plain picture read included) stays
 * read_file's own code. PDFs and views are read by the document reader (a
 * program on the bundled Python) and by nothing else, and so are the pictures
 * of an Office file. A reader that cannot run is the read's error: a package
 * without its Python or its libraries is broken, and a second, weaker reader
 * would hide that.
 */

const RASTER_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);
const OFFICE_EXTENSIONS = new Set(['.docx', '.xlsx', '.pptx']);
const DOCUMENT_PARAMETERS = ['pages', 'text_offset', 'region', 'rotate', 'image_index'] as const;

/** The document parameters a read_file call carries. */
export function documentParametersOf(input: Record<string, unknown>): string[] {
  return DOCUMENT_PARAMETERS.filter((name) => given(input[name]));
}

type FileKind = 'pdf' | 'office' | 'image';

function fileKind(path: string): FileKind | null {
  const ext = getFileExtension(path);
  if (ext === '.pdf') return 'pdf';
  if (OFFICE_EXTENSIONS.has(ext)) return 'office';
  if (RASTER_EXTENSIONS.has(ext)) return 'image';
  return null;
}

const given = (value: unknown) => value !== undefined && value !== null && value !== '';

export const READ_FILE_DESCRIPTION = 'Read a file. Text files: the content (offset and limit page through large files). '
  + 'PDF: a short manifest first (which pages have an exact, OCR or garbled text layer, which hold pictures or drawings, which page images are attached), then the text of each page; '
  + 'pass pages (e.g. "18" or "3-5") for those pages\' text with page images, and add region (with one page) or rotate to zoom into or turn part of a page. '
  + 'Word, Excel, PowerPoint: a manifest of the pictures (numbered [Image N]), charts and embedded objects, then the text; pass image_index to see one picture, with region or rotate to zoom into or turn it. '
  + 'Images (png/jpg/gif/webp/bmp): the picture; region or rotate show part of it enlarged or turned. Archives: the list of entries. '
  + 'Read the manifest before answering: it says what you have not been shown. Answer from the text where it reads clearly; look at the image where the text is missing or garbled, or where the answer lies in handwriting, signatures, stamps, marks, drawings or pictures, and zoom in rather than guess.';

export const DOCUMENT_READ_PROPERTIES: Record<string, ToolParameter> = {
  pages: {
    type: 'string',
    description: 'PDF only: the pages to read with their page images, e.g. "18", "3-5" or "2,7" (up to 4 page images per call). With region or rotate: one page.',
  },
  text_offset: {
    type: 'number',
    description: 'PDF only: characters of the first page\'s text to skip. Use it, with pages, to read on when a read said its text stopped partway through a page.',
  },
  region: {
    type: 'object',
    description: 'Zoom: the part of a PDF page (with pages) or of a picture (an image file, or with image_index) to show enlarged, in fractions 0–1 from its top-left corner as shown, read off the rulers of the image you saw (with rotate, of the turned image); e.g. {"x0":0.5,"y0":0.6,"x1":1,"y1":1} is the lower right. For a PDF page the text layer inside the region comes too.',
    properties: {
      x0: { type: 'number', description: 'Left edge (0–1)' },
      y0: { type: 'number', description: 'Top edge (0–1)' },
      x1: { type: 'number', description: 'Right edge (0–1)' },
      y1: { type: 'number', description: 'Bottom edge (0–1)' },
    },
  },
  rotate: {
    type: 'number',
    description: 'Degrees to turn the PDF page or picture clockwise before showing it, to set sideways or upside-down content upright: 270 when the content lies turned a quarter clockwise (the tops of its letters face right), 90 when turned a quarter counter-clockwise (tops face left), 180 when upside down. region, if given, is on the turned image.',
  },
  image_index: {
    type: 'number',
    description: 'Word/Excel/PowerPoint only: the picture to show, by the number read_file lists as [Image N].',
  },
};

/** What the wrapper does with one call. */
type Handling =
  | { kind: 'upstream' }
  | { kind: 'done'; result: ToolResult };

const VIEW_APPLIES_TO = 'region and rotate work on PDF pages, raster pictures (png, jpg, gif, webp, bmp) and pictures inside Word, Excel or PowerPoint files';

async function versionOf(path: string, context?: ReadFileContext): Promise<string> {
  return sha256Hex(new Uint8Array(await (context?.files ? context.files.readFile(path) : readBinFile(path))));
}

async function handle(input: Record<string, unknown>, context?: ReadFileContext): Promise<Handling> {
  const filePath = typeof input.path === 'string' ? input.path : '';
  const kind = fileKind(filePath);
  if (!kind) {
    const asked = documentParametersOf(input);
    if (!asked.length) return { kind: 'upstream' };
    return { kind: 'done', result: `Error: ${asked.join(', ')} ${asked.length === 1 ? 'does' : 'do'} not apply to this file. pages and text_offset are for PDFs, image_index for Word, Excel and PowerPoint files; ${VIEW_APPLIES_TO}.` };
  }
  const params = parseDocumentReadParams(input);
  if ('error' in params) return { kind: 'done', result: `Error: ${params.error}` };
  if (kind === 'image') {
    if (params.pages || params.imageIndex !== null) {
      return { kind: 'done', result: 'Error: pages and image_index do not apply to a picture file; use region and rotate to look at part of it.' };
    }
    if (params.textOffset) {
      return { kind: 'done', result: 'Error: text_offset does not apply to a picture file; it reads on in the text of a PDF page.' };
    }
    // A model that cannot see gets read_file's own note; a plain read is read_file's own code.
    if (context?.supportsVision === false || !asksForView(params)) return { kind: 'upstream' };
  }
  // A missing file is reported and recorded by read_file's own code.
  if (!(await (context?.files ? context.files.exists(filePath) : exists(filePath)))) return { kind: 'upstream' };
  if (context?.remoteDeviceRead && (await (context.files ? context.files.stat(filePath) : stat(filePath))).size > DEVICE_READ_MAX_BYTES) {
    return { kind: 'done', result: `Error: ${getI18n().cloudRun.deviceFileTooLarge}` };
  }

  const versionBefore = await versionOf(filePath, context);
  const outcome: DocumentReadOutcome = kind === 'pdf'
    ? await readPdf(filePath, params, context)
    : kind === 'office'
      ? await readOffice(filePath, params, context)
      : await readImageView(filePath, params, context);
  if (outcome.kind === 'aborted') {
    return { kind: 'done', result: kind === 'pdf' ? 'Error reading file: PDF extraction was aborted.' : 'Error reading file: the read was aborted.' };
  }
  const result = outcome.result;
  if (typeof result === 'string' && isToolResultError(result)) return { kind: 'done', result };
  if (kind !== 'image') context?.reportMetadata?.({ fileReadOutcome: { kind: 'document' } });
  // A read that showed the model any of the file records the file's version,
  // unless the file changed while it was read (fileReadRecords.ts).
  const versionAfter = await versionOf(filePath, context);
  if (versionAfter === versionBefore) await recordFileVersion(filePath, versionAfter, context);
  return { kind: 'done', result };
}

/** read_file's own definition, able to read with the file access of a device read. */
export type BaseReadFileTool = Omit<ToolDefinition, 'execute'> & {
  execute(input: Record<string, unknown>, context?: ReadFileContext): Promise<ToolResult>;
};

/** read_file with documents and picture views read by this module. */
export function withDocumentReading(base: BaseReadFileTool): ToolDefinition {
  async function read(input: Record<string, unknown>, context?: ReadFileContext): Promise<ToolResult> {
    let handling: Handling;
    try {
      handling = await handle(input, context);
    } catch (err) {
      // The tool's boundary: any error of the read, a reader that could not run among them,
      // becomes the tool's error text with the error's own message, as in read_file's own code.
      return `Error reading file: ${err instanceof Error ? err.message : String(err)}`;
    }
    return handling.kind === 'done' ? handling.result : base.execute(input, context);
  }
  return {
    ...base,
    description: READ_FILE_DESCRIPTION,
    inputSchema: {
      ...base.inputSchema,
      properties: { ...base.inputSchema.properties, ...DOCUMENT_READ_PROPERTIES },
    },
    // A read the cloud asked for holds one native reference to the file, so the path check, the
    // size limit and every reader, the document reader among them, see the same file.
    execute: (input, context) => context?.remoteDeviceRead && !context.files
      ? withDeviceReadAccess(input.path as string, context.abortSignal, files => read(input, { ...context, files }))
      : read(input, context),
  };
}

/** A call that asks for part of a picture or a turned one; `rotate: 0` turns nothing. */
function asksForPictureView(input: Record<string, unknown>): boolean {
  return given(input.region) || (given(input.rotate) && Number(input.rotate) % 360 !== 0);
}

/**
 * Whether a read_file call must run in the shell rather than in the sidecar:
 * a PDF read and a view of part of a picture (the document reader is a
 * program, and the sidecar cannot start one). An Office read runs
 * in the sidecar, so its unzipping and its spreadsheet parsing stay off the
 * interface thread; only its picture renders go to the host, as the one
 * command the shell runs for the sidecar (`isDocumentProbeCommand`).
 */
export function readFileNeedsHostProcess(path: string, input: Record<string, unknown>): boolean {
  const kind = fileKind(path);
  if (kind === 'pdf') return true;
  return kind === 'image' && asksForPictureView(input);
}

/**
 * Whether the images of a read_file result are how the model looked at a
 * document (page renders, embedded pictures, zoomed parts) rather than a picture to show in the
 * reply.
 */
export function readFileImagesAreViews(input: Record<string, unknown> | undefined): boolean {
  if (!input) return false;
  const path = typeof input.path === 'string' ? input.path : '';
  const kind = fileKind(path);
  return kind === 'pdf' || kind === 'office' || asksForPictureView(input);
}
