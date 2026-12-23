import { daemonMethods, type DaemonMethod } from '@abu/protocol/worker';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getI18n } from '@/i18n';
import { createConversationAutomations, type ConversationAutomations } from '../../scheduler/conversationAutomations';
import { createAutomationChecks } from '../../scheduler/schedules';
import { SqliteSchedules, SqliteTriggers } from '../../scheduler/stores';
import { testStore } from '../../testing/fixtures';
import type { DaemonChannel, DaemonParams } from '../daemonChannel';
import { createWorkerAutomationTools } from './workerAutomations';
import { createWorkerRecordTools } from './workerRecordTools';

let fixture: ReturnType<typeof testStore>;
let schedules: SqliteSchedules;
let triggers: SqliteTriggers;
let automations: ConversationAutomations;
let conversationId: string;
const checkSource = vi.fn(async () => {});
const texts = () => getI18n().toolResult.automation;

/** The daemon end of the pipe: it checks what crosses it in both directions. */
async function request<M extends DaemonMethod>(method: M, sent: DaemonParams<M>): Promise<never> {
  const params = daemonMethods[method].params.parse(sent) as never;
  const owner = { conversationId, runId: 'r' };
  const answer = await (() => {
    switch (method) {
      case 'automations.folder': return automations.folder(conversationId);
      case 'automations.schedules': return automations.listSchedules(owner, params);
      case 'automations.triggers': return automations.listTriggers(owner, params);
      case 'automations.createSchedule': return automations.createSchedule(owner, params);
      case 'automations.createTrigger': return automations.createTrigger(owner, params);
      case 'automations.updateSchedule': return automations.updateSchedule(params);
      case 'automations.updateTrigger': return automations.updateTrigger(params);
      case 'automations.remove': return automations.remove(params);
      case 'automations.pause': return automations.pause(params);
      default: throw new Error(`Unexpected request: ${method}`);
    }
  })();
  return daemonMethods[method].result.parse(answer) as never;
}

function call(name: string, input: Record<string, unknown>, toolCallId: string = 'call') {
  const tool = createWorkerAutomationTools({ request } as Pick<DaemonChannel, 'request'>).find(item => item.name === name)!;
  return Promise.resolve(tool.execute(input, { toolCallId })).then(String);
}

const daily = { action: 'create', name: 'Report', prompt: 'Write the report', frequency: 'daily', time_hour: 9, time_minute: 30 };
const web = { action: 'create', name: 'Alert', prompt: 'Read $EVENT_DATA', source_type: 'http' };
const inbox = { ...web, name: 'Inbox', source_type: 'file', source_path: '/workspace/inbox' };

beforeEach(() => {
  fixture = testStore();
  schedules = new SqliteSchedules(fixture.store);
  triggers = new SqliteTriggers(fixture.store);
  conversationId = 'c';
  fixture.store.db.exec("INSERT INTO cloud_folders (id, name, created_at) VALUES ('folder', 'Reports', 1)");
  for (const [id, kind, folder] of [['c', 'empty', null], ['with-folder', 'cloudFolder', 'folder']]) {
    fixture.store.db.prepare(`INSERT INTO conversations (id, title, location, workspace_kind, workspace_id, status, created_at, updated_at)
      VALUES (?, 'Chat', 'cloud', ?, ?, 'running', 1, 1)`).run(id, kind, folder);
  }
  automations = createConversationAutomations({
    schedules, triggers, sourcesChanged: () => {}, changed: () => {}, timezone: () => 'Asia/Shanghai', computer: () => undefined,
    checks: createAutomationChecks(fixture.store, { checkSource, ensureCertificate: async () => {} }),
  });
});
afterEach(() => { fixture.dispose(); vi.clearAllMocks(); });

it('makes, changes, pauses and removes a scheduled task in the time zone of the person', async () => {
  const made = await call('manage_scheduled_task', daily);
  const [{ id }] = schedules.list();
  expect(made).toContain('Report');
  expect(schedules.require(id)).toMatchObject({ schedule: { frequency: 'daily', time: { hour: 9, minute: 30 } }, timezone: 'Asia/Shanghai' });
  // 9:30 in Shanghai, wherever the server is.
  expect(made).toMatch(/0?9:30/);

  await call('manage_scheduled_task', { action: 'update', task_id: id, time_hour: 10 }, 'call-2');
  await call('manage_scheduled_task', { action: 'pause', task_id: id }, 'call-3');
  expect(schedules.require(id)).toMatchObject({ schedule: { time: { hour: 10, minute: 30 } }, status: 'paused' });
  expect(await call('manage_scheduled_task', { action: 'list' }, 'call-4')).toContain('Report');
  await call('manage_scheduled_task', { action: 'delete', task_id: id }, 'call-5');
  expect(schedules.list()).toEqual([]);
});

it('makes one task for a step that runs again, and names an existing one for another step', async () => {
  const first = await call('manage_scheduled_task', daily);

  expect(await call('manage_scheduled_task', daily)).toBe(first);
  expect(await call('manage_scheduled_task', daily, 'call-2')).toContain(schedules.list()[0].id);
  expect(schedules.list()).toHaveLength(1);
});

it('gives the reason for a time that does not exist and saves nothing', async () => {
  expect(await call('manage_scheduled_task', { ...daily, time_hour: 25 })).toMatch(/^Error: .*hour/);
  expect(schedules.list()).toEqual([]);
});

it('takes no folder of a computer', async () => {
  expect(await call('manage_scheduled_task', { ...daily, workspace_path: '/Users/ann/reports' })).toContain(texts().cloudFolderOnly);
  expect(await call('manage_trigger', inbox)).toContain(texts().cloudFolderOnly);
  conversationId = 'with-folder';
  expect(await call('manage_trigger', { ...inbox, source_path: '/Users/ann/inbox' })).toContain(texts().cloudFolderOnly);
  expect(await call('manage_trigger', { ...inbox, source_path: '../other' })).toContain(texts().cloudFolderOnly);
  expect([...schedules.list(), ...triggers.list()]).toEqual([]);
});

it.each(['/workspace/inbox', 'inbox'])('watches %s in the cloud folder of the conversation', async source_path => {
  conversationId = 'with-folder';
  await call('manage_trigger', { ...inbox, source_path });
  expect(triggers.list()[0]).toMatchObject({ source: { type: 'file', path: 'inbox', cloudFolderId: 'folder' } });
});

it('points at the page for the address of a web trigger and never tells it', async () => {
  const made = await call('manage_trigger', web);
  const [{ id }] = triggers.list();
  const token = triggers.webhookUrl(id, 'https://server.example').split('/').at(-1)!;

  expect(made).toContain(texts().httpEndpointOnPage);
  for (const text of [made, await call('manage_trigger', { action: 'list' }, 'call-2')]) expect(text).not.toContain(token);
});

it('hands to-dos and finished tasks to the server under the id of the step', async () => {
  const send = vi.fn(async (method: DaemonMethod, params: never) => { daemonMethods[method].params.parse(params); return { ok: true }; });
  const tools = createWorkerRecordTools({ request: send } as unknown as Pick<DaemonChannel, 'request'>);
  const run = (name: string, input: Record<string, unknown>) => tools.find(tool => tool.name === name)!.execute(input, { toolCallId: 'call', conversationId: 'c' });

  await run('create_todo', { title: 'Call Ann', reason: 'She asked for the date' });
  await run('log_task_completion', { summary: 'Wrote the report', category: 'document' });

  expect(send).toHaveBeenCalledWith('todos.propose', expect.objectContaining({ toolUseId: 'call', title: 'Call Ann' }));
  expect(send).toHaveBeenCalledWith('taskLog.append', expect.objectContaining({ toolUseId: 'call', summary: 'Wrote the report' }));
});
