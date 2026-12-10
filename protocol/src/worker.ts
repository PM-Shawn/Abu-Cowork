import { z } from 'zod';
import { ack, base64, empty, id, jsonObject, jsonValue, sha256, uint } from './methods/common.ts';
import { permissionMode } from './methods/tasks.ts';
import { ProtocolError } from './errors.ts';

// The daemon and one worker talk over the worker's stdio with NDJSON JSON-RPC 2.0.
// Requests flow both ways; `run.lines` is the only notification.

const waitKind = z.enum(['approval', 'question', 'localStep', 'login', 'verification', 'payment']);
const stopReason = z.enum([
  'completed', 'aborted', 'error', 'max_turns', 'no_progress', 'awaiting_user', 'enqueued', 'suspended', 'stoppedForHandoff',
]);
const envPath = z.strictObject({ root: z.enum(['workspace', 'home']), path: z.string() });
const dirEntry = z.strictObject({ name: z.string().min(1), kind: z.enum(['file', 'directory', 'symlink', 'other']) });
const externalEffect = z.enum(['none', 'always', 'perCall']);

export const deviceTool = z.strictObject({
  name: id,
  description: z.string(),
  inputSchema: jsonObject,
  location: z.literal('device'),
  deviceId: id,
  externalEffect: externalEffect.optional(),
});

const startParams = z.strictObject({
  runId: id,
  conversationId: id,
  mode: z.enum(['new', 'resume']),
  history: z.strictObject({ source: z.literal('ledger'), ledgerWatermark: uint }),
  message: z.string().min(1).optional(),
  hidden: z.boolean().default(false),
  permissionMode,
  model: z.strictObject({ providerId: id, modelId: id }),
  goal: z.strictObject({ goalId: id, revision: uint, round: uint }).optional(),
  projectKey: id.optional(),
  envId: id,
  deviceTools: z.array(deviceTool),
}).refine(({ mode, message }) => mode === 'resume' || message !== undefined, {
  message: 'A new run carries its opening message',
});

const fileParams = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('read'), path: envPath }),
  z.strictObject({ op: z.literal('write'), path: envPath, data: z.base64() }),
  z.strictObject({ op: z.literal('list'), path: envPath }),
  z.strictObject({ op: z.literal('rename'), path: envPath, to: envPath }),
  z.strictObject({ op: z.literal('remove'), path: envPath }),
  z.strictObject({ op: z.literal('digest'), path: envPath }),
]);
const fileResult = z.union([
  z.strictObject({ data: z.base64() }),
  z.strictObject({ entries: z.array(dirEntry) }),
  z.strictObject({ sha256 }),
  ack,
]);

const questionAnswer = z.strictObject({ header: z.string(), question: z.string(), selected: z.array(z.string()) });

/** Requests the daemon sends to a worker. */
export const workerMethods = {
  'worker.start': { params: startParams, result: ack },
  'worker.stopAtStepBoundary': { params: z.strictObject({ runId: id }), result: ack },
  'worker.abort': { params: z.strictObject({ runId: id }), result: ack },
  // A partial settings object merged over the worker's current settings. The first one
  // arrives before `worker.start` and carries the whole set the run needs.
  'worker.settings': { params: z.strictObject({ revision: uint, settings: jsonObject }), result: ack },
};

/** Requests a worker sends to the daemon. */
export const daemonMethods = {
  'state.load': { params: empty, result: z.strictObject({ revision: uint, state: jsonObject }).nullable() },
  'state.save': {
    params: z.strictObject({ expectedRevision: uint, state: jsonObject }),
    result: z.strictObject({ revision: uint, stopRequested: z.boolean() }),
  },
  'approvals.lookup': {
    params: z.strictObject({ toolUseId: id }),
    result: z.strictObject({ decision: z.enum(['allow', 'deny']), reason: z.string().optional() }).nullable(),
  },
  'questions.lookup': {
    params: z.strictObject({ toolUseId: id }),
    result: z.strictObject({ answers: z.array(questionAnswer) }).nullable(),
  },
  'env.exec': {
    params: z.strictObject({
      cmd: z.array(z.string()).min(1),
      cwd: z.string().min(1),
      env: z.record(z.string(), z.string()),
      stdin: base64.optional(),
      timeoutMs: z.int().positive(),
      maxOutputBytes: z.int().positive(),
    }),
    result: z.strictObject({
      exitCode: z.int().nullable(),
      stdout: z.string(),
      stderr: z.string(),
      timedOut: z.boolean(),
      truncated: z.boolean(),
    }),
  },
  'env.file': { params: fileParams, result: fileResult },
  'ops.begin': {
    params: z.strictObject({ toolUseId: id, toolName: id, inputDigest: sha256, userText: z.string().min(1) }),
    // `completed` carries the stored result when this tool use already finished in an
    // earlier attempt; the worker returns it instead of executing the tool again.
    result: z.strictObject({ opId: id, completed: z.strictObject({ result: jsonValue }).optional() }),
  },
  'ops.complete': { params: z.strictObject({ opId: id, result: jsonValue }), result: ack },
  'wait.enter': { params: z.strictObject({ kind: waitKind, toolUseId: id, detail: jsonObject }), result: ack },
  'localStep.invoke': {
    params: z.strictObject({ deviceId: id, tool: id, input: jsonObject, reason: z.string() }),
    result: z.union([z.strictObject({ result: jsonValue }), z.strictObject({ deferred: z.literal(true) })]),
  },
  'run.settled': {
    params: z.strictObject({ stopReason, roundsUsed: uint, error: z.string().optional() }),
    result: ack,
  },
};

/** Notifications a worker sends to the daemon. */
export const workerNotifications = {
  // Raw `messages.jsonl` lines appended since `fromLine` (zero-based line index).
  'run.lines': z.strictObject({ conversationId: id, fromLine: uint, lines: z.array(jsonObject).min(1) }),
};

export type WorkerMethod = keyof typeof workerMethods;
export type DaemonMethod = keyof typeof daemonMethods;
export type WorkerStartParams = z.output<typeof startParams>;
export type DeviceToolDefinition = z.output<typeof deviceTool>;
export type EnvFileParams = z.output<typeof fileParams>;
export type WaitKind = z.output<typeof waitKind>;

/** JSON-RPC error codes the daemon returns to a worker. */
export const WORKER_ERROR_CODES = {
  /** `state.save` named a revision other than the saved one: a newer attempt owns the run. */
  revisionConflict: -32040,
  /** `env.file` addressed a path that does not exist. */
  notFound: -32041,
} as const;

/** Worker process exit codes. Every settled run, `suspended` included, exits with `settled`. */
export const WORKER_EXIT_CODES = {
  settled: 0,
  failed: 1,
  revisionConflict: 2,
} as const;

const methodSchemas = new Map<string, { params: z.ZodType; result: z.ZodType }>(
  Object.entries({ ...workerMethods, ...daemonMethods }),
);

export function parseWorkerParams(method: string, params: unknown): unknown {
  const schemas = methodSchemas.get(method);
  if (!schemas) throw new ProtocolError(`Unknown worker method: ${method}`);
  const parsed = schemas.params.safeParse(params ?? {});
  if (!parsed.success) throw new ProtocolError(`Invalid params for ${method}`, { cause: parsed.error });
  return parsed.data;
}

export function parseWorkerResult(method: string, result: unknown): unknown {
  const schemas = methodSchemas.get(method);
  if (!schemas) throw new ProtocolError(`Unknown worker method: ${method}`);
  const parsed = schemas.result.safeParse(result);
  if (!parsed.success) throw new ProtocolError(`Invalid result for ${method}`, { cause: parsed.error });
  return parsed.data;
}

export function parseWorkerNotification(method: string, params: unknown): unknown {
  const schema = (workerNotifications as Record<string, z.ZodType>)[method];
  if (!schema) throw new ProtocolError(`Unknown worker notification: ${method}`);
  const parsed = schema.safeParse(params);
  if (!parsed.success) throw new ProtocolError(`Invalid params for ${method}`, { cause: parsed.error });
  return parsed.data;
}
