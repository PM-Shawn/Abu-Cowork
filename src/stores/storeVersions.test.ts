import { describe, it, expect, beforeAll } from 'vitest';

// All persisted stores must be registered here.
// When adding a new persist store, add it to this list — otherwise this test fails.
const PERSISTED_STORES = [
  { key: 'abu-settings', minVersion: 55 },
  { key: 'abu-chat', minVersion: 18 },
  { key: 'abu-app', minVersion: 1 },
    { key: 'abu-app-drafts', minVersion: 2 },
  { key: 'abu-scratchpad-store', minVersion: 1 },
  { key: 'abu-permissions', minVersion: 1 },
  { key: 'abu-workspace', minVersion: 1 },
  { key: 'abu-mcp-store', minVersion: 1 },
  { key: 'abu-schedule', minVersion: 7 },
  { key: 'abu-triggers', minVersion: 4 },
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
  { key: 'abu-cloud-handoff', minVersion: 3 },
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
  await import('./scheduleStore');
  await import('./triggerStore');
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
  await import('@/core/cloud/handoff');
}, 120_000); // Store imports trigger on-the-fly transforms; under v8 coverage instrumentation a cold cache exceeds 30s, so allow a generous ceiling (inline timeout overrides global hookTimeout)

describe('Store version compliance', () => {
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
