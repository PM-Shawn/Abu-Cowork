import { beforeEach, describe, expect, it, vi } from 'vitest';
import { drainQueuedInputs, getQueuedInputs, restoreDequeuedUserInput } from '@/core/agent/userInputQueue';
import { updateIndexEntry } from '@/core/session/conversationStorage';
import { getI18n } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';
import { LINE, newOperation } from '@/test/cloudOperations';
import { operationDesk } from '@/test/operationDesk';
import { invokeCloud } from './bridge';
import type { PairedServer } from './client';
import { setWritableOn, useHandoffStore } from './handoffStore';
import { leaveOtherLines } from './leftLine';
import type { LocalOffer, NewOperation, Operation, OperationKind } from './operations';
import { queued } from './opRunner';
import type { LocalInput } from './pendingOps';

const disk = await vi.hoisted(async () => (await import('@/test/cloudDeskFiles')).newDesk());
vi.mock('@/core/session/conversationFsRenderer', async () => ({ rendererConversationFs: (await import('@/test/cloudDeskFiles')).deskFiles(disk) }));
vi.mock('@/core/agent/agentLoopRunner', () => ({ findHandoffRunSessions: () => [], runAgentLoopDispatched: vi.fn() }));

const SERVER = { serverId: LINE.serverId, deviceId: LINE.deviceId } as PairedServer;
const RESTORED = { server: SERVER, dataEpoch: 'data-2' };
const UNPAIRED = { server: null };
const task = (conversationId: string) => ({
  conversationId, content: 'Words of P', timestamp: 1, text: 'Words of P', imagePaths: [], filePaths: [], folderPath: null,
});

describe('what is left of other server data', () => {
  let desk: ReturnType<typeof operationDesk>;
  const offers = () => desk.act<LocalOffer[]>('operations.offers');
  const place = (id: string) => ({ ...LINE, conversationId: id, localConversationId: id });
  /** The messages that came with the conversation from the server and wait here, in the queue as well. */
  async function wait(id: string, ...messageIds: string[]) {
    await invokeCloud('inputs.save', { ...place(id), inputs: messageIds.map((messageId, n) => ({ id: messageId, text: `Words of ${messageId}`, timestamp: n })) });
    for (const row of await invokeCloud<LocalInput[]>('inputs.list', {})) if (row.localConversationId === id) restoreDequeuedUserInput(id, queued(row), true);
  }
  /** This computer reached other server data, or has no server any more. */
  async function leave(now: typeof RESTORED | typeof UNPAIRED) {
    desk.pairedWith('dataEpoch' in now ? { ...LINE, dataEpoch: now.dataEpoch } : null);
    await leaveOtherLines(() => now);
  }
  function open(kind: OperationKind, n: number, more: Partial<NewOperation> & { conversation?: string } = {}): Operation {
    const [op] = desk.open(newOperation(kind, n, more)) as unknown as Operation[];
    return op;
  }

  beforeEach(async () => {
    const { createMemoryConversationFs } = await import('@/test/conversationWriterMemoryFs');
    disk.fs = createMemoryConversationFs();
    desk = operationDesk(LINE);
    useChatStore.setState({ conversations: {}, conversationIndex: {}, activeConversationId: null });
    useCloudTaskStore.setState({ links: {}, conversations: {}, deletions: {}, deletedHere: {}, messages: {}, asking: {} });
    useHandoffStore.setState({ conversations: {}, sent: {}, serverConversations: {}, writableOn: {}, moveBacks: {}, handOvers: {} });
    useToastStore.setState({ toasts: [] });
    const entry = { id: 'notes', title: 'Notes', createdAt: 1, updatedAt: 1, messageCount: 0 };
    useChatStore.setState({ conversationIndex: { notes: entry } });
    await updateIndexEntry(entry as never);
    drainQueuedInputs('notes');
  });

  it('is gone as a request, and a message of it stays for the person', async () => {
    for (const [n, kind] of (['pause', 'continue', 'decideInput', 'retryNow', 'stopTask'] as const).entries()) open(kind, n + 10);
    open('followUp', 1, { local: task('notes') });
    await leave(RESTORED);
    expect(await desk.list()).toEqual([]);
    expect(await offers()).toMatchObject([{ messageId: 'P', origin: { line: LINE, conversationId: 'notes' }, task: { text: 'Words of P' } }]);
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it('stays as it is while the data is the same, or not known yet', async () => {
    open('followUp', 1, { local: task('notes') });
    await wait('notes', 'Q');
    await leaveOtherLines(() => ({ server: SERVER }));
    await leaveOtherLines(() => ({ server: SERVER, dataEpoch: LINE.dataEpoch }));
    expect(await desk.list()).toHaveLength(1);
    expect(await offers()).toEqual([]);
    expect(getQueuedInputs('notes')).toHaveLength(1);
  });

  it('takes no place in the queue any more, so what is written now goes first', async () => {
    setWritableOn('notes', { ...LINE, conversationId: 'notes' });
    await wait('notes', 'Q', 'R');
    restoreDequeuedUserInput('notes', { id: 'typed', text: 'Typed here', timestamp: 3 }, true);
    await leave(UNPAIRED);
    expect(getQueuedInputs('notes').map(({ id }) => id)).toEqual(['typed']);
    expect((await offers()).map(offer => [offer.task.text, offer.task.record?.fact])).toEqual([['Words of Q', 'never'], ['Words of R', 'never']]);
  });

  it('leaves a new task where it is', async () => {
    const { method, params } = newOperation('createTask', 1);
    open('createTask', 1, { method, params: { ...params, workspace: { kind: 'empty' } }, local: task('notes') });
    await leave(RESTORED);
    expect(await desk.list()).toMatchObject([{ kind: 'createTask', state: 'prepared' }]);
  });

  it('keeps the message the person took back before a delete that nobody answered', async () => {
    const message = open('followUp', 1, { local: task('notes') });
    open('revoke', 2, { targetOpId: message.opId, then: 'dropLocal' });
    open('deleteConversation', 3);
    await leave(RESTORED);
    expect(await desk.list()).toEqual([]);
    expect(await offers()).toMatchObject([{ messageId: 'P' }]);
    expect(useToastStore.getState().toasts).toMatchObject([{ title: getI18n().cloud.deleteConversationUnreachable }]);
    expect(useChatStore.getState().conversationIndex.notes).toBeDefined();
  });
});
