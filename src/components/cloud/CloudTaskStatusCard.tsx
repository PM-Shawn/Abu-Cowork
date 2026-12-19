import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type Ref } from 'react';
import { format, useI18n } from '@/i18n';
import { Button, IconButton } from '@/components/ds/button';
import { AppIcons } from '@/components/ds/icons';
import { Disclosure } from '@/components/ds/disclosure';
import { InlineMessage } from '@/components/ds/inline-message';
import { Spinner } from '@/components/ds/spinner';
import ChangedFilesCard from '@/components/chat/ChangedFilesCard';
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
import { useCloudProgress } from '@/hooks/useCloudProgress';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore, type CloudConversationState } from '@/stores/cloudTaskStore';
import { useRunLocationStore } from '@/stores/runLocationStore';
import { useToastStore } from '@/stores/toastStore';
import { useScheduleStore } from '@/stores/scheduleStore';
import { useTriggerStore } from '@/stores/triggerStore';
import { useSettingsStore } from '@/stores/settingsStore';

const EMPTY_FILES: FileChange[] = [];

function elapsedSeconds(startedAt: number) {
  const now = Date.now() + (cloudConnection.connectionClock()?.correction ?? 0);
  return Math.max(0, Math.floor((now - startedAt) / 1000));
}

function Elapsed({ startedAt }: { startedAt: number }) {
  const [seconds, setSeconds] = useState(() => elapsedSeconds(startedAt));
  useEffect(() => {
    const timer = setInterval(() => setSeconds(elapsedSeconds(startedAt)), 1000);
    return () => clearInterval(timer);
  }, [startedAt]);
  return (
    <span className="shrink-0 font-code text-ui-sm tabular-nums text-label-secondary">
      {String(Math.floor(seconds / 60)).padStart(2, '0')}:{String(seconds % 60).padStart(2, '0')}
    </span>
  );
}

function Running({ localId, conversation }: { localId: string; conversation: CloudConversationState }) {
  const { t } = useI18n();
  const { tool } = useCloudProgress(localId, true);
  const schedules = useScheduleStore(state => state.cloudTasks);
  const triggers = useTriggerStore(state => state.cloudTriggers);
  // Only automation histories currently carry a start time. A list update is not a run start.
  const run = [...Object.values(schedules), ...Object.values(triggers)]
    .map(task => task.runs).flat()
    .find(item => item.status === 'running' && item.conversationId === conversation.id
      && (!conversation.runId || item.id === conversation.runId));
  return (
    <div className="flex items-center justify-between gap-3 rounded-panel border border-separator bg-surface px-3 py-2">
      <div className="min-w-0">
        <Spinner size="sm" labelSize="ui" label={tool ? format(t.cloud.runningStep, { step: tool }) : t.cloud.runningThinking} />
        <p className="text-ui-sm text-label-tertiary">{t.cloud.handedOff}</p>
      </div>
      {run && <Elapsed key={run.startedAt} startedAt={run.startedAt} />}
    </div>
  );
}

function Queued({ count }: { count?: number }) {
  const { t } = useI18n();
  const snapshot = useSyncExternalStore(cloudConnection.subscribe, cloudConnection.getSnapshot);
  const capacity = useCloudTaskStore(state => state.concurrency);
  const limit = capacity && capacity.serverId === snapshot.server?.serverId && capacity.revision === snapshot.revision
    ? capacity.limit : undefined;
  return (
    <InlineMessage tone="info" action={(
      <Button size="sm" variant="plain" onClick={() => useSettingsStore.getState().openSystemSettings('cloud')}>
        {t.cloud.changeConcurrencyAction}
      </Button>
    )}>
      {count === undefined ? t.cloud.queuedShort : limit === undefined
        ? format(t.cloud.queuedAhead, { count }) : format(t.cloud.queuedWithLimit, { count, limit })}
    </InlineMessage>
  );
}

function Ended({ conversation }: { conversation: CloudConversationState }) {
  const { t } = useI18n();
  const unread = useCloudTaskStore(state => state.runHistory[conversation.id]?.unread === true);
  const [visible, setVisible] = useState(unread);
  useEffect(() => {
    if (!unread) return;
    setVisible(true);
    useCloudTaskStore.getState().markRunRead(conversation.id);
  }, [conversation.id, unread]);
  if (conversation.status === 'stopped') {
    return (
      <div role="status" className="rounded-panel border border-separator bg-fill px-3 py-2 text-ui-sm text-label-secondary">
        {t.cloud.runStopped}
      </div>
    );
  }
  if (conversation.status === 'failed') {
    return (
      <InlineMessage tone="danger">
        <div>{t.cloud.runFailed}</div>
        {conversation.reason && <div>{runFailureText(conversation.reason)}</div>}
      </InlineMessage>
    );
  }
  return visible ? (
    <InlineMessage tone="success" action={(
      <IconButton size="sm" icon={AppIcons.close} label={t.common.close} onClick={() => setVisible(false)} />
    )}>
      {t.cloud.runCompleted}
    </InlineMessage>
  ) : null;
}

/**
 * The state of the conversation's run in the cloud: the queue and a wait in the words of the
 * sidebar, the hand-off line while it runs, and its end or failure.
 */
function RunState({ localId, conversation, onArrivedWithoutFocus, composerAnswerRef }: {
  localId: string;
  composerAnswerRef?: Ref<ComposerAnswer>;
  conversation: CloudConversationState;
  onArrivedWithoutFocus?: (question: ArrivedQuestion | null) => void;
}) {
  const { t } = useI18n();
  if (conversation.status === 'queued') {
    return <Queued count={conversation.queuePosition} />;
  }
  if (conversation.status === 'waiting') {
    const { waitingFor, pendingId, pendingRevision, pendingDetail } = conversation;
    if (pendingId && pendingRevision !== undefined && pendingDetail
      && (waitingFor === 'question' || waitingFor === 'outcome')) {
      return (
        <CloudTaskWait
          key={JSON.stringify([conversation.id, waitingFor, pendingId, pendingRevision])}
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
    const reason = waitingFor === 'localStep' && typeof pendingDetail?.reason === 'string'
      ? pendingDetail.reason.trim()
      : null;
    return label ? (
      <InlineMessage tone="warning"
        action={isTakeoverWaitingFor(waitingFor) ? <TakeoverButton conversationId={conversation.id} waitingFor={waitingFor} /> : undefined}>
        {label}
        {reason && <p className="max-h-40 overflow-auto text-ui-sm whitespace-pre-wrap wrap-anywhere text-label">{reason}</p>}
      </InlineMessage>
    ) : null;
  }
  if (conversation.status === 'running') {
    return <Running localId={localId} conversation={conversation} />;
  }
  if (conversation.status === 'retrying') {
    return <InlineMessage tone="warning">{t.cloud.runRetrying}</InlineMessage>;
  }
  if (conversation.status === 'finished' || conversation.status === 'stopped' || conversation.status === 'failed') {
    return <Ended key={conversation.id} conversation={conversation} />;
  }
  return null;
}

/**
 * What a conversation in the cloud shows above the composer (S3, S4, S6, S7; flows 2.2, 2.4): the
 * upload and its failures, the queue, a wait for the person, the hand-off, the end or failure of
 * its run, and the results that
 * came back — the write-back's changed files, the files kept or saved aside, the choice of a
 * folder when the original one is gone, and 「保存到电脑」 for a task without a folder.
 */
export default function CloudTaskStatus({ conversationId, onRunHere, onArrivedWithoutFocus, composerAnswerRef }: {
  composerAnswerRef?: Ref<ComposerAnswer>;
  conversationId: string;
  onArrivedWithoutFocus?: (question: ArrivedQuestion | null) => void;
  /** Runs the message on this computer (「改用这台电脑」), carrying any `/goal` objective. */
  onRunHere: (text: string, goalObjective?: string) => void;
}) {
  const { t } = useI18n();
  const send = useCloudTaskStore((state) => state.sends[conversationId]);
  const conversation = useCloudConversationState(conversationId);
  // A run event may replace the wait before the decision RPC returns. Keep the closing dialog mounted.
  const approval = conversation?.status === 'waiting' && conversation.waitingFor === 'approval'
    && conversation.pendingId && conversation.pendingRevision !== undefined && conversation.pendingDetail
    ? conversation : null;
  const [painted, setPainted] = useState(false);
  const trackApproval = useCallback((button: HTMLButtonElement | null) => setPainted(button !== null), []);
  const [held, setHeld] = useState(approval);
  const sameApproval = approval && held && approval.serverId === held.serverId && approval.id === held.id
    && approval.pendingId === held.pendingId && approval.pendingRevision === held.pendingRevision;
  if (held !== approval && (!painted || sameApproval)) setHeld(approval);
  const needsFolder = useCloudTaskStore((state) => state.needsFolder[conversationId] === true);
  const turns = useCloudTaskStore((state) => state.writeBackTurns[conversationId]);
  const resultFiles = useCloudTaskStore((state) => state.resultFiles[conversationId] ?? EMPTY_FILES);
  const [saving, setSaving] = useState<FileChange | 'all' | null>(null);
  const savingRef = useRef(false);
  const [choosing, setChoosing] = useState(false);
  const [runningHere, setRunningHere] = useState(false);
  const runningHereRef = useRef(false);
  const latestTurn = turns?.at(-1);

  const runHere = async () => {
    if (!send || runningHereRef.current || useCloudTaskStore.getState().sends[conversationId] !== send) return;
    const { messageId, task, goalObjective } = send.request;
    const objective = task.goal?.objective ?? goalObjective;
    runningHereRef.current = true;
    setRunningHere(true);
    try {
      await abandonCloudSend(cloudConnection, conversationId);
      useChatStore.getState().deleteMessagesFrom(conversationId, messageId);
      useRunLocationStore.getState().setLastRunLocation('local');
      if (objective) onRunHere(task.message, objective);
      else onRunHere(task.message);
    } finally {
      runningHereRef.current = false;
      setRunningHere(false);
    }
  };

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
      {send && (send.phase === 'preparing' || send.phase === 'uploading') && (
        <div className="flex items-center gap-2 rounded-panel border border-separator bg-surface px-3 py-2">
          <Spinner
            labelSize="ui"
            size="sm"
            label={send.phase === 'uploading'
              ? format(t.cloud.uploadingProgress, { sent: formatCloudBytes(send.sentBytes), total: formatCloudBytes(send.totalBytes) })
              : t.cloud.uploading}
          />
        </div>
      )}

      {send && (send.phase === 'failed' || send.phase === 'noSpace') && (
        <InlineMessage
          tone="danger"
          action={(
            <div className="flex items-center gap-2">
              {send.phase === 'failed' && (
                <Button
                  size="sm"
                  variant="secondary"
                  busy={runningHere}
                  onClick={() => { void sendCloudTaskFromConversation(cloudConnection, conversationId, send.request); }}
                >
                  {t.cloud.retryUpload}
                </Button>
              )}
              <Button size="sm" variant="secondary" busy={runningHere} onClick={() => { void runHere(); }}>
                {t.cloud.useThisComputer}
              </Button>
            </div>
          )}
        >
          {send.phase === 'noSpace' && send.neededBytes !== undefined && send.freeBytes !== undefined
            ? format(t.cloud.notEnoughSpace, { needed: formatCloudBytes(send.neededBytes), free: formatCloudBytes(send.freeBytes) })
            : format(t.cloud.uploadFailed, { reason: cloudSendFailureReason(t, send.failure) })}
        </InlineMessage>
      )}

      {held && <CloudTaskWait
        key={JSON.stringify([held.serverId, held.id, held.pendingId, held.pendingRevision])}
        cancelRef={trackApproval}
        active={approval === held}
        conversation={held}
        kind="approval"
        id={held.pendingId!}
        revision={held.pendingRevision!}
        detail={held.pendingDetail!}
      />}
      {conversation && !approval && <RunState localId={conversationId} conversation={conversation} onArrivedWithoutFocus={onArrivedWithoutFocus} composerAnswerRef={composerAnswerRef} />}

      {needsFolder && (
        <InlineMessage
          tone="warning"
          action={(
            <Button size="sm" variant="secondary" busy={choosing} onClick={() => { void chooseFolder(); }}>
              {t.cloud.chooseSaveLocation}
            </Button>
          )}
        >
          {t.cloud.missingFolderPrompt}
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
