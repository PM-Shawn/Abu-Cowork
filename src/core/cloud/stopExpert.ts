import { RpcErrorCode } from '@abu/protocol';
import { getI18n } from '@/i18n';
import { CloudRpcError, type CloudClient } from './client';
import { cloudCommandFailure, type CloudGoalOutcome } from './cloudGoals';

/**
 * Stops one expert of the run `runId`; the run and its other experts go on. Resolves null when the
 * expert is stopped or has nothing left to stop, else the notice that says why it goes on.
 */
export async function stopCloudExpert(
  cloudId: string,
  target: { runId: string; expert: string },
  call: CloudClient['call'],
): Promise<Pick<CloudGoalOutcome, 'message' | 'detail'> | null> {
  try {
    await call('tasks.stopExpert', { conversationId: cloudId, ...target, clientRequestId: crypto.randomUUID() });
    return null;
  } catch (error) {
    if (error instanceof CloudRpcError) {
      if (error.code === RpcErrorCode.notFound || error.code === RpcErrorCode.alreadyHandled) return null;
      if (error.code === RpcErrorCode.conversationBusy) return { message: getI18n().cloudRun.localDispatchUnavailable };
    }
    return cloudCommandFailure(error);
  }
}
