import { useEffect, useSyncExternalStore, type Ref } from 'react';
import { RpcErrorCode } from '@abu/protocol';
import { z } from 'zod';
import { focusComposerFromWindow } from '@/components/chat/composerFocus';
import { QuestionDock, type ArrivedQuestion, type ComposerAnswer } from '@/components/chat/UserQuestionDock';
import { Button } from '@/components/ds/button';
import { Dialog } from '@/components/ds/dialog';
import { InlineMessage } from '@/components/ds/inline-message';
import { Settling } from '@/components/ds/settling';
import { isConnectionLoss } from '@/core/cloud/bridge';
import { CloudRpcError } from '@/core/cloud/client';
import { cloudConnection } from '@/core/cloud/connection';
import { useI18n } from '@/i18n';
import { useCloudTaskStore, type CloudConversationState } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';

const questionPayload = z.object({
  confirm: z.boolean().optional(),
  questions: z.array(z.object({
    header: z.string(),
    question: z.string(),
    multiSelect: z.boolean(),
    options: z.array(z.object({ label: z.string(), description: z.string().optional() })),
  })).min(1),
});

function approvalDescription(detail: Record<string, unknown>) {
  // A command is also the server's default summary.
  const lines = [detail.reason, detail.summary, detail.command, detail.path, detail.site, detail.url]
    .filter((value): value is string => typeof value === 'string' && value.trim() !== ''
      && value !== detail.toolName && value !== 'approval');
  return [...new Set(lines)].join('\n');
}

export default function CloudTaskWait({ conversation, kind, id, revision, detail, onArrivedWithoutFocus, composerAnswerRef, active = true, cancelRef }: {
  active?: boolean;
  cancelRef?: Ref<HTMLButtonElement>;
  composerAnswerRef?: Ref<ComposerAnswer>;
  conversation: CloudConversationState;
  kind: 'approval' | 'question' | 'outcome';
  id: string;
  revision: number;
  detail: Record<string, unknown>;
  onArrivedWithoutFocus?: (question: ArrivedQuestion | null) => void;
}) {
  const { t } = useI18n();
  const snapshot = useSyncExternalStore(cloudConnection.subscribe, cloudConnection.getSnapshot);
  const busy = conversation.pendingResponse === 'busy';
  const handled = conversation.pendingResponse === 'handled';
  useEffect(() => {
    if (kind !== 'approval' && !handled) return () => { focusComposerFromWindow(); };
  }, [kind, handled]);
  useEffect(() => {
    if (!active || snapshot.status !== 'connected') return;
    // Observe each transition, including a stop followed immediately by a new run in the same render.
    return useCloudTaskStore.subscribe((state, previous) => {
      const before = previous.conversations[conversation.id];
      const after = state.conversations[conversation.id];
      if (before?.status !== 'waiting' || before.waitingFor !== kind || before.pendingId !== id
        || before.pendingRevision !== revision || before.pendingResponse || before.location !== 'cloud'
        || (before.listRevision !== undefined && before.listRevision !== snapshot.revision)
        || !after || after.location !== 'cloud' || after.serverId !== before.serverId || after.pendingId
        || (after.status !== 'queued' && after.status !== 'running')
        || (before.runId && after.runId && before.runId !== after.runId)
        || cloudConnection.getSnapshot() !== snapshot) return;
      useToastStore.getState().addToast({ type: 'info', title: t.cloud.alreadyHandled });
    });
  }, [active, conversation.id, id, kind, revision, snapshot, t.cloud.alreadyHandled]);
  const respond = async (send: (clientRequestId: string) => Promise<unknown>) => {
    const sent = cloudConnection.getSnapshot();
    const isCurrent = () => {
      const now = cloudConnection.getSnapshot();
      return now.revision === sent.revision && now.server?.serverId === sent.server?.serverId;
    };
    const { setPendingResponse } = useCloudTaskStore.getState();
    if (!setPendingResponse(conversation, 'busy')) return;
    try {
      await send(crypto.randomUUID());
    } catch (error) {
      const disconnected = isConnectionLoss(error);
      if (!disconnected && !(error instanceof CloudRpcError)) throw error;
      if (!isCurrent()) return;
      if (error instanceof CloudRpcError && error.code === RpcErrorCode.alreadyHandled) {
        if (!setPendingResponse(conversation, 'handled')) {
          useToastStore.getState().addToast({ type: 'info', title: t.cloud.alreadyHandled });
        }
        return;
      }
      setPendingResponse(conversation, kind === 'approval' && disconnected ? 'offline' : undefined);
      const { addToast } = useToastStore.getState();
      if (disconnected) {
        addToast({ type: 'error', title: t.cloud.serverOffline, message: t.cloud.serverOfflineHint });
      } else if (error instanceof CloudRpcError && error.code !== RpcErrorCode.diskFull && error.code !== RpcErrorCode.noModelConfigured) {
        addToast({ type: 'error', title: t.cloud.moveFailed });
      }
      return;
    }
    if (isCurrent()) setPendingResponse(conversation, 'handled');
  };

  const notice = handled && <InlineMessage tone="info">{t.cloud.alreadyHandled}</InlineMessage>;
  if (kind === 'approval') {
    const open = active && !handled && conversation.pendingResponse !== 'offline'
      && snapshot.status === 'connected' && !!snapshot.server
      && (!conversation.serverId || (conversation.serverId === snapshot.server.serverId && conversation.listRevision === snapshot.revision));
    const decide = (allow: boolean) => {
      if (!open || busy || cloudConnection.getSnapshot() !== snapshot) return;
      void respond((clientRequestId) => cloudConnection.call('approvals.decide', { approvalId: id, revision, allow, clientRequestId }));
    };
    return (<>
      {active && !open && (notice || <InlineMessage tone="warning">{t.cloud.waitingApproval}</InlineMessage>)}
      <Dialog
        open={open}
        layer="approval"
        role="alertdialog"
        title={t.cloud.waitingApproval}
        description={approvalDescription(detail)}
        outsidePress="ignore"
        closeButton={{ busy }}
        onOpenChange={(open) => { if (!open) decide(false); }}
        initialFocus={(content) => content.querySelector('[data-approval-cancel]')}
        onFocusUnplaced={focusComposerFromWindow}
        footer={(
          <>
            <Button ref={cancelRef} variant="secondary" data-approval-cancel="" busy={busy} onClick={() => decide(false)}>{t.cloud.deny}</Button>
            <Button variant="primary" busy={busy} onClick={() => decide(true)}>{t.cloud.approve}</Button>
          </>
        )}
      />
    </>);
  }
  if (handled) return notice;
  if (kind === 'question') {
    return (
      <QuestionDock
        composerAnswerRef={composerAnswerRef}
        payload={questionPayload.parse(detail.payload)}
        busy={busy}
        onArrivedWithoutFocus={onArrivedWithoutFocus}
        onAnswer={({ answers }) => {
          const answer = answers.length === 1
            ? answers[0].selected.join(t.toolResult.listSeparator)
            : JSON.stringify(answers.map((item) => item.selected));
          void respond((clientRequestId) =>
            cloudConnection.call('questions.answer', { questionId: id, revision, answer, clientRequestId }));
        }}
      />
    );
  }
  const resolve = (choice: 'completed' | 'retry' | 'stop') => void respond((clientRequestId) =>
    cloudConnection.call('outcomes.resolve', { opId: id, revision, choice, clientRequestId }));
  return (
    <Settling role="group" aria-label={t.cloud.waitingOutcome} className="space-y-2 rounded-panel border border-separator bg-surface px-3 py-2">
      <p className="text-ui font-medium text-label">{t.cloud.waitingOutcome}</p>
      <p className="max-h-40 overflow-auto text-ui-sm whitespace-pre-wrap wrap-anywhere text-label">{z.string().parse(detail.userText)}</p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="secondary" busy={busy} onClick={() => resolve('completed')}>{t.cloud.confirmCompleted}</Button>
        <Button size="sm" variant="secondary" busy={busy} onClick={() => resolve('retry')}>{t.cloud.retryStep}</Button>
        <Button size="sm" variant="secondary" busy={busy} onClick={() => resolve('stop')}>{t.cloud.stopTask}</Button>
      </div>
    </Settling>
  );
}
