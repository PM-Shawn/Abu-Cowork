import * as fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sha, startDeskApp, startDeskServer, type DeskApp, type DeskServer, type PublisherWrite } from '@/test/cloudDesktop';
import type { CloudTaskDeps } from './uploadPlan';
import { writeBack } from './writeBack';

// Writing results back when the computer and the server spell a name in different Unicode
// forms: the base the computer sent, the server's result list and the write-back compare names
// in NFC. macOS keeps a name the way it was created (NFD from older apps); Windows and Linux
// compare names byte for byte, so the computer finds its file by the name its disk spells.

const NFC = 'Café.txt';
const NFD = NFC.normalize('NFD');

describe('write-back of names in another Unicode spelling', () => {
  let server: DeskServer;
  let app: DeskApp;
  let local: string;

  beforeEach(async () => {
    server = await startDeskServer();
    local = path.join(server.dir, 'desk');
    await fs.mkdir(local);
  });

  afterEach(async () => {
    await app?.close();
    await server.close();
  });

  it('keeps the computer\'s file when the task only spelled its name in NFD', async () => {
    const task = await server.task({ base: { [NFC]: 'sample' }, files: { [NFD]: 'sample' } });
    await fs.writeFile(path.join(local, NFC), 'sample');
    app = startDeskApp(server, { appData: path.join(server.dir, 'app') });
    app.chooseFor(task.conversationId, local);

    const result = await writeBack(app.writeBackDeps(), task.conversationId, local);

    expect(result).toMatchObject({ status: 'done', applied: [] });
    expect(await fs.readdir(local)).toEqual([NFC]);
    expect(await fs.readFile(path.join(local, NFC), 'utf8')).toBe('sample');
  });

  it('writes a changed result into the file as this disk spells it (a macOS name kept in NFD)', async () => {
    const task = await server.task({ base: { [NFC]: 'sample' }, files: { [NFC]: 'changed' } });
    await fs.writeFile(path.join(local, NFD), 'sample');
    const writes: PublisherWrite[] = [];
    app = startDeskApp(server, { appData: path.join(server.dir, 'app'), writes });
    app.chooseFor(task.conversationId, local);

    const result = await writeBack(app.writeBackDeps(), task.conversationId, local);

    expect(result).toMatchObject({ status: 'done', applied: [{ path: NFC, outcome: 'written', newSha256: sha('changed') }] });
    // The name the computer's disk holds is the one written, as it is on a disk that compares names byte for byte.
    expect(writes).toEqual([{ directory: local, name: NFD, replace: true, mode: expect.any(Number) }]);
    expect(await fs.readdir(local)).toEqual([NFD]);
    expect(await fs.readFile(path.join(local, NFD), 'utf8')).toBe('changed');
  });

  it('does not delete the computer\'s file for a created and a deleted entry that are one name in NFC', async () => {
    // A list from a server that compared names byte for byte: the same file created in NFD and deleted in NFC.
    const task = await server.task({ base: { [NFC]: 'sample' }, files: { [NFD]: 'sample' } });
    await fs.writeFile(path.join(local, NFC), 'sample');
    const real = server.session.client.call.bind(server.session.client);
    const call = (async (method: string, params: Record<string, unknown>) => {
      if (method !== 'results.changes') return real(method as never, params as never);
      const listed = await real('results.changes', params as never);
      return {
        ...listed,
        changes: [
          { path: NFD, kind: 'created', newSha256: sha('sample'), size: 6, executable: false },
          { path: NFC, kind: 'deleted', baseSha256: sha('sample'), size: 6, executable: false },
        ],
      };
    }) as CloudTaskDeps['call'];
    app = startDeskApp(server, { appData: path.join(server.dir, 'app'), call });
    app.chooseFor(task.conversationId, local);

    const result = await writeBack(app.writeBackDeps(), task.conversationId, local);

    expect(result).toMatchObject({ status: 'done', applied: [
      { path: NFD, outcome: 'written', newSha256: sha('sample') },
      { path: NFC, outcome: 'skipped' },
    ] });
    expect(await fs.readFile(path.join(local, NFC), 'utf8')).toBe('sample');
  });

  it('does not delete the computer\'s file for a created and a deleted entry that differ only in case', async () => {
    // The task renamed Report.txt to report.txt: on macOS and Windows both name one file.
    const task = await server.task({ base: { 'Report.txt': 'sample' }, files: { 'report.txt': 'renamed' } });
    await fs.writeFile(path.join(local, 'Report.txt'), 'sample');
    const real = server.session.client.call.bind(server.session.client);
    const call = (async (method: string, params: Record<string, unknown>) => {
      if (method !== 'results.changes') return real(method as never, params as never);
      const listed = await real('results.changes', params as never);
      // The list a Linux server sends, whatever disk this test runs on.
      return {
        ...listed,
        changes: [
          { path: 'Report.txt', kind: 'deleted', baseSha256: sha('sample'), size: 6, executable: false },
          { path: 'report.txt', kind: 'created', newSha256: sha('renamed'), size: 7, executable: false },
        ],
      };
    }) as CloudTaskDeps['call'];
    app = startDeskApp(server, { appData: path.join(server.dir, 'app'), call });
    app.chooseFor(task.conversationId, local);

    const result = await writeBack(app.writeBackDeps(), task.conversationId, local);

    expect(result).toMatchObject({ status: 'done' });
    expect(result.status === 'done' && result.applied.find((file) => file.path === 'Report.txt')).toEqual({ path: 'Report.txt', outcome: 'skipped' });
    const contents = await Promise.all((await fs.readdir(local)).map((name) => fs.readFile(path.join(local, name), 'utf8')));
    expect(contents.sort()).toEqual(['renamed', 'sample']);
  });
});
