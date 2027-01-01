// @vitest-environment happy-dom
import { createElement } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ToasterMount from '@/components/common/ToasterMount';
import { DesignSystemProvider } from '@/components/ds/provider';
import { MAX_VISIBLE_TOASTS, setToastPlacesForDecision, useToastStore } from '@/stores/toastStore';
import { CUT, SCRIPTED_SERVER, scriptedCloudServer, type ScriptedAnswer } from '@/test/scriptedCloudServer';
import { RECONNECT_DELAYS_MS } from './connection';
import { observeManagementNotices } from './managementNotices';

const ROLLED_BACK = 'The new version could not start. The previous version has been restored.';
const self = (rollbackAtPairing = 0) => ({ deviceId: SCRIPTED_SERVER.deviceId, name: 'Office', type: 'desktop', pairedAt: 50, lastSeenAt: null, rollbackAtPairing });

/** The desktop connected to a server answering from `answers`, with the notification list on screen. */
async function connect(answers: Record<string, ScriptedAnswer>) {
  const server = scriptedCloudServer(answers);
  const connection = server.connection();
  observeManagementNotices(connection);
  await act(() => connection.start());
  return { server, connection };
}

const toasts = () => useToastStore.getState().toasts.map(({ type, title, message }) => ({ type, title, message }));
const settle = () => act(() => vi.advanceTimersByTimeAsync(0));
/** The person closes every notice on screen. */
const closeNotices = () => act(() => { for (const { id } of useToastStore.getState().toasts) useToastStore.getState().removeToast(id); });
/** The network drops the link, and the desktop connects again after its wait. */
async function reconnect(server: ReturnType<typeof scriptedCloudServer>) {
  await act(async () => { server.cut(); await vi.advanceTimersByTimeAsync(0); });
  await act(() => vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[0]));
  await settle();
}
const asked = (server: ReturnType<typeof scriptedCloudServer>, method: string) => server.calls.filter(([name]) => name === method).map(([, params]) => params);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  localStorage.clear();
  useToastStore.setState({ toasts: [], places: MAX_VISIBLE_TOASTS });
  render(createElement(DesignSystemProvider, null, createElement(ToasterMount)));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('observeManagementNotices', () => {
  describe('update rollback', () => {
    const lastRollback = (seq: number, at: number) => ({ fromVersion: '1.0.0', toVersion: '1.1.0', at, seq });
    const rolledBack = (seq: number, at: number) => ({
      state: 'rolledBack', fromVersion: '1.0.0', toVersion: '1.1.0', error: 'healthCheckFailed', lastRollback: lastRollback(seq, at),
    });

    it('tells a computer offline through a rollback once, even when the server found a newer version since', async () => {
      const { server } = await connect({
        'update.status': () => ({ state: 'available', fromVersion: '1.0.0', toVersion: '1.2.0', lastRollback: lastRollback(1, 100) }),
        'backup.changes.list': () => ({ items: [] }),
        'devices.list': () => ({ items: [self()] }),
      });
      await settle();
      expect(toasts()).toEqual([{ type: 'warning', title: ROLLED_BACK, message: undefined }]);
      await closeNotices();
      await reconnect(server);
      expect(asked(server, 'update.status')).toHaveLength(2);
      expect(toasts()).toEqual([]);
    });

    it('tells each rollback once by its number, through the events the connection lets through, whatever the clock said', async () => {
      let status: object = rolledBack(2, 100);
      const { server } = await connect({
        'update.status': () => status, 'backup.changes.list': () => ({ items: [] }), 'devices.list': () => ({ items: [self()] }),
      });
      await settle();
      expect(toasts()).toEqual([{ type: 'warning', title: ROLLED_BACK, message: undefined }]);
      await closeNotices();

      // The same rollback again, an earlier one stamped later by a clock set ahead, and an event
      // whose number the connection already had: none is told.
      await act(async () => {
        server.emit('update.status', rolledBack(2, 100));
        server.emit('update.status', rolledBack(1, 500));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(toasts()).toEqual([]);
      status = rolledBack(3, 60);
      await act(async () => {
        // Sent under a number the connection already received: it never reaches the notices.
        server.emit('update.status', status, 2);
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(toasts()).toEqual([]);

      // A later rollback stamped earlier by a clock set back is told.
      await act(async () => {
        server.emit('update.status', status);
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(toasts()).toEqual([{ type: 'warning', title: ROLLED_BACK, message: undefined }]);
    });

    it('tells a rollback again on the next connection when its notice never reached the screen', async () => {
      // The window is not drawn: the app was hidden while it connected, and is closed so.
      cleanup();
      const { server } = await connect({
        'update.status': () => rolledBack(4, 100), 'backup.changes.list': () => ({ items: [] }), 'devices.list': () => ({ items: [self()] }),
      });
      await settle();
      useToastStore.setState({ toasts: [] });
      render(createElement(DesignSystemProvider, null, createElement(ToasterMount)));
      await reconnect(server);
      expect(toasts()).toEqual([{ type: 'warning', title: ROLLED_BACK, message: undefined }]);
      // Once on screen it is told: the next connection tells nothing.
      await closeNotices();
      await reconnect(server);
      expect(toasts()).toEqual([]);
    });

    it('tells two rollbacks as two notices, also while the first is still on screen', async () => {
      const { server } = await connect({
        'update.status': () => rolledBack(5, 100), 'backup.changes.list': () => ({ items: [] }), 'devices.list': () => ({ items: [self()] }),
      });
      await settle();
      await act(async () => {
        server.emit('update.status', rolledBack(6, 200));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(toasts()).toEqual([
        { type: 'warning', title: ROLLED_BACK, message: undefined },
        { type: 'warning', title: ROLLED_BACK, message: undefined },
      ]);
    });

    it('tells nothing of a rollback numbered no later than the one when this computer paired, whatever the clock said', async () => {
      const { server } = await connect({
        // Stamped after the pairing by a clock set ahead, numbered before it.
        'update.status': () => rolledBack(2, 999_999), 'backup.changes.list': () => ({ items: [] }), 'devices.list': () => ({ items: [self(2)] }),
      });
      await settle();
      expect(toasts()).toEqual([]);
      // The next rollback, stamped before the pairing by a clock set back, is told.
      await act(async () => {
        server.emit('update.status', rolledBack(3, 10));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(toasts()).toEqual([{ type: 'warning', title: ROLLED_BACK, message: undefined }]);
    });
  });

  describe('backup setting changes', () => {
    const at = Date.UTC(2026, 11, 14, 7, 30);
    const time = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(at);
    const change = (id: number, kind = 'passphrase') => ({ id, kind, deviceId: 'home', deviceName: 'Home', changedAt: at });
    const PASSWORD = 'The backup password was changed on "Home". Later backups use the new password; backups saved before still use the previous password.';
    const MOVED = 'Automatic backups are now saved to "Home".';

    it('tells each change made on another computer once and marks them as told once they are on screen', async () => {
      let items = [change(3), change(4, 'autoBackupLocation')];
      const { server } = await connect({
        'update.status': () => ({ state: 'idle' }),
        'backup.changes.list': () => ({ items }),
        'backup.changes.seen': () => { items = []; return { ok: true }; },
      });
      await settle();
      expect(asked(server, 'backup.changes.seen')).toEqual([expect.objectContaining({ through: 4 })]);
      expect(toasts()).toEqual(expect.arrayContaining([
        { type: 'info', title: PASSWORD, message: `Changed at ${time}` },
        { type: 'info', title: MOVED, message: `Changed at ${time}` },
      ]));
      await closeNotices();
      await reconnect(server);
      expect(asked(server, 'backup.changes.list')).toHaveLength(2);
      expect(toasts()).toEqual([]);
    });

    it('tells two changes with the same words as two notices', async () => {
      const { server } = await connect({
        'update.status': () => ({ state: 'idle' }),
        'backup.changes.list': () => ({ items: [change(5), change(6)] }),
        'backup.changes.seen': () => ({ ok: true }),
      });
      await settle();
      expect(asked(server, 'backup.changes.seen')).toEqual([expect.objectContaining({ through: 6 })]);
      expect(toasts()).toHaveLength(2);
    });

    it('marks a change as told only once its notice and the earlier ones were on screen', async () => {
      const { server } = await connect({
        'update.status': () => ({ state: 'idle' }),
        'backup.changes.list': () => ({ items: [change(1), change(2), change(3), change(4)] }),
        'backup.changes.seen': () => ({ ok: true }),
      });
      await settle();
      // The list holds three: the earliest three are on screen, the fourth waits.
      expect(asked(server, 'backup.changes.seen')).toEqual([expect.objectContaining({ through: 3 })]);
      await act(async () => {
        useToastStore.getState().removeToast(useToastStore.getState().toasts.at(-1)!.id);
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(asked(server, 'backup.changes.seen')).toEqual([expect.objectContaining({ through: 3 }), expect.objectContaining({ through: 4 })]);
    });

    it('tells again on the next connection a change whose notice never reached the screen', async () => {
      await act(() => setToastPlacesForDecision(true));
      let items = [change(7), change(8)];
      const { server } = await connect({
        'update.status': () => ({ state: 'idle' }),
        'backup.changes.list': () => ({ items }),
        'backup.changes.seen': ({ through }) => { items = items.filter((item) => item.id > Number(through)); return { ok: true }; },
      });
      await settle();
      // One place while a question is asked: the earliest change is on screen and marked.
      expect(asked(server, 'backup.changes.seen')).toEqual([expect.objectContaining({ through: 7 })]);
      // The app closes before the other was drawn.
      cleanup();
      useToastStore.setState({ toasts: [] });
      await act(() => setToastPlacesForDecision(false));
      render(createElement(DesignSystemProvider, null, createElement(ToasterMount)));
      await reconnect(server);
      expect(toasts()).toEqual([{ type: 'info', title: PASSWORD, message: `Changed at ${time}` }]);
      expect(asked(server, 'backup.changes.seen').at(-1)).toEqual(expect.objectContaining({ through: 8 }));
    });

    it('tells nothing twice when the mark as told did not reach the server, and sends the mark again on the next connection', async () => {
      const items = [change(7, 'autoBackupLocation')];
      let reached = false;
      let marks = 0;
      const { server } = await connect({
        'update.status': () => ({ state: 'idle' }),
        'backup.changes.list': () => ({ items: reached ? [] : items }),
        'backup.changes.seen': () => {
          if (++marks === 1) throw CUT;
          reached = true;
          return { ok: true };
        },
      });
      await settle();
      expect(toasts()).toHaveLength(1);
      await closeNotices();
      await reconnect(server);
      expect(reached).toBe(true);
      expect(asked(server, 'backup.changes.seen').map((params) => params.through)).toEqual([7, 7]);
      expect(toasts()).toEqual([]);
    });

    it('asks again on the next connection when the first requests lost the connection, and tells what they would have', async () => {
      let lose = true;
      const { server } = await connect({
        'update.status': () => { if (lose) throw CUT; return { state: 'rolledBack', fromVersion: '1.0.0', toVersion: '1.1.0', lastRollback: { fromVersion: '1.0.0', toVersion: '1.1.0', at: 1, seq: 1 } }; },
        'backup.changes.list': () => { if (lose) throw CUT; return { items: [change(9)] }; },
        'backup.changes.seen': () => ({ ok: true }),
        'devices.list': () => ({ items: [self()] }),
      });
      await settle();
      expect(toasts()).toEqual([]);
      lose = false;
      await act(() => vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[0]));
      await settle();
      expect(toasts()).toEqual(expect.arrayContaining([
        { type: 'warning', title: ROLLED_BACK, message: undefined },
        { type: 'info', title: PASSWORD, message: `Changed at ${time}` },
      ]));
      expect(asked(server, 'backup.changes.seen')).toEqual([expect.objectContaining({ through: 9 })]);
    });
  });
});
