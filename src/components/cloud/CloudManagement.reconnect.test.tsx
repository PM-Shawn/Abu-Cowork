// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { useEffect, useSyncExternalStore } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import ToasterMount from '@/components/common/ToasterMount';
import { DesignSystemProvider } from '@/components/ds/provider';
import { NO_CONVERSATION_ROW_FOCUS } from '@/components/sidebar/conversationRowFocus';
import { useDeleteConversation, type DeleteConversation } from '@/components/sidebar/useDeleteConversation';
import type { PairedServer } from '@/core/cloud/client';
import { startCloudTaskWatch } from '@/core/cloud/cloudTaskRuntime';
import { cloudConnection } from '@/core/cloud/connection';
import { deletedByThisComputer } from '@/core/cloud/conversationDeletion';
import { useHandoffStore } from '@/core/cloud/handoffStore';
import { initLanguage } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';
import { scriptedServer } from '@/test/cloudLink';
import settings from '../../../protocol/fixtures/v1/settings.get.response.json';
import CloudManagement from './CloudManagement';

// The app's connection is the real one in everything but its link, which the scripted server
// holds: its states, its requests in flight and its reconnecting are the connection's own.
const wire = vi.hoisted(() => ({
  server: { serverId: 'server', deviceId: 'office', serverName: 'Server', serverEndpointId: 'e1' },
  open: (async () => { throw new Error('No scripted server'); }) as (server: unknown) => Promise<unknown>,
}));
vi.mock('@/core/cloud/connection', async (original) => {
  const actual = await original<typeof import('@/core/cloud/connection')>();
  return {
    ...actual,
    cloudConnection: new actual.CloudConnection({
      register: async () => ({ kind: 'offline' }),
      loadServer: async () => wire.server,
      forgetServer: async () => null,
      transport: { open: (server) => wire.open(server) as never },
      cursor: () => ({ load: () => null, save: () => {} }),
      zones: { cn: null, global: null },
      appVersion: '0.63.0',
      platform: () => 'darwin',
      newRequestId: () => '7d1f0a2e-3c4b-4d5e-8f60-718293a4b5c6',
    }),
  };
});

const SERVER = wire.server as PairedServer;
const RECONNECT_MS = 1_000;

describe('a delete whose answer is lost with the connection', () => {
  const server = scriptedServer(SERVER);
  wire.open = server.transport.open as never;
  // The server's conversations: what it measures, and the ones it has deleted.
  let stored: Array<{ conversationId: string; title: string; bytes: number }>;
  let deleted: string[];
  // The main process: running background commands per conversation, and a stop that waits.
  let running: Map<string, number>;
  let stopAnswer: { promise: Promise<void>; resolve: () => void } | undefined;
  let stopFails: boolean;
  let order: string[];
  let stopWatch: () => void;
  let sidebar: DeleteConversation;

  const advance = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
  const notice = (text: string) => within(screen.getByRole('region', { name: '通知' })).queryByText(text);
  const deleteButton = (name: string) => screen.queryByRole('button', { name: `删除「${name}」` });

  /** The page as 设置 → 云端 mounts it: the management leaves with the connection and returns with it. */
  function Page() {
    const snapshot = useSyncExternalStore(cloudConnection.subscribe, cloudConnection.getSnapshot);
    const deletion = useDeleteConversation(NO_CONVERSATION_ROW_FOCUS, true);
    useEffect(() => { sidebar = deletion; }, [deletion]);
    return snapshot.server && <CloudManagement connection={cloudConnection} server={snapshot.server}
      revision={snapshot.revision} connected={snapshot.status === 'connected'} />;
  }

  beforeAll(async () => { await cloudConnection.start(); });

  beforeEach(async () => {
    vi.useFakeTimers();
    initLanguage('zh-CN');
    stored = [
      { conversationId: 'report', title: '季度报告', bytes: 4_000_000 },
      { conversationId: 'remote', title: '远处的对话', bytes: 2_000_000 },
    ];
    deleted = [];
    running = new Map();
    stopAnswer = undefined;
    stopFails = false;
    order = [];
    server.requests.length = 0;
    server.setReachable(true);
    server.answerWith((method, params) => {
      switch (method) {
        case 'settings.get': return { result: settings.result };
        case 'update.status': return { result: { state: 'idle' } };
        case 'cloudFolders.list': return { result: { items: [] } };
        case 'storage.usage': return { result: {
          conversations: stored, cloudFolders: 0, backups: 0, totalBytes: 100_000_000,
          freeBytes: 100_000_000 - stored.reduce((sum, item) => sum + item.bytes, 0), capacityKind: 'disk',
        } };
        case 'conversations.list': return { result: {
          items: stored.map((item) => ({
            id: item.conversationId, title: item.title, location: 'cloud', locationCurrent: true, status: 'finished', updatedAt: 1,
            contentRevision: 1, origin: { deviceId: SERVER.deviceId },
          })),
          deletedIds: deleted, deletedCursor: deleted.length,
        } };
        case 'conversations.delete': {
          // The server commits the delete; the link is lost before its answer leaves.
          const id = String(params.id);
          stored = stored.filter((item) => item.conversationId !== id);
          deleted = [...deleted, id];
          order.push('server delete');
          server.drop();
          return undefined;
        }
        default: throw new Error(`Unexpected request ${method}`);
      }
    });
    (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__ = {
      cloud: async (action: string) => ({ ok: true, value: action === 'upload.list' || action === 'writeBack.list' ? [] : null }),
    };
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
      const conversationId = (args as { conversationId?: string } | undefined)?.conversationId ?? '';
      if (cmd === 'background_command_running_count') return running.get(conversationId) ?? 0;
      if (cmd === 'background_command_stop_conversation') {
        order.push('stop commands');
        await stopAnswer?.promise;
        if (stopFails) throw new Error('The main process did not stop the commands');
        running.delete(conversationId);
      }
      return null;
    });
    useChatStore.setState({ conversations: {}, conversationIndex: {}, activeConversationId: null, loadFailures: {} });
    useHandoffStore.setState({ conversations: {}, outgoing: {}, incoming: {}, installed: {}, epochs: {}, sent: {}, serverConversations: {} });
    useCloudTaskStore.setState({ links: {}, goals: {}, sends: {}, uploadRequests: {}, writeBackTurns: {}, conversations: {}, deletedHere: {} });
    await cloudConnection.connect();
    expect(cloudConnection.getSnapshot().status).toBe('connected');
    stopWatch = startCloudTaskWatch(cloudConnection);
    await vi.advanceTimersByTimeAsync(0);
  });

  afterEach(async () => {
    stopAnswer?.resolve();
    stopWatch();
    act(() => { for (const toast of useToastStore.getState().toasts) useToastStore.getState().removeToast(toast.id); });
    cleanup();
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(invoke).mockReset();
    delete (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__;
    vi.useRealTimers();
    vi.restoreAllMocks();
    initLanguage('system');
  });

  async function open() {
    render(<DesignSystemProvider><Page /><ToasterMount /></DesignSystemProvider>);
    await advance();
    expect(screen.getByText('季度报告')).toBeInTheDocument();
  }
  /** The read-only conversation of this computer that shows the cloud task `report`. */
  function localReport() {
    const local = useChatStore.getState().createConversation();
    useChatStore.setState((state) => { state.conversationIndex[local].readOnly = true; });
    useCloudTaskStore.getState().link(local, 'report', SERVER.serverId);
    return local;
  }
  async function answerYes(title: string) {
    await advance();
    fireEvent.click(within(screen.getByRole('alertdialog', { name: title })).getByRole('button', { name: '删除' }));
    await advance();
  }

  it('is finished by the delete itself once the connection is back: the list read meanwhile deletes nothing here, and the background commands are stopped first', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const local = localReport();
    running.set(local, 1);
    let resolve = (): void => {};
    const promise = new Promise<void>((answered) => { resolve = answered; });
    stopAnswer = { promise, resolve };
    await open();

    await act(async () => { sidebar.fromMenu(local); sidebar.menuClosed(); });
    await answerYes('这段对话还有 1 个后台命令在运行');
    expect(order).toEqual(['server delete']);
    expect(cloudConnection.getSnapshot().status).toBe('offline');
    // Offline, the management has left the page.
    expect(screen.queryByText('季度报告')).toBeNull();

    await advance(RECONNECT_MS);
    expect(cloudConnection.getSnapshot().status).toBe('connected');
    // The watch has read the list, which names the task deleted, and the management is back.
    expect(server.sent('conversations.list').length).toBeGreaterThan(1);
    expect(screen.getByText('远处的对话')).toBeInTheDocument();
    // The stop of the background commands has not answered: the conversation is still here.
    expect(order).toEqual(['server delete', 'stop commands']);
    expect(useChatStore.getState().conversationIndex[local]).toBeDefined();
    expect(running.get(local)).toBe(1);

    resolve();
    await advance();
    expect(useChatStore.getState().conversationIndex[local]).toBeUndefined();
    expect(server.sent('conversations.delete')).toHaveLength(1);
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it('keeps the conversation here when its background commands cannot be stopped, though the server lists it deleted', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const local = localReport();
    running.set(local, 2);
    stopFails = true;
    await open();

    await act(async () => { sidebar.fromMenu(local); sidebar.menuClosed(); });
    await answerYes('这段对话还有 2 个后台命令在运行');
    await advance(RECONNECT_MS);
    await advance();

    expect(order).toEqual(['server delete', 'stop commands']);
    expect(useChatStore.getState().conversationIndex[local]).toBeDefined();
    expect(running.get(local)).toBe(2);
    expect(notice('没能删除这段对话，请再试一次')).not.toBeNull();
  });

  it('is known as this computer\'s delete when the list read after the reconnect takes the conversation away', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await open();
    expect(useCloudTaskStore.getState().conversations.remote).toBeDefined();
    // What the conversation's page reads at the moment the conversation leaves the list.
    const seenAsOwnDelete: boolean[] = [];
    const unsubscribe = useCloudTaskStore.subscribe((state, previous) => {
      if (previous.conversations.remote && !state.conversations.remote) seenAsOwnDelete.push(deletedByThisComputer('remote'));
    });
    try {
      fireEvent.click(deleteButton('远处的对话')!);
      await answerYes('删除这个对话？');
      expect(cloudConnection.getSnapshot().status).toBe('offline');
      expect(seenAsOwnDelete).toEqual([]);

      await advance(RECONNECT_MS);
      await advance();
    } finally { unsubscribe(); }

    expect(seenAsOwnDelete).toEqual([true]);
    expect(useCloudTaskStore.getState().conversations.remote).toBeUndefined();
    expect(server.sent('conversations.delete')).toEqual([{ id: 'remote', clientRequestId: expect.any(String) }]);
    // The management that returned with the connection shows the space as it is now.
    expect(screen.queryByText('远处的对话')).toBeNull();
    expect(screen.getByText('96 MB')).toBeInTheDocument();
    expect(useToastStore.getState().toasts).toEqual([]);
  });
});
