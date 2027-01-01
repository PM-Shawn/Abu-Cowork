import { runFailureReason } from '@abu/protocol';
import type { z } from 'zod';
import { getI18n } from '@/i18n';
import type { TranslationDict } from '@/i18n/types';

export type RunFailureReason = z.output<typeof runFailureReason>;

const texts: Record<RunFailureReason, (t: TranslationDict['cloud']) => string> = {
  writableLimit: t => t.writableLimit,
  lowSpace: t => t.management.low,
  workspaceUnreadable: t => t.workspaceUnreadable,
  settingsNotSynced: t => t.runFailedSettingsNotSynced,
  noModelConfigured: t => t.runFailedNoModelConfigured,
  eventTooLarge: t => t.runFailedEventTooLarge,
  eventQueueFull: t => t.runFailedEventQueueFull,
  watchPermissionDenied: t => t.runFailedWatchPermissionDenied,
  watchLimitReached: t => t.runFailedWatchLimitReached,
  watchTooLarge: t => t.runFailedWatchTooLarge,
  restoredElsewhere: t => t.runStoppedRestoredElsewhere,
  environmentLost: t => t.runFailedEnvironmentLost,
  teamUnavailable: t => t.runFailedTeamUnavailable,
};

/** What the desktop shows for a cloud run that failed with `reason`, in its interface language. */
export function runFailureText(reason: RunFailureReason): string {
  return texts[reason](getI18n().cloud);
}

/** Why a run could not be prepared, as a sentence among others; empty when the server named no reason the desktop knows. */
export function preparationReason(error: string): string {
  const reason = runFailureReason.safeParse(error);
  if (!reason.success) return '';
  return reason.data === 'lowSpace' ? getI18n().cloud.serverSpaceLow : runFailureText(reason.data);
}

/** The error of an automation run as shown in its history: a reason the server named, or its own words. */
export function automationErrorText(error: string): string {
  const reason = runFailureReason.safeParse(error);
  return reason.success ? runFailureText(reason.data) : error.slice(0, 30);
}
