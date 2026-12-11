// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { DesignSystemProvider } from '@/components/ds/provider';
import { setLanguage } from '@/i18n';
import { cloudConnection, type CloudSnapshot } from '@/core/cloud/connection';
import { useHandoffStore } from '@/core/cloud/handoffStore';
import { useChatStore } from '@/stores/chatStore';
import { useToastStore } from '@/stores/toastStore';
import CloudInterruptionPrompts from './CloudInterruptionPrompts';

const handoff = vi.hoisted(() => ({
  recorded: ['notes', 'moved'] as string[],
  handoffToCloud: vi.fn(async (_id: string) => {}),
  moveBackToThisComputer: vi.fn(async (_id: string) => {}),
  cancelHandoff: vi.fn(async (_id: string) => {}),
  getHandoffDeviceConnectors: vi.fn(async (_id: string): Promise<{ id: string; name: string }[]> => []),
  interruptedConversations: vi.fn(async () => [...handoff.recorded]),
  dismissInterruption: vi.fn(async (id: string) => { handoff.recorded = handoff.recorded.filter((item) => item !== id); return null; }),
}));
vi.mock('@/core/cloud/handoff', () => handoff);

const ENTRIES = {
  notes: { id: 'notes', title: 'Weekly report', createdAt: 1, updatedAt: 1, messageCount: 3 },
  moved: { id: 'moved', title: 'Draft', createdAt: 1, updatedAt: 1, messageCount: 3, readOnly: true },
};
vi.mock('@/core/session/conversationStorage', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/core/session/conversationStorage')>(),
  loadIndex: vi.fn(async () => ({ version: 1, entries: ENTRIES })),
}));

const SERVER = { deviceId: 'office', serverId: 'server', serverName: '我的服务器', serverEndpointId: 'e1' };

describe('CloudInterruptionPrompts', () => {
  beforeEach(() => {
    setLanguage('zh-CN');
    handoff.recorded = ['notes', 'moved'];
    const snapshot: CloudSnapshot = { status: 'connected', server: SERVER, revision: 1 };
    vi.spyOn(cloudConnection, 'getSnapshot').mockReturnValue(snapshot);
    vi.spyOn(cloudConnection, 'subscribe').mockReturnValue(() => {});
    useToastStore.setState({ toasts: [] });
    useChatStore.setState({ conversationIndex: ENTRIES } as never);
    useHandoffStore.setState({ conversations: {}, sent: { moved: { serverId: 'server', deviceId: 'office', requestId: 'r1', queuedInputs: [], messageCount: 3 } } });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useHandoffStore.setState({ sent: {} });
    setLanguage('system');
  });

  it('offers 交给云端继续 for a conversation a sleep or a quit interrupted, and moves it when chosen', async () => {
    render(<DesignSystemProvider><CloudInterruptionPrompts /></DesignSystemProvider>);
    await waitFor(() => expect(handoff.recorded).toEqual([]));
    const toasts = useToastStore.getState().toasts;
    expect(toasts).toEqual([expect.objectContaining({ title: 'Weekly report', duration: 0, actions: [expect.objectContaining({ label: '交给云端继续' })] })]);
    toasts[0].actions![0].onClick();
    await waitFor(() => expect(handoff.handoffToCloud).toHaveBeenCalledExactlyOnceWith('notes'));
  });

  it('takes the offer away once a move of the conversation starts, from the offer or from elsewhere', async () => {
    render(<DesignSystemProvider><CloudInterruptionPrompts /></DesignSystemProvider>);
    await waitFor(() => expect(useToastStore.getState().toasts).toHaveLength(1));

    act(() => useHandoffStore.setState({ conversations: { notes: 'waitingForCloudBoundary' } }));
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it('takes the offer away once the conversation is in the cloud or gone, and keeps it while the server is away', async () => {
    const snapshot = { current: { status: 'connected', server: SERVER, revision: 1 } as CloudSnapshot };
    const listeners = new Set<() => void>();
    vi.spyOn(cloudConnection, 'getSnapshot').mockImplementation(() => snapshot.current);
    vi.spyOn(cloudConnection, 'subscribe').mockImplementation((listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    });
    render(<DesignSystemProvider><CloudInterruptionPrompts /></DesignSystemProvider>);
    await waitFor(() => expect(useToastStore.getState().toasts).toHaveLength(1));

    act(() => {
      snapshot.current = { status: 'offline', server: SERVER, revision: 2 };
      for (const listener of listeners) listener();
    });
    expect(useToastStore.getState().toasts).toHaveLength(1);

    act(() => {
      useChatStore.setState({ conversationIndex: { ...ENTRIES, notes: { ...ENTRIES.notes, readOnly: true } } } as never);
      useHandoffStore.setState({
        conversations: { notes: 'cloud' },
        sent: { notes: { serverId: 'server', deviceId: 'office', requestId: 'r2', queuedInputs: [], messageCount: 3 } },
      });
    });
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it('takes the offer away once the conversation is deleted', async () => {
    render(<DesignSystemProvider><CloudInterruptionPrompts /></DesignSystemProvider>);
    await waitFor(() => expect(useToastStore.getState().toasts).toHaveLength(1));

    act(() => useChatStore.setState({ conversationIndex: { moved: ENTRIES.moved } } as never));
    expect(useToastStore.getState().toasts).toEqual([]);
  });
});
