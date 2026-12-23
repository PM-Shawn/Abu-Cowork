import { getI18n } from '@/i18n';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';
import type { CloudClient } from './client';
import { cloudCommandFailure, type CloudGoalOutcome } from './cloudGoals';

/** Tells the person how the compaction `runId` ended, once the server says so; one the person stopped gets no notice. */
function announceEnd(cloudId: string, runId: string): void {
  let seen = false;
  const check = (): boolean => {
    const compaction = useCloudTaskStore.getState().conversations[cloudId]?.compaction;
    if (compaction?.runId !== runId) return seen;
    seen = true;
    if (compaction.state === 'running') return false;
    const t = getI18n().chat.compactCommand;
    const { addToast } = useToastStore.getState();
    if (compaction.state === 'done') addToast({ type: 'success', title: t.done });
    else if (compaction.state === 'tooFew') addToast({ type: 'info', title: t.tooFew });
    else if (compaction.state === 'failed') addToast({ type: 'error', title: t.failed });
    return true;
  };
  if (check()) return;
  const stop = useCloudTaskStore.subscribe(() => { if (check()) stop(); });
}

/**
 * `/compact` in a cloud conversation: the server summarizes it as a run of its own, which every
 * computer sees. Resolves null once the server took the request, else the notice that says why not.
 */
export async function compactCloudTask(
  cloudId: string,
  dataEpoch: string,
  call: CloudClient['call'],
): Promise<Pick<CloudGoalOutcome, 'message' | 'detail'> | null> {
  try {
    const { runId } = await call('tasks.compact', { conversationId: cloudId, dataEpoch, clientRequestId: crypto.randomUUID() });
    announceEnd(cloudId, runId);
    return null;
  } catch (error) {
    return cloudCommandFailure(error);
  }
}
