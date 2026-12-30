import { events, RpcErrorCode } from '@abu/protocol';
import { redactFailureText } from '@/core/diagnostic/scrub';
import { getI18n } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { useScheduleStore } from '@/stores/scheduleStore';
import { useToastStore } from '@/stores/toastStore';
import { useTriggerStore } from '@/stores/triggerStore';
import { isCloudAvailable, isConnectionLoss } from './bridge';
import { observeBackupConnection } from './backupCopy';
import { receiveCloudTodos } from './cloudTodos';
import { cloudConnection } from './connection';
import { CloudRpcError } from './client';
import { localConversationId } from './handoffStore';
import { observeManagementNotices } from './managementNotices';
import { runFailureText } from './runFailure';
import { reconcileScheduleLocations, type AutomationSession } from './scheduleLocation';
import { showServerConversations } from './serverConversations';
import { isServerStarted } from './serverStartedRecord';

/** The text of a failure is for the console; a notice says what did not happen in the reader's words. */
function logFailure(error: unknown): void {
  console.warn('[cloud] A cloud automation request failed:', redactFailureText(error instanceof Error ? error.message : String(error)));
}

export function reportAutomationError(error: unknown): void {
  logFailure(error);
  const { cloud, panel } = getI18n();
  useToastStore.getState().addToast({
    type: 'error', title: panel.saveFailedTitle,
    message: isConnectionLoss(error) ? cloud.automationRetryHint
      : error instanceof CloudRpcError && error.code === RpcErrorCode.certificateFailed ? cloud.certificateFailed
      : error instanceof CloudRpcError ? cloud.automationRefusedHint : undefined,
  });
}

export function startAutomationConnection(): void {
  if (!isCloudAvailable()) return;
  observeBackupConnection(cloudConnection);
  observeManagementNotices(cloudConnection);
  let revision = -1;
  let serverId: string | undefined;
  const showConversations = (session: AutomationSession) => {
    void showServerConversations(session).then(undefined, (error: unknown) => {
      // The connection ended or changed meanwhile: the next connection shows the rest.
      if (!isConnectionLoss(error)) throw error;
    });
  };
  const refresh = () => {
    const session = cloudConnection.automationSession();
    if (!session) return;
    void reconcileScheduleLocations(session, session.capabilities).then(undefined, (error: unknown) => {
      if (isConnectionLoss(error) || (error instanceof CloudRpcError && error.code === RpcErrorCode.methodNotFound)) return;
      logFailure(error);
      useToastStore.getState().addToast({ type: 'error', title: getI18n().cloud.automationReadFailed });
    });
    showConversations(session);
  };
  const receiveTodos = () => {
    const session = cloudConnection.automationSession();
    if (!session?.capabilities?.includes('conversationTools')) return;
    void receiveCloudTodos(session).then(undefined, (error: unknown) => {
      // The server keeps what the inbox has not confirmed, and the next connection reads it.
      if (!isConnectionLoss(error)) throw error;
    });
  };
  cloudConnection.subscribe(() => {
    const snapshot = cloudConnection.getSnapshot();
    if (snapshot.server?.serverId !== serverId) {
      serverId = snapshot.server?.serverId;
      useScheduleStore.setState({ cloudTasks: {} });
      useTriggerStore.setState({ cloudTriggers: {} });
    }
    if (snapshot.status !== 'connected' || snapshot.revision === revision) return;
    revision = snapshot.revision;
    refresh();
    receiveTodos();
  });
  // Every notification ends or pauses a run, which changes a cloud automation's history;
  // a refused occurrence is added to the history and told in the desktop's language.
  // A cloud task can also make or change an automation, or propose a to-do.
  cloudConnection.onEvent(({ type, payload }) => {
    if (type === 'automation.failed') {
      const { kind, name, reason, paused } = events['automation.failed'].parse(payload);
      const t = getI18n();
      useToastStore.getState().addToast({
        type: 'error', title: (kind === 'trigger' ? t.trigger.triggerError : t.schedule.taskError).replace('{name}', name),
        message: runFailureText(reason),
      });
      if (paused) useToastStore.getState().addToast({ type: 'warning', title: t.schedule.teamAutoPaused.replace('{name}', name) });
    }
    if (type === 'notification' || type === 'automation.failed' || type === 'automations.changed') refresh();
    if (type === 'todos.changed') receiveTodos();
    // Another computer gave a conversation to the cloud, where it runs.
    if (type === 'run.state') {
      const { conversationId } = events['run.state'].parse(payload);
      const session = cloudConnection.automationSession();
      if (session && !useChatStore.getState().conversationIndex[localConversationId(conversationId, session.serverId)]) showConversations(session);
    }
    // A computer took a conversation shown here from the cloud, and syncs it now.
    if (type === 'conversation.mirrorChanged') {
      const { conversationId } = events['conversation.mirrorChanged'].parse(payload);
      const session = cloudConnection.automationSession();
      const { server } = cloudConnection.getSnapshot();
      if (session && server && isServerStarted(server, conversationId)) showConversations(session);
    }
  });
  void cloudConnection.start();
}
