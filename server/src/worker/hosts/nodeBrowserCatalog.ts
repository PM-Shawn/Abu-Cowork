import { AsyncLocalStorage } from 'node:async_hooks';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { ToolDefinition, ToolExecutionContext, ToolResult, ToolResultContent } from '@/types';
import { captureRuntimeBrowserAuthorization, type RuntimeBrowserAuthorization } from '@/core/browser/runtimeBrowserAuthorization';
import { freezeToolInput } from '@/core/tools/operationAuthorization';
import { RuntimeCapabilityFailure } from '@/core/tools/runtimeCapabilityFailure';
import { RuntimeSuspended } from '@/core/agent/runtimeContinuation';
import { captureRuntimeBrowserOperation, type RuntimeBrowserDialogReceipt, type RuntimeBrowserOperationContext } from '@/core/browser/runtimeBrowserOperation';
import { batchHandoffResult, createNodeBrowserOperation, type NodeBrowserOperation } from './nodeBrowserOperation';
import type { BrowserOperationMetadata } from './nodeBrowserOperation';
import { registerToolsForTransport, type BrowserTransportResponse } from '../../../../abu-browser-bridge/src/tools';
import { evaluateQueryJsOnHtml } from '../../../../abu-browser-bridge/src/queryJs';
import { JS_DIALOG_UNTRUSTED_NOTICE } from '../../../../abu-browser-bridge/src/types';
import { assertNodeBrowserUploadArguments } from './nodeBrowserFiles';
import type { DaemonChannel } from '../daemonChannel';
import { externalInputDigest, finishedOperation, runExternalOperation, type StatedResult } from '../externalOps';
import { isToolResultError } from '@/core/agent/toolResultErrors';
import { classifyBrowserTool } from '@/core/permissions/browserToolPolicy';
import { BrowserHandoffRequired } from './browserTakeover';

export interface NodeBrowserInvocation {
  readonly approvedConfig: unknown;
  readonly approved: boolean;
  readonly expectedTopLoaderId?: string;
  readonly expectedTargetFrame?: { readonly nativeId: string; readonly loaderId: string };
  readonly authorization: RuntimeBrowserAuthorization;
  readonly input: Readonly<Record<string, unknown>>;
  readonly signal: AbortSignal;
  readonly operation: NodeBrowserOperation;
  readonly uploadBytes: ReadonlyMap<string, Uint8Array>;
  readonly toolUseId: string;
  readonly toolName: string;
}
export interface AuthorizedBrowserCall {
  approvedConfig: unknown;
  approved: boolean;
  expectedTopLoaderId?: string;
  expectedTargetFrame?: { readonly nativeId: string; readonly loaderId: string };
  browserAuthorization: RuntimeBrowserAuthorization;
  browserOperation: RuntimeBrowserOperationContext;
  uploadBytes: ReadonlyMap<string, Uint8Array>;
  report(metadata: BrowserOperationMetadata): void;
}
export interface NodeBrowserBackendResponse extends BrowserTransportResponse { dialogReceipt?: RuntimeBrowserDialogReceipt }
export interface NodeBrowserBackend {
  isConnected(): boolean;
  getConnectionError(): string;
  send(action: string, payload: Record<string, unknown>, timeoutMs: number | undefined,
    invocation: NodeBrowserInvocation): Promise<NodeBrowserBackendResponse>;
}
/** One argument of a browser tool, as its zod schema checks it and converts it. */
interface ArgumentSchema {
  safeParse(value: unknown): { success: true; data: unknown } | { success: false; error: { issues: Array<{ message: string }> } };
}
/** A run of a tool's own handler that only checks its arguments: it ends where the handler would first reach the browser. */
interface ArgumentCheck { readonly checking: true }
/** What the handler's first request to the browser answers during an argument check. */
const ARGUMENTS_ACCEPTED = 'abu-browser: the arguments of this call are accepted';
/** An approved file list for the argument check of an upload, whose real list comes with the authorization. */
const CHECKED_UPLOAD = [{ path: '/argument-check', name: 'argument-check', size: 0, mtimeMs: 1, ino: '1', dev: '1' }];
interface Invocation extends NodeBrowserInvocation {
  toolName: string;
  observations: Promise<void>[];
  failed: boolean;
  failure?: unknown;
  requestSignal?: AbortSignal;
  scoped?: NodeBrowserInvocation;
}

/** The published registerTools owns schemas, handlers, locators and batch execution. */
export async function createNodeBrowserCatalog(options: {
  runId: string;
  conversationId: string;
  signal: AbortSignal;
  backend: NodeBrowserBackend;
  queryWorkerSource: string;
  environmentId: string;
  daemon: Pick<DaemonChannel, 'request'>;
  /** `input` is the call as the tool takes it; `given` is the call as the model wrote it, which names its approval. */
  authorize(name: string, input: Record<string, unknown>, context: ToolExecutionContext,
    given: Readonly<Record<string, unknown>>): Promise<AuthorizedBrowserCall | string>;
  notifyFailure(error: RuntimeCapabilityFailure): void;
}) {
  const invocations = new AsyncLocalStorage<Invocation | ArgumentCheck>();
  const pending = new Set<Promise<unknown>>();
  const activeCancellations = new Set<AbortController>();
  const admitted = new Set<string>();
  let closing = false;
  const checking = () => { const store = invocations.getStore(); return store !== undefined && 'checking' in store; };
  const current = () => {
    const invocation = invocations.getStore();
    if (!invocation || 'checking' in invocation) throw new RuntimeCapabilityFailure('Browser invocation has no trusted owner');
    return invocation;
  };
  const server = new McpServer({ name: 'abu-browser', version: '1' });
  // Each tool's own argument schema, as the tool registers it: the worker checks a call against it before the
  // call is recorded as an operation.
  const shapes = new Map<string, Record<string, ArgumentSchema>>();
  const registrar: Pick<McpServer, 'tool'> = { tool: ((...registration: unknown[]) => {
    const [toolName, , shape] = registration as [string, string, unknown];
    shapes.set(toolName, typeof shape === 'function' ? {} : shape as Record<string, ArgumentSchema>);
    return (server.tool as (...all: unknown[]) => unknown).apply(server, registration);
  }) as McpServer['tool'] };
  registerToolsForTransport(registrar, {
    uploadDelivery: 'path',
    // An argument check runs before the browser is asked for anything, so it needs none.
    isConnected: () => checking() || options.backend.isConnected(),
    getConnectionError: () => options.backend.getConnectionError(),
    send(action, payload = {}, timeoutMs, request) {
      if (checking()) throw new Error(ARGUMENTS_ACCEPTED);
      const invocation = current();
      if (invocation.scoped && invocation.requestSignal !== request?.signal) throw new RuntimeCapabilityFailure('Browser SDK request identity changed');
      invocation.requestSignal = request?.signal;
      invocation.scoped ??= { ...invocation, signal: request?.signal
        ? AbortSignal.any([invocation.signal, request.signal]) : invocation.signal };
      const scoped = invocation.scoped;
      const capturedPayload = freezeToolInput(payload);
      const original = (async () => {
        scoped.signal.throwIfAborted();
        return options.backend.send(action, capturedPayload, timeoutMs, scoped);
      })();
      invocation.observations.push(original.then(async response => {
        invocation.operation.recordAction(action, response.success, response.error);
        if (response.dialogReceipt) await invocation.operation.observeDialog(response.dialogReceipt);
      }, error => { invocation.failed = true; invocation.failure = error; }));
      return original;
    },
  }, {
    backend: 'node',
    reportOutcome: outcome => {
      const invocation = current();
      if (!(invocation.failure instanceof BrowserHandoffRequired)) invocation.operation.recordAction(outcome.action, outcome.success);
    },
    evaluateQueryJs: (html, code) => evaluateQueryJsOnHtml(html, code, {
      workerSource: options.queryWorkerSource, signal: current().scoped?.signal ?? current().signal,
    }),
  });
  const client = new Client({ name: 'abu-node-host', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const listed = await client.listTools();
  const names = new Set(listed.tools.map(tool => `abu-browser__${tool.name}`));

  function startInvocation(name: string, input: Record<string, unknown>, context: ToolExecutionContext, call: AuthorizedBrowserCall) {
    options.signal.throwIfAborted();
    if (closing || !names.has(name)) throw new RuntimeCapabilityFailure('Browser tool is unavailable');
    if ((context?.conversationId !== undefined && context.conversationId !== options.conversationId)
      || (context?.authorizationScopeId !== undefined && context.authorizationScopeId !== options.runId)) {
      throw new RuntimeCapabilityFailure('Browser tool belongs to another execution');
    }
    const authorization = captureRuntimeBrowserAuthorization(call.browserAuthorization);
    const identity = captureRuntimeBrowserOperation(call.browserOperation, options.environmentId);
    const captured = freezeToolInput(input);
    const shortName = name.slice('abu-browser__'.length);
    if (shortName === 'upload_file') {
      if (!authorization.approvedUploadFiles) throw new RuntimeCapabilityFailure('This upload has no approved files');
      assertNodeBrowserUploadArguments(captured.files, authorization.approvedUploadFiles);
    }
    const cancellation = new AbortController();
    activeCancellations.add(cancellation);
    const signal = AbortSignal.any([options.signal, cancellation.signal,
      ...(context?.abortSignal ? [context.abortSignal] : [])]);
    signal.throwIfAborted();
    if (admitted.has(identity.actionId)) throw new RuntimeCapabilityFailure('This browser action was already admitted');
    admitted.add(identity.actionId);
    const operation = createNodeBrowserOperation({ identity, toolName: name, reportMetadata: call.report });
    const invocation: Invocation = { authorization, approvedConfig: call.approvedConfig, approved: call.approved,
      ...(call.expectedTopLoaderId ? { expectedTopLoaderId: call.expectedTopLoaderId } : {}),
      ...(call.expectedTargetFrame ? { expectedTargetFrame: call.expectedTargetFrame } : {}),
      input: captured, signal, operation, observations: [], failed: false,
      toolName: name, toolUseId: context.toolCallId!, uploadBytes: call.uploadBytes };
    const meta: Record<string, unknown> = {
      'abu/conversationId': options.conversationId, 'abu/runKey': options.runId,
      'abu/unattended': authorization.unattended,
      ...(authorization.expectedOrigin ? { 'abu/expectedOrigin': authorization.expectedOrigin } : {}),
      ...(authorization.popupOrigin ? { 'abu/popupOrigin': authorization.popupOrigin } : {}),
      ...(authorization.expectedFrameOrigins ? { 'abu/expectedFrameOrigins': authorization.expectedFrameOrigins } : {}),
      ...(authorization.approvedUploadFiles ? { 'abu/approvedUploadFiles': authorization.approvedUploadFiles } : {}),
      ...(authorization.createIfEmpty === false ? { 'abu/createIfEmpty': false } : {}),
      ...(authorization.framesForTab !== undefined ? { 'abu/framesForTab': authorization.framesForTab } : {}),
    };
    const original = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return invocations.run(invocation, () => client.callTool({ name: shortName, arguments: { ...captured }, _meta: meta },
        undefined, { timeout: 180_000, maxTotalTimeout: 180_000 }));
    });
    const completion = original.then(async result => {
      await Promise.all(invocation.observations);
      if (shortName === 'batch' && invocation.failure instanceof BrowserHandoffRequired) {
        const content = result.content as Array<Record<string, unknown>>;
        if (content.length !== 1 || typeof content[0].text !== 'string') {
          throw new RuntimeCapabilityFailure('Browser batch handoff has no step report');
        }
        const batch = JSON.parse(content[0].text);
        const handoff = await invocation.failure.complete();
        const report = batchHandoffResult(batch, handoff.message, handoff.stepCompleted === true);
        const value = JSON.stringify(report);
        // A batch with steps that never ran did not complete, also when the person completed the step handed to
        // them: the run and the browser's own record of the operation get the same status.
        const complete = handoff.success && report.remainingSteps === 0;
        operation.recordAction('batch', complete);
        context.reportMetadata?.({ resultIsError: !complete });
        await operation.finish(value, complete);
        return value;
      }
      if (invocation.failed) throw invocation.failure;
      const content = result.content as Array<Record<string, unknown>>;
      const converted: ToolResultContent[] = content.map(block => {
        if (block.type === 'text' && typeof block.text === 'string') return { type: 'text', text: block.text };
        if (block.type === 'image' && typeof block.data === 'string' && typeof block.mimeType === 'string') {
          return { type: 'image', source: { type: 'base64', media_type: block.mimeType, data: block.data } };
        }
        throw new RuntimeCapabilityFailure('Browser tool returned an unsupported content block');
      });
      const value = converted.length === 1 && converted[0].type === 'text' ? converted[0].text : converted;
      // The browser server's verdict, as the local browser tools give it (MCP `isError`): page
      // text that begins with "Error:" is still a successful read, and a handler that threw is a failure.
      context.reportMetadata?.({ resultIsError: result.isError === true });
      await operation.finish(value, result.isError !== true);
      return value;
    }, async error => {
      await Promise.all(invocation.observations);
      throw invocation.failed ? invocation.failure : error;
    }).then(undefined, async error => {
      if (!(error instanceof BrowserHandoffRequired)) throw error;
      const result = await error.complete();
      // A step the person declined fails the call, also when the page action before it had run.
      context.reportMetadata?.({ resultIsError: !result.success });
      await operation.finish(result.message, result.success);
      return result.message;
    }).catch(async error => {
      if (error instanceof RuntimeSuspended) throw error;
      let failure: unknown = error;
      if (!operation.terminal) {
        operation.markUnknown((invocation.scoped?.signal ?? signal).aborted ? 'cancelled' : 'operation_failed');
        try { await operation.finish(undefined, false); }
        catch (deliveryError) { failure = new AggregateError([error, deliveryError], 'Browser terminal delivery failed', { cause: error }); }
      }
      options.notifyFailure(failure instanceof RuntimeCapabilityFailure ? failure
        : new RuntimeCapabilityFailure('Browser operation failed', { cause: failure }));
      throw failure;
    }).finally(() => { activeCancellations.delete(cancellation); pending.delete(completion); });
    pending.add(completion);
    const decisionPromise = Promise.race([
      completion.then(value => ({ state: 'terminal' as const, value }), error => ({ state: 'failed' as const, error })),
      operation.waiting.then(state => ({ state: 'waiting' as const, event: state })),
    ]);
    const outcome = completion;
    const reply = decisionPromise.then(decision => {
      if (decision.state === 'failed') throw decision.error;
      if (decision.state === 'terminal') return { phase: 'terminal', result: decision.value };
      // The call is answered while its action waits for a dialog of the page; the answer is no failure.
      context.reportMetadata?.({ resultIsError: false });
      return { phase: 'pending', waiting: decision.event,
        result: JSON.stringify({ pending: true, tabId: decision.event.receipt.target.tabId,
          dialog: decision.event.dialog,
          untrustedContentNotice: JS_DIALOG_UNTRUSTED_NOTICE,
          message: 'The original page action is waiting for a dialog. Read get_dialog and answer handle_dialog. Do not send the original action again.' }) };
    });
    return Object.freeze({ reply, outcome });
  }
  /**
   * The arguments as the tool takes them: each one checked and converted by the tool's own schema (a tab number
   * written as text becomes a number), and, for a call that will be recorded as an operation, the whole set
   * checked by the tool's own handler up to its first request to the browser. `invalid` is the refusal the model reads.
   */
  async function checkedArguments(name: string, input: Record<string, unknown>, external: boolean):
  Promise<{ input: Record<string, unknown> } | { invalid: string }> {
    const shortName = name.slice('abu-browser__'.length);
    const converted: Record<string, unknown> = { ...input };
    for (const [key, schema] of Object.entries(shapes.get(shortName) ?? {})) {
      const checked = schema.safeParse(input[key]);
      if (!checked.success) return { invalid: `Error: Invalid arguments for ${name}: ${key}: ${checked.error.issues[0].message}` };
      if (checked.data !== undefined) converted[key] = checked.data;
    }
    if (!external) return { input: converted };
    const check: ArgumentCheck = { checking: true };
    const result = await invocations.run(check, () => client.callTool({ name: shortName, arguments: converted,
      _meta: shortName === 'upload_file' ? { 'abu/approvedUploadFiles': CHECKED_UPLOAD } : {} }));
    const [block] = result.content as Array<{ type?: string; text?: string }>;
    if (result.isError === true && block?.text !== ARGUMENTS_ACCEPTED) {
      return { invalid: `Error: Invalid arguments for ${name}: ${block?.text ?? 'the tool refused them'}` };
    }
    return { input: converted };
  }
  async function execute(name: string, given: Record<string, unknown>, context?: ToolExecutionContext) {
    if (!context?.toolCallId) throw new Error('Browser tool needs its call identity');
    const external = classifyBrowserTool(name, given) !== 'read-only';
    // Arguments the tool does not take are refused before anything is authorized or recorded.
    const checked = await checkedArguments(name, given, external);
    if ('invalid' in checked) {
      context.reportMetadata?.({ resultIsError: true });
      return checked.invalid;
    }
    const { input } = checked;
    const argumentsDigest = externalInputDigest(given);
    // The page of an action that already took effect may be gone, and with it what the authorization reads.
    const finished = external
      ? await finishedOperation(options.daemon, { toolUseId: context.toolCallId, toolName: name, argumentsDigest }) : null;
    if (finished) {
      const { result, isError, userConfirmed } = finished;
      // A result recorded without a status has the one its text reads as, the same for every reader of the run.
      context.reportMetadata?.({ resultIsError: isError ?? (typeof result === 'string' && isToolResultError(result)),
        ...(userConfirmed ? { userConfirmed } : {}) });
      return result;
    }
    const call = await options.authorize(name, input, context, given);
    if (typeof call === 'string') return call;
    // The status the call states goes to the run, and is recorded with the operation's result for a resumed run.
    const stated: StatedResult = {};
    let told: boolean | undefined;
    const reporting: ToolExecutionContext = { ...context, reportMetadata(metadata) {
      if (metadata.resultIsError !== undefined) told = stated.isError = metadata.resultIsError;
      context.reportMetadata?.(metadata);
    } };
    const invoke = async (): Promise<ToolResult> => {
      const invocation = startInvocation(name, input, reporting, call);
      void Promise.allSettled([invocation.outcome]);
      return (await invocation.reply).result;
    };
    if (!external) return invoke();
    const frameId = name === 'abu-browser__execute_js' && typeof input.frameId === 'string' ? input.frameId : undefined;
    const site = (frameId ? call.browserAuthorization.expectedFrameOrigins?.[frameId] : undefined)
      ?? call.browserAuthorization.expectedOrigin ?? '';
    let suspended: RuntimeSuspended | undefined;
    const result = await runExternalOperation(options.daemon, { toolName: name, toolUseId: context.toolCallId, reportMetadata: context.reportMetadata,
      input: { site, argumentsDigest }, argumentsDigest }, () => invoke().then(undefined, error => {
      if (!(error instanceof RuntimeSuspended)) throw error;
      suspended = error;
      return 'Waiting for the person on the browser page.';
    }), stated);
    if (suspended) throw suspended;
    // A request the daemon denied has failed.
    if (stated.isError !== undefined && stated.isError !== told) context.reportMetadata?.({ resultIsError: stated.isError });
    return result;
  }
  const tools: ToolDefinition[] = listed.tools.map(tool => ({
    name: `abu-browser__${tool.name}`, description: tool.description ?? '',
    inputSchema: { ...tool.inputSchema, properties: tool.inputSchema.properties ?? {} } as ToolDefinition['inputSchema'],
    location: 'server', externalEffect: 'perCall',
    execute: (input, context) => execute(`abu-browser__${tool.name}`, input, context),
  }));
  return Object.freeze({ tools, owns: (name: string) => names.has(name), execute, startInvocation, async close(): Promise<void> {
    closing = true;
    for (const cancellation of activeCancellations) cancellation.abort(new Error('Browser is closed.'));
    await Promise.allSettled([...pending]);
    await client.close();
    await server.close();
  } });
}

export type NodeBrowserCatalog = Awaited<ReturnType<typeof createNodeBrowserCatalog>>;
