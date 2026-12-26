/**
 * S21 云端任务处理和修改图片, in the real Electron shell against a real server
 * (tests/e2e/cloud/cloudHelpers.ts): a cloud task resizes a picture, its card offers 「修改图片」, and
 * an edit with a comment on the picture reaches the task with its pictures and instructions. After
 * the conversation moved back, this computer carries the edit out; its image service is a stand-in.
 *
 * The request to the image service is covered by server/src/daemon/images.integration.test.ts:
 * a cloud task reaches no address of the machine this test runs on.
 */
import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import type { ElectronApplication } from 'playwright';
import {
  closeAbuElectron,
  configureLocalMockProvider,
  createElectronDataRoot,
  removeElectronDataRoot,
  type ElectronDataRoot,
} from '../electronHelpers';
import { addRegionImageBackend, IMAGE_SERVICE_KEY } from '../imageServiceHelpers';
import { CHAT_PLACEHOLDER, startOpenAiMock, type OpenAiMock } from '../openAiMock';
import {
  answerOpenDialog,
  buildCloudServer,
  buildTaskImage,
  chooseRunLocation,
  CloudServer,
  cloudTaskFinished,
  cloudTaskModel,
  makeFolder,
  openAbu,
  pairAndCarry,
  requireDocker,
  saveEvidence,
  sendMessage,
} from './cloudHelpers';

const PORT = 27932;
const TASK_TIMEOUT = 90_000;
const MAKE = '准备商品图片';
const EDIT = '把背景换成绿色';
const RESUME = '接着修改这张图片';

interface SavedEdit {
  id: string;
  prompt: string;
  comments: { text: string }[];
  attachmentRefs: { kind: string; fileRef: { originalPath: string; contentDigest: string } }[];
}

let app: ElectronApplication | undefined;
let dataRoot: ElectronDataRoot | undefined;
let server: CloudServer | undefined;
let mock: OpenAiMock | undefined;

test.describe('S21 云端任务处理和修改图片', () => {
  test.describe.configure({ timeout: 240_000 });

  test.beforeAll(() => {
    requireDocker();
    buildCloudServer();
    buildTaskImage();
  });

  test.afterEach(async () => {
    if (app) await closeAbuElectron(app);
    app = undefined;
    await server?.stop();
    server = undefined;
    await mock?.close();
    mock = undefined;
    if (dataRoot) removeElectronDataRoot(dataRoot);
    dataRoot = undefined;
  });

  test('S21 Given a picture a cloud task made, When the user comments on it and sends an edit, Then the task receives the picture, the marked copy and the request, the image service of this computer is on the server, and this computer can carry the edit out after a move back', async () => {
    const picture = (await sharp({ create: { width: 80, height: 60, channels: 3, background: '#dbc6a0' } }).png().toBuffer()).toString('base64');
    dataRoot = createElectronDataRoot();
    const scripts: Parameters<typeof cloudTaskModel>[0] = {
      [MAKE]: [
        { tool: 'run_command', input: { command: `printf %s ${picture} | base64 -d > /workspace/coffee.png` } },
        { tool: 'process_image', input: { input_path: '/workspace/coffee.png', output_path: '/workspace/coffee-large.png', action: 'resize', width: 800, height: 600 } },
        { reply: '商品图片准备好了。' },
      ],
      [EDIT]: [
        { tool: 'run_command', input: { command: 'cd /workspace/.abu-attachments && sha256sum */image-edit-*.png' } },
        { reply: '修改要求收到了。' },
      ],
    };
    mock = await startOpenAiMock(cloudTaskModel(scripts));
    server = new CloudServer(dataRoot.rootDir, { port: PORT });
    await server.start();
    const opened = await openAbu(dataRoot);
    app = opened.app;
    const { page } = opened;
    await configureLocalMockProvider(page, mock.baseUrl, { supportsTools: true, permissionMode: 'autonomous' });
    await addRegionImageBackend(page);
    await pairAndCarry(page, server);

    await chooseRunLocation(page, '云端');
    await sendMessage(page, MAKE);
    await cloudTaskFinished(server, MAKE);
    await expect(page.getByRole('main').getByText('商品图片准备好了。')).toBeVisible({ timeout: TASK_TIMEOUT });
    const card = page.locator('.group\\/card').filter({ has: page.getByRole('img', { name: 'coffee-large.png', exact: true }) }).first();
    await expect(card).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect.poll(() => card.getByRole('img').evaluate(element => (element as HTMLImageElement).naturalWidth)).toBe(800);
    await card.hover();
    await card.getByRole('button', { name: '修改图片', exact: true }).click();

    const preview = page.locator('[role="tabpanel"]:not([hidden])');
    await expect(preview.getByRole('button', { name: '批注', exact: true })).toBeVisible();
    const composer = page.getByPlaceholder(CHAT_PLACEHOLDER);
    await composer.fill(EDIT);
    await preview.getByRole('button', { name: '批注', exact: true }).click();
    await preview.getByRole('img', { name: 'coffee-large.png', exact: true }).click();
    const comment = page.getByRole('textbox', { name: '批注 1', exact: true });
    await expect(comment).toBeFocused();
    await comment.fill('保留包装文字');
    await comment.press('Enter');
    await saveEvidence(page, 's21-image-edit-draft');
    await composer.press('Enter');

    await expect(page.getByRole('main').getByText('修改要求收到了。')).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(page.getByRole('main').getByText(EDIT, { exact: true })).toHaveCount(1);
    await expect(page.getByText('正在修改图片…')).toHaveCount(0);
    await expect(composer).toHaveValue('');
    await expect(page.getByTestId('image-edit-reference')).toHaveCount(0);
    await saveEvidence(page, 's21-image-edit-sent');

    const [row, ...others] = server.query<{ request: string; state: string }>('SELECT request, state FROM image_edits');
    expect(others).toEqual([]);
    expect(row.state).toBe('submitted');
    const edit = JSON.parse(row.request) as SavedEdit;
    expect(edit).toMatchObject({ prompt: EDIT, comments: [{ text: '保留包装文字' }] });
    expect(edit.attachmentRefs.map(item => item.kind)).toEqual(['source', 'reference']);

    const asked = mock.requests.map(request => request.body as { messages: { role: string; content: unknown }[]; tools?: { function: { name: string } }[] })
      .filter(body => body.tools?.length && JSON.stringify(body.messages).includes(EDIT));
    expect(JSON.stringify(asked[0].messages)).toContain(`Call edit_image with request_id \\"${edit.id}\\"`);
    expect(asked[0].tools!.map(tool => tool.function.name)).toContain('edit_image');
    const inTask = JSON.stringify(asked.at(-1)!.messages.filter(message => message.role === 'tool').at(-1));
    for (const { kind, fileRef } of edit.attachmentRefs) {
      expect(fileRef.originalPath).toBe(`/workspace/.abu-attachments/${edit.id}/image-edit-${kind}.png`);
      expect(inTask).toContain(`${fileRef.contentDigest}  ${edit.id}/image-edit-${kind}.png`);
    }

    const [{ value }] = server.query<{ value: string }>("SELECT value FROM settings WHERE key LIKE 'migration:preferences:%'");
    expect(value).toContain('imageService');
    expect(fs.readFileSync(path.join(server.dataDir, 'abu.db')).includes(IMAGE_SERVICE_KEY)).toBe(false);
    expect(JSON.stringify(mock.requests)).not.toContain(IMAGE_SERVICE_KEY);
    const kept = fs.readdirSync(dataRoot.rootDir, { recursive: true, encoding: 'utf8' }).filter(name => /cloud-edits.+\.png$/.test(name));
    expect(kept).toEqual([]);

    // The cloud has not sent the edit. Back on this computer it can be carried out, with its pictures and comments.
    await app.evaluate((_electron, result) => {
      const calls: string[] = [];
      Object.assign(globalThis, { imageServiceCalls: calls });
      const { fetch } = globalThis;
      globalThis.fetch = async (input, init) => {
        if (!String(input).startsWith('https://ark.cn-beijing.volces.com/')) return fetch(input, init);
        calls.push(String(init!.body));
        return Response.json({ data: [{ b64_json: result }] });
      };
    }, (await sharp({ create: { width: 800, height: 600, channels: 3, background: '#2f8f4e' } }).png().toBuffer()).toString('base64'));
    await page.getByRole('button', { name: '云端', exact: true }).click();
    await page.getByRole('menuitem', { name: '移回这台电脑' }).click();
    const folder = makeFolder(dataRoot.rootDir, 'Pictures', {});
    await answerOpenDialog(app, [folder]);
    await page.getByTestId('cloud-task-status').getByRole('button', { name: '选择存放位置', exact: true }).click();
    await expect(page.getByTestId('conversation-location-badge')).toHaveText('这台电脑', { timeout: TASK_TIMEOUT });
    await expect(page.getByText('正在修改图片…')).toHaveCount(0);
    scripts[RESUME] = [{ tool: 'edit_image', input: { request_id: edit.id } }, { reply: '背景换好了。' }];
    await composer.fill(RESUME);
    await composer.press('Enter');
    await expect(page.getByRole('main').getByText('背景换好了。')).toBeVisible({ timeout: TASK_TIMEOUT });
    const calls = await app.evaluate(() => (globalThis as unknown as { imageServiceCalls: string[] }).imageServiceCalls);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(EDIT);
    expect(calls[0]).toContain('保留包装文字');
    expect((JSON.parse(calls[0]) as { image: string[] }).image).toHaveLength(2);
    const told = mock.requests.map(request => JSON.stringify(request.body)).filter(body => body.includes(RESUME)).at(-1);
    expect(told).toContain('Image edit completed. The application has displayed 1 image result(s)');
    const shown = page.locator('.group\\/card').filter({ has: page.getByRole('img') }).last();
    await expect.poll(() => shown.getByRole('img').first().evaluate(element => {
      const image = element as HTMLImageElement;
      const context = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d')!;
      context.drawImage(image, 0, 0, 1, 1);
      return [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)];
    }), { timeout: TASK_TIMEOUT }).toEqual([0x2f, 0x8f, 0x4e]);
    await expect(page.getByRole('main').getByText('正在修改图片…')).toHaveCount(0);
    await saveEvidence(page, 's21-image-edit-carried-out-here');
  });
});
