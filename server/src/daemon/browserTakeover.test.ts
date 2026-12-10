import { expect, it, vi } from 'vitest';
import type { LinkStream } from '@abu/link-native';
import { TransferRegistry } from '../link/transfers';
import { testStore } from '../testing/fixtures';
import { BrowserLogins } from './browserLogins';
import { BrowserTakeover, TaskBrowserLogins } from './browserTakeover';
import type { WorkerProcess } from './workerProcess';

it('records the final login after the last accepted input and closes the display before resuming', async () => {
  const fixture = testStore();
  const transfers = new TransferRegistry(fixture.clock);
  const records = new BrowserLogins(fixture.store);
  const empty = { cookies: [], origins: [] };
  const app = 'shop.example.test';
  const site = 'example.test';
  const state = { cookies: [app, 'auth.identity.test'].map(domain => ({
    domain, path: '/', name: 'session', value: 'sample', expires: -1, secure: true, httpOnly: true, sameSite: 'Lax' as const,
  })), origins: [] };
  const displayed = Promise.withResolvers<void>();
  const inputStarted = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const detached = Promise.withResolvers<void>();
  const readSnapshot = vi.fn(() => ({ state, visitedOrigins: ['https://' + app] }));
  const worker: Pick<WorkerProcess, 'running' | 'request'> = {
    running: () => true,
    async request(method, params) {
      switch (method) {
        case 'worker.browser.open': return { state: empty };
        case 'worker.browser.serve': displayed.resolve(); await stopped.promise; break;
        case 'worker.browser.snapshot': return readSnapshot();
        case 'worker.browser.input':
          if ((params.input as { kind: string }).kind === 'text') { inputStarted.resolve(); await delivered.promise; }
          break;
        case 'worker.browser.close': stopped.resolve(); await detached.promise; break;
        default: throw new Error('Unexpected worker request');
      }
      return { ok: true };
    },
  };
  const wait = new BrowserTakeover('original-tool', site, worker, new TaskBrowserLogins(records));
  try {
    const offer = wait.open('owner', transfers);
    expect(() => wait.open('second', transfers)).toThrow();
    const end = new Error('Connection closed');
    const stream = { read: async () => Buffer.from(JSON.stringify(offer) + '\n'), write: async () => {}, finish: async () => {} } as LinkStream;
    const acceptBi = vi.fn().mockResolvedValueOnce(stream).mockRejectedValue(end);
    const serving = expect(transfers.serve({ acceptBi, close: () => {} }, 'owner', () => {})).rejects.toThrow(end.message);
    await displayed.promise;
    const id = offer.transferId;
    await expect(wait.snapshot('owner', id)).rejects.toThrow();
    await expect(wait.input('other', id, { kind: 'frameAck', frameId: 1 })).rejects.toThrow();
    await wait.input('owner', id, { kind: 'frameAck', frameId: 1 });
    const input = wait.input('owner', id, { kind: 'text', text: '项目记录' });
    await inputStarted.promise;
    const snapshot = wait.snapshot('owner', id);
    expect(readSnapshot).not.toHaveBeenCalled();
    delivered.resolve();
    await input;
    const firstSnapshot = await snapshot;
    fixture.store.db.exec("CREATE TRIGGER reject_login BEFORE INSERT ON browser_logins BEGIN SELECT RAISE(ABORT, 'login write refused'); END");
    expect(() => wait.save('owner', id, firstSnapshot)).toThrow('login write refused');
    fixture.store.db.exec('DROP TRIGGER reject_login');
    await wait.input('owner', id, { kind: 'frameAck', frameId: 2 });
    wait.save('owner', id, await wait.snapshot('owner', id));
    wait.resume();
    let resumed = false;
    void wait.continuation.then(() => { resumed = true; });
    await stopped.promise;
    expect(resumed).toBe(false);
    detached.resolve();
    await wait.continuation;
    await serving;
    expect(records.load(site)?.state).toEqual(state);
  } finally {
    delivered.resolve();
    detached.resolve();
    fixture.dispose();
  }
});
