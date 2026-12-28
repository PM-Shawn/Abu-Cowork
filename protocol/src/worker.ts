import { z } from 'zod';
import { watchResult } from './liveOutput.ts';
import { recallLimits, searchLimits } from './toolLimits.ts';
import { ack, base64, empty, expertName, id, jsonObject, jsonValue, sha256, uint } from './methods/common.ts';
import { compactionOutcome, contextUsage, generatedTitle, goalState, handoffQueuedInput, permissionMode, proposalSignal, taskEvents } from './methods/tasks.ts';
import { teamDefinition } from './methods/teams.ts';
import { adminMethods } from './methods/admin.ts';
import { ProtocolError } from './errors.ts';
import { localStepFields, localStepResult } from './methods/handoff.ts';
import { workerAutomationMethods } from './workerAutomations.ts';

// The daemon and one worker talk over the worker's stdio with NDJSON JSON-RPC 2.0.
// Requests flow both ways; `workerNotifications` and `daemonNotifications` have no answer.

const waitKind = z.enum(['approval', 'question', 'localStep', 'login', 'verification', 'payment', 'outcome']);
const stopReason = z.enum([
  'completed', 'aborted', 'error', 'max_turns', 'no_progress', 'awaiting_user', 'enqueued', 'suspended', 'stoppedForHandoff',
]);
const libraryStep = { toolUseId: id, inputDigest: sha256 };
const envPath = z.strictObject({ root:z.enum(['workspace', 'home', 'skills']), path: z.string() });
const dirEntry = z.strictObject({ name: z.string().min(1), kind: z.enum(['file', 'directory', 'symlink', 'other']) });
const externalEffect = z.enum(['none', 'always', 'perCall']);
const toolResult = z.union([z.string(), z.array(z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('text'), text: z.string() }),
  z.strictObject({
    type: z.literal('image'),
    source: z.strictObject({ type: z.literal('base64'), media_type: id, data: z.base64() }),
    outputRef: z.strictObject({ relPath: id, basename: z.string().optional(), sizeBytes: uint.optional() }).optional(),
  }),
]))]);
const headers = z.record(z.string(), z.string());
export const FETCH_BODY_BYTES = 10 * 1024 * 1024;
const fetchBody = z.base64().max(Math.ceil(FETCH_BODY_BYTES / 3) * 4).refine(
  data => data.length * 3 / 4 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0) <= FETCH_BODY_BYTES,
);
const execParams = z.strictObject({
  toolUseId: id, cmd: z.array(z.string()).min(1), cwd: id, env: headers,
  stdin: base64.optional(), timeoutMs: z.int().positive(), maxOutputBytes: z.int().positive(),
});

export const deviceTool = z.strictObject({
  name: id,
  description: z.string(),
  inputSchema: jsonObject,
  location: z.literal('device'),
  deviceId: id,
  externalEffect: externalEffect.optional(),
});

/**
 * A tool of a connector brought to the server. The daemon holds the connection and its
 * credentials; the worker calls the tool through `connector.call`.
 */
export const serverTool = z.strictObject({
  name: id,
  description: z.string(),
  inputSchema: jsonObject,
  location: z.literal('server'),
  externalEffect: z.enum(['none', 'always']),
});

const startParams = z.strictObject({
  /** The experts the person stopped in an earlier attempt of the run. */
  stoppedExperts: z.array(expertName).optional(),
  initialTitle: z.string().optional(),
  proposal: proposalSignal.optional(),
  runId: id,
  conversationId: id,
  mode: z.enum(['new', 'resume']),
  history: z.strictObject({ source: z.literal('ledger'), ledgerWatermark: uint }),
  message: z.string().min(1).optional(),
  /** The run compacts the conversation and takes no message. */
  compaction: z.literal(true).optional(),
  /** The id of the opening user message: a transferred queued input keeps the id the computer gave it. */
  clientMessageId: id.optional(),
  /** The image edit the opening message carries (`ImageEditRequest`). */
  imageEdit: jsonObject.optional(),
  hidden: z.boolean().default(false),
  permissionMode,
  runPermissionCeiling: z.union([
    z.strictObject({ version: z.literal(1), source: z.literal('scheduler'), capability: z.literal('scheduled'), allowedTools: z.array(id) }),
    z.strictObject({ version: z.literal(1), source: z.literal('trigger'), capability: z.enum(['read_tools', 'safe_tools', 'full']) }),
    z.strictObject({ version: z.literal(1), source: z.literal('trigger'), capability: z.literal('custom'), allowedTools: z.array(id).min(1), allowedCommands: z.array(z.string()).optional() }),
  ]).optional(),
  model: z.strictObject({ providerId: id, modelId: id }),
  goal: z.strictObject({ goalId: id, revision: uint, round: uint }).optional(),
  // The conversation's goal as the run starts, for the goal block of each model request.
  goalState: goalState.optional(),
  projectKey: z.string().regex(/^[a-zA-Z0-9_-]{1,255}$/).optional(),
  /** The team that works on the run. */
  team: teamDefinition.optional(),
  envId: id,
  deviceTools: z.array(deviceTool),
  serverTools: z.array(serverTool),
}).refine(({ mode, message, compaction }) => mode === 'resume' ? !compaction : (message !== undefined) !== Boolean(compaction), {
  message: 'A new run carries its opening message, and a compaction is a new run without one',
});

const fileParams = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('read'), path: envPath }),
  z.strictObject({ op: z.literal('write'), path: envPath, data: z.base64() }),
  z.strictObject({ op: z.literal('list'), path: envPath }),
  z.strictObject({ op: z.literal('rename'), path: envPath, to: envPath }),
  z.strictObject({ op: z.literal('remove'), path: envPath }),
  z.strictObject({ op: z.literal('digest'), path: envPath }),
  z.strictObject({ op: z.literal('mkdir'), path: envPath }),
]);
const fileResults = {
  read: z.strictObject({ data: z.base64() }), list: z.strictObject({ entries: z.array(dirEntry) }),
  digest: z.strictObject({ sha256 }), write: ack, rename: ack, remove: ack, mkdir: ack,
};
const fileResult = z.union([fileResults.read, fileResults.list, fileResults.digest, ack]);
const cdpParams = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('read') }), z.strictObject({ op: z.literal('write'), data: base64 }),
]);
const cdpResults = { read: z.strictObject({ data: base64.nullable() }), write: ack };

const questionAnswer = z.strictObject({ header: z.string(), question: z.string(), selected: z.array(z.string()) });
const browserLease = z.strictObject({ toolUseId: id, transferId: id });
// Playwright may include partition keys and serialized IndexedDB records.
const storageState = z.strictObject({
  cookies: z.array(z.object({ name: z.string(), value: z.string(), domain: id, path: id,
    expires: z.number(), httpOnly: z.boolean(), secure: z.boolean(), sameSite: z.enum(['Strict', 'Lax', 'None']) }).catchall(jsonValue)),
  origins: z.array(z.object({ origin: id, localStorage: z.array(z.strictObject({ name: z.string(), value: z.string() })) }).catchall(jsonValue)),
});
const snapshot = z.strictObject({ state: storageState });

const memoryChange = z.union([
  z.strictObject({ path: id, sha256: z.null(), content: z.string() }),
  z.strictObject({ path: id, sha256, identity: sha256, content: z.string().nullable() }),
]);
const memoryCommit = z.strictObject({
  action: z.enum(['delete', 'clear', 'edit', 'add']),
  changes: z.array(memoryChange).min(1),
}).refine(({ action, changes }) => {
  const [first, second] = changes;
  if (!first) return false;
  const directory = (path: string) => path.slice(0, path.lastIndexOf('/') + 1);
  const scope = directory(first.path);
  if (changes.some(change => directory(change.path) !== scope)
    || new Set(changes.map(change => change.path)).size !== changes.length) return false;
  if (action === 'delete') return changes.length === 1 && first.content === null;
  if (action === 'clear') return changes.every(change => change.content === null);
  // A write can remove one file for a capacity eviction or a private rename.
  if (changes.length > 2 || first.content === null || (second && second.content !== null)) return false;
  if (action === 'add') return first.sha256 === null;
  return first.sha256 !== null || changes.length === 2;
});

/** Requests the daemon sends to a worker. */
export const workerMethods = {
  'worker.watch': { params: z.strictObject({ watching: z.boolean() }), result: watchResult },
  'worker.start': { params: startParams, result: ack },
  'worker.stopAtStepBoundary': { params: z.strictObject({ runId: id }), result: ack },
  'worker.cancelStopAtStepBoundary': { params: z.strictObject({ runId: id }), result: ack },
  'worker.abort': { params: z.strictObject({ runId: id }), result: ack },
  // The person stopped one expert; the run and its other experts go on.
  'worker.stopExpert': { params: z.strictObject({ runId: id, expert: expertName }), result: ack },
  'worker.browser.open': { params: browserLease, result: ack },
  'worker.browser.serve': { params: browserLease, result: ack },
  'worker.browser.input': { params: browserLease.extend({ input: adminMethods['browser.takeover.input'].params.shape.input }), result: ack },
  'worker.browser.snapshot': { params: browserLease, result: snapshot.extend({ visitedOrigins: z.array(id) }) },
  'worker.browser.close': { params: browserLease, result: ack },
  // 「重新登录」: a worker that runs no task opens `url` in the browser of environment `sessionId` and hands the page
  // to the person (`wait.enter` under one of `signInToolUseIds`). It answers once the person finished and the browser closed.
  'worker.browser.signIn': { params: z.strictObject({ sessionId: id, url: z.url({ protocol: /^https?$/ }) }), result: ack },
  // A partial settings object merged over the worker's current settings. The first one
  // arrives before `worker.start` and carries the whole set the run needs.
  'worker.settings': { params: z.strictObject({ revision: uint, settings: jsonObject }), result: ack },
};

/** A file of the task environment as the caller named it (`shown`) and where it is. */
const namedFile = z.strictObject({ shown: z.string().min(1).max(32_768), path: envPath });
/** Why the image service made no picture: `ImageGenFailure`. */
const imageFailure = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('noBackend') }),
  z.strictObject({ kind: z.literal('referencesUnsupported'), vendor: z.enum(['openai', 'volcengine', 'siliconflow', 'zhipu', 'custom']) }),
  z.strictObject({ kind: z.literal('tooManyReferences'), max: uint, count: uint }),
  z.strictObject({ kind: z.literal('referenceUnreadable'), path: z.string(), error: z.string() }),
  z.strictObject({ kind: z.literal('referenceTooLarge'), path: z.string(), sizeMb: z.string(), maxMb: z.number() }),
  z.strictObject({ kind: z.literal('referenceType'), path: z.string() }),
  z.strictObject({
    kind: z.literal('refused'), status: uint, text: z.string(), model: z.string(),
    hint: z.enum(['chatEndpoint', 'limit', 'limitModel', 'limitEndpoint', 'notOpen', 'overdue', 'sensitive', 'badKey', 'checkBackend']).optional(),
  }),
  z.strictObject({ kind: z.literal('download'), status: uint }),
  z.strictObject({ kind: z.literal('noImageData') }),
]);

/** Requests a worker sends to the daemon. */
/** What the daemon keeps of an operation that took effect. `isError` is the status its tool stated. */
const finishedOperation = { result: toolResult, isError: z.boolean().optional(), userConfirmed: z.literal(true).optional() };

export const daemonMethods = {
  // One paid picture, sent with the person's key, which the worker never holds. The daemon writes
  // it to `output`. The call is recorded with `ops.begin` first; repeating it after the picture
  // arrived writes that picture again.
  'image.generate': {
    params: z.strictObject({
      toolUseId: id.max(512), prompt: z.string().min(1).max(100_000), size: z.string().min(1).max(64).optional(), style: z.string().min(1).max(64),
      references: z.array(z.union([namedFile, z.strictObject({ url: z.string().regex(/^(?:https?:\/\/|data:)/iu).max(28 * 1024 * 1024) })])).max(64),
      output: envPath,
    }),
    result: z.union([z.strictObject({ failure: imageFailure }), z.strictObject({ references: uint, revisedPrompt: z.string().optional() })]),
  },
  // The image edit the person submitted with message `requestId`. `submitted`: another call sent it
  // and its result is not known here; an edit is sent once.
  'image.edit': {
    params: z.strictObject({ toolUseId: id.max(512), requestId: id.max(512), output: namedFile }),
    result: z.union([z.strictObject({ failure: imageFailure }), z.strictObject({ saved: z.string() }), z.strictObject({ submitted: z.literal(true) })]),
  },
  'web.search': {
    params: z.strictObject({
      toolUseId: id.max(512), query: z.string().min(1).max(searchLimits.query), count: z.int().min(1).max(searchLimits.maxResults),
      market: z.string().min(1).max(searchLimits.market), freshness: z.string().max(searchLimits.freshness).optional(),
    }),
    result: z.union([
      z.strictObject({ missing: z.enum(['key', 'url']) }),
      z.strictObject({ results: z.array(z.strictObject({
        title: z.string(), url: z.string(), snippet: z.string(), source: z.string().optional(), publishedDate: z.string().optional(),
      })).max(searchLimits.maxResults) }),
    ]),
  },
  'memory.epoch': { params: z.strictObject({}), result: z.string() },
  'memory.commit': {
    params: memoryCommit,
    result: z.strictObject({ committed: z.boolean() }),
  },
  'memory.touch': {
    params: z.strictObject({ paths: z.array(id).min(1).max(recallLimits.maxResults) }),
    result: ack,
  },
  'memory.conversations': {
    params: z.strictObject({
      tokens: z.array(z.string().max(recallLimits.tokenLength)).max(recallLimits.tokens),
      limit: z.int().min(1).max(recallLimits.maxResults),
    }),
    result: z.array(z.strictObject({ id, title: z.string(), updatedAt: uint, messageCount: uint })).max(recallLimits.maxResults),
  },
  // Full text of the server's conversations, without the one that asks.
  'memory.conversations.search': {
    params: z.strictObject({
      phrases: z.array(z.string().min(1).max(recallLimits.queryLength)).min(1).max(recallLimits.phrases),
      limit: z.int().min(1).max(recallLimits.maxResults),
    }),
    result: z.array(z.strictObject({ id, title: z.string(), updatedAt: uint, snippet: z.string() })).max(recallLimits.maxResults),
  },
  // Null: no such conversation, or one that was deleted.
  'memory.conversation.read': {
    params: z.strictObject({ id, offset: uint }),
    result: z.strictObject({
      title: z.string(),
      total: uint,
      segments: z.array(z.strictObject({ role: z.enum(['user', 'assistant']), text: z.string(), part: uint, rest: uint })),
    }).nullable(),
  },
  'browser.login.load': { params: z.strictObject({ url: id }), result: z.strictObject({ site: id, state: storageState.optional() }) },
  'browser.login.invalidate': { params: z.strictObject({ site: id }), result: ack },
  'browser.login.refresh': { params: snapshot.extend({ sites: z.array(id) }), result: ack },
  'browser.frame': { params: z.strictObject({ transferId: id, data: base64.max(24 * 1024 * 1024) }), result: ack },
  'input.takeSteering': { params: empty, result: z.strictObject({ items: z.array(handoffQueuedInput) }) },
  'input.acceptSteering': { params: z.strictObject({ ids: z.array(id).min(1) }), result: ack },
  // The worker starts writing the conversation's files, and is done with it. A copy is read between two writes.
  'ledger.writing': { params: empty, result: ack },
  'ledger.written': { params: empty, result: ack },
  // A file tool is about to write or remove this file; it does so once the daemon has kept what the file holds.
  'turn.capture': { params: z.strictObject({ path: id }), result: ack },
  'state.load': { params: empty, result: z.strictObject({ revision: uint, state: jsonObject }).nullable() },
  'state.save': {
    params: z.strictObject({ expectedRevision: uint, state: jsonObject }),
    result: z.strictObject({ revision: uint, stopRequested: z.boolean() }),
  },
  'approvals.lookup': {
    params: z.union([
      z.strictObject({ toolUseId: id, toolName: id, inputDigest: sha256 }),
      z.strictObject({ toolUseId: id, device: z.strictObject({ deviceId: id, tool: id, argsSha256: sha256 }) }),
      z.strictObject({ toolUseId: id }), // Browser handoff on the displayed page.
    ]),
    result: z.strictObject({ decision: z.enum(['allow', 'deny', 'confirm']), reason: z.string().optional() }).nullable(),
  },
  'questions.lookup': {
    params: z.strictObject({ toolUseId: id, toolName: id, inputDigest: sha256 }),
    /** null: nobody has answered. `answers: null`: the person closed the question. */
    result: z.strictObject({ answers: z.array(questionAnswer).nullable(), chatReply: z.string().optional() }).nullable(),
  },
  'env.exec': {
    params: execParams,
    result: z.strictObject({
      exitCode: z.int().nullable(),
      stdout: z.string(),
      stderr: z.string(),
      timedOut: z.boolean(),
      truncated: z.boolean(),
    }),
  },
  // Ends the command `env.exec` runs for a tool use, whose request then answers. One that has ended takes nothing.
  'env.exec.stop': { params: z.strictObject({ toolUseId: id }), result: ack },
  'env.file': { params: fileParams, result: fileResult },
  'env.fetch': {
    params: z.strictObject({ toolUseId: id, method: id, url: id.max(2000), headers, body: fetchBody.optional() }),
    result: z.strictObject({ status: z.int().min(100).max(999), headers, body: fetchBody, finalUrl: id, truncated: z.boolean() }),
  },
  'env.job.start': { params: execParams.extend({ background: z.literal(true) }), result: z.strictObject({ jobId: id }) },
  'env.job.read': {
    params: z.strictObject({ jobId: id, offset: uint }),
    result: z.strictObject({ output: z.string(), nextOffset: uint, done: z.boolean(), exitCode: z.int().nullable(),
      status: z.enum(['running', 'stopping', 'completed', 'failed', 'stopped', 'interrupted']),
      interrupted: z.boolean(), truncated: z.boolean() }),
  },
  'env.job.stop': { params: z.strictObject({ jobId: id }), result: ack },
  'env.cdp': {
    params: cdpParams, result: z.union([cdpResults.read, cdpResults.write]),
  },
  'ops.begin': {
    params: z.strictObject({ toolUseId: id, toolName: id, inputDigest: sha256, argumentsDigest: sha256.optional(), userText: z.string().min(1),
      expert: expertName.optional() }),
    result: z.discriminatedUnion('kind', [z.strictObject({ kind: z.literal('execute'), opId: id }),
      z.strictObject({ kind: z.literal('completed'), ...finishedOperation })]),
  },
  // The result of a finished operation, by the arguments the model gave: a resumed run asks before it
  // looks for the page of a browser action, which may be gone. Null when the call has not finished.
  'ops.lookup': {
    params: z.strictObject({ toolUseId: id, toolName: id, argumentsDigest: sha256 }),
    result: z.strictObject(finishedOperation).nullable(),
  },
  // `isError` is the status a tool stated for its result; it comes back with the stored result.
  'ops.complete': { params: z.strictObject({ opId: id, result: toolResult, isError: z.boolean().optional() }), result: ack },
  // For localStep the daemon saves the wait and deletes this toolUseId's started record
  // together, before acknowledging. Nothing reached the device; ops.begin can execute on resume.
  'wait.enter': { params: z.strictObject({ kind: waitKind, toolUseId: id, detail: jsonObject, expert: expertName.optional() }), result: ack },
  'localStep.invoke': {
    params: z.strictObject(localStepFields),
    result: localStepResult,
  },
  // One call of a `serverTools` entry. A failure is `requestDenied` when the connector
  // answered or nothing was sent, `outcomeUnknown` when a call that may change outside
  // data was sent and no answer came.
  'connector.call': {
    params: z.strictObject({ toolUseId: id, name: id, input: jsonObject }),
    result: toolResult,
  },
  'run.settled': {
    params: z.strictObject({ stopReason, roundsUsed: uint, error: z.string().optional(),
      generatedTitle: generatedTitle.optional(), proposal: proposalSignal.optional(), compaction: compactionOutcome.optional() }),
    result: ack,
  },
  // A `manage_goal` call of the run's model. The daemon owns the goal: it applies the call
  // with the authority of the run and answers the tool result and the goal after it.
  'goal.manage': {
    params: z.strictObject({ input: jsonObject }),
    result: z.strictObject({ result: z.string(), goal: goalState.nullable() }),
  },
  // What a step that wrote to the library answered; null for a step that has written nothing.
  'library.result': { params: z.strictObject(libraryStep), result: z.strictObject({ result: z.string() }).nullable() },
  // All the changes of one step to skills, experts and the personality, or none: `committed` is
  // false when a file is no longer `expected`. The contents are in `library-staging/<run>/<sha256>`.
  'library.commit': {
    params: z.strictObject({
      ...libraryStep, result: z.string(),
      changes: z.array(z.strictObject({
        path: id, expected: sha256.nullable(), staged: z.strictObject({ sha256, size: uint }).nullable(),
      })).min(1),
    }),
    result: z.strictObject({ committed: z.boolean() }),
  },
  // The run asks the person about the personality, which no later task does again.
  'soul.introduced': { params: empty, result: ack },
  ...workerAutomationMethods,
  // A to-do for the inbox of the computer that started the run. A step proposes one once.
  'todos.propose': { params: z.strictObject({ toolUseId: id, title: z.string().min(1), summary: z.string().min(1) }), result: ack },
  'taskLog.append': {
    params: z.strictObject({
      toolUseId: id, summary: z.string(),
      category: z.enum(['translation', 'coding', 'research', 'writing', 'data-processing', 'file-management', 'communication', 'other']),
      toolsUsed: z.array(z.string()), skillUsed: z.string().nullable(), agentUsed: z.string().nullable(), success: z.boolean(),
    }),
    result: ack,
  },
};

/** Requests whose parameters hold the person's files: an error states none of them. */
export const STORAGE_METHODS: ReadonlySet<string> = new Set<DaemonMethod>(['memory.commit', 'memory.touch', 'library.commit']);

/** Notifications a worker sends to the daemon. */
export const workerNotifications = {
  'run.output': taskEvents['conversation.output'],
  // Raw `messages.jsonl` lines appended since `fromLine` (zero-based line index).
  'run.lines': taskEvents['conversation.lines'].extend({ lines: taskEvents['conversation.lines'].shape.lines.min(1) }),
  // Whether an expert is at work. One that only waits for the person at a page is not.
  'run.experts': z.strictObject({ working: z.boolean() }),
  // What the request the run is making takes of the model's context window.
  'run.usage': z.strictObject({ usage: contextUsage }),
};

/** Notifications the daemon sends to a worker. */
export const daemonNotifications = {
  // The conversation's current goal after a goal change on the server, or null once cleared.
  'worker.goal': z.strictObject({ runId: id, goalState: goalState.nullable() }),
};

const jsonrpc = z.literal('2.0');
export const workerInboundMessage = z.union([
  z.strictObject({ jsonrpc, id: z.union([id, z.int()]), method: z.enum(Object.keys(workerMethods) as [WorkerMethod, ...WorkerMethod[]]), params: jsonObject }),
  z.strictObject({ jsonrpc, method: z.literal('worker.goal'), params: daemonNotifications['worker.goal'] }),
  z.strictObject({ jsonrpc, id, result: jsonValue }),
  z.strictObject({ jsonrpc, id, error: z.strictObject({ code: z.int(), message: z.string(), data: jsonValue.optional() }) }),
]);

export type WorkerMethod = keyof typeof workerMethods;
export type DaemonMethod = keyof typeof daemonMethods;
export type WorkerNotification = keyof typeof workerNotifications;
export type DaemonNotification = keyof typeof daemonNotifications;
export type WorkerStartParams = z.output<typeof startParams>;
export type DeviceToolDefinition = z.output<typeof deviceTool>;
export type ServerToolDefinition = z.output<typeof serverTool>;
export type EnvFileParams = z.output<typeof fileParams>;
export type WaitKind = z.output<typeof waitKind>;

/** The tool that opens the page of a `worker.browser.signIn` worker. */
export const SIGN_IN_OPEN_TOOL = 'abu-browser__create_tab';

/**
 * The two tool calls a `worker.browser.signIn` worker makes, named after its session: `open` opens the page with
 * `SIGN_IN_OPEN_TOOL`, `page` hands over a page that showed no sign-in while it opened.
 */
export function signInToolUseIds(sessionId: string): { open: string; page: string } {
  return { open: `${sessionId}/open`, page: `${sessionId}/page` };
}

/**
 * Why a sign-in ended without the person finishing it. A worker refuses `worker.browser.signIn` with the text of
 * one of these kinds as the message, and with `unexpected <error type>` for any other failure. The message holds
 * nothing a page or a tool said, so the worker and the server may write it to their logs.
 */
export const SIGN_IN_FAILURES = {
  blocked: 'The website permissions do not allow opening this site',
  notOpened: 'The sign-in page did not open',
  stopped: 'The sign-in was stopped before its page opened',
  unfinished: 'The person did not finish signing in',
} as const;

export type SignInFailureKind = keyof typeof SIGN_IN_FAILURES;

/** JSON-RPC error codes the daemon returns to a worker. */
export const WORKER_ERROR_CODES = {
  /** `state.save` named a revision other than the saved one: a newer attempt owns the run. */
  revisionConflict: -32040,
  /** `env.file` addressed a path that does not exist. */
  notFound: -32041,
  opUndecided: -32042,
  outcomeUnknown: -32043,
  requestDenied: -32044,
} as const;

/** Worker process exit codes. Every settled run, `suspended` included, exits with `settled`. */
export const WORKER_EXIT_CODES = {
  settled: 0,
  failed: 1,
  revisionConflict: 2,
  protocolFailure: 2,
} as const;

const methodSchemas = new Map<string, { params: z.ZodType; result: z.ZodType }>(
  Object.entries({ ...workerMethods, ...daemonMethods }),
);

export function parseWorkerParams(method: string, params: unknown): unknown {
  const schemas = methodSchemas.get(method);
  if (!schemas) throw new ProtocolError(`Unknown worker method: ${method}`);
  const parsed = schemas.params.safeParse(params ?? {});
  if (!parsed.success) {
    // Validation details can contain literal file data or paths.
    throw new ProtocolError(`Invalid params for ${method}`, STORAGE_METHODS.has(method) ? undefined : { cause: parsed.error });
  }
  return parsed.data;
}

export function parseWorkerResult(method: string, result: unknown, params?: unknown): unknown {
  const schemas = methodSchemas.get(method);
  if (!schemas) throw new ProtocolError(`Unknown worker method: ${method}`);
  let schema = schemas.result;
  if (params !== undefined && method === 'env.file') schema = fileResults[fileParams.parse(params).op];
  if (params !== undefined && method === 'env.cdp') schema = cdpResults[cdpParams.parse(params).op];
  const parsed = schema.safeParse(result);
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

export function parseDaemonNotification(method: string, params: unknown): unknown {
  const schema = (daemonNotifications as Record<string, z.ZodType>)[method];
  if (!schema) throw new ProtocolError(`Unknown daemon notification: ${method}`);
  const parsed = schema.safeParse(params);
  if (!parsed.success) throw new ProtocolError(`Invalid params for ${method}`, { cause: parsed.error });
  return parsed.data;
}
