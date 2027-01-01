// @vitest-environment happy-dom
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAgentLoopDispatched } from '@/core/agent/agentLoopRunner';
import { isGoalArmed } from '@/core/goal/goalActivation';
import { installDesktopGoalPorts } from '@/core/goal/desktopPorts';
import { format, getI18n } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { ID, openCloudHome } from '@/test/cloudHome';
import { removeDevices } from '../../../server/src/store/devices';
import { conversationPlace } from './conversationPlace';
import { refreshCloudCopy } from './handoff';
import { useHandoffStore } from './handoffStore';
import { leaveOtherLines } from './leftLine';
import { moveBackToThisComputer, takeBackToThisComputer } from './moveBack';

const disk = await vi.hoisted(async () => (await import('@/test/cloudDeskFiles')).newDesk());
vi.mock('./connection', async (original) => {
  const actual = await original<typeof import('./connection')>();
  const { deskConnection } = await import('@/test/cloudDeskFiles');
  return { ...actual, cloudConnection: deskConnection(disk, actual.CloudConnection) };
});
vi.mock('@/core/session/conversationFsRenderer', async () => ({ rendererConversationFs: (await import('@/test/cloudDeskFiles')).deskFiles(disk) }));
vi.mock('@/core/agent/agentLoopRunner', () => ({ findHandoffRunSessions: () => [], runAgentLoopDispatched: vi.fn() }));

/** Through the server's methods and this computer's records. Only the worker and the agent loop are stand-ins. */
describe('a conversation nobody writes that is taken back to this computer', { timeout: 60_000 }, () => {
  let home: Awaited<ReturnType<typeof openCloudHome>>;

  beforeEach(async () => {
    installDesktopGoalPorts();
    vi.mocked(runAgentLoopDispatched).mockReset().mockResolvedValue({ reason: 'completed', messageTaken: true } as never);
    home = await openCloudHome(disk);
  });
  afterEach(() => home.close());

  const sql = (text: string, ...values: (string | null)[]) => { home.cloud.store.db.prepare(text).run(...values); };
  /** The server was restored from a backup made while the conversation was in the cloud. */
  const restored = () => sql("UPDATE conversations SET location_epoch = 'before restore' WHERE id = ?", ID);
  const offered = () => conversationPlace(ID, {
    snapshot: disk.connection.getSnapshot(), entry: home.entry(), handoff: useHandoffStore.getState(), cloudTasks: useCloudTaskStore.getState(),
  })?.move;
  const read = () => refreshCloudCopy(ID);
  const taken = async () => {
    await home.noRecords();
    expect(home.place()).toMatchObject({ location: 'device', device: home.line.deviceId });
    expect(home.entry()).toMatchObject({ readOnly: false });
    expect(useHandoffStore.getState().moveBacks).toEqual({});
  };

  it('is offered only for a place nobody has any more', async () => {
    await read();
    expect(offered()).toBe('toDevice');
    await expect(takeBackToThisComputer(ID)).rejects.toMatchObject({ reason: 'gone' });
    restored();
    await read();
    expect(offered()).toBe('takeBack');
    expect(home.network.asked).not.toContain('handoff.reclaim');
  });

  it('comes with what the server has of it, and every message waits for the person', async () => {
    const [asks, answers] = [randomUUID(), randomUUID()];
    home.said({ id: asks, role: 'user', content: 'Collect the notes' }, { id: answers, role: 'assistant', content: 'Done' });
    home.cloud.service.goals.setGoal(ID, { objective: 'Audit reports', goalId: 'goal-1' });
    const first = home.waiting();
    const second = home.waiting();
    restored();
    await read();
    await takeBackToThisComputer(ID);
    await taken();
    expect(home.entry()).toMatchObject({ title: 'Notes', workspacePath: '/work' });
    expect(useChatStore.getState().conversations[ID].messages.map(({ id, role }) => [id, role]))
      .toEqual([[asks, 'user'], [answers, 'assistant'], [expect.any(String), 'system']]);
    expect(home.queue().map(({ id }) => id)).toEqual([first, second]);
    expect(runAgentLoopDispatched).not.toHaveBeenCalled();
    expect(isGoalArmed(ID, 'goal-1')).toBe(false);
    // The server knows that the messages arrived.
    expect([first, second].map(id => home.onServer(id)!.received_at === null)).toEqual([false, false]);
  });

  it('excludes a move back, and is excluded by one (C28)', async () => {
    await read();
    const moved = moveBackToThisComputer(ID);
    useCloudTaskStore.setState(({ copies }) => ({ copies: { [ID]: { ...copies[ID], now: { ...copies[ID].now, fromBackup: true } } } }));
    await expect(takeBackToThisComputer(ID)).rejects.toMatchObject({ reason: 'moving' });
    await moved;
    expect(home.desk.list().map(({ kind }) => kind)).toEqual(['toDevice']);
    await expect(moveBackToThisComputer(ID)).rejects.toMatchObject({ reason: 'moving' });
    await home.noRecords();
  });

  it('is asked for once when it is chosen twice, and no move back begins beside it (C28)', async () => {
    restored();
    await read();
    const chosen = await Promise.allSettled([takeBackToThisComputer(ID), takeBackToThisComputer(ID), moveBackToThisComputer(ID)]);
    expect(chosen.map(({ status }) => status)).toEqual(['fulfilled', 'rejected', 'rejected']);
    await taken();
    expect(home.network.asked.filter(method => method === 'handoff.reclaim')).toHaveLength(1);
    expect(home.network.asked).not.toContain('handoff.toDevice.request');
  });

  it('comes from a computer that was removed', async () => {
    sql("UPDATE conversations SET location = 'device', device_id = ? WHERE id = ?", home.office.device.deviceId, ID);
    removeDevices(home.cloud.store, [home.office.device.deviceId]);
    await read();
    expect(offered()).toBe('takeBack');
    await takeBackToThisComputer(ID);
    await taken();
  });

  it('is written once after a lost answer', async () => {
    const message = home.waiting();
    restored();
    await read();
    home.network.lost = 'handoff.reclaim';
    await takeBackToThisComputer(ID);
    await taken();
    expect(home.network.lost).toBeNull();
    expect(home.queue().map(({ id }) => id)).toEqual([message]);
  });

  it('goes on when the application quit after the request was sent', async () => {
    const message = home.waiting();
    restored();
    await read();
    home.network.lost = 'handoff.reclaim';
    await takeBackToThisComputer(ID);
    await vi.waitFor(() => {
      home.network.reachable = false;
      expect(home.network.lost).toBeNull();
    });
    await home.reopen();
    expect(home.entry()).toMatchObject({ readOnly: true });
    expect(useHandoffStore.getState().moveBacks[ID]).toBeDefined();
    await home.online();
    await taken();
    expect(home.queue().map(({ id }) => id)).toEqual([message]);
  });

  it('is written from the copy here when this computer has left the server that gave it', async () => {
    home.waiting();
    restored();
    await read();
    const writes = Promise.withResolvers<void>();
    disk.heldWrites.set('/Users/testuser/.abu/conversations/index.json', writes.promise);
    await takeBackToThisComputer(ID);
    await vi.waitFor(() => expect(home.desk.list()).toMatchObject([{ state: 'concluded' }]), { timeout: 15_000 });
    home.offline();
    await home.reopen();
    writes.resolve();
    home.desk.pairedWith(null);
    await leaveOtherLines(() => ({ server: null }));
    expect(home.entry()).toMatchObject({ title: 'Notes', readOnly: false });
    expect(home.desk.list()).toEqual([]);
    expect(home.queue()).toEqual([]);
    expect(await home.desk.act('operations.offers')).toMatchObject([{ aside: true, task: { conversationId: ID, record: { fact: 'mayHaveRun', ranIn: ID } } }]);
    expect(runAgentLoopDispatched).not.toHaveBeenCalled();
  });

  it('stays, and is read again, when it went on since the person saw it', async () => {
    restored();
    await read();
    // Another computer wrote a message, which makes the place current again.
    sql(`UPDATE conversations SET content_revision = content_revision + 1, location_epoch = (SELECT value FROM settings WHERE key = 'dataEpoch') WHERE id = ?`, ID);
    await takeBackToThisComputer(ID);
    await home.noRecords();
    expect(home.place()).toMatchObject({ location: 'cloud' });
    expect(home.entry()).toMatchObject({ readOnly: true });
    expect(home.network.asked).not.toContain('handoff.reclaim');
    expect(home.notices()).toEqual([getI18n().cloud.takeBackChanged]);
    await vi.waitFor(() => expect(offered()).toBe('toDevice'));
  });

  it('stays when another computer took it first, and the notice names it', async () => {
    restored();
    await read();
    home.network.before['handoff.reclaim'] = () => {
      sql(`UPDATE conversations SET location = 'device', device_id = ?, location_epoch = (SELECT value FROM settings WHERE key = 'dataEpoch') WHERE id = ?`, home.office.device.deviceId, ID);
    };
    await takeBackToThisComputer(ID);
    await home.noRecords();
    expect(home.place()).toMatchObject({ device: home.office.device.deviceId });
    expect(home.entry()).toMatchObject({ readOnly: true });
    expect(home.notices()).toEqual([format(getI18n().cloud.taskContinuedElsewhere, { deviceName: 'Office' })]);
  });

  it('is not taken by itself at a connection', async () => {
    restored();
    home.network.cut();
    await vi.waitFor(() => expect(home.network.asked.filter(method => method === 'session.hello')).toHaveLength(2), { timeout: 15_000 });
    await home.connected();
    await vi.waitFor(() => expect(offered()).toBe('takeBack'), { timeout: 15_000 });
    expect(home.place()).toMatchObject({ location: 'cloud' });
    expect(home.entry()).toMatchObject({ readOnly: true });
    expect(home.network.asked).not.toContain('handoff.reclaim');
  });
});
