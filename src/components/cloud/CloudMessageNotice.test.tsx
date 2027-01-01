// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { DesignSystemProvider } from '@/components/ds/provider';
import * as followUp from '@/core/cloud/cloudFollowUp';
import { editOffer } from '@/core/cloud/messageEdits';
import { format, getI18n } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import type { CloudMessage } from '@/stores/cloudTaskStore';
import { LINE } from '@/test/cloudOperations';
import CloudMessageNotice from './CloudMessageNotice';

vi.mock('@/core/cloud/cloudFollowUp', () => ({
  dropMessage: vi.fn(async () => {}), retryMessage: vi.fn(async () => {}), returnMessage: vi.fn(async () => {}),
}));
vi.mock('@/core/cloud/messageEdits', () => ({ editOffer: vi.fn(async () => true) }));

const t = getI18n();
const names = () => screen.queryAllByRole('button').map(({ textContent }) => textContent);

function message(more: Partial<CloudMessage> = {}, task: Partial<CloudMessage['task']> = {}): CloudMessage {
  return {
    opId: 'op', messageId: 'm', origin: { line: LINE, conversationId: 'cloud' }, state: 'sending',
    task: { conversationId: 'local', content: 'Go on', timestamp: 1, text: 'Go on', imagePaths: [], filePaths: [], folderPath: null, ...task },
    ...more,
  };
}

function show(value: CloudMessage, onSend?: () => Promise<void>) {
  return render(<CloudMessageNotice conversationId="local" message={value} onSend={onSend} />, { wrapper: DesignSystemProvider });
}

describe('CloudMessageNotice', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  afterEach(() => cleanup());

  it('shows nothing of a message the server has', () => {
    show(message({ state: 'accepted' }));
    expect(screen.queryByTestId('cloud-message-notice')).not.toBeInTheDocument();
  });

  const space = { neededBytes: 2048, freeBytes: 1024, capacityKind: 'disk' as const };
  it.each<[string, CloudMessage, string, string[]]>([
    ['on its way', message(), t.cloud.messageSending, []],
    ['on its way with files', message({}, { filePaths: ['/a.txt'] }), t.cloud.messageSending, [t.cloud.putBackInComposer]],
    ['behind the present run', message({ busy: true }), t.cloud.messageWaitsForRun, [t.cloud.putBackInComposer]],
    ['not sent, with the server away', message({ failure: { kind: 'waiting', asked: false } }), t.cloud.messageSendsOnceConnected, [t.cloud.putBackInComposer]],
    ['asked for, with the server away', message({ failure: { kind: 'waiting', asked: true } }), t.cloud.messageCheckedOnceConnected, [t.cloud.putBackInComposer]],
    ['without room for its files', message({ problem: 'noSpace', space }), format(t.cloud.attachmentsNotEnoughSpace, { needed: '2.0 KB', free: '1.0 KB' }), [t.chat.runRetry, t.cloud.putBackInComposer]],
    ['with a file that changed', message({ problem: 'sourceChanged', failure: { kind: 'sourceChanged' } }), t.cloud.uploadSourceChanged, [t.cloud.uploadAgain, t.cloud.putBackInComposer]],
    ['on its way back', message({ state: 'returning' }), t.cloud.messageReturning, []],
    ['on its way back without an answer', message({ state: 'returning', failure: { kind: 'unconfirmed', busy: true } }), t.cloud.messageReturnUnconfirmed, []],
    ['taken back, with nowhere to send it', message({ state: 'offered' }), t.cloud.messageNotRun, [t.cloud.editAndSend, t.common.delete]],
    ['put aside from the message field', message({ state: 'offered', aside: true }), t.cloud.messageUnsent, [t.cloud.editAndSend, t.common.delete]],
    ['an image edit on its way', message({ busy: true }, { imageEdit: { id: 'edit' } }), t.cloud.messageWaitsForRun, [t.cloud.cancelSending]],
    ['an image edit taken back', message({ state: 'offered' }, { imageEdit: { id: 'edit' } }), t.cloud.messageNotRun, [t.common.delete]],
  ])('tells of a message %s, with what can be done', (_name, value, text, buttons) => {
    show(value);
    expect(screen.getByTestId('cloud-message-notice')).toHaveTextContent(text);
    expect(names()).toEqual(buttons);
  });

  it('says that a message taken back may have run, and sends it only after a confirmation', async () => {
    const send = vi.fn(async () => {});
    const record = { fact: 'mayHaveRun' } as CloudMessage['task']['record'];
    show(message({ state: 'offered' }, { record }), send);
    expect(screen.getByTestId('cloud-message-notice')).toHaveTextContent(t.cloud.mayHaveRun);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: t.cloud.sendMessage })));
    expect(send).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: t.cloud.retryStep })));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('leads to the other conversation the message may have run in', async () => {
    const switchConversation = vi.fn(async () => {});
    useChatStore.setState({ conversationIndex: { second: { id: 'second', readOnly: false } as never }, switchConversation });
    onTestFinished(() => { useChatStore.setState(useChatStore.getInitialState()); });
    const send = vi.fn(async () => {});
    show(message({ state: 'offered' }, { record: { fact: 'mayHaveRun', ranIn: 'second' } as CloudMessage['task']['record'] }), send);
    expect(screen.getByTestId('cloud-message-notice')).toHaveTextContent(t.cloud.mayHaveRunElsewhere);
    fireEvent.click(screen.getByRole('button', { name: t.cloud.openThatConversation }));
    expect(switchConversation).toHaveBeenCalledExactlyOnceWith('second');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: t.cloud.sendMessage })));
    expect(screen.getByRole('alertdialog')).toHaveTextContent(t.cloud.mayHaveRunElsewhere);
  });

  it('acts once per press, and again once that has ended', async () => {
    let finish!: () => void;
    vi.mocked(followUp.returnMessage).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const value = message({ busy: true });
    show(value);
    const button = screen.getByRole('button', { name: t.cloud.putBackInComposer });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(followUp.returnMessage).toHaveBeenCalledExactlyOnceWith(value);
    await act(async () => { finish(); });
    expect(button).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('hands each press of an offered message to its action', async () => {
    const value = message({ state: 'offered' });
    const onSend = vi.fn(async () => {});
    show(value, onSend);
    for (const name of [t.cloud.sendMessage, t.cloud.editAndSend, t.common.delete]) {
      await act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
    }
    expect(onSend).toHaveBeenCalledOnce();
    expect(editOffer).toHaveBeenCalledExactlyOnceWith('local', value.opId);
    expect(followUp.dropMessage).toHaveBeenCalledExactlyOnceWith('local', value);
  });

  it('tries a stopped upload again', async () => {
    const value = message({ problem: 'noSpace', space });
    show(value);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: t.chat.runRetry })); });
    expect(followUp.retryMessage).toHaveBeenCalledExactlyOnceWith(value);
  });
});
