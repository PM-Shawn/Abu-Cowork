import { RpcErrorCode } from '@abu/protocol';
import { workerAutomationMethods } from '@abu/protocol/worker-automations';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RpcFailure } from '../link/rpcFailure';
import { registerDevice } from '../store/devices';
import { testStore } from '../testing/fixtures';
import { createConversationAutomations, type ConversationAutomations } from './conversationAutomations';
import { createAutomationChecks } from './schedules';
import { SqliteSchedules, SqliteTriggers } from './stores';

const owner = { conversationId: 'c1', runId: 'r1' };
const daily = { name: 'Report', prompt: 'Write the report', schedule: { frequency: 'daily' as const, time: { hour: 9, minute: 0 } } };
const web = {
  name: 'Alert', source: { type: 'http' as const }, filter: { type: 'always' as const },
  action: { prompt: 'Read $EVENT_DATA' }, debounce: { enabled: true, windowSeconds: 300 },
};
const inbox = { ...web, name: 'Inbox', source: { type: 'file' as const, path: 'inbox', events: ['create' as const] } };

let fixture: ReturnType<typeof testStore>;
let schedules: SqliteSchedules;
let triggers: SqliteTriggers;
let automations: ConversationAutomations;
let computers: Record<string, string>;
const checkSource = vi.fn(async () => {});
const changed = vi.fn();
const sourcesChanged = vi.fn();

function conversation(id: string, folder?: string) {
  fixture.store.db.prepare(`INSERT INTO conversations (id, title, location, workspace_kind, workspace_id, status, created_at, updated_at)
    VALUES (?, 'Chat', 'cloud', ?, ?, 'running', 1, 1)`).run(id, folder ? 'cloudFolder' : 'empty', folder ?? null);
}

beforeEach(() => {
  fixture = testStore();
  computers = {};
  schedules = new SqliteSchedules(fixture.store);
  triggers = new SqliteTriggers(fixture.store);
  fixture.store.db.prepare("INSERT INTO cloud_folders (id, name, created_at) VALUES ('folder', 'Reports', 1)").run();
  conversation('c1');
  conversation('c2', 'folder');
  automations = createConversationAutomations({
    schedules, triggers, sourcesChanged, changed, timezone: () => 'Asia/Shanghai', computer: runId => computers[runId],
    checks: createAutomationChecks(fixture.store, { checkSource, ensureCertificate: async () => {} }),
  });
});
afterEach(() => { fixture.dispose(); vi.clearAllMocks(); });

it('makes a scheduled task in the time zone of the person, once for a step that runs again', async () => {
  const params = { toolUseId: 'use-1', draft: daily };
  const made = await automations.createSchedule(owner, params);
  expect(made).toMatchObject({ name: 'Report', status: 'active', timezone: 'Asia/Shanghai', nextRunAt: expect.any(Number) });
  expect(await automations.createSchedule(owner, params)).toEqual(made);
  expect(schedules.list()).toHaveLength(1);
  expect(changed.mock.calls).toEqual([['schedule']]);
  // The step itself does not count its own task as an existing one.
  expect(automations.listSchedules(owner, { except: 'use-1' })).toEqual([]);
  expect(automations.listSchedules(owner, {})).toEqual([made]);
  expect(await automations.createSchedule(owner, { ...params, toolUseId: 'use-2' })).not.toEqual(made);
  expect(schedules.list()).toHaveLength(2);
});

it('gives an automation the computer of the run that made it, which a change from another run keeps', async () => {
  const devices = ['Office', 'Home'].map(name => registerDevice(fixture.store, {
    publicKey: name, name, type: 'desktop', appVersion: '0.63.0', protocolVersion: 2,
  }).deviceId);
  computers = { r1: devices[0], r2: devices[1] };
  const computerOf = (table: 'schedules' | 'triggers') =>
    fixture.store.db.prepare(`SELECT created_by_device_id AS computer FROM ${table}`).all().map(row => row.computer);
  await automations.createSchedule(owner, { toolUseId: 'use-1', draft: daily });
  await automations.createTrigger(owner, { toolUseId: 'use-2', draft: web });
  await automations.updateSchedule({ id: schedules.list()[0].id, changes: { name: 'New' } });
  await automations.updateTrigger({ id: triggers.list()[0].id, changes: { name: 'New' } });
  expect(schedules.list()[0].name).toBe('New');
  expect(computerOf('schedules')).toEqual([devices[0]]);
  expect(computerOf('triggers')).toEqual([devices[0]]);
});

it('uses the cloud folder of the conversation for its automations', async () => {
  expect(automations.folder('c1')).toEqual({ cloudFolder: false });
  expect(automations.folder('c2')).toEqual({ cloudFolder: true });
  await automations.createSchedule({ ...owner, conversationId: 'c2' }, { toolUseId: 'use-1', draft: daily });
  expect(schedules.list()[0].cloudFolderId).toBe('folder');
  await automations.createTrigger({ ...owner, conversationId: 'c2' }, { toolUseId: 'use-2', draft: inbox });
  expect(checkSource).toHaveBeenCalledWith(expect.objectContaining({ path: 'inbox', cloudFolderId: 'folder' }));
  expect(triggers.list()[0]).toMatchObject({ source: { cloudFolderId: 'folder' }, action: { cloudFolderId: 'folder' } });
  expect(sourcesChanged).toHaveBeenCalledOnce();
});

it('hands the model the reason for a definition the server cannot run, and saves nothing', async () => {
  checkSource.mockRejectedValueOnce(new RpcFailure(RpcErrorCode.invalidParams, 'inbox is no folder'));
  expect(await automations.createTrigger({ ...owner, conversationId: 'c2' }, { toolUseId: 'use-1', draft: inbox }))
    .toEqual({ refused: 'inbox is no folder' });
  expect(await automations.updateSchedule({ id: 'gone', changes: { name: 'New' } })).toEqual({ refused: 'Automation not found' });
  expect(triggers.list()).toEqual([]);
  expect(changed).not.toHaveBeenCalled();
});

it('keeps what the person set for a trigger when the model changes it, and shows the model neither that nor its address', async () => {
  await automations.createTrigger(owner, { toolUseId: 'use-1', draft: web });
  const [made] = triggers.list();
  const permissions = { allowedTools: ['read_file'] };
  triggers.upsert({ ...made, action: { ...made.action, capability: 'custom', permissions }, output: { enabled: true, target: 'webhook', extractMode: 'last_message', webhookUrl: 'https://hooks.example/secret' } } as typeof made);
  const token = triggers.webhookUrl(made.id, 'https://server.example').split('/').at(-1)!;

  const updated = await automations.updateTrigger({ id: made.id, changes: { action: { prompt: 'Summarize $EVENT_DATA' } } });
  expect(triggers.require(made.id)).toMatchObject({
    action: { prompt: 'Summarize $EVENT_DATA', capability: 'custom', permissions }, output: { webhookUrl: 'https://hooks.example/secret' },
  });
  const shown = JSON.stringify([updated, automations.listTriggers(owner, {})]);
  for (const hidden of [token, 'hooks.example', 'custom', 'read_file']) expect(shown).not.toContain(hidden);
  expect(workerAutomationMethods['automations.triggers'].result.parse(automations.listTriggers(owner, {}))).toHaveLength(1);
});

it('pauses, resumes and removes, and a removal that runs again changes nothing', async () => {
  await automations.createTrigger(owner, { toolUseId: 'use-1', draft: { ...web, source: { type: 'cron', intervalSeconds: 60 } } });
  const { id } = triggers.list()[0];
  automations.pause({ kind: 'trigger', id, paused: true });
  expect(triggers.require(id).status).toBe('paused');
  automations.pause({ kind: 'trigger', id, paused: false });
  expect(triggers.require(id).status).toBe('active');
  automations.remove({ kind: 'trigger', id });
  expect(automations.remove({ kind: 'trigger', id })).toEqual({ ok: true });
  expect(triggers.list()).toEqual([]);
  expect(sourcesChanged).toHaveBeenCalledTimes(4);
});
