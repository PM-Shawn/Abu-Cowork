import { expect, it, vi } from 'vitest';
import { RuntimeCapabilityFailure } from '@/core/tools/runtimeCapabilityFailure';
import { KEY_FOCUS_NOT_WEB, KEY_FOCUS_UNKNOWN, keyTarget, type FocusTarget } from './browserKeyFocus';
import { PageChangedDuringObservation } from './nodeBrowserWorld';

interface Doc { name: string; origin: string | null }
const top: Doc = { name: 'top', origin: 'https://shop.example' };
const child: Doc = { name: 'child', origin: 'https://pay.example' };
const sandboxed: Doc = { name: 'sandboxed', origin: null };
const frames: Record<string, Doc> = { CHILD: child, SANDBOXED: sandboxed };

/** The answers each document gives, one per read, in order. */
function reads(answers: Record<string, (FocusTarget | Error)[]>) {
  return vi.fn(async (record: Doc) => {
    const answer = answers[record.name].shift();
    if (answer === undefined) throw new Error('Unexpected read of ' + record.name);
    if (answer instanceof Error) throw answer;
    return answer;
  });
}
const changed = () => new PageChangedDuringObservation('Browser document changed during inspection');

it('gives the document whose element holds the focus, following focused frames down', async () => {
  const refresh = vi.fn(async () => {});
  expect(await keyTarget(() => top, reads({ top: [{ node: 1 }] }), id => frames[id], refresh)).toBe(top);
  expect(await keyTarget(() => top, reads({ top: [{ frame: 'CHILD' }], child: [{ node: 7 }] }), id => frames[id], refresh)).toBe(child);
  expect(refresh).toHaveBeenCalledTimes(2);
});

it('refuses the key while a frame with no web origin holds the focus, which it never reads', async () => {
  const read = reads({ top: [{ frame: 'SANDBOXED' }], sandboxed: [] });
  expect(await keyTarget(() => top, read, id => frames[id], async () => {})).toEqual({ refused: KEY_FOCUS_NOT_WEB });
  expect(read).toHaveBeenCalledTimes(1);
});

it.each([
  ['an inner document that navigates while it is read', { top: [{ frame: 'CHILD' }, { frame: 'CHILD' }], child: [changed(), { node: 3 }] }],
  ['a frame the page has not reported yet', { top: [{ frame: 'NEW' }, { frame: 'CHILD' }], child: [{ node: 3 }] }],
  ['a frame element that holds no frame yet', { top: [{ frame: undefined }, { frame: 'CHILD' }], child: [{ node: 3 }] }],
  ['an inner document that lost the focus meanwhile', { top: [{ frame: 'CHILD' }, { frame: 'CHILD' }], child: [null, { node: 3 }] }],
] as const)('reads the page once more after %s', async (_case, answers) => {
  const refresh = vi.fn(async () => {});
  const read = reads(Object.fromEntries(Object.entries(answers).map(([name, list]) => [name, [...list]])));
  expect(await keyTarget(() => top, read, id => frames[id], refresh)).toBe(child);
  expect(refresh).toHaveBeenCalledTimes(2);
});

it('refuses the key when the focused document still cannot be read the second time', async () => {
  const read = reads({ top: [{ frame: 'CHILD' }, { frame: 'CHILD' }], child: [changed(), changed()] });
  expect(await keyTarget(() => top, read, id => frames[id], async () => {})).toEqual({ refused: KEY_FOCUS_UNKNOWN });
  expect(read).toHaveBeenCalledTimes(4);
});

it('refuses the key when the page changes while its frames are read again', async () => {
  const refresh = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(changed());
  const read = reads({ top: [{ frame: 'NEW' }] });
  expect(await keyTarget(() => top, read, id => frames[id], refresh)).toEqual({ refused: KEY_FOCUS_UNKNOWN });
});

it('refuses the key for focused frames nested deeper than the frame limit', async () => {
  const deep: Doc = { name: 'deep', origin: 'https://deep.example' };
  const read = vi.fn(async (): Promise<FocusTarget> => ({ frame: 'DEEP' }));
  expect(await keyTarget(() => top, read, () => deep, async () => {})).toEqual({ refused: KEY_FOCUS_UNKNOWN });
});

it('passes on a failure that is no change of the page', async () => {
  const failure = new RuntimeCapabilityFailure('Browser shadow root has no object in its document');
  await expect(keyTarget(() => top, reads({ top: [failure] }), id => frames[id], async () => {})).rejects.toBe(failure);
});
