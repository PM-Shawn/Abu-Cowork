import type { ConfirmOptions } from '@/components/ds/confirm-context';
import { placeRecords } from '@/core/cloud/conversationDeletion';
import type { LocalTask } from '@/core/cloud/operations';
import { placeOfRun, type RanInPlace } from '@/core/cloud/ranIn';
import type { TranslationDict } from '@/i18n/types';
import { withAttachmentNames } from '@/utils/fileReference';

/** The message was taken back from a place where it may have run. */
export const ranBefore = ({ record }: LocalTask): boolean => record !== undefined && record.fact !== 'never';

export function mayHaveRunText(t: TranslationDict, where: RanInPlace['where']): string {
  return { here: t.cloud.mayHaveRun, cloud: t.cloud.mayHaveRunInCloud, elsewhere: t.cloud.mayHaveRunElsewhere }[where];
}

/** The question before a message of `conversationId` that may have run in `ranIn` is sent once more. */
export const sendAgainQuestion = (t: TranslationDict, words: string, conversationId: string, ranIn: string | undefined): ConfirmOptions => ({
  title: t.cloud.retryStepConfirmTitle,
  message: `${mayHaveRunText(t, placeOfRun(conversationId, ranIn, placeRecords()).where)}\n${withAttachmentNames(words)}`,
  confirmLabel: t.cloud.retryStep,
});
