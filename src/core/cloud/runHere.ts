/**
 * Runs the message of a new cloud task on this computer. The message stays where it is in its
 * conversation and becomes the request of a local run. From the moment it names that run it has
 * started here, and nothing starts it a second time.
 */
import { rebuildImageAttachments } from '@/components/chat/imageAttachmentRebuild';
import { runAgentLoopDispatched } from '@/core/agent/agentLoopRunner';
import { createGoalFromCommand } from '@/core/goal/goalCommand';
import { useChatStore, waitForConversationPersistence } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';
import type { Message } from '@/types';
import type { ImageEditRequest } from '@/types/media';
import { fileReferenceForPath } from '@/utils/fileReference';
import { invokeCloud } from './bridge';
import type { LocalOffer, LocalTask } from './operations';
import { showHeldInputs } from './opRunner';

/** The revokes whose answer the person waits for in this window, to run the message here. */
const waiting = new Set<string>();

export const waitsToRunHere = (opId: string): boolean => waiting.has(opId);
export const waitToRunHere = (opId: string): void => { waiting.add(opId); };
export const endWaitToRunHere = (opId: string): void => { waiting.delete(opId); };

export function wordsOf({ content }: Pick<Message, 'content'>): string {
  return typeof content === 'string' ? content
    : content.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('\n');
}

/** The message in its conversation, read from disk when it is not open; put back when the application closed before it was saved. */
export async function messageOfTask(messageId: string, task: LocalTask): Promise<Message | undefined> {
  const { conversationId } = task;
  await useChatStore.getState().loadConversation(conversationId);
  const find = () => useChatStore.getState().conversations[conversationId]?.messages.find(({ id }) => id === messageId);
  if (!useChatStore.getState().conversations[conversationId] || find()) return find();
  useChatStore.getState().addMessage(conversationId, {
    id: messageId, role: 'user', content: task.content as unknown as Message['content'], timestamp: task.timestamp,
    ...(task.imageEdit && { imageEditRequest: task.imageEdit as unknown as ImageEditRequest }),
  });
  await waitForConversationPersistence(conversationId);
  return find();
}

/** Whether a run of this computer has taken the message. */
export async function startedHere(messageId: string, task: LocalTask): Promise<boolean> {
  return (await messageOfTask(messageId, task))?.runId !== undefined;
}

/** The message is no longer offered: a run here has it. */
export async function closeOffer({ opId, task }: Pick<LocalOffer, 'opId' | 'task'>): Promise<void> {
  await invokeCloud('operations.closeOffer', { opId, startedIn: task.conversationId });
  useCloudTaskStore.getState().setOffer(task.conversationId, null);
  await showHeldInputs();
}

const starting = new Set<string>();

/** The words of the message, with the files of a goal's message, which shows its words alone. The pictures of an image edit belong to the edit. */
function requestOf(message: Message, { filePaths }: LocalTask): string {
  const words = wordsOf(message);
  const pictures = new Set(message.imageEditRequest?.attachmentRefs.map(({ fileRef }) => fileRef.originalPath));
  const files = filePaths.filter(path => !pictures.has(path)).map(path => fileReferenceForPath(path)).filter(reference => reference !== null && !words.includes(reference));
  return [...files, words].filter(Boolean).join('\n\n');
}

async function run(message: Message, task: LocalTask): Promise<void> {
  const { conversationId } = task;
  const result = await runAgentLoopDispatched(conversationId, requestOf(message, task), {
    handoffMessageId: message.id, loopId: message.id, initiatedBy: 'user',
    images: rebuildImageAttachments(message.content, `run-here-${message.id}`),
    ...(message.imageEditRequest && { imageEditRequest: message.imageEditRequest }),
  });
  if (result.reason === 'error' && !result.messageTaken) {
    useChatStore.getState().updateUserMessageRun(conversationId, message.id, { state: 'failed', error: result.error });
  }
}

/** Starts the message here, unless a run already has it. `opId` names the offer it answers. */
export async function runTaskHere(messageId: string, task: LocalTask, opId?: string): Promise<void> {
  if (starting.has(messageId)) return;
  starting.add(messageId);
  const { conversationId, goalObjective } = task;
  try {
    const message = await messageOfTask(messageId, task);
    if (!message) return;
    if (message.runId === undefined) {
      if (goalObjective !== undefined) {
        const created = createGoalFromCommand(conversationId, goalObjective);
        useToastStore.getState().addToast({ type: created.ok ? 'success' : 'error', title: created.message });
        if (!created.ok) return;
      }
      useChatStore.getState().updateUserMessageRun(conversationId, messageId, { state: 'pending', runId: messageId });
      await waitForConversationPersistence(conversationId);
    }
    if (opId !== undefined) await closeOffer({ opId, task });
    useCloudTaskStore.getState().setSend(conversationId, null);
    if (message.runId === undefined) void run(message, task);
  } finally {
    starting.delete(messageId);
  }
}
