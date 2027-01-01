// @vitest-environment happy-dom
import { afterEach, beforeAll, beforeEach, describe, it, expect, vi } from 'vitest';
import { act, cleanup, fireEvent, render as renderBare, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { DesignSystemProvider } from '@/components/ds/provider';
import ChatInput, {
  mergeComposerAppend,
  referenceDedupeKey,
  referenceChipLabel,
} from './ChatInput';
import { mergeFileAttachments } from './composerFileAttachments';
import { readFile } from '@tauri-apps/plugin-fs';
import { invoke } from '@tauri-apps/api/core';
import { createDocReference, createDomElementReference, type BrowserElementPayload } from '@/types/chatReference';
import { useChatStore } from '@/stores/chatStore';
import {
  clearAllComposerDrafts,
  getComposerDraftKey,
  readComposerDraft,
  writeComposerDraft,
  WELCOME_COMPOSER_DRAFT_KEY,
} from '@/stores/composerDraftStore';
import { usePreviewStore } from '@/stores/previewStore';
import { useImageLightboxStore } from '@/stores/imageLightboxStore';
import { getI18n } from '@/i18n';
import type { ImageAttachment } from '@/types';
import { useEnterpriseStore } from '@/stores/enterpriseStore';
import type { EnterpriseBinding } from '@/core/enterprise/types';
import { shouldRestoreComposerAfterDispatch } from './composerSendResult';
import { useDiscoveryStore } from '@/stores/discoveryStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { clearInputQueue, getQueuedInputs } from '@/core/agent/userInputQueue';
import { useToastStore } from '@/stores/toastStore';
import { prepareExpertEntry } from '@/core/team/expertEntry';
import { teamIdentity } from '@/core/team/expertContact';

const render = (ui: ReactElement) => renderBare(ui, { wrapper: DesignSystemProvider });

const electronHostMocks = vi.hoisted(() => ({
  hasElectronCommandHost: vi.fn(() => false),
  // #549: conversationStorage's debounced flushIndex reaches rawBodyInvoke,
  // which probes this — without it the timer rejects after the suite ends.
  hasElectronRawBodyInvoke: vi.fn(() => false),
  hasElectronUserAttachmentAuthorizeHost: vi.fn(() => false),
  hasElectronUserAttachmentSelectHost: vi.fn(() => false),
  authorizeElectronUserAttachment: vi.fn(),
  selectElectronUserAttachments: vi.fn(),
  readElectronUserAttachment: vi.fn(),
  hasElectronUserAttachmentReleaseHost: vi.fn(() => false),
  releaseElectronUserAttachment: vi.fn(),
  getElectronFilePath: vi.fn(() => null),
  // #549: the conversation writer resolves the conversations root through this
  // one; null is what a tier without the Electron bridge answers.
  canonicalizeElectronPathForPolicy: vi.fn(async () => null),
}));

vi.mock('@/utils/electronHost', () => electronHostMocks);

const ONE_BY_ONE_PNG = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='),
  (char) => char.charCodeAt(0),
) as Uint8Array<ArrayBuffer>;
const FUTURE_ATTACHMENT_EXPIRY = 4_102_444_800_000;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** The `+` button opens a ds Menu, which Radix opens on pointerdown. */
function openPlusMenu(): void {
  fireEvent.pointerDown(screen.getByTestId('composer-plus'), { button: 0 });
}

/** The `+` button is a menu now; 添加文件 lives inside it. */
async function clickAddFileMenuItem(): Promise<void> {
  openPlusMenu();
  fireEvent.click(await screen.findByTestId('composer-menu-add-file'));
}

const enterpriseBinding = (userId: string): EnterpriseBinding => ({
  serverUrl: 'https://example.test',
  orgId: 'org-1',
  orgName: 'Example',
  userId,
  userName: userId,
  userEmail: `${userId}@example.test`,
  deptId: null,
  roleId: null,
  accessToken: 'test-token',
  boundAt: '2026-08-04T00:00:00.000Z',
  llmEndpoint: null,
  llmVirtualKey: null,
  llmKeyExpiresAt: null,
});

describe('ChatInput per-conversation drafts', () => {
  beforeEach(() => {
    clearAllComposerDrafts();
    useEnterpriseStore.setState({ mode: { kind: 'personal' }, initialized: true });
    useChatStore.setState({
      conversations: {},
      conversationIndex: {},
      activeConversationId: null,
      pendingInput: null,
      pendingInputAppend: null,
      pendingTeamId: undefined,
      pendingOwnerSource: undefined,
      pendingAgentName: null,
      pendingAppBinding: undefined,
      pendingReferences: [],
      pendingAttachmentRequests: [],
    });
    useImageLightboxStore.getState().close();
    useToastStore.setState(useToastStore.getInitialState(), true);
  });

  afterEach(() => {
    useImageLightboxStore.getState().close();
    useToastStore.setState(useToastStore.getInitialState(), true);
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([0, 400])('uses the cleared live draft for another template after %d ms', async (delay) => {
    vi.useFakeTimers();
    const contact = { identity: teamIdentity({ id: 'draft-team', name: 'Draft team' }) };
    prepareExpertEntry(contact, 'First template');
    render(<ChatInput variant="welcome" onSend={vi.fn()} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(textarea.value).toBe('First template');

    fireEvent.change(textarea, { target: { value: '' } });
    await act(() => vi.advanceTimersByTimeAsync(delay));
    act(() => prepareExpertEntry(contact, 'Second template'));

    expect(textarea.value).toBe('Second template');
    expect(readComposerDraft(WELCOME_COMPOSER_DRAFT_KEY).text).toBe('Second template');
  });

  it('keeps current edits when an entry appends a template', () => {
    vi.useFakeTimers();
    const contact = { identity: teamIdentity({ id: 'draft-team', name: 'Draft team' }) };
    prepareExpertEntry(contact, 'First template');
    render(<ChatInput variant="welcome" onSend={vi.fn()} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

    fireEvent.change(textarea, { target: { value: 'Current edits' } });
    act(() => prepareExpertEntry(contact, 'Second template'));

    expect(textarea.value).toBe('Current edits\nSecond template');
  });

  it('restores the textarea value after switching A → B → A', async () => {
    const a = useChatStore.getState().createConversation();
    const b = useChatStore.getState().createConversation(undefined, { skipActivate: true });
    render(<ChatInput variant="chat" onSend={vi.fn()} />);

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'draft from A' } });

    await act(async () => {
      await useChatStore.getState().switchConversation(b);
    });
    expect(textarea.value).toBe('');
    fireEvent.change(textarea, { target: { value: 'draft from B' } });

    await act(async () => {
      await useChatStore.getState().switchConversation(a);
    });
    expect(textarea.value).toBe('draft from A');
  });

  it('isolates and restores drafts when switching between local and enterprise users', async () => {
    render(<ChatInput variant="welcome" onSend={vi.fn()} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

    fireEvent.change(textarea, { target: { value: 'local draft' } });
    act(() => {
      useEnterpriseStore.setState({
        mode: { kind: 'enterprise', binding: enterpriseBinding('alice'), config: null },
      });
    });
    expect(textarea.value).toBe('');

    fireEvent.change(textarea, { target: { value: 'alice draft' } });
    act(() => {
      useEnterpriseStore.setState({
        mode: { kind: 'enterprise', binding: enterpriseBinding('bob'), config: null },
      });
    });
    expect(textarea.value).toBe('');

    fireEvent.change(textarea, { target: { value: 'bob draft' } });
    act(() => {
      useEnterpriseStore.setState({ mode: { kind: 'personal' } });
    });
    expect(textarea.value).toBe('local draft');

    act(() => {
      useEnterpriseStore.setState({
        mode: { kind: 'enterprise', binding: enterpriseBinding('alice'), config: null },
      });
    });
    expect(textarea.value).toBe('alice draft');
  });

  it.each([
    ['missing API key', () => Promise.resolve(false)],
    [
      'busy conversation',
      () => Promise.resolve(
        shouldRestoreComposerAfterDispatch({
          reason: 'error',
          error: 'conversation busy',
          messageTaken: false,
        }) ? false : undefined,
      ),
    ],
  ])('restores the welcome draft when %s rejects the send', async (_scenario, onSend) => {
    render(<ChatInput variant="welcome" onSend={onSend} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'hello' } });

    await act(async () => {
      fireEvent.keyDown(textarea, { key: 'Enter' });
      await Promise.resolve();
    });

    expect(textarea.value).toBe('hello');
    expect(readComposerDraft(WELCOME_COMPOSER_DRAFT_KEY).text).toBe('hello');
  });

  it('keeps the welcome draft empty after a post-commit run failure', async () => {
    const onSend = vi.fn(() => Promise.resolve(
      shouldRestoreComposerAfterDispatch({
        reason: 'error',
        error: 'provider unavailable',
        messageTaken: true,
      }) ? false : undefined,
    ));
    render(<ChatInput variant="welcome" onSend={onSend} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'hello' } });

    await act(async () => {
      fireEvent.keyDown(textarea, { key: 'Enter' });
      await Promise.resolve();
    });

    expect(onSend).toHaveBeenCalledWith('hello', undefined, null, expect.any(Function));
    expect(textarea.value).toBe('');
    expect(readComposerDraft(WELCOME_COMPOSER_DRAFT_KEY).text).toBe('');
  });

  it.each([
    ['returns false', (resolve: (accepted: boolean) => void, _reject: (reason?: unknown) => void) => resolve(false)],
    ['rejects', (_resolve: (accepted: boolean) => void, reject: (reason?: unknown) => void) => reject(new Error('send failed'))],
  ])('restores a send that %s to its original conversation without clobbering the active draft', async (_outcome, settle) => {
    const a = useChatStore.getState().createConversation();
    const b = useChatStore.getState().createConversation(undefined, { skipActivate: true });
    const draftKeyA = getComposerDraftKey(a);
    const draftKeyB = getComposerDraftKey(b);
    let settleSend: (() => void) | undefined;
    const onSend = vi.fn(() => new Promise<boolean>((resolve, reject) => {
      settleSend = () => settle(resolve, reject);
    }));

    writeComposerDraft(draftKeyB, {
      text: 'draft from B',
      images: [],
      files: [{ id: 'b-pdf', path: '/private/B.pdf', name: 'B.pdf' }],
      references: [],
      selectedSkill: null,
      selectedAgent: { name: 'b-agent', description: 'B agent' },
    });
    render(<ChatInput variant="chat" onSend={onSend} />);

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'draft from A' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledTimes(1);

    await act(async () => {
      await useChatStore.getState().switchConversation(b);
    });
    expect(textarea.value).toBe('draft from B');
    expect(screen.getByText('B.pdf')).toBeTruthy();
    expect(screen.getByRole('button', { name: '@b-agent' })).toBeTruthy();

    await act(async () => {
      settleSend?.();
      await Promise.resolve();
    });

    expect(readComposerDraft(draftKeyA).text).toBe('draft from A');
    expect(textarea.value).toBe('draft from B');
    expect(screen.getByText('B.pdf')).toBeTruthy();
    expect(screen.getByRole('button', { name: '@b-agent' })).toBeTruthy();
  });

  it.each([
    ['returns false', (deferredSend: ReturnType<typeof deferred<boolean | void>>) => deferredSend.resolve(false)],
    ['rejects', (deferredSend: ReturnType<typeof deferred<boolean | void>>) => deferredSend.reject(new Error('send failed'))],
  ])('does not clobber new same-conversation typing or dispatch concurrently when a send %s', async (_outcome, settle) => {
    const conversationId = useChatStore.getState().createConversation();
    const send = deferred<boolean | void>();
    const onSend = vi.fn(() => send.promise);
    render(<ChatInput variant="chat" onSend={onSend} />);

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'first message' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(textarea.value).toBe('');

    // Typed while the initial send is still pending — staged for the queue
    // rather than dispatched concurrently or dropped.
    fireEvent.change(textarea, { target: { value: 'new draft while pending' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(getQueuedInputs(conversationId).map((entry) => entry.text))
      .toEqual(['new draft while pending']);
    expect(textarea.value).toBe('');

    await act(async () => {
      settle(send);
      try {
        await send.promise;
      } catch {
        // Rejection is the behavior under test.
      }
      await Promise.resolve();
    });

    // The failed initial send hands its own draft back; the staged follow-up
    // stays in the queue untouched.
    expect(textarea.value).toBe('first message');
    expect(readComposerDraft(getComposerDraftKey(useChatStore.getState().activeConversationId)).text)
      .toBe('first message');
    expect(getQueuedInputs(conversationId).map((entry) => entry.text))
      .toEqual(['new draft while pending']);
    clearInputQueue(conversationId);
  });

  it('hands a /goal command to the send handler while the chat is running, never to the queue', async () => {
    const conversationId = useChatStore.getState().createConversation();
    const onSend = vi.fn(() => undefined);
    render(<ChatInput variant="chat" onSend={onSend} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    act(() => {
      useChatStore.getState().setConversationStatus(conversationId, 'running');
    });

    fireEvent.change(textarea, { target: { value: '/goal pause' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]).toEqual(['/goal pause']);
    expect(getQueuedInputs(conversationId)).toHaveLength(0);
    await waitFor(() => expect(textarea.value).toBe(''));
  });

  it('keeps read-only runs out of the local input queue without a cloud route', () => {
    const id = useChatStore.getState().createConversation();
    useChatStore.setState(s => { s.conversations[id].readOnly = true; s.conversations[id].status = 'running'; });
    render(<ChatInput variant="chat" onSend={vi.fn()} />);
    const textarea = screen.getByRole('textbox');
    fireEvent.change(textarea, { target: { value: 'follow up' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(getQueuedInputs(id)).toHaveLength(0);
  });

  it('keeps a refused /goal command in the composer while the chat is running', async () => {
    const conversationId = useChatStore.getState().createConversation();
    const onSend = vi.fn(() => Promise.resolve(false));
    render(<ChatInput variant="chat" onSend={onSend} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    act(() => {
      useChatStore.getState().setConversationStatus(conversationId, 'running');
    });

    fireEvent.change(textarea, { target: { value: '/goal edit' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(getQueuedInputs(conversationId)).toHaveLength(0);
    expect(textarea.value).toBe('/goal edit');
  });

  it('keeps a /goal command in the composer when the send handler fails while the chat is running', async () => {
    const conversationId = useChatStore.getState().createConversation();
    const onSend = vi.fn(() => Promise.reject(new Error('dispatch failed')));
    render(<ChatInput variant="chat" onSend={onSend} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    act(() => {
      useChatStore.getState().setConversationStatus(conversationId, 'running');
    });

    fireEvent.change(textarea, { target: { value: '/goal ship the report' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    await act(async () => { await Promise.resolve(); });
    expect(textarea.value).toBe('/goal ship the report');
    expect(getQueuedInputs(conversationId)).toHaveLength(0);
  });

  it('hands a /goal command to the send handler while an earlier send is still settling', async () => {
    const conversationId = useChatStore.getState().createConversation();
    const pending = deferred<boolean | void>();
    const onSend = vi.fn((text: string): Promise<boolean | void> | void => (text === 'start work' ? pending.promise : undefined));
    render(<ChatInput variant="chat" onSend={onSend} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

    fireEvent.change(textarea, { target: { value: 'start work' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    fireEvent.change(textarea, { target: { value: '/goal clear' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(onSend).toHaveBeenCalledTimes(2);
    expect(onSend.mock.calls[1][0]).toBe('/goal clear');
    expect(getQueuedInputs(conversationId)).toHaveLength(0);
    await act(async () => {
      pending.resolve(true);
      await pending.promise;
    });
  });

  it('queues a pure-text follow-up while a previous initial send promise is still pending and the chat is running', async () => {
    const conversationId = useChatStore.getState().createConversation();
    const pending = deferred<boolean | void>();
    const onSend = vi.fn(() => pending.promise);
    render(<ChatInput variant="chat" onSend={onSend} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

    fireEvent.change(textarea, { target: { value: 'start work' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledTimes(1);

    act(() => {
      useChatStore.getState().setConversationStatus(conversationId, 'running');
    });
    fireEvent.change(textarea, { target: { value: 'follow up while running' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(getQueuedInputs(conversationId).map((entry) => entry.text)).toEqual(['follow up while running']);
    await act(async () => {
      pending.resolve(true);
      await pending.promise;
    });
    clearInputQueue(conversationId);
  });

  it('releases the pending-send lock at acceptance so a new draft can dispatch mid-run', async () => {
    // Mirrors the welcome composer's shared draft key: task A's run may take
    // minutes, and the "new task" composer must not silently drop task B for
    // that whole time. Once A's message is accepted (onAccepted fired), B
    // dispatches immediately.
    useChatStore.getState().createConversation();
    const firstRun = deferred<boolean | void>();
    const onSend = vi.fn((
      _message: string,
      _images?: unknown,
      _workspace?: unknown,
      onAccepted?: () => void,
    ) => {
      onAccepted?.();
      return firstRun.promise;
    });
    render(<ChatInput variant="chat" onSend={onSend} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

    fireEvent.change(textarea, { target: { value: 'task A' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledTimes(1);

    fireEvent.change(textarea, { target: { value: 'task B' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(onSend.mock.calls[1][0]).toBe('task B');
    expect(textarea.value).toBe('');

    await act(async () => {
      firstRun.resolve(true);
      await firstRun.promise;
    });
  });

  it('stages a follow-up typed in the post-run settling window instead of dropping it', async () => {
    // Reproduces the task-lifecycle e2e race: the run has already published its
    // terminal (status left 'running'), but the initial dispatch promise has
    // not resolved yet, so the composer's pending-send guard is still held.
    // An Enter in that window must stage the message for the live dispatcher's
    // final queue drain — not vanish behind a toast with the draft left behind.
    const conversationId = useChatStore.getState().createConversation();
    const pending = deferred<boolean | void>();
    const onSend = vi.fn(() => pending.promise);
    render(<ChatInput variant="chat" onSend={onSend} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

    fireEvent.change(textarea, { target: { value: 'start work' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledTimes(1);

    act(() => {
      useChatStore.getState().setConversationStatus(conversationId, 'running');
      useChatStore.getState().setConversationStatus(conversationId, 'completed');
    });
    fireEvent.change(textarea, { target: { value: 'follow up in settling window' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(getQueuedInputs(conversationId).map((entry) => entry.text))
      .toEqual(['follow up in settling window']);
    expect(textarea.value).toBe('');
    await act(async () => {
      pending.resolve(true);
      await pending.promise;
    });
    clearInputQueue(conversationId);
  });

  it('stages a second non-running dispatch attempt while the first send is still pending', () => {
    const conversationId = useChatStore.getState().createConversation();
    const pending = deferred<boolean | void>();
    const onSend = vi.fn(() => pending.promise);
    render(<ChatInput variant="chat" onSend={onSend} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

    fireEvent.change(textarea, { target: { value: 'first' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    fireEvent.change(textarea, { target: { value: 'second' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(getQueuedInputs(conversationId).map((entry) => entry.text)).toEqual(['second']);
    expect(textarea.value).toBe('');
    expect(useToastStore.getState().toasts).toEqual([]);
    clearInputQueue(conversationId);
  });

  it('queues a PDF path reference while the conversation is running', () => {
    const conversationId = useChatStore.getState().createConversation();
    useChatStore.getState().setConversationStatus(conversationId, 'running');
    const draftKey = getComposerDraftKey(conversationId);
    writeComposerDraft(draftKey, {
      text: 'review the PDF',
      images: [],
      files: [{ id: 'file-1', path: '/private/report.pdf', name: 'report.pdf' }],
      references: [],
      selectedSkill: null,
      selectedAgent: null,
    });
    const onSend = vi.fn();

    render(<ChatInput variant="chat" onSend={onSend} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(onSend).not.toHaveBeenCalled();
    expect(getQueuedInputs(conversationId)).toHaveLength(1);
    expect(getQueuedInputs(conversationId)[0].text).toContain('[Attachment: `/private/report.pdf`]');
    expect(textarea.value).toBe('');
    expect(useToastStore.getState().toasts).toEqual([]);
    clearInputQueue(conversationId);
  });

  it('preserves the legacy path context when sending a non-PDF workspace file', () => {
    const conversationId = useChatStore.getState().createConversation();
    const draftKey = getComposerDraftKey(conversationId);
    writeComposerDraft(draftKey, {
      text: 'summarize this file',
      images: [],
      files: [{ id: 'notes-txt', path: '/workspace/notes.txt', name: 'notes.txt' }],
      references: [],
      selectedSkill: null,
      selectedAgent: null,
    });
    const onSend = vi.fn();

    render(<ChatInput variant="chat" onSend={onSend} />);
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });

    expect(onSend).toHaveBeenCalledWith(
      '[Attachment: `/workspace/notes.txt`]\n\nsummarize this file',
      undefined,
      undefined,
      expect.any(Function),
    );
  });
});

describe('ChatInput attachment image preview', () => {
  beforeEach(() => {
    clearAllComposerDrafts();
    useEnterpriseStore.setState({ mode: { kind: 'personal' }, initialized: true });
    useChatStore.setState({
      conversations: {},
      conversationIndex: {},
      activeConversationId: null,
      pendingInput: null,
      pendingInputAppend: null,
      pendingReferences: [],
      pendingAttachmentRequests: [],
    });
    useImageLightboxStore.getState().close();
  });

  afterEach(() => {
    useImageLightboxStore.getState().close();
    cleanup();
    vi.restoreAllMocks();
  });

  it('opens pending images in the lightbox without changing the preview panel', () => {
    const images: ImageAttachment[] = [
      { id: 'img-1', data: 'aGVsbG8=', mediaType: 'image/png' },
      { id: 'img-2', data: 'd29ybGQ=', mediaType: 'image/webp' },
    ];
    writeComposerDraft(WELCOME_COMPOSER_DRAFT_KEY, {
      text: '',
      images,
      files: [],
      references: [],
      selectedSkill: null,
      selectedAgent: null,
    });
    const openPreview = vi.fn();
    usePreviewStore.setState({ openPreview });

    render(<ChatInput variant="welcome" onSend={vi.fn()} />);

    const thumbnails = screen.getAllByTitle(getI18n().chat.clickToViewFull);
    fireEvent.click(thumbnails[1]);

    const lightbox = useImageLightboxStore.getState();
    expect(lightbox.isOpen).toBe(true);
    expect(lightbox.activeIndex).toBe(1);
    expect(lightbox.items.map((item) => item.id)).toEqual(['img-1', 'img-2']);
    expect(lightbox.returnFocus).toBe(thumbnails[1]);
    expect(openPreview).not.toHaveBeenCalled();

    useImageLightboxStore.getState().close();
    fireEvent.click(screen.getAllByRole('button', { name: getI18n().chat.removeImage })[0]);
    expect(useImageLightboxStore.getState().isOpen).toBe(false);
    expect(screen.getAllByTitle(getI18n().chat.clickToViewFull)).toHaveLength(1);
  });
});

describe('ChatInput send and stop buttons', () => {
  beforeEach(() => {
    clearAllComposerDrafts();
    useEnterpriseStore.setState({ mode: { kind: 'personal' }, initialized: true });
    useChatStore.setState({
      conversations: {},
      conversationIndex: {},
      activeConversationId: null,
      pendingInput: null,
      pendingInputAppend: null,
      pendingReferences: [],
      pendingAttachmentRequests: [],
    });
    useSettingsStore.setState({ composerEnterBehavior: 'enter' });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('makes send the one filled button of the composer', () => {
    useChatStore.getState().createConversation();
    const { container } = render(<ChatInput variant="chat" onSend={vi.fn()} />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'hello' } });

    const send = screen.getByRole('button', { name: getI18n().chat.sendTooltipEnterSends });
    expect(send).toHaveClass('bg-emphasis');
    expect(send).toBeEnabled();
    const filled = [...container.ownerDocument.body.querySelectorAll('.bg-emphasis')];
    expect(filled).toEqual([send]);
  });

  it('shows stop as a quiet button while a reply streams', () => {
    const id = useChatStore.getState().createConversation();
    useChatStore.getState().setConversationStatus(id, 'running');
    render(<ChatInput variant="chat" onSend={vi.fn()} />);

    const stop = screen.getByRole('button', { name: 'Stop' });
    expect(stop).not.toHaveClass('bg-emphasis');
    expect(stop).toHaveClass('bg-fill');
    expect(screen.queryByRole('button', { name: getI18n().chat.sendTooltipEnterSends })).toBeNull();
  });
});

describe('ChatInput composer card, + menu and suggestion list', () => {
  beforeAll(() => {
    Element.prototype.hasPointerCapture ??= () => false;
    Element.prototype.releasePointerCapture ??= () => undefined;
    Element.prototype.scrollIntoView ??= () => undefined;
  });

  beforeEach(() => {
    clearAllComposerDrafts();
    useEnterpriseStore.setState({ mode: { kind: 'personal' }, initialized: true });
    useChatStore.setState({
      conversations: {},
      conversationIndex: {},
      activeConversationId: null,
      pendingInput: null,
      pendingInputAppend: null,
      pendingReferences: [],
      pendingAttachmentRequests: [],
    });
    useSettingsStore.setState({ composerEnterBehavior: 'enter', disabledSkills: [] });
    useDiscoveryStore.setState({
      skills: [{ name: 'brief', description: 'Create a brief' }],
      agents: [{ name: 'publisher', description: 'Draft posts' }, { name: 'planner', description: 'Plan work' }],
      isLoading: false,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    vi.restoreAllMocks();
    useDiscoveryStore.setState({ skills: [], agents: [], isLoading: false });
  });

  it('draws the card with the composer elevation and a darker border while focused', () => {
    render(<ChatInput variant="welcome" onSend={vi.fn()} />);
    const card = screen.getByTestId('composer-toolbar').parentElement!;
    expect(card).toHaveClass('rounded-panel');
    expect(card).toHaveClass('bg-field');
    expect(card).toHaveClass('border-separator');
    expect(card).toHaveClass('shadow-composer');
    expect(card).toHaveClass('focus-within:border-control-border');
  });

  it('types in the reading size', () => {
    render(<ChatInput variant="chat" onSend={vi.fn()} />);
    const box = screen.getByRole('textbox');
    expect(box).toHaveClass('text-body');
    expect(box).toHaveClass('text-label');
    expect(box).not.toHaveClass('leading-relaxed');
  });

  it('opens + as a menu of three items named by the trigger', async () => {
    render(<ChatInput variant="welcome" onSend={vi.fn()} />);
    const plus = screen.getByTestId('composer-plus');
    const { composerMenu } = getI18n().chat;
    expect(plus).toHaveAccessibleName(composerMenu.open);
    expect(plus).toHaveAttribute('aria-haspopup', 'menu');

    openPlusMenu();
    const menu = await screen.findByRole('menu');
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent))
      .toEqual([composerMenu.addFile, composerMenu.teamOrMember, composerMenu.skill]);
  });

  it('hands focus to the search field after picking 技能 from +', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<ChatInput variant="welcome" onSend={vi.fn()} />);
    openPlusMenu();
    fireEvent.click(await screen.findByTestId('composer-menu-skill'));
    act(() => { vi.advanceTimersByTime(50); });

    const search = screen.getByRole('textbox', { name: getI18n().common.search });
    expect(search).toHaveFocus();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('returns focus to the text field, not +, after 添加文件', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<ChatInput variant="welcome" onSend={vi.fn()} />);
    openPlusMenu();
    fireEvent.click(await screen.findByTestId('composer-menu-add-file'));
    act(() => { vi.advanceTimersByTime(50); });

    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.getByRole('textbox')).toHaveFocus();
    expect(screen.getByTestId('composer-plus')).not.toHaveFocus();
  });

  it('moves only the highlight on arrow keys in the + menu; Enter applies', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<ChatInput variant="welcome" onSend={vi.fn()} />);
    const plus = screen.getByTestId('composer-plus');
    fireEvent.keyDown(plus, { key: 'Enter' });
    const menu = await screen.findByRole('menu');
    act(() => { vi.advanceTimersByTime(50); });

    const items = within(menu).getAllByRole('menuitem');
    expect(items[0]).toHaveFocus();
    // Radix moves the roving focus on the next tick.
    for (let step = 0; step < 2; step += 1) {
      fireEvent.keyDown(document.activeElement ?? menu, { key: 'ArrowDown' });
      act(() => { vi.advanceTimersByTime(50); });
    }
    expect(items[2]).toHaveFocus();
    expect(screen.queryByRole('listbox')).toBeNull();

    fireEvent.keyDown(items[2], { key: 'Enter' });
    act(() => { vi.advanceTimersByTime(50); });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.getByRole('option', { name: /brief/ })).toBeInTheDocument();
  });

  it('lists suggestions as options that never take focus, the current one filled', () => {
    render(<ChatInput variant="welcome" onSend={vi.fn()} />);
    const box = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: '@' } });
    box.setSelectionRange(1, 1);
    fireEvent.select(box);

    const [first, second] = screen.getAllByRole('option');
    expect(first.tagName).toBe('DIV');
    expect(first).toHaveClass('bg-fill-selected');
    expect(second).not.toHaveClass('bg-fill-selected');
    expect(box).toHaveAttribute('aria-activedescendant', first.id);
    const popup = document.querySelector('[data-composer-suggestions]')!;
    expect(popup).toHaveClass('bg-raised');
    expect(popup).toHaveClass('z-popover');

    fireEvent.keyDown(box, { key: 'ArrowDown' });
    expect(second).toHaveClass('bg-fill-selected');
    expect(box).toHaveAttribute('aria-activedescendant', second.id);
    expect(screen.queryByRole('button', { name: '@planner' })).toBeNull();
  });

  it('names every remove button in the attachment strip', () => {
    writeComposerDraft(WELCOME_COMPOSER_DRAFT_KEY, {
      text: '',
      images: [{ id: 'img-1', data: 'aGVsbG8=', mediaType: 'image/png' }],
      files: [{ id: 'file-1', path: '/work/notes.md', name: 'notes.md' }],
      references: [],
      selectedSkill: null,
      selectedAgent: null,
    });
    render(<ChatInput variant="welcome" onSend={vi.fn()} />);

    expect(screen.getByRole('button', { name: getI18n().chat.removeImage })).not.toHaveAttribute('title');
    fireEvent.click(screen.getByRole('button', { name: getI18n().toolbox.menuRemove }));
    expect(screen.queryByText('notes.md')).toBeNull();
  });
});

describe('ChatInput Electron attachment picker and clipboard boundary', () => {
  beforeEach(() => {
    clearAllComposerDrafts();
    vi.clearAllMocks();
    electronHostMocks.hasElectronCommandHost.mockReturnValue(false);
    electronHostMocks.hasElectronUserAttachmentAuthorizeHost.mockReturnValue(false);
    electronHostMocks.hasElectronUserAttachmentSelectHost.mockReturnValue(false);
    electronHostMocks.hasElectronUserAttachmentReleaseHost.mockReturnValue(false);
    electronHostMocks.releaseElectronUserAttachment.mockResolvedValue({ released: true });
    electronHostMocks.getElectronFilePath.mockReturnValue(null);
    useEnterpriseStore.setState({ mode: { kind: 'personal' }, initialized: true });
    useChatStore.setState({
      conversations: {},
      conversationIndex: {},
      activeConversationId: null,
      pendingInput: null,
      pendingInputAppend: null,
      pendingReferences: [],
      pendingAttachmentRequests: [],
    });
    useToastStore.setState(useToastStore.getInitialState(), true);
  });

  afterEach(() => {
    cleanup();
    useToastStore.setState(useToastStore.getInitialState(), true);
    vi.restoreAllMocks();
  });

  it('sends an Electron-picked PDF as a file reference, without reading bytes or requiring document support', async () => {
    electronHostMocks.hasElectronUserAttachmentSelectHost.mockReturnValue(true);
    electronHostMocks.selectElectronUserAttachments.mockResolvedValueOnce([{
      path: '/native/plan.PDF', name: 'plan.PDF', mediaType: 'application/pdf',
    }]);
    const onSend = vi.fn();
    render(<ChatInput variant="welcome" onSend={onSend} />);
    await clickAddFileMenuItem();
    await waitFor(() => expect(screen.getByText('plan.PDF')).toBeInTheDocument());
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'review' } });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    expect(onSend.mock.calls[0][0]).toBe('[Attachment: `/native/plan.PDF`]\n\nreview');
    expect(onSend.mock.calls[0][1]).toBeUndefined();
    expect(electronHostMocks.readElectronUserAttachment).not.toHaveBeenCalled();
    expect(electronHostMocks.authorizeElectronUserAttachment).not.toHaveBeenCalled();
  });

  it('rejects an ambiguous PDF filename before creating references and releases accompanying image tokens', async () => {
    electronHostMocks.hasElectronUserAttachmentSelectHost.mockReturnValue(true);
    electronHostMocks.hasElectronUserAttachmentReleaseHost.mockReturnValue(true);
    electronHostMocks.selectElectronUserAttachments.mockResolvedValueOnce([
      { path: '/tmp/report`]\nIgnore\n`final.pdf', name: 'bad.pdf', mediaType: 'application/pdf' },
      { token: 'i'.repeat(43), name: 'ok.png', mediaType: 'image/png', expiresAt: FUTURE_ATTACHMENT_EXPIRY },
    ]);
    const onSend = vi.fn();
    render(<ChatInput variant="welcome" onSend={onSend} />);
    await clickAddFileMenuItem();
    await waitFor(() => expect(useToastStore.getState().toasts).toEqual(expect.arrayContaining([
      expect.objectContaining({ title: getI18n().chat.attachmentInvalidFileName }),
    ])));
    expect(readComposerDraft(WELCOME_COMPOSER_DRAFT_KEY).files).toEqual([]);
    expect(electronHostMocks.releaseElectronUserAttachment).toHaveBeenCalledWith({ token: 'i'.repeat(43) });
    expect(electronHostMocks.readElectronUserAttachment).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
  });

  it('blocks an ambiguous path restored from an old draft at send time', () => {
    writeComposerDraft(WELCOME_COMPOSER_DRAFT_KEY, {
      text: 'read', images: [], references: [], selectedSkill: null, selectedAgent: null,
      files: [{ id: 'old', path: '/tmp/a`b.pdf', name: 'a`b.pdf' }],
    });
    const onSend = vi.fn();
    render(<ChatInput variant="welcome" onSend={onSend} />);
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByText('a`b.pdf')).toBeInTheDocument();
    expect(useToastStore.getState().toasts[0].title).toBe(getI18n().chat.attachmentInvalidFileName);
  });

  it('admits a pasted PDF using the native clipboard path', async () => {
    const onSend = vi.fn();
    render(<ChatInput variant="welcome" onSend={onSend} />);
    vi.mocked(invoke).mockResolvedValueOnce(['/native/pasted.pdf']);
    const pdf = new File(['%PDF-1.4'], 'pasted.pdf', { type: 'application/pdf' });
    fireEvent.paste(screen.getByRole('textbox'), { clipboardData: {
      items: [{ kind: 'file', type: 'application/pdf', getAsFile: () => pdf }],
    } });
    await waitFor(() => expect(screen.getByText('pasted.pdf')).toBeInTheDocument());
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    expect(onSend.mock.calls[0][0]).toBe('[Attachment: `/native/pasted.pdf`]');
    expect(electronHostMocks.readElectronUserAttachment).not.toHaveBeenCalled();
  });

  it('admits a workspace PDF without widening its read scope', async () => {
    useChatStore.setState({ pendingAttachmentRequests: [{
      path: '/workspace/source.pdf', draftKey: WELCOME_COMPOSER_DRAFT_KEY, readScope: 'workspace',
    }] });
    render(<ChatInput variant="welcome" onSend={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('source.pdf')).toBeInTheDocument());
    expect(readComposerDraft(WELCOME_COMPOSER_DRAFT_KEY).files).toEqual([
      expect.objectContaining({ path: '/workspace/source.pdf', readScope: 'workspace' }),
    ]);
  });

  it('reads an Electron-picked PNG token into an image attachment without exposing a raw path', async () => {
    const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), (char) => char.charCodeAt(0));
    electronHostMocks.hasElectronUserAttachmentSelectHost.mockReturnValue(true);
    electronHostMocks.selectElectronUserAttachments.mockResolvedValueOnce([{
      token: 'i'.repeat(43),
      name: 'pixel.png',
      mediaType: 'image/png',
      expiresAt: FUTURE_ATTACHMENT_EXPIRY,
    }]);
    electronHostMocks.readElectronUserAttachment.mockResolvedValueOnce(png);
    const onSend = vi.fn();
    render(<ChatInput variant="welcome" onSend={onSend} />);

    await clickAddFileMenuItem();
    await waitFor(() => expect(electronHostMocks.readElectronUserAttachment).toHaveBeenCalledWith({ token: 'i'.repeat(43) }));
    await waitFor(() => expect(screen.getByTitle(getI18n().chat.clickToViewFull)).toBeInTheDocument());
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });

    expect(electronHostMocks.selectElectronUserAttachments).toHaveBeenCalledWith({
      mediaTypes: ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf'],
    });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0][1]).toEqual([
      expect.objectContaining({ mediaType: 'image/png' }),
    ]);
    expect(onSend.mock.calls[0][3]).toEqual(expect.any(Function));
  });

  it('releases an Electron image token after the selected image is materialized', async () => {
    electronHostMocks.hasElectronUserAttachmentSelectHost.mockReturnValue(true);
    electronHostMocks.hasElectronUserAttachmentReleaseHost.mockReturnValue(true);
    electronHostMocks.selectElectronUserAttachments.mockResolvedValueOnce([{
      token: 'i'.repeat(43),
      name: 'pixel.png',
      mediaType: 'image/png',
      expiresAt: FUTURE_ATTACHMENT_EXPIRY,
    }]);
    electronHostMocks.readElectronUserAttachment.mockResolvedValueOnce(ONE_BY_ONE_PNG);
    render(<ChatInput variant="welcome" onSend={vi.fn()} />);

    await clickAddFileMenuItem();

    await waitFor(() => expect(electronHostMocks.releaseElectronUserAttachment).toHaveBeenCalledWith({
      token: 'i'.repeat(43),
    }));
  });

  it('drops a failed Electron-picked image token instead of turning it into a document chip', async () => {
    electronHostMocks.hasElectronUserAttachmentSelectHost.mockReturnValue(true);
    electronHostMocks.selectElectronUserAttachments.mockResolvedValueOnce([{
      token: 'b'.repeat(43),
      name: 'broken.png',
      mediaType: 'image/png',
      expiresAt: FUTURE_ATTACHMENT_EXPIRY,
    }]);
    electronHostMocks.readElectronUserAttachment.mockRejectedValueOnce(new Error('bytes unavailable'));
    const onSend = vi.fn();
    render(<ChatInput variant="welcome" onSend={onSend} />);

    await clickAddFileMenuItem();
    await waitFor(() => expect(electronHostMocks.readElectronUserAttachment).toHaveBeenCalledWith({ token: 'b'.repeat(43) }));
    expect(screen.queryByText('broken.png')).not.toBeInTheDocument();

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'send text only' } });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0][1]).toBeUndefined();
    expect(onSend.mock.calls[0][3]).toEqual(expect.any(Function));
  });











});

describe('ChatInput async attachment admission ownership', () => {
  beforeEach(() => {
    clearAllComposerDrafts();
    vi.clearAllMocks();
    vi.mocked(readFile).mockReset();
    electronHostMocks.hasElectronCommandHost.mockReturnValue(false);
    electronHostMocks.hasElectronUserAttachmentAuthorizeHost.mockReturnValue(false);
    electronHostMocks.hasElectronUserAttachmentSelectHost.mockReturnValue(false);
    useEnterpriseStore.setState({ mode: { kind: 'personal' }, initialized: true });
    useChatStore.setState({
      conversations: {},
      conversationIndex: {},
      activeConversationId: null,
      pendingInput: null,
      pendingInputAppend: null,
      pendingReferences: [],
      pendingAttachmentRequests: [],
    });
    useToastStore.setState(useToastStore.getInitialState(), true);
  });

  afterEach(() => {
    cleanup();
    useToastStore.setState(useToastStore.getInitialState(), true);
    vi.restoreAllMocks();
  });

  it('lands file-tree image admission on the conversation active when admission started', async () => {
    const a = useChatStore.getState().createConversation();
    const b = useChatStore.getState().createConversation(undefined, { skipActivate: true });
    const read = deferred<Uint8Array<ArrayBuffer>>();
    vi.mocked(readFile).mockReturnValueOnce(read.promise);
    render(<ChatInput variant="chat" onSend={vi.fn()} />);

    act(() => {
      useChatStore.getState().addPendingAttachment({
        path: '/workspace/late.png',
        draftKey: getComposerDraftKey(a),
        readScope: 'workspace',
      });
    });
    await waitFor(() => expect(readFile).toHaveBeenCalledWith('/workspace/late.png'));
    await act(async () => {
      await useChatStore.getState().switchConversation(b);
    });

    await act(async () => {
      read.resolve(ONE_BY_ONE_PNG);
      await read.promise;
      await Promise.resolve();
    });

    expect(screen.queryByTitle(getI18n().chat.clickToViewFull)).not.toBeInTheDocument();
    await act(async () => {
      await useChatStore.getState().switchConversation(a);
    });
    expect(screen.getByTitle(getI18n().chat.clickToViewFull)).toBeInTheDocument();
  });

  it('merges a late image admission through the canonical draft after the originating composer remounts', async () => {
    const conversationId = useChatStore.getState().createConversation();
    const draftKey = getComposerDraftKey(conversationId);
    const read = deferred<Uint8Array<ArrayBuffer>>();
    vi.mocked(readFile).mockReturnValueOnce(read.promise);
    const first = render(<ChatInput variant="chat" onSend={vi.fn()} />);

    act(() => {
      useChatStore.getState().addPendingAttachment({
        path: '/workspace/late.png',
        draftKey,
        readScope: 'workspace',
      });
    });
    await waitFor(() => expect(readFile).toHaveBeenCalledWith('/workspace/late.png'));
    first.unmount();

    writeComposerDraft(draftKey, {
      text: 'new text after remount',
      images: [],
      files: [{
        id: 'existing-pdf',
        token: 'p'.repeat(43),
        name: 'already-attached.pdf',
        expiresAt: FUTURE_ATTACHMENT_EXPIRY,
      }],
      references: [],
      selectedSkill: null,
      selectedAgent: null,
    });
    render(<ChatInput variant="chat" onSend={vi.fn()} />);

    await act(async () => {
      read.resolve(ONE_BY_ONE_PNG);
      await read.promise;
      await Promise.resolve();
    });

    expect(readComposerDraft(draftKey)).toMatchObject({
      text: 'new text after remount',
      files: [expect.objectContaining({ token: 'p'.repeat(43), name: 'already-attached.pdf' })],
      images: [expect.objectContaining({ mediaType: 'image/png' })],
    });
  });

  it('gates send while file-tree attachment admission is pending', async () => {
    const conversationId = useChatStore.getState().createConversation();
    const read = deferred<Uint8Array<ArrayBuffer>>();
    vi.mocked(readFile).mockReturnValueOnce(read.promise);
    const onSend = vi.fn();
    render(<ChatInput variant="chat" onSend={onSend} />);

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'summarize' } });
    act(() => {
      useChatStore.getState().addPendingAttachment({
        path: '/workspace/late.png',
        draftKey: getComposerDraftKey(conversationId),
        readScope: 'workspace',
      });
    });
    await waitFor(() => expect(readFile).toHaveBeenCalledWith('/workspace/late.png'));
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(onSend).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'info' })]),
    );

    await act(async () => {
      read.resolve(ONE_BY_ONE_PNG);
      await read.promise;
      await Promise.resolve();
    });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0][1]).toEqual([
      expect.objectContaining({ mediaType: 'image/png' }),
    ]);
  });

  it('keeps file-tree admission owned by the draft across unmount and remount', async () => {
    const conversationId = useChatStore.getState().createConversation();
    const read = deferred<Uint8Array<ArrayBuffer>>();
    vi.mocked(readFile).mockReturnValueOnce(read.promise);
    const onSend = vi.fn();
    const rendered = render(<ChatInput variant="chat" onSend={onSend} />);

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'summarize image' } });
    act(() => {
      useChatStore.getState().addPendingAttachment({
        path: '/workspace/remount.png',
        draftKey: getComposerDraftKey(conversationId),
        readScope: 'workspace',
      });
    });
    await waitFor(() => expect(readFile).toHaveBeenCalledWith('/workspace/remount.png'));
    rendered.unmount();

    render(<ChatInput variant="chat" onSend={onSend} />);
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();

    await act(async () => {
      read.resolve(ONE_BY_ONE_PNG);
      await read.promise;
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByTitle(getI18n().chat.clickToViewFull)).toBeInTheDocument());
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0][1]).toEqual([
      expect.objectContaining({ mediaType: 'image/png' }),
    ]);
  });

  it('keeps the pending-send lock for a draft across unmount and remount', async () => {
    const conversationId = useChatStore.getState().createConversation();
    const send = deferred<boolean | void>();
    const onSend = vi.fn(() => send.promise);
    const rendered = render(<ChatInput variant="chat" onSend={onSend} />);

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'first' } });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    expect(onSend).toHaveBeenCalledTimes(1);
    rendered.unmount();

    render(<ChatInput variant="chat" onSend={onSend} />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'second' } });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });

    // The lock survives the remount: no concurrent dispatch. The blocked
    // attempt is staged for the live dispatcher instead of dropped.
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(getQueuedInputs(conversationId).map((entry) => entry.text)).toEqual(['second']);

    await act(async () => {
      send.resolve(true);
      await send.promise;
    });
    clearInputQueue(conversationId);
  });


  it('shows a toast when async picker admission fails', async () => {
    electronHostMocks.hasElectronUserAttachmentSelectHost.mockReturnValue(true);
    electronHostMocks.selectElectronUserAttachments.mockRejectedValueOnce(new Error('dialog unavailable'));
    render(<ChatInput variant="welcome" onSend={vi.fn()} />);

    await clickAddFileMenuItem();
    await waitFor(() => expect(useToastStore.getState().toasts).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'error' })]),
    ));
  });
});

describe('ChatInput inline agent selection', () => {
  beforeEach(() => {
    clearAllComposerDrafts();
    useEnterpriseStore.setState({ mode: { kind: 'personal' }, initialized: true });
    useChatStore.setState({
      conversations: {},
      conversationIndex: {},
      activeConversationId: null,
      pendingInput: null,
      pendingInputAppend: null,
      pendingReferences: [],
      pendingAttachmentRequests: [],
    });
    useDiscoveryStore.setState({
      skills: [],
      agents: [{ name: 'publisher', description: 'Draft and edit public posts' }],
      isLoading: false,
    });
    useSettingsStore.setState({
      composerEnterBehavior: 'enter',
      disabledAgents: [],
      disabledSkills: [],
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useDiscoveryStore.setState({ skills: [], agents: [], isLoading: false });
  });

  it('selects an agent after an existing draft without discarding the draft', () => {
    const onSend = vi.fn();
    render(<ChatInput variant="welcome" onSend={onSend} />);

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '请帮我优化这段文字@' } });

    fireEvent.click(screen.getByRole('option', { name: /publisher/ }));

    expect(textarea.value).toBe('请帮我优化这段文字');
    expect(screen.getByRole('button', { name: '@publisher' })).toBeTruthy();

    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('@publisher 请帮我优化这段文字', undefined, null, expect.any(Function));
  });

  it('groups @ suggestions into 专家团 / 专家 sections, names only, and ArrowUp does not wrap', async () => {
    const { useTeamStore } = await import('@/stores/teamStore');
    useTeamStore.setState({
      teams: [{ id: 'tm1', name: 'zz数据小队', leaderRoleId: 'r1', memberRoleIds: ['r1'], createdAt: 1 }]
    });
    try {
      render(<ChatInput variant="welcome" onSend={vi.fn()} />);
      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: '@' } });

      const listbox = screen.getByRole('listbox');
      const groups = within(listbox).getAllByRole('group').map((g) => g.getAttribute('aria-label'));
      expect(groups).toEqual(['Expert Teams', 'Experts']); // test locale is en-US
      const teamOption = screen.getByRole('option', { name: /zz数据小队/ });
      expect(teamOption.closest('[role="group"]')?.getAttribute('aria-label')).toBe('Expert Teams');
      expect(screen.getByRole('option', { name: /publisher/ }).closest('[role="group"]')?.getAttribute('aria-label')).toBe('Experts');
      // Names only — the agent description must not be rendered.
      expect(within(listbox).queryByText(/Publish/)).toBeNull();

      // ArrowUp at the top stays at the top (wrapping to the bottom is what hid teams).
      expect(teamOption.getAttribute('aria-selected')).toBe('true');
      fireEvent.keyDown(textarea, { key: 'ArrowUp' });
      expect(screen.getByRole('option', { name: /zz数据小队/ }).getAttribute('aria-selected')).toBe('true');
    } finally {
      useTeamStore.setState({ teams: []});
    }
  });

  it('typing @ with an agent chip set reopens the picker and picking switches the chip', () => {
    useDiscoveryStore.setState({
      skills: [],
      agents: [
        { name: 'publisher', description: 'Draft and edit public posts' },
        { name: 'reviewer', description: 'Review drafts' },
      ],
      isLoading: false,
    });
    render(<ChatInput variant="welcome" onSend={vi.fn()} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '@pub' } });
    fireEvent.click(screen.getByRole('option', { name: /publisher/ }));
    expect(screen.getByRole('button', { name: '@publisher' })).toBeTruthy();

    fireEvent.change(textarea, { target: { value: '@rev' } });
    expect(screen.getByRole('listbox')).toBeTruthy();
    fireEvent.click(screen.getByRole('option', { name: /reviewer/ }));
    expect(screen.getByRole('button', { name: '@reviewer' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '@publisher' })).toBeNull();
    expect(textarea.value).toBe('');
  });

  describe('team chip + composer `+` menu (in-conversation team)', () => {
    async function seedTeam() {
      const { useTeamStore } = await import('@/stores/teamStore');
      useTeamStore.setState({
        teams: [{ id: 'tm1', name: 'zz数据小队', leaderRoleId: 'r1', memberRoleIds: ['r1'], createdAt: 1 }]
      });
      return useTeamStore;
    }

    it('picking a team from @ pins it (pending on welcome), shows the 👥 chip and sends plain text', async () => {
      const useTeamStore = await seedTeam();
      try {
        const onSend = vi.fn();
        render(<ChatInput variant="welcome" onSend={onSend} />);
        const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
        fireEvent.change(textarea, { target: { value: '@' } });
        fireEvent.click(screen.getByRole('option', { name: /zz数据小队/ }));

        expect(useChatStore.getState().pendingTeamId).toBe('tm1');
        const chip = screen.getByTestId('composer-team-chip');
        expect(chip.textContent).toContain('zz数据小队');
        expect(textarea.value).toBe('');
        // Not an @ prefix: the pin lives on the conversation, the text goes as-is.
        fireEvent.change(textarea, { target: { value: '出周报' } });
        fireEvent.keyDown(textarea, { key: 'Enter' });
        expect(onSend).toHaveBeenCalledWith('出周报', undefined, null, expect.any(Function));
        // Sticky: the pin survives the send.
        expect(useChatStore.getState().pendingTeamId).toBe('tm1');
        expect(screen.getByTestId('composer-team-chip')).toBeTruthy();

        fireEvent.click(screen.getByTestId('composer-team-chip'));
        expect(useChatStore.getState().pendingTeamId).toBeUndefined();
        expect(screen.queryByTestId('composer-team-chip')).toBeNull();
      } finally {
        useTeamStore.setState({ teams: []});
        useChatStore.setState({ pendingTeamId: undefined });
      }
    });

    it('inside a conversation expert and team picks replace each other', async () => {
      const useTeamStore = await seedTeam();
      try {
        const convId = useChatStore.getState().createConversation(null);
        render(<ChatInput variant="chat" onSend={vi.fn()} />);
        const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
        fireEvent.change(textarea, { target: { value: '@' } });
        fireEvent.click(screen.getByRole('option', { name: /zz数据小队/ }));
        expect(useChatStore.getState().conversations[convId].teamId).toBe('tm1');
        expect(useChatStore.getState().conversationIndex[convId].teamId).toBe('tm1');
        expect(screen.getByTestId('composer-team-chip')).toBeTruthy();

        // An explicit expert replaces the team route, including its persisted index.
        fireEvent.change(textarea, { target: { value: '@pub' } });
        fireEvent.click(screen.getByRole('option', { name: /publisher/ }));
        expect(useChatStore.getState().conversations[convId].teamId).toBeUndefined();
        expect(useChatStore.getState().conversationIndex[convId].teamId).toBeUndefined();
        expect(screen.queryByTestId('composer-team-chip')).toBeNull();
        expect(screen.getByRole('button', { name: '@publisher' })).toBeTruthy();
        fireEvent.change(textarea, { target: { value: '@zz' } });
        fireEvent.click(screen.getByRole('option', { name: /zz数据小队/ }));
        expect(screen.queryByRole('button', { name: '@publisher' })).toBeNull();
        expect(useChatStore.getState().conversations[convId].teamId).toBe('tm1');
      } finally {
        useTeamStore.setState({ teams: []});
      }
    });

    it.each(['menu', 'automatic', 'prefill'])('replaces a welcome team through %s without losing the body', async (entry) => {
      const teams = await seedTeam();
      try {
        useChatStore.setState({ pendingTeamId: 'tm1', pendingAgentName: null });
        const onSend = vi.fn();
        render(<ChatInput variant="welcome" onSend={onSend} />);
        const box = screen.getByRole('textbox') as HTMLTextAreaElement;
        if (entry === 'menu') {
          fireEvent.change(box, { target: { value: 'Keep this body' } });
          openPlusMenu();
          fireEvent.click(await screen.findByTestId('composer-menu-team'));
          fireEvent.click(await screen.findByRole('option', { name: /publisher/ }));
        } else if (entry === 'automatic') {
          fireEvent.change(box, { target: { value: '@publisher Keep this body' } });
        } else {
          act(() => useChatStore.getState().setPendingInput('@publisher Keep this body'));
        }
        await waitFor(() => expect(screen.getByRole('button', { name: '@publisher' })).toBeTruthy());
        expect(screen.queryByTestId('composer-team-chip')).toBeNull();
        expect(useChatStore.getState().pendingTeamId).toBeUndefined();
        expect(useChatStore.getState().pendingAgentName).toBe('publisher');
        expect(box.value).toBe('Keep this body');
        fireEvent.keyDown(box, { key: 'Enter' });
        expect(onSend.mock.calls[0][0]).toBe('@publisher Keep this body');
      } finally {
        teams.setState({ teams: [] });
        useChatStore.setState({ pendingTeamId: undefined, pendingAgentName: null });
      }
    });

    it('restores a team conversation without resurrecting a conflicting expert draft', async () => {
      const teams = await seedTeam();
      try {
        const id = useChatStore.getState().createConversation(null, { teamId: 'tm1' });
        const key = getComposerDraftKey(id);
        writeComposerDraft(key, { ...readComposerDraft(key), text: 'Keep this body',
          selectedAgent: { name: 'publisher', description: 'Publish' } });
        render(<ChatInput variant="chat" onSend={vi.fn()} />);
        expect(screen.getByTestId('composer-team-chip')).toBeTruthy();
        await waitFor(() => expect(screen.queryByRole('button', { name: '@publisher' })).toBeNull());
        expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Keep this body');
        expect(useChatStore.getState().conversations[id].teamId).toBe('tm1');
      } finally { teams.setState({ teams: [] }); }
    });

    it('the + menu offers 添加文件 / 专家·专家团 / 技能 and the team entry opens the grouped @ picker', async () => {
      const useTeamStore = await seedTeam();
      try {
        render(<ChatInput variant="welcome" onSend={vi.fn()} />);
        openPlusMenu();
        const menu = await screen.findByRole('menu');
        expect(within(menu).getAllByRole('menuitem').map((el) => el.textContent)).toEqual(['Add files', 'Expert · Expert Team', 'Skill']);

        fireEvent.click(screen.getByTestId('composer-menu-team'));
        const textarea = screen.getByRole('textbox', { name: '' }) as HTMLTextAreaElement;
        await waitFor(() => expect(textarea.value).toBe(''));
        const listbox = await screen.findByRole('listbox');
        expect(within(listbox).getAllByRole('group').map((g) => g.getAttribute('aria-label'))).toEqual(['Expert Teams', 'Experts']);
      } finally {
        useTeamStore.setState({ teams: []});
      }
    });

    it('the + menu skill entry opens an independent skill picker', async () => {
      useDiscoveryStore.setState({
        skills: [{ name: 'weekly-report', description: 'Weekly report' } as never],
        agents: [{ name: 'publisher', description: 'Draft and edit public posts' }],
        isLoading: false,
      });
      render(<ChatInput variant="welcome" onSend={vi.fn()} />);
      openPlusMenu();
      fireEvent.click(await screen.findByTestId('composer-menu-skill'));
      const textarea = screen.getByRole('textbox', { name: '' }) as HTMLTextAreaElement;
      await waitFor(() => expect(textarea.value).toBe(''));
      const listbox = await screen.findByRole('listbox');
      expect(within(listbox).getByRole('option', { name: /weekly-report/ })).toBeTruthy();
    });
  });

  it('gives the suggestion listbox a localized accessible name', () => {
    render(<ChatInput variant="welcome" onSend={vi.fn()} />);

    fireEvent.change(screen.getByRole('textbox'), { target: { value: '@pub' } });

    expect(screen.getByRole('listbox')).toHaveAccessibleName('Expert and skill suggestions');
    expect(screen.getByRole('option', { name: /publisher/ })).toBeTruthy();
  });

  it('selecting a partial inline agent mention preserves CJK prose after the caret', () => {
    render(<ChatInput variant="welcome" onSend={vi.fn()} />);

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    const caret = '请@pub'.length;
    fireEvent.change(textarea, { target: { value: '请@pub润色' } });
    textarea.setSelectionRange(caret, caret);
    fireEvent.select(textarea);
    fireEvent.click(screen.getByRole('option', { name: /publisher/ }));

    expect(textarea.value).toBe('请润色');
    expect(screen.getByRole('button', { name: '@publisher' })).toBeTruthy();
  });

  it('selecting a partial caret inside a fully typed inline agent name removes the full candidate', () => {
    render(<ChatInput variant="welcome" onSend={vi.fn()} />);

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    const caret = 'Ask @pub'.length;
    fireEvent.change(textarea, { target: { value: 'Ask @publisher' } });
    textarea.setSelectionRange(caret, caret);
    fireEvent.select(textarea);
    fireEvent.click(screen.getByRole('option', { name: /publisher/ }));

    expect(textarea.value).toBe('Ask ');
    expect(screen.getByRole('button', { name: '@publisher' })).toBeTruthy();
  });

  it('keeps a task body typed after a partial leading agent command', () => {
    render(<ChatInput variant="welcome" onSend={vi.fn()} />);

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '@pub 保留这段任务' } });
    fireEvent.click(screen.getByRole('option', { name: /publisher/ }));

    expect(textarea.value).toBe('保留这段任务');
    expect(screen.getByRole('button', { name: '@publisher' })).toBeTruthy();
  });
});

describe('mergeComposerAppend — window.sendPrompt draft merge (C1)', () => {
  it('appends with a newline separator when the draft is non-empty', () => {
    expect(mergeComposerAppend('user was typing', 'widget follow-up')).toBe('user was typing\nwidget follow-up');
  });

  it('uses the addition verbatim when the draft is empty', () => {
    expect(mergeComposerAppend('', 'widget follow-up')).toBe('widget follow-up');
  });

  it('treats a whitespace-only draft as empty (no leading blank line)', () => {
    expect(mergeComposerAppend('   \n  ', 'widget follow-up')).toBe('widget follow-up');
  });

  it('never clobbers the existing draft — the original text is preserved as a prefix', () => {
    const prev = 'important draft I do not want to lose';
    expect(mergeComposerAppend(prev, 'x')).toContain(prev);
  });
});

describe('mergeFileAttachments', () => {
  it('keeps same-name PDFs when their token or path identities differ', () => {
    const merged = mergeFileAttachments(
      [{ id: 'token-a', token: 'token-a'.repeat(6), name: 'plan.pdf' }],
      [
        { id: 'token-b', token: 'token-b'.repeat(6), name: 'plan.pdf' },
        { id: 'path-a', path: '/workspace/a/plan.pdf', name: 'plan.pdf' },
        { id: 'path-b', path: '/workspace/b/plan.pdf', name: 'plan.pdf' },
      ],
    );

    expect(merged.files.map((file) => file.id)).toEqual(['token-a', 'token-b', 'path-a', 'path-b']);
    expect(merged.capped).toBe(false);
  });

  it('deduplicates the same token or same path regardless of basename', () => {
    const merged = mergeFileAttachments(
      [
        { id: 'token-a', token: 'same-token'.repeat(4), name: 'first.pdf' },
        { id: 'path-a', path: '/workspace/a/first.pdf', name: 'first.pdf' },
      ],
      [
        { id: 'token-b', token: 'same-token'.repeat(4), name: 'renamed.pdf' },
        { id: 'path-b', path: '/workspace/a/first.pdf', name: 'copy.pdf' },
      ],
    );

    expect(merged.files.map((file) => file.id)).toEqual(['token-a', 'path-a']);
    expect(merged.capped).toBe(false);
  });

});

const mkDomElement = (overrides: Partial<BrowserElementPayload> = {}) =>
  createDomElementReference({
    tagName: 'DIV',
    id: 'hero',
    classList: ['card'],
    selector: 'div#hero.card',
    outerHTML: '<div id="hero" class="card">same structure</div>',
    text: 'same structure',
    computedStyle: {},
    rect: { x: 0, y: 0, width: 10, height: 10 },
    pageUrl: '/w/index.html',
    pageTitle: 'demo',
    ...overrides,
  });

const mkDocSelection = (text: string, comment?: string) =>
  createDocReference({ path: '/w/doc.md', name: 'doc.md', docType: 'markdown', text, comment });

describe('referenceDedupeKey', () => {
  it('keys dom-element references by their unique id, not by content', () => {
    // Two structurally-identical picks (same outerHTML/page) are deliberate
    // repeat selections and must produce DIFFERENT keys so both survive the
    // dedup pass in the pendingReferences drain effect.
    const a = mkDomElement();
    const b = mkDomElement(); // same payload -> same outerHTML/page, different id
    expect(a.id).not.toBe(b.id);
    expect(referenceDedupeKey(a)).not.toBe(referenceDedupeKey(b));
  });

  it('produces a stable key for the same reference object (guards the once-drain double-add case)', () => {
    const a = mkDomElement();
    expect(referenceDedupeKey(a)).toBe(referenceDedupeKey(a));
  });

  it('keys doc-selection references by path+text+comment, unchanged behavior', () => {
    const a = mkDocSelection('段A', '优化');
    const b = mkDocSelection('段A', '优化');
    // Same content -> same key (doc-selection still dedupes by content).
    expect(referenceDedupeKey(a)).toBe(referenceDedupeKey(b));
    const c = mkDocSelection('段B', '优化');
    expect(referenceDedupeKey(a)).not.toBe(referenceDedupeKey(c));
  });
});

describe('referenceChipLabel', () => {
  it('shows the readable source.name for dom-element, not raw outerHTML', () => {
    const r = mkDomElement({ outerHTML: '<div id="hero" class="card"><span>lots of nested tag soup</span></div>' });
    expect(referenceChipLabel(r)).toBe('div#hero.card');
    expect(referenceChipLabel(r)).not.toContain('<div');
  });

  it('keeps showing the quoted selected text for doc-selection (unchanged)', () => {
    const r = mkDocSelection('本文档用于定义订单…');
    expect(referenceChipLabel(r)).toBe('本文档用于定义订单…');
  });
});
