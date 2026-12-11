import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { immer } from 'zustand/middleware/immer';
import type { AutomationHandover } from '@/types/schedule';
import { generateId } from '@/lib/utils';
import type {
  Trigger,
  TriggerRun,
  TriggerOutputStatus,
  TriggerStatus,
  TriggerSource,
  TriggerSourceType,
  TriggerFilter,
  TriggerFilterType,
  TriggerAction,
  TriggerOutput,
  DebounceConfig,
  QuietHoursConfig,
} from '../types/trigger';
import { useIMChannelStore } from './imChannelStore';

const MAX_RUNS_PER_TRIGGER = 20;

// --- Store types ---

/** Template defaults passed when opening editor from a template card */
export interface EditorTemplateDefaults {
  name?: string;
  sourceType?: TriggerSourceType;
  filterType?: TriggerFilterType;
  prompt?: string;
  keywords?: string;
}

interface TriggerState {
  triggers: Record<string, Trigger>;
  cloudTriggers: Record<string, Trigger>;
  desktopHistory: Record<string, Trigger>;
  pendingAdoptions: Record<string, AutomationHandover<Trigger>>;
  pendingReleases: Record<string, AutomationHandover<Trigger>>;
  // UI state (not persisted)
  selectedTriggerId: string | null;
  showEditor: boolean;
  editingTriggerId: string | null;
  editorTemplateDefaults: EditorTemplateDefaults | null;
}

interface TriggerActions {
  // CRUD
  upsert: (trigger: Trigger) => void;
  beginAdoption: (handover: AutomationHandover<Trigger>) => void;
  finishAdoption: (id: string) => void;
  receiveCloudTrigger: (trigger: Trigger) => void;
  beginRelease: (handover: AutomationHandover<Trigger>) => void;
  finishRelease: (id: string) => void;
  receiveDeviceTrigger: (trigger: Trigger) => void;
  createTrigger: (data: {
    name: string;
    description?: string;
    source: TriggerSource;
    filter: TriggerFilter;
    action: TriggerAction;
    debounce: DebounceConfig;
    quietHours?: QuietHoursConfig;
    output?: TriggerOutput;
    projectId?: string;
  }) => string;
  updateTrigger: (
    id: string,
    data: Partial<{
      name: string;
      description: string | undefined;
      source: TriggerSource;
      filter: TriggerFilter;
      action: TriggerAction;
      debounce: DebounceConfig;
      quietHours: QuietHoursConfig | undefined;
      output: TriggerOutput | undefined;
      projectId: string | undefined;
    }>
  ) => void;
  deleteTrigger: (id: string) => void;

  // Control
  setTriggerStatus: (id: string, status: TriggerStatus) => void;

  // Run tracking
  appendRun: (run: TriggerRun) => void;
  updateRun: (id: string, patch: Partial<TriggerRun>) => void;
  startRun: (triggerId: string, conversationId: string, eventSummary?: string) => string;
  completeRun: (triggerId: string, runId: string) => void;
  errorRun: (triggerId: string, runId: string, error: string) => void;
  addSkippedRun: (triggerId: string, status: 'filtered' | 'debounced', eventSummary?: string) => void;
  removeRun: (triggerId: string, runId: string) => void;
  updateRunOutput: (triggerId: string, runId: string, status: TriggerOutputStatus, error?: string) => void;

  // Query
  getActiveTriggers: () => Trigger[];
  getActiveTriggerCount: () => number;

  // UI state
  setSelectedTriggerId: (id: string | null) => void;
  openEditor: (triggerId?: string, templateDefaults?: EditorTemplateDefaults) => void;
  closeEditor: () => void;
}

export type TriggerStore = TriggerState & TriggerActions;

export const useTriggerStore = create<TriggerStore>()(
  persist(
    immer((set, get) => ({
      triggers: {},
      cloudTriggers: {},
      desktopHistory: {},
      pendingAdoptions: {},
      pendingReleases: {},
      selectedTriggerId: null,
      showEditor: false,
      editingTriggerId: null,
      editorTemplateDefaults: null,

      // CRUD
      upsert: (trigger) => {
        set((state) => {
          state.triggers[trigger.id] = trigger;
        });
      },

      beginAdoption: (handover) => set((state) => { state.pendingAdoptions[handover.definition.id] = handover; }),
      finishAdoption: (id) => set((state) => { delete state.pendingAdoptions[id]; }),
      receiveCloudTrigger: (trigger) => set((state) => {
        const desktop = state.triggers[trigger.id];
        if (desktop) state.desktopHistory[trigger.id] = desktop;
        delete state.triggers[trigger.id];
        delete state.pendingAdoptions[trigger.id];
        state.cloudTriggers[trigger.id] = trigger;
      }),
      beginRelease: (handover) => set((state) => { state.pendingReleases[handover.definition.id] = handover; }),
      finishRelease: (id) => set((state) => { delete state.pendingReleases[id]; }),
      receiveDeviceTrigger: (trigger) => set((state) => {
        const history = state.desktopHistory[trigger.id];
        state.triggers[trigger.id] = {
          ...trigger,
          runs: history?.runs ?? [],
          totalRuns: history?.totalRuns ?? 0,
          lastTriggeredAt: history?.lastTriggeredAt,
        };
        delete state.desktopHistory[trigger.id];
        delete state.cloudTriggers[trigger.id];
      }),

      createTrigger: (data) => {
        const id = generateId();
        const now = Date.now();
        const trigger: Trigger = {
          id,
          name: data.name,
          description: data.description,
          status: 'active',
          source: data.source,
          filter: data.filter,
          action: data.action,
          debounce: data.debounce,
          quietHours: data.quietHours,
          output: data.output,
          projectId: data.projectId,
          createdAt: now,
          updatedAt: now,
          runs: [],
          totalRuns: 0,
        };
        get().upsert(trigger);
        return id;
      },

      updateTrigger: (id, data) => {
        set((state) => {
          const trigger = state.triggers[id];
          if (!trigger) return;
          if (data.name !== undefined) trigger.name = data.name;
          if (data.description !== undefined) trigger.description = data.description;
          if (data.source !== undefined) trigger.source = data.source;
          if (data.filter !== undefined) trigger.filter = data.filter;
          if (data.action !== undefined) trigger.action = data.action;
          if (data.debounce !== undefined) trigger.debounce = data.debounce;
          if (data.quietHours !== undefined) trigger.quietHours = data.quietHours;
          if (data.output !== undefined) trigger.output = data.output;
          if (data.projectId !== undefined) trigger.projectId = data.projectId;
          trigger.updatedAt = Date.now();
        });
      },

      deleteTrigger: (id) => {
        set((state) => {
          delete state.triggers[id];
          if (state.selectedTriggerId === id) {
            state.selectedTriggerId = null;
          }
        });
      },

      // Control
      setTriggerStatus: (id, status) => {
        set((state) => {
          const trigger = state.triggers[id];
          if (trigger) {
            trigger.status = status;
            trigger.updatedAt = Date.now();
          }
        });
      },

      // Run tracking
      appendRun: (run) => {
        set((state) => {
          const trigger = state.triggers[run.triggerId] ?? state.desktopHistory[run.triggerId];
          if (!trigger) return;
          trigger.runs.unshift(run);
          if (trigger.runs.length > MAX_RUNS_PER_TRIGGER) {
            trigger.runs = trigger.runs.slice(0, MAX_RUNS_PER_TRIGGER);
          }
          trigger.totalRuns += 1;
          trigger.lastTriggeredAt = run.startedAt;
        });
      },

      updateRun: (id, patch) => {
        set((state) => {
          for (const trigger of [...Object.values(state.triggers), ...Object.values(state.desktopHistory)]) {
            const run = trigger.runs.find((record) => record.id === id);
            if (!run) continue;
            Object.assign(run, patch);
            if (patch.completedAt !== undefined && (patch.status === 'completed' || patch.status === 'error')) {
              trigger.updatedAt = patch.completedAt;
            }
            return;
          }
        });
      },

      startRun: (triggerId, conversationId, eventSummary) => {
        const runId = generateId();
        get().appendRun({
          id: runId,
          triggerId,
          conversationId,
          startedAt: Date.now(),
          status: 'running',
          eventSummary,
        });
        return runId;
      },

      completeRun: (triggerId, runId) => {
        set((state) => {
          const trigger = state.triggers[triggerId];
          if (!trigger) return;
          const run = trigger.runs.find((r) => r.id === runId);
          if (run) {
            run.status = 'completed';
            run.completedAt = Date.now();
          }
          trigger.updatedAt = Date.now();
        });
      },

      errorRun: (triggerId, runId, error) => {
        set((state) => {
          const trigger = state.triggers[triggerId];
          if (!trigger) return;
          const run = trigger.runs.find((r) => r.id === runId);
          if (run) {
            run.status = 'error';
            run.completedAt = Date.now();
            run.error = error;
          }
          trigger.updatedAt = Date.now();
        });
      },

      addSkippedRun: (triggerId, status, eventSummary) => {
        const now = Date.now();
        get().appendRun({
          id: generateId(),
          triggerId,
          conversationId: '',
          startedAt: now,
          completedAt: now,
          status,
          eventSummary,
        });
      },

      removeRun: (triggerId, runId) => {
        set((state) => {
          const trigger = state.triggers[triggerId];
          if (!trigger) return;
          trigger.runs = trigger.runs.filter((r) => r.id !== runId);
        });
      },

      updateRunOutput: (triggerId, runId, status, error) => {
        set((state) => {
          const trigger = state.triggers[triggerId];
          if (!trigger) return;
          const run = trigger.runs.find((r) => r.id === runId);
          if (run) {
            run.outputStatus = status;
            if (status === 'sent') run.outputSentAt = Date.now();
            if (error) run.outputError = error;
          }
        });
      },

      // Query
      getActiveTriggers: () => {
        const { triggers } = get();
        return Object.values(triggers).filter((t) => t.status === 'active');
      },

      getActiveTriggerCount: () => {
        const { triggers } = get();
        return Object.values(triggers).filter((t) => t.status === 'active').length;
      },

      // UI state
      setSelectedTriggerId: (id) => {
        set((state) => {
          state.selectedTriggerId = id;
        });
      },

      openEditor: (triggerId, templateDefaults) => {
        set((state) => {
          state.showEditor = true;
          state.editingTriggerId = triggerId ?? null;
          state.editorTemplateDefaults = templateDefaults ?? null;
        });
      },

      closeEditor: () => {
        set((state) => {
          state.showEditor = false;
          state.editingTriggerId = null;
          state.editorTemplateDefaults = null;
        });
      },
    })),
    {
      name: 'abu-triggers',
      version: 5,
      partialize: (state) => ({
        triggers: state.triggers,
        desktopHistory: state.desktopHistory,
        pendingAdoptions: state.pendingAdoptions,
        pendingReleases: state.pendingReleases,
      }),
      migrate: (persisted, version) => {
        if (version < 5) {
          const state = persisted as Partial<TriggerState>;
          state.desktopHistory ??= {};
          state.pendingAdoptions ??= {};
          state.pendingReleases ??= {};
        }
        // v1 → v2: TriggerRun gains outputStatus/outputError/outputSentAt; Trigger gains output
        // No data transformation needed — new fields are optional
        if (version < 2) {
          // no-op, new fields are optional
        }

        // v2 → v3: IMSource loses platform/appId/appSecret, gains channelId
        //           TriggerOutput target 'reply_source' → 'im_channel'
        if (version < 3) {
          const state = persisted as { triggers?: Record<string, Record<string, unknown>> };
          if (state.triggers) {
            for (const trigger of Object.values(state.triggers)) {
              const source = trigger.source as Record<string, unknown> | undefined;
              if (source?.type === 'im' && source.appId) {
                // Try to find an existing IM channel matching platform + appId
                let matchedChannelId: string | undefined;

                const channels = useIMChannelStore.getState().channels;
                for (const ch of Object.values(channels)) {
                  if (ch.platform === source.platform && ch.appId === source.appId) {
                    matchedChannelId = ch.id;
                    break;
                  }
                }

                // If no matching channel found, create one
                if (!matchedChannelId) {
                  matchedChannelId = useIMChannelStore.getState().addChannel({
                    platform: source.platform as 'dchat' | 'feishu' | 'dingtalk' | 'wecom' | 'slack',
                    name: `${source.platform} (migrated)`,
                    appId: String(source.appId),
                    appSecret: String(source.appSecret ?? ''),
                  });
                }

                // Update source: remove old fields, add channelId
                source.channelId = matchedChannelId ?? '';
                delete source.platform;
                delete source.appId;
                delete source.appSecret;
              }

              // Migrate output target
              const output = trigger.output as Record<string, unknown> | undefined;
              if (output?.target === 'reply_source') {
                output.target = 'im_channel';
                // Use the IM source's channel ID for output
                const src = trigger.source as Record<string, unknown> | undefined;
                if (src?.type === 'im' && src.channelId) {
                  output.outputChannelId = src.channelId;
                }
              }
            }
          }
        }

        // v3 → v4: added optional projectId on Trigger. No data transform needed.
        if (version < 4) {
          // no-op, projectId is optional
        }

        return persisted;
      },
      onRehydrateStorage: () => (state) => {
        if (!state) return;
        // Reset UI state
        state.selectedTriggerId = null;
        state.showEditor = false;
        state.editingTriggerId = null;
        state.editorTemplateDefaults = null;
        // Reset any stuck running runs and pending output statuses
        const now = Date.now();
        for (const trigger of Object.values(state.triggers)) {
          for (const run of trigger.runs) {
            if (run.status === 'running') {
              run.status = 'error';
              run.completedAt = now;
              run.error = 'App restarted during execution';
            }
            if (run.outputStatus === 'pending') {
              run.outputStatus = 'failed';
              run.outputError = 'App restarted during push';
            }
          }
        }
      },
    }
  )
);
