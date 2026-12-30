import { PageChangedDuringObservation } from './nodeBrowserWorld';

/** Where the focus of one document is, as `focusTarget` of its world reads it. */
export type FocusTarget = { node: number } | { frame: string | undefined } | null;

/** The frame list names such a document `not-a-web-page`. */
export const KEY_FOCUS_NOT_WEB = 'The keyboard focus is in an embedded document that is not a web page; the key was not pressed.';
export const KEY_FOCUS_UNKNOWN = 'The page changed while its keyboard focus was read; the key was not pressed. '
  + 'Take a fresh snapshot before acting.';

/** How many focused frames deep the focus is followed. */
const FRAME_DEPTH_LIMIT = 8;

/**
 * The document that receives a key pressed on the page: from the top document down, each document whose focus is on
 * a frame element passes it on to that frame, until a document whose focus is on an element. A frame with no web
 * origin is never read, and refuses the key. A page that changes while it is read is read once more after `refresh`
 * observed its frames again; a page that still cannot be read refuses the key.
 */
export async function keyTarget<R extends { origin: string | null }>(top: () => R, read: (record: R) => Promise<FocusTarget>,
  frameOf: (nativeFrameId: string) => R | undefined, refresh: () => Promise<void>): Promise<R | { refused: string }> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const [refreshed] = await Promise.allSettled([refresh()]);
    if (refreshed.status === 'rejected') {
      if (refreshed.reason instanceof PageChangedDuringObservation) continue;
      throw refreshed.reason;
    }
    const found = await walk(top(), read, frameOf);
    if (found !== 'changed') return found;
  }
  return { refused: KEY_FOCUS_UNKNOWN };
}

async function walk<R extends { origin: string | null }>(record: R, read: (record: R) => Promise<FocusTarget>,
  frameOf: (nativeFrameId: string) => R | undefined): Promise<R | { refused: string } | 'changed'> {
  for (let depth = 0; depth <= FRAME_DEPTH_LIMIT; depth++) {
    const [target] = await Promise.allSettled([read(record)]);
    if (target.status === 'rejected') {
      if (target.reason instanceof PageChangedDuringObservation) return 'changed';
      throw target.reason;
    }
    // A document the focus was followed into that holds none now: the focus moved while it was read.
    if (target.value === null) return 'changed';
    if ('node' in target.value) return record;
    const next = target.value.frame === undefined ? undefined : frameOf(target.value.frame);
    if (!next) return 'changed';
    if (!next.origin) return { refused: KEY_FOCUS_NOT_WEB };
    record = next;
  }
  return { refused: KEY_FOCUS_UNKNOWN };
}
