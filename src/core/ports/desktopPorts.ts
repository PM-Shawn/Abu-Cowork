import { runAgentLoopDispatched } from '@/core/agent/agentLoopRunner';
import { format, getI18n } from '@/i18n';
import { useToastStore } from '@/stores/toastStore';
import * as notifications from '@/utils/notifications';
import { installNotifier } from './notifier';
import { getDesktopRunOptions, installRunLauncher } from './runLauncher';

export function installDesktopRunPorts(): void {
  installRunLauncher({
    startRun: (req) => runAgentLoopDispatched(req.conversationId, req.message, getDesktopRunOptions(req)),
  });
  installNotifier({
    notify({ kind, conversationId, text }) {
      switch (kind) {
        case 'goalStopped':
          void notifications.notifyGoalBlocked(text, conversationId);
          break;
        case 'retrying':
          useToastStore.getState().addToast({ type: 'info', title: text });
          break;
        case 'done':
          void notifications.notifyTriggerCompleted(text);
          useToastStore.getState().addToast({
            type: 'success',
            title: format(getI18n().trigger.triggerCompleted, { name: text }),
          });
          break;
        case 'scheduleDone':
          void notifications.notifyScheduledTaskCompleted(text);
          useToastStore.getState().addToast({
            type: 'success',
            title: format(getI18n().schedule.taskCompleted, { name: text }),
          });
          break;
        case 'action':
          void notifications.notifyTeamConfirmationPending(text, conversationId);
          break;
        case 'failed':
          void notifications.notifyTaskError(text, conversationId);
          break;
      }
    },
  });
}
