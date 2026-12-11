import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { methods } from '@abu/protocol';
import type { CloudClient } from './client';
import { createLocalStepExecutor, executeDeviceTool } from './localStepExecutor';
// The server names a conversation moved back from a cloud task by the task's id.
import { localConversationId } from './handoffStore';

export interface RemoteControlState { allowRemoteControl: boolean }
interface RemoteControlActions { setAllowRemoteControl(allowed: boolean): void }

export const useRemoteControlStore = create<RemoteControlState & RemoteControlActions>()(persist(set => ({
  allowRemoteControl: false,
  setAllowRemoteControl: allowRemoteControl => set({ allowRemoteControl }),
}), {
  name: 'abu-cloud-remote-control', version: 1,
  partialize: ({ allowRemoteControl }) => ({ allowRemoteControl }),
}));

export function watchRemoteControl(client: CloudClient, deviceId: string, serverId: string): () => void {
  const allowed = () => useRemoteControlStore.getState().allowRemoteControl === true;
  let consent = new AbortController();
  const executor = createLocalStepExecutor({ serverId, deviceId, allowed, execute: (params, confirm, signal, beforeExecution) =>
    executeDeviceTool(params, confirm, AbortSignal.any([signal, consent.signal]), beforeExecution) });
  const offRequest = client.onDeviceRequest('localStep.run', executor.invoke);
  const offFinished = client.onDeviceRunFinished(executor.releaseRun);
  const offDenied = client.onDeviceStepDenied(executor.deny);
  const check = (signal: AbortSignal) => {
    signal.throwIfAborted();
    if (!allowed()) throw new Error('Remote control is disabled on this computer');
  };
  const currentConsent = () => {
    check(consent.signal);
    return consent.signal;
  };
  const local = async (id: string, signal: AbortSignal) => {
    check(signal);
    const { useChatStore } = await import('@/stores/chatStore');
    const { useHandoffStore } = await import('./handoff');
    const chat = useChatStore.getState();
    await chat.loadConversation(id);
    const conversation = useChatStore.getState().conversations[id];
    const phase = useHandoffStore.getState().conversations[id];
    if (!conversation || conversation.readOnly || (phase && phase !== 'device')) throw new Error('Conversation is unavailable on this computer');
    check(signal);
  };
  const send = async (id: string, message: string, signal: AbortSignal) => {
    const runner = await import('@/core/agent/agentLoopRunner');
    await local(id, signal);
    check(signal);
    let controller: AbortController | undefined;
    const revoke = () => controller?.abort(signal.reason);
    signal.addEventListener('abort', revoke, { once: true });
    const started = new Promise<void>((resolve, reject) => {
      void runner.runAgentLoopDispatched(id, message, { initiatedBy: 'automation', onAbortControllerReady: ready => {
        controller = ready;
        if (signal.aborted) { revoke(); reject(signal.reason); }
        else resolve();
      } }).finally(() => signal.removeEventListener('abort', revoke))
        .then(result => { if (result.reason === 'error') reject(new Error(result.error)); else resolve(); }, reject);
    });
    await started;
  };
  const handlers = [
    client.onDeviceRequest('remote.task.create', async params => {
      const signal = currentConsent();
      const { useChatStore } = await import('@/stores/chatStore');
      const { useSettingsStore } = await import('@/stores/settingsStore');
      const { PERMISSION_MODES } = await import('@/core/permissions/permissionMode');
      check(signal);
      if (params.origin.deviceId !== deviceId || params.workspace.kind !== 'empty') throw new Error('This workspace is unavailable on the target computer');
      if (PERMISSION_MODES.indexOf(params.permissionMode) > PERMISSION_MODES.indexOf(useSettingsStore.getState().permissionMode)) {
        throw new Error('The requested permission mode exceeds the permission mode on this computer');
      }
      let workspace: string | null = null;
      if (params.origin.path) {
        const { checkWritePath } = await import('@/core/tools/pathSafety');
        const checked = await checkWritePath(params.origin.path);
        if (!checked.allowed || !checked.resolvedPath) throw new Error('This computer has not authorized the requested folder');
        workspace = checked.resolvedPath;
      }
      check(signal);
      const chat = useChatStore.getState();
      const id = chat.createConversation(workspace, { skipActivate: true });
      chat.setConversationModel(id, params.model);
      chat.setConversationPermissionMode(id, params.permissionMode);
      await send(id, params.message, signal);
      return { conversationId: id, queuePosition: 0 };
    }),
    client.onDeviceRequest('remote.task.send', async params => {
      await send(localConversationId(params.conversationId, serverId), params.message, currentConsent());
      return { ok: true };
    }),
    client.onDeviceRequest('remote.task.stop', async params => {
      const signal = currentConsent();
      const id = localConversationId(params.conversationId, serverId);
      const { findRunSessionForConversation } = await import('@/core/agent/agentLoopRunner');
      await local(id, signal);
      check(signal);
      findRunSessionForConversation(id)?.shellAbortController.abort();
      return { ok: true };
    }),
    client.onDeviceRequest('remote.approval.decide', async params => {
      const signal = currentConsent();
      const id = localConversationId(params.conversationId, serverId);
      const bridge = await import('@/core/agent/ports/approvalBridge');
      await local(id, signal);
      check(signal);
      for (const kind of ['command', 'file-permission'] as const) {
        const item = kind === 'command' ? bridge.getSnapshot('command') : bridge.getSnapshot('file-permission');
        if (item?.conversationId === id && item.id === params.approvalId && params.revision === 0) {
          bridge.resolve(kind, item.id, params.allow);
          return { ok: true };
        }
      }
      throw new Error('This approval is no longer pending');
    }),
    client.onDeviceRequest('remote.handoff', async ({ conversationId }) => {
      const signal = currentConsent();
      const id = localConversationId(conversationId, serverId);
      const { handoffToCloud } = await import('./handoff');
      await local(id, signal);
      check(signal);
      await handoffToCloud(id, signal);
      return { ok: true };
    }),
  ];
  const publish = () => client.sendPresence(allowed());
  const offStore = useRemoteControlStore.subscribe(() => {
    if (!allowed()) {
      consent.abort(new Error('Remote control is disabled on this computer'));
      executor.dispose();
    } else if (consent.signal.aborted) consent = new AbortController();
    void publish();
  });
  void publish();
  void import('@/core/tools/definitions/computerTools').then(({ computerTool }) => {
    if (client.state === 'connected') return client.sendPresence(allowed(), methods['session.presence'].params.shape.computerTool.parse({
      description: computerTool.description, inputSchema: computerTool.inputSchema,
    }));
  });
  const timer = setInterval(() => { void publish(); }, 20_000);
  return () => {
    consent.abort(new Error('Remote connection closed'));
    clearInterval(timer);
    for (const off of handlers) off();
    offRequest();
    offFinished();
    offDenied();
    offStore();
    executor.dispose();
  };
}
