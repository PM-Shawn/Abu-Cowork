import { Icon } from '@/components/ds/icon';
import { AppIcons } from '@/components/ds/icons';
import { format, useI18n } from '@/i18n';
import type { CloudConversationState } from '@/stores/cloudTaskStore';
import { withAttachmentNames } from '@/utils/fileReference';

/** Above the composer: the messages that went to another computer with the conversation, until that computer has them. */
export default function HandedMessages({ messages }: { messages: CloudConversationState['handedInputs'] }) {
  const { t } = useI18n();
  if (!messages?.length) return null;
  return (
    <div className="flex flex-col items-end gap-1" data-testid="handed-messages">
      {messages.map(({ id, text, deviceName }) => (
        <div key={id} className="flex max-w-3/4 flex-col items-end gap-1">
          <div className="flex max-w-full items-center gap-1 rounded-control bg-fill px-2 py-1">
            <Icon icon={AppIcons.clock} size="sm" className="text-label-tertiary" />
            <span className="truncate text-ui-sm text-label-secondary">{withAttachmentNames(text)}</span>
          </div>
          <p className="text-ui-sm text-label-tertiary">{format(t.cloud.handedToDevice, { deviceName: deviceName ?? t.cloud.otherComputer })}</p>
        </div>
      ))}
    </div>
  );
}
