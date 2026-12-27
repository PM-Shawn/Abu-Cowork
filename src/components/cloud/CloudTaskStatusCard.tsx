import { useRef, useState, useSyncExternalStore, type Ref } from 'react';
import { deviceToolLabel } from '@/utils/toolLabels';
import { format, useI18n } from '@/i18n';
import { Button } from '@/components/ds/button';
import { AppIcons } from '@/components/ds/icons';
import { InlineMessage } from '@/components/ds/inline-message';
import RunErrorDetails from '@/components/chat/RunErrorDetails';
import type { ArrivedQuestion } from '@/components/chat/UserQuestionDock';
import CloudTaskWait, { type ComposerAnswer } from './CloudTaskWait';
import TakeoverButton from './TakeoverButton';
import { cloudConnection } from '@/core/cloud/connection';
import { isTakeoverWaitingFor } from '@/core/cloud/takeover';
import { runFailureText } from '@/core/cloud/runFailure';
import { cloudRunStatusLabel, pickAndWriteBackMissingFolder } from '@/core/cloud/cloudTaskRuntime';
import { useCloudConversationState } from '@/hooks/useConversationMove';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore, type CloudConversationState } from '@/stores/cloudTaskStore';
import type { UpstreamErrorDetails } from '@/types';

function RunState({ conversation, onArrivedWithoutFocus, composerAnswerRef }: {
  composerAnswerRef?: Ref<ComposerAnswer>;
  conversation: CloudConversationState;
  onArrivedWithoutFocus?: (question: ArrivedQuestion | null) => void;
}) {
  const { t, locale } = useI18n();
  if (conversation.status === 'waiting') {
    const { waitingFor, pendingId, pendingRevision, pendingDetail } = conversation;
    if (pendingId && pendingRevision !== undefined && pendingDetail
      && (waitingFor === 'approval' || waitingFor === 'question' || waitingFor === 'outcome')) {
      return (
        <CloudTaskWait
          key={JSON.stringify([conversation.serverId, conversation.id, waitingFor, pendingId, pendingRevision])}
          conversation={conversation}
          kind={waitingFor}
          id={pendingId}
          revision={pendingRevision}
          detail={pendingDetail}
          composerAnswerRef={composerAnswerRef}
          onArrivedWithoutFocus={onArrivedWithoutFocus}
        />
      );
    }
    const label = cloudRunStatusLabel(t.cloud, conversation.status, waitingFor, pendingDetail);
    if (waitingFor === 'localStep') {
      const reason = typeof pendingDetail?.reason === 'string' ? pendingDetail.reason.trim() : '';
      const generated = /^Run (.+) on the computer$/.exec(reason);
      const description = generated ? deviceToolLabel(generated[1], locale) : deviceToolLabel(reason, locale) ?? reason;
      return (
        <InlineMessage tone="warning" alignFirstLine>
          <div className="font-medium text-label">{label}</div>
          {description && <p className="max-h-40 overflow-auto text-ui-sm whitespace-pre-wrap wrap-anywhere text-label-secondary">{description}</p>}
          <p className="text-ui-sm text-label-secondary">{t.cloud.localStepHint}</p>
        </InlineMessage>
      );
    }
    return label ? (
      <InlineMessage tone="warning"
        action={isTakeoverWaitingFor(waitingFor) ? <TakeoverButton conversationId={conversation.id} waitingFor={waitingFor} /> : undefined}>
        {label}
      </InlineMessage>
    ) : null;
  }
  return null;
}

/** A run of the cloud that failed, below its message, with 「重试」. */
export function CloudTaskFailure({ conversationId, details, retryPending, onRetry }: {
  conversationId: string;
  /** What the model service answered when the message's run failed. */
  details?: UpstreamErrorDetails;
  retryPending?: boolean;
  onRetry: () => void | Promise<boolean | void>;
}) {
  const { t } = useI18n();
  const conversation = useCloudConversationState(conversationId);
  const snapshot = useSyncExternalStore(cloudConnection.subscribe, cloudConnection.getSnapshot);
  const [retrying, setRetrying] = useState(false);
  const retryingRef = useRef(false);
  const retry = async () => {
    if (retryingRef.current || retryPending || cloudConnection.getSnapshot() !== snapshot) return;
    retryingRef.current = true;
    setRetrying(true);
    try {
      await onRetry();
    } finally {
      retryingRef.current = false;
      setRetrying(false);
    }
  };

  if (conversation?.status !== 'failed') return null;
  const reason = conversation.reason && runFailureText(conversation.reason);
  return (
    <div className="max-w-2xl">
      <InlineMessage tone="danger" action={(
        <Button variant="secondary" size="sm" icon={AppIcons.retry} busy={retrying || retryPending}
          onClick={() => void retry()}>
          {t.chat.runRetry}
        </Button>
      )}>
        <div className="flex flex-col gap-1">
          <span>{t.chat.runFailed}</span>
          {reason && <p className="break-words text-ui-sm text-label-secondary">{reason}</p>}
          {details && <RunErrorDetails details={details} />}
        </div>
      </InlineMessage>
    </div>
  );
}

export default function CloudTaskStatus({ conversationId, onArrivedWithoutFocus, composerAnswerRef }: {
  composerAnswerRef?: Ref<ComposerAnswer>;
  conversationId: string;
  onArrivedWithoutFocus?: (question: ArrivedQuestion | null) => void;
}) {
  const { t } = useI18n();
  const conversation = useCloudConversationState(conversationId);
  const needsFolder = useCloudTaskStore((state) => state.needsFolder[conversationId] === true);
  const sentFolder = useChatStore((state) => state.conversationIndex[conversationId]?.workspacePath);
  const originalFolder = conversation?.origin?.path ?? sentFolder;
  const [choosing, setChoosing] = useState(false);
  const chooseFolder = async () => {
    if (choosing) return;
    setChoosing(true);
    try {
      await pickAndWriteBackMissingFolder(cloudConnection, conversationId, t.cloud.chooseSaveLocation);
    } finally {
      setChoosing(false);
    }
  };

  // One at a time: what the run waits for goes before the question where its results go.
  return (
    <div className="mb-2 empty:hidden" data-testid="cloud-task-status">
      {conversation?.status === 'waiting'
        ? <RunState conversation={conversation} onArrivedWithoutFocus={onArrivedWithoutFocus} composerAnswerRef={composerAnswerRef} />
        : needsFolder && (
        <InlineMessage
          tone="warning"
          action={(
            <Button size="sm" variant="primary" busy={choosing} onClick={() => { void chooseFolder(); }}>
              {t.cloud.chooseSaveLocation}
            </Button>
          )}
        >
          {originalFolder ? format(t.cloud.missingFolderPath, { path: originalFolder }) : t.cloud.missingFolderPrompt}
        </InlineMessage>
      )}
    </div>
  );
}
