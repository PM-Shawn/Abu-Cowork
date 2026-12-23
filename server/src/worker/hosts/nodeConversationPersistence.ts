import type { Conversation, Message } from '@/types';
import type { ConversationWriter } from '@/core/session/conversationWriter';
import type { AgentRunTerminal } from '@/core/agent/agentRunTerminal';
import type { PortFrame } from '../../../../sidecar/src/portFrameCoalescer';
import { createConversationRunMirror } from '../../../../sidecar/src/conversationRunMirror';
import { keepExistingChildSteps } from '@/core/session/messageLifecycle';

/**
 * The receiver owns a separate projection; the runner never mutates these objects.
 * The daemon keeps the conversation list, so a worker writes the ledger only.
 */
export function createNodeConversationPersistence(seed: Conversation, writer: ConversationWriter, sanitize: <T>(value: T) => T) {
  const conversation = sanitize(seed);
  const mirror = createConversationRunMirror(conversation.id, { conversation });

  async function checkpoint(): Promise<void> {
    await writer.checkpointMessages(conversation.id, sanitize(conversation.messages));
  }

  return {
    conversation,
    checkpoint,
    async apply(frames: readonly PortFrame[]): Promise<void> {
      for (const frame of frames) {
        if (frame.p === 'chat') {
          if (frame.m !== 'setCurrentUsage' && frame.a[0] !== undefined && frame.a[0] !== conversation.id) {
            throw new Error('Conversation frame belongs to another execution');
          }
          mirror.applyChatDeltaWrite(frame.m, structuredClone(frame.a));
          if (frame.m === 'addMessage') {
            const message = conversation.messages[conversation.messages.length - 1];
            if (message.role === 'user') message.runState = 'running';
            await writer.appendMessage(conversation.id, sanitize(message));
          } else if (['finishStreaming', 'cancelStreaming', 'deleteMessagesFrom', 'setExecutionStepsSnapshot', 'setPlannedStepsSnapshot'].includes(frame.m)) {
            await checkpoint();
          } else if (['updateToolCall', 'checkpointToolCallMetadata'].includes(frame.m)) {
            const message = conversation.messages.find(item => item.id === frame.a[1]);
            if (message) await writer.snapshotMessageRevision(conversation.id, sanitize(message));
          }
        } else if (frame.p === 'session') {
          const [id, raw] = frame.a as [string, Message];
          if (id !== conversation.id) throw new Error('Session frame belongs to another execution');
          const index = conversation.messages.findIndex(message => message.id === raw.id);
          if (index < 0) throw new Error('Session revision refers to an unknown message');
          const previous = conversation.messages[index];
          const message = structuredClone(raw);
          message.fileCards ??= previous.fileCards;
          message.plannedSteps ??= previous.plannedSteps;
          message.executionSteps = message.executionSteps?.length
            ? keepExistingChildSteps(previous.executionSteps, message.executionSteps)
            : previous.executionSteps;
          if (previous.streamEnded) message.streamEnded = true;
          conversation.messages[index] = message;
          if (frame.m === 'snapshotMessageRevision') await writer.snapshotMessageRevision(id, sanitize(message));
          else if (frame.m === 'replaceMessageById') await checkpoint();
          else throw new Error(`Unknown session persistence method: ${frame.m}`);
        } else if (frame.p !== 'exec' && frame.p !== 'scratchpad') {
          throw new Error(`Unknown runtime frame port: ${frame.p}`);
        }
      }
    },
    async terminal(terminal: AgentRunTerminal): Promise<void> {
      const userMessage = conversation.messages.findLast(message => message.role === 'user' && message.loopId === terminal.runId);
      if (userMessage) {
        userMessage.runState = terminal.state;
        userMessage.runEndedAt = Date.now();
        if (terminal.failure) userMessage.runError = terminal.failure.message;
        if (terminal.failure?.upstream) userMessage.runErrorDetails = terminal.failure.upstream;
      }
      conversation.status = terminal.state === 'failed' ? 'error' : 'idle';
      conversation.updatedAt = Date.now();
      await checkpoint();
      await writer.flushStreamSnapshots();
      await writer.flushWrites();
    },
  };
}
