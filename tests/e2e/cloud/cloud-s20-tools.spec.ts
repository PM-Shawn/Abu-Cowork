/**
 * S20 云端任务使用技能、记忆和文件工具, in the real Electron shell against a real server
 * (tests/e2e/cloud/cloudHelpers.ts): a cloud task loads a skill carried from this computer with its
 * files and its checks, reads and saves memories, reads a result too long for the conversation, and
 * shows files and charts as a task on this computer does.
 *
 * Web search is covered by server/src/daemon/webSearch.test.ts: a cloud task reaches no address of
 * the machine this test runs on.
 */
import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import type { ElectronApplication, Page } from 'playwright';
import {
  closeAbuElectron,
  configureLocalMockProvider,
  createElectronDataRoot,
  removeElectronDataRoot,
  type ElectronDataRoot,
} from '../electronHelpers';
import { startOpenAiMock, type MockReplyPlan, type MockRequest, type OpenAiMock } from '../openAiMock';
import {
  buildCloudServer,
  buildTaskImage,
  chooseComposerFolder,
  chooseRunLocation,
  CloudServer,
  cloudTaskFinished,
  desktopLibraryDir,
  eventually,
  makeFolder,
  openAbu,
  pairAndCarry,
  requireDocker,
  saveEvidence,
  sendMessage,
  startNewTask,
  writeLibraryFile,
  type CloudStep,
} from './cloudHelpers';

const PORT = 27928;
const TASK_TIMEOUT = 90_000;
const SKILL = `---
name: meeting-notes
description: 整理会议纪要
hooks:
  PreToolUse:
    - matcher: write_file
      hooks:
        - type: command
          command: test -f guide.md
    - matcher: delete_file
      hooks:
        - type: command
          command: test -f missing.md
---
按 guide.md 整理会议纪要。
`;

const CHART = '<svg viewBox="0 0 680 120" xmlns="http://www.w3.org/2000/svg"><rect x="40" y="40" width="200" height="40" fill="var(--w-series-1)"/></svg>';

/** What the model does next, from the results of the calls it has made for the last message. */
type Step = (results: string[]) => CloudStep;

const task: Step[] = [
  () => ({ tool: 'use_skill', input: { skill_name: 'meeting-notes' } }),
  () => ({ tool: 'read_skill_file', input: { skill_name: 'meeting-notes', path: 'guide.md' } }),
  () => ({ tool: 'read_memory', input: { filename: 'weekly-report.md' } }),
  () => ({ tool: 'update_memory', input: { name: 'meeting-habit', type: 'user', content: '会议纪要先写结论。' } }),
  () => ({ tool: 'run_command', input: { command: 'seq 1 30000' } }),
  results => ({ tool: 'read_file', input: { path: /is saved at (.+\.txt)\. /.exec(results[4])![1], offset: 14_999, limit: 1 } }),
  () => ({ tool: 'write_file', input: { path: '/workspace/纪要.md', content: '先写结论\n' } }),
  () => ({ tool: 'delete_file', input: { path: '/workspace/纪要.md' } }),
  () => ({ reply: '纪要整理好了。' }),
];

/** The folder of the task as the model knows it. */
let folder = '';
const chart: Step[] = [
  () => ({ tool: 'write_file', input: { path: `${folder}/统计.md`, content: '共 12 人\n' } }),
  () => ({ tool: 'show_widget', input: { title: '参会人数', widget_code: CHART, loading_messages: ['正在画图'] } }),
  () => ({ tool: 'present_files', input: { files: [{ path: `${folder}/统计.md` }] } }),
  () => ({ reply: '图和统计都在这里。' }),
];

let app: ElectronApplication | undefined;
let dataRoot: ElectronDataRoot | undefined;
let server: CloudServer | undefined;
let mock: OpenAiMock | undefined;

interface ChatMessage { role: string; content: unknown }

const textOf = (message: ChatMessage): string => typeof message.content === 'string' ? message.content : JSON.stringify(message.content);

/** The results of the calls the model has made since the last message of the user. */
function resultsOf(request: MockRequest): { asked: string; results: string[] } {
  const { messages } = request.body as { messages: ChatMessage[] };
  const last = messages.map(message => message.role).lastIndexOf('user');
  return { asked: textOf(messages[last]), results: messages.slice(last + 1).filter(message => message.role === 'tool').map(textOf) };
}

function model(scripts: Record<string, Step[]>): ((request: MockRequest) => MockReplyPlan)[] {
  return Array.from({ length: 100 }, () => (request: MockRequest): MockReplyPlan => {
    const { asked, results } = resultsOf(request);
    const key = Object.keys(scripts).find(marker => asked.includes(marker));
    if (!key || !(request.body as { tools?: unknown[] }).tools?.length) return { kind: 'complete', responseText: key ?? '云端任务' };
    const step = scripts[key][results.length](results);
    return 'reply' in step ? { kind: 'complete', responseText: step.reply }
      : { kind: 'tool-call', toolCallId: `call-${results.length}`, toolName: step.tool, arguments: step.input };
  });
}

/** The result of each call for `key`, as the model first received it: a changed memory withholds what was read before. */
function resultsFor(key: string): string[] {
  const received: string[] = [];
  for (const { asked, results } of mock!.requests.map(resultsOf)) {
    if (asked.includes(key) && results.length === received.length + 1) received.push(results.at(-1)!);
  }
  return received;
}

async function prepare(scripts: Record<string, Step[]>): Promise<Page> {
  dataRoot = createElectronDataRoot();
  const library = desktopLibraryDir(dataRoot);
  writeLibraryFile(library, 'skills/meeting-notes/SKILL.md', SKILL);
  writeLibraryFile(library, 'skills/meeting-notes/guide.md', '每个议题一段。\n');
  writeLibraryFile(library, 'memory/weekly-report.md', '---\nname: 周报格式\ndescription: 周报格式\ntype: user\n---\n周报按三段写。\n');
  mock = await startOpenAiMock(model(scripts));
  server = new CloudServer(dataRoot.rootDir, { port: PORT });
  await server.start();
  const opened = await openAbu(dataRoot);
  app = opened.app;
  await configureLocalMockProvider(opened.page, mock.baseUrl, { supportsTools: true, permissionMode: 'autonomous' });
  await pairAndCarry(opened.page, server);
  return opened.page;
}

test.describe('S20 云端任务使用技能、记忆和文件工具', () => {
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

  test('S20 Given a skill and a memory of this computer, When a cloud task uses them, Then it reads both in full, the checks of the skill run, and what it remembers is there for a new task on this computer', async () => {
    let remembered = '';
    const page = await prepare({
      整理会议: task,
      说说我的习惯: [() => ({ tool: 'read_memory', input: { filename: remembered } }), () => ({ reply: '你习惯先写结论。' })],
    });
    await chooseRunLocation(page, '云端');
    await sendMessage(page, '整理会议');
    await cloudTaskFinished(server!, '整理会议');
    await expect(page.getByRole('main').getByText('纪要整理好了。')).toBeVisible({ timeout: TASK_TIMEOUT });

    const [skill, guide, memory, , command, saved, written, deleted] = resultsFor('整理会议');
    expect(skill).toContain('按 guide.md 整理会议纪要。');
    expect(guide).toContain('每个议题一段。');
    expect(memory).toContain('周报按三段写。');
    expect(command).not.toContain('\n15000\n');
    expect(saved).toContain('14999');
    // The check of write_file found guide.md; the one of delete_file did not find its file.
    expect(written).not.toMatch(/^Error/);
    expect(deleted).toContain('hook');
    await saveEvidence(page, 's20-cloud-tools');

    const memories = path.join(desktopLibraryDir(dataRoot!), 'memory');
    await eventually(() => {
      remembered = fs.readdirSync(memories).find(name => fs.readFileSync(path.join(memories, name), 'utf8').includes('会议纪要先写结论。')
        && name !== 'MEMORY.md') ?? '';
      return remembered !== '';
    }, 'the memory the task saved reaches this computer');
    await startNewTask(page);
    await chooseRunLocation(page, '这台电脑');
    await sendMessage(page, '说说我的习惯');
    await expect(page.getByRole('main').getByText('你习惯先写结论。')).toBeVisible({ timeout: TASK_TIMEOUT });
    expect(resultsFor('说说我的习惯')[0]).toContain('会议纪要先写结论。');
  });

  test('S20 Given the same request, When it runs on this computer and in the cloud, Then the reply shows the same chart, files and steps', async () => {
    const page = await prepare({ 统计人数: chart });
    const replies: string[] = [];
    for (const location of ['这台电脑', '云端'] as const) {
      if (replies.length) await startNewTask(page);
      await chooseRunLocation(page, location);
      const chosen = makeFolder(dataRoot!.rootDir, `统计-${location}`, { '说明.md': '说明\n' });
      folder = location === '云端' ? '/workspace' : chosen;
      await chooseComposerFolder(app!, page, chosen);
      await sendMessage(page, '统计人数');
      const transcript = page.locator('[data-chat-scroll-content]');
      await expect(transcript.getByText('图和统计都在这里。')).toBeVisible({ timeout: TASK_TIMEOUT });
      await expect(transcript.locator('iframe')).toBeVisible();
      await expect(transcript.getByRole('button').and(page.getByTitle('点击预览', { exact: true }))).toBeVisible({ timeout: TASK_TIMEOUT });
      await expect(transcript.getByTestId('changed-files-card')).toBeVisible({ timeout: TASK_TIMEOUT });
      await saveEvidence(page, `s20-chart-${location === '云端' ? 'cloud' : 'local'}`);
      replies.push((await transcript.ariaSnapshot())
        .replace(/用时 [^"\n]*/g, '用时 #')
        // Edit and regenerate need this computer to write the conversation.
        .replace(/^ *- button "(?:编辑|重新生成)"\n?/gm, '').trimEnd());
    }
    expect(replies[1]).toBe(replies[0]);
  });
});
