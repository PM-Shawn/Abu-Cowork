import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { canonicalize } from 'json-canonicalize';
import type { ElectronApplication } from 'playwright';
import {
  closeAbuElectron, configureLocalMockProvider, createElectronDataRoot, pressWhenSettled,
  removeElectronDataRoot, type ElectronDataRoot,
} from '../electronHelpers';
import { startOpenAiMock, type OpenAiMock } from '../openAiMock';
import {
  buildCloudServer, buildTaskImage, chooseRunLocation, CloudServer, cloudTaskFinished, cloudTaskModel,
  cloudTaskStatus, eventually, openAbu, pairAndCarry, requireDocker, sendMessage, withWaitStore,
} from './cloudHelpers';

const title = '提交周报';
const input = { method: 'POST', url: 'http://127.0.0.1/reports' };
const userText = `POST ${input.url}`;
let root: ElectronDataRoot;
let app: ElectronApplication;
let server: CloudServer;
let mock: OpenAiMock;

test.describe('S9 不确定这一步有没有完成', () => {
  test.describe.configure({ timeout: 240_000 });
  test.beforeAll(() => {
    requireDocker();
    buildCloudServer();
    buildTaskImage();
  });
  test.afterEach(async () => {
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
      mock = await startOpenAiMock(cloudTaskModel({
        [title]: [
          { tool: 'ask_user_question', input: { questions: [{
            header: '范围', question: '提交哪份周报？', multiSelect: false,
            options: [{ label: '本周' }, { label: '上周' }],
          }] } },
          { tool: 'http_fetch', input },
          { reply: '操作结束。' },
        ],
      }));
      server = new CloudServer(root.rootDir, { port: 27887 });
      await server.start();
      const opened = await openAbu(root);
      app = opened.app;
      const { page } = opened;
      await configureLocalMockProvider(page, mock.baseUrl, { supportsTools: true, permissionMode: 'autonomous' });
      await pairAndCarry(page, server);
      await chooseRunLocation(page, '云端');
      await sendMessage(page, title);
      const status = cloudTaskStatus(page);
      const question = status.getByRole('group', { name: '提交哪份周报？' });
      await expect(question).toBeVisible({ timeout: 90_000 });
      // While the worker is suspended, give its next tool call an interrupted operation.
      // Answering the question makes the daemon publish the remaining wait. A retry uses
      // the same call id and reaches the server's loopback egress denial without sending data.
      const [run] = server.query<{ id: string; conversation_id: string }>("SELECT id, conversation_id FROM runs WHERE state = 'waiting'");
      const opId = await withWaitStore(server, (store, waits) => {
        const op = waits.beginOperation(store, {
          runId: run.id, conversationId: run.conversation_id, toolUseId: `call-${title}-1`, toolName: 'http_fetch',
          inputDigest: createHash('sha256').update(canonicalize(input)).digest('hex'), userText, confirmedText: '',
        });
        if (op.kind !== 'execute') throw new Error('Expected a new external operation');
        waits.markUncertain(store, op.opId);
        return op.opId;
      });
      await pressWhenSettled(question.getByRole('button', { name: /本周/ }));
      await pressWhenSettled(question.getByRole('button', { name: '提交', exact: true }));
      const card = status.getByRole('group', { name: '不确定这一步有没有完成' });
      await pressWhenSettled(card.getByRole('button', { name: '查看详细信息' }));
      await expect(card.getByText(userText)).toBeVisible();
      await pressWhenSettled(card.getByRole('button', { name: label }));
      if (choice === 'retry') {
        const confirm = page.getByRole('alertdialog', { name: '确定再做一次？' });
        await pressWhenSettled(confirm.getByRole('button', { name: label }));
      }
      await expect(card).toBeHidden();
      if (choice === 'stop') {
        await eventually(() => server.query<{ state: string }>('SELECT state FROM runs WHERE id = ?', run.id)[0].state === 'stopped',
          'the run stops on the server');
      } else {
        await cloudTaskFinished(server, title);
      }
      expect(server.query('SELECT state, resolution FROM external_ops WHERE id = ?', opId)).toEqual([
        choice === 'retry' ? { state: 'completed', resolution: null } : { state: 'resolved', resolution: choice },
      ]);
    });
  }
});
