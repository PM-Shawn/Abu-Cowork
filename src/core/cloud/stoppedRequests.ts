/**
 * Tells the person of a request that went no further because of an error nothing expected. The
 * notice stays until the request goes on: 「重试」 in it, or the next connection, tries again. A
 * message of the person shows its own state in the conversation (`failureOf`).
 */
import { format, getI18n } from '@/i18n';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';
import { cloudSendFailureReason, sendFailure } from './cloudTaskRuntime';
import { currentRound } from './operationRounds';
import { MESSAGE_KINDS, type Operation } from './operations';

/** The records whose notice was given. */
const told = new Set<string>();

function takeNoticeAway(opId: string): void {
  told.delete(opId);
  const { toasts, removeToast } = useToastStore.getState();
  const toast = toasts.find(({ dedupeKey }) => dedupeKey === opId);
  if (toast) removeToast(toast.id);
}

export function showStoppedRequests(all: readonly Operation[]): void {
  const round = currentRound();
  const stopped = new Map(all.filter(({ kind }) => !MESSAGE_KINDS.includes(kind))
    .flatMap(op => { const reason = round?.stopOf(op.opId); return reason === undefined ? [] : [[op.opId, { op, reason }]]; }));
  for (const opId of told) if (!stopped.has(opId)) takeNoticeAway(opId);
  const t = getI18n();
  for (const [opId, { op, reason }] of stopped) {
    if (told.has(opId)) continue;
    told.add(opId);
    const why = cloudSendFailureReason(t, sendFailure(reason));
    const title = useCloudTaskStore.getState().conversations[op.subject]?.title;
    useToastStore.getState().addToast({
      type: 'error', dedupeKey: opId, duration: 0, title: t.cloud.requestStopped,
      message: title ? format(t.cloud.requestStoppedIn, { title, reason: why }) : why,
      actions: [{ label: t.common.retry, onClick: () => { void currentRound()?.retry(opId); } }],
    });
  }
}
