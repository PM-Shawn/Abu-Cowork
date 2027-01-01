import { createPortSlot } from '@/core/agent/ports/portSlot';
import type { UnattendedImTarget } from '@/core/permissions/unattendedConfirmation';
import type { IMPlatform } from '@/types/im';
import type { TriggerOutput } from '@/types/trigger';

export interface ChannelReader {
  get(channelId: string): { name: string; platform: IMPlatform; enabled: boolean } | undefined;
  resolveApprovalTarget(binding: TriggerOutput): UnattendedImTarget | null;
}

const slot = createPortSlot<ChannelReader | undefined>(() => undefined);

export function installChannelReader(reader: ChannelReader): void {
  slot.set(reader);
}

export function getChannelReader(): ChannelReader {
  const reader = slot.get();
  if (!reader) throw new Error('ChannelReader is not installed');
  return reader;
}
