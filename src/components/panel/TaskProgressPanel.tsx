import { AppIcons } from '@/components/ds/icons';
import { Spinner } from '@/components/ds/spinner';
import { Steps, type Step, type StepStatus } from '@/components/ds/steps';
import { Tag } from '@/components/ds/tag';
import { useTaskExecutionStore } from '@/stores/taskExecutionStore';
import { useChatStore } from '@/stores/chatStore';
import { useI18n } from '@/i18n';
import { useCloudConversationState } from '@/hooks/useConversationMove';
import { useCloudProgress } from '@/hooks/useCloudProgress';
import type { PlannedStep } from '@/types/execution';
import SummarySection from './SummarySection';

const EMPTY_STEPS: PlannedStep[] = [];
const LIVE_CLOUD: ReadonlySet<string> = new Set(['queued', 'running', 'waiting', 'retrying']);

// plannedSteps snapshots are persisted onto chat messages, so a history
// conversation can carry a status from before the union was narrowed
// ('running', 'error'). Those keep their meaning here; anything unknown reads
// as not started.
function toStepStatus(status: string): StepStatus {
  if (status === 'completed') return 'done';
  if (status === 'in_progress' || status === 'running') return 'current';
  if (status === 'error') return 'error';
  return 'pending';
}

/**
 * TaskProgressPanel - Displays AI-reported task plan
 * Shows the reported plan and the tool currently running in a cloud conversation.
 */
export default function TaskProgressPanel() {
  // Get execution scoped to the current active conversation
  const activeConversationId = useChatStore((s) => s.activeConversationId);
  const status = useChatStore(s => activeConversationId ? s.conversations[activeConversationId]?.status : undefined);
  const cloud = useCloudConversationState(activeConversationId);
  const progress = useCloudProgress(activeConversationId, cloud);
  // Stable selector: the latest execution WITH planned steps for this
  // conversation. Binding to the plain latest execution blanked the panel as
  // soon as a follow-up turn ran without report_plan — the plan display is
  // the panel's whole job, so it sticks to the most recent one (falling back
  // to the latest execution so the placeholder still shows for fresh convs).
  const latestExecId = useTaskExecutionStore((s) => {
    if (!activeConversationId) return null;
    let latestId: string | null = null;
    let latestTime = 0;
    let latestPlannedId: string | null = null;
    let latestPlannedTime = 0;
    for (const id in s.executions) {
      const exec = s.executions[id];
      if (exec.conversationId !== activeConversationId) continue;
      if (exec.startTime > latestTime) {
        latestTime = exec.startTime;
        latestId = id;
      }
      if (exec.plannedSteps.length > 0 && exec.startTime > latestPlannedTime) {
        latestPlannedTime = exec.startTime;
        latestPlannedId = id;
      }
    }
    return latestPlannedId ?? latestId;
  });
  // Read plannedSteps from that specific execution (stable reference when empty)
  const inMemoryPlannedSteps = useTaskExecutionStore((s) =>
    latestExecId ? (s.executions[latestExecId]?.plannedSteps ?? EMPTY_STEPS) : EMPTY_STEPS
  );
  const inMemoryLoopId = useTaskExecutionStore((s) =>
    latestExecId ? s.executions[latestExecId]?.loopId : undefined
  );
  const runningLoopId = useTaskExecutionStore(s => {
    if (!activeConversationId || cloud) return;
    const latest = s.getExecutionByConversationId(activeConversationId);
    return latest?.status === 'running' ? latest.loopId : undefined;
  });
  const plannedSteps = progress.reported ?? (inMemoryPlannedSteps.length ? inMemoryPlannedSteps : progress.snapshot ?? EMPTY_STEPS);
  const hasPlannedSteps = plannedSteps.length > 0;
  const planLoopId = plannedSteps === inMemoryPlannedSteps ? inMemoryLoopId : progress.loopId;
  // A run on this computer stays running while it waits for an answer or retries the model. The server
  // names both, and the queue the answered run goes through, as states of their own.
  const running = cloud ? LIVE_CLOUD.has(cloud.status) : status === 'running';
  const isLive = hasPlannedSteps && !!planLoopId && running && planLoopId === (cloud ? cloud.runId : runningLoopId);
  const { t } = useI18n();

  const steps: Step[] = plannedSteps.map((step) => ({
    status: toStepStatus(step.status),
    title: (
      <>
        {step.description}
        {step.owner && (
          <span data-testid="plan-step-owner" className="ml-2 inline-flex align-middle">
            <Tag>@{step.owner}</Tag>
          </span>
        )}
      </>
    ),
  }));

  if (progress.tool) steps.push({ status: 'current', title: progress.tool });

  // The one spinner of the progress area sits in the title row while the run is live.
  const meta = (
    <>
      {hasPlannedSteps && (
        <span className="text-caption text-label-tertiary">
          {plannedSteps.filter((s) => s.status === 'completed').length}/{plannedSteps.length}
        </span>
      )}
      {isLive && <Spinner size="sm" labelHidden label={t.task.running} />}
    </>
  );

  return (
    <SummarySection icon={AppIcons.plan} title={t.panel.progress} meta={meta}>
      {steps.length > 0 ? (
        <Steps label={t.panel.progress} steps={steps} />
      ) : (
        <div className="flex flex-col items-center py-4 text-center">
          <div className="mb-2 flex items-center gap-1">
            <span className="h-2 w-2 rounded-full border border-control-border" />
            <span className="h-px w-4 bg-separator" />
            <span className="h-2 w-2 rounded-full border border-control-border" />
            <span className="h-px w-4 bg-separator" />
            <span className="h-2 w-2 rounded-full border border-control-border" />
          </div>
          <p className="text-ui-sm text-label-tertiary">
            {t.panel.progressEmptyHint}
          </p>
        </div>
      )}
    </SummarySection>
  );
}
