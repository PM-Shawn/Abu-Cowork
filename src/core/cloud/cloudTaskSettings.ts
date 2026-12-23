import { RpcErrorCode } from '@abu/protocol';
import { getI18n } from '@/i18n';
import type { CloudTaskSettings } from '@/stores/cloudTaskStore';
import { CloudRpcError, type CloudClient } from './client';
import { cloudCommandFailure, type CloudGoalOutcome } from './cloudGoals';

/**
 * Saves the model or the permission mode the person picked in a cloud conversation. The server
 * holds both: a new model is taken by the next run, a new permission mode by the next step of the
 * run in progress. `conversation.settings` brings the saved values back to every computer.
 * Resolves null once saved, else the notice that says why it was not.
 */
export async function configureCloudTask(
  cloudId: string,
  dataEpoch: string,
  change: CloudTaskSettings,
  call: CloudClient['call'],
): Promise<Pick<CloudGoalOutcome, 'message' | 'detail'> | null> {
  try {
    await call('tasks.configure', { conversationId: cloudId, dataEpoch, clientRequestId: crypto.randomUUID(), ...change });
    return null;
  } catch (error) {
    if (error instanceof CloudRpcError && error.code === RpcErrorCode.noModelConfigured) {
      return { message: getI18n().cloud.modelNotInCloud };
    }
    return cloudCommandFailure(error);
  }
}
