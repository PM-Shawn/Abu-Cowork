import { z } from 'zod';
import { ack, empty, id, jsonObject, mutation, name, timestamp, uint } from './common.ts';
import { filePath } from './files.ts';
import { permissionMode, runFailureReason } from './tasks.ts';

const location = z.enum(['cloud', 'device']);
const timezone = z.string().regex(/^[A-Za-z][A-Za-z0-9._+-]*(?:\/[A-Za-z0-9._+-]+)*$/u);
const automationStatus = z.enum(['active', 'paused']);
const automationFields = {
  id, name, description: z.string().optional(), status: automationStatus,
  location, timezone, projectId: id.optional(), createdAt: timestamp, updatedAt: timestamp, totalRuns: uint,
};
const runFields = {
  id, conversationId: id, startedAt: timestamp, completedAt: timestamp.optional(), error: z.string().optional(),
};
// An occurrence the server could not run: no conversation was made, and the reason is the error.
const refusedRun = { conversationId: z.literal(''), status: z.literal('error'), completedAt: timestamp, error: runFailureReason };
const scheduledRunFields = { ...runFields, scheduledTaskId: id, catchup: z.boolean().optional() };
const scheduledRun = z.union([
  z.strictObject({ ...scheduledRunFields, status: z.enum(['running', 'completed', 'error']) }),
  z.strictObject({ ...scheduledRunFields, ...refusedRun }),
]);
const schedule = z.strictObject({
  ...automationFields,
  prompt: z.string(),
  schedule: z.strictObject({
    frequency: z.enum(['hourly', 'daily', 'weekly', 'weekdays', 'manual']),
    time: z.strictObject({ hour: uint.max(23), minute: uint.max(59) }).optional(),
    dayOfWeek: uint.max(6).optional(),
  }),
  skillName: name.optional(),
  workspacePath: z.string().optional(),
  cloudFolderId: id.optional(),
  outputChannelId: id.optional(),
  outputChatIds: z.string().optional(),
  outputUserIds: z.string().optional(),
  teamId: id.optional(),
  permissionMode: permissionMode.optional(),
  notifyOnDone: z.boolean().optional(),
  lastRunAt: timestamp.optional(),
  nextRunAt: timestamp.optional(),
  runs: z.array(scheduledRun).max(20),
});

const triggerSource = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('http') }),
  z.strictObject({
    type: z.literal('file'),
    path: z.string().min(1),
    cloudFolderId: id.optional(),
    events: z.array(z.enum(['create', 'modify', 'delete'])),
    pattern: z.string().optional(),
  }),
  z.strictObject({ type: z.literal('cron'), intervalSeconds: uint.min(1) }),
  z.strictObject({
    type: z.literal('im'),
    channelId: id,
    listenScope: z.enum(['all', 'mention_only', 'direct_only']),
    chatId: id.optional(),
    senderMatch: z.string().optional(),
  }),
]);
const quietTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u);
const triggerRunFields = {
  ...runFields,
  triggerId: id,
  eventSummary: z.string().optional(),
  outputStatus: z.enum(['pending', 'sent', 'failed']).optional(),
  outputError: z.string().optional(),
  outputSentAt: timestamp.optional(),
  replyContext: z.strictObject({
    platform: name,
    chatId: id.optional(),
    messageId: id.optional(),
    threadId: id.optional(),
    sessionWebhook: z.string().optional(),
    extra: jsonObject.optional(),
  }).optional(),
};
const triggerRun = z.union([
  z.discriminatedUnion('status', [
    z.strictObject({ ...triggerRunFields, status: z.enum(['running', 'completed', 'error']) }),
    z.strictObject({ ...triggerRunFields, status: z.enum(['filtered', 'debounced']), conversationId: z.string() }),
  ]),
  z.strictObject({ ...triggerRunFields, ...refusedRun }),
]);
const trigger = z.strictObject({
  ...automationFields,
  source: triggerSource,
  filter: z.strictObject({
    type: z.enum(['always', 'keyword', 'regex']),
    keywords: z.array(z.string()).optional(),
    pattern: z.string().optional(),
    field: z.string().optional(),
  }),
  action: z.strictObject({
    prompt: z.string(),
    skillName: name.optional(),
    workspacePath: z.string().optional(),
    cloudFolderId: id.optional(),
    capability: z.enum(['read_tools', 'safe_tools', 'full', 'custom']).optional(),
    permissions: z.strictObject({
      allowedCommands: z.array(z.string()).optional(),
      allowedPaths: z.array(z.string()).optional(),
      allowedTools: z.array(z.string()).optional(),
    }).optional(),
  }),
  debounce: z.strictObject({ enabled: z.boolean(), windowSeconds: uint }),
  quietHours: z.strictObject({ enabled: z.boolean(), start: quietTime, end: quietTime }).optional(),
  output: z.strictObject({
    enabled: z.boolean(),
    target: z.enum(['webhook', 'im_channel']),
    platform: name.optional(),
    webhookUrl: z.string().optional(),
    outputChannelId: id.optional(),
    outputChatIds: z.string().optional(),
    outputUserIds: z.string().optional(),
    outputChatId: id.optional(),
    extractMode: z.enum(['last_message', 'full', 'custom_template']),
    customTemplate: z.string().optional(),
    customHeaders: z.record(z.string(), z.string()).optional(),
  }).optional(),
  lastTriggeredAt: timestamp.optional(),
  runs: z.array(triggerRun).max(20),
});

const cloudSchedule = schedule.extend({ location: z.literal('cloud') }).refine(
  ({ workspacePath }) => workspacePath === undefined,
  { message: 'Cloud schedules require a cloud folder or an empty workspace', path: ['workspacePath'] },
);
const cloudTrigger = trigger.extend({ location: z.literal('cloud') }).refine(
  ({ source, action }) => source.type !== 'im' && action.workspacePath === undefined &&
    (source.type !== 'file' || (source.cloudFolderId !== undefined &&
      (source.path === '.' || filePath.safeParse(source.path).success))),
  { message: 'Cloud triggers require a supported source and cloud paths' },
);

export const schedulerEvents = {
  /**
   * A cloud automation could not start a run; its history holds the refused occurrence. `paused`: it
   * was the second failure in a row of a schedule with a team, which pauses the schedule.
   */
  'automation.failed': z.strictObject({
    kind: z.enum(['schedule', 'trigger']), automationId: id, name: z.string(), reason: runFailureReason, paused: z.literal(true).optional(),
  }),
  /** A conversation made or changed an automation, or a schedule with a team was paused after two failures. */
  'automations.changed': z.strictObject({ kind: z.enum(['schedule', 'trigger']) }),
};

export const schedulerMethods = {
  'schedules.list': { params: empty, result: z.strictObject({ items: z.array(schedule) }) },
  'schedules.upsert': { params: mutation({ schedule: cloudSchedule }), result: z.strictObject({ schedule: cloudSchedule }) },
  'schedules.delete': { params: mutation({ scheduleId: id, releasedOnly: z.literal(true).optional() }), result: ack },
  'schedules.pause': { params: mutation({ scheduleId: id, paused: z.boolean() }), result: ack },
  'schedules.adopt': { params: mutation({ schedule: cloudSchedule }), result: z.strictObject({ schedule: cloudSchedule }) },
  'schedules.release': {
    params: mutation({ scheduleId: id }),
    result: z.strictObject({ schedule: schedule.extend({ location: z.literal('device') }) }),
  },
  'triggers.list': { params: empty, result: z.strictObject({ items: z.array(trigger) }) },
  'triggers.upsert': { params: mutation({ trigger: cloudTrigger }), result: z.strictObject({ trigger: cloudTrigger }) },
  'triggers.delete': { params: mutation({ triggerId: id, releasedOnly: z.literal(true).optional() }), result: ack },
  'triggers.pause': { params: mutation({ triggerId: id, paused: z.boolean() }), result: ack },
  'triggers.adopt': { params: mutation({ trigger: cloudTrigger }), result: z.strictObject({ trigger: cloudTrigger }) },
  'triggers.release': {
    params: mutation({ triggerId: id }),
    result: z.strictObject({ trigger: trigger.extend({ location: z.literal('device') }) }),
  },
  'triggers.webhookUrl': {
    params: z.strictObject({ triggerId: id }),
    result: z.strictObject({ url: z.url({ protocol: /^https$/u }) }),
  },
};
