import { getI18n } from '@/i18n';
import { useScheduleStore } from '@/stores/scheduleStore';
import { useToastStore } from '@/stores/toastStore';
import { useTriggerStore } from '@/stores/triggerStore';
import { isCloudAvailable } from './bridge';
import { CloudDisconnectedError } from './client';
import { cloudConnection } from './connection';
import { reconcileScheduleLocations } from './scheduleLocation';

export function reportAutomationError(error: unknown): void {
  useToastStore.getState().addToast({
    type: 'error', title: getI18n().panel.saveFailedTitle,
    message: error instanceof Error ? error.message : String(error),
  });
}

export function startAutomationConnection(): void {
  if (!isCloudAvailable()) return;
  let revision = -1;
  let serverId: string | undefined;
  const refresh = () => {
    const session = cloudConnection.automationSession();
    if (!session) return;
    void reconcileScheduleLocations(session, session.capabilities).then(undefined, (error: unknown) => {
      if (!(error instanceof CloudDisconnectedError)) reportAutomationError(error);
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
  // Every notification ends or pauses a run, which changes a cloud automation's history.
  cloudConnection.onEvent(({ type }) => {
    if (type === 'notification') refresh();
  });
  void cloudConnection.start();
}
