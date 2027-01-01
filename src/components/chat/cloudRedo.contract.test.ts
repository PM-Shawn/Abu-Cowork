// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />

import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createElement, Fragment, useEffect, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalOffer } from '@/core/cloud/operations';
import { DesignSystemProvider } from '@/components/ds/provider';
import { keepCopyState, readSnapshot } from '@/core/cloud/copyRead';
import { returnMessage } from '@/core/cloud/cloudFollowUp';
import { runFailureText } from '@/core/cloud/runFailure';
import { format, getI18n } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { openCloudHome, ID } from '@/test/cloudHome';
import type { Message } from '@/types';
import { addInput } from '../../../server/src/daemon/inputs';
import { keepMessageFiles, recordMessageFiles } from '../../../server/src/daemon/messageFiles';
import { savedMessages } from '../../../server/src/daemon/startFile';
import { workspaceDirectory } from '../../../server/src/daemon/workspaces';
import { cloudRedoPlace } from './cloudRedo';
import MessageBubble from './MessageBubble';
import { canRedoConversation, useRedoTurn, type RedoOutcome, type RedoRequest } from './redoTurn';

const disk = await vi.hoisted(async () => (await import('@/test/cloudDeskFiles')).newDesk());
vi.mock('@/core/cloud/connection', async (original) => {
  const actual = await original<typeof import('@/core/cloud/connection')>();
  const { deskConnection } = await import('@/test/cloudDeskFiles');
  return { ...actual, cloudConnection: deskConnection(disk, actual.CloudConnection) };
});
vi.mock('@/core/session/conversationFsRenderer', async () => ({ rendererConversationFs: (await import('@/test/cloudDeskFiles')).deskFiles(disk) }));
vi.mock('@/core/agent/agentLoopRunner', () => ({ findHandoffRunSessions: () => [], runAgentLoopDispatched: vi.fn() }));
// A test reads the conversation itself, when it means the page to show it.
vi.mock('@/core/cloud/handoff', async original => ({ ...await original<typeof import('@/core/cloud/handoff')>(), followConversationLines: async () => {} }));

const sha256 =(text: string) => createHash('sha256').update(text).digest('hex');
const LEDGER: { id: string; role: string; content: string; loopId: string }[] = ['1', '2', '3'].flatMap(n => [
  { id: `m${n}`, role: 'user', content: `Words of m${n}`, loopId: `r${n}` },
  { id: `a${n}`, role: 'assistant', content: `Reply ${n}`, loopId: `r${n}` },
]);

/** Editing and regenerating in a cloud conversation, from the page to the server's folder. Only the worker is a stand-in. */
describe('redoing a turn in the cloud', { timeout: 60_000 }, () => {
  let home: Awaited<ReturnType<typeof openCloudHome>>;
  let folder: string;
  let redo: (request: RedoRequest) => Promise<RedoOutcome>;
  const onCommit = vi.fn();
  const start = vi.fn(async () => undefined);
  const t = () => getI18n();

  const show = (...rows: ReactElement[]) => render(createElement(Fragment, null, ...rows), { wrapper: DesignSystemProvider });

  function Harness() {
    const { redo: current, dialog } = useRedoTurn();
    useEffect(() => { redo = current; }, [current]);
    return dialog;
  }

  beforeEach(async () => {
    onCommit.mockClear();
    start.mockClear();
    home = await openCloudHome(disk);
    folder = workspaceDirectory(home.cloud.store.dataDir, 'empty', ID);
    home.cloud.store.db.prepare('INSERT INTO conversation_heads(conversation_id, seq) VALUES(?, 4)').run(ID);
    home.said(...LEDGER);
    show(createElement(Harness));
  });
  afterEach(async () => {
    cleanup();
    await home.close();
  });

  /** The page reads the conversation as the server has it. */
  async function read() {
    const { items } = await disk.connection.on(home.line).call('conversations.list', {});
    useCloudTaskStore.getState().setConversations(items, disk.connection.getSnapshot(), [], home.line.dataEpoch);
    const snapshot = await readSnapshot(disk.connection.on(home.line).call, ID);
    if (!snapshot || snapshot === 'gone') throw new Error('The server has the conversation');
    keepCopyState(home.line, ID, snapshot);
    const messages = savedMessages(home.cloud.store, ID) as Message[];
    useChatStore.setState(state => ({
      activeConversationId: ID,
      conversations: { ...state.conversations, [ID]: { id: ID, title: 'Notes', createdAt: 1, updatedAt: 2, status: 'idle', readOnly: true, messages } },
    }));
  }

  const request = (entry: RedoRequest['entry'], from: string, words = `Words of ${from}`, more: Partial<RedoRequest['asked']> = {}): RedoRequest => ({
    conversationId: ID, entry, cutMessageId: from, messageIds: [from], asked: { words, route: text => text, ...more }, canProceed: () => false, onCommit, start,
  });
  const at = (path: string) => join(folder, path);
  const text = (path: string) => (existsSync(at(path)) ? readFileSync(at(path), 'utf8') : undefined);
  const shown = () => savedMessages(home.cloud.store, ID).map(({ id }) => id);
  const added = () => home.cloud.store.db.prepare("SELECT message_id AS id, body, attachments FROM inputs WHERE conversation_id = ? AND brought_by ->> '$.kind' = 'rerun'").all(ID)
    .map(({ id, body, attachments }) => ({
      id: String(id), words: (JSON.parse(String(body)) as { content: string }).content, files: (JSON.parse(String(attachments)) as { name: string }[]).map(({ name }) => name),
    }));
  const offers = () => home.desk.act<LocalOffer[]>('operations.offers').filter(({ accepted }) => !accepted);
  const dialog = () => screen.findByTestId('redo-turn-dialog');
  const press = async (name: string) => fireEvent.click(within(await dialog()).getByRole('button', { name }));

  function put(path: string, content: string) {
    mkdirSync(dirname(at(path)), { recursive: true });
    writeFileSync(at(path), content);
  }

  /** The turn `runId` gives each path its text, or removes it for null. */
  async function turn(runId: string, files: Record<string, string | null>) {
    home.cloud.store.db.prepare("INSERT INTO runs(id, conversation_id, source, state, ended_at) VALUES(?, ?, 'user', 'finished', 1)").run(runId, ID);
    const records = home.cloud.service.turnRecords;
    await records.begin(ID, runId);
    for (const [path, content] of Object.entries(files)) {
      await records.capture(ID, runId, `/workspace/${path}`);
      if (content === null) rmSync(at(path));
      else put(path, content);
    }
    await records.settle(ID, runId);
  }
  async function changed() {
    put('report.md', 'first');
    put('gone.md', 'kept words');
    await turn('r2', { 'report.md': 'second', 'made.md': 'new' });
    await turn('r3', { 'report.md': 'third', 'gone.md': null });
    await read();
  }

  /** A message of the person that ran on the server, with its files. */
  function ran(messageId: string, files: Record<string, string>) {
    const { store } = home.cloud;
    addInput(store, ID, {
      messageId, source: 'user', hidden: false, content: `Words of ${messageId}`, timestamp: 1,
      attachments: Object.entries(files).map(([name, content]) => ({ name, size: Buffer.byteLength(content), sha256: sha256(content) })),
      broughtBy: { deviceId: home.line.deviceId, requestId: randomUUID(), kind: 'send' },
    });
    store.db.prepare("UPDATE inputs SET state='ended', fact='finished', ran_in=?, body=NULL WHERE conversation_id=? AND message_id=?").run(ID, ID, messageId);
    for (const [name, content] of Object.entries(files)) {
      const path = `.abu-attachments/${messageId}/${name}`;
      put(path, content);
      store.db.prepare("INSERT INTO file_manifests (workspace_id, path, kind, size, sha256, mtime, executable) VALUES (?, ?, 'file', ?, ?, 1, 0)")
        .run(ID, path, Buffer.byteLength(content), sha256(content));
    }
    recordMessageFiles(store, ID, messageId, null);
    keepMessageFiles(store, ID, messageId);
  }
  const reference = (messageId: string, name: string) => `[Attachment: \`/workspace/.abu-attachments/${messageId}/${name}\`]`;

  it('sends an edited last message at once, and the server runs it in place of the old one', async () => {
    await read();
    await expect(redo(request('edit-resend', 'm3', 'Better words', { route: words => `/draw ${words}` }))).resolves.toBe('started');
    expect(onCommit).toHaveBeenCalledOnce();
    await home.noRecords();
    expect(added()).toEqual([{ id: expect.any(String), words: '/draw Better words', files: [] }]);
    expect(shown().slice(0, 4)).toEqual(['m1', 'a1', 'm2', 'a2']);
    expect(shown()).not.toContain('m3');
    expect(offers()).toEqual([]);
    expect(home.notices()).toEqual([]);
    expect(start).not.toHaveBeenCalled();
  });

  it('asks before later turns leave, and a no changes nothing', async () => {
    await read();
    const outcome = redo(request('regenerate', 'm2'));
    expect(await dialog()).toHaveTextContent(format(t().chat.redoLaterTurns, { count: 1 }));
    await press(t().common.cancel);
    await expect(outcome).resolves.toBe('cancelled');
    expect(shown()).toHaveLength(6);
    expect(home.network.asked).not.toContain('tasks.rerun');
  });

  it('gives the files back and keeps the question until the server has answered', async () => {
    await changed();
    const arrives = Promise.withResolvers<void>();
    home.network.before['tasks.rerun'] = () => arrives.promise;
    const outcome = redo(request('edit-resend', 'm2', 'Better words'));
    const question = await dialog();
    expect(within(question).getByRole('checkbox', { name: t().chat.redoRestoreFiles })).toBeChecked();
    const { undoActionDelete, undoActionPutBack, undoActionWriteBefore } = t().chat;
    for (const file of [`report.md${undoActionWriteBefore}`, `made.md${undoActionDelete}`, `gone.md${undoActionPutBack}`]) expect(question).toHaveTextContent(file);
    await press(t().chat.redoEditConfirm);
    await vi.waitFor(() => expect(home.network.asked).toContain('tasks.rerun'));
    expect(onCommit).not.toHaveBeenCalled();
    expect(within(question).getByRole('button', { name: t().chat.redoEditConfirm })).toHaveAttribute('aria-disabled', 'true');

    arrives.resolve();
    await expect(outcome).resolves.toBe('started');
    expect(onCommit).toHaveBeenCalledOnce();
    expect([text('report.md'), text('made.md'), text('gone.md')]).toEqual(['first', undefined, 'kept words']);
    expect(added()).toHaveLength(1);
  });

  it('leaves the files as they are when the person takes the tick away', async () => {
    await changed();
    const outcome = redo(request('regenerate', 'm2'));
    fireEvent.click(within(await dialog()).getByRole('checkbox', { name: t().chat.redoRestoreFiles }));
    await press(t().chat.redoRegenerateConfirm);
    await expect(outcome).resolves.toBe('started');
    await home.noRecords();
    expect([text('report.md'), text('made.md'), text('gone.md')]).toEqual(['third', 'new', undefined]);
    expect(added()).toHaveLength(1);
  });

  describe('of a task this computer sent files for, without a folder', () => {
    beforeEach(() => {
      home.cloud.store.db.prepare("UPDATE conversations SET workspace_kind = 'upload', workspace_id = id, origin_device_id = ?, write_back_pending = 1 WHERE id = ?").run(home.line.deviceId, ID);
      folder = workspaceDirectory(home.cloud.store.dataDir, 'upload', ID);
    });
    const restores = () => home.cloud.store.db.prepare('SELECT state FROM rerun_restores').all().map(({ state }) => state);

    it('tells the server once its files are back, also after the application was opened again', async () => {
      await changed();
      const outcome = redo(request('regenerate', 'm2'));
      expect(await dialog()).toHaveTextContent(`made.md${t().chat.undoActionDelete}`);
      home.network.before['rerun.restored'] = () => new Promise(() => {});
      await press(t().chat.redoRegenerateConfirm);
      await expect(outcome).resolves.toBe('started');
      await vi.waitFor(() => expect(home.network.asked).toContain('rerun.restored'));
      expect([text('report.md'), text('made.md'), text('gone.md')]).toEqual(['first', undefined, 'kept words']);
      expect(restores()).toEqual(['awaitingComputer']);

      await home.reopen();
      await home.connected();
      await home.noRecords();
      expect(restores()).toEqual([]);
      expect(added()).toHaveLength(1);
      expect(home.notices()).toEqual([]);
    });

    it('asks nothing about files when the person keeps them', async () => {
      await changed();
      const outcome = redo(request('regenerate', 'm2'));
      fireEvent.click(within(await dialog()).getByRole('checkbox', { name: t().chat.redoRestoreFiles }));
      await press(t().chat.redoRegenerateConfirm);
      await expect(outcome).resolves.toBe('started');
      await home.noRecords();
      expect(text('report.md')).toBe('third');
      expect(restores()).toEqual([]);
      expect(home.network.asked).not.toContain('rerun.restored');
    });
  });

  it('asks again with the new plan when a file has changed since the question', async () => {
    await changed();
    const outcome = redo(request('edit-resend', 'm2', 'Better words'));
    await dialog();
    put('report.md', 'by hand');
    await press(t().chat.redoEditConfirm);
    await waitFor(() => expect(screen.getByTestId('redo-turn-wont')).toHaveTextContent('report.md'), { timeout: 10_000 });
    expect(onCommit).not.toHaveBeenCalled();
    expect(shown()).toHaveLength(6);
    expect(home.notices()).toEqual([]);
    expect(offers()).toEqual([]);

    await waitFor(() => expect(cloudRedoPlace(ID)).toBeDefined());
    await press(t().chat.redoEditConfirm);
    await expect(outcome).resolves.toBe('started');
    expect([text('report.md'), text('gone.md')]).toEqual(['by hand', 'kept words']);
    expect(added()).toHaveLength(1);
  });

  it('keeps an edit as a message of the person when the conversation has changed, and a repeat leaves nothing', async () => {
    await read();
    const change = () => home.cloud.store.db.prepare('UPDATE conversations SET content_revision = content_revision + 1 WHERE id = ?').run(ID);
    home.network.before['tasks.rerun'] = () => { change(); };
    await redo(request('edit-resend', 'm3', 'Better words'));
    await home.noRecords();
    expect(home.notices()).toEqual([t().cloud.rerunChanged]);
    expect(offers()).toMatchObject([{ task: { text: 'Better words' } }]);
    expect(shown()).toHaveLength(6);

    await read();
    home.network.before['tasks.rerun'] = () => { change(); };
    await redo(request('regenerate', 'm3'));
    await home.noRecords();
    expect(offers()).toHaveLength(1);
    expect(added()).toEqual([]);
  });

  it('reads a conversation again that has changed since the page showed it, and asks nothing', async () => {
    await read();
    home.cloud.store.db.prepare('UPDATE conversation_heads SET seq = seq + 1 WHERE conversation_id = ?').run(ID);
    await expect(redo(request('regenerate', 'm2'))).resolves.toBe('cancelled');
    expect(home.notices()).toEqual([t().cloud.rerunChanged]);
    expect(screen.queryByTestId('redo-turn-dialog')).toBeNull();
    expect(home.network.asked).not.toContain('tasks.rerun');
  });

  it('goes on without the page after a lost answer, and runs once', async () => {
    await changed();
    home.network.lost = 'tasks.rerun';
    const outcome = redo(request('edit-resend', 'm2', 'Better words'));
    await press(t().chat.redoEditConfirm);
    await expect(outcome).resolves.toBe('started');
    await home.online();
    await home.noRecords();
    expect(added()).toHaveLength(1);
    expect(offers()).toEqual([]);
    expect(text('report.md')).toBe('first');
  });

  it('sends the request after the application was opened again', async () => {
    await read();
    home.network.before['tasks.rerun'] = () => new Promise<void>(() => {});
    await redo(request('edit-resend', 'm3', 'Better words'));
    await vi.waitFor(() => expect(home.network.asked).toContain('tasks.rerun'));
    await home.reopen();
    await home.connected();
    await home.noRecords();
    expect(added()).toEqual([{ id: expect.any(String), words: 'Better words', files: [] }]);
  });

  it('gives an edit back that the person withdraws before it arrives, and the conversation stays', async () => {
    await read();
    home.network.before['tasks.rerun'] = () => new Promise<void>(() => {});
    await redo(request('edit-resend', 'm3', 'Better words'));
    await vi.waitFor(() => expect(home.network.asked).toContain('tasks.rerun'));
    await returnMessage(useCloudTaskStore.getState().messages[ID][0]);
    await home.noRecords();
    expect(shown()).toHaveLength(6);
    expect(added()).toEqual([]);
    expect(offers()).toMatchObject([{ task: { text: 'Better words' } }]);
  });

  describe('the files of the message', () => {
    it('keeps the ones the edited words still name, each under a name of its own', async () => {
      ran('m2', { 'plan.txt': 'plan', 'old.txt': 'old' });
      ran('s2', { 'plan.txt': 'later plan' });
      await read();
      const outcome = redo(request('edit-resend', 'm2', `Compare\n${reference('m2', 'plan.txt')}\n\nWith this\n${reference('s2', 'plan.txt')}`));
      await press(t().chat.redoEditConfirm);
      await expect(outcome).resolves.toBe('started');
      await home.noRecords();
      const [{ id, words, files }] = added();
      expect(words).toBe('Compare\n\nWith this');
      expect(files).toHaveLength(2);
      expect(files.map(name => text(`.abu-attachments/${id}/${name}`)).sort()).toEqual(['later plan', 'plan']);
      expect(home.network.asked).not.toContain('uploads.begin');
    });

    it('sends the pictures the message had before the conversation went to the cloud', async () => {
      await read();
      const picture = join(home.desk.folder('Pictures'), 'chart.png');
      writeFileSync(picture, 'pixels');
      await redo(request('edit-resend', 'm3', 'Look', { images: [{ id: 'one', data: 'cGl4ZWxz', mediaType: 'image/png', filePath: picture }] }));
      await home.noRecords();
      const [{ id, files }] = added();
      expect(files).toEqual(['chart.png']);
      expect(text(`.abu-attachments/${id}/chart.png`)).toBe('pixels');
    });

    it('says so when a file is gone from the cloud', async () => {
      ran('m3', { 'plan.txt': 'plan' });
      await read();
      rmSync(at('.abu-attachments/m3/plan.txt'));
      await redo(request('regenerate', 'm3', `Read\n${reference('m3', 'plan.txt')}`));
      await home.noRecords();
      expect(home.notices()).toEqual([t().cloud.rerunFilesGone]);
      expect(shown()).toHaveLength(6);
      expect(offers()).toEqual([]);
    });
  });

  describe('the rows of the page', () => {
    const bubble = (id: string) => createElement(MessageBubble, { message: useChatStore.getState().conversations[ID].messages.find(message => message.id === id)! });
    const button = (name: string) => screen.queryByRole('button', { name });

    it('keeps the edited words in the editor when the files cannot go back, and closes it once the server has the message', async () => {
      put('made/new.md', 'old');
      await turn('r2', { 'made/new.md': 'new' });
      await read();
      vi.spyOn(console, 'error').mockImplementation(() => {});
      show(bubble('m2'));
      fireEvent.click(button(t().chat.edit)!);
      const editor = screen.getByRole('textbox');
      fireEvent.change(editor, { target: { value: 'Better words' } });
      const send = async () => {
        fireEvent.click(button(t().chat.saveAndResend)!);
        await press(t().chat.redoEditConfirm);
      };

      chmodSync(at('made'), 0o500);
      await send();
      await vi.waitFor(() => expect(home.notices()).toEqual([format(t().chat.undoPartialNotice, { done: 0, notDone: 1 })]), { timeout: 10_000 });
      chmodSync(at('made'), 0o700);
      await home.noRecords();
      expect(editor).toBeInTheDocument();
      expect(editor).toHaveValue('Better words');
      expect(text('made/new.md')).toBe('new');
      expect(offers()).toEqual([]);

      await waitFor(() => expect(cloudRedoPlace(ID)).toBeDefined());
      await waitFor(() => expect(screen.queryByTestId('redo-turn-dialog')).toBeNull());
      await send();
      await waitFor(() => expect(editor).not.toBeInTheDocument(), { timeout: 10_000 });
      await home.noRecords();
      expect(text('made/new.md')).toBe('old');
      expect(added()).toMatchObject([{ words: 'Better words' }]);
    });

    it('offers editing, regenerating and retrying where the server can, and keeps what else a row offers', async () => {
      await read();
      show(bubble('m3'), bubble('a3'));
      expect(button(t().chat.edit)).toBeInTheDocument();
      expect(button(t().chat.regenerate)).toBeInTheDocument();
      const copies = screen.getAllByRole('button', { name: t().chat.copy}).length;
      act(() => useCloudTaskStore.setState(({ conversations }) => ({ conversations: { [ID]: { ...conversations[ID], status: 'running' } } })));
      expect(button(t().chat.edit)).toBeNull();
      expect(button(t().chat.regenerate)).toBeNull();
      expect(screen.getAllByRole('button', { name: t().chat.copy})).toHaveLength(copies);
    });

    it('asks a failed turn again from its retry', async () => {
      home.said(...LEDGER.slice(0, 4), { ...LEDGER[4], runState: 'failed', runError: 'Rejected' } as never);
      await read();
      show(bubble('m3'));
      fireEvent.click(button(t().chat.runRetry)!);
      await vi.waitFor(() => expect(added()).toMatchObject([{ words: 'Words of m3' }]), { timeout: 10_000 });
      await home.noRecords();
      expect(shown()).not.toContain('m3');
    });

    it('asks about the files a failed run changed before it goes again, as soon as the state of the run says that it failed', async () => {
      put('report.md', 'first');
      await turn('r3', { 'report.md': 'marked' });
      await read();
      const message = useChatStore.getState().conversations[ID].messages.find(({ id }) => id === 'm3')!;
      show(createElement(MessageBubble, { message, failedRun: { reason: 'environmentLost' } }));
      expect(screen.getByRole('alert')).toHaveTextContent(`${t().chat.runFailed}${runFailureText('environmentLost')}`);
      fireEvent.click(button(t().chat.runRetry)!);
      expect(await dialog()).toHaveTextContent(`report.md${t().chat.undoActionWriteBefore}`);
      await press(t().chat.redoRetryConfirm);
      await vi.waitFor(() => expect(added()).toMatchObject([{ words: 'Words of m3' }]), { timeout: 10_000 });
      await home.noRecords();
      expect(text('report.md')).toBe('first');
      expect(shown()).not.toContain('m3');
    });

    it('offers no redo of a message that asks for an image edit', async () => {
      await read();
      useChatStore.setState(state => {
        const conversation = state.conversations[ID];
        const messages = conversation.messages.map(message => (message.id === 'm3' ? { ...message, imageEditRequest: { id: 'edit' } as never } : message));
        return { conversations: { [ID]: { ...conversation, messages } } };
      });
      show(bubble('m3'), bubble('a3'));
      expect(button(t().chat.edit)).toBeNull();
      expect(button(t().chat.regenerate)).toBeNull();
    });
  });

  it('is offered only at rest, on the connection that has read the conversation', async () => {
    expect(canRedoConversation(ID)).toBe(false);
    await read();
    expect(canRedoConversation(ID)).toBe(true);
    const { conversations, goals, messages } = useCloudTaskStore.getState();
    const listed = conversations[ID];
    for (const more of [
      { status: 'running' }, { status: 'waiting' }, { queuedInputs: [{ id: 'q', text: 'later', timestamp: 1 }] }, { listRevision: -1 },
      { compaction: { state: 'running' } }, { locationCurrent: false }, { location: 'device' },
    ]) {
      useCloudTaskStore.setState({ conversations: { [ID]: { ...listed, ...more } as typeof listed } });
      expect(canRedoConversation(ID), JSON.stringify(more)).toBe(false);
    }
    useCloudTaskStore.setState({ conversations, goals: { [ID]: { state: { phase: 'active' }, activation: null } as never } });
    expect(canRedoConversation(ID)).toBe(false);
    const kept = (state: string) => ({ [ID]: [{ messageId: 'kept', origin: { line: home.line, conversationId: ID }, state } as never] });
    useCloudTaskStore.setState({ goals, messages: kept('accepted') });
    expect(canRedoConversation(ID)).toBe(false);
    useCloudTaskStore.setState({ messages: kept('offered') });
    expect(canRedoConversation(ID)).toBe(true);
    useCloudTaskStore.setState({ messages });
    home.offline();
    await vi.waitFor(() => expect(canRedoConversation(ID)).toBe(false));
  });
});
