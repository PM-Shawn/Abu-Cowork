import { mkdirSync, readdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { refreshSkills, verifySkills } from '../../env/skills';
import { invoke } from '@tauri-apps/api/core';
import { currentRuntimeHost, runtimeHostContext } from '../../../../sidecar/src/runtimeHostContext';
import { invoke as nativeInvoke } from '../../../../sidecar/src/shims/tauriCoreInvokeRun';
import { loadMemoryIndex, scanMemoryFiles } from '../../../../sidecar/src/shims/memdirScan';
import { getMemoryDir } from '../../../../sidecar/src/shims/memdirPaths';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as tauriPath from '@tauri-apps/api/path';
import * as pluginFs from '@tauri-apps/plugin-fs';
import type { GoalState } from '@/core/goal/goalTypes';
import type { RuntimeHost } from '@/core/agent/runtimeHost';
import { privateFilename } from '@/core/memdir/privateMemory';
import { getI18n } from '@/i18n';
import { setSkillNamePolicy } from '@/core/skill/skillNamePolicy';
import { createSettingsMirror } from '../../../../sidecar/src/settingsMirrorInstance';
import type { AgentRunParams } from '../../../../sidecar/src/agentLoopHost';
import * as agentLoopHost from '../../../../sidecar/src/agentLoopHost';
import * as tauriPathRun from '../../../../sidecar/src/shims/tauriPathRun';
import { testStore } from '../../testing/fixtures';
import { createLibrary } from '../../daemon/library';
import { createEventLog } from '../../link/events';
import { TransferRegistry } from '../../link/transfers';
import { daemonMethods } from '@abu/protocol/worker';
import { createExpertStops } from '../expertStops';
import { createBrowserTakeover } from './browserTakeover';
import { createNodeSecretRedactor } from './nodeSecretRedactor';
import * as workerResourceFs from './workerResourceFs';
import { runWorkerAttempt } from './workerRuntimeHost';
import { WorkerOutput } from './liveOutput';

const NOW = 1_796_860_800_000;
vi.mock('@/core/memdir/paths', () => import('../../../../sidecar/src/shims/memdirPaths'));
vi.mock('@/core/memdir/scan', () => import('../../../../sidecar/src/shims/memdirScan'));

function makeGoal(overrides: Partial<GoalState> = {}): GoalState {
  return {
    id: 'goal-1',
    revision: 1,
    objective: 'OLD_OBJECTIVE',
    phase: 'active',
    maxRounds: 50,
    roundsStarted: 1,
    consecutiveIdleRounds: 0,
    elapsedMs: 0,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeSavedSnapshot(goal: GoalState | undefined) {
  const conversation = {
    id: 'conv-res',
    title: 'Go',
    createdAt: NOW,
    updatedAt: NOW,
    status: 'running',
    messages: [],
    ...(goal ? { goal } : {}),
  };
  return {
    version: 1,
    runId: 'run-res',
    conversationId: 'conv-res',
    workspacePath: '/workspace',
    model: { providerId: 'p', modelId: 'm' },
    status: 'suspended',
    fileReads: [],
    entry: {
      userMessage: 'Go',
      clientMessageId: 'msg-1',
      orchestration: { route: { type: 'general', cleanInput: 'Go' }, systemPromptSections: [] },
      activeSkillInfoSnapshot: [],
      conversationSnapshot: conversation,
    },
    loop: {
      version: 1,
      loopId: 'run-res',
      conversation,
      execution: { id: 'run-res', conversationId: 'conv-res', loopId: 'run-res', steps: [], plannedSteps: [] },
      turnCount: 1,
      maxTurns: 10,
      consecutiveNoProgress: 0,
      semanticToolHistory: [],
      usageAnchor: null,
      maxOutputTokensRecoveryCount: 0,
      malformedToolCallRetried: false,
      textOnlyEndTurnNudge: { count: 0, sawToolCall: false, lastBatchAskedUser: false },
      browserDenials: { consecutiveDenials: 0, streakHasScripting: false, tripped: false },
      planMode: 'off',
      teamBounds: { dispatches: 0, consecutiveFailures: {}, lastFailure: {} },
      relevantMemoriesSection: '',
    },
  };
}

function makeSettings() {
  const settings = createSettingsMirror();
  settings.apply({
    language: 'en-US',
    providers: [{
      id: 'p',
      name: 'P',
      enabled: true,
      apiKey: 'k',
      baseUrl: 'https://example.invalid',
      apiFormat: 'anthropic',
      models: [{ id: 'm', name: 'M', enabled: true }],
    }],
    activeModel: { providerId: 'p', modelId: 'm' },
  } as never, 1);
  return settings;
}

describe('workerRuntimeHost goal synchronization', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('applies start.goalState on mode=resume over any saved snapshot goal, including when cleared', async () => {
    const { store, dispose } = testStore();
    try {
      const oldGoal = makeGoal({ objective: 'OLD_OBJECTIVE', revision: 1 });
      const editedGoal = makeGoal({ objective: 'EDITED_OBJECTIVE', revision: 2, updatedAt: NOW + 1000 });
      const savedSnapshot = makeSavedSnapshot(oldGoal);
      const directories = {
        appDataDir: store.dataDir,
        homeDir: join(store.dataDir, 'home'),
        memoryDir: join(store.dataDir, 'home', '.abu', 'memory'),
        tempDir: join(store.dataDir, 'tmp'),
        resourceDir: store.dataDir,
        workspaceDir: '/workspace',
      };
      mkdirSync(directories.homeDir, { recursive: true });
      mkdirSync(directories.tempDir, { recursive: true });

      const capturedGoals: Array<GoalState | undefined> = [];
      vi.spyOn(agentLoopHost, 'handleAgentStart').mockImplementation(async (rawParams) => {
        const params = rawParams as AgentRunParams;
        capturedGoals.push(params.conversationSnapshot.goal);
        return { version: 1, runId: params.runId, clientMessageId: params.clientMessageId!, acceptedAt: NOW, state: 'accepted', replay: false };
      });
      vi.spyOn(agentLoopHost, 'handleAgentRun').mockImplementation(async () => ({ reason: 'completed' }));

      const daemon = {
        request: async (method: string) => {
          if (method === 'state.load') return { revision: 1, state: structuredClone(savedSnapshot) };
          if (method === 'env.file') return { entries: [] };
          if (method === 'state.save') return { revision: 2, stopRequested: false };
          throw new Error(`unexpected ${method}`);
        },
        notify: () => {},
        receive: () => {},
        idle: async () => {},
        close: () => {},
      };

      // Case 1: edited goal passed via start.goalState overrides stale snapshot goal.
      await runWorkerAttempt({
        output: new WorkerOutput('conv-res', 'run-res', vi.fn()),
        start: {
          runId: 'run-res',
          conversationId: 'conv-res',
          mode: 'resume',
          history: { source: 'ledger', ledgerWatermark: 0 },
          hidden: false,
          permissionMode: 'smart',
          model: { providerId: 'p', modelId: 'm' },
          goalState: editedGoal,
          envId: 'conv-res',
          deviceTools: [],
          serverTools: [],
        },
        settings: makeSettings(),
        permissionMode: () => 'smart',
        locale: 'en-US',
        directories,
        daemon: daemon as never,
        redactor: createNodeSecretRedactor(),
        signal: new AbortController().signal,
        log: () => {},
        handoffRequested: () => false,
        browserTakeover: createBrowserTakeover(daemon as never, new AbortController().signal),
        expertStops: createExpertStops(),
      });
      expect(capturedGoals[0]?.objective).toBe('EDITED_OBJECTIVE');
      expect(capturedGoals[0]?.revision).toBe(2);

      // Case 2: cleared goal (absent start.goalState) removes the stale goal from the resumed snapshot.
      await runWorkerAttempt({
        output: new WorkerOutput('conv-res', 'run-res', vi.fn()),
        start: {
          runId: 'run-res',
          conversationId: 'conv-res',
          mode: 'resume',
          history: { source: 'ledger', ledgerWatermark: 0 },
          hidden: false,
          permissionMode: 'smart',
          model: { providerId: 'p', modelId: 'm' },
          envId: 'conv-res',
          deviceTools: [],
          serverTools: [],
        },
        settings: makeSettings(),
        permissionMode: () => 'smart',
        locale: 'en-US',
        directories,
        daemon: daemon as never,
        redactor: createNodeSecretRedactor(),
        signal: new AbortController().signal,
        log: () => {},
        handoffRequested: () => false,
        browserTakeover: createBrowserTakeover(daemon as never, new AbortController().signal),
        expertStops: createExpertStops(),
      });
      expect(capturedGoals[1]).toBeUndefined();
    } finally {
      dispose();
    }
  });

  it.each(['resume', 'edit', 'clear'])('uses worker.goal during startup and patches the running mirror (%s)', async (change) => {
    const { store, dispose } = testStore();
    try {
      const oldGoal = makeGoal({ objective: 'INITIAL_OBJECTIVE', revision: 1 });
      const startupGoal = change === 'clear' ? null : makeGoal({ objective: 'Edited at startup', revision: 2 });
      const liveGoal = makeGoal({ objective: 'LIVE_UPDATED_OBJECTIVE', revision: 2, updatedAt: NOW + 500 });
      const savedSnapshot = makeSavedSnapshot(oldGoal);
      const directories = {
        appDataDir: store.dataDir,
        homeDir: join(store.dataDir, 'home'),
        memoryDir: join(store.dataDir, 'home', '.abu', 'memory'),
        tempDir: join(store.dataDir, 'tmp'),
        resourceDir: store.dataDir,
        workspaceDir: '/workspace',
      };
      mkdirSync(directories.homeDir, { recursive: true });
      mkdirSync(directories.tempDir, { recursive: true });

      const listeners = new Set<(goal: GoalState | null) => void>();
      const convPatch = vi.spyOn(agentLoopHost, 'handleStateConvPatch').mockImplementation(() => {});
      const startAgent = vi.spyOn(agentLoopHost, 'handleAgentStart').mockImplementation(async (rawParams) => {
        const params = rawParams as AgentRunParams;
        for (const listener of listeners) listener(liveGoal);
        return { version: 1, runId: params.runId, clientMessageId: params.clientMessageId!, acceptedAt: NOW, state: 'accepted', replay: false };
      });
      vi.spyOn(agentLoopHost, 'handleAgentRun').mockImplementation(async () => {
        for (const listener of listeners) listener(null);
        return { reason: 'completed' };
      });

      let revision = change === 'resume' ? 1 : 0;
      const daemon = {
        request: async (method: string) => {
          if (method === 'state.load') return change === 'resume' ? { revision: 1, state: structuredClone(savedSnapshot) } : null;
          if (method === 'env.file') return { entries: [] };
          if (method === 'state.save') {
            if (++revision === 1) for (const listener of listeners) listener(startupGoal);
            return { revision, stopRequested: false };
          }
          if (method.startsWith('ledger.')) return { ok: true };
          throw new Error(`unexpected ${method}`);
        },
        notify: () => {},
        receive: () => {},
        idle: async () => {},
        close: () => {},
      };

      await runWorkerAttempt({
        output: new WorkerOutput('conv-res', 'run-res', vi.fn()),
        start: {
          runId: 'run-res',
          conversationId: 'conv-res',
          ...(change === 'resume' ? { mode: 'resume' } : { mode: 'new', message: 'Start' }),
          history: { source: 'ledger', ledgerWatermark: 0 },
          hidden: false,
          permissionMode: 'smart',
          model: { providerId: 'p', modelId: 'm' },
          goalState: oldGoal,
          envId: 'conv-res',
          deviceTools: [],
          serverTools: [],
        },
        settings: makeSettings(),
        permissionMode: () => 'smart',
        locale: 'en-US',
        directories,
        daemon: daemon as never,
        redactor: createNodeSecretRedactor(),
        signal: new AbortController().signal,
        log: () => {},
        handoffRequested: () => false,
        onGoalUpdate: (listener: (goal: GoalState | null) => void) => {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
      } as never);

      const params = startAgent.mock.calls[0][0] as AgentRunParams;
      expect(params.conversationSnapshot.goal).toEqual(change === 'resume' ? oldGoal : startupGoal ?? undefined);
      expect(params.payloadDigest).toBe(agentLoopHost.buildAgentRunPayloadDigest(params));
      expect(convPatch).toHaveBeenCalledWith({ runId: 'run-res', patch: { goal: liveGoal } });
      expect(convPatch).toHaveBeenCalledWith({ runId: 'run-res', patch: { goal: null } });
    } finally {
      dispose();
    }
  });

  it.each([['no', 'yes'], ['yes', 'no']])('preserves ambiguous %s / %s memories at startup and withholds them from workers', async (first, second) => {
    const { store, dispose } = testStore();
    try {
      const homeDir = join(store.dataDir, 'home');
      const dir = join(homeDir, '.abu', 'memory');
      const host = { memoryProjectKey: null, directories: { homeDir, appDataDir: store.dataDir } } as RuntimeHost;
      const suffix = (flag: string) => `type: user\nsource: user_manual\ncreated: 1\nupdated: 2\naccessCount: 0\nprivate: ${flag}\n---`;
      const raw = ['---', 'name: topic', 'description: example', suffix(first), suffix(second), '', '73000'].join('\n');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'pay_73000.md'), raw);
      const library = createLibrary(store, new TransferRegistry(store.now), createEventLog(store).publishEvent);
      await library.start();
      await runtimeHostContext.run(host, async () => {
        expect.soft(await loadMemoryIndex()).toBe('');
        expect.soft(await scanMemoryFiles()).toEqual([]);
      });
      expect(readFileSync(join(dir, 'pay_73000.md'), 'utf8')).toBe(raw);
      expect(readdirSync(dir).filter(name => name.endsWith('.md') && name !== 'MEMORY.md')).toEqual(['pay_73000.md']);
    } finally { dispose(); }
  });

  it('protects a private header followed immediately by a public example during server startup and worker reads', async () => {
    const { store, dispose } = testStore();
    try {
      const homeDir = join(store.dataDir, 'home');
      const dir = join(homeDir, '.abu', 'memory');
      const host = { memoryProjectKey: null, directories: { homeDir, appDataDir: store.dataDir } } as RuntimeHost;
      const body = 'text\ntype: user\nsource: user_manual\ncreated: 1\nupdated: 2\naccessCount: 0\nprivate: no\n---\n\n73000';
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'pay_73000.md'), '---\nname: topic\nprivate: yes\n---\n' + body);
      const library = createLibrary(store, new TransferRegistry(store.now), createEventLog(store).publishEvent);
      await library.start();
      await runtimeHostContext.run(host, async () => {
        expect.soft(await loadMemoryIndex()).not.toContain('73000');
        expect.soft(await scanMemoryFiles()).toMatchObject([{ private: true, filename: privateFilename('pay_73000.md') }]);
        expect(readFileSync(join(dir, privateFilename('pay_73000.md')), 'utf8')).toContain('\n---\n' + body);
      });
    } finally { dispose(); }
  });

  it('uses project skills and live memories in the worker and strips a leading UTF-8 BOM', async () => {
    const { store, dispose } = testStore();
    try {
      const directories = {
        appDataDir: store.dataDir,
        homeDir: join(store.dataDir, 'home'),
        memoryDir: join(store.dataDir, 'home', '.abu', 'memory'),
        tempDir: join(store.dataDir, 'tmp'),
        resourceDir: store.dataDir,
        workspaceDir: '/workspace',
      };
      vi.stubEnv('ABU_HOME_DIR', directories.homeDir);
      vi.stubEnv('ABU_APP_DATA_DIR', directories.appDataDir);
      vi.stubEnv('ABU_RESOURCE_DIR', directories.resourceDir);
      setSkillNamePolicy(() => true);
      vi.mocked(tauriPath.homeDir).mockImplementation(tauriPathRun.homeDir);
      vi.mocked(tauriPath.appDataDir).mockImplementation(tauriPathRun.appDataDir);
      vi.mocked(tauriPath.resolveResource).mockImplementation(tauriPathRun.resolveResource);
      vi.mocked(tauriPath.resolve).mockImplementation(tauriPathRun.resolve);
      vi.mocked(pluginFs.exists).mockImplementation(workerResourceFs.exists as never);
      vi.mocked(pluginFs.readDir).mockImplementation(workerResourceFs.readDir as never);
      vi.mocked(pluginFs.readTextFile).mockImplementation(workerResourceFs.readTextFile as never);
      vi.mocked(pluginFs.stat).mockImplementation(workerResourceFs.stat as never);
      vi.mocked(pluginFs.lstat).mockImplementation(workerResourceFs.lstat as never);
      vi.mocked(pluginFs.mkdir).mockImplementation(workerResourceFs.mkdir as never);
      vi.mocked(pluginFs.remove).mockImplementation(workerResourceFs.remove as never);
      vi.mocked(invoke).mockImplementation(nativeInvoke as never);
      const abu = join(directories.homeDir, '.abu');
      const localSkill = join(abu, 'projects', 'demo', 'skills', 'local');
      mkdirSync(localSkill, { recursive: true });
      mkdirSync(directories.tempDir, { recursive: true });
      writeFileSync(join(localSkill, 'SKILL.md'),
        '\uFEFF---\nname: summary\ndescription: Summarize project notes\nblocked-tools: [run_command]\nchain: [outline]\n---\nPROJECT_BOM_SKILL_MARKER');
      writeFileSync(join(localSkill, 'reference.md'), 'REFERENCE_MARKER');
      writeFileSync(join(localSkill, '.abu-sync-source'), 'builtin');
      const draft = join(abu, 'projects', 'demo', 'skills', 'drafts', 'pending');
      mkdirSync(draft, { recursive: true });
      writeFileSync(join(draft, 'SKILL.md'), '---\nname: pending\ndescription: Draft notes\n---\nDRAFT_MARKER');
      for (const name of ['summary', 'pending']) {
        const user = join(abu, 'skills', name);
        mkdirSync(user, { recursive: true });
        writeFileSync(join(user, 'SKILL.md'), `---\nname: ${name}\n---\nUSER_MARKER`);
        writeFileSync(join(user, 'reference.md'), 'USER_REFERENCE');
      }
      const outline = join(abu, 'projects', 'demo', 'skills', 'outline');
      mkdirSync(outline, { recursive: true });
      writeFileSync(join(outline, 'SKILL.md'), '---\nname: outline\ndescription: Outline notes\n---\nCHAIN_MARKER');
      const mount = join(store.dataDir, 'mount');
      mkdirSync(mount);
      const sources = { dataDir: store.dataDir, resourceDir: store.dataDir, projectKey: 'demo', runId: 'run-bom' };
      await refreshSkills(mount, sources);
      for (const name of ['legacy-user', 'legacy-builtin']) {
        mkdirSync(join(mount, name));
        writeFileSync(join(mount, name, 'SKILL.md'), `---\nname: ${name}\n---\nLegacy skill`);
      }
      writeFileSync(join(mount, 'legacy-builtin', '.abu-sync-builtin'), '');
      verifySkills(mount, sources.runId);
      writeFileSync(join(localSkill, 'SKILL.md'), '---\nname: summary\n---\nNEW_MARKER');
      writeFileSync(join(localSkill, 'reference.md'), 'NEW_REFERENCE');
      writeFileSync(join(abu, 'task-log.json'), JSON.stringify([{ category: 'writing', timestamp: NOW, success: true, summary: 'alpha task' }]));
      const agentDir = join(abu, 'agents', 'reviewer');
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(join(agentDir, 'AGENT.md'),
        '\uFEFF---\nname: reviewer\ndescription: Review summaries\n---\nBOM_AGENT_MARKER');
      writeFileSync(join(abu, 'ABU.md'), '\uFEFFBOM_RULE_MARKER');
      writeFileSync(join(abu, 'SOUL.md'), '\uFEFFBOM_SOUL_MARKER');
      mkdirSync(join(abu, 'projects', 'demo', 'memory'), { recursive: true });
      writeFileSync(join(abu, 'projects', 'demo', 'memory', 'MEMORY.md'), '- [old](bad.md)\nSENSITIVE_CONTINUATION');
      writeFileSync(join(abu, 'projects', 'demo', 'memory', 'bad.md'), 'broken');
      mkdirSync(join(abu, 'memory'), { recursive: true });
      writeFileSync(join(abu, 'memory', 'readable.md'), '\uFEFF---\nname: valid\ndescription: BOM_MEMORY_MARKER\n---\n\nbody\n');

      const startAgent = vi.spyOn(agentLoopHost, 'handleAgentStart').mockImplementation(async (rawParams) => {
        const params = rawParams as AgentRunParams;
        return { version: 1, runId: params.runId, clientMessageId: params.clientMessageId!, acceptedAt: NOW, state: 'accepted', replay: false };
      });
      const patch = vi.spyOn(agentLoopHost, 'handleStateConvPatch').mockImplementation(() => {});
      vi.spyOn(agentLoopHost, 'handleAgentRun').mockImplementation(async () => {
        const host = currentRuntimeHost()!;
        const tools = host.toolInvoker;
        const call = (name: string, input: Record<string, unknown>) =>
          tools.executeAnyTool(name, input, undefined, undefined, { toolCallId: 'call-' + name });
        const loaded = await call('use_skill', { skill_name: 'summary', context: 'notes' });
        expect(JSON.parse(String(await call('skill_view', { name: 'summary' })))).toMatchObject({
          source: 'workspace-auto', content: 'PROJECT_BOM_SKILL_MARKER', supporting_files: ['reference.md'],
        });
        expect(JSON.parse(String(await call('skill_view', { name: 'pending' })))).toMatchObject({
          source: 'draft', content: 'DRAFT_MARKER',
        });
        expect(loaded).toContain('PROJECT_BOM_SKILL_MARKER');
        expect(loaded).toContain('CHAIN_MARKER');
        for (const source of ['user', 'builtin']) {
          expect(JSON.parse(String(await call('skill_view', { name: 'legacy-' + source })))).toMatchObject({ source });
        }
        expect(loaded).toContain('ARGUMENTS: notes');
        expect(await call('read_skill_file', { skill_name: 'summary', path: 'reference.md' })).toBe('REFERENCE_MARKER');
        expect(await call('skill_view', { name: 'summary', file_path: 'reference.md' })).toBe('REFERENCE_MARKER');
        expect(await call('skill_view', { name: 'summary', file_path: '../outline/SKILL.md' })).not.toContain('CHAIN_MARKER');
        expect(patch).toHaveBeenCalledWith(expect.objectContaining({
          patch: expect.objectContaining({ activeSkills: ['summary', 'outline'], activeSkillArgs: { summary: 'notes' },
            activeSkillInfo: [{ name: 'summary', blockedTools: ['run_command'] }, { name: 'outline' }] }),
        }));
        // The version history of a canvas file, with the home folder reached through a link.
        const history = join('.abu', 'canvas-history', 'page', 'index.json');
        symlinkSync(directories.homeDir, join(store.dataDir, 'home-link'));
        const { homeDir } = directories;
        directories.homeDir = join(store.dataDir, 'home-link');
        await invoke('atomic_write_text', { path: join(directories.homeDir, history), content: '{"seq":1}' });
        expect(readFileSync(join(homeDir, history), 'utf8')).toBe('{"seq":1}');
        await expect(invoke('atomic_write_text', { path: join(directories.homeDir, '.abu', 'ABU.md'), content: 'edit' }))
          .rejects.toThrow('outside this task');
        directories.homeDir = homeDir;
        const names = ['alpha', 'beta'];
        const epoch = () => invoke('memory_epoch', { forModel: true });
        const before = await epoch();
        const saved = await Promise.all(names.map(name => call('update_memory', { name, content: name + ' preference' })));
        const updated = await epoch();
        expect(updated).not.toBe(before);
        const entries = await scanMemoryFiles('/workspace');
        expect(tools.memoryRevision).toBe(2);
        expect(entries.map(e => e.name).sort(), JSON.stringify(saved)).toEqual(names);
        const index = () => readFileSync(join(abu, 'projects', 'demo', 'memory', 'MEMORY.md'), 'utf8');
        for (const { filename } of entries) expect(index()).toContain(filename);
        expect(await call('recall', { query: 'alpha' })).toBe(getI18n().toolResult.recall.memoryReadFailed);
        unlinkSync(join(abu, 'projects', 'demo', 'memory', 'bad.md'));
        const recalled = await call('recall', { query: 'alpha' });
        expect(recalled).toContain('alpha preference');
        expect(recalled).toContain('alpha task');
        expect(await epoch()).toBe(updated);
        expect((await scanMemoryFiles('/workspace')).find(e => e.name === 'alpha')?.accessCount).toBe(1);
        expect(await loadMemoryIndex('/workspace')).toContain('alpha');
        const { filename } = entries[0];
        await call('update_memory', { action: 'edit', filename, content: 'revised note' });
        expect(await call('read_memory', { filename })).toContain('revised note');
        expect((await scanMemoryFiles('/workspace')).find(e => e.filename === filename)?.accessCount).toBeGreaterThan(0);
        await call('update_memory', { action: 'delete', filename });
        expect(index()).not.toContain(filename);
        expect(await scanMemoryFiles('/workspace')).toHaveLength(1);
        await runtimeHostContext.run({ ...host, memoryProjectKey: null }, async () => {
          expect(await getMemoryDir('/workspace')).toBe(directories.memoryDir);
          await call('update_memory', { name: 'global', content: 'global note' });
          expect(await loadMemoryIndex(null)).toContain('global');
          expect(await scanMemoryFiles('/workspace')).toEqual([]);
          expect(await scanMemoryFiles(null)).toHaveLength(2);
        });
        return { reason: 'completed' };
      });

      let revision = 0;
      const library = createLibrary(store, new TransferRegistry(store.now), createEventLog(store).publishEvent);
      const daemon = {
        request: async (method: string, params: { op: string; path: { root: string; path: string } }) => {
          if (method === 'memory.epoch') return library.epoch();
          if (method === 'memory.commit') return library.commitMemory('demo', daemonMethods['memory.commit'].params.parse(params));
          if (method === 'memory.touch') return library.touchMemory('demo', daemonMethods['memory.touch'].params.parse(params));
          if (method === 'state.load') return null;
          if (method === 'memory.conversations' || method === 'memory.conversations.search') return [];
          if (method === 'env.file' && params.path.root === 'skills') {
            const target = join(mount, params.path.path);
            if (params.op === 'read') return { data: readFileSync(target).toString('base64') };
            if (params.op !== 'list') throw new Error('Unexpected skill write');
            return { entries: readdirSync(target, { withFileTypes: true }).map(e => ({
              name: e.name, kind: e.isDirectory() ? 'directory' : 'file',
            })) };
          }
          if (method === 'env.file') return { entries: [] };
          if (method === 'state.save') return { revision: ++revision, stopRequested: false };
          if (method.startsWith('ledger.')) return { ok: true };
          throw new Error(`unexpected ${method}`);
        },
        notify: () => {},
        receive: () => {},
        idle: async () => {},
        close: () => {},
      };

      await runWorkerAttempt({
        output: new WorkerOutput('conv-bom', 'run-bom', vi.fn()),
        start: {
          runId: 'run-bom',
          conversationId: 'conv-bom',
          mode: 'new',
          projectKey: 'demo',
          message: '/summary Summarize the notes.',
          history: { source: 'ledger', ledgerWatermark: 0 },
          hidden: false,
          permissionMode: 'smart',
          model: { providerId: 'p', modelId: 'm' },
          envId: 'conv-bom',
          deviceTools: [],
          serverTools: [],
        },
        settings: makeSettings(),
        permissionMode: () => 'smart',
        locale: 'en-US',
        directories,
        daemon: daemon as never,
        redactor: createNodeSecretRedactor(),
        signal: new AbortController().signal,
        log: () => {},
        handoffRequested: () => false,
        browserTakeover: createBrowserTakeover(daemon as never, new AbortController().signal),
        expertStops: createExpertStops(),
      });

      const params = startAgent.mock.calls[0][0] as AgentRunParams;
      const system = params.orchestration.systemPromptSections.map(section => section.text).join('\n');
      expect(params.orchestration.route).toMatchObject({
        type: 'skill',
        name: 'summary',
        skillContent: 'PROJECT_BOM_SKILL_MARKER',
      });
      expect(system).toContain('PROJECT_BOM_SKILL_MARKER');
      const skills = params.orchestration.systemPromptSections.find(section => section.name === 'available-skills');
      expect(skills?.text).toContain('summary');
      expect(skills?.text).toContain('Summarize project notes');
      expect(skills?.text).not.toContain('pending');
      expect(system).toContain('clipboard_read');
      expect(system).toContain('Never claim');
      expect(system).toContain('Chat channels are connected on the computer.');
      expect(system).toContain('reviewer');
      expect(system).toContain('BOM_RULE_MARKER');
      expect(system).toContain('BOM_SOUL_MARKER');
      expect(system).toContain('BOM_MEMORY_MARKER');
      expect(system).not.toContain('SENSITIVE_CONTINUATION');
      expect(system).not.toContain('\uFEFF');
    } finally {
      dispose();
    }
  });
});
