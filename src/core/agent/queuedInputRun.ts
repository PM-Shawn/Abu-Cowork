/** Starts the first waiting message of a conversation as a turn of its own. The run that ends starts the next one. */
import { dispatchQueuedInput } from '@/core/cloud/opRunner';
import { AgentLoopDispatchError } from './agentLoopDispatchError';
import { runAgentLoopDispatched } from './agentLoopRunner';
import {
  canRunQueuedInput, dequeueNextUserInput, getQueuedInputs, pauseUserInputQueue, restoreDequeuedUserInput, resumeUserInputQueue,
  type QueuedInput,
} from './userInputQueue';

/** `confirmed`: the messages that may have run and that the person sends again. `onStart` is called when there is one to start. */
export async function runQueuedInputs(conversationId: string, confirmed: readonly QueuedInput[], onStart?: () => void): Promise<void> {
  resumeUserInputQueue(conversationId, confirmed);
  const next = dequeueNextUserInput(conversationId);
  // A message whose files are not here yet starts once they are.
  if (!next && getQueuedInputs(conversationId).some(item => item.missingFiles)) return;
  // A task another surface started meanwhile: the message went back to wait
  // for that task's end (`queuedHandoff`), and the queue stays resumed so
  // that task's dispatcher starts it.
  let waitsForRunningTask = false;
  try {
    if (next) {
      onStart?.();
      const result = await dispatchQueuedInput(conversationId, next, () => runAgentLoopDispatched(conversationId, next.text, { initiatedBy: 'user',
        ...(next.images && { images: next.images }),
        ...(next.cloudOrigin && { handoffMessageId: next.id }),
        ...(next.teamConfirmationRetryId ? { teamConfirmationRetryId: next.teamConfirmationRetryId } : {}),
        ...(next.continuesTeamTask ? { continuesTeamTask: true } : {}),
        ...(next.imageEditRequest ? { imageEditRequest: next.imageEditRequest } : {}),
        queuedHandoff: next,
      }));
      if (result.reason === 'enqueued') waitsForRunningTask = true;
      if (result.reason === 'error' && !result.messageTaken) {
        restoreDequeuedUserInput(conversationId, next);
      }
    }
  } catch (error) {
    if (
      next
      && (!(error instanceof AgentLoopDispatchError) || !error.messageTaken)
    ) {
      restoreDequeuedUserInput(conversationId, next);
    }
  } finally {
    if (!waitsForRunningTask && getQueuedInputs(conversationId).some(item => !item.isSystem && canRunQueuedInput(conversationId, item))) {
      pauseUserInputQueue(conversationId);
    }
  }
}
