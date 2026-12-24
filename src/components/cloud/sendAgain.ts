import type { ConfirmOptions } from '@/components/ds/confirm-context';
import type { LocalTask } from '@/core/cloud/operations';
import type { TranslationDict } from '@/i18n/types';

/** The message was taken back from a place where it may have run. */
export const ranBefore = ({ record }: LocalTask): boolean => record !== undefined && record.fact !== 'never';

/** The question before a message that may have run is sent once more. */
export const sendAgainQuestion = (t: TranslationDict, words: string): ConfirmOptions => ({
  title: t.cloud.retryStepConfirmTitle, message: `${t.cloud.mayHaveRun}\n${words}`, confirmLabel: t.cloud.retryStep,
});
