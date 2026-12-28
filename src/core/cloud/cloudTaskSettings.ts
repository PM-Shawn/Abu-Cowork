import { RpcErrorCode } from '@abu/protocol';
import { getI18n } from '@/i18n';
import type { CloudTaskSettings } from '@/stores/cloudTaskStore';
import { CloudRpcError, type CloudClient } from './client';
import { cloudCommandFailure, type CloudGoalOutcome } from './cloudGoals';

/** What the person picked; a `teamId` of null leaves the conversation without a team, and `title` is its new name. */
export interface CloudTaskChange extends Pick<CloudTaskSettings, 'model' | 'permissionMode'> {
  teamId?: string | null;
  title?: string;
}

/**
 * Saves the model, the permission mode or the team the person picked in a cloud conversation. The
 * server holds them: a new model and a new team are taken by the next run, a new permission mode by
 * the next step of the run in progress. `conversation.settings` brings the saved values back to every computer.
 * Resolves null once saved, else the notice that says why it was not.
 */
export async function configureCloudTask(
  cloudId: string,
  change: CloudTaskChange,
  call: CloudClient['call'],
): Promise<Pick<CloudGoalOutcome, 'message' | 'detail'> | null> {
  try {
    await call('tasks.configure', { conversationId: cloudId, clientRequestId: crypto.randomUUID(), ...change });
    return null;
  } catch (error) {
    if (error instanceof CloudRpcError && error.code === RpcErrorCode.noModelConfigured) {
      return { message: getI18n().cloud.modelNotInCloud };
    }
    return cloudCommandFailure(error);
  }
}
