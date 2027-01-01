import fs from 'node:fs';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./registry', () => ({
  agentRegistry: {
    getAgent: vi.fn((name: string) => name === 'writer'
      ? { name: 'writer', description: 'writes reports', systemPrompt: 'write', filePath: '/agents/writer/AGENT.md' }
      : { name: 'abu', systemPrompt: 'test persona', description: 'desktop assistant' }),
    getAvailableAgents: vi.fn().mockReturnValue([]),
  },
}));

vi.mock('../skill/loader', () => ({
  skillLoader: {
    ready: vi.fn().mockResolvedValue(undefined),
    getSkill: vi.fn(),
    loadSkill: vi.fn().mockResolvedValue(null),
    refreshSkill: vi.fn().mockResolvedValue(undefined),
    listSupportingFiles: vi.fn().mockResolvedValue([]),
    getAvailableSkills: vi.fn().mockReturnValue([]),
  },
}));

vi.mock('../memdir/scan', () => ({
  loadMemoryIndex: vi.fn().mockResolvedValue('memory index'),
  scanMemoryFiles: vi.fn().mockResolvedValue([]),
  readMemoryFile: vi.fn().mockResolvedValue(null),
}));

vi.mock('./projectRules', () => ({
  loadAllRules: vi.fn().mockResolvedValue('project rules'),
}));

vi.mock('../session/sessionDir', () => ({
  getSessionOutputDir: vi.fn().mockResolvedValue('/session-output'),
}));

vi.mock('../../utils/platform', () => ({
  isWindows: vi.fn().mockReturnValue(false),
}));

vi.mock('../../utils/electronHost', () => ({
  hasElectronCommandHost: vi.fn().mockReturnValue(true),
}));

vi.mock('../mcp/client', () => ({
  mcpManager: { isConnected: vi.fn((name: string) => name === 'abu-browser') },
}));

import { useSettingsStore } from '@/stores/settingsStore';
// The desktop resources load before the desktop entry modules here. Their own imports
// (conversation reader → chat store → … → agentLoopRunner) reach those modules while the
// resources are still loading, so the entry modules must not read them at load time.
import { createOrchestrator } from './orchestratorCore';
import { createEntryOrchestration } from './entryOrchestrationCore';
import { desktopOrchestrationResources } from './desktopOrchestrationResources';
import { precomputeOrchestration } from './entryOrchestration';
import { buildSystemPrompt, routeInput } from './orchestrator';

const CORE_MODULES = ['orchestratorCore.ts', 'entryOrchestrationCore.ts', 'lifecycleHooksCore.ts'];

function importedModules(file: string): string[] {
  const source = fs.readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');
  return ts.preProcessFile(source, true, true).importedFiles.map(entry => entry.fileName);
}

describe('orchestration Core modules', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T09:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(['hello', '@writer draft the weekly report', '/unknown-skill run it'])(
    'builds the same route and system prompt from the desktop resources as precomputeOrchestration for %s',
    async (input) => {
      const entry = { settingsForModel: useSettingsStore.getState() };
      const core = createEntryOrchestration(desktopOrchestrationResources, createOrchestrator(desktopOrchestrationResources));

      const fromCore = await core('core-conversation', input, undefined, entry);
      const fromDesktop = await precomputeOrchestration('core-conversation', input, undefined, entry);

      expect(fromCore).toEqual(fromDesktop);
      expect(fromCore.systemPromptSections.length).toBeGreaterThan(0);
    },
  );

  it('gives the desktop orchestrator the same prompt text as a Core orchestrator over the desktop resources', async () => {
    const core = createOrchestrator(desktopOrchestrationResources);
    const route = routeInput('hello');

    expect(core.routeInput('hello')).toEqual(route);
    expect(await core.buildSystemPrompt(route, 'base prompt', 'core-conversation'))
      .toBe(await buildSystemPrompt(route, 'base prompt', 'core-conversation'));
  });

  it.each(CORE_MODULES)('%s does not import the desktop stores', (file) => {
    const modules = importedModules(file);

    expect(modules.length).toBeGreaterThan(0);
    expect(modules.filter(name => /(^|\/)stores\//.test(name))).toEqual([]);
  });
});
