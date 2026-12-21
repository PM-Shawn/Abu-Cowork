import { registerProject } from '@/core/memdir/projectAccess';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { watch } from '@tauri-apps/plugin-fs';
import { getConversationReader } from '@/core/agent/ports/conversationReader';
import { resolveUnattendedImTarget } from '@/core/im/approvalTarget';
import { outputSender } from '@/core/im/outputSender';
import { getBrowserSignalCursor } from '@/core/observability/browserSignals';
import { hasHeartbeatPlugin } from '@/core/im/pluginRegistry';
import {
  appendBrowserRunReportMessage,
  buildUnattendedBrowserReport,
} from '@/core/observability/browserRunReportEmitter';
import { getI18n } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { useIMChannelStore } from '@/stores/imChannelStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useToastStore } from '@/stores/toastStore';
import { useTriggerStore } from '@/stores/triggerStore';
import type { Trigger, TriggerEventPayload } from '@/types/trigger';
import { notifyTriggerError } from '@/utils/notifications';
import { isTauriEnv } from '@/utils/tauriEnv';
import { createAuthorizationScope, disposeAuthorizationScope } from '@/core/tools/pathSafety';
import { installChannelReader } from './channelReaderPort';
import { installTriggerHost, resolveTriggerBindAddress, type TriggerHost } from './triggerHostPort';
import { resolveTriggerCallbacks } from './triggerPermission';
import { installTriggerStore } from './triggerStorePort';

const DEFAULT_PORT = 18080;

function desktopTriggers({ triggers, pendingAdoptions }: ReturnType<typeof useTriggerStore.getState>): Record<string, Trigger> {
  return Object.fromEntries(Object.entries(triggers).filter(([id]) => !pendingAdoptions[id]));
}

const startHttpSource: TriggerHost['startHttpSource'] = async (handleEvent) => {
  let port: number | null = null;
  const bindAddr = resolveTriggerBindAddress(
    hasHeartbeatPlugin(),
    useSettingsStore.getState().imChannel?.allowLanWebhook,
  );
  try {
    port = await invoke<number>('start_trigger_server', { port: DEFAULT_PORT, bindAddr });
    console.log(`[Trigger] HTTP server started on port ${port}`);
  } catch (error) {
    console.warn('[Trigger] HTTP server start:', error);
    try {
      port = await invoke<number | null>('get_trigger_server_port');
    } catch {
      // The HTTP listener may be unavailable while the other trigger sources stay active.
    }
  }

  const stop = await listen<{ triggerId: string; payload: TriggerEventPayload }>(
    'trigger-http-event',
    ({ payload: { triggerId, payload } }) => {
      handleEvent(triggerId, { data: payload?.data ?? payload ?? {} });
    },
  );
  return { port, stop };
};

const watchFiles: TriggerHost['watchFiles'] = (path, onEvent) => watch(path, (event) => {
  const kind = typeof event.type === 'object' && event.type !== null
    ? Object.keys(event.type)[0]
    : String(event.type);
  if (kind === 'create' || kind === 'modify' || kind === 'remove') {
    onEvent({ type: kind === 'remove' ? 'delete' : kind, paths: Array.isArray(event.paths) ? event.paths : [] });
  }
}, { recursive: true });

const notify: TriggerHost['notify'] = (kind, name, error) => {
  const t = getI18n().trigger;
  const toast = useToastStore.getState().addToast;
  switch (kind) {
    case 'runFailed':
      notifyTriggerError(name);
      toast({ type: 'error', title: t.triggerError.replace('{name}', name), message: error?.slice(0, 100) });
      break;
    case 'outputFailed':
      toast({ type: 'error', title: t.outputPushFailed.replace('{name}', name), message: error?.slice(0, 100) });
      notifyTriggerError(name);
      break;
    case 'outputSent':
      toast({ type: 'success', title: t.outputPushSent.replace('{name}', name) });
      break;
    case 'watchFailed':
      toast({ type: 'error', title: t.triggerError.replace('{name}', name), message: error });
      break;
  }
};

export function installDesktopTriggerPorts(): void {
  installTriggerStore({
    list: () => Object.values(desktopTriggers(useTriggerStore.getState())),
    get: (id) => {
      const { triggers, pendingAdoptions } = useTriggerStore.getState();
      return pendingAdoptions[id] ? undefined : triggers[id];
    },
    upsert: (trigger) => useTriggerStore.getState().upsert(trigger),
    remove: (id) => useTriggerStore.getState().deleteTrigger(id),
    appendRun: (run) => useTriggerStore.getState().appendRun(run),
    updateRun: (id, patch) => useTriggerStore.getState().updateRun(id, patch),
  });
  installChannelReader({
    get: (id) => {
      const channel = useIMChannelStore.getState().channels?.[id];
      if (!channel) return undefined;
      const { name, platform, enabled } = channel;
      return { name, platform, enabled };
    },
    resolveApprovalTarget: resolveUnattendedImTarget,
  });
  installTriggerHost({
    supportsSourceWatchers: isTauriEnv,
    startHttpSource,
    watchFiles,
    watchTriggerChanges: (onChange) => useTriggerStore.subscribe((state, previous) => {
      if (state.triggers !== previous.triggers || state.pendingAdoptions !== previous.pendingAdoptions) {
        onChange(desktopTriggers(state), desktopTriggers(previous));
      }
    }),
    createConversation: async (trigger, workspacePath, title) => {
      if (workspacePath) await registerProject(workspacePath);
      const chat = useChatStore.getState();
      const id = chat.createConversation(workspacePath, {
        triggerId: trigger.id,
        projectId: trigger.projectId,
        skipActivate: true,
      });
      chat.renameConversation(id, title);
      return id;
    },
    readConversation: (id) => getConversationReader().getConversation(id),
    createAuthorizationScope,
    disposeAuthorizationScope,
    resolveTriggerCallbacks,
    getBrowserSignalCursor,
    buildBrowserReport: buildUnattendedBrowserReport,
    appendBrowserReport: appendBrowserRunReportMessage,
    output: outputSender,
    notify,
  });
}
