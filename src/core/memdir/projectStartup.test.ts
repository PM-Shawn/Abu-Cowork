// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { useScheduleStore } from '@/stores/scheduleStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useWorkspaceStore } from '@/stores/workspaceStore';
import { collectProjectPaths, startProjectMigration } from './projectStartup';

const SETTINGS_KEY = 'abu-settings';

describe('project startup', () => {
  describe('settings of an earlier version', () => {
    let grantLock: () => void;

    beforeEach(() => {
      const granted = new Promise<void>(resolve => { grantLock = resolve; });
      Object.defineProperty(navigator, 'locks', {
        value: { request: (_name: string, task: () => unknown) => granted.then(task) },
        configurable: true,
      });
      useWorkspaceStore.setState({ recentPaths: ['/recent'] });
      vi.mocked(invoke).mockClear();
    });

    afterEach(async () => {
      grantLock();
      localStorage.removeItem(SETTINGS_KEY);
      await useSettingsStore.persist.rehydrate();
      Reflect.deleteProperty(navigator, 'locks');
      useWorkspaceStore.setState({ recentPaths: [] });
    });

    it('submits the paths once the migrated settings are written', async () => {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ state: { language: 'zh-CN' }, version: 53 }));
      void useSettingsStore.persist.rehydrate();
      const startup = startProjectMigration();
      await Promise.resolve();
      expect(invoke).not.toHaveBeenCalled();
      grantLock();
      await startup;
      expect(useSettingsStore.persist.hasHydrated()).toBe(true);
      expect(vi.mocked(invoke).mock.calls[0]).toEqual(['project_start', { paths: ['/recent'] }]);
    });

    it('submits no paths when the settings cannot be read', async () => {
      localStorage.setItem(SETTINGS_KEY, '{');
      void useSettingsStore.persist.rehydrate();
      await startProjectMigration();
      expect(vi.mocked(invoke).mock.calls[0]).toEqual(['project_start', { paths: null }]);
    });
  });

  it('starts before anything else can reach the project host', () => {
    vi.mocked(invoke).mockClear();
    void startProjectMigration();
    expect(vi.mocked(invoke).mock.calls[0][0]).toBe('project_start');
  });

  it('only submits paths once all sources have hydrated', async () => {
    await startProjectMigration();
    expect(invoke).toHaveBeenLastCalledWith('project_start', { paths: expect.any(Array) });
    const hydrated = vi.spyOn(useScheduleStore.persist, 'hasHydrated').mockReturnValue(false);
    try {
      await startProjectMigration();
      expect(invoke).toHaveBeenLastCalledWith('project_start', { paths: null });
    } finally {
      hydrated.mockRestore();
    }
  });

  const sources = {
    conversationIndex: { archived: { workspacePath: '/chat' }, imported: { workspacePath: '/import' } },
    projects: { archived: { workspacePath: '/project' } },
    tasks: { disabled: { workspacePath: '/schedule' } },
    triggers: {
      one: { action: { workspacePath: '/trigger' }, source: { type: 'im' } },
      two: { action: {}, source: { type: 'file', path: '/file' } },
    },
    channels: { bot: { workspacePaths: ['/channel1', '/channel2'] } },
    recentPaths: ['/project', '/recent'],
  };
  it.each([
    ['conversationIndex', ['/chat', '/import']],
    ['projects', ['/project']],
    ['tasks', ['/schedule']],
    ['triggers', ['/trigger', '/file']],
    ['channels', ['/channel1', '/channel2']],
    ['recentPaths', ['/project', '/recent']],
  ] as const)('includes workspaces known only to %s', (key, expected) => {
    expect(collectProjectPaths({
      conversationIndex: {}, projects: {}, tasks: {}, triggers: {}, channels: {}, recentPaths: [],
      [key]: sources[key],
    })).toEqual(expected);
  });

  it('prepares a folder shared by several sources once', () => {
    expect(collectProjectPaths(sources).sort()).toEqual(['/channel1', '/channel2', '/chat', '/file', '/import', '/project', '/recent', '/schedule', '/trigger']);
  });
});
