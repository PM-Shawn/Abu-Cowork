import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalize } from 'json-canonicalize';
import type { ElectronApplication } from 'playwright';
import {
  closeAbuElectron, configureLocalMockProvider, createElectronDataRoot, pressWhenSettled,
  removeElectronDataRoot, type ElectronDataRoot,
} from '../electronHelpers';
import { startOpenAiMock, type MockRequest, type OpenAiMock } from '../openAiMock';
import {
  buildCloudServer, buildConnectorImage, buildTaskImage, chooseRunLocation, CloudServer, cloudTaskFinished,
  cloudTaskModel, cloudTaskStatus, eventually, makeFolder, openAbu, pairAndCarry, patchPersistedStores, REPORT_CONNECTOR,
  requireDocker, sendMessage,
} from './cloudHelpers';

const title = '提交周报';
const connector = 'reports';
const tool = `${connector}__submit_report`;
const input = { week: '本周' };
const userText = `${tool} ${canonicalize(input)}`;
let root: ElectronDataRoot;
let app: ElectronApplication | undefined;
let server: CloudServer;
let mock: OpenAiMock;
let calls: ConnectorCalls | undefined;

/**
 * The calls of the spec connector (report-connector.ts), as this host sees them: a call writes
 * `called` into its connector environment's folder under `<data>/workspaces`. Every call after the
 * first is answered with the count; the first is never answered, so it outlasts the server's
 * 30-second call timeout and the server cannot tell whether it took effect.
 */
class ConnectorCalls {
  private readonly folders: string[] = [];
  private readonly timer: NodeJS.Timeout;

  constructor(dataDir: string) {
    const workspaces = path.join(dataDir, 'workspaces');
    this.timer = setInterval(() => {
      if (!fs.existsSync(workspaces)) return;
      for (const name of fs.readdirSync(workspaces)) {
        const folder = path.join(workspaces, name);
        if (this.folders.includes(folder) || !fs.existsSync(path.join(folder, 'called'))) continue;
        this.folders.push(folder);
        if (this.folders.length > 1) fs.writeFileSync(path.join(folder, 'answer'), String(this.folders.length));
      }
    }, 100);
  }

  get count(): number {
    return this.folders.length;
  }

  stop(): void {
    clearInterval(this.timer);
  }
}

/** The tool results of each model request that carries any. */
function toolResults(requests: MockRequest[]): string[][] {
  return requests.flatMap((request) => {
    const messages = (request.body as { messages?: { role?: string; content?: unknown }[] }).messages ?? [];
    const results = messages.filter((message) => message.role === 'tool')
      .map((message) => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content)));
    return results.length > 0 ? [results] : [];
  });
}

function externalOps(): { state: string; resolution: string | null }[] {
  return server.query('SELECT state, resolution FROM external_ops');
}

test.describe('S9 不确定这一步有没有完成', () => {
  test.describe.configure({ timeout: 300_000 });
  test.beforeAll(async () => {
    requireDocker();
    buildCloudServer();
    buildTaskImage();
    await buildConnectorImage();
  });
  test.afterEach(async () => {
    calls?.stop();
    if (app) await closeAbuElectron(app);
    await server?.stop();
    await mock?.close();
    if (root) removeElectronDataRoot(root);
  });

  for (const [label, choice] of [
    ['已经完成，继续', 'completed'], ['再做一次', 'retry'], ['停止任务', 'stop'],
  ] as const) {
    test(`S9 ${label}`, async () => {
      root = createElectronDataRoot();
      mock = await startOpenAiMock(cloudTaskModel({ [title]: [{ tool, input }, { reply: '周报处理结束。' }] }));
      server = new CloudServer(root.rootDir, { port: 27887 });
      await server.start();
      const counted = new ConnectorCalls(server.dataDir);
      calls = counted;
      const opened = await openAbu(root);
      app = opened.app;
      const { page } = opened;
      await configureLocalMockProvider(page, mock.baseUrl, { supportsTools: true, permissionMode: 'autonomous' });
      // The program exists only in the test connector image, so the connector runs on the server.
      await patchPersistedStores(page, { 'abu-mcp-store': { created: 1, state: { servers: {
        [connector]: { config: {
          name: connector, transport: 'stdio', command: 'node', args: ['/opt/abu-test/report-connector.mjs'], env: {}, enabled: true,
        } },
      } } } });
      await pairAndCarry(page, server);
      await chooseRunLocation(page, '云端');
      await sendMessage(page, title);
      const status = cloudTaskStatus(page);
      const card = status.getByRole('group', { name: '不确定这一步有没有完成' });
      await expect(card).toBeVisible({ timeout: 150_000 });
      const [run] = server.query<{ id: string }>("SELECT id FROM runs WHERE state = 'waiting'");
      expect(calls.count).toBe(1);
      expect(externalOps()).toEqual([{ state: 'uncertain', resolution: null }]);
      await pressWhenSettled(card.getByRole('button', { name: '查看详细信息' }));
      await expect(card.getByText(userText)).toBeVisible();
      await pressWhenSettled(card.getByRole('button', { name: label }));
      if (choice === 'retry') {
        const confirm = page.getByRole('alertdialog', { name: '确定再做一次？' });
        await expect(confirm).toBeVisible();
        // Choosing 「再做一次」 only asks; nothing runs before the answer.
        expect(calls.count).toBe(1);
        expect(externalOps()).toEqual([{ state: 'uncertain', resolution: null }]);
        await pressWhenSettled(confirm.getByRole('button', { name: label }));
      }
      await expect(card).toBeHidden();
      if (choice === 'stop') {
        await eventually(() => server.query<{ state: string }>('SELECT state FROM runs WHERE id = ?', run.id)[0].state === 'stopped',
          'the run stops on the server');
      } else {
        await cloudTaskFinished(server, title);
      }
      expect(calls.count).toBe(choice === 'retry' ? 2 : 1);
      expect(externalOps()).toEqual([
        choice === 'retry' ? { state: 'completed', resolution: null } : { state: 'resolved', resolution: choice },
      ]);
      const results = toolResults(mock.requests);
      if (choice === 'retry') {
        // The model receives the result of the second call once.
        expect(results.length).toBeGreaterThan(0);
        for (const result of results) {
          expect(result).toHaveLength(1);
          expect(result[0]).toContain('第 2 次提交完成');
        }
      } else {
        expect(results.flat().some((result) => result.includes('提交完成'))).toBe(false);
      }
    });
  }

  test('S9 再做一次：这台电脑执行到一半时应用退出，重新打开后再执行一次', async () => {
    root = createElectronDataRoot();
    // The program and its folder are on this computer, so the server offers the connector's tool as one of this computer.
    const folder = makeFolder(root.rootDir, '周报提交', {});
    const program = path.join(root.rootDir, 'report-connector.mjs');
    fs.copyFileSync(REPORT_CONNECTOR, program);
    const [called, ready] = [path.join(folder, 'called'), path.join(folder, 'ready')];
    const step = { tool: '', input };
    mock = await startOpenAiMock(cloudTaskModel({ [title]: [step, { reply: '周报处理结束。' }] }));
    server = new CloudServer(root.rootDir, { port: 27887 });
    await server.start();
    const opened = await openAbu(root);
    app = opened.app;
    await configureLocalMockProvider(opened.page, mock.baseUrl, { supportsTools: true, permissionMode: 'autonomous' });
    await patchPersistedStores(opened.page, {
      'abu-mcp-store': { created: 1, state: { servers: {
        [connector]: {
          config: { name: connector, transport: 'stdio', command: process.execPath, args: [program, folder], env: {}, enabled: true },
          status: 'disconnected', tools: [],
        },
      } } },
      'abu-cloud-remote-control': { created: 1, state: { allowRemoteControl: true } },
    });
    await eventually(() => fs.existsSync(ready), 'the connector runs on this computer', 60_000);
    await pairAndCarry(opened.page, server);
    const offered = () => server.query<{ tools: string }>('SELECT tools FROM device_connectors')[0]?.tools ?? '';
    await eventually(() => offered().includes(tool), 'the server knows the tool of this computer', 60_000);
    const [{ id: deviceId }] = server.query<{ id: string }>('SELECT id FROM devices');
    step.tool = `device_${tool}_${createHash('sha256').update(JSON.stringify([deviceId, tool])).digest('hex').slice(0, 12)}`;

    await chooseRunLocation(opened.page, '云端');
    await sendMessage(opened.page, title);
    await eventually(() => fs.existsSync(called), 'this computer carries out the step', 90_000);
    fs.rmSync(ready);
    await closeAbuElectron(app);
    app = undefined;
    await eventually(() => externalOps()[0]?.state === 'uncertain', 'nobody knows whether the step took effect', 90_000);
    fs.rmSync(called);
    fs.writeFileSync(path.join(folder, 'answer'), '2');

    const reopened = await openAbu(root);
    app = reopened.app;
    const { page } = reopened;
    await eventually(() => fs.existsSync(ready), 'the connector runs again', 60_000);
    const showSidebar = page.getByRole('button', { name: /^显示侧栏/ });
    if (await showSidebar.isVisible()) await showSidebar.click();
    await page.getByRole('region', { name: '等你处理' }).getByRole('button').filter({ hasText: title }).first().click();
    const card = cloudTaskStatus(page).getByRole('group', { name: '不确定这一步有没有完成' });
    await expect(card).toBeVisible({ timeout: 60_000 });
    expect(fs.existsSync(called)).toBe(false);
    await pressWhenSettled(card.getByRole('button', { name: '再做一次' }));
    await pressWhenSettled(page.getByRole('alertdialog', { name: '确定再做一次？' }).getByRole('button', { name: '再做一次' }));
    await cloudTaskFinished(server, title);
    expect(fs.existsSync(called)).toBe(true);
    expect(externalOps()).toEqual([{ state: 'completed', resolution: null }]);
    expect(toolResults(mock.requests).at(-1)).toEqual([expect.stringContaining('第 2 次提交完成')]);
  });
});
