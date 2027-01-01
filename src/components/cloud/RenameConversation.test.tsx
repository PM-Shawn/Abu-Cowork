// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Button } from '@/components/ds/button';
import { Menu } from '@/components/ds/menu';
import { DesignSystemProvider } from '@/components/ds/provider';
import { CloudDisconnectedError } from '@/core/cloud/client';
import { cloudConnection, type CloudSnapshot } from '@/core/cloud/connection';
import { useHandoffStore } from '@/core/cloud/handoffStore';
import { getI18n, setLanguage } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';
import { LINE, uuid } from '@/test/cloudOperations';
import { fakeRequests } from '@/test/cloudRequests';
import ConversationRow from './ConversationRow';
import RenameConversationMenuItem from './RenameConversationMenuItem';

const ID = 'notes';
const SERVER = { serverId: LINE.serverId, deviceId: LINE.deviceId, serverName: 'Office', serverEndpointId: 'endpoint' };
let call: ReturnType<typeof fakeRequests>['call'];

function connect(status: CloudSnapshot['status']) {
  vi.spyOn(cloudConnection, 'getSnapshot').mockReturnValue({ status, server: SERVER, revision: 1, dataEpoch: LINE.dataEpoch });
  vi.spyOn(cloudConnection, 'subscribe').mockReturnValue(() => {});
}

const title = () => useChatStore.getState().conversationIndex[ID].title;
const notices = () => useToastStore.getState().toasts.map(toast => toast.title);

function name(value: string) {
  render(
    <DesignSystemProvider>
      <ConversationRow id={ID} conv={useChatStore.getState().conversationIndex[ID]} selected={false} editing onFinishEdit={() => {}} onSelect={() => {}} />
    </DesignSystemProvider>,
  );
  const field = screen.getByRole('textbox', { name: '重命名' });
  fireEvent.change(field, { target: { value } });
  fireEvent.blur(field);
}

async function item() {
  render(<DesignSystemProvider><Menu trigger={<Button>更多操作</Button>}><RenameConversationMenuItem conversationId={ID} onSelect={() => {}} /></Menu></DesignSystemProvider>);
  fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
  return screen.findByRole('menuitem', { name: '重命名' });
}

beforeEach(() => {
  setLanguage('zh-CN');
  useHandoffStore.setState({ conversations: {}, moveBacks: {}, handOvers: {}, sent: {}, serverConversations: {} });
  useCloudTaskStore.setState({ links: { [ID]: { cloudId: 'cloud', serverId: LINE.serverId } }, sends: {}, conversations: {} });
  useToastStore.setState({ toasts: [] });
  useChatStore.setState({
    conversations: {}, unreadResults: {},
    conversationIndex: { [ID]: { id: ID, title: 'Report', createdAt: 1, updatedAt: 1, messageCount: 2, readOnly: true } },
  } as never);
  ({ call } = fakeRequests());
  call.mockResolvedValue({ ok: true });
  connect('connected');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  setLanguage('system');
});

describe('renaming a conversation from its row', () => {
  it('shows the new name of one in the cloud at once and saves it on the server', async () => {
    let saved: () => void = () => undefined;
    call.mockReturnValue(new Promise(resolve => { saved = () => resolve({ ok: true } as never); }));
    name(' Weekly report ');
    expect(title()).toBe('Weekly report');
    expect(call).toHaveBeenCalledExactlyOnceWith('tasks.configure', { conversationId: 'cloud', clientRequestId: expect.any(String), title: 'Weekly report' });
    await act(async () => saved());
    expect(title()).toBe('Weekly report');
    expect(notices()).toEqual([]);
  });

  it('shows the former name again, and says why, when the server did not take the new one', async () => {
    call.mockRejectedValue(new CloudDisconnectedError());
    name('Weekly report');
    await waitFor(() => expect(notices()).toHaveLength(1));
    expect(title()).toBe('Report');
  });

  it('keeps a name the server told meanwhile', async () => {
    let refuse: () => void = () => undefined;
    call.mockReturnValue(new Promise((_, reject) => { refuse = () => reject(new CloudDisconnectedError()); }));
    name('Weekly report');
    act(() => useChatStore.getState().renameConversation(ID, 'Named elsewhere'));
    await act(async () => refuse());
    await waitFor(() => expect(notices()).toHaveLength(1));
    expect(title()).toBe('Named elsewhere');
  });

  it('asks the server nothing about a conversation of this computer', () => {
    useCloudTaskStore.setState({ links: {} });
    useChatStore.setState(state => { delete state.conversationIndex[ID].readOnly; });
    name('Weekly report');
    expect(title()).toBe('Weekly report');
    expect(call).not.toHaveBeenCalled();
  });
});

describe('「重命名」 of a row menu', () => {
  it('is there for a conversation in the cloud while the server is connected, and for one of this computer without it', async () => {
    expect(await item()).not.toHaveAttribute('aria-disabled');
    cleanup();
    connect('offline');
    useCloudTaskStore.setState({ links: {} });
    expect(await item()).not.toHaveAttribute('aria-disabled');
  });

  it.each([
    ['the server is offline', () => connect('offline'), () => getI18n().cloud.renameOffline],
    ['the connection comes up', () => connect('connecting'), () => getI18n().cloud.connecting],
    ['the task is on its way', () => useCloudTaskStore.setState({ links: {}, sends: { [ID]: { phase: 'uploading' } as never } }), () => getI18n().cloud.settingsAfterSend],
    ['the conversation moves', () => useHandoffStore.setState({ moveBacks: { [ID]: { opId: uuid(1) } } }), () => getI18n().cloud.renameWhileMoving],
  ])('is off, with the reason, while %s', async (_, arrange, reason) => {
    arrange();
    const entry = await item();
    expect(entry).toHaveAttribute('aria-disabled', 'true');
    expect(entry).toHaveAttribute('title', reason());
  });
});
