// @vitest-environment happy-dom
import { describe, it, expect, beforeAll, vi } from 'vitest';

let scheduleStore: typeof import('./scheduleStore').useScheduleStore;
let triggerStore: typeof import('./triggerStore').useTriggerStore;
// Only the id of the definition matters to the store's bookkeeping.
const handover = (id: string) =>
  ({ serverId: 'server', clientRequestId: `request-${id}`, definition: { id } }) as never;

// All persisted stores must be registered here.
// When adding a new persist store, add it to this list — otherwise this test fails.
const PERSISTED_STORES = [
  { key: 'abu-settings', minVersion: 57 },
  { key: 'abu-chat', minVersion: 18 },
  { key: 'abu-app', minVersion: 1 },
    { key: 'abu-app-drafts', minVersion: 2 },
  { key: 'abu-scratchpad-store', minVersion: 1 },
  { key: 'abu-permissions', minVersion: 1 },
  { key: 'abu-workspace', minVersion: 1 },
  { key: 'abu-mcp-store', minVersion: 1 },
  { key: 'abu-schedule', minVersion: 8 },
  { key: 'abu-triggers', minVersion: 5 },
  { key: 'abu-im-channel', minVersion: 2 },
  { key: 'abu-projects', minVersion: 1 },
  { key: 'abu-project-hint', minVersion: 1 },
  { key: 'abu-diagnostic-store', minVersion: 3 },
  { key: 'abu-usage-stats', minVersion: 2 },
  { key: 'abu-discovered-caps', minVersion: 2 },
  { key: 'abu-todos', minVersion: 1 },
  { key: 'abu-inbox', minVersion: 2 },
  { key: 'abu-composer-drafts', minVersion: 2 },
  { key: 'abu-team', minVersion: 8 },
  { key: 'abu-team-confirmations', minVersion: 1 },
  { key: 'abu-plugins', minVersion: 2 },
  { key: 'abu-extension-source', minVersion: 1 },
  { key: 'abu-voice-input', minVersion: 1 },
  { key: 'abu-render-memory', minVersion: 1 },
  { key: 'abu-run-location', minVersion: 1 },
  { key: 'abu-cloud-tasks', minVersion: 7 },
  { key: 'abu-cloud-handoff', minVersion: 11 },
] as const;

// Import all stores to trigger persist initialization
beforeAll(async () => {
  await import('./teamConfirmationStore');
  await import('./teamStore');
  await import('./settingsStore');
  await import('./chatStore');
  await import('./scratchpadStore');
  await import('./permissionStore');
  await import('./workspaceStore');
  await import('./mcpStore');
  ({ useScheduleStore: scheduleStore } = await import('./scheduleStore'));
  ({ useTriggerStore: triggerStore } = await import('./triggerStore'));
  await import('./imChannelStore');
  await import('./projectStore');
  await import('./projectHintStore');
  await import('./diagnosticStore');
  await import('./usageStatsStore');
  await import('./discoveredCapabilitiesStore');
  await import('./todosStore');
  await import('./inboxStore');
  await import('./composerDraftStore');
  await import('./pluginStore');
  await import('./extensionSourceStore');
  await import('./voiceInputStore');
  await import('./appStore');
  await import('./appDraftStore');
  await import('./renderMemoryStore');
  await import('./runLocationStore');
  await import('./cloudTaskStore');
  await import('@/core/cloud/handoff');
}, 120_000); // Store imports trigger on-the-fly transforms; under v8 coverage instrumentation a cold cache exceeds 30s, so allow a generous ceiling (inline timeout overrides global hookTimeout)

describe('Store version compliance', () => {
  it('writes the schedule and trigger versions with persisted handover state', () => {
    scheduleStore.getState().beginAdoption(handover('schedule'));
    triggerStore.getState().beginAdoption(handover('trigger'));
    expect(JSON.parse(localStorage.getItem('abu-schedule')!)).toMatchObject({
      version: 8, state: { pendingAdoptions: { schedule: handover('schedule') }, pendingReleases: {} },
    });
    expect(JSON.parse(localStorage.getItem('abu-triggers')!)).toMatchObject({
      version: 5, state: { pendingAdoptions: { trigger: handover('trigger') }, pendingReleases: {} },
    });
    scheduleStore.getState().finishAdoption('schedule');
    triggerStore.getState().finishAdoption('trigger');
  });

  it('initializes handover fields when loading older device automations', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00Z'));
    const schedule = {
      id: 'legacy-schedule', name: 'Weekly report', prompt: 'Summarize', status: 'paused',
      schedule: { frequency: 'weekly', time: { hour: 9, minute: 0 }, dayOfWeek: 1 },
      createdAt: 1, updatedAt: 2, runs: [], totalRuns: 0,
    };
    const trigger = {
      id: 'legacy-trigger', name: 'Timed listener', status: 'active', source: { type: 'cron', intervalSeconds: 60 },
      filter: { type: 'always' }, action: { prompt: 'Summarize' }, debounce: { enabled: false, windowSeconds: 0 },
      createdAt: 1, updatedAt: 2, runs: [], totalRuns: 0,
    };
    try {
      scheduleStore.getState().beginAdoption(handover(schedule.id));
      triggerStore.getState().beginAdoption(handover(trigger.id));
      localStorage.setItem('abu-schedule', JSON.stringify({ version: 7, state: { tasks: { [schedule.id]: schedule } } }));
      localStorage.setItem('abu-triggers', JSON.stringify({ version: 4, state: { triggers: { [trigger.id]: trigger } } }));
      await scheduleStore.persist.rehydrate();
      await triggerStore.persist.rehydrate();
      expect(JSON.parse(localStorage.getItem('abu-schedule')!)).toMatchObject({
        version: 8, state: { tasks: { [schedule.id]: schedule }, desktopHistory: {}, pendingReleases: {} },
      });
      expect(JSON.parse(localStorage.getItem('abu-triggers')!)).toMatchObject({
        version: 5, state: { triggers: { [trigger.id]: trigger }, desktopHistory: {}, pendingReleases: {} },
      });
      expect(scheduleStore.getState().pendingAdoptions).toEqual({});
      expect(triggerStore.getState().pendingAdoptions).toEqual({});
    } finally {
      vi.useRealTimers();
    }
  });

  it('requires a complete writable origin after rehydrating version 9', async () => {
    const { useHandoffStore, setWritableOn } = await import('@/core/cloud/handoffStore');
    const previous = useHandoffStore.getState();
    const origin = { serverId: 'A', deviceId: 'D', dataEpoch: 'E' };
    try {
      localStorage.setItem('abu-cloud-handoff', JSON.stringify({ version: 9, state: {
        ...previous, writableOn: { x: origin }, serverConversations: { x: { serverId: 'A', conversationId: 'other' } },
      } }));
      await useHandoffStore.persist.rehydrate();
      expect(useHandoffStore.getState().writableOn.x).toBeUndefined();
      setWritableOn('x', { ...origin, conversationId: 'X' });
      await useHandoffStore.persist.rehydrate();
      expect(useHandoffStore.getState().writableOn.x).toEqual({ ...origin, conversationId: 'X' });
    } finally { useHandoffStore.setState(previous, true); }
  });

  it('keeps unfinished moves and starts the checked data epochs and sent transfers when loading the version 3 handoff store', async () => {
    const { useHandoffStore } = await import('@/core/cloud/handoffStore');
    const move = { serverId: 's', deviceId: 'd', requestId: 'r', queuedInputs: [] };
    const outgoing = { c: { ...move, locationRevision: 0 } };
    try {
      localStorage.setItem('abu-cloud-handoff', JSON.stringify({ version: 3, state: { outgoing: { c: move }, incoming: {}, installed: {} } }));
      await useHandoffStore.persist.rehydrate();
      expect(useHandoffStore.getState()).toMatchObject({ outgoing, epochs: {}, sent: {} });
      const epochs = { s: { dataEpoch: 'epoch', deletedCursor: 3 } };
      useHandoffStore.setState({ epochs });
      expect(JSON.parse(localStorage.getItem('abu-cloud-handoff')!)).toEqual({
        version: 11, state: { outgoing, epochs, sent: {}, serverConversations: {}, writableOn: {} },
      });
    } finally {
      useHandoffStore.setState({ outgoing: {}, epochs: {} });
    }
  });

  it('starts the sent transfers when loading the version 4 handoff store', async () => {
    const { useHandoffStore } = await import('@/core/cloud/handoffStore');
    try {
      localStorage.setItem('abu-cloud-handoff', JSON.stringify({ version: 4, state: { outgoing: {}, incoming: {}, installed: {}, epochs: { s: 'epoch' } } }));
      await useHandoffStore.persist.rehydrate();
      expect(useHandoffStore.getState()).toMatchObject({ epochs: {}, sent: {} });
      const sent = { c: { serverId: 's', deviceId: 'd', requestId: 'r', queuedInputs: [], messageCount: 3 } };
      useHandoffStore.setState({ sent });
      expect(JSON.parse(localStorage.getItem('abu-cloud-handoff')!)).toEqual({
        version: 11, state: { outgoing: {}, epochs: {}, sent, serverConversations: {}, writableOn: {} },
      });
    } finally {
      useHandoffStore.setState({ epochs: {}, sent: {} });
    }
  });

  it('keeps the sent transfers, starts the server names of conversations and checks each server again when loading the version 5 handoff store', async () => {
    const { useHandoffStore } = await import('@/core/cloud/handoffStore');
    const sent = { c: { serverId: 's', deviceId: 'd', requestId: 'r', queuedInputs: [], messageCount: 3 } };
    try {
      localStorage.setItem('abu-cloud-handoff', JSON.stringify({ version: 5, state: { outgoing: {}, incoming: {}, installed: {}, epochs: { s: 'epoch' }, sent } }));
      await useHandoffStore.persist.rehydrate();
      expect(useHandoffStore.getState()).toMatchObject({ epochs: {}, sent, serverConversations: {} });
      const serverConversations = { c: { serverId: 's', conversationId: 'cloud-c' } };
      useHandoffStore.setState({ serverConversations });
      expect(JSON.parse(localStorage.getItem('abu-cloud-handoff')!)).toEqual({
        version: 11, state: { outgoing: {}, epochs: {}, sent, serverConversations, writableOn: {} },
      });
    } finally {
      useHandoffStore.setState({ epochs: {}, sent: {}, serverConversations: {} });
    }
  });

  it.each([
    ['the server names of conversations', { epochs: { s: 'epoch' }, serverConversations: { c: { serverId: 's', conversationId: 'cloud-c' } } }],
    ['the deletion cursor', { epochs: { s: { dataEpoch: 'epoch', deletedCursor: 3 } } }],
  ])('keeps the server names and checks each server again, reading all its deletions, when loading a version 6 handoff store with %s', async (_kept, stored) => {
    const { useHandoffStore } = await import('@/core/cloud/handoffStore');
    const sent = { c: { serverId: 's', deviceId: 'd', requestId: 'r', queuedInputs: [], messageCount: 3 } };
    const serverConversations = 'serverConversations' in stored ? stored.serverConversations : {};
    try {
      localStorage.setItem('abu-cloud-handoff', JSON.stringify({ version: 6, state: { outgoing: {}, incoming: {}, installed: {}, sent, ...stored } }));
      await useHandoffStore.persist.rehydrate();
      expect(useHandoffStore.getState()).toMatchObject({ epochs: {}, sent, serverConversations });
      const epochs = { s: { dataEpoch: 'epoch', deletedCursor: 3 } };
      useHandoffStore.setState({ epochs });
      expect(JSON.parse(localStorage.getItem('abu-cloud-handoff')!)).toEqual({
        version: 11, state: { outgoing: {}, epochs, sent, serverConversations, writableOn: {} },
      });
    } finally {
      useHandoffStore.setState({ epochs: {}, sent: {}, serverConversations: {} });
    }
  });

  it('keeps the transfers to the cloud and the writable copies, and no move back, when loading the version 10 handoff store', async () => {
    const { useHandoffStore } = await import('@/core/cloud/handoffStore');
    const sent = { c: { serverId: 's', deviceId: 'd', requestId: 'r', queuedInputs: [], messageCount: 3 } };
    const epochs = { s: { dataEpoch: 'epoch', deletedCursor: 3 } };
    const serverConversations = { c: { serverId: 's', conversationId: 'cloud-c' } };
    try {
      const move = { serverId: 's', deviceId: 'd', requestId: 'r' };
      const outgoing = { o: { ...move, queuedInputs: [], locationRevision: 4 } };
      const writableOn = { w: { serverId: 's', deviceId: 'd', dataEpoch: 'epoch', conversationId: 'w' } };
      localStorage.setItem('abu-cloud-handoff', JSON.stringify({ version: 10, state: {
        outgoing, incoming: { i: move }, installed: { i: { ...move, completeId: 'c' } }, epochs, sent, serverConversations,
        earlierPairings: { c: { serverId: 's', deviceId: 'old' } }, writableOn,
      } }));
      await useHandoffStore.persist.rehydrate();
      expect(useHandoffStore.getState()).toMatchObject({ outgoing, epochs, sent, serverConversations, writableOn, moveBacks: {} });
      useHandoffStore.setState({ moveBacks: { w: { opId: 'move' } } });
      expect(JSON.parse(localStorage.getItem('abu-cloud-handoff')!)).toEqual({
        version: 11, state: { outgoing, epochs, sent, serverConversations, writableOn },
      });
    } finally {
      useHandoffStore.setState({ moveBacks: {}, outgoing: {}, epochs: {}, sent: {}, serverConversations: {}, writableOn: {} });
    }
  });

  it('all persisted stores should have version in their stored data', () => {
    for (const { key, minVersion } of PERSISTED_STORES) {
      const raw = localStorage.getItem(key);
      if (raw) {
        const parsed = JSON.parse(raw);
        expect(parsed.version, `${key} missing or outdated version`).toBeGreaterThanOrEqual(minVersion);
      }
    }
  });

  it('registry should cover all abu-* keys in localStorage', () => {
    const registeredKeys = new Set<string>(PERSISTED_STORES.map((s) => s.key));
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith('abu-')) {
        expect(registeredKeys.has(key), `localStorage key "${key}" not registered in PERSISTED_STORES`).toBe(true);
      }
    }
  });
});
