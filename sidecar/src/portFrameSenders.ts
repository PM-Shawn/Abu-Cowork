/**
 * Sidecar-side frame-sender port implementations — P1-3b-2 item 2. Each
 * factory implements the FULL corresponding in-process port interface
 * (`ChatDelta` / `ExecutionPort` / `ScratchpadPort` from `src/core/agent/
 * ports/*`) by pushing wire frames `{ p, m, a }` instead of touching a
 * Zustand store directly — the sidecar-run agent loop (3b-3) constructs one
 * of each per run and injects them the same way `subagentHost.ts` injects
 * per-run ports today.
 *
 * Transport-agnostic by construction: `push` is an injected callback (a
 * `PortFrame => void`, matching `portFrameCoalescer.ts`'s `push()`), never
 * a direct RPC call — tests exercise these factories with a plain
 * array-collecting `push` and no live pipe. 3b-3 wires `push` to a
 * `createPortFrameCoalescer(...).push`.
 *
 * DORMANT this batch: nothing in the sidecar's real dispatch path
 * constructs these yet (3b-3's per-run host is the first caller).
 *
 * Type-only imports from `@/core/agent/ports/*`/`@/types/*` — erased at
 * build time, so this file carries zero runtime dependency on the real
 * Zustand-store-backed implementations (same discipline as
 * `subagentHost.ts`'s existing `SettingsReader`/`ToolInvoker`/`CapsPort`/
 * `WorkspaceReader` type-only imports).
 */
import type { ChatDelta } from '@/core/agent/ports/chatDelta';
import type { ExecutionPort } from '@/core/agent/ports/executionPort';
import type { ScratchpadPort } from '@/core/agent/ports/scratchpadPort';
import type { ScratchpadEntry } from '@/stores/scratchpadStore';
import type { TaskExecution, ExecutionStep, DetailBlock } from '@/types/execution';
import type { TokenUsage, ToolResult, ToolResultContent } from '@/types';
import { redactInlineMediaPayloads } from '@/core/security/redaction';
import {
  prepareSidecarValueForWire,
  collapseInlineMediaForWire,
  prepareToolResultForSidecarWire,
  redactAbsoluteMediaPaths,
  redactSidecarValueForWireFailure,
  sidecarValueNeedsMediaEncoding,
} from '@/core/subagent/delegatedUserTurnMaterializer';
import {
  TOOL_MEDIA_TRANSPORT_ERROR,
  markToolCallMediaTransportFailure,
} from '@/core/subagent/mediaTransportFailure';
import type { PortFrame } from './portFrameCoalescer';

type Push = (frame: PortFrame) => void;

export type FrameChatDelta = ChatDelta & {
  /** Push any non-chat port frame through the same media-ordering barrier. */
  pushTransportFrame: (frame: PortFrame) => void;
  /**
   * Push a frame of any port whose args may carry inline media (a `session`
   * checkpoint holds whole messages, tool images included) through the same
   * media-encoding path as `setMessageToolCalls`: inline base64 becomes a
   * delegated ref the shell restores, so the shell's raw-media guard never
   * has to scrub the frame and the ledger keeps the image.
   */
  pushPreparedTransportFrame: (frame: PortFrame, conversationId: string | undefined) => void;
  /** Queue an arbitrary sidecar→shell transport task behind pending media frames. */
  pushTransportTask: (task: () => void | Promise<void>) => void;
  /** Wait until every queued sidecar→shell transport frame has been pushed in order. */
  drain: () => Promise<void>;
  /** Alias for drain; named for terminal/final-flush call sites. */
  flush: () => Promise<void>;
};

// ── ChatDelta ────────────────────────────────────────────────────────────

function cloneWireValue<T>(value: T): T {
  if (typeof globalThis.structuredClone === 'function') {
    return globalThis.structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

function sanitizeToolTransportText(value: string): string {
  return redactAbsoluteMediaPaths(value);
}

function sanitizeInlineToolPayloads(value: string): string {
  return redactInlineMediaPayloads(value);
}

/**
 * Must never be narrower than the RECEIVER's guard
 * (`sidecarValueHasOpaqueMediaRefs`): anything that guard rejects has to
 * take the media-preparation path here instead of the fast path.
 * `sidecarValueNeedsMediaEncoding` is that guard's own pair of predicates
 * (`hasRawMediaBase64Source` — image AND document — plus
 * `hasRawDetailImageDataBase64`) applied over the whole value, so it catches
 * document blocks and nested `imageData` that a flat `type === 'image'`
 * check missed. Pinned by portFrameSenders.contract.test.ts.
 */
function toolResultHasInlineMedia(resultContent: ToolResultContent[] | undefined): boolean {
  return sidecarValueNeedsMediaEncoding(resultContent);
}

function sanitizeToolResultInlinePayloads(
  resultContent: ToolResultContent[] | undefined,
): ToolResultContent[] | undefined {
  return resultContent?.map((block) => (
    block.type === 'text'
      ? { ...block, text: sanitizeInlineToolPayloads(block.text) }
      : block
  ));
}

function failClosedPreparedChatArgs(method: string, args: unknown[]): unknown[] {
  const safeArgs = redactSidecarValueForWireFailure(args);
  if (method === 'appendMessageToolCall' && safeArgs.length >= 3) {
    return [safeArgs[0], safeArgs[1], markToolCallMediaTransportFailure(safeArgs[2])];
  }
  if (method === 'appendToolCallContext' && safeArgs.length >= 3) {
    return [safeArgs[0], safeArgs[1], markToolCallMediaTransportFailure(safeArgs[2])];
  }
  if (method === 'setMessageToolCalls' && Array.isArray(safeArgs[2])) {
    return [safeArgs[0], safeArgs[1], safeArgs[2].map((call) => markToolCallMediaTransportFailure(call))];
  }
  return safeArgs;
}

/**
 * `onLocalApply`, if given, is invoked SYNCHRONOUSLY BEFORE the frame is
 * pushed — a seam for 3b-3's conversation run-mirror (design doc §3's
 * "conversationReader" row: "sidecar chatDelta 发帧前同步 apply 到本地镜像") to
 * write-through into its own local conversation snapshot. This batch does
 * NOT build that mirror — `onLocalApply` is just a callback hook here.
 *
 * All 28 `ChatDelta` methods are `void` (verified by reading chatDelta.ts —
 * none return a value the loop consumes), so every one is safely
 * fire-and-forget: push the frame, return undefined. No method needed a
 * "return value consumed by the loop" branch — see P1-3B-2-REPORT.md's
 * inventory for the full 28-method check.
 */
export function createFrameChatDelta(push: Push, onLocalApply?: (m: string, a: unknown[]) => void): FrameChatDelta {
  let transportTail: Promise<void> = Promise.resolve();
  let transportBusy = false;

  function enqueueTransport(task: () => void | Promise<void>): void {
    transportBusy = true;
    const current = transportTail.then(async () => {
      await task();
    });
    transportTail = current.catch(() => undefined);
    const capturedTail = transportTail;
    void capturedTail.finally(() => {
      if (transportTail === capturedTail) {
        transportBusy = false;
      }
    });
  }

  /**
   * A frame pushed straight through is serialized on the spot, so its args
   * are the caller's snapshot. A frame that has to wait behind an in-flight
   * media transport is different: `send()` and `pushTransportFrame` hand
   * over the LIVE objects the run mirror keeps (a message just added, the
   * checkpointed message of a `session` frame), and the mirror keeps
   * mutating those objects while the frame waits (`appendText` writes the
   * streamed tokens into the same message the pending `addMessage` frame
   * points at). The deferred frame therefore carries a clone taken at push
   * time, so what crosses the wire is what the caller sent, in the same
   * order the shell replays it.
   */
  function pushWireFrame(frame: PortFrame): void {
    if (!transportBusy) {
      push(frame);
      return;
    }
    const snapshot: PortFrame = { ...frame, a: cloneWireValue(frame.a) };
    enqueueTransport(() => push(snapshot));
  }

  function send(m: string, a: unknown[]): void {
    onLocalApply?.(m, a);
    pushWireFrame({ p: 'chat', m, a });
  }

  /**
   * `wireArgs` is already the caller's own copy (cloned before any local
   * apply), so the media preparation below can read it after the mirror has
   * moved on.
   */
  function pushPreparedWireFrame(p: PortFrame['p'], m: string, wireArgs: unknown[], conversationId: string | undefined): void {
    if (!sidecarValueNeedsMediaEncoding(wireArgs)) {
      // No media to encode: the frame goes out verbatim. Path redaction is a
      // media-transport measure (see prepareSidecarValueForWire) and a
      // fail-closed fallback — applying it here rewrote every absolute path
      // and every `/word` in tool inputs, results and execution-step labels
      // to `[REDACTED:path]` in the persisted transcript (file cards then
      // showed "文件已不可访问" for files that exist).
      pushWireFrame({ p, m, a: collapseInlineMediaForWire(wireArgs) });
      return;
    }
    enqueueTransport(async () => {
      try {
        push({
          p,
          m,
          a: await prepareSidecarValueForWire(conversationId, wireArgs),
        });
      } catch {
        push({
          p,
          m,
          a: p === 'chat' ? failClosedPreparedChatArgs(m, wireArgs) : redactSidecarValueForWireFailure(wireArgs),
        });
      }
    });
  }

  function sendPrepared(m: string, a: unknown[], conversationId: string | undefined): void {
    const wireArgs = cloneWireValue(a);
    onLocalApply?.(m, a);
    pushPreparedWireFrame('chat', m, wireArgs, conversationId);
  }

  function pushPreparedTransportFrame(frame: PortFrame, conversationId: string | undefined): void {
    pushPreparedWireFrame(frame.p, frame.m, cloneWireValue(frame.a), conversationId);
  }

  function sendUpdateToolCall(
    convId: string,
    messageId: string,
    toolCallId: string,
    result: string,
    resultContent: ToolResultContent[] | undefined,
    isError?: boolean,
    hideScreenshot?: boolean,
    metadata?: unknown,
  ): void {
    const localArgs = [
      convId,
      messageId,
      toolCallId,
      result,
      resultContent,
      isError,
      hideScreenshot,
      metadata,
    ];
    const wireResultContent = cloneWireValue(resultContent);
    const wireMetadata = cloneWireValue(metadata);
    onLocalApply?.('updateToolCall', localArgs);

    if (!toolResultHasInlineMedia(wireResultContent)) {
      pushWireFrame({
        p: 'chat',
        m: 'updateToolCall',
        a: [
          convId,
          messageId,
          toolCallId,
          sanitizeInlineToolPayloads(result),
          sanitizeToolResultInlinePayloads(wireResultContent),
          isError,
          hideScreenshot,
          wireMetadata,
        ],
      });
      return;
    }

    enqueueTransport(async () => {
      let preparedContent: ToolResultContent[] | undefined;
      let failed: boolean;
      try {
        const prepared = await prepareToolResultForSidecarWire(convId, wireResultContent as ToolResult);
        preparedContent = Array.isArray(prepared) ? prepared : undefined;
        // Preparation only encodes the shapes it knows; anything raw that
        // survives it is exactly what the receiver's guard rejects. Fail
        // closed with the transport error rather than push it.
        failed = sidecarValueNeedsMediaEncoding(preparedContent);
      } catch {
        failed = true;
      }
      push({
        p: 'chat',
        m: 'updateToolCall',
        a: failed
          ? [
              convId,
              messageId,
              toolCallId,
              TOOL_MEDIA_TRANSPORT_ERROR,
              undefined,
              true,
              hideScreenshot,
              wireMetadata,
            ]
          : [
              convId,
              messageId,
              toolCallId,
              sanitizeToolTransportText(result),
              preparedContent,
              isError,
              hideScreenshot,
              wireMetadata,
            ],
      });
    });
  }

  async function drain(): Promise<void> {
    while (true) {
      const pending = transportTail;
      await pending;
      if (transportTail === pending) return;
    }
  }

  return {
    appendText: (convId, token, msgId) => send('appendText', [convId, token, msgId]),
    setLastMessageContent: (convId, content, msgId) => send('setLastMessageContent', [convId, content, msgId]),
    appendThinking: (convId, thinking, msgId) => send('appendThinking', [convId, thinking, msgId]),
    setThinkingDuration: (convId, duration, msgId) => send('setThinkingDuration', [convId, duration, msgId]),
    setThinkingSignature: (convId, signature, msgId) => send('setThinkingSignature', [convId, signature, msgId]),
    appendRedactedThinking: (convId, data, msgId) => send('appendRedactedThinking', [convId, data, msgId]),
    flushTokens: (convId, msgId) => send('flushTokens', [convId, msgId]),
    finishStreaming: (convId, msgId) => send('finishStreaming', [convId, msgId]),
    cancelStreaming: (convId) => send('cancelStreaming', [convId]),
    deactivateSkills: (convId) => send('deactivateSkills', [convId]),
    setMessageStreamingFlag: (convId, messageId, streaming) =>
      send('setMessageStreamingFlag', [convId, messageId, streaming]),
    setMessageToolCalls: (convId, messageId, toolCalls) =>
      sendPrepared('setMessageToolCalls', [convId, messageId, toolCalls], convId),
    addMessage: (convId, message) => send('addMessage', [convId, message]),
    deleteMessagesFrom: (convId, messageId) => send('deleteMessagesFrom', [convId, messageId]),
    updateToolCall: (convId, messageId, toolCallId, result, resultContent, isError, hideScreenshot, metadata) =>
      sendUpdateToolCall(convId, messageId, toolCallId, result, resultContent, isError, hideScreenshot, metadata),
    checkpointToolCallMetadata: (convId, messageId, toolCallId, metadata) =>
      send('checkpointToolCallMetadata', [convId, messageId, toolCallId, metadata]),
    appendToolCallContext: (convId, loopId, context) =>
      sendPrepared('appendToolCallContext', [convId, loopId, context], convId),
    appendMessageToolCall: (convId, loopId, toolCall) =>
      sendPrepared('appendMessageToolCall', [convId, loopId, toolCall], convId),
    updateMessageUsage: (convId, usage, msgId) => send('updateMessageUsage', [convId, usage, msgId]),
    setExecutionStepsSnapshot: (convId, loopId, steps) =>
      sendPrepared('setExecutionStepsSnapshot', [convId, loopId, steps], convId),
    setPlannedStepsSnapshot: (convId, loopId, steps) => send('setPlannedStepsSnapshot', [convId, loopId, steps]),
    setConversationStatus: (convId, status) => send('setConversationStatus', [convId, status]),
    setAgentStatus: (convId, status, tool, agentName) => send('setAgentStatus', [convId, status, tool, agentName]),
    setCurrentUsage: (usage) => send('setCurrentUsage', [usage]),
    setRetryInfo: (convId, info) => send('setRetryInfo', [convId, info]),
    setContextUsage: (convId, usage) => send('setContextUsage', [convId, usage]),
    setIsCompressing: (...args) => send('setIsCompressing', args),
    setConversationModel: (convId, model) => send('setConversationModel', [convId, model]),
    setPendingProposalSignal: (convId, signal) => send('setPendingProposalSignal', [convId, signal]),
    removeActiveAgent: (convId, agentName) => send('removeActiveAgent', [convId, agentName]),
    pushTransportFrame: pushWireFrame,
    pushPreparedTransportFrame,
    pushTransportTask: enqueueTransport,
    drain,
    flush: drain,
  };
}

// ── ExecutionPort ────────────────────────────────────────────────────────

/**
 * Per-run LOCAL in-memory execution mirror — the sidecar is the only writer
 * during a run (design doc §3's "conversationReader" row's "write-through-
 * mirror" idea, applied here to executions instead of the conversation),
 * so reads (`getExecutionByLoopId`/`getExecutionByConversationId` — the
 * only two read methods the loop path actually calls, per the grep
 * inventory in P1-3B-2-REPORT.md: `agentLoop.ts:200`,
 * `plannedStepsPrompt.ts:29`) can be served locally without a round trip,
 * while every write ALSO pushes a frame so the shell's real
 * `taskExecutionStore` stays byte-identical by the time the run ends.
 *
 * Id convention: `createExecution`'s returned `TaskExecution.id` is set to
 * `loopId` itself (NOT a freshly generated random id) — `loopId` is already
 * unique per run (minted once, shell-side, at dispatch), so there is no
 * separate id-generation/translation step needed to keep this local mirror
 * and the shell's real store in agreement: the shell-side applier
 * (`frameApplier.ts`) re-derives `id === loopId` from the SAME two frame
 * args (`conversationId`, `loopId`) rather than requiring a third `id` arg
 * over the wire. See `taskExecutionStore.ts`'s `createExecutionWithId` doc
 * comment for the shell-side half of this contract.
 *
 * Every write method below mirrors the real `taskExecutionStore.ts`
 * action's guard behavior exactly (silently no-ops on an unknown id,
 * mirrors status/endTime/duration bookkeeping) — this is NOT a shortcut
 * implementation, it is byte-for-byte behavior parity so the local reads a
 * loop performs mid-run see the same shape the real store will end up with.
 *
 * KNOWN GAP (escalated, not silently papered over — see
 * P1-3B-2-REPORT.md): `TaskExecution.plannedSteps` is mutated SHELL-SIDE
 * directly on the real store by `memoryTools.ts`'s `report_plan` tool
 * (`useTaskExecutionStore.getState().setPlannedSteps(...)`), bypassing
 * `ExecutionPort` entirely — `setPlannedSteps`/`markPlanParsed` are not
 * part of the `ExecutionPort` interface at all (see executionPort.ts's
 * "Scope note": deliberately not added, "NOT used by either agentLoop.ts
 * or eventRouter.ts"... except `plannedStepsPrompt.ts` DOES read
 * `exec.plannedSteps` via `getExecutionByConversationId`). Since all tool
 * execution (including `report_plan`) stays shell-side in 3b (design doc
 * §2 雷3), this local mirror has NO way to observe that write via frames —
 * `plannedSteps` on every locally-mirrored execution stays `[]` for the
 * lifetime of this batch's machinery. This is a real design gap for 3b-3,
 * not something fixable inside this transport-agnostic factory — flagged
 * per the card's "STOP and record" instruction rather than invented around.
 */
export function createFrameExecutionPort(
  push: Push,
  enqueueTransport?: (task: () => void | Promise<void>) => void,
): ExecutionPort {
  const executions = new Map<string, TaskExecution>(); // keyed by id === loopId

  function findStep(exec: TaskExecution, stepId: string): ExecutionStep | undefined {
    return exec.steps.find((s) => s.id === stepId);
  }

  function pushExecTask(task: () => void | Promise<void>): void {
    if (enqueueTransport) {
      enqueueTransport(task);
      return;
    }
    void task();
  }

  function pushExecFrameForConversation(conversationId: string | undefined, method: string, args: unknown[]): void {
    const wireArgs = cloneWireValue(args);
    if (!sidecarValueNeedsMediaEncoding(wireArgs)) {
      // Verbatim for media-free frames — same reasoning as sendPrepared.
      const frame = { p: 'exec' as const, m: method, a: collapseInlineMediaForWire(wireArgs) };
      pushExecTask(() => push(frame));
      return;
    }
    const task = async () => {
      try {
        push({
          p: 'exec',
          m: method,
          a: await prepareSidecarValueForWire(conversationId, wireArgs),
        });
      } catch {
        push({
          p: 'exec',
          m: method,
          a: redactSidecarValueForWireFailure(wireArgs),
        });
      }
    };
    pushExecTask(task);
  }

  function pushExecFrame(execId: string, method: string, args: unknown[]): void {
    pushExecFrameForConversation(executions.get(execId)?.conversationId, method, args);
  }

  return {
    createExecution: (conversationId, loopId) => {
      const execution: TaskExecution = {
        id: loopId,
        conversationId,
        loopId,
        status: 'running',
        startTime: Date.now(),
        plannedSteps: [],
        planParsed: false,
        steps: [],
      };
      executions.set(loopId, execution);
      pushExecFrameForConversation(conversationId, 'createExecution', [conversationId, loopId]);
      return execution;
    },

    cancelExecution: (execId, reason) => {
      const exec = executions.get(execId);
      if (exec) {
        exec.status = reason ?? 'cancelled';
        exec.endTime = Date.now();
      }
      pushExecFrame(execId, 'cancelExecution', reason ? [execId, reason] : [execId]);
    },

    getExecutionByLoopId: (loopId) => executions.get(loopId),

    getExecutionByConversationId: (conversationId) => {
      let best: TaskExecution | undefined;
      for (const exec of executions.values()) {
        if (exec.conversationId !== conversationId) continue;
        if (!best || exec.startTime >= best.startTime) best = exec;
      }
      return best;
    },

    evictExecution: (execId) => {
      const exec = executions.get(execId);
      // Mirrors taskExecutionStore's own guard: only non-running executions evict.
      if (exec && exec.status !== 'running') {
        executions.delete(execId);
      }
      pushExecFrame(execId, 'evictExecution', [execId]);
    },

    completeExecution: (execId) => {
      const exec = executions.get(execId);
      if (exec) {
        exec.status = 'completed';
        exec.endTime = Date.now();
        // plannedSteps status flip is a no-op here — see the KNOWN GAP doc
        // comment above (plannedSteps never populates on this local mirror).
      }
      pushExecFrame(execId, 'completeExecution', [execId]);
    },

    errorExecution: (execId, error) => {
      const exec = executions.get(execId);
      if (exec) {
        exec.status = 'error';
        exec.endTime = Date.now();
      }
      pushExecFrame(execId, 'errorExecution', [execId, error]);
    },

    addStep: (execId, step) => {
      const exec = executions.get(execId);
      if (exec) exec.steps.push(step);
      pushExecFrame(execId, 'addStep', [execId, step]);
    },

    setStepResult: (execId, stepId, result) => {
      const exec = executions.get(execId);
      const step = exec ? findStep(exec, stepId) : undefined;
      if (step) {
        step.toolResult = result;
        step.status = 'completed';
        step.endTime = Date.now();
        if (step.startTime) step.duration = (step.endTime - step.startTime) / 1000;
      }
      pushExecFrame(execId, 'setStepResult', [execId, stepId, result]);
    },

    setStepError: (execId, stepId, error) => {
      const exec = executions.get(execId);
      const step = exec ? findStep(exec, stepId) : undefined;
      if (step) {
        step.errorMessage = error;
        step.status = 'error';
        step.endTime = Date.now();
        if (step.startTime) step.duration = (step.endTime - step.startTime) / 1000;
      }
      pushExecFrame(execId, 'setStepError', [execId, stepId, error]);
    },

    addChildStep: (execId, parentStepId, childStep) => {
      const exec = executions.get(execId);
      const parent = exec ? findStep(exec, parentStepId) : undefined;
      if (parent) {
        if (!parent.childSteps) parent.childSteps = [];
        parent.childSteps.push(childStep);
      }
      pushExecFrame(execId, 'addChildStep', [execId, parentStepId, childStep]);
    },

    updateChildStep: (execId, parentStepId, childStepId, result, error, detailBlocks) => {
      const exec = executions.get(execId);
      const parent = exec ? findStep(exec, parentStepId) : undefined;
      const child = parent?.childSteps?.find((s) => s.id === childStepId);
      if (child) {
        child.toolResult = result;
        child.status = error ? 'error' : 'completed';
        if (error) child.errorMessage = result;
        child.endTime = Date.now();
        if (child.startTime) child.duration = (child.endTime - child.startTime) / 1000;
        if (detailBlocks?.length) {
          for (const block of detailBlocks) {
            const existingIndex = child.detailBlocks.findIndex((candidate) => candidate.id === block.id);
            if (existingIndex >= 0) child.detailBlocks[existingIndex] = block;
            else child.detailBlocks.push(block);
          }
        }
      }
      pushExecFrame(execId, 'updateChildStep', [execId, parentStepId, childStepId, result, error, detailBlocks]);
    },

    addDetailBlock: (execId, stepId, block: DetailBlock) => {
      const exec = executions.get(execId);
      const step = exec ? findStep(exec, stepId) : undefined;
      if (step) {
        const existingIndex = step.detailBlocks.findIndex((candidate) => candidate.id === block.id);
        if (existingIndex >= 0) step.detailBlocks[existingIndex] = block;
        else step.detailBlocks.push(block);
      }
      pushExecFrame(execId, 'addDetailBlock', [execId, stepId, block]);
    },

    releaseDetailBlockImage: (execId, stepId, blockId) => {
      const exec = executions.get(execId);
      const step = exec?.steps.find((candidate) => candidate.id === stepId)
        ?? exec?.steps.flatMap((candidate) => candidate.childSteps ?? [])
          .find((candidate) => candidate.id === stepId);
      const block = step?.detailBlocks.find((candidate) => candidate.id === blockId);
      if (block) delete block.imageData;
      pushExecFrame(execId, 'releaseDetailBlockImage', [execId, stepId, blockId]);
    },

    appendThinking: (execId, content) => {
      const exec = executions.get(execId);
      if (exec) exec.thinking = (exec.thinking || '') + content;
      pushExecFrame(execId, 'appendThinking', [execId, content]);
    },

    setThinkingDuration: (execId, duration) => {
      const exec = executions.get(execId);
      if (exec) exec.thinkingDuration = duration;
      pushExecFrame(execId, 'setThinkingDuration', [execId, duration]);
    },

    setUsage: (execId, usage: TokenUsage) => {
      const exec = executions.get(execId);
      if (exec) exec.usage = usage;
      pushExecFrame(execId, 'setUsage', [execId, usage]);
    },
  };
}

// ── ScratchpadPort ───────────────────────────────────────────────────────

/** Same local-id-generation pattern as scratchpadStore.ts's own `generateId()` — kept independent (not imported) for the same "src/ never depended on by sidecar/ at the type level, sidecar/ never runtime-imports src/ stores" reason `frameApplier.ts` documents for the reverse direction. */
function generateScratchpadId(): string {
  return Date.now().toString(36) + Math.random().toString(36).substring(2, 8);
}

/**
 * `addEntry` must return the new entry's `string` id SYNCHRONOUSLY (loop
 * code may use it immediately) — so the id is generated HERE, sidecar-side,
 * and threaded as the frame's first arg so the shell's id-preserving apply
 * (`ports/scratchpadPort.ts`'s `applyScratchpadEntryWithId`, via
 * `frameApplier.ts`) uses the SAME id rather than minting its own. See
 * `scratchpadStore.ts`'s `addEntryWithId` doc comment for the shell-side
 * half of this contract.
 */
export function createFrameScratchpadPort(push: Push): ScratchpadPort {
  return {
    addEntry: (entry: Omit<ScratchpadEntry, 'id' | 'timestamp' | 'isViewed'>) => {
      const id = generateScratchpadId();
      push({ p: 'scratchpad', m: 'addEntry', a: [id, entry] });
      return id;
    },
  };
}
