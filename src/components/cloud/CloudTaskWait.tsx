import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode, type Ref } from 'react';
import { RpcErrorCode } from '@abu/protocol';
import { z } from 'zod';
import { focusComposerFromWindow } from '@/components/chat/composerFocus';
import { userIsWritingAMessage } from '@/components/chat/composerActivity';
import { QuestionDock, type ArrivedQuestion, type ComposerAnswer } from '@/components/chat/UserQuestionDock';
import { Button } from '@/components/ds/button';
import { useConfirm } from '@/components/ds/confirm-context';
import { Disclosure } from '@/components/ds/disclosure';
import { Spinner } from '@/components/ds/spinner';
import { StatusIcon } from '@/components/ds/status-icon';
import { InlineMessage } from '@/components/ds/inline-message';
import { Settling } from '@/components/ds/settling';
import { FOCUS_RING } from '@/components/ds/styles';
import { isConnectionLoss } from '@/core/cloud/bridge';
import { CloudRpcError } from '@/core/cloud/client';
import { cloudConnection, type CloudSnapshot } from '@/core/cloud/connection';
import { isCurrentCloudConnection } from '@/core/cloud/currentConnection';
import { analyzeCommand } from '@/core/tools/commandSafety';
import { TOOL_NAMES } from '@/core/tools/toolNames';
import { useI18n, type TranslationDict } from '@/i18n';
import { cn } from '@/lib/utils';
import { useCloudTaskStore, type CloudConversationState } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';
import { deviceToolLabel, getToolLabel, parseMCPToolName } from '@/utils/toolLabels';

const questionPayload = z.object({
  confirm: z.boolean().optional(),
  questions: z.array(z.object({
    header: z.string(),
    question: z.string(),
    multiSelect: z.boolean(),
    options: z.array(z.object({ label: z.string(), description: z.string().optional() })),
  })).min(1),
});

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

const requestText = /https?:\/\/|^(?:GET|POST|PUT|PATCH|DELETE)\s/i;
const commandText = /^(?:\$ |curl |sudo |rm |bash |sh |powershell |cmd |git |npm |python3? )/i;

function waitHint(item: CloudConversationState, snapshot: CloudSnapshot, cloud: TranslationDict['cloud']) {
  if (snapshot.status === 'connecting' || snapshot.status === 'loading') return cloud.connecting;
  if (snapshot.status === 'offline') return cloud.approvalOffline;
  if (snapshot.status !== 'connected' || !snapshot.server || (item.serverId && item.serverId !== snapshot.server.serverId)) {
    return cloud.waitUnavailable;
  }
  if (item.pendingResponse === 'offline' || (item.serverId && item.listRevision !== snapshot.revision)) return cloud.waitReading;
}

function approvalAction(toolName: string, locale: string, { cloud, task }: Pick<TranslationDict, 'cloud' | 'task'>) {
  const device = deviceToolLabel(toolName, locale);
  if (device) return device;
  const tool = parseMCPToolName(toolName);
  if (tool) {
    const labels = cloud.approvalBrowserAction;
    if (tool.serverName === 'abu-browser' && Object.hasOwn(labels, tool.actualToolName)) {
      return labels[tool.actualToolName as keyof typeof labels];
    }
    return cloud.externalAction;
  }
  const { label } = getToolLabel(toolName, {}, locale);
  // A tool with no name of its own is a step of some outside service.
  return label === task.toolFallback ? cloud.externalAction : label;
}

function TechnicalText({ value, scrollable }: { value: string; scrollable?: boolean }) {
  return <pre className={cn('rounded-control bg-code px-2 py-1.5 font-code text-ui-sm whitespace-pre-wrap break-all text-label',
    scrollable && 'max-h-40 overflow-auto')}><code>{value}</code></pre>;
}

function ApprovalDetails({ children, titleId }: { children: ReactNode; titleId: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [scrolls, setScrolls] = useState(false);
  useLayoutEffect(() => {
    const box = ref.current!;
    const measure = () => setScrolls(box.scrollHeight > box.clientHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    observer.observe(box.firstElementChild!);
    return () => observer.disconnect();
  }, []);
  return (
    <div ref={ref} className={cn('max-h-40 overflow-y-auto', scrolls && cn('rounded-control', FOCUS_RING))}
      {...(scrolls && { role: 'group', tabIndex: 0, 'aria-labelledby': titleId })}>
      <div className="space-y-2.5">{children}</div>
    </div>
  );
}

function WaitCard({ name, title, titleId, description, danger, offline, announce, children }: {
  titleId?: string;
  name: string; title: string; description: string; danger?: boolean; offline?: boolean;
  announce?: (question: ArrivedQuestion | null) => void; children: ReactNode;
}) {
  const card = useRef<HTMLDivElement>(null);
  const arrival = useRef({ title, description, announce });
  useEffect(() => {
    const item = arrival.current;
    const node = card.current!;
    if (userIsWritingAMessage() || document.querySelector('[data-ds-layer]:not([hidden])')) {
      item.announce?.({ header: item.title, question: item.description });
      return () => item.announce?.(null);
    }
    const button = node.querySelector<HTMLButtonElement>('[data-wait-focus]')!;
    (button.disabled ? node : button).focus({ focusVisible: true });
  }, []);
  // Its buttons wait for the server's list: the card keeps the focus for them meanwhile.
  useLayoutEffect(() => {
    const node = card.current!;
    const active = document.activeElement;
    if (offline && node.contains(active) && active?.matches('button:disabled')) {
      node.focus({ focusVisible: true });
    } else if (!offline && active === node) {
      node.querySelector<HTMLButtonElement>('[data-wait-focus]')!.focus({ focusVisible: true });
    }
  }, [offline]);
  return (
    <Settling ref={card} tabIndex={-1} role="group" aria-label={name} settleKey={offline}
      className="space-y-2.5 rounded-panel border border-warning bg-surface px-3.5 py-3 outline-none focus-visible:ring-2 focus-visible:ring-focus">
      <div id={titleId} className="flex items-center gap-2 text-ui font-medium text-label">
        <StatusIcon tone={danger ? 'danger' : 'warning'} size="md" />
        {title}
      </div>
      {children}
    </Settling>
  );
}

function DecisionProgress() {
  const { t } = useI18n();
  const [show, setShow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setShow(true), 300);
    return () => clearTimeout(timer);
  }, []);
  return show ? <Spinner size="sm" label={t.common.loading} labelHidden /> : null;
}

export default function CloudTaskWait({ conversation, kind, id, revision, detail, onArrivedWithoutFocus, composerAnswerRef }: {
  composerAnswerRef?: Ref<ComposerAnswer>;
  conversation: CloudConversationState;
  kind: 'approval' | 'question' | 'outcome';
  id: string;
  revision: number;
  detail: Record<string, unknown>;
  onArrivedWithoutFocus?: (question: ArrivedQuestion | null) => void;
}) {
  const { t, locale } = useI18n();
  const confirm = useConfirm();
  const titleId = useId();
  const [decision, setDecision] = useState<boolean>();
  const retryButton = useRef<HTMLButtonElement>(null);
  const snapshot = useSyncExternalStore(cloudConnection.subscribe, cloudConnection.getSnapshot);
  const busy = conversation.pendingResponse === 'busy';
  const hint = waitHint(conversation, snapshot, t.cloud);
  const offline = hint !== undefined;
  const notice = offline && <p className="text-ui-sm text-label-secondary">{hint}</p>;
  const handled = conversation.pendingResponse === 'handled';
  useEffect(() => {
    if (!handled) return () => { focusComposerFromWindow(); };
  }, [handled]);
  useEffect(() => {
    if (snapshot.status !== 'connected') return;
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
  }, [conversation.id, id, kind, revision, snapshot, t.cloud.alreadyHandled]);
  const respond = async (send: (clientRequestId: string) => Promise<unknown>) => {
    const isCurrent = () => isCurrentCloudConnection(cloudConnection.getSnapshot(), snapshot.server, snapshot.revision);
    if (offline || busy || !isCurrent()) return;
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
      setPendingResponse(conversation, disconnected ? 'offline' : undefined);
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

  if (handled) return <InlineMessage tone="info">{t.cloud.alreadyHandled}</InlineMessage>;
  if (kind === 'approval') {
    const decide = (allow: boolean) => {
      if (offline || busy || cloudConnection.getSnapshot() !== snapshot) return;
      setDecision(allow);
      void respond((clientRequestId) => cloudConnection.call('approvals.decide', { approvalId: id, revision, allow, clientRequestId }));
    };
    const { command, toolName, summary, reason } = detail;
    const analysis = text(command) ? analyzeCommand(command) : undefined;
    const danger = detail.level === 'danger' || detail.level === 'block' || detail.highRisk === true
      || toolName === TOOL_NAMES.DELETE_FILE || detail.overwrite === true || analysis?.level === 'danger' || analysis?.level === 'block'
      || (text(command) && /^\s*(?:rm|del|erase|remove-item|rmdir)\s/i.test(command));
    const title = danger ? t.commandConfirm.titleDanger : t.cloud.waitingApproval;
    const fields = new Map<string, string>();
    const add = (value: unknown, label: string) => { if (text(value)) fields.set(value, label); };
    add(command, t.cloud.approvalCommand);
    add(detail.path, t.cloud.approvalPath);
    add(detail.topSite, t.cloud.approvalTopSite);
    add(detail.site, text(detail.topSite) ? t.cloud.approvalFrameSite : t.cloud.approvalSite);
    add(detail.url, t.cloud.approvalSite);
    if (Array.isArray(detail.files)) for (const path of detail.files) add(path, t.cloud.approvalPath);
    add(detail.cwd ?? detail.workspacePath ?? detail.folder, t.cloud.approvalFolder);
    if (toolName === 'read_device_file' && summary !== toolName) add(summary, t.cloud.approvalPath);
    const action = text(summary) && summary !== toolName && summary !== 'approval' && summary !== reason && !fields.has(summary)
      ? summary : text(toolName) && !text(command) ? approvalAction(toolName, locale, t) : undefined;
    const warning = text(reason) && reason !== toolName && !fields.has(reason) ? reason
      : detail.overwrite === true ? t.cloud.approvalOverwrite
      : toolName === TOOL_NAMES.DELETE_FILE ? t.cloud.approvalDelete
      : danger && analysis?.reason;
    return (
      <WaitCard name={t.cloud.waitingApproval} title={title} titleId={titleId} danger={danger} offline={offline} announce={onArrivedWithoutFocus}
        description={[action, ...fields.keys(), warning].filter(text).join('\n')}>
        <ApprovalDetails titleId={titleId}>
          {action && <p className="text-ui-sm wrap-anywhere text-label-secondary">{action}</p>}
          {Array.from(fields, ([value, label]) => (
            <div key={value} className="space-y-1 text-ui-sm text-label-secondary">{label}<TechnicalText value={value} /></div>
          ))}
          {warning && <InlineMessage tone={danger ? 'danger' : 'warning'}>{warning}</InlineMessage>}
        </ApprovalDetails>
        {notice}
        <div className="flex flex-wrap justify-end gap-2">
          <Button data-wait-focus="" size="sm" variant="secondary" aria-label={t.cloud.deny} busy={busy} disabled={offline} onClick={() => decide(false)}>
            {busy && decision === false && <DecisionProgress />}{t.cloud.deny}
          </Button>
          <Button size="sm" variant={danger ? 'danger' : 'primary'} aria-label={t.cloud.allowOnce} busy={busy} disabled={offline} onClick={() => decide(true)}>
            {busy && decision === true && <DecisionProgress />}{t.cloud.allowOnce}
          </Button>
        </div>
      </WaitCard>
    );
  }
  if (kind === 'question') {
    return <>
      {notice}
      <QuestionDock
        composerAnswerRef={composerAnswerRef}
        payload={questionPayload.parse(detail.payload)}
        busy={busy || offline}
        onArrivedWithoutFocus={onArrivedWithoutFocus}
        onAnswer={({ answers }) => {
          const answer = answers.length === 1
            ? answers[0].selected.join(t.toolResult.listSeparator)
            : JSON.stringify(answers.map((item) => item.selected));
          void respond((clientRequestId) =>
            cloudConnection.call('questions.answer', { questionId: id, revision, answer, clientRequestId }));
        }}
      />
    </>;
  }
  const resolve = (choice: 'completed' | 'retry' | 'stop') => void respond((clientRequestId) =>
    cloudConnection.call('outcomes.resolve', { opId: id, revision, choice, clientRequestId }));
  const retry = async () => {
    const agreed = await confirm({
      title: t.cloud.retryStepConfirmTitle, message: t.cloud.retryStepConfirmMessage, confirmLabel: t.cloud.retryStep,
    });
    if (agreed && retryButton.current && cloudConnection.getSnapshot() === snapshot) resolve('retry');
  };
  const raw = z.string().parse(detail.userText);
  const request = requestText.test(raw);
  const generated = text(detail.toolName) && (raw === detail.toolName || raw.startsWith(detail.toolName + ' '));
  const technical = request || generated || detail.toolName === TOOL_NAMES.RUN_COMMAND || commandText.test(raw);
  const summary = text(detail.summary) && detail.summary !== raw && detail.summary !== detail.toolName
    && !requestText.test(detail.summary) && !commandText.test(detail.summary)
    ? detail.summary : !technical ? raw : request ? t.cloud.externalRequest : t.cloud.externalAction;
  return (
    <WaitCard name={t.cloud.waitingOutcome} title={t.cloud.waitingOutcome} offline={offline} description={summary} announce={onArrivedWithoutFocus}>
      <p className="text-ui-sm text-label-secondary">{t.cloud.waitingOutcomeHint}</p>
      <p className="max-h-40 overflow-auto text-ui-sm whitespace-pre-wrap wrap-anywhere text-label-secondary">{summary}</p>
      {technical && <Disclosure title={t.cloud.viewTechDetails}><TechnicalText value={raw} scrollable /></Disclosure>}
      <p className="text-ui-sm text-label-secondary">{t.cloud.outcomeStopHint}</p>
      {notice}
      <div className="flex flex-wrap items-center gap-2">
        <Button data-wait-focus="" size="sm" variant="primary" busy={busy} disabled={offline} onClick={() => resolve('completed')}>{t.cloud.confirmCompleted}</Button>
        <Button ref={retryButton} size="sm" variant="secondary" busy={busy} disabled={offline} onClick={() => void retry()}>{t.cloud.retryStep}</Button>
        <Button className="ml-auto" size="sm" variant="plain" busy={busy} disabled={offline} onClick={() => resolve('stop')}>{t.cloud.stopTask}</Button>
      </div>
    </WaitCard>
  );
}
