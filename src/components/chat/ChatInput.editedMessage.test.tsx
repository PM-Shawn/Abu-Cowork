// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InputRecord } from '@abu/protocol';
import { DesignSystemProvider } from '@/components/ds/provider';
import { clearInputQueue, getQueuedInputs } from '@/core/agent/userInputQueue';
import type { LocalOffer } from '@/core/cloud/operations';
import { getI18n } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { clearAllComposerDrafts, getComposerDraftKey, readComposerDraft, writeComposerDraft } from '@/stores/composerDraftStore';
import { LINE, operationParams, uuid } from '@/test/cloudOperations';
import { operationDesk } from '@/test/operationDesk';
import ChatInput from './ChatInput';

const t = getI18n();

describe('a waiting message that is edited in the message field', () => {
  let desk: ReturnType<typeof operationDesk>;
  let localId: string;
  const field = () => screen.getByRole<HTMLTextAreaElement>('textbox');
  const kept = () => desk.act<LocalOffer[]>('operations.offers');
  const press = () => act(async () => { fireEvent.keyDown(field(), { key: 'Enter' }); });

  beforeEach(() => {
    clearAllComposerDrafts();
    localId = useChatStore.getState().createConversation();
    desk = operationDesk(LINE);
  });
  afterEach(() => {
    cleanup();
    clearInputQueue(localId);
    clearAllComposerDrafts();
  });

  /** The field with the message, which may have run already when `fact` says so. */
  function edits(fact: InputRecord['fact'], onSend: React.ComponentProps<typeof ChatInput>['onSend']): LocalOffer {
    const { record } = operationParams('followUp', 'notes', uuid(1)).params as { record: InputRecord };
    desk.act('operations.keepOffer', { offer: {
      opId: uuid(2), messageId: uuid(3), aside: true, origin: { line: LINE, conversationId: 'notes' },
      task: {
        conversationId: localId, content: 'Sort them', timestamp: 1, text: 'Sort them', imagePaths: [], filePaths: [], folderPath: null,
        record: { ...record, fact, ...(fact !== 'never' && { ranIn: 'notes' }) },
      },
    } });
    const editing = desk.act<LocalOffer>('operations.editOffer', { opId: uuid(2), messageId: uuid(3) });
    writeComposerDraft(getComposerDraftKey(localId), {
      text: 'Sort them', images: [], files: [], references: [], selectedSkill: null, selectedAgent: null, editing,
    });
    render(<DesignSystemProvider><ChatInput variant="chat" onSend={onSend} /></DesignSystemProvider>);
    return editing;
  }

  it('goes out as that message, which waits no longer', async () => {
    const onSend = vi.fn(async (_message: string, _images?: unknown, _folder?: unknown, accepted?: () => void) => { accepted?.(); });
    const editing = edits('never', onSend);
    expect(screen.queryByText(t.cloud.mayHaveRun)).toBeNull();
    fireEvent.change(field(), { target: { value: 'Sort them all' } });
    await press();
    expect(onSend).toHaveBeenCalledExactlyOnceWith('Sort them all', undefined, undefined, expect.any(Function), undefined, undefined, editing);
    await waitFor(() => expect(kept()).toEqual([]));
    expect(field()).toHaveValue('');
    expect(readComposerDraft(getComposerDraftKey(localId)).editing).toBeUndefined();
  });

  it('says that it may have run, and goes out only after the question', async () => {
    const onSend = vi.fn(async () => {});
    edits('mayHaveRun', onSend);
    expect(screen.getByText(t.cloud.mayHaveRun)).toBeVisible();
    await press();
    const question = await screen.findByRole('alertdialog');
    expect(question).toHaveTextContent('Sort them');
    await act(async () => { fireEvent.click(within(question).getByRole('button', { name: t.common.cancel })); });
    expect(onSend).not.toHaveBeenCalled();
    expect(field()).toHaveValue('Sort them');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await press();
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: t.cloud.retryStep })); });
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    await waitFor(() => expect(kept()).toEqual([]));
  });

  it('comes back into the field, still kept, when the send was not taken', async () => {
    const editing = edits('never', vi.fn(async () => false));
    await press();
    await waitFor(() => expect(field()).toHaveValue('Sort them'));
    expect(readComposerDraft(getComposerDraftKey(localId)).editing).toEqual(editing);
    expect(kept()).toHaveLength(1);
  });

  it('joins the queue of a running task and waits no longer', async () => {
    const onSend = vi.fn();
    edits('never', onSend);
    act(() => { useChatStore.getState().setConversationStatus(localId, 'running'); });
    await press();
    expect(getQueuedInputs(localId).map(({ text }) => text)).toEqual(['Sort them']);
    expect(onSend).not.toHaveBeenCalled();
    await waitFor(() => expect(kept()).toEqual([]));
  });
});
