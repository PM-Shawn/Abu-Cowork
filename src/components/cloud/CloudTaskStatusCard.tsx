import { useRef, useState, useSyncExternalStore, type Ref } from 'react';
import { deviceToolLabel } from '@/utils/toolLabels';
import { format, useI18n } from '@/i18n';
import { Button } from '@/components/ds/button';
import { useConfirm } from '@/components/ds/confirm-context';
import { AppIcons } from '@/components/ds/icons';
import { Disclosure } from '@/components/ds/disclosure';
import { InlineMessage } from '@/components/ds/inline-message';
import ChangedFilesCard from '@/components/chat/ChangedFilesCard';
import RunErrorDetails from '@/components/chat/RunErrorDetails';
import type { ArrivedQuestion, ComposerAnswer } from '@/components/chat/UserQuestionDock';
import CloudTaskWait from './CloudTaskWait';
import TakeoverButton from './TakeoverButton';
import { cloudConnection } from '@/core/cloud/connection';
import { isTakeoverWaitingFor } from '@/core/cloud/takeover';
import { runFailureText } from '@/core/cloud/runFailure';
import {
  abandonCloudSend,
  cloudRunStatusLabel,
  cloudSendFailureReason,
  formatCloudBytes,
  pickAndSaveResultFiles,
  pickAndWriteBackMissingFolder,
  sendCloudTaskFromConversation,
} from '@/core/cloud/cloudTaskRuntime';
import type { FileChange } from '@/core/cloud/uploadRecords';
import { useCloudConversationState } from '@/hooks/useConversationMove';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore, type CloudConversationState } from '@/stores/cloudTaskStore';
import { useRunLocationStore } from '@/stores/runLocationStore';
import { useToastStore } from '@/stores/toastStore';
import type { UpstreamErrorDetails } from '@/types';

const EMPTY_FILES: FileChange[] = [];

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

export function CloudTaskFailure({ conversationId, details, followUpId, retryPending, onRunHere, onRetry }: {
  conversationId: string;
  /** What the model service answered when the message's run failed. */
  details?: UpstreamErrorDetails;
  followUpId?: string;
  retryPending?: boolean;
  onRetry: () => void | Promise<boolean | void>;
  /** Runs the message on this computer (「改用这台电脑」), carrying any `/goal` objective. */
  onRunHere: (text: string, goalObjective?: string) => void | Promise<void>;
}) {
  const { t } = useI18n();
  const send = useCloudTaskStore(state => followUpId ? state.followUps[conversationId]?.[followUpId] : state.sends[conversationId]);
  const conversation = useCloudConversationState(conversationId);
  const snapshot = useSyncExternalStore(cloudConnection.subscribe, cloudConnection.getSnapshot);
  const retryUnavailable = retryPending || (!!send?.record && !send.followUp
    && (snapshot.status !== 'connected' || snapshot.server?.serverId !== send.record.serverId));
  const confirm = useConfirm();
  const confirmRepeat = () => confirm({ title: t.cloud.retryStepConfirmTitle, message: t.cloud.mayHaveRun, confirmLabel: t.cloud.retryStep });
  const [runningHere, setRunningHere] = useState(false);
  const runningHereRef = useRef(false);
  const retry = async () => {
    if (runningHereRef.current || retryUnavailable || cloudConnection.getSnapshot() !== snapshot) return;
    runningHereRef.current = true;
    setRunningHere(true);
    try {
      if (send && !send.followUp) await sendCloudTaskFromConversation(cloudConnection, conversationId, send.request);
      else await onRetry();
    } finally {
      runningHereRef.current = false;
      setRunningHere(false);
    }
  };

  const runHere = async () => {
    if (!send || runningHereRef.current || (send.followUp && retryPending)) return;
    const { messageId, task, goalObjective } = send.request;
    const objective = task.goal?.objective ?? goalObjective;
    runningHereRef.current = true;
    setRunningHere(true);
    try {
      if (send.followUp) {
        if (send.followUp.mayHaveRun && !await confirmRepeat()) return;
        const store = useCloudTaskStore.getState();
        if (store.followUps[conversationId]?.[messageId] !== send) return;
      } else {
        if (useCloudTaskStore.getState().sends[conversationId] !== send) return;
        if (!await abandonCloudSend(cloudConnection, conversationId, confirmRepeat)) return;
        useChatStore.getState().deleteMessagesFrom(conversationId, messageId);
      }
      useRunLocationStore.getState().setLastRunLocation('local');
      if (objective) await onRunHere(task.message, objective);
      else await onRunHere(task.message);
    } finally {
      runningHereRef.current = false;
      setRunningHere(false);
    }
  };

  if (send ? send.phase !== 'failed' && send.phase !== 'noSpace' : conversation?.status !== 'failed') return null;
  const reason = send
    ? send.phase === 'noSpace' && send.neededBytes !== undefined && send.freeBytes !== undefined
      ? format(t.cloud.notEnoughSpace, { needed: formatCloudBytes(send.neededBytes), free: formatCloudBytes(send.freeBytes) })
      : send.followUp?.mayHaveRun ? t.cloud.mayHaveRun : cloudSendFailureReason(t, send.failure)
    : conversation?.reason && runFailureText(conversation.reason);
  return (
    <div className="max-w-2xl">
      <InlineMessage tone="danger" action={(
        <div className="flex items-center gap-2">
          <Button variant="secondary" size="sm" icon={AppIcons.retry} busy={runningHere || retryUnavailable}
            onClick={() => void retry()}>
            {t.chat.runRetry}
          </Button>
          {send && <Button size="sm" variant="secondary" busy={runningHere || (!!send.followUp && (!!retryPending || !send.followUp.dataEpoch))} onClick={() => { void runHere(); }}>
            {t.cloud.useThisComputer}
          </Button>}
        </div>
      )}>
        <div className="flex flex-col gap-1">
          <span>{t.chat.runFailed}</span>
          {reason && <p className="break-words text-ui-sm text-label-secondary">{reason}</p>}
          {!send && details && <RunErrorDetails details={details} />}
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
  const turns = useCloudTaskStore((state) => state.writeBackTurns[conversationId]);
  const resultFiles = useCloudTaskStore((state) => state.resultFiles[conversationId] ?? EMPTY_FILES);
  const [saving, setSaving] = useState<FileChange | 'all' | null>(null);
  const savingRef = useRef(false);
  const [choosing, setChoosing] = useState(false);
  const latestTurn = turns?.at(-1);
  const chooseFolder = async () => {
    if (choosing) return;
    setChoosing(true);
    try {
      await pickAndWriteBackMissingFolder(cloudConnection, conversationId, t.cloud.chooseSaveLocation);
    } finally {
      setChoosing(false);
    }
  };

  const saveFiles = async (selection: FileChange | 'all') => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(selection);
    try {
      const all = selection === 'all';
      const saved = await pickAndSaveResultFiles(cloudConnection, conversationId, all ? resultFiles : [selection],
        all ? t.cloud.saveAll : t.cloud.saveToComputer);
      if (saved) useToastStore.getState().addToast({
        type: 'success', title: all ? format(t.cloud.savedResults, { count: saved.length }) : format(t.cloud.savedFileNotice, { name: saved[0] }),
      });
    } finally {
      savingRef.current = false;
      setSaving(null);
    }
  };

  return (
    <div className="mb-2 space-y-2 empty:hidden" data-testid="cloud-task-status">
      {conversation && <RunState conversation={conversation} onArrivedWithoutFocus={onArrivedWithoutFocus} composerAnswerRef={composerAnswerRef} />}

      {needsFolder && (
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

      {latestTurn && (
        <div className="space-y-2" data-testid="cloud-write-back">
          {latestTurn.loopId && <ChangedFilesCard conversationId={conversationId} loopId={latestTurn.loopId} />}
          {Object.entries(latestTurn.asideNames).map(([path, asideName]) => (
            <InlineMessage key={`aside:${path}`} tone="info">
              {format(t.cloud.savedAsideNotice, { name: path, aside: asideName })}
            </InlineMessage>
          ))}
          {latestTurn.keptFiles.map((path) => (
            <InlineMessage key={`kept:${path}`} tone="info">
              {format(t.cloud.keptFileNotice, { name: path })}
            </InlineMessage>
          ))}
          {latestTurn.excluded && latestTurn.excluded.length > 0 && (
            <div className="rounded-panel border border-separator bg-surface px-3 py-2">
              <Disclosure title={format(t.cloud.notWrittenBackCount, { count: latestTurn.excluded.length })}>
                <ul className="space-y-1 text-ui-sm text-label-secondary">
                  {latestTurn.excluded.map((item) => (
                    <li key={item.name}>
                      <div title={item.name} className="truncate font-code text-mono">{item.name}</div>
                      {item.reason === 'nameConflict' && <div>{t.cloud.excludedNameConflict}</div>}
                    </li>
                  ))}
                </ul>
              </Disclosure>
            </div>
          )}
        </div>
      )}

      {resultFiles.length > 1 && (
        <div className="flex items-center justify-between gap-3 text-ui text-label">
          {format(t.cloud.resultCount, { count: resultFiles.length })}
          <Button size="sm" variant="secondary" busy={saving === 'all'} disabled={!!saving && saving !== 'all'} onClick={() => { void saveFiles('all'); }}>
            {t.cloud.saveAll}
          </Button>
        </div>
      )}
      {resultFiles.length > 0 && (
        <ul className="max-h-48 divide-y divide-separator overflow-y-auto rounded-panel border border-separator bg-surface" aria-label={t.cloud.saveToComputer}>
          {resultFiles.map((file) => (
            <li key={file.path} className="flex items-center gap-3 px-3 py-2 text-ui-sm text-label">
              <span className="min-w-0 flex-1 truncate" title={file.path}>{file.path}</span>
              <span className="shrink-0 text-label-tertiary">{formatCloudBytes(file.size)}</span>
              <Button size="sm" variant="secondary" busy={saving === file} disabled={!!saving && saving !== file} onClick={() => { void saveFiles(file); }}>
                {t.cloud.saveToComputer}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
