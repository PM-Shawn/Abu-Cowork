import { createPortSlot } from '@/core/agent/ports/portSlot';
import type { ConversationReader } from '@/core/agent/ports/conversationReader';
import type { outputSender } from '@/core/im/outputSender';
import type { getBrowserSignalCursor } from '@/core/observability/browserSignals';
import type { createAuthorizationScope, disposeAuthorizationScope } from '@/core/tools/pathSafety';
import type {
  appendBrowserRunReportMessage,
  buildUnattendedBrowserReport,
} from '@/core/observability/browserRunReportEmitter';
import type { Trigger, TriggerEventPayload } from '@/types/trigger';
import type { resolveTriggerCallbacks } from './triggerPermission';

export interface TriggerHost {
  supportsSourceWatchers(): boolean;
  startHttpSource(
    handleEvent: (id: string, payload: TriggerEventPayload) => void,
  ): Promise<{ port: number | null; stop: () => void }>;
  watchFiles(
    path: string,
    onEvent: (event: { type: 'create' | 'modify' | 'delete'; paths: string[] }) => void,
  ): Promise<() => void>;
  watchTriggerChanges(
    onChange: (current: Record<string, Trigger>, previous: Record<string, Trigger>) => void,
  ): () => void;
  createConversation(trigger: Trigger, workspacePath: string | null, title: string): string | Promise<string>;
  readConversation: ConversationReader['getConversation'];
  createAuthorizationScope: typeof createAuthorizationScope;
  disposeAuthorizationScope: typeof disposeAuthorizationScope;
  resolveTriggerCallbacks: typeof resolveTriggerCallbacks;
  getBrowserSignalCursor: typeof getBrowserSignalCursor;
  buildBrowserReport: typeof buildUnattendedBrowserReport;
  appendBrowserReport: typeof appendBrowserRunReportMessage;
  output: Pick<typeof outputSender, 'buildMessage' | 'send'>;
  notify(kind: 'runFailed' | 'outputFailed' | 'outputSent' | 'watchFailed', name: string, error?: string): void;
}

const slot = createPortSlot<TriggerHost | undefined>(() => undefined);

export function installTriggerHost(host: TriggerHost): void {
  slot.set(host);
}

export function getTriggerHost(): TriggerHost {
  const host = slot.get();
  if (!host) throw new Error('TriggerHost is not installed');
  return host;
}

/** LAN access requires a plugin that uses it and an explicit user opt-in. */
export function resolveTriggerBindAddress(
  hasHeartbeatPlugin: boolean,
  allowLanWebhook: unknown,
): '0.0.0.0' | '127.0.0.1' {
  return hasHeartbeatPlugin && allowLanWebhook === true ? '0.0.0.0' : '127.0.0.1';
}
