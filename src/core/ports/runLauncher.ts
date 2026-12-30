import type { AgentLoopExitReason, AgentLoopOptions, AgentLoopResult } from '@/core/agent/agentLoop';
import { createPortSlot } from '@/core/agent/ports/portSlot';

export interface RunLauncher {
  startRun(req: {
    conversationId: string;
    message: string;
    hidden: boolean;
    source: 'goal' | 'schedule' | 'trigger';
    permissionMode?: string;
  }): Promise<{ reason: AgentLoopExitReason | 'queued' }>;
}

type RunRequest = Parameters<RunLauncher['startRun']>[0];
type RunResult = Awaited<ReturnType<RunLauncher['startRun']>> & Pick<AgentLoopResult, 'error' | 'abortCause'>;

const slot = createPortSlot<RunLauncher | undefined>(() => undefined);
const desktopOptions = new WeakMap<RunRequest, AgentLoopOptions>();

export function installRunLauncher(impl: RunLauncher): void {
  slot.set(impl);
}

export function getRunLauncher(): RunLauncher {
  const launcher = slot.get();
  if (!launcher) throw new Error('RunLauncher is not installed');
  return launcher;
}

/** Associate the local dispatch context with this request for the desktop adapter. */
export function startRun(req: RunRequest, options?: AgentLoopOptions): Promise<RunResult> {
  const impl = getRunLauncher();
  if (options) desktopOptions.set(req, options);
  return impl.startRun(req);
}

export function getDesktopRunOptions(req: RunRequest): AgentLoopOptions {
  const options = desktopOptions.get(req);
  if (!options) throw new Error(`Missing desktop run options for ${req.source}`);
  return options;
}
