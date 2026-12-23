import { useSyncExternalStore } from 'react';
import { getI18n, format } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { linkedCloudId, useCloudTaskStore } from '@/stores/cloudTaskStore';
import { describeTransitionFailure, goalStatusMessage, type GoalCommand, type GoalCommandOutcome } from '@/core/goal/goalCommand';
import { normalizeObjective } from '@/core/goal/goalTransitions';
import { RpcErrorCode } from '@abu/protocol';
import { isConnectionLoss } from './bridge';
import { CloudRpcError, type CloudClient } from './client';
import { cloudConnection } from './connection';

/**
 * `/goal` in a conversation that is in the cloud: its cloud task, or a conversation handed to
 * the cloud. The server keeps and drives the goal (`goals.set`, `goals.edit`, `goals.pause`,
 * `goals.resume`, `goals.clear`); this computer shows the goal the server last told it.
 */

export interface CloudGoalOutcome extends GoalCommandOutcome {
  /** The second line of the notice. */
  detail?: string;
  /** The objective the server sent to the conversation as the person's message. */
  sentObjective?: string;
}

/** The server's id of a conversation of this computer while it is in the cloud. */
export function useCloudGoalConversation(localId: string | null | undefined): string | undefined {
  const serverId = useSyncExternalStore(cloudConnection.subscribe, () => cloudConnection.getSnapshot().server?.serverId);
  const linked = useCloudTaskStore((state) => (localId ? linkedCloudId(state.links, localId, serverId) : undefined));
  // A conversation handed to the cloud is read-only here and has the same id on the server.
  const handedOff = useChatStore((state) => {
    const conversation = localId ? state.conversations[localId] : undefined;
    return Boolean(conversation?.readOnly && !conversation.importedFrom);
  });
  return linked ?? (handedOff && localId ? localId : undefined);
}

function offline(): CloudGoalOutcome {
  const t = getI18n().cloud;
  return { ok: false, message: t.serverOffline, detail: t.serverOfflineHint };
}

export interface CloudGoalCommandOptions {
  /** The unfinished goal the person agreed to replace with a new one. */
  replacesGoalId?: string;
  /** The connection the command goes through. */
  call?: CloudClient['call'];
}

/** Runs a `/goal` command of the cloud conversation `cloudId` on the server. */
export async function applyCloudGoalCommand(
  cloudId: string,
  command: GoalCommand,
  { replacesGoalId, call = cloudConnection.call }: CloudGoalCommandOptions = {},
): Promise<CloudGoalOutcome> {
  const t = getI18n().chat.goal;
  const goal = useCloudTaskStore.getState().goals[cloudId];
  try {
    switch (command.kind) {
      case 'status':
        return { ok: true, message: goal ? goalStatusMessage(goal.state) : t.noGoal };
      case 'create': {
        const objective = normalizeObjective(command.objective);
        if (!objective) return { ok: false, message: t.emptyObjective };
        const answer = await call('goals.set', {
          conversationId: cloudId, objective, ...(replacesGoalId ? { replacesGoalId } : {}), clientRequestId: crypto.randomUUID(),
        });
        if (!answer.ok) return { ok: false, message: describeTransitionFailure(answer) };
        useCloudTaskStore.getState().applyGoal(cloudId, answer.goal);
        const createdObjective = answer.goal.state.objective;
        return { ok: true, message: format(t.created, { objective: createdObjective }), ...(answer.objectiveSent ? { sentObjective: createdObjective } : {}) };
      }
    }
    if (!goal) return { ok: false, message: t.noGoal };
    const target = { conversationId: cloudId, goalId: goal.state.id, clientRequestId: crypto.randomUUID() };
    if (command.kind === 'edit') {
      const objective = normalizeObjective(command.objective);
      if (!objective) return { ok: false, message: t.emptyObjective };
      const edited = await call('goals.edit', { ...target, objective });
      if (!edited.ok) return { ok: false, message: describeTransitionFailure(edited) };
      useCloudTaskStore.getState().applyGoal(cloudId, edited.goal);
      return { ok: true, message: t.edited };
    }
    const answer = command.kind === 'pause' ? await call('goals.pause', target)
      : command.kind === 'resume' ? await call('goals.resume', { ...target, ...(command.extraRounds ? { extraRounds: command.extraRounds } : {}) })
        : await call('goals.clear', target);
    if (!answer.ok) return { ok: false, message: describeTransitionFailure(answer) };
    useCloudTaskStore.getState().applyGoal(cloudId, answer.goal);
    return { ok: true, message: command.kind === 'pause' ? t.paused : command.kind === 'resume' ? t.resumed : t.cleared };
  } catch (error) {
    // As a message to the cloud task: without the connection the command stays in the composer.
    return cloudCommandFailure(error);
  }
}

/** What the person reads when a change of a cloud conversation did not reach the server or was refused. */
export function cloudCommandFailure(error: unknown): CloudGoalOutcome {
  if (isConnectionLoss(error)) return offline();
  if (error instanceof CloudRpcError) {
    const text = getI18n();
    if (error.code === RpcErrorCode.alreadyHandled) return { ok: false, message: text.cloudRun.localDispatchUnavailable };
    if (error.code === RpcErrorCode.notFound) return { ok: false, message: text.chat.recordUnreadable };
    return { ok: false, message: text.errorBoundary.appError };
  }
  throw error;
}
