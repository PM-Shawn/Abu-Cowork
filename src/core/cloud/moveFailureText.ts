import { RpcErrorCode } from '@abu/protocol';
import { format } from '@/i18n';
import type { TranslationDict } from '@/i18n/types';
import { isConnectionLoss } from './bridge';
import { CloudRpcError } from './client';
import { formatCloudBytes } from './cloudTaskRuntime';
import { logMoveFailure, MoveNoSpaceError, MoveRefusedError, type MoveRefusal } from './moveFailure';
import { cloudTeamRefusalText } from './teamSync';

function refusalText(t: TranslationDict, reason: MoveRefusal): string {
  switch (reason) {
    case 'unavailable': return t.cloud.moveUnavailable;
    case 'moving': return t.cloud.moveInProgress;
    case 'gone': return t.cloud.moveConversationGone;
    case 'tooLarge': return t.cloudRun.handoffConversationTooLarge;
    case 'queuedDeviceInput': return t.cloudRun.handoffQueuedDeviceInput;
    case 'unsentMessages': return t.cloud.moveUnsentMessages;
    case 'teamLeaderNotHere': return t.cloud.moveTeamLeaderMissing;
    default: return cloudTeamRefusalText(t, reason);
  }
}

function serverText(t: TranslationDict, code: number): string {
  switch (code) {
    case RpcErrorCode.notFound: return t.cloud.moveConversationGone;
    case RpcErrorCode.alreadyHandled: return t.cloud.moveInProgress;
    case RpcErrorCode.diskFull: return t.cloud.moveServerSpaceLow;
    case RpcErrorCode.fileChangesUnfinished: return t.cloud.moveFileChangesUnfinished;
    case RpcErrorCode.outcomeUnknown: return t.cloudRun.deviceOutcomeUnknown;
    default: return t.cloud.moveFailed;
  }
}

/**
 * Why a move of a conversation between this computer and the cloud did not happen, in the
 * interface's words; the cause itself goes to the console only (`logMoveFailure`).
 */
export function moveFailureText(t: TranslationDict, error: unknown, connected: boolean): string {
  logMoveFailure(error);
  if (isConnectionLoss(error) || !connected) return t.cloud.serverOffline;
  if (error instanceof MoveRefusedError) return refusalText(t, error.reason);
  if (error instanceof MoveNoSpaceError) {
    return format(t.cloud.moveNotEnoughSpace, { needed: formatCloudBytes(error.neededBytes), free: formatCloudBytes(error.freeBytes) });
  }
  if (error instanceof CloudRpcError) return serverText(t, error.code);
  return t.cloud.moveFailed;
}
