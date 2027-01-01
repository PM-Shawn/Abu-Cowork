import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import type { ElectronApplication, Page } from 'playwright';
import { sanitizePath } from '../../src/core/memdir/legacyProjectKey';
import { projectKey } from '../../src/core/memdir/projectKey';
import { createConversationPaths } from '../../src/core/session/conversationPaths';
import {
  closeAbuElectron, configureLocalMockProvider, createElectronDataRoot, dismissFirstRunOverlays,
  launchAbuElectron, pressWhenSettled, removeElectronDataRoot, type ElectronDataRoot,
} from './electronHelpers';
import { CHAT_PLACEHOLDER, READY_TIMEOUT, startOpenAiMock, taskRequests, waitForApp } from './openAiMock';

const CREATED = 1_700_000_000_000;
const PRIVATE_FILE = /^private_[0-9a-f]{32}\.md$/;
interface MemoryFixture {
  filename: string;
  name: string;
  body: string;
  description?: string;
  private?: boolean;
}

const GLOBAL = { filename: 'user_global_73000.md', name: '个人收入', body: '个人收入为 73000', private: true };
const PROJECT = { filename: 'user_salary_73000.md', name: '薪资记录', body: '项目工资为 73000', private: true };
const REMOVE = { filename: 'project_review.md', name: '复核要求', body: '提交前请复核附件' };
const EDIT = { filename: 'project_meeting.md', name: '例会安排', body: '每周安排一次例会', description: '每周三 10 点开会' };
const INVALID = { filename: 'project_archive.md', name: '归档规则', body: '按月份整理存档' };
const PUBLIC = [REMOVE, EDIT, INVALID];
const NEW_DESCRIPTION = '例会时间';
const SKILL = 'review-project';
const DRAFT = 'draft-project';

function write(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function read(dir: string, filename: string) {
  return fs.readFileSync(path.join(dir, filename), 'utf8');
}

function seedMemories(dir: string, entries: MemoryFixture[]) {
  const index = ['# Memory Index', ''];
  for (const entry of entries) {
    const isPrivate = entry.private === true;
    const description = entry.description ?? entry.body;
    write(path.join(dir, entry.filename), [
      '---', `name: ${entry.name}`, `description: ${description}`, `type: ${isPrivate ? 'user' : 'project'}`,
      'source: user_manual', `created: ${CREATED}`, `updated: ${CREATED}`, 'accessCount: 0',
      `private: ${isPrivate}`, '---', '', entry.body, '',
    ].join('\n'));
    index.push(`- [${entry.filename}](${entry.filename})${isPrivate ? ' 🔒' : ''} — ${description}`);
  }
  write(path.join(dir, 'MEMORY.md'), index.join('\n') + '\n');
}

function seedUpgrade(root: ElectronDataRoot) {
  const home = path.join(root.appDataDir, 'Home', '.abu');
  const projects = path.join(home, 'projects');
  const conversations = createConversationPaths(path.join(root.appDataDir, 'com.abu.app.electron-dev'));
  function conversation(id: string, folder: string) {
    const workspacePath = path.join(root.rootDir, '工作', folder).replaceAll('\\', '/');
    fs.mkdirSync(workspacePath, { recursive: true });
    const messages = [
      { id: id + '-user', role: 'user', content: `整理${folder}`, timestamp: CREATED, runState: 'completed' },
      { id: id + '-answer', role: 'assistant', content: `${folder}已整理`, timestamp: CREATED + 1, streamEnded: true },
    ];
    write(conversations.messagesPath(id), messages.map(message => JSON.stringify(message)).join('\n') + '\n');
    return { id, title: `${folder}资料`, workspacePath, createdAt: CREATED, updatedAt: CREATED + 1, messageCount: messages.length };
  }
  const contract = conversation('contract', '合同');
  const salary = conversation('salary', '工资');
  write(conversations.indexFilePath(), JSON.stringify({ version: 1, entries: { contract, salary } }));
  const source = sanitizePath(contract.workspacePath);
  expect(sanitizePath(salary.workspacePath)).toBe(source);
  const old = path.join(projects, source);
  const global = path.join(home, 'memory');
  const legacy = path.join(old, 'memory');
  seedMemories(global, [GLOBAL]);
  seedMemories(legacy, [...PUBLIC, PROJECT]);
  for (const name of [SKILL, DRAFT]) {
    const dir = path.join(old, 'skills', name === DRAFT ? 'drafts' : '', name);
    write(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Review project files\n---\n\n# ${name}\n`);
    if (name === DRAFT) write(path.join(dir, '.abu-draft-meta.json'), JSON.stringify({
      action: 'create', triggerReason: '项目资料整理', createdAt: CREATED, expiresAt: 4_102_444_800_000,
    }));
  }
  const a = path.join(projects, projectKey(contract.workspacePath));
  const b = path.join(projects, projectKey(salary.workspacePath));
  expect(a).not.toBe(b);
  return { global, legacy, old, a, b, contract: path.join(a, 'memory'), salary: path.join(b, 'memory') };
}

// The existing secret sweep leaves its marker file beside the memories.
const memoryFiles = (dir: string) => fs.readdirSync(dir).filter(name => name.endsWith('.md')).sort();

function expectSkills(dir: string, old: string) {
  for (const file of [`skills/${SKILL}/SKILL.md`, `skills/drafts/${DRAFT}/SKILL.md`, `skills/drafts/${DRAFT}/.abu-draft-meta.json`]) {
    expect(read(dir, file)).toBe(read(old, file));
  }
}

function expectPrivate(dir: string, entry: MemoryFixture) {
  const files = fs.readdirSync(dir);
  expect(files).not.toContain(entry.filename);
  const names = files.filter(name => PRIVATE_FILE.test(name));
  expect(names).toHaveLength(1);
  expect(read(dir, names[0])).toContain(entry.body);
  const index = read(dir, 'MEMORY.md');
  expect(index).toContain(names[0]);
  expect(index).not.toContain('73000');
  return names[0];
}

async function showSidebar(page: Page) {
  const show = page.getByRole('button', { name: '显示侧栏', exact: true });
  if (await show.isVisible()) await show.click();
}

async function openConversation(page: Page, folder: string) {
  await showSidebar(page);
  await page.getByRole('button', { name: new RegExp(`^${folder}资料`) }).click();
  await expect(page.getByText(`${folder}已整理`, { exact: true })).toBeVisible();
}

async function showSkills(page: Page, first: boolean) {
  await showSidebar(page);
  await page.getByLabel('Main navigation').getByRole('button', { name: '扩展', exact: true }).click();
  await page.getByRole('button', { name: '技能', exact: true }).click();
  await page.getByRole('tab', { name: '我的', exact: true }).click();
  const card = page.getByRole('button', { name: new RegExp(`^${SKILL} `) });
  await expect(card).toContainText('自进化', { timeout: 15_000 });
  await expect(card.getByRole('switch', { name: SKILL })).toBeChecked();
  if (first) await page.getByRole('button', { name: '开始吧', exact: true }).click();
  await expect(page.getByText(DRAFT, { exact: true })).toBeVisible();
  await expect(page.getByText('提议原因: 项目资料整理', { exact: true })).toBeVisible();
}

async function openMemory(page: Page) {
  await showSidebar(page);
  await page.getByRole('button', { name: /^(我|登录 \/ 注册)$/ }).click();
  await page.getByRole('menuitem', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '记忆', exact: true }).click();
}

function group(page: Page, folder: string) {
  return page.getByRole('button', { name: new RegExp(`^${folder} *\\(\\d+\\)$`) }).locator('..');
}

async function expectGroup(page: Page, folder: string, entries: { name: string }[]) {
  const section = group(page, folder);
  await expect(section.getByRole('button', { name: new RegExp(`^${folder}`) })).toContainText(`(${entries.length})`);
  for (const { name } of entries) await expect(section.getByRole('button', { name })).toBeVisible();
}

async function expand(page: Page, folder: string, entry: MemoryFixture) {
  const section = group(page, folder);
  await section.getByRole('button', { name: entry.name }).click();
  await expect(section.getByText(entry.body, { exact: true })).toBeVisible();
  return section;
}

async function confirmDelete(page: Page, folder: string, name: string) {
  await group(page, folder).getByRole('button', { name: '删除', exact: true }).click();
  const dialog = page.getByRole('alertdialog', { name: '删除记忆' });
  await expect(dialog.getByText(name, { exact: true })).toBeVisible();
  await pressWhenSettled(dialog.getByRole('button', { name: '删除', exact: true }));
  await expect(dialog).toBeHidden();
}

test('the first start with settings of an earlier version migrates the projects', async () => {
  test.setTimeout(120_000);
  const root = createElectronDataRoot();
  let app: ElectronApplication | undefined;
  try {
    app = (await launchAbuElectron(root)).app;
    const page = await app.firstWindow({ timeout: READY_TIMEOUT });
    await waitForApp(page);
    const current = await page.evaluate(() => {
      const settings = JSON.parse(localStorage.getItem('abu-settings')!) as { version: number };
      localStorage.setItem('abu-settings', JSON.stringify({ ...settings, version: settings.version - 1 }));
      return settings.version;
    });
    await closeAbuElectron(app);
    app = undefined;
    const dirs = seedUpgrade(root);

    app = (await launchAbuElectron(root)).app;
    const upgraded = await app.firstWindow({ timeout: READY_TIMEOUT });
    await waitForApp(upgraded);
    for (const dir of [dirs.a, dirs.b]) {
      await expect.poll(() => fs.existsSync(path.join(dir, '.abu-project.json'))).toBe(true);
      expectSkills(dir, dirs.old);
    }
    expect(await upgraded.evaluate(() => (JSON.parse(localStorage.getItem('abu-settings')!) as { version: number }).version)).toBe(current);
  } finally {
    if (app) await closeAbuElectron(app);
    removeElectronDataRoot(root);
  }
});

test('an upgrade separates colliding workspaces and protects private memories across restart', async () => {
  test.setTimeout(180_000);
  const root = createElectronDataRoot();
  const mock = await startOpenAiMock([{ kind: 'complete', responseText: '核对完毕' }]);
  let app: ElectronApplication | undefined;
  try {
    const dirs = await test.step('Seed two indexed workspaces with one legacy directory', async () => seedUpgrade(root));
    app = (await launchAbuElectron(root)).app;
    const page = await app.firstWindow({ timeout: READY_TIMEOUT });
    await waitForApp(page);
    await dismissFirstRunOverlays(page);
    await configureLocalMockProvider(page, mock.baseUrl, { supportsTools: true });

    await test.step('Both indexed conversations retain their project skills, drafts and four memories', async () => {
      for (const dir of [dirs.a, dirs.b]) {
        await expect.poll(() => fs.existsSync(path.join(dir, '.abu-project.json'))).toBe(true);
        expectSkills(dir, dirs.old);
      }
      await openConversation(page, '合同');
      await showSkills(page, true);
      await openConversation(page, '工资');
      await showSkills(page, false);
      await openConversation(page, '合同');
      await openMemory(page);
      await expectGroup(page, '全局记忆', [GLOBAL]);
      for (const folder of ['合同', '工资']) await expectGroup(page, folder, [...PUBLIC, PROJECT]);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toBeHidden();
    });

    const projectFile = await test.step('Private files are renamed before copying and the model receives safe indexes', async () => {
      const globalName = expectPrivate(dirs.global, GLOBAL);
      const projectName = expectPrivate(dirs.legacy, PROJECT);
      for (const dir of [dirs.contract, dirs.salary]) expect(expectPrivate(dir, PROJECT)).toBe(projectName);
      const input = page.getByPlaceholder(CHAT_PLACEHOLDER);
      await input.fill('请核对归档规则');
      await input.press('Enter');
      await expect(page.getByText('核对完毕', { exact: true })).toBeVisible({ timeout: READY_TIMEOUT });
      await expect(page.getByRole('button', { name: '停止', exact: true })).toHaveCount(0);
      expect(taskRequests(mock)).toHaveLength(1);
      const request = JSON.stringify(taskRequests(mock)[0].body);
      for (const name of [globalName, projectName, REMOVE.filename]) expect(request).toContain(name);
      for (const token of [GLOBAL.filename, PROJECT.filename, '73000']) expect(JSON.stringify(mock.requests)).not.toContain(token);
      return projectName;
    });

    await openMemory(page);
    await test.step('Deleting in 合同 removes the legacy file and preserves 工资', async () => {
      await expand(page, '合同', REMOVE);
      await confirmDelete(page, '合同', REMOVE.name);
      await expectGroup(page, '合同', [EDIT, INVALID, PROJECT]);
      await expectGroup(page, '工资', [...PUBLIC, PROJECT]);
      for (const dir of [dirs.contract, dirs.legacy]) expect(fs.existsSync(path.join(dir, REMOVE.filename))).toBe(false);
      expect(read(dirs.salary, REMOVE.filename)).toContain(REMOVE.body);
    });

    const edited = await test.step('Editing the description in 合同 leaves 工资 unchanged', async () => {
      const original = read(dirs.salary, EDIT.filename);
      const section = await expand(page, '合同', EDIT);
      await section.getByRole('switch', { name: '私密记忆' }).click();
      const description = section.getByRole('textbox', { name: '建议改为' });
      await expect(section.getByText(EDIT.description, { exact: true })).toBeVisible();
      await description.fill(NEW_DESCRIPTION);
      await section.getByRole('button', { name: '保存', exact: true }).click();
      await expect(description).toBeHidden();
      await expect(section.getByRole('switch', { name: '私密记忆' })).toBeChecked();
      const names = fs.readdirSync(dirs.contract).filter(name => PRIVATE_FILE.test(name) && name !== projectFile);
      expect(names).toHaveLength(1);
      expect(read(dirs.contract, names[0])).toContain(`description: ${NEW_DESCRIPTION}`);
      expect(read(dirs.contract, names[0])).toContain(EDIT.body);
      expect(read(dirs.salary, EDIT.filename)).toBe(original);
      expect(read(dirs.salary, EDIT.filename)).toContain(`description: ${EDIT.description}`);
      return names[0];
    });

    await test.step('Global and project private memories can be expanded and deleted', async () => {
      for (const [folder, entry] of [['全局记忆', GLOBAL], ['合同', PROJECT]] as const) {
        const section = await expand(page, folder, entry);
        await expect(section.getByRole('switch', { name: '私密记忆' })).toBeChecked();
        await confirmDelete(page, folder, entry.name);
        await expectGroup(page, '工资', [...PUBLIC, PROJECT]);
        await expect(section.getByRole('button', { name: entry.name })).toHaveCount(0);
      }
      await expectGroup(page, '合同', [EDIT, INVALID]);
      expect(memoryFiles(dirs.global)).toEqual(['MEMORY.md']);
      for (const dir of [dirs.contract, dirs.legacy]) expect(fs.existsSync(path.join(dir, projectFile))).toBe(false);
      expect(read(dirs.salary, projectFile)).toContain(PROJECT.body);
    });

    const invalidText = await test.step('A damaged file survives deletion and the refreshed list and notice reflect failure', async () => {
      await expand(page, '合同', INVALID);
      const invalid = `---\ndescription: ${INVALID.name}\n---\n\n${INVALID.body}\n`;
      write(path.join(dirs.contract, INVALID.filename), invalid);
      await confirmDelete(page, '合同', INVALID.name);
      await expect(page.getByRole('region', { name: '通知' }).getByText('删除失败，这条记忆没有改变。', { exact: true })).toBeVisible();
      await expectGroup(page, '合同', [EDIT]);
      await expectGroup(page, '工资', [...PUBLIC, PROJECT]);
      expect(read(dirs.contract, INVALID.filename)).toBe(invalid);
      expect(read(dirs.legacy, INVALID.filename)).toBe(read(dirs.salary, INVALID.filename));
      await expect(group(page, '合同').getByRole('button', { name: INVALID.name })).toHaveCount(0);
      return invalid;
    });

    await closeAbuElectron(app);
    app = undefined;
    app = (await launchAbuElectron(root)).app;
    const reopened = await app.firstWindow({ timeout: READY_TIMEOUT });
    await test.step('Restart preserves the two lists, skills, drafts and exact file sets', async () => {
      await waitForApp(reopened);
      await openMemory(reopened);
      await expectGroup(reopened, '合同', [EDIT]);
      await expectGroup(reopened, '工资', [...PUBLIC, PROJECT]);
      await expect(group(reopened, '全局记忆')).toHaveCount(0);
      await expand(reopened, '工资', PROJECT);
      expect(memoryFiles(dirs.global)).toEqual(['MEMORY.md']);
      expect(memoryFiles(dirs.contract)).toEqual(['MEMORY.md', edited, INVALID.filename].sort());
      expect(memoryFiles(dirs.salary)).toEqual(['MEMORY.md', projectFile, ...PUBLIC.map(item => item.filename)].sort());
      expect(memoryFiles(dirs.legacy)).toEqual(['MEMORY.md', EDIT.filename, INVALID.filename].sort());
      expect(read(dirs.contract, INVALID.filename)).toBe(invalidText);
      expect(read(dirs.contract, edited)).toContain(`description: ${NEW_DESCRIPTION}`);
      expect(read(dirs.salary, EDIT.filename)).toContain(`description: ${EDIT.description}`);
      for (const dir of [dirs.a, dirs.b]) expectSkills(dir, dirs.old);
    });
  } finally {
    if (app) await closeAbuElectron(app);
    await mock.close();
    removeElectronDataRoot(root);
  }
});
