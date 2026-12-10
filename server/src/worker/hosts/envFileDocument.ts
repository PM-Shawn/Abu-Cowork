import { once } from 'node:events';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { unzipSync, strFromU8 } from 'fflate';
import { DOMParser } from 'linkedom';
import { Parser } from 'tar';

const MAX_DOCUMENT = 64 * 1024 * 1024;
const MAX_OUTPUT = 8 * 1024 * 1024;

/** Process only the snapshot returned by env.file; target selects its document format. */
export async function extractEnvDocument(target: string, bytes: Uint8Array): Promise<string> {
  const extension = path.posix.extname(target).toLowerCase();
  const lines: string[] = [];
  let length = 0;
  function append(value: string) {
    length += Buffer.byteLength(value) + 1;
    if (length > MAX_OUTPUT || lines.length >= 100_000) throw new Error('Document output exceeds the limit');
    lines.push(value);
  }
  if (extension === '.zip' || extension === '.pptx') {
    let size = 0;
    const slides = unzipSync(bytes, { filter: entry => {
      if (extension === '.zip') { append(`${entry.name} ${entry.originalSize}`); return false; }
      if (!/^ppt\/slides\/slide\d+\.xml$/u.test(entry.name)) return false;
      size += entry.originalSize;
      if (size > MAX_DOCUMENT) throw new Error('Presentation exceeds the extraction limit');
      return true;
    } });
    for (const name of Object.keys(slides).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))) {
      append(`=== Slide ${name.match(/slide(\d+)\.xml$/u)![1]} ===`);
      const doc = new DOMParser().parseFromString(strFromU8(slides[name]), 'text/xml');
      for (const element of doc.getElementsByTagName('a:t')) append(element.textContent ?? '');
    }
  } else if (extension === '.tar' || extension === '.tgz' || target.toLowerCase().endsWith('.tar.gz')) {
    const tar = extension === '.tar' ? Buffer.from(bytes) : gunzipSync(bytes, { maxOutputLength: MAX_DOCUMENT });
    const parser = new Parser({ strict: true, onReadEntry(entry) { append(`${entry.path} ${entry.size}`); entry.resume(); } });
    const ended = once(parser, 'end');
    parser.end(tar);
    await ended;
  } else if (extension === '.gz') {
    const data = gunzipSync(bytes, { maxOutputLength: MAX_DOCUMENT });
    append(`gzip compressed data, uncompressed size ${data.byteLength} bytes`);
  } else if (extension === '.pdf') {
    if (!globalThis.DOMMatrix) {
      const { DOMMatrix } = await import('geometry-interfaces/dist/DOMMatrix.js');
      Object.defineProperty(globalThis, 'DOMMatrix', { value: DOMMatrix, configurable: true, writable: true });
    }
    await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const task = getDocument({ data: Uint8Array.from(bytes), useSystemFonts: false, disableFontFace: true,
      isEvalSupported: false, useWorkerFetch: false, isOffscreenCanvasSupported: false });
    try {
      const doc = await task.promise;
      for (let pageNumber = 1; pageNumber <= doc.numPages; ++pageNumber) {
        const page = await doc.getPage(pageNumber);
        const text = await page.getTextContent();
        append(text.items.flatMap(item => 'str' in item ? [item.str] : []).join(' '));
        page.cleanup();
      }
    } finally { await task.destroy(); }
  } else {
    throw new Error(`Unsupported document format: ${extension}`);
  }
  return lines.join('\n');
}
