import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as tauriPath from '@tauri-apps/api/path';
import * as pluginFs from '@tauri-apps/plugin-fs';
import type { GoalState } from '@/core/goal/goalTypes';
import { setSkillNamePolicy } from '@/core/skill/skillNamePolicy';
import { createSettingsMirror } from '../../../../sidecar/src/settingsMirrorInstance';
import type { AgentRunParams } from '../../../../sidecar/src/agentLoopHost';
import * as agentLoopHost from '../../../../sidecar/src/agentLoopHost';
import * as tauriPathRun from '../../../../sidecar/src/shims/tauriPathRun';
import { testStore } from '../../testing/fixtures';
import { createBrowserTakeover } from './browserTakeover';
import { createNodeSecretRedactor } from './nodeSecretRedactor';
import * as workerResourceFs from './workerResourceFs';
import { runWorkerAttempt } from './workerRuntimeHost';
import { WorkerOutput } from './liveOutput';

const NOW = 1_796_860_800_000;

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
        locale: 'en-US',
        directories,
        daemon: daemon as never,
        redactor: createNodeSecretRedactor(),
        signal: new AbortController().signal,
        log: () => {},
        handoffRequested: () => false,
        browserTakeover: createBrowserTakeover(daemon as never, new AbortController().signal),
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
        locale: 'en-US',
        directories,
        daemon: daemon as never,
        redactor: createNodeSecretRedactor(),
        signal: new AbortController().signal,
        log: () => {},
        handoffRequested: () => false,
        browserTakeover: createBrowserTakeover(daemon as never, new AbortController().signal),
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

  it('strips a leading UTF-8 BOM when reading project skills and server text resources', async () => {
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
      const abu = join(directories.homeDir, '.abu');
      const localSkill = join(abu, 'projects', 'demo', 'skills', 'local');
      mkdirSync(localSkill, { recursive: true });
      mkdirSync(directories.tempDir, { recursive: true });
      writeFileSync(join(localSkill, 'SKILL.md'),
        '\uFEFF---\nname: summary\ndescription: Summarize project notes\n---\nPROJECT_BOM_SKILL_MARKER');
      const agentDir = join(abu, 'agents', 'reviewer');
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(join(agentDir, 'AGENT.md'),
        '\uFEFF---\nname: reviewer\ndescription: Review summaries\n---\nBOM_AGENT_MARKER');
      writeFileSync(join(abu, 'ABU.md'), '\uFEFFBOM_RULE_MARKER');
      writeFileSync(join(abu, 'SOUL.md'), '\uFEFFBOM_SOUL_MARKER');
      mkdirSync(join(abu, 'projects', 'demo', 'memory'), { recursive: true });
      writeFileSync(join(abu, 'projects', 'demo', 'memory', 'MEMORY.md'), '\uFEFFBOM_MEMORY_MARKER');

      const startAgent = vi.spyOn(agentLoopHost, 'handleAgentStart').mockImplementation(async (rawParams) => {
        const params = rawParams as AgentRunParams;
        return { version: 1, runId: params.runId, clientMessageId: params.clientMessageId!, acceptedAt: NOW, state: 'accepted', replay: false };
      });
      vi.spyOn(agentLoopHost, 'handleAgentRun').mockImplementation(async () => ({ reason: 'completed' }));

      let revision = 0;
      const daemon = {
        request: async (method: string) => {
          if (method === 'state.load') return null;
          if (method === 'env.file') return { entries: [] };
          if (method === 'state.save') return { revision: ++revision, stopRequested: false };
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
        locale: 'en-US',
        directories,
        daemon: daemon as never,
        redactor: createNodeSecretRedactor(),
        signal: new AbortController().signal,
        log: () => {},
        handoffRequested: () => false,
        browserTakeover: createBrowserTakeover(daemon as never, new AbortController().signal),
      });

      const params = startAgent.mock.calls[0][0] as AgentRunParams;
      const system = params.orchestration.systemPromptSections.map(section => section.text).join('\n');
      expect(params.orchestration.route).toMatchObject({
        type: 'skill',
        name: 'summary',
        skillContent: 'PROJECT_BOM_SKILL_MARKER',
      });
      expect(system).toContain('PROJECT_BOM_SKILL_MARKER');
      expect(system).toContain('reviewer');
      expect(system).toContain('BOM_RULE_MARKER');
      expect(system).toContain('BOM_SOUL_MARKER');
      expect(system).toContain('BOM_MEMORY_MARKER');
      expect(system).not.toContain('\uFEFF');
    } finally {
      dispose();
    }
  });
});
