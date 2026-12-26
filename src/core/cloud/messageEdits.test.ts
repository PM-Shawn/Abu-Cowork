// @vitest-environment happy-dom
import { readFile } from '@tauri-apps/plugin-fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useChatStore } from '@/stores/chatStore';
import { clearAllComposerDrafts, getComposerDraftKey, readComposerDraft, writeComposerDraft, type ComposerDraft } from '@/stores/composerDraftStore';
import { LINE, uuid } from '@/test/cloudOperations';
import { operationDesk } from '@/test/operationDesk';
import { clearInputQueue, getQueuedInputs, updateQueuedInput } from '@/core/agent/userInputQueue';
import { copyToField, editOffer, putInputBack, putWordsBack, readEdits, watchEdits } from './messageEdits';
import type { LocalOffer } from './operations';
import { decideQueuedInput, restorePendingInputs, savePausedInputs } from './opRunner';

vi.mock('@/core/agent/agentLoopRunner', () => ({ findHandoffRunSessions: () => [], runAgentLoopDispatched: vi.fn() }));
vi.mock('@/core/session/sessionDir', () => ({ getSessionOutputDir: vi.fn(async (id: string) => `/Users/demo/${id}/outputs`) }));

const PICTURE = { id: 'picture', data: 'aGVsbG8=', mediaType: 'image/png' as const };
const EMPTY = { text: '', images: [], files: [], references: [], selectedSkill: null, selectedAgent: null };

describe('a message in the message field of its conversation', () => {
  let desk: ReturnType<typeof operationDesk>;
  let localId: string;
  let stop: () => void;
  const key = () => getComposerDraftKey(localId);
  const field = () => readComposerDraft(key());
  const fill = (more: Partial<ComposerDraft>) => writeComposerDraft(key(), { ...EMPTY, ...more });
  const kept = () => desk.act<LocalOffer[]>('operations.offers');
  const keptText = () => kept().map(({ task }) => task.text).sort();

  function waiting(n: number, text: string): string {
    const opId = uuid(n);
    desk.act('operations.keepOffer', { offer: {
      opId, messageId: uuid(100 + n), aside: true,
      task: { conversationId: localId, content: text, timestamp: n, text, imagePaths: [], filePaths: [], folderPath: null },
    } });
    return opId;
  }

  /** What the main process answers to `action` arrives after `meanwhile` has happened. */
  function during(action: string, meanwhile: () => void) {
    const { cloud } = (globalThis as unknown as { __ABU_SHELL__: { cloud: (name: string, request: object) => Promise<unknown> } }).__ABU_SHELL__;
    (globalThis as unknown as { __ABU_SHELL__: object }).__ABU_SHELL__ = {
      cloud: async (name: string, request: object) => {
        const answer = await cloud(name, request);
        if (name === action) meanwhile();
        return answer;
      },
    };
  }

  beforeEach(() => {
    clearAllComposerDrafts();
    localId = useChatStore.getState().createConversation();
    desk = operationDesk(LINE);
    stop = watchEdits();
  });
  afterEach(() => {
    stop();
    clearAllComposerDrafts();
  });

  it('gets a copy of the words of an earlier message, which waits in the conversation while the field holds others', async () => {
    await copyToField(localId, 'Sort them', 'Sort them');
    expect(field()).toMatchObject({ text: 'Sort them', images: [] });
    expect(field().editing).toBeUndefined();
    expect(kept()).toEqual([]);
    await copyToField(localId, 'Then the chart', 'Then the chart');
    expect(field().text).toBe('Sort them');
    expect(kept()).toMatchObject([{ aside: true, task: { text: 'Then the chart' } }]);
  });

  it('takes the place of a draft, which waits with its picture and its file', async () => {
    const opId = waiting(1, 'Sort them');
    fill({ text: 'Half a thought', images: [PICTURE], files: [{ id: 'f', path: '/work/a.pdf', name: 'a.pdf' }] });
    await expect(editOffer(localId, opId)).resolves.toBe(true);
    expect(field()).toMatchObject({ text: 'Sort them', images: [], files: [], editing: { opId, editing: true } });
    const aside = kept().find(offer => offer.opId !== opId)!;
    expect(aside.editing).toBeUndefined();
    expect(aside.task).toMatchObject({ text: 'Half a thought', filePaths: ['/work/a.pdf'], imagePaths: [expect.stringMatching(/\/outputs\/images\/.+\.png$/u)] });
    expect(JSON.stringify(aside)).not.toContain(PICTURE.data);

    vi.mocked(readFile).mockResolvedValueOnce(new TextEncoder().encode('hello'));
    await editOffer(localId, aside.opId);
    expect(readFile).toHaveBeenLastCalledWith(aside.task.imagePaths[0]);
    expect(field()).toMatchObject({
      text: 'Half a thought', images: [{ data: PICTURE.data, filePath: aside.task.imagePaths[0] }], files: [{ path: '/work/a.pdf', name: 'a.pdf' }],
    });
    await vi.waitFor(() => expect(kept().filter(({ editing }) => editing).map(({ opId: id }) => id)).toEqual([aside.opId]));
    expect(keptText()).toEqual(['Half a thought', 'Sort them']);
  });

  it('keeps what the person typed while the message was fetched', async () => {
    const opId = waiting(1, 'Sort them');
    during('operations.editOffer', () => fill({ text: 'Typed just now' }));
    await editOffer(localId, opId);
    expect(field().text).toBe('Sort them');
    expect(keptText()).toEqual(['Sort them', 'Typed just now']);
  });

  it('keeps the longer draft when the person went on typing it', async () => {
    const opId = waiting(1, 'Sort them');
    fill({ text: 'Half' });
    during('operations.editOffer', () => fill({ text: 'Half a thought' }));
    await editOffer(localId, opId);
    expect(keptText()).toEqual(['Half a thought', 'Sort them']);
  });

  it('leaves the field alone when the message was decided about already', async () => {
    fill({ text: 'Half a thought' });
    await expect(editOffer(localId, uuid(9))).resolves.toBe(false);
    expect(field()).toMatchObject({ text: 'Half a thought' });
    expect(kept()).toEqual([]);
  });

  it('stays out of a field in which other words were written since the start', async () => {
    const opId = waiting(1, 'Sort them');
    desk.act('operations.editOffer', { opId, messageId: uuid(101) });
    fill({ text: 'Something new' });
    await readEdits(kept());
    expect(field()).toMatchObject({ text: 'Something new' });
    expect(field().editing).toBeUndefined();
  });

  describe('that was put back from the queue of the running task', () => {
    it('is not kept when the task read it meanwhile', async () => {
      fill({ text: 'Half a thought' });
      await putWordsBack(localId, 'Sort them', () => false);
      expect(kept()).toEqual([]);
      fill({});
      await putWordsBack(localId, 'Sort them', () => false);
      expect(field().text).toBe('');
    });

    it('is kept before it leaves the queue', async () => {
      fill({ text: 'Half a thought' });
      await putWordsBack(localId, '[Attachment: `/work/a.pdf`]\n\nSort them', () => {
        expect(keptText()).toEqual(['Sort them']);
        return true;
      });
      expect(kept()).toMatchObject([{ aside: true, task: { text: 'Sort them', filePaths: ['/work/a.pdf'] } }]);
      expect(field().text).toBe('Half a thought');
    });
  });

  describe('that came back from the cloud and waits on this computer', () => {
    const origin = { ...LINE, conversationId: 'cloud-1' };
    const save = (more: object = {}) => savePausedInputs(localId, origin,
      [{ id: 'M', text: '[Attachment: `/work/a.pdf`]\n\nSort them', timestamp: 7, ...more }], 'move');
    const item = () => getQueuedInputs(localId)[0];
    afterEach(() => { clearInputQueue(localId); });

    it('goes into an empty field and stays the message it was, after a restart as well', async () => {
      await save({ mayHaveRun: true });
      await putInputBack(localId, item());
      expect(getQueuedInputs(localId)).toEqual([]);
      expect(field()).toMatchObject({
        text: 'Sort them', files: [{ path: '/work/a.pdf', name: 'a.pdf' }],
        editing: { origin: { conversationId: 'cloud-1' }, task: { timestamp: 7, record: { messageId: 'M', fact: 'mayHaveRun', ranIn: 'cloud-1' } } },
      });
      await desk.restart();
      await restorePendingInputs();
      expect(getQueuedInputs(localId)).toEqual([]);
      expect(kept()).toMatchObject([{ editing: true, task: { text: 'Sort them', record: { messageId: 'M' } } }]);
    });

    it('brings its picture along', async () => {
      await save();
      const images = [{ id: 'M-0', data: '', mediaType: 'image/png' as const, filePath: '/copies/photo.png' }];
      updateQueuedInput(localId, { ...item(), images });
      await putInputBack(localId, item());
      expect(field().images).toMatchObject([{ mediaType: 'image/png', filePath: '/copies/photo.png' }]);
      expect(kept()).toMatchObject([{ task: { imagePaths: ['/copies/photo.png'] } }]);
    });

    it('waits in the conversation while the field holds other words', async () => {
      await save();
      fill({ text: 'Half a thought' });
      await putInputBack(localId, item());
      expect(field().text).toBe('Half a thought');
      expect(kept()).toMatchObject([{ messageId: 'M', aside: true, task: { text: 'Sort them', filePaths: ['/work/a.pdf'] } }]);
    });

    it('is not kept a second time when it was decided about meanwhile', async () => {
      await save();
      const waitingItem = item();
      await decideQueuedInput(localId, waitingItem, 'drop');
      await putInputBack(localId, waitingItem);
      expect(field().text).toBe('');
      expect(kept()).toEqual([]);
    });
  });
});
