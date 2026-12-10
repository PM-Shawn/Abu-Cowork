import type { ScheduledTask } from '@/types/schedule';
import type { PermissionMode } from '@/core/permissions/permissionMode';
import type { createUnattendedConfirmation } from '@/core/permissions/unattendedConfirmation';
import type { createAuthorizationScope, disposeAuthorizationScope, scopedAuthorizeWorkspace } from '@/core/tools/pathSafety';
import type { isImOutputChannelEnabled, resolveUnattendedImTarget } from '@/core/im/approvalTarget';
import type { outputSender } from '@/core/im/outputSender';
import type { waitForBuiltinBrowserTools } from '@/core/browser/builtinBrowserRuntime';
import type { getBrowserSignalCursor } from '@/core/observability/browserSignals';
import type { appendBrowserRunReportMessage, buildUnattendedBrowserReport } from '@/core/observability/browserRunReportEmitter';

export interface SchedulerHost {
  createConversation(task: ScheduledTask, title: string): string;
  getPermissionMode(): PermissionMode;
  createAuthorizationScope: typeof createAuthorizationScope;
  disposeAuthorizationScope: typeof disposeAuthorizationScope;
  authorizeWorkspace: typeof scopedAuthorizeWorkspace;
  createConfirmation: typeof createUnattendedConfirmation;
  resolveApprovalTarget: typeof resolveUnattendedImTarget;
  isOutputChannelEnabled: typeof isImOutputChannelEnabled;
  output: Pick<typeof outputSender, 'buildMessage' | 'send'>;
  waitForBrowserTools: typeof waitForBuiltinBrowserTools;
  getToolNames(): string[];
  recordDrift(taskId: string, plannedAt: number, observedAt: number): void;
  getBrowserSignalCursor: typeof getBrowserSignalCursor;
  buildBrowserReport: typeof buildUnattendedBrowserReport;
  appendBrowserReport: typeof appendBrowserRunReportMessage;
  notifyTaskError(taskName: string): void;
  notifyTeamRunUnconfirmed(message: string): void;
  showToast(toast: { type: 'info' | 'error'; title: string; message?: string }): void;
}

let host: SchedulerHost | undefined;

export function getSchedulerHost(): SchedulerHost {
  if (!host) throw new Error('SchedulerHost is not installed');
  return host;
}

export function installSchedulerHost(impl: SchedulerHost): void {
  host = impl;
}
