import * as fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { markWriteBackPending } from '../../../server/src/daemon/workspaces';
import { startDeskApp, startDeskServer, type DeskApp, type DeskServer } from '@/test/cloudDesktop';
import type { CloudAction } from './bridge';
import type { CloudTaskDeps } from './uploadPlan';
import { ResultsChangedError, writeBack, writeBackPending, type WriteBackDeps } from './writeBack';

// The receipt of a write-back names the revision of the results it wrote; a run that ends in the
// middle makes the list old, and the next write-back starts from the new one.

describe('receipts of a write-back', () => {
  let server: DeskServer;
  let app: DeskApp;
  let local: string;

  beforeEach(async () => {
    server = await startDeskServer();
    local = path.join(server.dir, 'desk');
    await fs.mkdir(local);
    await fs.writeFile(path.join(local, 'a.txt'), 'a');
    await fs.writeFile(path.join(local, 'b.txt'), 'b');
  });

  afterEach(async () => {
    await app?.close();
    await server.close();
  });

  const pending = (conversationId: string) => (server.store.db.prepare('SELECT write_back_pending FROM conversations WHERE id = ?')
    .get(conversationId) as { write_back_pending: number }).write_back_pending === 1;

  it('stops when a later run changes the results midway, then writes the new results and clears the pending mark', async () => {
    const task = await server.task({ base: { 'a.txt': 'a', 'b.txt': 'b' }, files: { 'a.txt': 'cloud a', 'b.txt': 'cloud b' } });
    markWriteBackPending(server.store, task.conversationId);
    const real = server.session.client.call.bind(server.session.client);
    let gets = 0;
    const call = (async (method: string, params: Record<string, unknown>) => {
      if (method === 'results.get' && ++gets === 2) {
        // The conversation's next run ends while the computer writes the first list back.
        await fs.writeFile(path.join(task.root, 'b.txt'), 'cloud b again');
        markWriteBackPending(server.store, task.conversationId);
      }
      return real(method as never, params as never);
    }) as CloudTaskDeps['call'];
    app = startDeskApp(server, { appData: path.join(server.dir, 'app'), call });
    app.chooseFor(task.conversationId, local);

    await expect(writeBack(app.writeBackDeps(), task.conversationId, local)).rejects.toBeInstanceOf(ResultsChangedError);
    expect(pending(task.conversationId)).toBe(true);

    expect(await writeBack(app.writeBackDeps(), task.conversationId, local)).toMatchObject({ status: 'done', applied: [
      { path: 'a.txt', outcome: 'written' }, { path: 'b.txt', outcome: 'written' },
    ] });
    expect(await fs.readFile(path.join(local, 'b.txt'), 'utf8')).toBe('cloud b again');
    expect(pending(task.conversationId)).toBe(false);
    expect((await real('results.changes', { conversationId: task.conversationId })).changes).toEqual([]);
  });

  it('writes every result into a folder picked after the write-back stopped halfway in the old one', async () => {
    const task = await server.task({ base: { 'a.txt': 'a', 'b.txt': 'b' }, files: { 'a.txt': 'cloud a', 'b.txt': 'cloud b' } });
    const real = server.session.client.call.bind(server.session.client);
    let gets = 0;
    const call = (async (method: string, params: Record<string, unknown>) => {
      // The app quits while it fetches the second file.
      if (method === 'results.get' && ++gets === 2) throw new Error('The app quit');
      return real(method as never, params as never);
    }) as CloudTaskDeps['call'];
    app = startDeskApp(server, { appData: path.join(server.dir, 'app'), call });
    app.chooseFor(task.conversationId, local);
    await expect(writeBack(app.writeBackDeps(), task.conversationId, local)).rejects.toThrow('The app quit');
    expect(await fs.readFile(path.join(local, 'a.txt'), 'utf8')).toBe('cloud a');

    // The person picks another folder holding the files as they were sent.
    const picked = path.join(server.dir, 'picked');
    await fs.mkdir(picked);
    await fs.writeFile(path.join(picked, 'a.txt'), 'a');
    await fs.writeFile(path.join(picked, 'b.txt'), 'b');
    app.chooseFor(task.conversationId, picked);
    expect(await writeBack(app.writeBackDeps(), task.conversationId, picked)).toMatchObject({ status: 'done', root: picked, applied: [
      { path: 'a.txt', outcome: 'written' }, { path: 'b.txt', outcome: 'written' },
    ] });
    expect(await fs.readFile(path.join(picked, 'a.txt'), 'utf8')).toBe('cloud a');
    expect(await fs.readFile(path.join(picked, 'b.txt'), 'utf8')).toBe('cloud b');
    expect(pending(task.conversationId)).toBe(false);
  });

  it('forgets at the next start a write-back whose receipt the server took before the app kept that', async () => {
    const task = await server.task({ base: { 'a.txt': 'a' }, files: { 'a.txt': 'cloud a' } });
    app = startDeskApp(server, { appData: path.join(server.dir, 'app') });
    app.chooseFor(task.conversationId, local);
    const deps = app.writeBackDeps();
    const quitting: WriteBackDeps = {
      ...deps,
      host: async <T,>(action: CloudAction, request: Record<string, unknown>) => {
        // The app quits after the server took the receipt, before the record is gone.
        if (action === 'writeBack.forget') throw new Error('The app quit');
        return deps.host<T>(action, request);
      },
    };
    await expect(writeBack(quitting, task.conversationId, local)).rejects.toThrow('The app quit');
    expect(pending(task.conversationId)).toBe(false);
    expect(await deps.host('writeBack.list', { serverId: deps.serverId })).toHaveLength(1);

    expect(await writeBackPending(deps)).toEqual([]);
    expect(await deps.host('writeBack.list', { serverId: deps.serverId })).toEqual([]);
  });
});
