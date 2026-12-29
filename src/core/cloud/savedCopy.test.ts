// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { InputRecord } from '@abu/protocol';
import { drainQueuedInputs } from '@/core/agent/userInputQueue';
import { createGoal } from '@/core/goal/goalTransitions';
import { flushIndex, flushWrites, loadIndex, loadMessages, removeIndexEntry, updateIndexEntry } from '@/core/session/conversationStorage';
import type { ConversationMeta } from '@/core/session/conversationWriter';
import { format, getI18n } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { clearAllComposerDrafts, getComposerDraftKey, readComposerDraft, updateComposerDraft } from '@/stores/composerDraftStore';
import { LINE, newOperation, uuid } from '@/test/cloudOperations';
import { operationDesk } from '@/test/operationDesk';
import type { Message } from '@/types';
import { joinPath } from '@/utils/pathUtils';
import { invokeCloud } from './bridge';
import { useHandoffStore } from './handoffStore';
import type { LocalOffer, OpenCopy } from './operations';
import { saveBeforeReplacing, saveCopy, saveLeftConversations } from './savedCopy';

const disk = await vi.hoisted(async () => (await import('@/test/cloudDeskFiles')).newDesk());
vi.mock('@/core/session/conversationFsRenderer', async () => ({ rendererConversationFs: (await import('@/test/cloudDeskFiles')).deskFiles(disk) }));
vi.mock('@/core/agent/agentLoopRunner', () => ({ findHandoffRunSessions: () => [], runAgentLoopDispatched: vi.fn() }));

const RESTORED = { ...LINE, dataEpoch: 'data-2' };
const ROOT = '/Users/testuser/.abu/conversations';
const NOTHING = { messages: [], inputs: [] };
let round = 0;

describe('a copy of what other server data had', () => {
  let desk: ReturnType<typeof operationDesk>;
  /** The conversation of this test. */
  let id: string;
  const messages = (): Message[] => [
    { id: `${id}-a`, role: 'user', content: 'Collect the notes', timestamp: 1, loopId: 'first', runState: 'completed' },
    { id: `${id}-b`, role: 'assistant', content: 'Collected.', timestamp: 2, loopId: 'first' },
    { id: `${id}-c`, role: 'user', content: 'Then the chart', timestamp: 3, loopId: 'second', runState: 'running' },
  ];
  const ids = () => messages().map(message => message.id);
  const offers = () => desk.act<LocalOffer[]>('operations.offers');
  const entries = async () => (await loadIndex()).entries;
  const copies = async () => Object.values(await entries()).filter(entry => entry.savedCopy);
  const title = () => format(getI18n().cloudRun.localCopyTitle, { title: 'Notes' });

  async function shows(content: Message[], more: Partial<ConversationMeta> = {}) {
    const entry: ConversationMeta = {
      id, title: 'Notes', createdAt: 1, updatedAt: 3, messageCount: content.length, readOnly: true, shownFrom: LINE, ...more,
    };
    disk.fs.atomicWriteText(`${ROOT}/${id}/messages.jsonl`, content.map(message => `${JSON.stringify(message)}\n`).join(''));
    await updateIndexEntry(entry);
    await flushIndex();
    useChatStore.setState({ conversationIndex: { [id]: entry }, conversations: {}, activeConversationId: null });
    return entry;
  }
  /** A message of the conversation that other server data left to the person. */
  async function leaves(n: number, text: string) {
    const messageId = `left-${id}-${n}`;
    await invokeCloud('inputs.save', { ...LINE, conversationId: id, localConversationId: id, inputs: [{ id: messageId, text, timestamp: n }] });
    const task = { conversationId: id, content: text, timestamp: n, text, imagePaths: [], filePaths: [], folderPath: null };
    desk.pairedWith(RESTORED);
    desk.act('operations.leaveLine', { localConversationId: id, drafts: [{ opId: uuid(n), messageId, task }] });
  }
  /** The page after the application was closed and opened again. */
  async function reopen() {
    await desk.restart();
    useChatStore.setState({ conversationIndex: structuredClone(await entries()), conversations: {}, activeConversationId: null });
    clearAllComposerDrafts();
  }

  beforeEach(async () => {
    const { createMemoryConversationFs } = await import('@/test/conversationWriterMemoryFs');
    disk.fs = createMemoryConversationFs();
    desk = operationDesk(LINE);
    id = `notes-${round += 1}`;
    for (const entry of Object.keys(await entries())) await removeIndexEntry(entry);
    useCloudTaskStore.setState({ links: {}, conversations: {}, goals: {}, copies: {}, deletions: {}, deletedHere: {} });
    useHandoffStore.setState({ conversations: {}, sent: {}, serverConversations: {}, writableOn: {}, moveBacks: {}, handOvers: {} });
    clearAllComposerDrafts();
    drainQueuedInputs(id);
  });

  it('holds every message in its order, and says why the last one has no result', async () => {
    const results = (conversationId: string) => joinPath(desk.home, 'conversations', conversationId, 'outputs/table.csv');
    await shows([...messages().slice(0, 1), { ...messages()[1], content: `Saved as ${results(id)}` }, messages()[2]], { goal: undefined });
    await saveBeforeReplacing(id, RESTORED, { messages: ids().slice(0, 1), inputs: [] });
    const [copy, ...others] = await copies();
    expect(others).toEqual([]);
    expect(copy).toMatchObject({ title: title(), readOnly: false, savedCopy: true, messageCount: 3 });
    for (const field of ['shownFrom', 'savedAs', 'localOnly']) expect(copy).not.toHaveProperty(field);
    const saved = await loadMessages(copy.id, { strictRead: true });
    expect(saved.map(message => message.id)).toEqual(ids());
    expect(saved[1].content).toBe(`Saved as ${results(copy.id)}`);
    expect(saved[2]).toMatchObject({ runState: 'interrupted', runInterruptCause: 'backupRestored' });
    // The conversation itself is not touched, and remembers its copy.
    expect((await entries())[id]).toMatchObject({ title: 'Notes', readOnly: true, savedAs: copy.id });
    expect(await desk.act('operations.copies')).toEqual([]);
  });

  it('says that the connection to the server is gone when this computer has another server, or none', async () => {
    await shows(messages());
    await saveCopy(id, { present: null, all: true });
    const [copy] = await copies();
    expect((await loadMessages(copy.id, { strictRead: true }))[2]).toMatchObject({ runInterruptCause: 'connectionLost' });
  });

  it('is not made while nothing is lost', async () => {
    await shows(messages());
    await saveBeforeReplacing(id, RESTORED, { messages: ['earlier', ...ids()], inputs: [] });
    await saveBeforeReplacing(id, LINE, NOTHING);
    await saveLeftConversations(RESTORED);
    await saveLeftConversations(null);
    expect(await copies()).toEqual([]);
    // What the computer writes itself is its own.
    await shows(messages(), { readOnly: false });
    await saveBeforeReplacing(id, RESTORED, NOTHING);
    expect(await copies()).toEqual([]);
  });

  it('is made when the same messages have another order', async () => {
    await shows(messages());
    await saveBeforeReplacing(id, RESTORED, { messages: [...ids()].reverse(), inputs: [] });
    expect(await copies()).toHaveLength(1);
  });

  it('is made once, and gets what waits later', async () => {
    await shows(messages());
    await leaves(1, 'Send this');
    await saveLeftConversations(RESTORED);
    const [copy] = await copies();
    await saveBeforeReplacing(id, RESTORED, NOTHING);
    await saveLeftConversations(RESTORED);
    await leaves(2, 'And this');
    await saveLeftConversations(RESTORED);
    expect((await copies()).map(entry => entry.id)).toEqual([copy.id]);
    expect((await offers()).map(({ task, aside }) => [task.conversationId, task.text, aside])).toEqual([
      [copy.id, 'Send this', true], [copy.id, 'And this', true],
    ]);
  });

  it('keeps the messages that waited on the server and that the server lost', async () => {
    await shows(messages());
    const record = { ...(newOperation('followUp', 1).params.record as InputRecord), conversationId: id, body: { content: 'Words of P', timestamp: 4 },
      attachments: [{ name: 'table.csv', size: 3, sha256: 'a'.repeat(64) }] };
    const rows = [record, { ...record, messageId: 'known' }, { ...record, messageId: 'ended' }];
    useCloudTaskStore.setState({ copies: { [id]: {
      line: LINE, records: rows,
      positions: rows.map(({ messageId }, position) => ({ messageId, position, state: messageId === 'ended' ? 'ended' : 'queued' })),
    } } } as never);
    await saveBeforeReplacing(id, RESTORED, { messages: ids(), inputs: ['known'] });
    const [copy] = await copies();
    expect(await offers()).toMatchObject([{
      origin: { line: LINE, conversationId: id }, aside: true,
      task: { conversationId: copy.id, text: 'Words of P', missing: ['table.csv'], record: { messageId: 'P', fact: 'mayHaveRun', ranIn: id } },
    }]);
  });

  it('has the unfinished goal, paused', async () => {
    const created = createGoal(undefined, { id: 'goal', objective: 'Finish the report', maxRounds: 3, now: 1 });
    if (!created.ok) throw new Error(created.error);
    const { goal } = created;
    await shows(messages(), { goal });
    await saveLeftConversations(RESTORED);
    const [copy] = await copies();
    expect(copy.goal).toMatchObject({ objective: 'Finish the report', phase: 'paused' });
    expect(copy.goal!.id).not.toBe(goal.id);
    expect((await entries())[id].goal).toMatchObject({ phase: 'active' });
  });

  it('takes the words of the message field along', async () => {
    await shows(messages());
    updateComposerDraft(getComposerDraftKey(id), before => ({ ...before, text: 'Half a sentence' }));
    await saveLeftConversations(null);
    const [copy] = await copies();
    expect(await offers()).toMatchObject([{ aside: true, task: { conversationId: copy.id, text: 'Half a sentence' } }]);
    expect(readComposerDraft(getComposerDraftKey(id)).text).toBe('');
  });

  it('comes into view in the place of a conversation that leaves', async () => {
    await shows(messages());
    useChatStore.setState({ activeConversationId: id });
    await saveCopy(id, { present: RESTORED, all: true });
    const [copy] = await copies();
    expect(useChatStore.getState().activeConversationId).toBe(copy.id);
    expect(useChatStore.getState().conversations[copy.id]).toMatchObject({ savedCopy: true, readOnly: false, status: 'idle' });
  });

  /** What fails in the first attempt, as closing the application there would leave it. */
  const fails = {
    'before its files are copied': () => failsOnce('file.copyConversation'),
    'before it is in the list': () => { disk.fullDisk.add(`${ROOT}/index.json`); },
    'before the messages go over': () => failsOnce('operations.closeCopy'),
  };
  function failsOnce(name: string) {
    const shell = globalThis as unknown as { __ABU_SHELL__: { cloud(action: string, request: object): Promise<unknown> } };
    const { cloud } = shell.__ABU_SHELL__;
    let failed = false;
    shell.__ABU_SHELL__.cloud = async (action, request) => {
      if (action !== name || failed) return cloud(action, request);
      failed = true;
      return { ok: false, error: { code: 'internal', message: 'The application was closed' } };
    };
  }
  it.each(Object.keys(fails) as (keyof typeof fails)[])('goes on as the same copy when it was interrupted %s', async (position) => {
    await shows(messages());
    await leaves(1, 'Send this');
    fails[position]();
    await expect(saveLeftConversations(RESTORED)).rejects.toThrow();
    const [{ copyId }] = await desk.act<OpenCopy[]>('operations.copies');
    expect((await offers()).map(({ task }) => task.conversationId)).toEqual([id]);
    await flushWrites();
    await reopen();
    await saveLeftConversations(RESTORED);
    expect((await copies()).map(entry => entry.id)).toEqual([copyId]);
    expect((await loadMessages(copyId, { strictRead: true })).map(message => message.id)).toEqual(ids());
    expect((await offers()).map(({ task }) => [task.conversationId, task.text])).toEqual([[copyId, 'Send this']]);
    expect(await desk.act('operations.copies')).toEqual([]);
  });
});
