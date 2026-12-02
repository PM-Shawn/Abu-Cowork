import type { ToolExecutionContext } from '@/types';
import { getBaseName } from '@/utils/pathUtils';
import { format, getI18n } from '@/i18n';
import { PICTURE_UNOPENABLE, readerDefect, runDocumentProbe, tooLargeError, type RasterViewProbe } from './documentProbe';
import type { DocumentReadOutcome } from './pdfRead';
import { describeView, enlargedNote, viewRulerNote, type DocumentReadParams } from './readParams';
import { pictureCaption } from './imageCaption';
import { labeledImage, withImages } from './resultImages';

/** Long side of a picture view, before its rulers. */
const VIEW_SIDE = 1600;

/**
 * Part of a raster picture, cropped from the original at full resolution and
 * enlarged up to the view size, or the picture turned. A plain read of a
 * picture stays read_file's own path.
 */
export async function readImageView(
  filePath: string,
  params: DocumentReadParams,
  context?: ToolExecutionContext,
): Promise<DocumentReadOutcome> {
  const outcome = await runDocumentProbe<RasterViewProbe>(filePath, 'image-view', {
    region: params.region, rotate: params.rotate, side: VIEW_SIDE,
  }, context);
  switch (outcome.status) {
    case 'aborted':
      return { kind: 'aborted' };
    case 'limit':
      // The time limit or the output limit stopped the viewer: a smaller region is less work and less output.
      return { kind: 'done', result: `Error: The picture viewer was stopped before it finished (${outcome.detail}). Try a smaller region.` };
    case 'failed':
      // The program names the one failure that is the file's: Pillow could not open or decode it.
      // Any other exception is a defect of the viewer and is the read's error.
      if (outcome.error !== PICTURE_UNOPENABLE) throw readerDefect(outcome);
      return { kind: 'done', result: format(getI18n().toolResult.fileRead.pictureUnopenable, { detail: outcome.message }) };
    case 'tooLarge':
      return { kind: 'done', result: tooLargeError(getBaseName(filePath), outcome.bytes, outcome.limit) };
  }
  const view = outcome.value;
  if (!view.img) return { kind: 'done', result: 'Error: The view came out too large to return; ask for a smaller region.' };
  const name = getBaseName(filePath);
  const where = describeView(view.region, view.rotate, 'whole picture');
  const enlarged = enlargedNote(view.zoom, 'picture');
  const caption = pictureCaption({
    fileName: name,
    original: { w: view.size[0], h: view.size[1] },
    shown: { w: view.img.w, h: view.img.h },
    where,
  });
  return {
    kind: 'done',
    result: withImages(`${viewRulerNote('picture')}${enlarged ? `\n${enlarged}` : ''}`, labeledImage(caption, view.img)),
  };
}
