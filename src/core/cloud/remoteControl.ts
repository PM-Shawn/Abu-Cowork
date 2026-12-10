import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { methods } from '@abu/protocol';
import type { CloudClient } from './client';
import { createLocalStepExecutor, executeDeviceTool } from './localStepExecutor';

export interface RemoteControlState { allowRemoteControl: boolean }
interface RemoteControlActions { setAllowRemoteControl(allowed: boolean): void }

export const useRemoteControlStore = create<RemoteControlState & RemoteControlActions>()(persist(set => ({
  allowRemoteControl: false,
  setAllowRemoteControl: allowRemoteControl => set({ allowRemoteControl }),
}), {
  name: 'abu-cloud-remote-control', version: 1,
  partialize: ({ allowRemoteControl }) => ({ allowRemoteControl }),
}));

export function watchRemoteControl(client: CloudClient, deviceId: string): () => void {
  const allowed = () => useRemoteControlStore.getState().allowRemoteControl === true;
  const executor = createLocalStepExecutor({ deviceId, allowed, execute: executeDeviceTool });
  const offRequest = client.onDeviceRequest('localStep.run', executor.invoke);
  const offFinished = client.onDeviceRunFinished(executor.releaseRun);
  const offDenied = client.onDeviceStepDenied(executor.deny);
  const check = () => { if (!allowed()) throw new Error('Remote control is disabled on this computer'); };
  const local = async (id: string) => {
    check();
    const { useChatStore } = await import('@/stores/chatStore');
    const { useHandoffStore } = await import('./handoff');
    const chat = useChatStore.getState();
    await chat.loadConversation(id);
    const conversation = useChatStore.getState().conversations[id];
    const phase = useHandoffStore.getState().conversations[id];
    if (!conversation || conversation.readOnly || (phase && phase !== 'device')) throw new Error('Conversation is unavailable on this computer');
    check();
  };
  const send = async (id: string, message: string) => {
    const runner = await import('@/core/agent/agentLoopRunner');
    await local(id);
    const started = new Promise<void>((resolve, reject) => {
      void runner.runAgentLoopDispatched(id, message, { initiatedBy: 'automation', onAbortControllerReady: () => resolve() })
        .then(result => { if (result.reason === 'error') reject(new Error(result.error)); else resolve(); }, reject);
    });
    await started;
  };
  const handlers = [
    client.onDeviceRequest('remote.task.create', async params => {
      const { useChatStore } = await import('@/stores/chatStore');
      const { useSettingsStore } = await import('@/stores/settingsStore');
      const { PERMISSION_MODES } = await import('@/core/permissions/permissionMode');
      check();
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
      check();
      const chat = useChatStore.getState();
      const id = chat.createConversation(workspace, { skipActivate: true });
      chat.setConversationModel(id, params.model);
      chat.setConversationPermissionMode(id, params.permissionMode);
      await send(id, params.message);
      return { conversationId: id, queuePosition: 0 };
    }),
    client.onDeviceRequest('remote.task.send', async params => {
      await send(params.conversationId, params.message);
      return { ok: true };
    }),
    client.onDeviceRequest('remote.task.stop', async params => {
      const { findRunSessionForConversation } = await import('@/core/agent/agentLoopRunner');
      await local(params.conversationId);
      findRunSessionForConversation(params.conversationId)?.shellAbortController.abort();
      return { ok: true };
    }),
    client.onDeviceRequest('remote.approval.decide', async params => {
      const bridge = await import('@/core/agent/ports/approvalBridge');
      await local(params.conversationId);
      for (const kind of ['command', 'file-permission'] as const) {
        const item = kind === 'command' ? bridge.getSnapshot('command') : bridge.getSnapshot('file-permission');
        if (item?.conversationId === params.conversationId && item.id === params.approvalId && params.revision === 0) {
          bridge.resolve(kind, item.id, params.allow);
          return { ok: true };
        }
      }
      throw new Error('This approval is no longer pending');
    }),
    client.onDeviceRequest('remote.handoff', async ({ conversationId }) => {
      const { handoffToCloud } = await import('./handoff');
      await local(conversationId);
      await handoffToCloud(conversationId);
      return { ok: true };
    }),
  ];
  const publish = () => client.sendPresence(allowed());
  const offStore = useRemoteControlStore.subscribe(() => {
    if (!allowed()) executor.dispose();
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
    clearInterval(timer);
    for (const off of handlers) off();
    offRequest();
    offFinished();
    offDenied();
    offStore();
    executor.dispose();
  };
}
