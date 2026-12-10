import { useChatStore } from '@/stores/chatStore';
import { useScheduleStore } from '@/stores/scheduleStore';
import { getVisibleTeamById } from '@/stores/teamStore';
import { useToastStore } from '@/stores/toastStore';
import { notifyScheduledTaskError, notifyScheduledTeamRunUnconfirmed } from '@/utils/notifications';
import { getSettingsReader } from '@/core/agent/ports/settingsReader';
import { getToolInvoker } from '@/core/agent/ports/toolInvoker';
import { waitForBuiltinBrowserTools } from '@/core/browser/builtinBrowserRuntime';
import { isImOutputChannelEnabled, resolveUnattendedImTarget } from '@/core/im/approvalTarget';
import { outputSender } from '@/core/im/outputSender';
import { buildSchedulerDriftSignal, getBrowserSignalCursor, safeRecordSchedulerDriftSignal } from '@/core/observability/browserSignals';
import { appendBrowserRunReportMessage, buildUnattendedBrowserReport } from '@/core/observability/browserRunReportEmitter';
import { createUnattendedConfirmation } from '@/core/permissions/unattendedConfirmation';
import { createAuthorizationScope, disposeAuthorizationScope, scopedAuthorizeWorkspace } from '@/core/tools/pathSafety';
import { installScheduleStore } from './scheduleStorePort';
import { installSchedulerHost } from './schedulerHostPort';
import { installTeamReader } from './teamReaderPort';

export function installSchedulerDesktopPorts(): void {
  installScheduleStore({
    list: () => {
      const { tasks, pendingAdoptions } = useScheduleStore.getState();
      return Object.values(tasks).filter((task) => !pendingAdoptions[task.id]);
    },
    get: (id) => {
      const { tasks, pendingAdoptions } = useScheduleStore.getState();
      return pendingAdoptions[id] ? undefined : tasks[id];
    },
    upsert: (task) => useScheduleStore.getState().upsertTask(task),
    remove: (id) => useScheduleStore.getState().deleteTask(id),
    appendRun: (run) => useScheduleStore.getState().appendRun(run),
    updateRun: (id, patch) => useScheduleStore.getState().updateRun(id, patch),
  });
  installTeamReader({ get: getVisibleTeamById });
  installSchedulerHost({
    createConversation(task, title) {
      const store = useChatStore.getState();
      const conversationId = store.createConversation(task.workspacePath ?? null, {
        scheduledTaskId: task.id,
        projectId: task.projectId,
        skipActivate: true,
        ...(task.teamId ? { teamId: task.teamId } : {}),
      });
      store.setConversationPermissionMode(conversationId, task.permissionMode);
      store.renameConversation(conversationId, title);
      return conversationId;
    },
    getPermissionMode: () => getSettingsReader().getSnapshot().permissionMode,
    createAuthorizationScope,
    disposeAuthorizationScope,
    authorizeWorkspace: scopedAuthorizeWorkspace,
    createConfirmation: createUnattendedConfirmation,
    resolveApprovalTarget: resolveUnattendedImTarget,
    isOutputChannelEnabled: isImOutputChannelEnabled,
    output: outputSender,
    waitForBrowserTools: waitForBuiltinBrowserTools,
    getToolNames: () => getToolInvoker().getAllTools().map((tool) => tool.name),
    recordDrift: (taskId, plannedAt, observedAt) => {
      safeRecordSchedulerDriftSignal(() => buildSchedulerDriftSignal(taskId, plannedAt, observedAt));
    },
    getBrowserSignalCursor,
    buildBrowserReport: buildUnattendedBrowserReport,
    appendBrowserReport: appendBrowserRunReportMessage,
    notifyTaskError: (taskName) => { void notifyScheduledTaskError(taskName); },
    notifyTeamRunUnconfirmed: (message) => { void notifyScheduledTeamRunUnconfirmed(message); },
    showToast: (toast) => useToastStore.getState().addToast(toast),
  });
}
