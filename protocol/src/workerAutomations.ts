import { z } from 'zod';
import { ack, empty, id, name, timestamp, uint } from './methods/common.ts';
import { filePath } from './methods/files.ts';

/**
 * The scheduled tasks and triggers a conversation makes on the server. A definition holds what
 * the model may state and see: never the authority an automation runs with, its outputs, or the
 * secret address of a trigger.
 */

const status = z.enum(['active', 'paused']);
const scheduleConfig = z.strictObject({
  frequency: z.enum(['hourly', 'daily', 'weekly', 'weekdays', 'manual']),
  time: z.strictObject({ hour: uint.max(23), minute: uint.max(59) }).optional(),
  dayOfWeek: uint.max(6).optional(),
});
const scheduleDraft = z.strictObject({
  name, description: z.string().optional(), prompt: z.string().min(1), schedule: scheduleConfig, skillName: name.optional(),
});

/** A path in the conversation's cloud folder; `.` is the folder itself. */
const watchedPath = z.union([z.literal('.'), filePath]);
const source = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('http') }),
  z.strictObject({
    type: z.literal('file'), path: watchedPath, events: z.array(z.enum(['create', 'modify', 'delete'])).min(1), pattern: z.string().optional(),
  }),
  z.strictObject({ type: z.literal('cron'), intervalSeconds: uint.min(10) }),
]);
const triggerDraft = z.strictObject({
  name, description: z.string().optional(), source,
  filter: z.strictObject({
    type: z.enum(['always', 'keyword', 'regex']), keywords: z.array(z.string()).optional(), pattern: z.string().optional(), field: z.string().optional(),
  }),
  action: z.strictObject({ prompt: z.string().min(1), skillName: name.optional() }),
  debounce: z.strictObject({ enabled: z.boolean(), windowSeconds: uint }),
});

const listed = { id, status, timezone: z.string().optional(), totalRuns: uint };
const scheduleItem = scheduleDraft.extend({ ...listed, nextRunAt: timestamp.optional() });
const triggerItem = triggerDraft.extend({ ...listed, lastTriggeredAt: timestamp.optional() });

/** A definition the server cannot run, with the reason. */
const refused = z.strictObject({ refused: z.string() });

export const workerAutomationMethods = {
  /** Whether the conversation works in a cloud folder, which its automations then use as well. */
  'automations.folder': { params: empty, result: z.strictObject({ cloudFolder: z.boolean() }) },
  // `except` leaves out what that tool use made.
  'automations.schedules': { params: z.strictObject({ except: id.optional() }), result: z.array(scheduleItem) },
  'automations.triggers': { params: z.strictObject({ except: id.optional() }), result: z.array(triggerItem) },
  // A step that runs again makes the same automation: its id comes from `toolUseId`.
  'automations.createSchedule': { params: z.strictObject({ toolUseId: id, draft: scheduleDraft }), result: z.union([scheduleItem, refused]) },
  'automations.createTrigger': { params: z.strictObject({ toolUseId: id, draft: triggerDraft }), result: z.union([triggerItem, refused]) },
  'automations.updateSchedule': { params: z.strictObject({ id, changes: scheduleDraft.partial() }), result: z.union([scheduleItem, refused]) },
  'automations.updateTrigger': { params: z.strictObject({ id, changes: triggerDraft.partial() }), result: z.union([triggerItem, refused]) },
  'automations.remove': { params: z.strictObject({ kind: z.enum(['schedule', 'trigger']), id }), result: ack },
  'automations.pause': { params: z.strictObject({ kind: z.enum(['schedule', 'trigger']), id, paused: z.boolean() }), result: ack },
};

export type WorkerScheduleItem = z.output<typeof scheduleItem>;
export type WorkerTriggerItem = z.output<typeof triggerItem>;
export type WorkerScheduleDraft = z.output<typeof scheduleDraft>;
export type WorkerTriggerDraft = z.output<typeof triggerDraft>;
