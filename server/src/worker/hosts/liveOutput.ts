import { randomUUID } from 'node:crypto';
import { OUTPUT_BYTES, OUTPUT_MESSAGE_BYTES, OUTPUT_SNAPSHOT_BYTES, liveFrame, type LiveFrame, type LiveOutput } from '@abu/protocol';
import type { Message } from '@/types';
import type { ExecutionStep } from '@/types/execution';
import { commandPurpose } from '@/utils/commandPurpose';
import type { PortFrame } from '../../../../sidecar/src/portFrameCoalescer';

type MessageFrame = Extract<LiveFrame, { m: 'message' }>;
type Edit = MessageFrame['a'][1]['content'];

function suffix(before: string, after: string): Edit {
  if (after.startsWith(before)) return { at: before.length, text: after.slice(before.length) };
  let at = 0;
  while (at < after.length && before[at] === after[at]) at++;
  return { at, text: after.slice(at) };
}

function delta(frame: LiveFrame, base?: MessageFrame): LiveFrame {
  if (frame.m !== 'message' || !base) return frame;
  const [id, message] = frame.a;
  const previous = base.a[1];
  return { ...frame, a: [id, { ...message,
    content: suffix(previous.content.text, message.content.text),
    thinking: message.thinking && suffix(previous.thinking?.text ?? '', message.thinking.text),
  }] };
}

function halves({ at, text }: Edit): [Edit, Edit] {
  let cut = Math.floor(text.length / 2);
  if (cut && /[\uD800-\uDBFF]/.test(text[cut - 1])) cut--;
  return [{ at, text: text.slice(0, cut) }, { at: at + cut, text: text.slice(cut) }];
}

// Split on the encoded size, including JSON escapes. Each piece edits the preceding piece.
function* pieces(frame: LiveFrame, limit: number): Generator<LiveFrame> {
  if (frame.m !== 'message' || Buffer.byteLength(JSON.stringify(frame)) <= limit) {
    yield frame;
    return;
  }
  const [id, message] = frame.a;
  const content = halves(message.content);
  const thinking = message.thinking && halves(message.thinking);
  for (const i of [0, 1]) {
    yield* pieces({ ...frame, a: [id, { ...message, content: content[i], thinking: thinking?.[i] }] }, limit);
  }
}

/** One process owns one attempt. Only nodeEventRedactor's output enters this projection. */
export class WorkerOutput {
  private readonly identity: Pick<LiveOutput, 'conversationId' | 'runId' | 'attemptId'>;
  private readonly send: (event: LiveOutput) => void;
  private readonly state = new Map<string, LiveFrame>();
  private readonly pending = new Map<string, LiveFrame>();
  private readonly bases = new Map<string, MessageFrame>();
  private readonly messages: string[] = [];
  private readonly stepOwners = new Map<string, string>();
  private readonly frameLimit: number;
  private watching = false;
  private number = 0;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(conversationId: string, runId: string, send: (event: LiveOutput) => void) {
    this.identity = { conversationId, runId, attemptId: randomUUID() };
    this.frameLimit = OUTPUT_BYTES - Buffer.byteLength(JSON.stringify({ ...this.identity, number: Number.MAX_SAFE_INTEGER, frames: [] })) - 1;
    this.send = send;
  }

  watch(watching: boolean): LiveOutput | null {
    if (watching) this.flush();
    else {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.pending.clear();
      this.bases.clear();
    }
    this.watching = watching;
    if (!watching) return null;
    const snapshot = { ...this.identity, number: this.number, frames: [...this.state.values()] };
    return Buffer.byteLength(JSON.stringify(snapshot)) <= OUTPUT_SNAPSHOT_BYTES ? snapshot : null;
  }

  private schedule(key: string, frame: LiveFrame) {
    if (!this.watching) return;
    this.pending.set(key, frame);
    this.timer ??= setTimeout(() => this.flush(), 100);
  }

  private record(key: string, value: unknown) {
    const parsed = liveFrame.safeParse(value);
    if (!parsed.success) return;
    let frame = parsed.data;
    const previous = this.state.get(key);
    if ((frame.m === 'step' && Buffer.byteLength(JSON.stringify(frame)) > this.frameLimit)
      || (frame.m === 'message' && Buffer.byteLength(frame.a[1].content.text) + Buffer.byteLength(frame.a[1].thinking?.text ?? '') > OUTPUT_MESSAGE_BYTES)) {
      if (previous?.m === 'deferred') return;
      frame = { p: 'chat', m: 'deferred', a: [this.identity.conversationId] };
    }
    if (this.watching && !this.pending.has(key) && previous?.m === 'message') this.bases.set(key, previous);
    this.state.set(key, frame);
    this.schedule(key, frame);
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    let batch: LiveFrame[] = [];
    let bytes = 0;
    for (const [key, update] of this.pending) {
      for (const frame of pieces(delta(update, this.bases.get(key)), this.frameLimit)) {
        const size = Buffer.byteLength(JSON.stringify(frame)) + 1;
        if (bytes + size > this.frameLimit + 1) {
          this.send({ ...this.identity, number: ++this.number, frames: batch });
          batch = [];
          bytes = 0;
        }
        batch.push(frame);
        bytes += size;
      }
    }
    this.pending.clear();
    this.bases.clear();
    if (batch.length) this.send({ ...this.identity, number: ++this.number, frames: batch });
  }

  apply(frames: readonly PortFrame[]) {
    const { conversationId: cid, runId } = this.identity;
    for (const { p, m, a } of frames) {
      if (p === 'exec' && a[0] === runId) {
        if (m === 'addStep') {
          const { id, toolCallId, type, label, detail, toolName, toolInput, status, source, startTime } = a[1] as ExecutionStep;
          const messageId = this.messages.at(-1);
          if (messageId) this.stepOwners.set('step:' + id, messageId);
          this.record('step:' + id, { p, m: 'step', a: [cid, runId, {
            id, messageId, toolCallId, type, label, detail, toolName, status, source, startTime,
            purpose: commandPurpose(toolInput), ...(toolInput?.background === true && { background: true }),
          }] });
        } else if (m === 'setStepResult' || m === 'setStepError') {
          const key = 'step:' + a[1];
          const step = this.state.get(key);
          if (step?.m === 'step') this.record(key, { p, m: 'step', a: [cid, runId,
            { ...step.a[2], status: m === 'setStepError' ? 'error' : 'completed' }] });
        }
      }
      if (p !== 'chat' || a[0] !== cid) continue;
      if (m === 'setRetryInfo') {
        this.record('retry', { p, m, a: [cid, a[1]] });
        continue;
      }
      if (m === 'setAgentStatus') {
        if (a[1] !== 'rate-limited') {
          this.state.delete('retry');
          this.pending.delete('retry');
        }
        this.record('status', { p, m, a: [cid, a[1]] });
        continue;
      }
      if (m === 'addMessage') {
        const message = a[1] as Message;
        if (message.role !== 'assistant') continue;
        this.messages.push(message.id);
        const { id, timestamp, content, thinking, thinkingDuration } = message;
        this.record('message:' + id, { p, m: 'message', a: [cid, {
          id, loopId: runId, timestamp, content: { at: 0, text: content },
          thinking: thinking === undefined ? undefined : { at: 0, text: thinking }, thinkingDuration, isStreaming: !!message.isStreaming,
        }] });
        continue;
      }
      if (m === 'deleteMessagesFrom') {
        const id = a[1] as string;
        const index = this.messages.indexOf(id);
        if (index >= 0) {
          const removed = new Set(this.messages.splice(index));
          const keys = [...removed].map(item => 'message:' + item);
          for (const [key, owner] of this.stepOwners) if (removed.has(owner)) keys.push(key);
          for (const key of keys) {
            this.stepOwners.delete(key);
            this.state.delete(key);
            this.pending.delete(key);
            this.bases.delete(key);
          }
        }
        this.schedule('delete:' + id, { p, m, a: [cid, id] });
        continue;
      }
      if (!['finishStreaming', 'setMessageStreamingFlag', 'appendText', 'setLastMessageContent', 'appendThinking', 'setThinkingDuration'].includes(m)) continue;
      const key = 'message:' + ((m === 'finishStreaming' || m === 'setMessageStreamingFlag' ? a[1] : a[2]) ?? this.messages.at(-1));
      const previous = this.state.get(key);
      if (previous?.m !== 'message') continue;
      const message = { ...previous.a[1] };
      switch (m) {
        case 'appendText': message.content = { at: 0, text: message.content.text + a[1] }; break;
        case 'setLastMessageContent': message.content = { at: 0, text: a[1] as string }; break;
        case 'appendThinking': message.thinking = { at: 0, text: a[1] as string }; break;
        case 'setThinkingDuration': message.thinkingDuration = a[1] as number; break;
        case 'setMessageStreamingFlag': message.isStreaming = a[2] as boolean; break;
        case 'finishStreaming': message.isStreaming = false; break;
      }
      this.record(key, { p, m: 'message', a: [cid, message] });
      if (m === 'finishStreaming') this.state.delete(key);
    }
  }
}
