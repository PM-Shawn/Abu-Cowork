import type { SubagentStopReason } from '@/types';
import { format, getI18n } from '@/i18n';

/** The reason shown to the user when the team task stops a member after repeated failures. */
export function dispatchFailureReason(stopReason: SubagentStopReason, missingFiles: readonly string[] = []): string | undefined {
  if (missingFiles.length > 0) return format(getI18n().team.stoppedMissingFiles, { files: missingFiles.join(', ') });
  return stopReason === 'completed' ? undefined : getI18n().toolResult.agent.stopReasonLabel[stopReason];
}
