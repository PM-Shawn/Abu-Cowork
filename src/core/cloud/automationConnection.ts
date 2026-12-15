import { events } from '@abu/protocol';
import { getI18n } from '@/i18n';
import { useScheduleStore } from '@/stores/scheduleStore';
import { useToastStore } from '@/stores/toastStore';
import { useTriggerStore } from '@/stores/triggerStore';
import { isCloudAvailable } from './bridge';
import { observeBackupConnection } from './backupCopy';
import { CloudDisconnectedError } from './client';
import { cloudConnection } from './connection';
import { observeManagementNotices } from './managementNotices';
import { runFailureText } from './runFailure';
import { reconcileScheduleLocations } from './scheduleLocation';
import { connectionChanged, showServerConversations } from './serverConversations';

export function reportAutomationError(error: unknown): void {
  useToastStore.getState().addToast({
    type: 'error', title: getI18n().panel.saveFailedTitle,
    message: error instanceof Error ? error.message : String(error),
  });
}

export function startAutomationConnection(): void {
  if (!isCloudAvailable()) return;
  observeBackupConnection(cloudConnection);
  observeManagementNotices(cloudConnection);
  let revision = -1;
  let serverId: string | undefined;
  const refresh = () => {
    const session = cloudConnection.automationSession();
    if (!session) return;
    void reconcileScheduleLocations(session, session.capabilities).then(undefined, (error: unknown) => {
      if (!(error instanceof CloudDisconnectedError)) reportAutomationError(error);
    });
    void showServerConversations(session).then(undefined, (error: unknown) => {
      // The connection ended or changed meanwhile: the next connection shows the rest.
      if (!connectionChanged(error)) throw error;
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
  });
  // Every notification ends or pauses a run, which changes a cloud automation's history;
  // a refused occurrence is added to the history and told in the desktop's language.
  cloudConnection.onEvent(({ type, payload }) => {
    if (type === 'automation.failed') {
      const { kind, name, reason } = events['automation.failed'].parse(payload);
      const t = getI18n();
      useToastStore.getState().addToast({
        type: 'error', title: (kind === 'trigger' ? t.trigger.triggerError : t.schedule.taskError).replace('{name}', name),
        message: runFailureText(reason),
      });
    }
    if (type === 'notification' || type === 'automation.failed') refresh();
  });
  void cloudConnection.start();
}
