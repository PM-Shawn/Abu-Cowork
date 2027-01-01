// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RpcErrorCode } from '@abu/protocol';
import ContextIndicator from '@/components/chat/ContextIndicator';
import { ModelSelector } from '@/components/chat/ModelSelector';
import PermissionModeChip from '@/components/chat/PermissionModeChip';
import { Button } from '@/components/ds/button';
import { DesignSystemProvider } from '@/components/ds/provider';
import { CloudRpcError } from '@/core/cloud/client';
import { cloudConnection, type CloudSnapshot } from '@/core/cloud/connection';
import type { PermissionMode } from '@/core/permissions/permissionMode';
import { useConversationModel } from '@/hooks/useConversationModel';
import { getI18n, setLanguage } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useToastStore } from '@/stores/toastStore';
import { fakeRequests } from '@/test/cloudRequests';
import type { ProviderInstance } from '@/types/provider';

vi.mock('@/core/llm/managedProviderRefresh', () => ({ refreshManagedProvider: vi.fn().mockResolvedValue(undefined) }));

const server = { deviceId: 'd1', serverId: 's1', serverName: 'Office', serverEndpointId: 'e1' };
const connected: CloudSnapshot = { status: 'connected', server, revision: 1, dataEpoch: 'epoch-1' };
const first = { providerId: 'own', modelId: 'first-model' };
const second = { providerId: 'own', modelId: 'second-model' };
const provider: ProviderInstance = {
  id: 'own', source: 'custom', name: 'Own', enabled: true, apiFormat: 'openai-compatible', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k',
  models: [{ id: 'first-model', label: 'first-model' }, { id: 'second-model', label: 'second-model' }],
  status: 'verified', sortOrder: 0, userAdded: true,
};

function ModelName() {
  return <output aria-label="model">{useConversationModel('local')?.modelId}</output>;
}

function show(picking = false) {
  return render(
    <DesignSystemProvider>
      <PermissionModeChip conversationId="local" />
      <ModelName />
      <ModelSelector open={picking}onOpenChange={() => {}} trigger={<Button>Model</Button>} />
    </DesignSystemProvider>,
  );
}

const modeName = (mode: PermissionMode) => {
  const { permissionModeStandard, permissionModeSmart, permissionModeAutonomous } = getI18n().settings;
  return { standard: permissionModeStandard, smart: permissionModeSmart, autonomous: permissionModeAutonomous }[mode];
};
const chip = (mode: PermissionMode) => screen.getByText(modeName(mode), { selector: 'button *' }).closest('button')!;
const pickMode = async (from: PermissionMode, to: PermissionMode) => {
  const user = userEvent.setup();
  await user.click(chip(from));
  await user.click(await screen.findByRole('menuitemradio', { name: modeName(to) }));
};
const pickModel = (label: string) => userEvent.setup().click(screen.getByText(label, { selector: '[role="button"] *' }));
const notices = () => useToastStore.getState().toasts.map((toast) => toast.title);

describe('the model and the permission mode of a conversation in the cloud', () => {
  let snapshot: CloudSnapshot;
  let listeners: Set<() => void>;
  let call: ReturnType<typeof fakeRequests>['call'];
  let on: ReturnType<typeof fakeRequests>['on'];
  const moveTo = (next: CloudSnapshot) => act(() => { snapshot = next; for (const listener of listeners) listener(); });

  beforeAll(() => {
    Element.prototype.hasPointerCapture ??= () => false;
    Element.prototype.releasePointerCapture ??= () => undefined;
    Element.prototype.scrollIntoView ??= () => undefined;
  });

  beforeEach(() => {
    setLanguage('zh-CN');
    snapshot = connected;
    listeners = new Set();
    vi.spyOn(cloudConnection, 'getSnapshot').mockImplementation(() => snapshot);
    vi.spyOn(cloudConnection, 'subscribe').mockImplementation((listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; });
    ({ call, on } = fakeRequests());
    call.mockResolvedValue({ ok: true });
    useToastStore.setState({ toasts: [] });
    useSettingsStore.setState({ providers: [provider], activeModel: first, permissionMode: 'standard', recentModels: [], favoriteModels: [] });
    useChatStore.setState({
      activeConversationId: 'local',
      conversations: { local: { id: 'local', title: 'Report', messages: [], createdAt: 1, updatedAt: 1, status: 'idle', readOnly: true, model: first } },
      conversationIndex: { local: { id: 'local', title: 'Report', createdAt: 1, updatedAt: 1, messageCount: 1, lastUserMessageAt: 1, readOnly: true, model: first } },
    });
    useCloudTaskStore.setState({ conversations: {}, settings: {}, savingSettings: {}, sends: {}, links: { local: { cloudId: 'cloud', serverId: 's1' } } });
    useCloudTaskStore.getState().setConversations([{
      id: 'cloud', title: 'Report', location: 'cloud', locationCurrent: true, status: 'running', updatedAt: 1, contentRevision: 1,
      model: second, permissionMode: 'smart',
    }], connected);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useChatStore.setState({ activeConversationId: null, conversations: {}, conversationIndex: {} });
    useCloudTaskStore.setState({ conversations: {}, settings: {}, savingSettings: {}, links: {}, sends: {} });
    useToastStore.setState({ toasts: [] });
    setLanguage('system');
  });

  it('shows what the server holds and follows a change made on another computer', () => {
    show();
    expect(chip('smart')).toBeInTheDocument();
    expect(screen.getByLabelText('model')).toHaveTextContent('second-model');
    act(() => useCloudTaskStore.getState().applySettings('cloud', { model: first, permissionMode: 'autonomous' }));
    expect(chip('autonomous')).toBeInTheDocument();
    expect(screen.getByLabelText('model')).toHaveTextContent('first-model');
  });

  it('opens the breakdown of the context use the server tells', async () => {
    render(<DesignSystemProvider><ContextIndicator conversationId="local" /></DesignSystemProvider>);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    act(() => useCloudTaskStore.getState().applyContextUsage('cloud', {
      percent: 6, tokensUsed: 12_000, tokensMax: 200_000, messageCountAtPublish: 0,
      breakdown: { version: 1, systemPrompt: 5000, tools: 4000, mcp: 0, skills: 1000, conversation: 2000 },
    }));
    await userEvent.setup().click(screen.getByRole('button'));
    expect(await screen.findByTestId('context-breakdown-popover')).toHaveAttribute('data-tokens-used', '12000');
    expect(screen.getByTestId('context-breakdown-row-tools')).toHaveAttribute('data-tokens', '4000');
  });

  it('sends a picked permission mode to the server and leaves the copy on this computer alone', async () => {
    show();
    await pickMode('smart', 'standard');
    expect(call).toHaveBeenCalledExactlyOnceWith('tasks.configure', {
      conversationId: 'cloud', clientRequestId: expect.any(String), permissionMode: 'standard',
    });
    expect(on).toHaveBeenCalledWith({ serverId: 's1', deviceId: 'd1', dataEpoch: 'epoch-1' });
    expect(useChatStore.getState().conversationIndex.local.permissionMode).toBeUndefined();
    expect(notices()).toEqual([]);
  });

  it('sends a picked model and keeps it for new conversations once the server saved it', async () => {
    let answer!: (result: { ok: true }) => void;
    call.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    useSettingsStore.setState({ activeModel: second });
    show(true);
    await pickModel('first-model');
    expect(call).toHaveBeenCalledExactlyOnceWith('tasks.configure', {
      conversationId: 'cloud', clientRequestId: expect.any(String), model: first,
    });
    expect(useSettingsStore.getState().activeModel).toEqual(second);
    expect(chip('smart')).toHaveAttribute('aria-disabled', 'true');
    await pickModel('second-model');
    expect(call).toHaveBeenCalledOnce();
    act(() => answer({ ok: true }));
    await waitFor(() => expect(useSettingsStore.getState().activeModel).toEqual(first));
    expect(chip('smart')).not.toHaveAttribute('aria-disabled');
  });

  it.each([
    ['a model the server does not have', () => new CloudRpcError(RpcErrorCode.noModelConfigured, 'none'), () => getI18n().cloud.modelNotInCloud],
    ['a conversation that is moving', () => new CloudRpcError(RpcErrorCode.alreadyHandled, 'moving'), () => getI18n().cloudRun.localDispatchUnavailable],
  ])('says why nothing changed for %s', async (_name, error, text) => {
    call.mockRejectedValue(error());
    show(true);
    await pickModel('first-model');
    await waitFor(() => expect(notices()).toEqual([text()]));
    expect(screen.getByLabelText('model')).toHaveTextContent('second-model');
    expect(chip('smart')).not.toHaveAttribute('aria-disabled');
  });

  it('keeps the values in view and changes nothing until the current connection has read the conversation', async () => {
    show();
    moveTo({ ...connected, status: 'offline' });
    expect(chip('smart')).toHaveAttribute('aria-disabled', 'true');
    await userEvent.setup().click(chip('smart'));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    moveTo({ ...connected, revision: 2 });
    expect(chip('smart')).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByLabelText('model')).toHaveTextContent('second-model');
  });

  it('says that the server is offline when the connection goes while the list of models is open', async () => {
    show(true);
    moveTo({ ...connected, status: 'offline' });
    await pickModel('first-model');
    expect(notices()).toEqual([getI18n().cloud.serverOffline]);
    expect(call).not.toHaveBeenCalled();
  });

  it('changes neither while the task is being sent, whose request names both already', () => {
    const task = { message: '整理', permissionMode: 'standard' as const, model: { providerId: 'p', modelId: 'm' } };
    useCloudTaskStore.setState({ links: {}, conversations: {}, settings: {}, sends: { local: {
      phase: 'uploading', sentBytes: 0, totalBytes: 1, request: { task, localFolderPath: null, attachments: [], messageId: 'm' },
    } } });
    show();
    expect(chip('standard')).toHaveAttribute('aria-disabled', 'true');
  });

  it('changes a conversation on this computer here', async () => {
    useCloudTaskStore.setState({ links: {}, conversations: {}, settings: {} });
    useChatStore.setState((state) => ({ conversationIndex: { local: { ...state.conversationIndex.local, readOnly: undefined } } }));
    show(true);
    await pickModel('second-model');
    expect(useSettingsStore.getState().activeModel).toEqual(second);
    expect(call).not.toHaveBeenCalled();
  });
});
