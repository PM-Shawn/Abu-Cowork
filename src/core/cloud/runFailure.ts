import type { events } from '@abu/protocol';
import type { z } from 'zod';
import { getI18n } from '@/i18n';
import type { TranslationDict } from '@/i18n/types';

export type RunFailureReason = NonNullable<z.output<(typeof events)['run.state']>['reason']>;

const texts: Record<RunFailureReason, (t: TranslationDict['cloud']) => string> = {
  settingsNotSynced: t => t.runFailedSettingsNotSynced,
};

/** What the desktop shows for a cloud run that failed with `reason`, in its interface language. */
export function runFailureText(reason: RunFailureReason): string {
  return texts[reason](getI18n().cloud);
}
