// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { useScheduleStore } from '@/stores/scheduleStore';
import { collectProjectPaths, startProjectMigration } from './projectStartup';

describe('project startup', () => {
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
