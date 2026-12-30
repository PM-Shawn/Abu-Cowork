import { format, getI18n } from '@/i18n';
import { VOLCENGINE_IMAGE_BASE_URL } from './endpointHints';
import type { ImageGenFailure, ImageServiceHint } from './generate';

function describeHint(hint: ImageServiceHint, model: string): string {
  const tm = getI18n().toolResult.media;
  const hints: Record<ImageServiceHint, string> = {
    chatEndpoint: format(tm.hintVolcChatEndpoint, { url: VOLCENGINE_IMAGE_BASE_URL }),
    limit: tm.hintVolcLimit,
    limitModel: tm.hintVolcLimitModel,
    limitEndpoint: tm.hintVolcLimitEndpoint,
    notOpen: format(tm.hintVolcModelNotOpen, { model }),
    overdue: tm.hintVolcOverdue,
    sensitive: tm.hintVolcSensitive,
    badKey: tm.hintVolcBadKey,
    checkBackend: tm.hintCheckImageBackend,
  };
  return hints[hint];
}

/** The tool result of a call that made no picture, in the reader's language. */
export function describeImageFailure(failure: ImageGenFailure): string {
  const tm = getI18n().toolResult.media;
  switch (failure.kind) {
    case 'noBackend': return tm.errNoImageBackend;
    case 'referencesUnsupported': return format(tm.errRefNotSupported, { vendor: failure.vendor });
    case 'tooManyReferences': return format(tm.errTooManyRefs, { max: failure.max, count: failure.count });
    case 'referenceUnreadable': return format(tm.errRefRead, { path: failure.path, error: failure.error });
    case 'referenceTooLarge': return format(tm.errRefTooLarge, { path: failure.path, sizeMb: failure.sizeMb, maxMb: failure.maxMb });
    case 'referenceType': return format(tm.errRefUnsupportedType, { path: failure.path });
    case 'refused': return `Error generating image: ${failure.status} ${failure.text}${failure.hint ? `\n${describeHint(failure.hint, failure.model)}` : ''}`;
    case 'download': return `Error downloading image: ${failure.status}`;
    case 'noImageData': return tm.errNoImageData;
  }
}

/**
 * The tool result of a saved picture. The preview card reads the path from the first line, so
 * everything else comes after it. The result is text only: the card draws the saved file, and
 * an image block would put the whole picture into the model's context.
 */
export function describeSavedImage(saved: { path: string; revisedPrompt?: string; references: number }): string {
  const tm = getI18n().toolResult.media;
  return format(tm.imageSaved, { path: saved.path })
    + (saved.revisedPrompt ? format(tm.revisedPrompt, { prompt: saved.revisedPrompt }) : '')
    + (saved.references > 0 ? format(tm.refsUsed, { count: saved.references }) : '');
}
