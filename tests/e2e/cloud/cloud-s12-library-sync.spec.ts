/**
 * S12 记忆、技能和专家在各处一致, in the real Electron shell against a real server
 * (tests/e2e/cloud/cloudHelpers.ts). The desktop pairs, carries its library to the server, and the
 * spec then changes the library on either side: a file written into the server's library is
 * what a cloud task that remembers something leaves there.
 */
import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import type { ElectronApplication, Page } from 'playwright';
import {
  closeAbuElectron,
  createElectronDataRoot,
  pressWhenSettled,
  removeElectronDataRoot,
  type ElectronDataRoot,
} from '../electronHelpers';
import {
  buildCloudServer,
  CloudServer,
  desktopLibraryDir,
  eventually,
  openAbu,
  pairAndCarry,
  requireDocker,
  saveEvidence,
  writeLibraryFile,
} from './cloudHelpers';

const PORT = 27882;
const READY_TIMEOUT = 45_000;
const SYNC_TIMEOUT = 30_000;
const memory = (name: string, body: string) => `---\nname: ${name}\ndescription: ${name}\ntype: user\n---\n${body}\n`;
const WEEKLY = 'memory/weekly-report.md';
const WEEKLY_CONTENT = memory('周报格式', '周报按三段写。');

let app: ElectronApplication | undefined;
let dataRoot: ElectronDataRoot | undefined;
let server: CloudServer | undefined;

/** Pairs a desktop that holds one memory and carries it to the server. */
async function connected(): Promise<Page> {
  dataRoot = createElectronDataRoot();
  writeLibraryFile(desktopLibraryDir(dataRoot), WEEKLY, WEEKLY_CONTENT);
  server = new CloudServer(dataRoot.rootDir, { port: PORT });
  await server.start();
  const opened = await openAbu(dataRoot);
  app = opened.app;
  await pairAndCarry(opened.page, server);
  expect(read(serverPath(WEEKLY))).toBe(WEEKLY_CONTENT);
  return opened.page;
}

function serverPath(relative: string): string {
  return path.join(server!.libraryDir, relative);
}

function desktopPath(relative: string): string {
  return path.join(desktopLibraryDir(dataRoot!), relative);
}

function read(file: string): string | undefined {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined;
}

/** 「设置 → 记忆」. */
async function openMemorySettings(page: Page): Promise<void> {
  await page.getByRole('button', { name: /^(我|Me|登录 \/ 注册|Sign in \/ Sign up)$/ }).first().click();
  await page.getByRole('menuitem', { name: /^(设置|Settings)$/ }).click();
  await page.getByRole('navigation', { name: '设置' }).getByRole('button', { name: '记忆', exact: true }).click();
}

test.describe('S12 记忆、技能和专家在各处一致', () => {
  test.beforeAll(() => {
    requireDocker();
    buildCloudServer();
  });

  test.afterEach(async () => {
    if (app) await closeAbuElectron(app);
    app = undefined;
    await server?.stop();
    server = undefined;
    if (dataRoot) removeElectronDataRoot(dataRoot);
    dataRoot = undefined;
  });

  test('S12 Given the computer is connected, Then memory, skills and experts written on either side are the same one copy on both', async () => {
    const page = await connected();

    // A skill installed and a memory remembered on the computer.
    const skill = '---\nname: meeting-notes\ndescription: 整理会议纪要\n---\n按议题整理会议纪要。\n';
    const expert = '---\nname: translator\ndescription: 翻译\n---\n你是一位翻译。\n';
    const desktopMemory = memory('回复语气', '回复保持简短。');
    writeLibraryFile(desktopLibraryDir(dataRoot!), 'skills/meeting-notes/SKILL.md', skill);
    writeLibraryFile(desktopLibraryDir(dataRoot!), 'agents/translator/AGENT.md', expert);
    writeLibraryFile(desktopLibraryDir(dataRoot!), 'memory/reply-tone.md', desktopMemory);
    await eventually(() => read(serverPath('skills/meeting-notes/SKILL.md')) === skill, 'the new skill reaches the server', SYNC_TIMEOUT);
    await eventually(() => read(serverPath('agents/translator/AGENT.md')) === expert, 'the new expert reaches the server', SYNC_TIMEOUT);
    await eventually(() => read(serverPath('memory/reply-tone.md')) === desktopMemory, 'the new memory reaches the server', SYNC_TIMEOUT);

    // Something a cloud task remembered on the server.
    const cloudMemory = memory('出差偏好', '出差优先坐高铁。');
    writeLibraryFile(server!.libraryDir, 'memory/travel.md', cloudMemory);
    await eventually(() => read(desktopPath('memory/travel.md')) === cloudMemory, 'the cloud memory reaches the computer', SYNC_TIMEOUT);

    // An edit on the computer replaces the server's copy.
    const edited = memory('周报格式', '周报按四段写，最后加风险。');
    writeLibraryFile(desktopLibraryDir(dataRoot!), WEEKLY, edited);
    await eventually(() => read(serverPath(WEEKLY)) === edited, 'the edit reaches the server', SYNC_TIMEOUT);

    await openMemorySettings(page);
    for (const name of ['周报格式', '回复语气', '出差偏好']) {
      await expect(page.getByRole('button', { name: new RegExp(name) })).toBeVisible();
    }
    await saveEvidence(page, 's12-memory-list');
  });

  test('S12 Given the computer is connected, When a memory is deleted in 设置 → 记忆, Then the server deletes it too', async () => {
    const page = await connected();
    await openMemorySettings(page);
    await page.getByRole('button', { name: /周报格式/ }).click();
    await page.getByRole('button', { name: '删除', exact: true }).click();
    const question = page.getByRole('alertdialog', { name: '删除记忆' });
    await expect(question).toContainText('周报格式');
    await pressWhenSettled(question.getByRole('button', { name: '删除', exact: true }));
    await expect(page.getByRole('button', { name: /周报格式/ })).toHaveCount(0);
    expect(fs.existsSync(desktopPath(WEEKLY))).toBe(false);

    await eventually(() => !fs.existsSync(serverPath(WEEKLY)), 'the server deletes the memory', SYNC_TIMEOUT);
    await saveEvidence(page, 's12-memory-deleted');
    // The deletion stays: the server does not send the memory back.
    await expect.poll(() => fs.existsSync(desktopPath(WEEKLY)), { timeout: 5_000, intervals: [1_000] }).toBe(false);
  });

  test('S12 Given the computer cannot reach the server, Then it keeps its copy and its edits reach the server in order once connected', async () => {
    await connected();
    await server!.stop();

    // The computer keeps working on its own copy; the last edit of one memory is the one that counts.
    writeLibraryFile(desktopLibraryDir(dataRoot!), WEEKLY, memory('周报格式', '第一次修改。'));
    await new Promise(resolve => setTimeout(resolve, 2_000));
    const last = memory('周报格式', '第二次修改。');
    writeLibraryFile(desktopLibraryDir(dataRoot!), WEEKLY, last);
    const skill = '---\nname: offline-skill\ndescription: 离线时新装\n---\n离线时新装的技能。\n';
    writeLibraryFile(desktopLibraryDir(dataRoot!), 'skills/offline-skill/SKILL.md', skill);
    expect(read(desktopPath(WEEKLY))).toBe(last);
    expect(read(serverPath(WEEKLY))).toBe(WEEKLY_CONTENT);

    await server!.start();
    await eventually(() => read(serverPath(WEEKLY)) === last, 'the last offline edit reaches the server', READY_TIMEOUT);
    await eventually(() => read(serverPath('skills/offline-skill/SKILL.md')) === skill, 'the offline skill reaches the server', SYNC_TIMEOUT);
  });
});
